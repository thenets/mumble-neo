package mumble

import (
	"context"
	"errors"
	"time"
)

// cryptMaterial is the key material the server hands over during
// authentication.
//
// The field names are Mumble's and they read backwards relative to what we do
// with them: server_nonce is the IV the *server* encrypts with, so it is our
// decrypt nonce, and client_nonce is the IV the server decrypts with, so it is
// our encrypt nonce.
type cryptMaterial struct {
	key       []byte
	encrypt   []byte // the server's client_nonce
	decrypt   []byte // the server's server_nonce
	haveSetup bool
}

var errNoCryptMaterial = errors.New("mumble: server did not provide udp crypt material")

// storeCryptMaterial records what the server sent.
func (c *Client) storeCryptMaterial(m cryptMaterial) {
	c.setupMu.Lock()
	c.crypt = m
	c.setupMu.Unlock()
}

// takeCryptMaterial returns the stored material once. It is called when the
// voice path is established, so that a later CryptSetup resync is handled by
// updating the live crypto state rather than re-establishing the socket.
func (c *Client) takeCryptMaterial() (key, encrypt, decrypt []byte, err error) {
	c.setupMu.Lock()
	defer c.setupMu.Unlock()

	if !c.crypt.haveSetup {
		return nil, nil, nil, errNoCryptMaterial
	}
	m := c.crypt
	c.crypt = cryptMaterial{haveSetup: false}
	return m.key, m.encrypt, m.decrypt, nil
}

// applyDecryptNonce updates the nonce we expect the server to use, for the
// resync case where the server tells us it lost track of our key.
func (c *Client) applyDecryptNonce(nonce []byte) error {
	c.stateMu.RLock()
	vs := c.voice
	c.stateMu.RUnlock()

	if vs == nil {
		c.setupMu.Lock()
		if c.crypt.haveSetup {
			c.crypt.decrypt = nonce
		}
		c.setupMu.Unlock()
		return nil
	}

	vstate, ok := vs.(*voiceState)
	if !ok {
		return nil
	}
	vstate.cryptMu.Lock()
	defer vstate.cryptMu.Unlock()
	state := vstate.crypt.Load()
	if state == nil {
		return errVoiceNotReady
	}
	return state.SetDecryptNonce(nonce)
}

// startVoice establishes the voice channel and starts its loops.
//
// It runs after ServerSync because the crypto material arrives during
// authentication. Failure is not fatal, but it is also not the end of the voice
// path: when UDP cannot be established the session carries its voice inside the
// control channel instead. See tunnel.go for why that is a degradation rather
// than a loss, and for what the server does with a client that never speaks UDP.
//
// Only context cancellation ends up with no voice path at all, which is the
// caller going away rather than the network failing.
func (c *Client) startVoice(ctx context.Context) {
	if c.cfg.DisableUDP {
		c.cfg.Log.Info("udp voice disabled by configuration")
		return
	}

	vs, err := c.establishUDP(ctx)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return
		}
		c.cfg.Log.Warn("udp voice unavailable; carrying voice over the control channel",
			"error", err)
		c.startTunnelVoice()
		return
	}

	vs.onAudio = c.deliverAudio

	c.stateMu.Lock()
	c.voice = vs
	c.stateMu.Unlock()

	go vs.readLoop()
	go vs.pingLoop(c.done)

	c.cfg.Log.Info("udp voice channel established", "local", vs.conn.LocalAddr().String())
}

// pingLoop keeps the encrypted voice path warm.
//
// A UDP mapping that has gone stale presents as silence, and the whole voice path
// depends on it staying open, which is what this is for. Nothing reads the reply
// because there is none to read.
func (vs *voiceState) pingLoop(done <-chan struct{}) {
	ticker := time.NewTicker(udpPingInterval)
	defer ticker.Stop()

	for {
		select {
		case <-vs.end:
			return
		case <-done:
			return
		case <-ticker.C:
			// Fire and forget. A Mumble server sends no reply to an encrypted UDP
			// ping -- not a short one, not one asking for extended information --
			// so this exists to keep the mapping warm, not to measure anything.
			// Liveness lives on the control channel; see checkServerLiveness.
			if err := vs.writePing(time.Now(), true); err != nil {
				vs.log.Debug("encrypted ping failed", "error", err)
			}
		}
	}
}

// VoiceAddr returns the local voice socket address, or "" when voice is carried
// over the control channel or is not up at all.
func (c *Client) VoiceAddr() string {
	c.stateMu.RLock()
	vs := c.voice
	c.stateMu.RUnlock()
	if vs == nil {
		return ""
	}
	return vs.LocalAddr()
}

// VoiceStats reports voice counters and the measured UDP round trip. ready is
// false when no voice channel exists.
func (c *Client) VoiceStats() (recv, sent uint64, rtt time.Duration, ready bool) {
	c.stateMu.RLock()
	vs := c.voice
	c.stateMu.RUnlock()

	if vs == nil {
		return 0, 0, 0, false
	}
	r, s, d := vs.Stats()
	return r, s, d, true
}

// SendAudio transmits one Opus frame on the voice channel, addressed to the
// normal channel. It returns errVoiceNotReady until the handshake completes.
func (c *Client) SendAudio(frame []byte, terminator bool) error {
	c.stateMu.RLock()
	vs := c.voice
	c.stateMu.RUnlock()

	if vs == nil {
		return errVoiceNotReady
	}
	return vs.SendAudio(0, frame, terminator)
}

// SetVoiceEnabled mutes or unmutes transmission.
func (c *Client) SetVoiceEnabled(on bool) {
	c.stateMu.RLock()
	vs := c.voice
	c.stateMu.RUnlock()
	if vs != nil {
		vs.SetEnabled(on)
	}
}

// deliverAudio drops our own audio and hands everything else to the callback.
// Mumble will happily echo us our own voice, and a client should never hear
// itself a moment late.
func (c *Client) deliverAudio(f AudioFrame) {
	c.stateMu.RLock()
	self := c.self.Session
	onAudio := c.onAudio
	c.stateMu.RUnlock()

	if onAudio == nil {
		return
	}
	if self != 0 && f.Sender == self {
		return
	}
	onAudio(f)
}
