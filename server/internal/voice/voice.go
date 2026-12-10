// Package voice is the voice hot path. The state actor resolves every
// routing decision (channels, links, listeners, voice targets, ACL Speak /
// Whisper, group filters, deafness, mute/suppress, plugin contexts) into an
// immutable Snapshot after each inbox drain (Builder.Build) and publishes it
// (Router.Publish); datagram readers call Router.Route, which loads the
// snapshot atomically and fans the frame out with no locks, no ACL
// evaluation and no allocation.
package voice

import (
	"errors"
	"sync/atomic"
	"time"

	"github.com/thenets/mumble-neo/server/internal/e2ee"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/opus"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Errors returned by Route. None is fatal: the caller counts or ignores them.
// Malformed datagrams return the wire package's parse error unchanged
// (wire.ErrShortDatagram, wire.ErrReservedFlags, ...).
var (
	// ErrUnknownSender: the session is not in the snapshot (not yet synced or gone).
	ErrUnknownSender = errors.New("voice: sender not in snapshot")
	// ErrCannotTransmit: muted, self-muted, suppressed or deafened by an admin.
	ErrCannotTransmit = errors.New("voice: sender may not transmit")
	// ErrNoSuchTarget: voice target id not defined.
	ErrNoSuchTarget = errors.New("voice: undefined voice target")
	// ErrBandwidth: the sender exceeded max_bandwidth.
	ErrBandwidth = errors.New("voice: bandwidth exceeded")
	// ErrBadBody: the body is not the size of an end-to-end encrypted
	// frame (MinBody..MaxBody bytes). The server cannot read the audio
	// inside (docs/e2ee.md); recipients check that it is one 20 ms Opus
	// packet once they have decrypted it.
	ErrBadBody = errors.New("voice: body is not an encrypted frame")
)

// FrameDuration is the only Opus packet duration the protocol carries: every
// voice frame is 20 ms, so seq always advances by 2 (10 ms units) per frame.
const FrameDuration = 20 * time.Millisecond

// Body size limits of an end-to-end encrypted frame (docs/e2ee.md section
// 3.1): key id and counter, then the AES-GCM ciphertext of at most one
// opus.MaxPacketBytes packet and its tag. A terminator's empty packet makes
// the smallest body.
const (
	MinBody = e2ee.MinBody
	MaxBody = e2ee.BodyHeaderSize + opus.MaxPacketBytes + e2ee.TagSize
)

// BodyOK reports whether body has the size of an encrypted frame. It is all
// the server can check: the audio inside is not readable to it.
func BodyOK(body []byte) bool { return len(body) >= MinBody && len(body) <= MaxBody }

// MaxRelayBody is the largest s->c voice body the router can produce: header,
// context, a 5-byte sender varint, seq, a sealed position and MaxBody (the
// router refuses larger bodies). It is below wire.MaxVoiceBody by
// construction, so a relayed frame always fits a client's fallback reader.
const MaxRelayBody = 1 + 1 + 5 + 2 + wire.PositionSize + MaxBody

var _ = [wire.MaxVoiceBody - MaxRelayBody]struct{}{} // compile-time MaxRelayBody <= MaxVoiceBody

// The router treats positions and bodies as opaque, but their sizes are the
// scheme's (docs/e2ee.md): compile-time wire.PositionSize == e2ee.PositionSize.
var (
	_ = [wire.PositionSize - e2ee.PositionSize]struct{}{}
	_ = [e2ee.PositionSize - wire.PositionSize]struct{}{}
)

// ErrDatagramTooLarge is what a Sink's SendDatagram returns (or wraps, for
// errors.Is) when the connection's current datagram limit is below len(b),
// e.g. quic-go's *DatagramTooLargeError translated by the session layer. The
// router then retries the same bytes on SendFallback.
var ErrDatagramTooLarge = wire.ErrDatagramTooLarge

// Sink delivers s->c voice bodies to one session. The session layer
// implements it. Every method must be safe for concurrent use (many senders'
// readers route to the same recipient) and must never block: drop under
// backpressure and return an error. b is only valid during the call; copy it
// if it is kept (quic-go's SendDatagram copies).
type Sink interface {
	// SendDatagram sends b as one QUIC datagram.
	SendDatagram(b []byte) error
	// SendFallback writes b on the session's 0x13 voice fallback stream
	// (framed with wire.AppendVoiceStreamBody by the implementation).
	SendFallback(b []byte) error
	// MaxDatagramSize is the largest datagram SendDatagram can take right
	// now; 0 when the client has no datagram support (Hello.max_datagram_size
	// 0). The router never sends a datagram over wire.MaxVoiceDatagram.
	MaxDatagramSize() int
}

// Snapshot is an immutable routing table built by Builder.Build. Never
// mutate one after Publish; build a new one.
//
// Layout: entries is a dense array of sessions; senders look themselves up
// through a dense session-id index (or a map when ids are sparse). Each
// entry points at a shared audience for target 0 (one per distinct
// "channel + linked channels with Speak" set, deduplicated, deaf recipients
// excluded) and at its own resolved voice targets 1..30.
type Snapshot struct {
	// Version is the state_version it was built at.
	Version uint64

	entries []entry
	dense   []int32 // session id -> entries index+1 (0 = absent), when ids are dense
	sparse  map[model.SessionID]int32
}

// recipient is one prebuilt delivery: an entries index and the s->c context.
type recipient struct {
	idx uint32
	ctx uint8
}

type target struct {
	defined bool
	rcpts   []recipient
}

type entry struct {
	session model.SessionID
	channel model.ChannelID
	sink    Sink
	// canTransmit: none of mute, deaf, suppress, self-mute, self-deaf.
	canTransmit bool
	deaf        bool // deaf or self-deaf: never a recipient
	priority    bool // informational; priority is applied by clients from UserState
	// pctx is the interned plugin context (0 = none).
	pctx   uint32
	bucket *Bucket
	// audience is target 0's recipient list (shared between senders with the
	// same speak set; contains the sender itself, skipped at route time).
	audience []recipient
	// targets[i] is voice target i+1; nil when the session defined none.
	targets *[wire.TargetLastVoiceTarget]target
}

func (s *Snapshot) lookup(id model.SessionID) (int, bool) {
	if s.sparse != nil {
		i, ok := s.sparse[id]
		return int(i), ok
	}
	if int(id) < len(s.dense) {
		if i := s.dense[id]; i != 0 {
			return int(i - 1), true
		}
	}
	return 0, false
}

// Len is the number of sessions in the snapshot.
func (s *Snapshot) Len() int { return len(s.entries) }

// Recipient is one delivery Route would make, as reported by Recipients.
type Recipient struct {
	Session model.SessionID
	Context uint8 // wire.Context*
	// KeepPosition: sender and recipient share a non-empty plugin context,
	// so a position in the frame would be forwarded.
	KeepPosition bool
}

// Recipients reports who a frame from sender with target would reach, in
// delivery order. It is for tests and diagnostics (it allocates); Route does
// not use it. It returns ErrUnknownSender, ErrCannotTransmit or
// ErrNoSuchTarget exactly when Route would drop for that reason.
func (s *Snapshot) Recipients(sender model.SessionID, tgt uint8) ([]Recipient, error) {
	si, ok := s.lookup(sender)
	if !ok {
		return nil, ErrUnknownSender
	}
	e := &s.entries[si]
	if !e.canTransmit {
		return nil, ErrCannotTransmit
	}
	if tgt == wire.TargetLoopback {
		return []Recipient{{Session: sender, Context: wire.ContextLoopback, KeepPosition: true}}, nil
	}
	list, err := e.list(tgt)
	if err != nil {
		return nil, err
	}
	var out []Recipient
	for _, r := range list {
		if int(r.idx) == si {
			continue
		}
		d := &s.entries[r.idx]
		out = append(out, Recipient{
			Session:      d.session,
			Context:      r.ctx,
			KeepPosition: e.pctx != 0 && d.pctx == e.pctx,
		})
	}
	return out, nil
}

// list returns the prebuilt recipient list for target 0 or 1..30 (loopback
// is handled by the caller).
func (e *entry) list(tgt uint8) ([]recipient, error) {
	if tgt == wire.TargetNormal {
		return e.audience, nil
	}
	if tgt <= wire.TargetLastVoiceTarget {
		if e.targets == nil || !e.targets[tgt-1].defined {
			return nil, ErrNoSuchTarget
		}
		return e.targets[tgt-1].rcpts, nil
	}
	return nil, wire.ErrBadTarget
}

// Router routes c->s voice datagrams using the latest published Snapshot.
// Route is safe for concurrent use; Publish may run concurrently with it.
type Router struct {
	snap atomic.Pointer[Snapshot]
	now  func() int64 // monotonic nanoseconds; tests override

	received, forwarded, fallback, sendErrors            atomic.Uint64
	malformed, unknown, muted, badBody, noTarget, bwDrop atomic.Uint64
}

// NewRouter returns a router with an empty snapshot.
func NewRouter() *Router {
	r := &Router{now: monoNow}
	r.snap.Store(&Snapshot{})
	return r
}

// Publish atomically replaces the routing table (called by the actor).
func (r *Router) Publish(s *Snapshot) { r.snap.Store(s) }

// Snapshot returns the current routing table.
func (r *Router) Snapshot() *Snapshot { return r.snap.Load() }

// Stats are cumulative router counters.
type Stats struct {
	// Received counts Route calls.
	Received uint64
	// Forwarded counts deliveries accepted by a sink (datagram or fallback).
	Forwarded uint64
	// Fallback counts deliveries that went on the fallback stream.
	Fallback uint64
	// SendErrors counts deliveries a sink refused (backpressure, closed).
	SendErrors uint64
	// Dropped is the sum of the per-reason drop counters below.
	Dropped uint64

	Malformed, UnknownSender, CannotTransmit, BadBody, NoSuchTarget, Bandwidth uint64
}

// Stats returns the cumulative counters.
func (r *Router) Stats() Stats {
	s := Stats{
		Received:       r.received.Load(),
		Forwarded:      r.forwarded.Load(),
		Fallback:       r.fallback.Load(),
		SendErrors:     r.sendErrors.Load(),
		Malformed:      r.malformed.Load(),
		UnknownSender:  r.unknown.Load(),
		CannotTransmit: r.muted.Load(),
		BadBody:        r.badBody.Load(),
		NoSuchTarget:   r.noTarget.Load(),
		Bandwidth:      r.bwDrop.Load(),
	}
	s.Dropped = s.Malformed + s.UnknownSender + s.CannotTransmit + s.BadBody + s.NoSuchTarget + s.Bandwidth
	return s
}
