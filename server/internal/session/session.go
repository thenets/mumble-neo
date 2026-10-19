// Package session runs one WebTransport session end to end: it accepts the
// control stream, performs Hello -> ServerHello (32-byte challenge,
// server_id) -> Authenticate within the 5 s / 10 s deadlines, verifies the
// signature over identity.Transcript, submits state.Join, then runs the
// control read loop (Request commands), a bounded non-blocking outbound
// queue (implements state.Conn), the datagram reader (voice to
// voice.Router.Route, pings echoed inline), the voice fallback streams
// (0x03 in, 0x13 out; implements voice.Sink) and up to wire.MaxBlobStreams
// blob streams (0x01 fetch from the store, 0x02 upload into it, then
// state.BlobUploaded).
//
// Wave 2 (agent 8: state/ session/ ratelimit/) owns this package; blob
// streams are filled in by the Wave 3 blobs agent.
package session

import (
	"log/slog"

	"github.com/mumble-neo/server/internal/config"
	"github.com/mumble-neo/server/internal/state"
	"github.com/mumble-neo/server/internal/store"
	"github.com/mumble-neo/server/internal/transport"
	"github.com/mumble-neo/server/internal/voice"
	"github.com/mumble-neo/server/internal/wire"
)

// Options configures a Manager.
type Options struct {
	Config   *config.Config
	Actor    *state.Actor
	Store    store.Store
	Router   *voice.Router
	ServerID []byte
	// Version is the server version sent in ServerHello.
	Version string
	// Authenticated is called once a session is admitted (transport uses it
	// for its unauthenticated-session cap). May be nil.
	Authenticated func(transport.Session)
	Logger        *slog.Logger
	// OutboundQueue is the per-session control frame queue length (default 1024).
	OutboundQueue int
}

// Manager serves sessions; it implements transport.Handler.
type Manager struct {
	opts Options
}

var _ transport.Handler = (*Manager)(nil)

// NewManager returns a Manager.
func NewManager(opts Options) *Manager { return &Manager{opts: opts} }

// ServeSession implements transport.Handler.
func (m *Manager) ServeSession(s transport.Session) {
	_ = s.CloseWithError(wire.CloseUnimplemented, "session handling is not implemented yet")
}
