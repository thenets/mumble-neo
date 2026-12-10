package neoclient

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/quic-go/quic-go"

	e2eeclient "github.com/thenets/mumble-neo/server/internal/e2ee/client"
	"github.com/thenets/mumble-neo/server/internal/transport/relaymux"
	"github.com/thenets/mumble-neo/server/internal/voiceprobe"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// AudioFrame is one s->c voice frame as received.
type AudioFrame struct {
	Sender     uint32
	Context    uint8 // wire.Context*
	Seq        uint16
	Terminator bool
	HasPos     bool
	Pos        wire.Position
	// Body is the frame's (end-to-end encrypted) audio, as relayed.
	Body []byte
	At   time.Time
	// Stream is true when it came on the 0x13 fallback stream rather than as
	// a datagram.
	Stream bool
}

// Probe reports which voiceprobe peer produced the payload, if it is one.
func (f AudioFrame) Probe() (id byte, ok bool) { return voiceprobe.ID(f.Body) }

// ContextName names Context for failure messages.
func (f AudioFrame) ContextName() string { return ContextName(f.Context) }

// ContextName names a wire voice context.
func ContextName(ctx uint8) string {
	switch ctx {
	case wire.ContextNormal:
		return "normal"
	case wire.ContextShout:
		return "shout"
	case wire.ContextWhisper:
		return "whisper"
	case wire.ContextListen:
		return "listen"
	case wire.ContextLoopback:
		return "loopback"
	}
	return fmt.Sprintf("context(%d)", ctx)
}

// maxFramesKept bounds the per-sender history (counts stay cumulative).
const maxFramesKept = 4096

type senderLog struct {
	count  int
	frames []AudioFrame // the newest maxFramesKept
}

// VoiceFlags are the optional parts of a c->s voice frame.
type VoiceFlags struct {
	Terminator bool
	// Pos, when set, adds a position (flag P).
	Pos *wire.Position
	// Stream forces the 0x03 fallback stream even when a datagram would do.
	Stream bool
}

// SendVoice sends one c->s voice frame: target 0 normal, 1–30 a voice
// target, 31 loopback. It goes as a datagram unless the client has no
// datagram support (Options.NoDatagrams), the frame is over the datagram
// limit (wire.MaxVoiceDatagram, or the server's max_voice_datagram when
// smaller), QUIC refuses it as too large, or flags.Stream is set; then it
// goes on the voice fallback stream, which is opened on first use.
func (c *Client) SendVoice(target uint8, seq uint16, payload []byte, flags VoiceFlags) error {
	v := wire.ClientVoice{Target: target, Seq: seq, Terminator: flags.Terminator, Body: payload}
	if flags.Pos != nil {
		v.HasPos, v.Pos = true, *flags.Pos
	}
	body := v.AppendTo(make([]byte, 0, 4+wire.PositionSize+len(payload)))
	if !flags.Stream && !c.opts.NoDatagrams && len(body) <= c.maxDatagram() {
		err := c.sess.SendDatagram(body)
		if err == nil {
			c.counters.dgramSent.Add(1)
			return nil
		}
		var tooLarge *quic.DatagramTooLargeError
		if !errors.As(err, &tooLarge) && !errors.Is(err, relaymux.ErrDatagramTooLarge) {
			if c.isClosed() {
				return ErrClosed
			}
			return err
		}
	}
	return c.sendVoiceStream(body)
}

// SendVoiceRaw sends b as a datagram unchanged (malformed-input tests).
func (c *Client) SendVoiceRaw(b []byte) error { return c.sess.SendDatagram(b) }

func (c *Client) maxDatagram() int {
	limit := wire.MaxVoiceDatagram
	c.mu.Lock()
	if cfg := c.state.Config; cfg != nil && cfg.MaxVoiceDatagram > 0 && int(cfg.MaxVoiceDatagram) < limit {
		limit = int(cfg.MaxVoiceDatagram)
	}
	c.mu.Unlock()
	return limit
}

func (c *Client) sendVoiceStream(body []byte) error {
	c.vmu.Lock()
	defer c.vmu.Unlock()
	if c.voiceUp == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		s, err := c.sess.OpenUniStreamSync(ctx)
		if err != nil {
			return err
		}
		if err := wire.WriteStreamKind(s, wire.StreamVoiceUp); err != nil {
			return err
		}
		c.voiceUp = s
	}
	if _, err := c.voiceUp.Write(wire.AppendVoiceStreamBody(nil, body)); err != nil {
		// The stream is dead; the next frame opens a replacement
		// (docs/protocol.md §5: either side may replace its fallback stream).
		c.voiceUp.CancelWrite(0)
		c.voiceUp = nil
		return err
	}
	c.counters.streamSent.Add(1)
	return nil
}

// ReplaceVoiceStream ends the client's 0x03 voice fallback stream (FIN, or a
// reset when abort is set); the next fallback frame opens a new one.
func (c *Client) ReplaceVoiceStream(abort bool) {
	c.vmu.Lock()
	defer c.vmu.Unlock()
	if c.voiceUp == nil {
		return
	}
	if abort {
		c.voiceUp.CancelWrite(0)
	} else {
		_ = c.voiceUp.Close()
	}
	c.voiceUp = nil
}

// CancelVoiceDown stops reading every open server 0x13 stream (STOP_SENDING),
// as a browser does when a body exceeds its limit. It returns how many it
// cancelled. The server is expected to open a new one later.
func (c *Client) CancelVoiceDown() int {
	c.vmu.Lock()
	defer c.vmu.Unlock()
	n := len(c.voiceDown)
	for s := range c.voiceDown {
		s.CancelRead(0)
	}
	clear(c.voiceDown)
	return n
}

// VoiceDownStreams reports how many server 0x13 streams are open.
func (c *Client) VoiceDownStreams() int {
	c.vmu.Lock()
	defer c.vmu.Unlock()
	return len(c.voiceDown)
}

func (c *Client) readDatagrams() {
	defer c.wg.Done()
	// Bound the wait by the session's context and by Close: when the server
	// closes the session, webtransport-go stops reading the CONNECT stream at
	// the close capsule, so a context.Background() ReceiveDatagram would never
	// return and Close (waiting for this goroutine) would hang.
	ctx, cancel := context.WithCancel(c.sess.Context())
	defer cancel()
	go func() {
		select {
		case <-c.done:
			cancel()
		case <-ctx.Done():
		}
	}()
	for {
		b, err := c.sess.ReceiveDatagram(ctx)
		if err != nil {
			return
		}
		c.handleVoiceBody(b, false)
	}
}

// readUni serves a server-opened uni stream: 0x13 voice fallback or 0x14
// video; an unknown kind is cancelled, as the server would.
func (c *Client) readUni(s recvStream) {
	defer c.wg.Done()
	r := readerOf(s)
	kind, err := wire.ReadStreamKind(r)
	if err != nil {
		return
	}
	switch kind {
	case wire.StreamVoiceDown:
		c.readVoiceDown(s, r)
	case wire.StreamVideoDown, wire.StreamCameraDown:
		c.readVideoDown(s, r, kind == wire.StreamCameraDown)
	default:
		c.addViolation(fmt.Sprintf("server opened a uni stream of kind %s", kind))
		s.CancelRead(0)
	}
}

// readVoiceDown serves a 0x13 stream (kind byte consumed).
func (c *Client) readVoiceDown(s recvStream, r *bufio.Reader) {
	c.vmu.Lock()
	if c.voiceDown == nil {
		c.voiceDown = map[recvStream]struct{}{}
	}
	c.voiceDown[s] = struct{}{}
	c.vmu.Unlock()
	defer func() {
		c.vmu.Lock()
		delete(c.voiceDown, s)
		c.vmu.Unlock()
	}()
	var buf []byte
	for {
		body, err := wire.ReadVoiceStreamBody(r, buf)
		if err != nil {
			return
		}
		buf = body
		c.handleVoiceBody(append([]byte(nil), body...), true)
	}
}

func (c *Client) addViolation(v string) {
	c.mu.Lock()
	c.violations = append(c.violations, v)
	c.mu.Unlock()
	c.logf("contract violation: %s", v)
}

func (c *Client) handleVoiceBody(b []byte, stream bool) {
	typ, err := wire.DatagramType(b)
	if err != nil {
		return
	}
	now := time.Now()
	if typ == wire.TypePing {
		ts, err := wire.ParsePing(b)
		if err != nil {
			return
		}
		c.mu.Lock()
		if ch, ok := c.pings[ts]; ok {
			delete(c.pings, ts)
			close(ch)
		}
		c.mu.Unlock()
		return
	}
	if typ == wire.TypeShareAudio {
		c.mu.Lock()
		c.handleShareAudioLocked(b, stream)
		c.notifyLocked()
		c.mu.Unlock()
		return
	}
	v, err := wire.ParseServerVoice(b)
	var opened *e2eeclient.Opened
	if err == nil && c.e2ee != nil {
		r := e2eeclient.Received{Type: wire.TypeVoice, Context: v.Context, Sender: v.Sender, Seq: v.Seq, Terminator: v.Terminator, Body: v.Body}
		if v.HasPos {
			r.Pos = v.Pos[:]
		}
		if o, st := c.e2ee.Open(r); st == e2eeclient.StatusOpened {
			opened = &o
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if opened != nil {
		c.plain[v.Sender] = append(c.plain[v.Sender], *opened)
	}
	if err != nil {
		c.badVoice++
		c.notifyLocked()
		return
	}
	if stream {
		c.counters.streamRecv.Add(1)
	} else {
		c.counters.dgramRecv.Add(1)
	}
	f := AudioFrame{
		Sender: v.Sender, Context: v.Context, Seq: v.Seq, Terminator: v.Terminator,
		HasPos: v.HasPos, Pos: v.Pos, Body: v.Body, At: now, Stream: stream,
	}
	l := c.audio[v.Sender]
	if l == nil {
		l = &senderLog{}
		c.audio[v.Sender] = l
	}
	l.count++
	if len(l.frames) == maxFramesKept {
		l.frames = append(l.frames[:0], l.frames[1:]...)
	}
	l.frames = append(l.frames, f)
	c.notifyLocked()
}

// DatagramPing sends a ping datagram and returns the time until its echo.
func (c *Client) DatagramPing(ctx context.Context) (time.Duration, error) {
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, c.opts.RequestTimeout)
		defer cancel()
	}
	start := time.Now()
	ts := uint64(start.UnixMicro())
	ch := make(chan struct{})
	c.mu.Lock()
	for c.pings[ts] != nil {
		ts++
	}
	c.pings[ts] = ch
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.pings, ts)
		c.mu.Unlock()
	}()
	if err := c.sess.SendDatagram(wire.AppendPing(nil, ts)); err != nil {
		return 0, err
	}
	select {
	case <-ch:
		return time.Since(start), nil
	case <-c.done:
		return 0, ErrClosed
	case <-ctx.Done():
		return 0, ctx.Err()
	}
}

// VoiceStats counts voice frames by path.
type VoiceStats struct {
	DatagramsSent, StreamSent, DatagramsRecv, StreamRecv uint64
	// Malformed counts s->c voice bodies that did not parse.
	Malformed int
}

// VoiceStats reports the voice counters.
func (c *Client) VoiceStats() VoiceStats {
	c.mu.Lock()
	bad := c.badVoice
	c.mu.Unlock()
	return VoiceStats{
		DatagramsSent: c.counters.dgramSent.Load(),
		StreamSent:    c.counters.streamSent.Load(),
		DatagramsRecv: c.counters.dgramRecv.Load(),
		StreamRecv:    c.counters.streamRecv.Load(),
		Malformed:     bad,
	}
}

// Frames returns the kept frames from a sender, oldest first.
func (c *Client) Frames(from uint32) []AudioFrame {
	c.mu.Lock()
	defer c.mu.Unlock()
	if l := c.audio[from]; l != nil {
		return append([]AudioFrame(nil), l.frames...)
	}
	return nil
}

// AudioCount is the cumulative number of frames received from a sender.
func (c *Client) AudioCount(from uint32) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	if l := c.audio[from]; l != nil {
		return l.count
	}
	return 0
}

// AudioSenders lists the sessions we have received audio from.
func (c *Client) AudioSenders() []uint32 {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]uint32, 0, len(c.audio))
	for s := range c.audio {
		out = append(out, s)
	}
	return out
}

// WaitAudio returns the newest frame from a sender, waiting up to within
// for the first one.
func (c *Client) WaitAudio(from uint32, within time.Duration) (AudioFrame, error) {
	return c.WaitNewAudio(from, 0, within)
}

// WaitNewAudio waits until more than baseline frames have come from a
// sender (baseline from AudioCount) and returns the newest.
func (c *Client) WaitNewAudio(from uint32, baseline int, within time.Duration) (AudioFrame, error) {
	var got AudioFrame
	err := c.waitFor(within, func() bool {
		l := c.audio[from]
		if l == nil || l.count <= baseline {
			return false
		}
		got = l.frames[len(l.frames)-1]
		return true
	})
	if err != nil {
		return AudioFrame{}, fmt.Errorf("neoclient: no audio from session %d within %s (%d frames before): %w",
			from, within, baseline, err)
	}
	return got, nil
}

// AwaitAudio is WaitAudio that fails the test: the assertion that *that
// speaker's* bytes arrived.
func (c *Client) AwaitAudio(t testing.TB, from uint32, within time.Duration) AudioFrame {
	t.Helper()
	f, err := c.WaitAudio(from, within)
	if err != nil {
		t.Fatalf("%s: %v", c.opts.Name, err)
	}
	return f
}

// AwaitProbe waits for an intact voiceprobe frame from peer probeID sent by
// session from, i.e. byte-exact audio delivery, and returns it.
func (c *Client) AwaitProbe(t testing.TB, from uint32, probeID byte, within time.Duration) AudioFrame {
	t.Helper()
	var got AudioFrame
	err := c.waitFor(within, func() bool {
		l := c.audio[from]
		if l == nil {
			return false
		}
		for i := len(l.frames) - 1; i >= 0; i-- {
			if voiceprobe.Verify(probeID, l.frames[i].Body) {
				got = l.frames[i]
				return true
			}
		}
		return false
	})
	if err != nil {
		desc := "nothing"
		if fs := c.Frames(from); len(fs) > 0 {
			desc = voiceprobe.Describe(fs[len(fs)-1].Body)
		}
		t.Fatalf("%s: no intact probe %d from session %d within %s (last: %s): %v",
			c.opts.Name, probeID, from, within, desc, err)
	}
	return got
}

// ExpectNoNewAudioFrom fails if anything beyond baseline arrives from a
// sender within the window. The baseline is the whole point: audio is
// continuous, so a cumulative count includes what was legitimately heard
// before isolation began, and a snapshot alone passes on the first poll
// before anything could arrive.
func (c *Client) ExpectNoNewAudioFrom(t testing.TB, from uint32, baseline int, within time.Duration) {
	t.Helper()
	f, err := c.WaitNewAudio(from, baseline, within)
	if err == nil {
		t.Fatalf("%s: unexpected audio from session %d (context %s, seq %d) after baseline %d",
			c.opts.Name, from, f.ContextName(), f.Seq, baseline)
	}
}

// SettledFrom returns a sender's count once it has stopped changing for
// 500 ms (or within ran out). Routing changes are not instantaneous; waiting
// for quiescence separates "still arriving" (a leak) from "draining" (a
// short tail).
func (c *Client) SettledFrom(from uint32, within time.Duration) int {
	const quiet = 500 * time.Millisecond
	deadline := time.Now().Add(within)
	last, since := c.AudioCount(from), time.Now()
	for time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
		if n := c.AudioCount(from); n != last {
			last, since = n, time.Now()
		} else if time.Since(since) >= quiet {
			break
		}
	}
	return last
}

// IsTalking reports whether a sender's last frame arrived within 200 ms and
// was not a terminator.
func (c *Client) IsTalking(from uint32) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	l := c.audio[from]
	if l == nil || len(l.frames) == 0 {
		return false
	}
	f := l.frames[len(l.frames)-1]
	return !f.Terminator && time.Since(f.At) < 200*time.Millisecond
}

// probeSender produces voiceprobe frames: seq advances 2 per 20 ms frame.
type probeSender struct {
	mu      sync.Mutex
	seq     uint16
	n       uint32
	sent    int
	stopCh  chan struct{}
	stopped chan struct{}
}

// SendProbe sends the next voiceprobe frame (peer Options.ProbeID) to target.
func (c *Client) SendProbe(target uint8) error {
	return c.sendProbe(target, VoiceFlags{})
}

func (c *Client) sendProbe(target uint8, flags VoiceFlags) error {
	p := &c.probe
	p.mu.Lock()
	seq, n := p.seq, p.n
	p.seq += 2
	p.n++
	p.mu.Unlock()
	payload := voiceprobe.Terminator()
	if !flags.Terminator {
		payload = voiceprobe.Frame(c.opts.ProbeID, n)
	}
	err := c.SendVoice(target, seq, payload, flags)
	if err == nil {
		p.mu.Lock()
		p.sent++
		p.mu.Unlock()
	}
	return err
}

// Sent counts probe frames sent so far.
func (c *Client) Sent() int {
	c.probe.mu.Lock()
	defer c.probe.mu.Unlock()
	return c.probe.sent
}

// StartAudio sends one probe frame to target every 20 ms until StopAudio or
// Close. Calling it again retargets.
func (c *Client) StartAudio(target uint8) {
	c.StopAudio()
	p := &c.probe
	p.mu.Lock()
	p.stopCh, p.stopped = make(chan struct{}), make(chan struct{})
	stop, stopped := p.stopCh, p.stopped
	p.mu.Unlock()
	go func() {
		defer close(stopped)
		tick := time.NewTicker(20 * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-stop:
				// Closing the gate sends a terminator twice.
				_ = c.sendProbe(target, VoiceFlags{Terminator: true})
				_ = c.sendProbe(target, VoiceFlags{Terminator: true})
				return
			case <-c.done:
				return
			case <-tick.C:
				_ = c.SendProbe(target)
			}
		}
	}()
}

// StopAudio stops StartAudio (sending the two terminators).
func (c *Client) StopAudio() { c.probe.stop() }

func (p *probeSender) stop() {
	p.mu.Lock()
	stop, stopped := p.stopCh, p.stopped
	p.stopCh, p.stopped = nil, nil
	p.mu.Unlock()
	if stop != nil {
		close(stop)
		<-stopped
	}
}
