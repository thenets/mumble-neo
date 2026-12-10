package client

import (
	"bytes"
	"slices"
	"time"

	"github.com/thenets/mumble-neo/server/internal/e2ee"
	"github.com/thenets/mumble-neo/server/internal/opus"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// rxKey is a sender key accepted from another session (or our own
// loopback key): only its frame key is kept.
type rxKey struct {
	stream uint8
	fk     []byte
	replay e2ee.Replay
	// retiredAt is when a newer key of the stream arrived; the key then
	// opens frames for Options.Retire only (section 2.4, D8).
	retiredAt time.Time
}

type held struct {
	f     Received
	keyID uint32
	at    time.Time
}

// rxSender is everything received from one session.
type rxSender struct {
	keys map[uint32]*rxKey
	// maxByStream is the newest key id accepted per stream: an older or
	// equal one is a replay (section 2.4).
	maxByStream map[uint8]uint32
	// forgotten are key ids accepted and since forgotten: their frames are
	// dropped, not held (section 3.4, D4).
	forgotten []uint32
	held      []held
	// unknownSince is since when frames keep arriving under unknown key
	// ids (zero: they do not); lastRequest when we last asked for keys.
	unknownSince time.Time
	lastRequest  time.Time
}

func (c *Client) rxOf(s uint32) *rxSender {
	r := c.rx[s]
	if r == nil {
		r = &rxSender{keys: map[uint32]*rxKey{}, maxByStream: map[uint8]uint32{}}
		c.rx[s] = r
	}
	return r
}

// dropRx forgets everything received from a session; its held frames are
// dropped and counted (R8).
func (c *Client) dropRx(s uint32) {
	r := c.rx[s]
	if r == nil {
		return
	}
	c.st.Held -= len(r.held)
	c.st.NoKey += uint64(len(r.held))
	for id := range r.keys {
		c.forgetKey(r.keys, id, nil)
	}
	delete(c.rx, s)
}

// forgetKey drops a key and zeroes its frame key; r, when set, remembers
// the id as forgotten.
func (c *Client) forgetKey(keys map[uint32]*rxKey, id uint32, r *rxSender) {
	if k := keys[id]; k != nil {
		zero(k.fk)
		delete(keys, id)
	}
	if r != nil {
		r.forgotten = append(r.forgotten, id)
		if len(r.forgotten) > forgottenIDs {
			r.forgotten = r.forgotten[1:]
		}
	}
}

// acceptKey takes a sender key from another session: unwrapped with
// W(sender→self) and the aad rebuilt from the message, accepted only with
// a key id above every one accepted from that sender for that stream. It
// returns the held frames the key released.
func (c *Client) acceptKey(sender, streamID, keyID uint32, wrapped []byte) []Opened {
	cn := c.conn
	if sender == cn.self || keyID == 0 || !e2ee.ValidStream(streamID) {
		c.st.KeysRejected++
		return nil
	}
	stream := uint8(streamID)
	// Verified now if it was not yet (a key never waits for it).
	p := c.peer(sender)
	if p == nil || !p.ok {
		c.st.KeysRejected++
		return nil
	}
	raw, err := e2ee.Unwrap(p.from, wrapped, sender, cn.self, stream, keyID)
	if err != nil {
		c.st.KeysRejected++
		return nil
	}
	defer zero(raw)
	r := c.rxOf(sender)
	if _, dup := r.keys[keyID]; dup || keyID <= r.maxByStream[stream] {
		c.st.KeysRejected++ // replayed, duplicate or older
		return nil
	}
	fk, err := e2ee.FrameKey(raw, sender, stream, keyID)
	if err != nil {
		c.st.KeysRejected++
		return nil
	}
	r.maxByStream[stream] = keyID
	now := c.now()
	// Older keys of the stream retire: they open frames in flight for
	// Options.Retire more.
	for _, k := range r.keys {
		if k.stream == stream && k.retiredAt.IsZero() {
			k.retiredAt = now
		}
	}
	r.keys[keyID] = &rxKey{stream: stream, fk: fk}
	// Keep KeysPerStream per stream: forget the oldest.
	var ofStream []uint32
	for id, k := range r.keys {
		if k.stream == stream {
			ofStream = append(ofStream, id)
		}
	}
	slices.Sort(ofStream)
	for len(ofStream) > KeysPerStream {
		c.forgetKey(r.keys, ofStream[0], r)
		ofStream = ofStream[1:]
	}
	c.st.KeysReceived++
	// Frames that were waiting for it, in arrival order.
	var waiting []held
	keep := r.held[:0]
	for _, h := range r.held {
		if h.keyID == keyID {
			waiting = append(waiting, h)
		} else {
			keep = append(keep, h)
		}
	}
	r.held = keep
	if len(waiting) == 0 {
		return nil
	}
	c.st.Held -= len(waiting)
	if !slices.ContainsFunc(r.held, func(h held) bool { _, known := r.keys[h.keyID]; return !known }) {
		r.unknownSince = time.Time{}
	}
	var out []Opened
	for _, h := range waiting {
		if o, st := c.open(h.f); st == StatusOpened {
			out = append(out, o)
		}
	}
	return out
}

// Open decrypts a received frame (section 3.4): its plaintext, or
// StatusDropped when it fails a check (no key, authentication, replay, a
// context that does not fit the key's stream, not one 20 ms Opus packet),
// or StatusHeld when its key has not arrived yet (Apply returns it when it
// does). Open copies what it holds; the caller may reuse f's buffers.
func (c *Client) Open(f Received) (Opened, Status) {
	c.mu.Lock()
	defer c.unlock()
	if c.conn == nil || !c.conn.synced {
		return Opened{}, StatusDropped
	}
	return c.open(f)
}

func (c *Client) open(f Received) (Opened, Status) {
	cn := c.conn
	keyID, counter, err := e2ee.BodyKey(f.Body)
	if err != nil {
		c.st.AuthFailed++
		return Opened{}, StatusDropped
	}
	var key *rxKey
	if f.Sender == cn.self {
		// Only loopback, under our own loopback key (section 4.4).
		if f.Type != wire.TypeVoice || f.Context != wire.ContextLoopback {
			c.st.WrongContext++
			return Opened{}, StatusDropped
		}
		if key = c.loop[keyID]; key == nil {
			c.st.NoKey++
			return Opened{}, StatusDropped
		}
	} else {
		u := c.roster.users[f.Sender]
		// A tainted session's keys were dropped and none is accepted again:
		// do not hold its frames or ask it for keys.
		if u == nil || u.tainted {
			c.st.NoKey++
			return Opened{}, StatusDropped
		}
		r := c.rxOf(f.Sender)
		if key = r.keys[keyID]; key == nil {
			if slices.Contains(r.forgotten, keyID) {
				c.st.NoKey++
				return Opened{}, StatusDropped
			}
			c.hold(f.Sender, r, f, keyID)
			return Opened{}, StatusHeld
		}
		r.unknownSince = time.Time{}
	}
	if !fits(f, key.stream) {
		c.st.WrongContext++
		return Opened{}, StatusDropped
	}
	if !key.retiredAt.IsZero() && c.now().Sub(key.retiredAt) > c.opts.Retire {
		c.st.NoKey++
		return Opened{}, StatusDropped
	}
	if !key.replay.Check(counter) {
		c.st.Replayed++
		return Opened{}, StatusDropped
	}
	fr, err := e2ee.Open(key.fk, f.Type, f.Terminator, f.Sender, f.Seq, f.Body, f.Pos)
	if err != nil {
		c.st.AuthFailed++
		return Opened{}, StatusDropped
	}
	// The counter enters the window only once the tag verified.
	key.replay.Accept(counter)
	if f.Terminator && len(fr.Opus) != 0 || !f.Terminator && !isVoicePacket(fr.Opus) {
		c.st.BadPacket++
		return Opened{}, StatusDropped
	}
	c.st.FramesOpened++
	return Opened{
		Type: f.Type, Context: f.Context, Sender: f.Sender, Seq: f.Seq, Terminator: f.Terminator,
		Stream: key.stream, Opus: fr.Opus, Pos: fr.Pos,
	}, StatusOpened
}

// hold keeps a frame whose key id is unknown, bounded per sender, and asks
// the sender for its keys when such frames keep coming (section 5.4).
func (c *Client) hold(sender uint32, r *rxSender, f Received, keyID uint32) {
	now := c.now()
	if r.unknownSince.IsZero() {
		r.unknownSince = now
	}
	if now.Sub(r.unknownSince) >= c.opts.RequestAfter && (r.lastRequest.IsZero() || now.Sub(r.lastRequest) >= requestEvery) {
		r.lastRequest = now
		c.st.KeyRequestsSent++
		c.send(&pb.ClientMessage{Msg: &pb.ClientMessage_KeyRequest{KeyRequest: &pb.E2EeKeyRequest{Session: sender}}}, nil)
	}
	f.Body = bytes.Clone(f.Body)
	f.Pos = bytes.Clone(f.Pos)
	r.held = append(r.held, held{f: f, keyID: keyID, at: now})
	c.st.Held++
	if len(r.held) > HoldFrames {
		r.held = r.held[1:]
		c.st.Held--
		c.st.NoKey++
	}
}

// sweepHeld expires held frames older than Options.Hold.
func (c *Client) sweepHeld(now time.Time) {
	for _, r := range c.rx {
		keep := r.held[:0]
		for _, h := range r.held {
			if now.Sub(h.at) >= c.opts.Hold {
				c.st.Held--
				c.st.NoKey++
			} else {
				keep = append(keep, h)
			}
		}
		r.held = keep
	}
}

// fits reports whether a frame's type and context fit the stream of the
// key that opened it (section 3.3): a channel key never shows as a whisper.
func fits(f Received, stream uint8) bool {
	if stream == e2ee.StreamShareAudio {
		return f.Type == wire.TypeShareAudio
	}
	if f.Type != wire.TypeVoice {
		return false
	}
	switch stream {
	case e2ee.StreamNormal:
		return f.Context == wire.ContextNormal || f.Context == wire.ContextListen
	case e2ee.StreamLoopback:
		return f.Context == wire.ContextLoopback
	}
	return f.Context == wire.ContextShout || f.Context == wire.ContextWhisper || f.Context == wire.ContextListen
}

// isVoicePacket: one 20 ms Opus packet of at most opus.MaxPacketBytes, the
// only kind a voice or share audio frame may carry (the TOC rule the server
// enforced before audio was encrypted, section 8).
func isVoicePacket(p []byte) bool {
	if len(p) > opus.MaxPacketBytes {
		return false
	}
	d, err := opus.Duration(p)
	return err == nil && d == 20*time.Millisecond
}
