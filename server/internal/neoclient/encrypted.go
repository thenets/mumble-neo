package neoclient

import (
	"errors"
	"fmt"
	"time"

	e2eeclient "github.com/thenets/mumble-neo/server/internal/e2ee/client"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// End-to-end encrypted voice with the real client state machine
// (Options.E2ee): the client keys, rekeys and opens frames as the web
// client does, so a test can talk and listen in plaintext and assert what
// each peer could decrypt.

// ErrNoE2ee is returned by the encrypted voice helpers without Options.E2ee.
var ErrNoE2ee = errors.New("neoclient: Options.E2ee is not set")

// E2ee is the session's end-to-end encryption client (nil without
// Options.E2ee), for SetVoiceTarget, Stats and direct Seal/Open.
func (c *Client) E2ee() *e2eeclient.Client { return c.e2ee }

// tickE2ee runs the e2ee client's timers until the session ends.
func (c *Client) tickE2ee() {
	defer c.wg.Done()
	t := time.NewTicker(50 * time.Millisecond)
	defer t.Stop()
	for {
		select {
		case <-c.done:
			return
		case <-t.C:
			c.e2ee.Tick()
		}
	}
}

// SendEncrypted seals one voice frame of target (0 normal, 1–30 a voice
// target, 31 loopback; the stream is the target) and sends it. It returns
// e2eeclient.ErrWait when the stream has no key it may use yet (just after
// a removal): the frame is not sent.
func (c *Client) SendEncrypted(target uint8, seq uint16, opus []byte, terminator bool, pos *[3]float32) error {
	if c.e2ee == nil {
		return ErrNoE2ee
	}
	sl, err := c.e2ee.Seal(target, e2eeclient.Outgoing{Type: wire.TypeVoice, Seq: seq, Terminator: terminator, Opus: opus, Pos: pos})
	if err != nil {
		return err
	}
	flags := VoiceFlags{Terminator: terminator}
	if sl.Pos != nil {
		var p wire.Position
		copy(p[:], sl.Pos)
		flags.Pos = &p
	}
	return c.SendVoice(target, seq, sl.Body, flags)
}

// Decrypted returns copies of the voice frames from a sender that opened,
// in the order they opened (a held frame opens when its key arrives).
func (c *Client) Decrypted(from uint32) []e2eeclient.Opened {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]e2eeclient.Opened(nil), c.plain[from]...)
}

// WaitDecrypted waits until more than baseline frames from a sender have
// opened and returns them all.
func (c *Client) WaitDecrypted(from uint32, baseline int, within time.Duration) ([]e2eeclient.Opened, error) {
	var got []e2eeclient.Opened
	err := c.waitFor(within, func() bool {
		if len(c.plain[from]) <= baseline {
			return false
		}
		got = append([]e2eeclient.Opened(nil), c.plain[from]...)
		return true
	})
	if err != nil {
		return nil, fmt.Errorf("neoclient: no decrypted audio from session %d within %s (%d before): %w", from, within, baseline, err)
	}
	return got, nil
}
