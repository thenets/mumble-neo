// Package voice is the voice hot path. The state actor resolves every
// routing decision (channels, links, listeners, voice targets, ACL Speak /
// Whisper, deafness, mute/suppress, plugin contexts) into an immutable
// Snapshot after each inbox drain and publishes it; datagram readers call
// Router.Route, which loads the snapshot atomically and fans the frame out
// with no locks and no ACL evaluation.
//
// Wave 0 owns the types in this file; Wave 1 (agent 5: voice/ opus/) owns
// router.go and bucket.go.
package voice

import (
	"errors"
	"sync/atomic"

	"github.com/mumble-neo/server/internal/model"
)

// Errors returned by Route (the caller counts them; none is fatal).
var (
	ErrUnimplemented = errors.New("voice: unimplemented (Wave 1)")
	// ErrUnknownSender: the session is not in the snapshot (not yet synced or gone).
	ErrUnknownSender = errors.New("voice: sender not in snapshot")
	// ErrCannotTransmit: muted, self-muted or suppressed.
	ErrCannotTransmit = errors.New("voice: sender may not transmit")
	// ErrNoSuchTarget: voice target id not defined.
	ErrNoSuchTarget = errors.New("voice: undefined voice target")
	// ErrBandwidth: the sender exceeded max_bandwidth.
	ErrBandwidth = errors.New("voice: bandwidth exceeded")
)

// Sink delivers an s->c voice datagram body to one session. The session
// layer implements it: a QUIC datagram when it fits (<= wire.MaxVoiceDatagram
// and datagrams are supported), otherwise the 0x13 fallback stream. It must
// never block; it drops under backpressure. b is only valid during the call.
type Sink interface {
	SendVoice(b []byte) error
}

// Route is one recipient of a sender's frames for one target.
type Route struct {
	To      model.SessionID
	Sink    Sink
	Context uint8 // wire.Context*
	// KeepPosition: sender and recipient share a plugin context, so the
	// position is forwarded; otherwise it is stripped.
	KeepPosition bool
}

// Sender is everything the router needs about a session that talks.
type Sender struct {
	Session model.SessionID
	// Sink is the sender's own sink (loopback, target 31).
	Sink Sink
	// CanTransmit is false while muted, self-muted, suppressed or deafened.
	CanTransmit bool
	// Routes[0] is normal talk (channel + links where Speak + listeners);
	// Routes[1..30] are the resolved voice targets (nil = undefined).
	// Deafened recipients are already excluded.
	Routes [31][]Route
	// Bandwidth is the sender's token bucket; the actor keeps the same
	// pointer across snapshots. nil = unlimited.
	Bandwidth *Bucket
}

// Snapshot is an immutable routing table. Never mutate one after Publish.
type Snapshot struct {
	// Version is the state_version it was built at.
	Version uint64
	Senders map[model.SessionID]*Sender
}

// Router routes c->s voice datagrams using the latest published Snapshot.
type Router struct {
	snap atomic.Pointer[Snapshot]
}

// NewRouter returns a router with an empty snapshot.
func NewRouter() *Router {
	r := &Router{}
	r.snap.Store(&Snapshot{Senders: map[model.SessionID]*Sender{}})
	return r
}

// Publish atomically replaces the routing table (called by the actor).
func (r *Router) Publish(s *Snapshot) { r.snap.Store(s) }

// Snapshot returns the current routing table.
func (r *Router) Snapshot() *Snapshot { return r.snap.Load() }

// Stats are cumulative router counters.
type Stats struct {
	Received, Forwarded, Dropped uint64
}
