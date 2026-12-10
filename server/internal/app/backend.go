// The backend seam lives here (not in cmd/mumble-neo) so neotest runs the
// exact code path the binary runs.

package app

import (
	"context"
	"log/slog"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/monitor"
	"github.com/thenets/mumble-neo/server/internal/session"
	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/video"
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
	// Monitor collects the server status (session.Options.Monitor).
	Monitor *monitor.Monitor
	// Authenticated must be called once a session has passed the handshake,
	// so it stops counting against the transport's unauthenticated-session
	// cap (session.Options.Authenticated).
	Authenticated func(transport.Session)
}

// BackendFactory builds the Backend. ctx ends when the server shuts down.
type BackendFactory func(ctx context.Context, env BackendEnv) (Backend, error)

// NewSessionBackend is the factory the binary and neotest use: the session
// manager over the sqlite store in cfg.DataDir, the state actor and the voice
// router.
func NewSessionBackend(ctx context.Context, env BackendEnv) (Backend, error) {
	transcode, maxTranscoders, err := videoTranscoder(env.Config, env.Logger)
	if err != nil {
		return nil, err
	}
	tap, closeTap, err := voiceTapFromEnv(env.Logger)
	if err != nil {
		return nil, err
	}
	m, err := session.Start(ctx, session.Options{
		Config:        env.Config,
		Version:       env.Version,
		Authenticated: env.Authenticated,
		Logger:        env.Logger,
		Monitor:       env.Monitor,
		Blobs:         session.Blobs{},
		VoiceTap:      tap,
		Video: video.Options{
			Transcode: transcode, MaxTranscoders: maxTranscoders,
			MaxCameraTranscoders: int(env.Config.CameraTranscodeMax),
		},
	})
	if err != nil {
		closeTap()
		return nil, err
	}
	context.AfterFunc(ctx, closeTap)
	go session.RunBlobGC(ctx, m, time.Hour)
	return m, nil
}

var _ Backend = (*session.Manager)(nil)
