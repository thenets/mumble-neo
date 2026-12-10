// Package session runs one WebTransport session end to end: it accepts the
// control stream, performs Hello -> ServerHello (32-byte challenge,
// server_id) -> Authenticate within the 5 s / 10 s deadlines, verifies the
// signature over identity.Transcript, submits state.Join, then runs the
// control read loop (rate limits, Request commands), a bounded non-blocking
// outbound queue drained by one writer that batches frames (implements
// state.Conn), the datagram reader (voice to voice.Router.Route, pings
// echoed inline, share audio to video.Relay.RouteShareAudio), the voice
// fallback streams (0x03 in, 0x13 out; implements voice.Sink), the screen
// sharing video streams (up to wire.MaxVideoUpStreams 0x04 in, handed to
// video.Relay.ServeUp; 0x14 out, implements video.Sink) and up to
// wire.MaxBlobStreams blob streams handed to a pluggable BlobHandler.
//
// Manager owns the whole backend: store, state actor, voice router, video
// relay; it
// implements the cmd Backend interface (ServeSession, StoreOK, Close,
// Sessions).
package session

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/monitor"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/state"
	"github.com/thenets/mumble-neo/server/internal/store"
	"github.com/thenets/mumble-neo/server/internal/store/sqlite"
	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/video"
	"github.com/thenets/mumble-neo/server/internal/voice"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Options configures a Manager.
type Options struct {
	Config *config.Config
	// Store is used as is when set (and not closed by Close); otherwise
	// Start opens the sqlite store in Config.DataDir and Close closes it.
	Store store.Store
	// Version is the server version sent in ServerHello.
	Version string
	// Authenticated is called once a session is admitted (transport uses it
	// for its unauthenticated-session cap). May be nil.
	Authenticated func(transport.Session)
	Logger        *slog.Logger
	// OutboundQueue is the per-session control frame queue length (default
	// 1024 frames). A full queue removes the session as SLOW_CONSUMER.
	OutboundQueue int
	// Blobs serves blob streams (0x01 / 0x02). nil answers every blob
	// request with CODE_UNIMPLEMENTED.
	Blobs BlobHandler
	// Now is the actor's clock (tests).
	Now func() time.Time
	// Observer receives state events (tests, metrics). See state.Options.
	Observer func(state.Event)

	// HelloTimeout / AuthTimeout override the handshake deadlines (tests).
	HelloTimeout, AuthTimeout time.Duration
	// UploadGrace, UploadCheckEvery and UploadMinRate override the blob
	// upload throughput floor (tests): after UploadGrace, every
	// UploadCheckEvery must have brought UploadMinRate bytes/s.
	UploadGrace, UploadCheckEvery time.Duration
	UploadMinRate                 int
	// Video tunes the screen sharing relay (tests: queue size).
	Video video.Options
	// Monitor collects the server status (ServerStatusGet). nil: Start
	// makes one. Start runs its sampler (Monitor.Run is idempotent).
	Monitor *monitor.Monitor
	// VoiceTap, when set, sees every c->s voice and share audio body the
	// router or the relay accepted, i.e. what the server relays (the
	// browser suites check it is not readable audio, docs/e2ee.md). body is
	// only valid during the call. A test hook: nil in production.
	VoiceTap func(from model.SessionID, body []byte)
}

// Handshake deadlines.
const (
	DefaultHelloTimeout = 5 * time.Second
	DefaultAuthTimeout  = 10 * time.Second
	// rejectLinger is how long a rejected or removed session waits for the
	// client to close after the last frame before the server closes it.
	rejectLinger = 250 * time.Millisecond
)

// Manager serves sessions; it implements transport.Handler and the cmd
// Backend interface.
type Manager struct {
	opts     Options
	log      *slog.Logger
	st       store.Store
	ownStore bool
	router   *voice.Router
	video    *video.Relay
	actor    *state.Actor
	mon      *monitor.Monitor
	serverID []byte

	cancel   context.CancelFunc
	runErr   chan error
	admitted atomic.Int64
	wg       sync.WaitGroup
	closed   atomic.Bool
	blobs    blobLimits
}

var _ transport.Handler = (*Manager)(nil)

// Start opens the store (unless given), builds the router and the state
// actor and starts the actor. ctx bounds the actor's life (Close also stops
// it).
func Start(ctx context.Context, opts Options) (*Manager, error) {
	if opts.Config == nil {
		return nil, errors.New("session: Config is required")
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	if opts.OutboundQueue <= 0 {
		opts.OutboundQueue = 1024
	}
	if opts.HelloTimeout <= 0 {
		opts.HelloTimeout = DefaultHelloTimeout
	}
	if opts.AuthTimeout <= 0 {
		opts.AuthTimeout = DefaultAuthTimeout
	}
	if opts.Blobs == nil {
		opts.Blobs = UnimplementedBlobs{}
	}
	if opts.Video.Logger == nil {
		opts.Video.Logger = opts.Logger
	}
	if opts.Monitor == nil {
		opts.Monitor = monitor.New(monitor.Options{Version: opts.Version, DataDir: opts.Config.DataDir})
	}
	m := &Manager{opts: opts, log: opts.Logger, st: opts.Store, router: voice.NewRouter(),
		video: video.NewRelay(opts.Video), mon: opts.Monitor}
	if m.st == nil {
		s, err := sqlite.OpenDir(ctx, opts.Config.DataDir)
		if err != nil {
			return nil, fmt.Errorf("open store in %s: %w", opts.Config.DataDir, err)
		}
		m.st, m.ownStore = s, true
	}
	fail := func(err error) (*Manager, error) {
		if m.ownStore {
			_ = m.st.Close()
		}
		return nil, err
	}
	idHex, err := m.st.GetMeta(ctx, store.MetaServerID)
	if err != nil {
		return fail(fmt.Errorf("read server id: %w", err))
	}
	if m.serverID, err = hex.DecodeString(idHex); err != nil || len(m.serverID) != 16 {
		return fail(fmt.Errorf("server id %q is not 16 hex bytes", idHex))
	}
	m.actor, err = state.New(state.Options{
		Config:    opts.Config,
		Store:     m.st,
		Router:    m.router,
		Video:     m.video,
		Transcode: m.video.Transcoding(),
		ServerID:  m.serverID,
		Logger:    opts.Logger,
		Now:       opts.Now,
		Monitor:   m.mon,
		InboxSize: state.DefaultInboxSize,
		Observer:  opts.Observer,
	})
	if err != nil {
		return fail(err)
	}
	actor := m.actor
	m.video.SetHooks(video.Hooks{
		Keyframe:  func(id uint32, layer int) { actor.TrySubmit(&state.ShareKeyframe{Share: id, Layer: layer}) },
		StruckOut: func(id uint32) { actor.TrySubmit(&state.ShareStruckOut{Share: id}) },
	})
	maxTC := opts.Video.MaxTranscoders
	if maxTC <= 0 {
		maxTC = video.DefaultMaxTranscoders
	}
	maxCamTC := opts.Video.MaxCameraTranscoders
	if maxCamTC <= 0 {
		maxCamTC = video.DefaultMaxTranscoders
	}
	m.mon.SetBackend(monitor.Backend{
		Config:               actor.Config,
		Video:                m.video.Stats,
		Camera:               func() video.Stats { return m.video.KindStats(video.KindCamera) },
		Transcoding:          m.video.Transcoding(),
		MaxTranscoders:       maxTC,
		MaxCameraTranscoders: maxCamTC,
		Queue:                actor.InboxLen,
		StoreCheck: func(ctx context.Context) error {
			_, err := m.st.GetMeta(ctx, store.MetaServerID)
			return err
		},
	})
	actx, cancel := context.WithCancel(ctx)
	m.cancel = cancel
	m.mon.Run(actx)
	m.runErr = make(chan error, 1)
	go func() { m.runErr <- m.actor.Run(actx) }()
	return m, nil
}

// Actor is the state actor (for blob handlers and tests).
func (m *Manager) Actor() *state.Actor { return m.actor }

// Monitor is the server status collector.
func (m *Manager) Monitor() *monitor.Monitor { return m.mon }

// Router is the voice router.
func (m *Manager) Router() *voice.Router { return m.router }

// Video is the screen sharing relay.
func (m *Manager) Video() *video.Relay { return m.video }

// Store is the store.
func (m *Manager) Store() store.Store { return m.st }

// Config is the configuration in effect: the flags with the runtime
// settings an admin stored over them (state.Actor.Config). It changes while
// the server runs, so read it where it is used rather than keeping it; the
// value itself is never modified.
func (m *Manager) Config() *config.Config { return m.actor.Config() }

// Logger is the manager's logger.
func (m *Manager) Logger() *slog.Logger { return m.log }

// BootstrapToken is the admin bootstrap token armed at this start ("" if
// none).
func (m *Manager) BootstrapToken() string { return m.actor.BootstrapToken() }

// Sessions is the number of admitted sessions (for /healthz).
func (m *Manager) Sessions() int { return int(m.admitted.Load()) }

// StoreOK reports whether the store answers (for /healthz).
func (m *Manager) StoreOK() bool {
	if m.closed.Load() {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, err := m.st.GetMeta(ctx, store.MetaServerID)
	return err == nil
}

// Close stops the actor (every session is removed with SHUTDOWN and
// last-seen data is flushed), waits for session goroutines briefly and
// closes the store if Start opened it.
func (m *Manager) Close() error {
	if !m.closed.CompareAndSwap(false, true) {
		return nil
	}
	m.cancel()
	err := <-m.runErr
	waited := make(chan struct{})
	go func() { m.wg.Wait(); close(waited) }()
	select {
	case <-waited:
	case <-time.After(3 * time.Second):
		m.log.Warn("session: some sessions did not finish before shutdown")
	}
	if m.ownStore {
		if cerr := m.st.Close(); cerr != nil && err == nil {
			err = cerr
		}
	}
	return err
}

// ServeSession implements transport.Handler.
func (m *Manager) ServeSession(s transport.Session) {
	if m.closed.Load() {
		_ = s.CloseWithError(wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_SHUTDOWN), "server shutting down")
		return
	}
	m.wg.Add(1)
	defer m.wg.Done()
	c := newConn(m, s)
	c.serve()
}
