// Package gatewaytest serves the real gateway to integration tests.
//
// It deliberately wraps internal/gateway rather than building a handler itself.
// The whole reason that package exists is that a test which assembles its own
// routes is free to drift from the binary: a route added to the gateway would
// not break any test, and a route a test leaned on could disappear silently.
// Serving gateway.Handler means the only thing that passes is the shipped path.
package gatewaytest

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/mumble-neo/gateway/internal/auth"
	"github.com/mumble-neo/gateway/internal/gateway"
	"github.com/mumble-neo/gateway/internal/hub"
	"github.com/mumble-neo/gateway/internal/voicemap"
)

// Server is a running gateway on an ephemeral port.
type Server struct {
	// URL is the http origin, e.g. http://127.0.0.1:34567
	URL string
	// WSURL is the signalling websocket, e.g. ws://127.0.0.1:34567/ws
	WSURL string
	// Addr is the Mumble server the gateway was configured to front.
	Addr string
	// Password is the Mumble server password in use, empty for guest access.
	Password string
	// Slots is the number of voice slots the gateway was built with.
	Slots int
	// DataDir is the gateway's data directory, empty when SSO is off and
	// none was given.
	DataDir string

	gw    *gateway.Gateway
	srv   *httptest.Server
	track *trackingListener
	log   *slog.Logger

	mu     sync.Mutex
	closed bool
}

// config collects the knobs a test may want to turn.
type config struct {
	mumbleAddr     string
	password       string
	slots          int
	servers        []hub.Server
	allowAnyServer bool
	allowAnyOrigin bool
	maxNameLength  int
	icePortMin     uint16
	icePortMax     uint16
	verbose        bool
	auth           *auth.Config
	dataDir        string
	logTo          io.Writer
}

// WithAuth turns single sign-on on. An empty RedirectURL is filled in with the
// gateway's own <URL>/auth/callback, which is only known once it listens; the
// test registers that URL with its fake provider (Server.CallbackURL).
// Without WithDataDir a temporary directory is used.
func WithAuth(cfg auth.Config) Option {
	return func(c *config) { c.auth = &cfg }
}

// WithDataDir sets the gateway's data directory (session key, certificates).
// Reusing one across two gateways is how a test simulates a restart.
func WithDataDir(dir string) Option { return func(c *config) { c.dataDir = dir } }

// WithLogOutput also writes the gateway's log (at info) to w, for a test that
// asserts on what is and is not logged.
func WithLogOutput(w io.Writer) Option { return func(c *config) { c.logTo = w } }

// Option customises the gateway a test asks for.
type Option func(*config)

// WithSlots sets the number of simultaneous speakers the gateway renders. This
// is the flag that decides how many independent audio tracks are negotiated, so
// tests that care about capacity must set it explicitly rather than inherit the
// default.
func WithSlots(n int) Option { return func(c *config) { c.slots = n } }

// WithMumbleAddr points the gateway at a specific Mumble server, which is how a
// test points it at an impairment proxy instead of the server directly.
func WithMumbleAddr(addr string) Option { return func(c *config) { c.mumbleAddr = addr } }

// WithPassword makes the gateway authenticate against a Mumble server that
// requires one.
func WithPassword(password string) Option { return func(c *config) { c.password = password } }

// WithServers offers a named list instead of the single default entry.
func WithServers(servers ...hub.Server) Option {
	return func(c *config) {
		c.servers = servers
		c.allowAnyServer = false
	}
}

// WithAllowAnyServer controls whether a browser may reach an address the
// gateway was not configured with.
func WithAllowAnyServer(allow bool) Option {
	return func(c *config) { c.allowAnyServer = allow }
}

// WithAllowAnyOrigin relaxes the websocket origin check.
func WithAllowAnyOrigin(allow bool) Option {
	return func(c *config) { c.allowAnyOrigin = allow }
}

// WithMaxNameLength bounds display names.
func WithMaxNameLength(n int) Option { return func(c *config) { c.maxNameLength = n } }

// WithICEPortRange bounds the UDP ports WebRTC may bind, so a parallel test run
// cannot exhaust the ephemeral range.
func WithICEPortRange(min, max uint16) Option {
	return func(c *config) { c.icePortMin, c.icePortMax = min, max }
}

// Verbose sends the gateway's own log to the test output, for diagnosing a
// scenario that failed for no visible reason.
func Verbose() Option { return func(c *config) { c.verbose = true } }

// Start builds and serves a gateway, stopping it when the test finishes.
func Start(t *testing.T, opts ...Option) *Server {
	t.Helper()

	cfg := &config{
		mumbleAddr: "127.0.0.1:64738",
		slots:      voicemap.DefaultSlots,
		// Mirrors the shipped default. Tests that want a closed world set it
		// explicitly; leaving it on matches what a developer gets.
		allowAnyServer: true,
	}
	for _, o := range opts {
		o(cfg)
	}

	level := slog.LevelWarn
	var out io.Writer = io.Discard
	if cfg.verbose {
		level = slog.LevelDebug
		out = testWriter{t}
	}
	if cfg.logTo != nil {
		out = io.MultiWriter(out, cfg.logTo)
		level = min(level, slog.LevelInfo)
	}
	log := slog.New(slog.NewTextHandler(out, &slog.HandlerOptions{Level: level}))

	// Listening comes first so the gateway's own URL is known before it is
	// built: SSO's redirect URL has to name it.
	ln := mustListen(t)
	baseURL := "http://" + ln.Addr().String()
	var authCfg auth.Config
	dataDir := cfg.dataDir
	if cfg.auth != nil {
		authCfg = *cfg.auth
		if authCfg.RedirectURL == "" {
			authCfg.RedirectURL = baseURL + "/auth/callback"
		}
		if dataDir == "" {
			dataDir = t.TempDir()
		}
	}

	gw, err := gateway.New(gateway.Config{
		Auth:           authCfg,
		DataDir:        dataDir,
		MumbleAddr:     cfg.mumbleAddr,
		Servers:        cfg.servers,
		ServerPassword: cfg.password,
		AllowAnyServer: cfg.allowAnyServer,
		AllowAnyOrigin: cfg.allowAnyOrigin,
		DefaultName:    "guest",
		Transport:      "webrtc",
		Slots:          cfg.slots,
		UDPPortMin:     cfg.icePortMin,
		UDPPortMax:     cfg.icePortMax,
		MaxNameLength:  cfg.maxNameLength,
		Log:            log,
	})
	if err != nil {
		_ = ln.Close()
		t.Fatalf("gatewaytest: build gateway: %v", err)
	}

	// The full handler, frontend included. The API-only handler would be enough
	// for signalling, but serving the real one also means a request for an
	// unknown path behaves as it does in production rather than 404ing.
	//
	// The listener is wrapped rather than letting httptest own it, because a
	// websocket upgrade hijacks the connection: it leaves httptest's connection
	// bookkeeping, so CloseClientConnections cannot reach it. Wrapping the
	// listener catches every connection including hijacked ones, which is what
	// makes Kill mean what it says.
	tracking := &trackingListener{Listener: ln}
	srv := httptest.NewUnstartedServer(gw.Handler())
	srv.Listener = tracking
	srv.Start()

	s := &Server{
		URL:      srv.URL,
		WSURL:    "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws",
		Addr:     cfg.mumbleAddr,
		Password: cfg.password,
		Slots:    cfg.slots,
		DataDir:  dataDir,
		gw:       gw,
		srv:      srv,
		track:    tracking,
		log:      log,
	}
	t.Cleanup(func() { s.Stop(t) })
	return s
}

func mustListen(t *testing.T) net.Listener {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("gatewaytest: listen: %v", err)
	}
	return ln
}

// trackingListener remembers every accepted connection so a test can cut them.
//
// It wraps the listener rather than using httptest's own CloseClientConnections
// because the signalling websocket is hijacked on upgrade. A hijacked connection
// is no longer the server's to close as far as net/http is concerned, so the
// standard mechanism silently skips exactly the one connection a voice test cares
// about -- and "kill the gateway" quietly becomes a no-op that passes.
type trackingListener struct {
	net.Listener

	mu    sync.Mutex
	conns map[net.Conn]struct{}
}

func (l *trackingListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	if l.conns == nil {
		l.conns = map[net.Conn]struct{}{}
	}
	l.mu.Lock()
	l.conns[c] = struct{}{}
	l.mu.Unlock()

	return &trackedConn{Conn: c, onClose: func() {
		l.mu.Lock()
		delete(l.conns, c)
		l.mu.Unlock()
	}}, nil
}

// Cut closes every connection without any graceful shutdown, which is what a
// crashed process looks like from the other side.
func (l *trackingListener) Cut() {
	l.mu.Lock()
	conns := make([]net.Conn, 0, len(l.conns))
	for c := range l.conns {
		conns = append(conns, c)
	}
	l.mu.Unlock()
	for _, c := range conns {
		_ = c.Close()
	}
}

// trackedConn reports its own closure so the listener can forget it and a
// subsequent Cut does not close a recycled file descriptor.
type trackedConn struct {
	net.Conn
	onClose func()
	once    sync.Once
}

func (c *trackedConn) Close() error {
	c.once.Do(c.onClose)
	return c.Conn.Close()
}

// CallbackURL is the gateway's OIDC redirect URL, for registering the client
// with a fake provider.
func (s *Server) CallbackURL() string { return s.URL + "/auth/callback" }

// Hub exposes the gateway's session registry.
func (s *Server) Hub() *hub.Hub { return s.gw.Hub() }

// Sessions reports how many browser sessions are connected.
func (s *Server) Sessions() int { return s.gw.Hub().Sessions() }

// WaitSessions blocks until the gateway reports exactly n sessions.
//
// Roster assertions are the ones most likely to be caught out by ordering: a
// browser has joined when its websocket is up, but its Mumble session does not
// exist until the greeting has been answered. Polling the gateway's own count is
// the only point both sides agree on.
func (s *Server) WaitSessions(t *testing.T, n int, within time.Duration) {
	t.Helper()
	deadline := time.Now().Add(within)
	for time.Now().Before(deadline) {
		if got := s.Sessions(); got == n {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("gatewaytest: still %d sessions after %s, wanted %d", s.Sessions(), within, n)
}

// Healthz reports the gateway's own status document, which the browser test
// probes before doing anything expensive.
func (s *Server) Healthz(ctx context.Context) (map[string]any, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.URL+"/healthz", nil)
	if err != nil {
		return nil, err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("healthz: status %d", res.StatusCode)
	}
	var out map[string]any
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		return nil, err
	}
	return out, nil
}

// Kill severs every connection without shutting down gracefully.
//
// This is the gateway vanishing the way a crash or a dropped network would
// present it: the sockets die mid-call rather than closing. It is deliberately
// harsher than Stop, because a graceful shutdown closes sessions in an order
// that makes a client's reconnect succeed, and the interesting question is what
// a client does when the server does not get to choose.
func (s *Server) Kill() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	s.closed = true
	s.track.Cut()
	// Close in the background: it waits for handlers to return, and a handler
	// blocked on a websocket read only returns once the socket it is reading has
	// been cut, which Cut has just done. Running it inline would make Kill block
	// for as long as the handler takes to notice.
	go s.srv.Close()
}

// Stop shuts the gateway down cleanly.
func (s *Server) Stop(t *testing.T) {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	s.closed = true
	s.srv.Close()
}

// testWriter routes the gateway's log into the test's own output, so a failure
// has the server's account of what happened next to the assertion that failed.
type testWriter struct{ t *testing.T }

func (w testWriter) Write(p []byte) (int, error) {
	w.t.Logf("gateway: %s", strings.TrimRight(string(p), "\n"))
	return len(p), nil
}
