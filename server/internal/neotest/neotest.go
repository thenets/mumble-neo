// Package neotest starts a complete in-process mumble-neo server for
// integration tests.
//
// Start runs app.Run, the same function the mumble-neo binary runs, with
// app.NewSessionBackend: the real sqlite store in a temporary data dir, the
// state actor, the voice router, the session layer and the HTTPS + HTTP/3 /
// WebTransport listeners on a random 127.0.0.1 port (TCP and UDP, the same
// number). The only differences from production are test knobs: the
// configuration, a QUIC idle timeout that can be shortened, and no per-IP
// CONNECT rate limit (every test client dials from 127.0.0.1).
//
//	s := neotest.Start(t)
//	alice := s.Client(t, "alice")
//	bob := s.Client(t, "bob", neoclient.Options{ProbeID: 2})
//	s.Restart(t) // same data dir, same port
//
// Clients reach the server through s.URL, pinning the rotating QUIC
// certificate by hash exactly as a browser does (serverCertificateHashes),
// or over the WebSocket relay through s.RelayURL (s.RelayClient).
//
// With NEO_SERVER_BIN naming another server binary (the Rust port), Start
// runs that binary as a child process instead, with the same configuration
// as flags (binary.go). Everything above works the same; Manager is nil
// then, and tests that need it call InProcess, which skips them.
package neotest

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/app"
	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/mumble/bridge"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/netimpair"
	"github.com/thenets/mumble-neo/server/internal/session"
	"github.com/thenets/mumble-neo/server/internal/store/memstore"
	"github.com/thenets/mumble-neo/server/internal/transport"
)

// Options configures Start. The zero value is a default test server.
type Options struct {
	// Configure may adjust the config before each start (defaults are
	// config.Default() with Listen 127.0.0.1:0, a temporary DataDir and
	// ServerName "neotest"). It runs again on Restart, after Listen and
	// DataDir are set, so leave those two alone.
	Configure func(*config.Config)
	// Memory uses an in-memory store (kept across Restart) instead of
	// sqlite. It builds the backend with session.Start directly rather than
	// app.NewSessionBackend, so prefer sqlite unless speed matters.
	Memory bool
	// IdleTimeout is the server's QUIC idle timeout (default 30 s, as in
	// production). Shorten it for tests that cut the network; give clients
	// the same value (neoclient.Options.IdleTimeout).
	IdleTimeout time.Duration
	// KeepAlive is the server's QUIC keepalive (default 10 s; at most
	// IdleTimeout/2 when IdleTimeout is set).
	KeepAlive time.Duration
	// Transport, if set, adjusts the transport options last (e.g. restore a
	// per-IP connection rate limit, or cap unauthenticated sessions).
	Transport func(*transport.Options)
	// Version is the server version string (default "neotest").
	Version string
	// LogLevel is the server log level written to the test log (default
	// warn; NEOTEST_LOG=debug|info|warn|error overrides).
	LogLevel slog.Level
	// Classic turns on the classic Mumble gateway, on its own random
	// 127.0.0.1 port (ClassicAddr). Off by default, so tests never bind
	// the production default :64738 and collide with each other.
	Classic bool
}

// Server is a running test server.
type Server struct {
	// Addr is 127.0.0.1:port (TCP and UDP).
	Addr string
	// BaseURL is https://127.0.0.1:port, also the Origin clients send.
	BaseURL string
	// URL is the WebTransport session URL (https://127.0.0.1:port/neo/v1).
	URL string
	// RelayURL is the WebSocket relay URL (wss://127.0.0.1:port/neo/v1/ws).
	RelayURL string
	// InfoURL is https://127.0.0.1:port/api/v1/info.
	InfoURL string
	// CertHashes pin the QUIC certificate (pass to neoclient). They change
	// on Restart: the development QUIC certificate is generated per start.
	CertHashes [][32]byte
	// RelayCertHashes pin the HTTPS certificate the relay is served with
	// (the self-signed development one; pass to neoclient).
	RelayCertHashes [][32]byte
	// AdminToken is the admin bootstrap token armed at the first start
	// ("" once spent or when the database was not fresh at this start).
	AdminToken string
	// DataDir is the server's data directory (kept across Restart).
	DataDir string
	// ClassicAddr is the classic Mumble gateway's 127.0.0.1:port (TCP and
	// UDP), with Options.Classic; kept across Restart when the port is free.
	ClassicAddr string

	opts   Options
	memory *memstore.Store
	logw   *testWriter
	t      testing.TB
	// bin is the server binary under test (binary.go); "" runs the Go
	// server in-process.
	bin string

	mu      sync.Mutex
	cfg     config.Config
	backend app.Backend
	cancel  context.CancelFunc
	done    chan error
	running bool
	proc    *proc // the running binary, with bin

	// The binary's pending admin bootstrap token, followed in its log.
	tokMu      sync.Mutex
	binToken   string
	firstToken bool // a line about the token was seen
}

// Start runs a server until the test ends. At most one Options is used.
func Start(t testing.TB, opts ...Options) *Server {
	t.Helper()
	var o Options
	if len(opts) > 0 {
		o = opts[0]
	}
	if o.Version == "" {
		o.Version = "neotest"
	}
	if o.IdleTimeout > 0 && (o.KeepAlive <= 0 || o.KeepAlive > o.IdleTimeout/2) {
		o.KeepAlive = o.IdleTimeout / 2
	}
	if lvl := os.Getenv("NEOTEST_LOG"); lvl != "" {
		_ = o.LogLevel.UnmarshalText([]byte(lvl))
	} else if o.LogLevel == 0 {
		o.LogLevel = slog.LevelWarn
	}
	bin, err := ServerBin()
	if err != nil {
		t.Fatalf("neotest: %v", err)
	}
	s := &Server{opts: o, DataDir: t.TempDir(), logw: &testWriter{t: t}, t: t, bin: bin}
	if o.Memory && bin == "" {
		// A binary always uses its sqlite store in DataDir (kept across
		// Restart too).
		s.memory = memstore.New()
	}
	// Registered after TempDir, so it runs first: stop the server, then the
	// directory is removed. Clients joined later close before either.
	t.Cleanup(func() {
		// A binary that crashed or did not stop cleanly on SIGTERM fails
		// the test (in-process, app.Run's error is the shutdown's own).
		if err := s.stop(); err != nil && s.bin != "" {
			t.Errorf("neotest: %s: %v", s.bin, err)
		}
		s.logw.stop()
	})
	if err := s.start("127.0.0.1:0"); err != nil {
		t.Fatalf("neotest: start: %v", err)
	}
	return s
}

func (s *Server) start(listen string) error {
	if s.bin != "" {
		return s.startBinary(listen)
	}
	cfg := config.Default()
	cfg.ServerName = "neotest"
	if s.opts.Configure != nil {
		s.opts.Configure(&cfg)
	}
	cfg.Listen = listen
	cfg.DataDir = s.DataDir
	cfg.Classic = s.opts.Classic
	cfg.ClassicListen = "127.0.0.1:0"
	if s.ClassicAddr != "" {
		cfg.ClassicListen = s.ClassicAddr
	}

	factory := app.NewSessionBackend
	if s.memory != nil {
		mem := s.memory
		factory = func(ctx context.Context, env app.BackendEnv) (app.Backend, error) {
			return session.Start(ctx, session.Options{
				Config: env.Config, Store: mem, Version: env.Version,
				Authenticated: env.Authenticated, Logger: env.Logger,
			})
		}
	}
	log := slog.New(slog.NewTextHandler(s.logw, &slog.HandlerOptions{Level: s.opts.LogLevel}))

	ctx, cancel := context.WithCancel(context.Background())
	ready := make(chan app.Listening, 1)
	done := make(chan error, 1)
	go func() {
		done <- app.Run(ctx, cfg, factory, app.RunOptions{
			Version: s.opts.Version, Commit: "neotest", Logger: log,
			Ready: func(l app.Listening) { ready <- l },
			Transport: func(o *transport.Options) {
				o.ConnectRate, o.ConnectBurst = 1e6, 1e6
				if s.opts.IdleTimeout > 0 {
					o.IdleTimeout = s.opts.IdleTimeout
				}
				if s.opts.KeepAlive > 0 {
					o.KeepAlive = s.opts.KeepAlive
				}
				if s.opts.Transport != nil {
					s.opts.Transport(o)
				}
			},
			// Every classic test client dials from 127.0.0.1 too.
			Classic: func(o *bridge.Options) { o.ConnectRate, o.ConnectBurst = 1e6, 1e6 },
		})
	}()
	var l app.Listening
	select {
	case l = <-ready:
	case err := <-done:
		cancel()
		return err
	case <-time.After(15 * time.Second):
		cancel()
		return errors.New("server not ready after 15 s")
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	s.cfg, s.backend, s.cancel, s.done, s.running = cfg, l.Backend, cancel, done, true
	s.Addr = l.TCP.String()
	if l.Classic != nil {
		s.ClassicAddr = l.Classic.String()
	}
	s.BaseURL = "https://" + s.Addr
	s.URL = s.BaseURL + "/neo/v1"
	s.RelayURL = "wss://" + s.Addr + "/neo/v1/ws"
	s.InfoURL = s.BaseURL + "/api/v1/info"
	s.CertHashes = l.QUICCerts.Hashes()
	s.RelayCertHashes = nil
	if c, err := l.TCPCerts.GetCertificate(&tls.ClientHelloInfo{}); err == nil && len(c.Certificate) > 0 {
		s.RelayCertHashes = [][32]byte{sha256.Sum256(c.Certificate[0])}
	}
	if tok := s.bootstrapTokenLocked(); tok != "" {
		s.AdminToken = tok
	}
	return nil
}

// Restart stops the server gracefully (every session is closed with
// SHUTDOWN) and starts it again on the same data directory and, when it
// is free again, the same port. CertHashes is updated; clients must dial
// anew.
func (s *Server) Restart(t testing.TB) {
	t.Helper()
	if err := s.stop(); err != nil {
		t.Fatalf("neotest: stop: %v", err)
	}
	var err error
	for deadline := time.Now().Add(5 * time.Second); ; {
		if err = s.start(s.Addr); err == nil || time.Now().After(deadline) {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("neotest: restart on %s: %v", s.Addr, err)
	}
}

// Kill stops the server (idempotent; also run at test cleanup). It shuts
// down the way the binary does on SIGTERM; an in-process server cannot be
// killed harder than that. Use netimpair's Cut to simulate a vanished peer.
func (s *Server) Kill() { _ = s.stop() }

func (s *Server) stop() error {
	s.mu.Lock()
	if !s.running {
		s.mu.Unlock()
		return nil
	}
	s.running = false
	if p := s.proc; p != nil {
		s.proc = nil
		s.mu.Unlock()
		return s.stopProc(p)
	}
	cancel, done := s.cancel, s.done
	s.backend = nil
	s.mu.Unlock()
	cancel()
	select {
	case err := <-done:
		return err
	case <-time.After(15 * time.Second):
		return errors.New("server did not stop within 15 s")
	}
}

// Config is the configuration of the current run.
func (s *Server) Config() config.Config {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cfg
}

// Manager is the running session manager (nil while stopped, and with a
// server binary): the state actor, router and store for white-box
// assertions. Tests that need it call InProcess first.
func (s *Server) Manager() *session.Manager {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, _ := s.backend.(*session.Manager)
	return m
}

// Binary is the server binary under test (NEO_SERVER_BIN), "" when the Go
// server runs in-process.
func (s *Server) Binary() string { return s.bin }

// InProcess skips the test when it targets a server binary: what names the
// in-process Go internals it needs (Manager, the store, the state actor),
// which a binary does not expose.
func (s *Server) InProcess(t testing.TB, what string) {
	t.Helper()
	if s.bin != "" {
		t.Skipf("needs in-process Go internals: %s", what)
	}
}

// Sessions is the number of admitted sessions, as GET /healthz reports it
// (session.Manager.Sessions in-process). -1 while stopped or on an error.
func (s *Server) Sessions(t testing.TB) int {
	t.Helper()
	if s.bin == "" {
		if m := s.Manager(); m != nil {
			return m.Sessions()
		}
		return -1
	}
	h, err := healthz(s.Addr)
	if err != nil {
		t.Logf("neotest: /healthz: %v", err)
		return -1
	}
	return h.Sessions
}

// BootstrapToken is the admin bootstrap token still pending in the running
// server ("" when spent, never armed or stopped). AdminToken keeps the one
// from the first start. With a binary it is followed in the server's log.
func (s *Server) BootstrapToken() string {
	if s.bin != "" {
		s.tokMu.Lock()
		defer s.tokMu.Unlock()
		return s.binToken
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.bootstrapTokenLocked()
}

func (s *Server) bootstrapTokenLocked() string {
	if b, ok := s.backend.(interface{ BootstrapToken() string }); ok {
		return b.BootstrapToken()
	}
	return ""
}

// ClientOptions returns neoclient options for this server: the name, the
// pinned certificate hashes, the server's Origin and test logging. Fields
// set in base win (CertHashes and Origin only when non-empty).
func (s *Server) ClientOptions(t testing.TB, name string, base ...neoclient.Options) neoclient.Options {
	var o neoclient.Options
	if len(base) > 0 {
		o = base[0]
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if o.Name == "" {
		o.Name = name
	}
	if len(o.CertHashes) == 0 && o.RootCAs == nil && !o.InsecureSkipVerify {
		o.CertHashes = append([][32]byte(nil), s.CertHashes...)
	}
	if len(o.RelayCertHashes) == 0 && o.RootCAs == nil && !o.InsecureSkipVerify {
		o.RelayCertHashes = append([][32]byte(nil), s.RelayCertHashes...)
	}
	if o.Origin == "" {
		o.Origin = s.BaseURL
	}
	if o.IdleTimeout == 0 && s.opts.IdleTimeout > 0 {
		o.IdleTimeout, o.KeepAlive = s.opts.IdleTimeout, s.opts.KeepAlive
	}
	if o.Logf == nil {
		o.Logf = s.logw.logf(name)
	}
	return o
}

// Client joins the server as name (neoclient.Join: fails the test on a
// rejected handshake, closes at cleanup and checks protocol violations).
// At most one Options is used, as the base for ClientOptions.
func (s *Server) Client(t testing.TB, name string, opts ...neoclient.Options) *neoclient.Client {
	t.Helper()
	return neoclient.Join(t, s.URL, s.ClientOptions(t, name, opts...))
}

// ClientVia joins through addr (a netimpair proxy's Addr) instead of
// directly: the URL, the signed authority and the Origin are the proxy's,
// as for a browser that only knows that address.
func (s *Server) ClientVia(t testing.TB, addr, name string, opts ...neoclient.Options) *neoclient.Client {
	t.Helper()
	o := s.ClientOptions(t, name, opts...)
	if len(opts) == 0 || opts[0].Origin == "" {
		o.Origin = "https://" + addr
	}
	return neoclient.Join(t, "https://"+addr+"/neo/v1", o)
}

// RelayClient joins over the WebSocket relay instead of QUIC, like a
// browser whose UDP is blocked.
func (s *Server) RelayClient(t testing.TB, name string, opts ...neoclient.Options) *neoclient.Client {
	t.Helper()
	return neoclient.Join(t, s.RelayURL, s.ClientOptions(t, name, opts...))
}

// RelayClientVia joins over the relay through addr (a netimpair proxy's
// Addr, which relays TCP too), with the proxy's authority and Origin.
func (s *Server) RelayClientVia(t testing.TB, addr, name string, opts ...neoclient.Options) *neoclient.Client {
	t.Helper()
	o := s.ClientOptions(t, name, opts...)
	if len(opts) == 0 || opts[0].Origin == "" {
		o.Origin = "https://" + addr
	}
	return neoclient.Join(t, "wss://"+addr+"/neo/v1/ws", o)
}

// Impair starts a netimpair proxy in front of the server (closed at test
// cleanup); join through it with ClientVia(t, p.Addr, …).
func (s *Server) Impair(t testing.TB, cfg netimpair.Config) *netimpair.Proxy {
	t.Helper()
	return netimpair.Start(t, s.Addr, cfg)
}

// Port is the TCP/UDP port number.
func (s *Server) Port() int {
	_, p, _ := net.SplitHostPort(s.Addr)
	var n int
	fmt.Sscan(p, &n)
	return n
}

// testWriter sends server logs to the test log until the test ends (logging
// after that panics in package testing).
type testWriter struct {
	mu   sync.Mutex
	t    testing.TB
	done bool
}

func (w *testWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.done {
		w.t.Log("server: " + strings.TrimRight(string(p), "\n"))
	}
	return len(p), nil
}

func (w *testWriter) logf(name string) func(string, ...any) {
	return func(format string, args ...any) {
		w.mu.Lock()
		defer w.mu.Unlock()
		if !w.done {
			w.t.Logf(name+": "+format, args...)
		}
	}
}

func (w *testWriter) stop() {
	w.mu.Lock()
	w.done = true
	w.mu.Unlock()
}

var _ io.Writer = (*testWriter)(nil)
