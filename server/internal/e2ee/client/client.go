// Package client is the client side of end-to-end encrypted audio
// (docs/e2ee.md) for Go callers: the state machine that the web client's
// web/src/e2ee/e2ee.ts runs in the browser, over the primitives of
// internal/e2ee. It holds a connection's agreement key, verifies peers on
// demand, keeps the roster that audiences are computed from, makes and
// distributes sender keys lazily, accepts other sessions' keys, seals and
// opens frames, holds frames that overtook their key, and asks for and
// answers key requests.
//
// It exists so a server-side bridge can act as a full neo client on behalf
// of a classic Mumble user, and so the integration suite can prove rekeying
// through the real server. It never touches the network itself: every
// method is a plain synchronous call, messages to send come out through
// Options.Send, and time comes from Options.Clock.
//
// # Usage
//
//	c := client.New(client.Options{Send: ..., NewReq: ...})
//	ek, err := c.Announce(idKey, spki, serverHello.ServerId) // Authenticate.e2ee_key, once per connection
//	c.Apply(sm)              // every ServerMessage from then on: snapshot, ServerSync, deltas,
//	                         // E2eeSenderKey, E2eeKeyRequest and the Results of c's own requests;
//	                         // returns frames that a key released from hold
//	c.SetVoiceTarget(id, t)  // sends VoiceTargetSet itself (or ProposeTarget when the caller sends it)
//	s, err := c.Seal(stream, client.Outgoing{...})   // body (and sealed position) to send
//	f, st := c.Open(client.Received{...})            // StatusOpened, StatusHeld or StatusDropped
//	c.Tick()                 // every 50 ms or so: held frame expiry, retries, request timeouts
//	c.Stats()                // counters only
//
// Differences from the TypeScript class, all consequences of being
// synchronous: peer verification completes inside the call that needs it,
// so a key message never waits for one (the queueing of section 2.4 is
// trivially met) and a key never has to wait for an audience member's
// verification; a frame is never sealed under a key retired during an
// asynchronous wait (R3), and keys of one stream cannot finish deriving out
// of order (R2), because there are no such waits. Seal reports ErrWait
// where the TS seal would wait: after a removal inside the 100 ms
// coalescing interval there is no key a frame may be sealed under yet.
//
// Secrets stay inside the Client: sender keys, wrap keys and frame keys are
// never logged, returned, put in Stats or in an error. Raw sender keys are
// zeroed when their key is retired or the connection resets (R6).
package client

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/rand"
	"errors"
	"io"
	"slices"
	"sync"
	"time"

	"github.com/thenets/mumble-neo/server/internal/e2ee"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// Limits (docs/e2ee.md sections 2.4, 3.4 and 5.4).
const (
	// MaxEntries is the most entries one E2eeSenderKeys carries; a larger
	// audience takes several messages with the same stream and key id.
	MaxEntries = 1024
	// KeysPerStream is how many keys are kept per (sender, stream).
	KeysPerStream = 4
	// forgottenIDs is how many forgotten key ids are remembered per sender
	// (their frames are dropped rather than held).
	forgottenIDs = 64
	// HoldFrames is how many frames are held per sender for unknown keys.
	HoldFrames = 64
	// AnswersPerSecond caps key request answers from everyone together.
	AnswersPerSecond = 10
	// answerEvery is how often one requester is answered.
	answerEvery = time.Second
	// requestEvery is how often one sender is asked for its keys.
	requestEvery = 2 * time.Second
)

// Clock is the time source; tests use a fake one.
type Clock interface{ Now() time.Time }

type systemClock struct{}

func (systemClock) Now() time.Time { return time.Now() }

// Options configures a Client. Every duration has the default of
// docs/e2ee.md when zero.
type Options struct {
	// Send sends one control message, whose Req the Client has already set
	// (from NewReq). It is called without the Client's lock held, after the
	// call that produced the message has updated its state, so it may block
	// on the network and may even call back into the Client. An error means
	// the message is lost with the session: it is not retried.
	Send func(*pb.ClientMessage) error
	// NewReq allocates the req of a request. Set it when the caller sends
	// requests of its own on the same session, so the ids do not collide;
	// the default counts up from 1.
	NewReq func() uint32
	// Clock defaults to the system clock.
	Clock Clock
	// Rand is the source of sender keys and wrap nonces (crypto/rand when nil).
	Rand io.Reader
	// Logf receives warnings (a tainted peer); never key material.
	Logf func(format string, args ...any)

	// MinRekey: at most one new key per stream this often (100 ms).
	MinRekey time.Duration
	// Hold: a held frame waits this long for its key (2 s).
	Hold time.Duration
	// Retire: a replaced key still opens frames this long (2 s).
	Retire time.Duration
	// RequestAfter: ask a sender for its keys after frames under unknown
	// key ids kept coming for this long (500 ms).
	RequestAfter time.Duration
	// Retry: retry a refused distribution after this long (1 s).
	Retry time.Duration
	// RequestTimeout: a distribution whose Result has not come back after
	// this long counts as refused (10 s, neoclient's request timeout).
	RequestTimeout time.Duration
}

// Errors from Announce and Seal. None carries key material.
var (
	// ErrNotSynced: no connection, or its ServerSync has not been applied.
	ErrNotSynced = errors.New("e2ee client: not synced")
	// ErrWait: the stream's key was retired by a removal and its next key
	// is due within the coalescing interval (or a key request answer is
	// waiting); the frame must not be sent now. Drop it, or seal it again
	// a little later.
	ErrWait = errors.New("e2ee client: no key yet for this stream")
	// ErrStream: not a stream this client can seal (0..32).
	ErrStream = errors.New("e2ee client: invalid stream")
)

// Outgoing is the clear side of a frame to seal.
type Outgoing struct {
	// Type is wire.TypeVoice (0) or wire.TypeShareAudio (2).
	Type       uint8
	Seq        uint16
	Terminator bool
	Opus       []byte
	// Pos, when set, is sealed next to the body.
	Pos *[3]float32
}

// Sealed is what to put on the wire for one frame.
type Sealed struct {
	Body []byte
	// Pos is the 28-byte sealed position (nil without Outgoing.Pos).
	Pos []byte
}

// Received is one s->c audio frame as the transport parsed it.
type Received struct {
	// Type is wire.TypeVoice (0) or wire.TypeShareAudio (2).
	Type uint8
	// Context is the s->c voice context (wire.Context*); ignored for share audio.
	Context    uint8
	Sender     uint32
	Seq        uint16
	Terminator bool
	Body       []byte
	// Pos is the sealed position, nil when the frame has none.
	Pos []byte
}

// Opened is a frame that authenticated, with its plaintext.
type Opened struct {
	Type       uint8
	Context    uint8
	Sender     uint32
	Seq        uint16
	Terminator bool
	// Stream is the stream of the key that opened it.
	Stream uint8
	Opus   []byte
	Pos    *[3]float32
}

// Status is what Open did with a frame.
type Status int

const (
	// StatusDropped: the frame failed a check (counted in Stats) or there
	// is no synced connection.
	StatusDropped Status = iota
	// StatusOpened: the Opened value is the frame.
	StatusOpened
	// StatusHeld: its key id is unknown yet; Apply returns it once the key
	// arrives, or it expires after Options.Hold.
	StatusHeld
)

// StreamStats is one own stream's key in use.
type StreamStats struct {
	KeyID    uint32
	Audience int
}

// Stats are counters only (docs/e2ee.md section 9), the same set as the
// web client's E2eeStats.
type Stats struct {
	PeersVerified, PeersFailed           uint64
	Rekeys, KeysSent, KeysRefused        uint64
	KeysReceived, KeysRejected           uint64
	KeyRequestsSent, KeyRequestsAnswered uint64
	FramesSealed, FramesOpened           uint64
	AuthFailed, Replayed, WrongContext   uint64
	BadPacket, NoKey                     uint64
	// Held is the number of frames held now.
	Held    int
	Streams map[uint8]StreamStats
}

// Client is one session's end-to-end encryption state. It is safe for
// concurrent use (the control reader, the datagram reader and the encoder
// may each call it).
type Client struct {
	opts Options

	mu     sync.Mutex
	conn   *conn
	roster *roster
	peers  map[uint32]*peer
	// streams are this client's own streams, by stream number.
	streams map[uint8]*stream
	// rx is what other sessions sent us, by sender.
	rx map[uint32]*rxSender
	// loop holds our own loopback keys (stream 31), opened by ourselves only.
	loop map[uint32]*rxKey
	// targets are the voice target definitions: the accepted one and the
	// ones sent and not answered yet, oldest first.
	targets        map[uint32]*target
	targetsVersion uint64
	audienceCache  map[uint8]cachedAudience
	nextKeyID      uint32
	// answered is when each requester last had our keys re-sent;
	// answerTimes when the answers of the last second went out.
	answered    map[uint32]time.Time
	answerTimes []time.Time
	// pending are this client's requests awaiting their Result, by req.
	pending map[uint32]*request
	reqSeq  uint32
	// outbox is flushed through Options.Send once the lock is released.
	outbox []*pb.ClientMessage
	st     Stats
}

// conn is one connection's state; replaced wholesale on every Announce.
type conn struct {
	dh       *ecdh.PrivateKey
	dhPublic []byte
	serverID []byte
	self     uint32
	synced   bool
}

type peer struct {
	// key is the roster's agreement key this peer was verified against.
	key         *pb.E2EeKey
	fingerprint string
	ok          bool
	// to is W(self→peer), from is W(peer→self).
	to, from []byte
}

type target struct {
	accepted []*pb.VoiceTargetSet_Target
	sent     []*sentTarget
}

type sentTarget struct{ def []*pb.VoiceTargetSet_Target }

type cachedAudience struct {
	roster, targets uint64
	set             map[uint32]struct{}
}

// request is one of this client's requests awaiting its Result.
type request struct {
	at time.Time
	// One of: a distribution chunk (key set), an answer to a key request
	// (key set, answer true), a voice target definition (target set).
	key     *txKey
	entries int
	answer  bool
	target  *sentTarget
	tid     uint32
}

// New makes a Client. It does nothing until Announce.
func New(opts Options) *Client {
	if opts.Clock == nil {
		opts.Clock = systemClock{}
	}
	if opts.Rand == nil {
		opts.Rand = rand.Reader
	}
	def := func(d *time.Duration, v time.Duration) {
		if *d <= 0 {
			*d = v
		}
	}
	def(&opts.MinRekey, 100*time.Millisecond)
	def(&opts.Hold, 2*time.Second)
	def(&opts.Retire, 2*time.Second)
	def(&opts.RequestAfter, 500*time.Millisecond)
	def(&opts.Retry, time.Second)
	def(&opts.RequestTimeout, 10*time.Second)
	c := &Client{opts: opts}
	c.resetLocked()
	return c
}

// newDH makes a connection's agreement key; a test replaces it to pin the
// key to the shared vectors.
var newDH = func() (*ecdh.PrivateKey, error) { return ecdh.P256().GenerateKey(rand.Reader) }

// unlock releases the lock and sends what the locked section queued.
func (c *Client) unlock() {
	out := c.outbox
	c.outbox = nil
	c.mu.Unlock()
	if c.opts.Send == nil {
		return
	}
	for _, m := range out {
		if err := c.opts.Send(m); err != nil {
			// Lost with the session: forget the request, never retry it.
			c.mu.Lock()
			delete(c.pending, m.Req)
			c.mu.Unlock()
		}
	}
}

// send queues a request; r, when set, awaits its Result.
func (c *Client) send(m *pb.ClientMessage, r *request) {
	if c.opts.NewReq != nil {
		m.Req = c.opts.NewReq()
	} else {
		c.reqSeq++
		if c.reqSeq == 0 {
			c.reqSeq++
		}
		m.Req = c.reqSeq
	}
	if r != nil {
		r.at = c.now()
		c.pending[m.Req] = r
	}
	c.outbox = append(c.outbox, m)
}

func (c *Client) now() time.Time { return c.opts.Clock.Now() }

func (c *Client) warn(format string, args ...any) {
	if c.opts.Logf != nil {
		c.opts.Logf("e2ee: "+format, args...)
	}
}

// ─── connection lifecycle ───────────────────────────────────────────────

// Announce starts a connection: it drops everything from an older one,
// makes a fresh agreement key and returns its announcement for
// Authenticate.e2ee_key, signed by the identity key over the key
// transcript with ServerHello's server_id (section 2.1). spki is the
// identity's SubjectPublicKeyInfo, as sent in Authenticate.
func (c *Client) Announce(id *ecdsa.PrivateKey, spki, serverID []byte) (*pb.E2EeKey, error) {
	if id == nil {
		return nil, identity.ErrBadKey
	}
	return c.AnnounceSigned(identity.KeySigner(id), spki, serverID)
}

// AnnounceSigned is Announce for an identity key held elsewhere (the native
// macOS client keeps it in Swift): sign signs the key transcript and must
// return the 64-byte P1363 r||s signature. It is called without the
// Client's lock held, so it may take its time; an error from it, or a
// signature of the wrong shape, fails the call and leaves the Client as it
// was.
func (c *Client) AnnounceSigned(sign identity.SignFunc, spki, serverID []byte) (*pb.E2EeKey, error) {
	dh, err := newDH()
	if err != nil {
		return nil, err
	}
	pub := dh.PublicKey().Bytes()
	sig, err := sign.Sign(e2ee.KeyTranscript(serverID, spki, pub))
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	defer c.unlock()
	c.resetLocked()
	c.conn = &conn{dh: dh, dhPublic: pub, serverID: slices.Clone(serverID)}
	return &pb.E2EeKey{DhPublic: slices.Clone(pub), Signature: sig}, nil
}

// Reset forgets everything: the session ended (a reconnect starts from
// nothing, with a new Announce).
func (c *Client) Reset() {
	c.mu.Lock()
	defer c.unlock()
	c.resetLocked()
}

func (c *Client) resetLocked() {
	for _, st := range c.streams {
		st.retire(&st.cur)
		st.retire(&st.next)
	}
	for s := range c.rx {
		c.dropRx(s)
	}
	for id := range c.loop {
		c.forgetKey(c.loop, id, nil)
	}
	c.conn = nil
	c.roster = newRoster()
	c.peers = map[uint32]*peer{}
	c.streams = map[uint8]*stream{}
	c.rx = map[uint32]*rxSender{}
	c.loop = map[uint32]*rxKey{}
	c.targets = map[uint32]*target{}
	c.targetsVersion++
	c.audienceCache = map[uint8]cachedAudience{}
	c.nextKeyID = 1
	c.answered = map[uint32]time.Time{}
	c.answerTimes = nil
	c.pending = map[uint32]*request{}
}

// Apply takes every ServerMessage after Announce, in order: the snapshot's
// ChannelState and UserState, ServerSync (which binds the session),
// deltas, E2eeSenderKey, E2eeKeyRequest and the Results of the Client's own
// requests (other messages are ignored). It returns the held frames that a
// sender key released, in arrival order; each is opened or, when it then
// fails a check, dropped.
func (c *Client) Apply(m *pb.ServerMessage) []Opened {
	c.mu.Lock()
	defer c.unlock()
	cn := c.conn
	if cn == nil || m == nil {
		return nil
	}
	if r := m.GetResult(); r != nil && m.Req != 0 {
		c.result(m.Req, r)
		return nil
	}
	switch v := m.Msg.(type) {
	case *pb.ServerMessage_ServerSync:
		cn.self = v.ServerSync.Session
		cn.synced = true
		c.roster.self = cn.self
		c.roster.version++
		// Definitions name session ids: forgotten with the connection.
		c.targets = map[uint32]*target{}
		c.targetsVersion++
		c.prewarm()
	case *pb.ServerMessage_UserState:
		if !c.roster.user(v.UserState) {
			// A fingerprint or agreement key replaced mid-session: the UI
			// may now show something other than what was verified. Never
			// trust that session again; its keys go, and every stream it
			// was in gets a new key at its next frame.
			s := v.UserState.Session
			c.warn("session %d changed its fingerprint or agreement key; it no longer gets or gives keys", s)
			delete(c.peers, s)
			c.dropRx(s)
		}
		c.prewarm()
	case *pb.ServerMessage_UserRemoved:
		c.forgetUser(v.UserRemoved.Session)
	case *pb.ServerMessage_ChannelState:
		c.roster.channel(v.ChannelState)
		c.prewarm()
	case *pb.ServerMessage_ChannelRemoved:
		c.roster.removeChannel(v.ChannelRemoved.ChannelId)
	case *pb.ServerMessage_SenderKey:
		if cn.synced {
			k := v.SenderKey
			return c.acceptKey(k.Sender, k.Stream, k.KeyId, k.Wrapped)
		}
	case *pb.ServerMessage_KeyRequest:
		if cn.synced {
			c.answerRequest(v.KeyRequest.Session)
		}
	}
	return nil
}

// prewarm verifies the peers of target 0's audience (your channel, its
// links, their listeners) as they appear, so the stream's audience is
// current. Peers elsewhere are verified only when they matter.
func (c *Client) prewarm() {
	if c.conn.synced {
		c.eligible(e2ee.StreamNormal)
	}
}

func (c *Client) forgetUser(s uint32) {
	c.roster.removeUser(s)
	delete(c.peers, s)
	delete(c.answered, s)
	c.dropRx(s)
}

// result settles one of this client's requests.
func (c *Client) result(req uint32, r *pb.Result) {
	p := c.pending[req]
	if p == nil {
		return
	}
	delete(c.pending, req)
	ok := r.Code == pb.Code_CODE_OK
	switch {
	case p.target != nil:
		c.settleTarget(p.tid, p.target, ok)
	case p.answer:
		if ok {
			c.st.KeysSent++
		}
	case p.key != nil:
		c.chunkDone(p.key, p.entries, ok)
	}
}

// Tick runs the timers: held frames past Options.Hold expire, refused
// distributions are retried, and requests without a Result past
// Options.RequestTimeout count as refused. Call it every 50 ms or so.
func (c *Client) Tick() {
	c.mu.Lock()
	defer c.unlock()
	if c.conn == nil {
		return
	}
	now := c.now()
	for req, p := range c.pending {
		if now.Sub(p.at) < c.opts.RequestTimeout {
			continue
		}
		delete(c.pending, req)
		switch {
		case p.target != nil:
			// The server never answered: keep following the latest sent.
		case p.key != nil && !p.answer:
			c.chunkDone(p.key, p.entries, false)
		}
	}
	for _, id := range sortedKeys(c.streams) {
		st := c.streams[id]
		for _, k := range []*txKey{st.cur, st.next} {
			if k != nil && !k.retryAt.IsZero() && !now.Before(k.retryAt) {
				k.retryAt = time.Time{}
				if k.raw != nil {
					c.distribute(k)
				}
			}
		}
	}
	c.sweepHeld(now)
}

// ─── voice targets ──────────────────────────────────────────────────────

// SetVoiceTarget sends VoiceTargetSet{id, targets} itself and makes the
// target's audience follow it at once (section 4.2): a narrowing takes
// effect before the server answers. A refusal, seen in Apply, goes back to
// the definition accepted before.
func (c *Client) SetVoiceTarget(id uint32, targets []*pb.VoiceTargetSet_Target) {
	c.mu.Lock()
	defer c.unlock()
	if c.conn == nil {
		return
	}
	s := c.propose(id, targets)
	c.send(&pb.ClientMessage{Msg: &pb.ClientMessage_VoiceTarget{VoiceTarget: &pb.VoiceTargetSet{Id: id, Targets: s.def}}},
		&request{target: s, tid: id})
}

// ProposeTarget is SetVoiceTarget for a caller that sends the
// VoiceTargetSet itself: call the returned function with whether the
// server accepted it.
func (c *Client) ProposeTarget(id uint32, targets []*pb.VoiceTargetSet_Target) (settle func(ok bool)) {
	c.mu.Lock()
	defer c.unlock()
	if c.conn == nil {
		return func(bool) {}
	}
	s := c.propose(id, targets)
	cn := c.conn
	return func(ok bool) {
		c.mu.Lock()
		defer c.unlock()
		if c.conn == cn {
			c.settleTarget(id, s, ok)
		}
	}
}

func (c *Client) propose(id uint32, targets []*pb.VoiceTargetSet_Target) *sentTarget {
	def := make([]*pb.VoiceTargetSet_Target, len(targets))
	for i, t := range targets {
		cp := &pb.VoiceTargetSet_Target{Sessions: slices.Clone(t.Sessions), Group: t.Group, Links: t.Links, Children: t.Children}
		if t.ChannelId != nil {
			ch := t.GetChannelId()
			cp.ChannelId = &ch
		}
		def[i] = cp
	}
	t := c.targets[id]
	if t == nil {
		t = &target{}
		c.targets[id] = t
	}
	s := &sentTarget{def: def}
	t.sent = append(t.sent, s)
	c.targetsVersion++
	return s
}

func (c *Client) settleTarget(id uint32, s *sentTarget, ok bool) {
	t := c.targets[id]
	if t == nil {
		return
	}
	i := slices.Index(t.sent, s)
	if i < 0 {
		return
	}
	t.sent = slices.Delete(t.sent, i, i+1)
	if ok {
		t.accepted = s.def
	}
	c.targetsVersion++
}

// targetDef is the definition a voice target's audience follows: the
// latest sent, else the accepted one.
func (c *Client) targetDef(id uint8) []*pb.VoiceTargetSet_Target {
	t := c.targets[uint32(id)]
	if t == nil {
		return nil
	}
	if len(t.sent) > 0 {
		return t.sent[len(t.sent)-1].def
	}
	return t.accepted
}

// ─── peers ──────────────────────────────────────────────────────────────

// peer verifies (once per connection) and returns a session's agreement
// key state; nil when the session has no key or is tainted.
func (c *Client) peer(s uint32) *peer {
	u := c.roster.users[s]
	if u == nil || u.key == nil || u.tainted {
		return nil
	}
	p := c.peers[s]
	if p != nil && p.key != u.key {
		p = nil
	}
	if p == nil {
		p = &peer{key: u.key, fingerprint: u.fingerprint}
		c.peers[s] = p
		if c.verify(s, p) {
			p.ok = true
			c.st.PeersVerified++
		} else {
			c.st.PeersFailed++
		}
	}
	return p
}

// verify applies section 2.1's checks and derives the two wrap keys.
func (c *Client) verify(s uint32, p *peer) bool {
	cn := c.conn
	k := p.key
	// Not our own key, nor one another live session announced (a replay
	// under a ghost session, D9).
	if slices.Equal(k.DhPublic, cn.dhPublic) {
		return false
	}
	for other, u := range c.roster.users {
		if other != s && u.key != nil && slices.Equal(u.key.DhPublic, k.DhPublic) {
			return false
		}
	}
	if len(k.IdentitySpki) != 91 || len(k.Signature) != 64 {
		return false
	}
	// The fingerprint the UI shows is the one bound into the transcript.
	if p.fingerprint == "" || string(identity.Fingerprint(k.IdentitySpki)) != p.fingerprint {
		return false
	}
	if e2ee.VerifyAgreementKey(k.IdentitySpki, cn.serverID, k.DhPublic, k.Signature) != nil {
		return false
	}
	pub, err := e2ee.ParseDHPublic(k.DhPublic)
	if err != nil {
		return false
	}
	if p.to, err = e2ee.WrapKey(cn.dh, pub, cn.dhPublic, k.DhPublic); err != nil {
		return false
	}
	if p.from, err = e2ee.WrapKey(cn.dh, pub, k.DhPublic, cn.dhPublic); err != nil {
		return false
	}
	return true
}

// audience is a stream's audience from the roster, cached until the roster
// or a voice target changes (R9).
func (c *Client) audience(stream uint8) map[uint32]struct{} {
	if stream == e2ee.StreamLoopback {
		return map[uint32]struct{}{}
	}
	if hit, ok := c.audienceCache[stream]; ok && hit.roster == c.roster.version && hit.targets == c.targetsVersion {
		return hit.set
	}
	set := c.roster.audience(stream, c.targetDef(stream))
	c.audienceCache[stream] = cachedAudience{roster: c.roster.version, targets: c.targetsVersion, set: set}
	return set
}

// eligible is a stream's audience among verified peers (verifying the
// others now).
func (c *Client) eligible(stream uint8) map[uint32]struct{} {
	out := map[uint32]struct{}{}
	for s := range c.audience(stream) {
		if p := c.peer(s); p != nil && p.ok {
			out[s] = struct{}{}
		}
	}
	return out
}

// ─── stats ──────────────────────────────────────────────────────────────

// Stats returns the counters and, per own stream, the key in use.
func (c *Client) Stats() Stats {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := c.st
	s.Streams = map[uint8]StreamStats{}
	for id, st := range c.streams {
		if st.cur != nil {
			s.Streams[id] = StreamStats{KeyID: st.cur.keyID, Audience: len(st.cur.recipients)}
		}
	}
	return s
}

// Session is the bound session id (0 before ServerSync).
func (c *Client) Session() uint32 {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn == nil {
		return 0
	}
	return c.conn.self
}

func sortedKeys[K uint8 | uint32, V any](m map[K]V) []K {
	out := make([]K, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}

func subset(a, b map[uint32]struct{}) bool {
	for x := range a {
		if _, ok := b[x]; !ok {
			return false
		}
	}
	return true
}

func setEq(a, b map[uint32]struct{}) bool { return len(a) == len(b) && subset(a, b) }

func zero(b []byte) {
	for i := range b {
		b[i] = 0
	}
}
