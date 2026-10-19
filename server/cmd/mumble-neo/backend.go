// Wave 1 (agent 3: transport/ certs/ web/ cmd/) owns this file. Wave 2
// replaces newBackend's body; nothing else in cmd/ needs to change.

package main

import (
	"context"
	"log/slog"
	"time"

	"github.com/mumble-neo/server/internal/config"
	"github.com/mumble-neo/server/internal/transport"
	"github.com/mumble-neo/server/internal/wire"
)

// Backend is the session layer the server runs behind the transport: the
// store, the state actor, the voice router and the session manager. Run
// builds it through a BackendFactory after the configuration and certificates
// are ready and before any listener accepts a connection.
//
// If the Backend also implements `Sessions() int`, /healthz reports that
// (admitted users); otherwise it reports the transport's live sessions.
type Backend interface {
	// Handler serves every accepted WebTransport session (session.Manager).
	transport.Handler
	// StoreOK feeds /healthz: false turns it into 503 "degraded".
	StoreOK() bool
	// Close releases the backend (flush and close the store). Run calls it
	// after the transport has closed every session.
	Close() error
}

// BackendEnv is what Run hands a BackendFactory.
type BackendEnv struct {
	Config          *config.Config
	Version, Commit string
	Logger          *slog.Logger
	// Authenticated must be called once a session has passed the handshake,
	// so it stops counting against the transport's unauthenticated-session
	// cap (session.Options.Authenticated).
	Authenticated func(transport.Session)
}

// BackendFactory builds the Backend. ctx ends when the server shuts down.
type BackendFactory func(ctx context.Context, env BackendEnv) (Backend, error)

// newBackend is the factory main uses.
//
// TODO(Wave 2): open the store (sqlite in cfg.DataDir), start the state
// actor and voice router, and return a Backend wrapping session.NewManager
// with Options.Authenticated = env.Authenticated.
var newBackend BackendFactory = newUnimplementedBackend

// unimplementedBackend accepts the control stream and closes the session
// with wire.CloseUnimplemented, so clients get a clean, recognisable refusal
// until the session layer exists.
type unimplementedBackend struct{ log *slog.Logger }

func newUnimplementedBackend(_ context.Context, env BackendEnv) (Backend, error) {
	env.Logger.Warn("session layer not implemented yet: every WebTransport session is closed with code 4 (unimplemented)")
	return unimplementedBackend{log: env.Logger}, nil
}

func (b unimplementedBackend) ServeSession(s transport.Session) {
	ctx, cancel := context.WithTimeout(s.Context(), 10*time.Second)
	defer cancel()
	if _, _, err := s.AcceptStream(ctx); err != nil {
		_ = s.CloseWithError(wire.CloseProtocolError, "no control stream")
		return
	}
	_ = s.CloseWithError(wire.CloseUnimplemented, "session handling is not implemented yet")
}

func (unimplementedBackend) StoreOK() bool { return true }
func (unimplementedBackend) Close() error  { return nil }
