package client

import (
	"io"
	"math"
	"time"

	"github.com/thenets/mumble-neo/server/internal/e2ee"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// stream is one of this client's own streams (section 2.3).
type stream struct {
	id uint8
	// cur seals frames; next is a replacement being distributed (make
	// before break, section 5.2).
	cur, next *txKey
	// dueAt, when set, is when a replacement waiting out the coalescing
	// interval is made.
	dueAt time.Time
	// lastKeyAt is when the stream last made a key (zero: never).
	lastKeyAt time.Time
}

// txKey is a sender key this client made.
type txKey struct {
	keyID  uint32
	stream uint8
	// raw is the sender key, kept to answer key requests and retry a
	// refused distribution; zeroed and dropped when the key is retired.
	raw []byte
	fk  []byte
	// retired: no frame is sealed under it any more.
	retired bool
	counter uint64
	// recipients are the sessions it was made for (and wrapped to).
	recipients map[uint32]struct{}
	// acked: the server answered every chunk of the distribution OK.
	acked bool
	// outstanding chunks without a Result; refused if any was refused.
	outstanding int
	refused     bool
	// retryAt, when set, is when a refused distribution is sent again.
	retryAt time.Time
}

// retire takes a key out of use: never sealed under again, raw bytes zeroed (R6).
func (st *stream) retire(slot **txKey) {
	if k := *slot; k != nil {
		k.retired = true
		zero(k.raw)
		k.raw = nil
		zero(k.fk)
		k.fk = nil
	}
	*slot = nil
}

// Seal encrypts one frame of a stream (0..30 voice target, 31 loopback, 32
// share audio) under the stream's current key, making and distributing a
// new key first when the audience changed (section 5). The frame counter
// is taken synchronously, so nonces never repeat (section 3.2).
//
// ErrWait means no key may seal this frame yet (see ErrWait); ErrNotSynced
// that there is no session: in both cases nothing may be sent for it.
func (c *Client) Seal(streamID uint8, f Outgoing) (Sealed, error) {
	c.mu.Lock()
	defer c.unlock()
	cn := c.conn
	if cn == nil || !cn.synced {
		return Sealed{}, ErrNotSynced
	}
	if streamID > e2ee.StreamShareAudio {
		return Sealed{}, ErrStream
	}
	k := c.keyFor(streamID)
	if k == nil {
		return Sealed{}, ErrWait
	}
	if k.counter > math.MaxUint32 {
		// Spent (994 days of speech): retire it; the next frame makes another.
		st := c.streams[streamID]
		if st.cur == k {
			st.retire(&st.cur)
		}
		return Sealed{}, e2ee.ErrCounterSpent
	}
	counter := uint32(k.counter)
	k.counter++
	body, pos, err := e2ee.Seal(k.fk, e2ee.Frame{
		Type: f.Type, Terminator: f.Terminator, Sender: cn.self, Seq: f.Seq,
		KeyID: k.keyID, Counter: counter, Opus: f.Opus, Pos: f.Pos,
	})
	if err != nil {
		return Sealed{}, err
	}
	c.st.FramesSealed++
	return Sealed{Body: body, Pos: pos}, nil
}

// keyFor returns the key to seal the stream's next frame with, making one
// when the audience changed; nil when none may be used yet.
func (c *Client) keyFor(id uint8) *txKey {
	st := c.streams[id]
	if st == nil {
		st = &stream{id: id}
		c.streams[id] = st
	}
	now := c.now()
	// A replacement that waited out the coalescing interval.
	if !st.dueAt.IsZero() && !now.Before(st.dueAt) {
		st.dueAt = time.Time{}
		c.makeKey(st, now)
	}
	want := c.eligible(id)
	// A member left: the keys that include it are retired at once.
	if st.cur != nil && !subset(st.cur.recipients, want) {
		st.retire(&st.cur)
	}
	if st.next != nil && !subset(st.next.recipients, want) {
		st.retire(&st.next)
	}
	// The replacement is through (the server answered its distribution):
	// switch to it.
	if st.next != nil && st.next.acked {
		st.retire(&st.cur)
		st.cur, st.next = st.next, nil
	}
	current := st.cur != nil && setEq(st.cur.recipients, want)
	coming := st.next != nil && setEq(st.next.recipients, want)
	if !current && !coming && st.dueAt.IsZero() {
		// At most one key per MinRekey: changes inside the interval are
		// folded into the next key.
		if due := st.lastKeyAt.Add(c.opts.MinRekey); !st.lastKeyAt.IsZero() && now.Before(due) {
			st.dueAt = due
		} else {
			c.makeKey(st, now)
		}
	}
	if st.cur != nil {
		return st.cur
	}
	if st.next != nil {
		// Nothing usable yet (first key, or the old one was retired): the
		// new key is used at once; recipients hold frames until it arrives.
		st.cur, st.next = st.next, nil
		return st.cur
	}
	return nil
}

// makeKey makes the stream's next key for its current audience and
// distributes it.
func (c *Client) makeKey(st *stream, now time.Time) {
	recipients := c.eligible(st.id)
	raw := make([]byte, e2ee.SenderKeySize)
	if _, err := io.ReadFull(c.opts.Rand, raw); err != nil {
		return
	}
	keyID := c.nextKeyID
	fk, err := e2ee.FrameKey(raw, c.conn.self, st.id, keyID)
	if err != nil {
		zero(raw)
		return
	}
	// A key id is spent only once its frame key exists (R2).
	c.nextKeyID++
	st.lastKeyAt = now
	k := &txKey{keyID: keyID, stream: st.id, raw: raw, fk: fk, recipients: recipients, acked: len(recipients) == 0}
	c.st.Rekeys++
	if st.id == e2ee.StreamLoopback {
		// Never distributed: our own loopback frames open with it.
		k.acked = true
		c.addLoopKey(keyID, fk, now)
	} else if len(recipients) > 0 {
		c.distribute(k)
	}
	if st.next != nil {
		st.retire(&st.next)
	}
	st.next = k
}

func (c *Client) addLoopKey(keyID uint32, fk []byte, now time.Time) {
	// Keep the newest few; older ones expire like any replaced key.
	for id, k := range c.loop {
		if id != keyID && k.retiredAt.IsZero() {
			k.retiredAt = now
		}
	}
	c.loop[keyID] = &rxKey{stream: e2ee.StreamLoopback, fk: append([]byte(nil), fk...)}
	for len(c.loop) > KeysPerStream {
		ids := sortedKeys(c.loop)
		c.forgetKey(c.loop, ids[0], nil)
	}
}

// distribute wraps k for its recipients and sends it in chunks of
// MaxEntries; k is acked once every chunk's Result came back OK.
func (c *Client) distribute(k *txKey) {
	var entries []*pb.E2EeSenderKeys_Entry
	for _, s := range sortedKeys(k.recipients) {
		p := c.peers[s]
		if p == nil || !p.ok {
			continue
		}
		w, err := c.wrap(p, k, s)
		if err != nil {
			continue
		}
		entries = append(entries, &pb.E2EeSenderKeys_Entry{Session: s, Wrapped: w})
	}
	k.refused = false
	for i := 0; i < len(entries); i += MaxEntries {
		chunk := entries[i:min(i+MaxEntries, len(entries))]
		k.outstanding++
		c.send(&pb.ClientMessage{Msg: &pb.ClientMessage_SenderKeys{SenderKeys: &pb.E2EeSenderKeys{
			Stream: uint32(k.stream), KeyId: k.keyID, Entries: chunk,
		}}}, &request{key: k, entries: len(chunk)})
	}
	if len(entries) == 0 {
		k.acked = true
	}
}

// wrap encrypts k's sender key for one verified peer under W(self→peer).
func (c *Client) wrap(p *peer, k *txKey, to uint32) ([]byte, error) {
	nonce := make([]byte, e2ee.NonceSize)
	if _, err := io.ReadFull(c.opts.Rand, nonce); err != nil {
		return nil, err
	}
	return e2ee.Wrap(p.to, nonce, k.raw, c.conn.self, to, k.stream, k.keyID)
}

// chunkDone records one distribution chunk's Result. A refusal (rate
// limited, timed out) retries the whole key after Options.Retry, if the
// stream still uses it then (section 5.4).
func (c *Client) chunkDone(k *txKey, entries int, ok bool) {
	if k.outstanding > 0 {
		k.outstanding--
	}
	if ok {
		c.st.KeysSent += uint64(entries)
	} else {
		c.st.KeysRefused++
		k.refused = true
	}
	if k.outstanding > 0 {
		return
	}
	if !k.refused {
		k.acked = true
		return
	}
	if !k.retired {
		k.retryAt = c.now().Add(c.opts.Retry)
	}
}

// answerRequest re-sends, to a session that asked, the current key of
// every stream whose current audience contains it and that it was given
// already: nothing new is disclosed (section 5.4, R7). Limited to once per
// requester per second and AnswersPerSecond in all (R4).
func (c *Client) answerRequest(from uint32) {
	if _, ok := c.roster.users[from]; !ok {
		return
	}
	now := c.now()
	if t, ok := c.answered[from]; ok && now.Sub(t) < answerEvery {
		return
	}
	kept := c.answerTimes[:0]
	for _, t := range c.answerTimes {
		if now.Sub(t) < time.Second {
			kept = append(kept, t)
		}
	}
	c.answerTimes = kept
	if len(c.answerTimes) >= AnswersPerSecond {
		return
	}
	c.answerTimes = append(c.answerTimes, now)
	c.answered[from] = now
	p := c.peer(from)
	if p == nil || !p.ok {
		return
	}
	for _, id := range sortedKeys(c.streams) {
		st := c.streams[id]
		if _, in := c.eligible(id)[from]; !in {
			continue
		}
		for _, k := range []*txKey{st.cur, st.next} {
			if k == nil || k.raw == nil || k.retired {
				continue
			}
			if _, had := k.recipients[from]; !had {
				continue
			}
			w, err := c.wrap(p, k, from)
			if err != nil {
				continue
			}
			c.send(&pb.ClientMessage{Msg: &pb.ClientMessage_SenderKeys{SenderKeys: &pb.E2EeSenderKeys{
				Stream: uint32(k.stream), KeyId: k.keyID, Entries: []*pb.E2EeSenderKeys_Entry{{Session: from, Wrapped: w}},
			}}}, &request{key: k, entries: 1, answer: true})
		}
	}
	c.st.KeyRequestsAnswered++
}
