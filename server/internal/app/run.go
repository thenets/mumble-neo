// Package app runs a complete mumble-neo server: certificates, the HTTPS
// (TCP) and HTTP/3 + WebTransport (UDP) listeners on one port, and the
// session backend behind them. cmd/mumble-neo is flags around Run; the
// integration harness (internal/neotest) calls Run directly, so tests run
// exactly what the binary runs.
package app

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/thenets/mumble-neo/server/internal/app/webassets"
	"github.com/thenets/mumble-neo/server/internal/certs"
	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/monitor"
	"github.com/thenets/mumble-neo/server/internal/mumble/bridge"
	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/web"
)

// RunOptions are the inputs to Run that are not server configuration.
type RunOptions struct {
	Version, Commit string
	// ACMEHTTPListen, with -acme-domains, also answers HTTP-01 challenges
	// (and redirects to HTTPS) on this address, e.g. ":80".
	ACMEHTTPListen string
	// Logger overrides the one built from cfg.LogLevel / LogFormat.
	Logger *slog.Logger
	// Ready, if set, is called once both listeners accept connections.
	Ready func(Listening)
	// Transport, if set, adjusts the WebTransport server's options before
	// it starts (tests: a short QUIC idle timeout, no per-IP CONNECT limit).
	Transport func(*transport.Options)
	// Classic, if set, adjusts the classic Mumble gateway's options before
	// it starts (tests: no per-IP connection limit).
	Classic func(*bridge.Options)
}

// Listening describes a running server (for Ready).
type Listening struct {
	TCP, UDP net.Addr
	// QUICCerts is the certificate source of the QUIC listener (its Hashes
	// are what /api/v1/info publishes).
	QUICCerts certs.Source
	// TCPCerts is the certificate source of the HTTPS listener (which also
	// serves the WebSocket relay).
	TCPCerts certs.Source
	// Backend is what the BackendFactory returned (tests reach the session
	// manager through it, e.g. for the admin bootstrap token).
	Backend Backend
	// HTTP is the -http-listen address; nil when it is not set.
	HTTP net.Addr
	// Classic is the classic Mumble gateway's address (TCP and UDP, the
	// same port); nil when -mumble-classic is off.
	Classic net.Addr
}

const shutdownTimeout = 5 * time.Second

// Run serves until ctx ends, then shuts down gracefully: every session is
// closed with 200+SHUTDOWN, HTTP requests are drained, the backend closed.
func Run(ctx context.Context, cfg config.Config, newBackend BackendFactory, ro RunOptions) error {
	if err := cfg.Validate(); err != nil {
		return err
	}
	log := ro.Logger
	if log == nil {
		log = newLogger(cfg)
	}
	// The status window's collector; it keeps the WARN and ERROR lines.
	mon := monitor.New(monitor.Options{Version: ro.Version, Commit: ro.Commit, DataDir: cfg.DataDir})
	log = slog.New(mon.LogHandler(log.Handler()))
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	if err := os.MkdirAll(cfg.DataDir, 0o755); err != nil {
		return fmt.Errorf("-data-dir: %w", err)
	}

	tcpCerts, quicCerts, tcpProtos, acmeSrc, err := setupCerts(ctx, cfg, log)
	if err != nil {
		return err
	}
	mon.SetCerts(certInfo(cfg.TLSMode(), tcpCerts, quicCerts))

	// Listen before building the backend so a busy port fails fast.
	tcpLn, udpConn, err := listenBoth("-listen", cfg.Listen)
	if err != nil {
		return err
	}
	defer tcpLn.Close()
	defer udpConn.Close()
	port := tcpLn.Addr().(*net.TCPAddr).Port
	var plainLn net.Listener
	if cfg.HTTPListen != "" {
		if plainLn, err = net.Listen("tcp", cfg.HTTPListen); err != nil {
			return fmt.Errorf("-http-listen: %w", err)
		}
		defer plainLn.Close()
	}
	var classicLn net.Listener
	var classicUDP *net.UDPConn
	if cfg.Classic {
		if classicLn, classicUDP, err = listenBoth("-mumble-classic-listen", cfg.ClassicListen); err != nil {
			return err
		}
		defer classicLn.Close()
		defer classicUDP.Close()
	}

	// The backend outlives ctx: it must keep running while the transport
	// closes the sessions at shutdown.
	bctx, bcancel := context.WithCancel(context.WithoutCancel(ctx))
	defer bcancel()
	var tsrv *transport.Server
	backend, err := newBackend(bctx, BackendEnv{
		Config:  &cfg,
		Version: ro.Version,
		Commit:  ro.Commit,
		Logger:  log,
		Monitor: mon,
		Authenticated: func(s transport.Session) {
			if tsrv != nil {
				tsrv.Authenticated(s)
			}
		},
	})
	if err != nil {
		return fmt.Errorf("start backend: %w", err)
	}
	closeBackend := sync.OnceValue(func() error { bcancel(); return backend.Close() })
	defer closeBackend()

	static, err := staticFS(cfg.WebDir)
	if err != nil {
		return err
	}
	if id := web.UIBuild(static); id != "" {
		log.Info("web client", "ui_build", id, "web_dir", cfg.WebDir)
	}
	trusted, err := transport.ParseTrustedProxies(cfg.TrustedProxies)
	if err != nil {
		return fmt.Errorf("-trusted-proxies: %w", err)
	}
	sessions := func() int { return tsrv.Sessions() }
	if c, ok := backend.(interface{ Sessions() int }); ok {
		sessions = c.Sessions
	}
	// live is the configuration in effect: an admin may change the runtime
	// settings while the server runs (ServerConfigSet).
	live := func() *config.Config { return &cfg }
	if c, ok := backend.(interface{ Config() *config.Config }); ok {
		live = c.Config
	}
	httpHandler, err := web.NewHandler(web.Options{
		Name:             cfg.ServerName,
		Version:          ro.Version,
		Commit:           ro.Commit,
		PublicURL:        cfg.PublicURL,
		PasswordRequired: cfg.ServerPassword != "",
		MaxUsers:         cfg.MaxUsers,
		Live: func() (string, uint32) {
			c := live()
			return c.ServerName, c.MaxUsers
		},
		Certs:    quicCerts,
		Static:   static,
		Sessions: sessions,
		StoreOK:  backend.StoreOK,
		AltSvc:   fmt.Sprintf(`h3=":%d"; ma=86400`, port),
		// tsrv is built below, before either listener serves.
		Relay:   http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { tsrv.RelayHandler().ServeHTTP(w, r) }),
		Started: time.Now(),
	})
	if err != nil {
		return err
	}

	topts := transport.Options{
		Addr:           udpConn.LocalAddr().String(),
		TLSConfig:      &tls.Config{GetCertificate: quicCerts.GetCertificate},
		CheckOrigin:    transport.OriginPolicy(cfg.AllowedOrigins, cfg.AllowAnyOrigin, log),
		TrustedProxies: trusted,
		HTTP:           httpHandler,
		Handler:        backend,
		Logger:         log,
	}
	if ro.Transport != nil {
		ro.Transport(&topts)
	}
	tsrv, err = transport.NewServer(topts)
	if err != nil {
		return err
	}

	httpSrv := &http.Server{
		Handler: httpHandler,
		TLSConfig: &tls.Config{
			MinVersion:     tls.VersionTLS12,
			GetCertificate: tcpCerts.GetCertificate,
			NextProtos:     tcpProtos,
		},
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
		// TLS handshake failures from browsers that have not accepted the
		// development certificate yet are noise, not errors.
		ErrorLog: slog.NewLogLogger(log.Handler(), slog.LevelDebug),
	}

	// The same handler in plain HTTP, for a proxy that terminated TLS.
	var plainSrv *http.Server
	if plainLn != nil {
		plainSrv = &http.Server{
			Handler:           httpHandler,
			ReadHeaderTimeout: 10 * time.Second,
			IdleTimeout:       2 * time.Minute,
			ErrorLog:          slog.NewLogLogger(log.Handler(), slog.LevelDebug),
		}
	}

	var gw *bridge.Gateway
	if cfg.Classic {
		if gw, err = newClassicGateway(ctx, cfg, live, backend, tcpCerts, sessions, log, ro); err != nil {
			return err
		}
	}

	errc := make(chan error, 5)
	go func() { errc <- serveErr("https", httpSrv.ServeTLS(tcpLn, "", "")) }()
	if plainSrv != nil {
		go func() { errc <- serveErr("http", plainSrv.Serve(plainLn)) }()
		log.Info("plain HTTP for a reverse proxy", "listen", plainLn.Addr().String())
	}
	go func() { errc <- serveErr("http/3", tsrv.Serve(udpConn)) }()
	if gw != nil {
		go func() { errc <- serveErr("mumble classic", gw.Serve(classicLn, classicUDP)) }()
	}

	var acmeHTTP *http.Server
	if acmeSrc != nil && ro.ACMEHTTPListen != "" {
		acmeHTTP = &http.Server{Addr: ro.ACMEHTTPListen, Handler: acmeSrc.HTTPHandler(nil), ReadHeaderTimeout: 10 * time.Second}
		go func() { errc <- serveErr("acme http-01", acmeHTTP.ListenAndServe()) }()
	}

	logListening(log, cfg, port)
	l := Listening{HTTP: addrOf(plainLn), TCP: tcpLn.Addr(), UDP: udpConn.LocalAddr(), QUICCerts: quicCerts, TCPCerts: tcpCerts, Backend: backend}
	if gw != nil {
		l.Classic = classicLn.Addr()
		log.Warn("classic Mumble clients accepted: their audio, and the audio of every channel they are in, is decrypted by this server (not end-to-end encrypted); -mumble-classic=false turns them off",
			"listen", cfg.ClassicListen, "port", classicLn.Addr().(*net.TCPAddr).Port)
	}
	if ro.Ready != nil {
		ro.Ready(l)
	}

	var runErr error
	select {
	case <-ctx.Done():
		log.Info("shutting down")
	case runErr = <-errc:
		log.Error("listener failed; shutting down", "err", runErr)
	}

	sctx, scancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer scancel()
	if gw != nil {
		if err := gw.Shutdown(sctx); err != nil {
			log.Warn("mumble classic shutdown", "err", err)
		}
	}
	if err := tsrv.Shutdown(sctx); err != nil {
		log.Warn("http/3 shutdown", "err", err)
	}
	if err := httpSrv.Shutdown(sctx); err != nil {
		log.Warn("https shutdown", "err", err)
	}
	if plainSrv != nil {
		_ = plainSrv.Shutdown(sctx)
	}
	if acmeHTTP != nil {
		_ = acmeHTTP.Shutdown(sctx)
	}
	if err := closeBackend(); err != nil {
		log.Warn("backend close", "err", err)
	}
	return runErr
}

// setupCerts picks the certificate sources for the TCP and QUIC listeners.
func setupCerts(ctx context.Context, cfg config.Config, log *slog.Logger) (tcp, quic certs.Source, tcpProtos []string, acmeSrc *certs.ACME, err error) {
	tcpProtos = []string{"h2", "http/1.1"}
	switch cfg.TLSMode() {
	case config.TLSFiles:
		fsrc, err := certs.NewFileSource(cfg.TLSCert, cfg.TLSKey)
		if err != nil {
			return nil, nil, nil, nil, err
		}
		go fsrc.Watch(ctx, 10*time.Second, log)
		hup := make(chan os.Signal, 1)
		signal.Notify(hup, syscall.SIGHUP)
		go func() {
			defer signal.Stop(hup)
			for {
				select {
				case <-ctx.Done():
					return
				case <-hup:
					if err := fsrc.Reload(); err != nil {
						log.Warn("SIGHUP: tls certificate reload failed; keeping the previous one", "err", err)
					} else {
						log.Info("SIGHUP: tls certificate reloaded", "not_after", fsrc.NotAfter())
					}
				}
			}
		}()
		log.Info("tls: certificate files", "cert", cfg.TLSCert, "not_after", fsrc.NotAfter())
		return fsrc, fsrc, tcpProtos, nil, nil

	case config.TLSACME:
		dir := filepath.Join(cfg.DataDir, "acme")
		a, err := certs.NewACME(cfg.ACMEDomains, cfg.ACMEEmail, cfg.ACMEDir, dir)
		if err != nil {
			return nil, nil, nil, nil, err
		}
		log.Info("tls: ACME", "domains", cfg.ACMEDomains, "cache", dir)
		return a, a, a.TLSNextProtos(), a, nil
	}

	// Development: one long-lived self-signed TCP certificate (accept the
	// browser warning once) and a rotating QUIC certificate pinned by hash.
	dir := filepath.Join(cfg.DataDir, "tls")
	certPath, keyPath := filepath.Join(dir, "dev-cert.pem"), filepath.Join(dir, "dev-key.pem")
	if err := certs.Ensure(certPath, keyPath); err != nil {
		return nil, nil, nil, nil, err
	}
	tcpSrc, err := certs.NewFileSource(certPath, keyPath)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	rot, err := certs.NewRotating(certs.RotatingOptions{})
	if err != nil {
		return nil, nil, nil, nil, err
	}
	log.Info("tls: development certificates (self-signed HTTPS, rotating QUIC certificate pinned via /api/v1/info)", "https_cert", certPath)
	return tcpSrc, rot, tcpProtos, nil, nil
}

// listenBoth binds TCP and UDP on the same port. With port 0 it retries until
// the kernel's TCP pick is also free for UDP.
func listenBoth(flag, addr string) (net.Listener, *net.UDPConn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, nil, fmt.Errorf("%s %q: %w", flag, addr, err)
	}
	for attempt := 0; ; attempt++ {
		tcpLn, err := net.Listen("tcp", addr)
		if err != nil {
			return nil, nil, fmt.Errorf("listen tcp %s: %w", addr, err)
		}
		p := tcpLn.Addr().(*net.TCPAddr).Port
		ua, err := net.ResolveUDPAddr("udp", net.JoinHostPort(host, strconv.Itoa(p)))
		if err == nil {
			var udp *net.UDPConn
			if udp, err = net.ListenUDP("udp", ua); err == nil {
				return tcpLn, udp, nil
			}
		}
		tcpLn.Close()
		if port != "0" || attempt >= 20 {
			return nil, nil, fmt.Errorf("listen udp %s: %w", ua, err)
		}
	}
}

func staticFS(dir string) (fs.FS, error) {
	if dir == "" {
		return webassets.Dist(), nil
	}
	if _, err := os.Stat(filepath.Join(dir, "index.html")); err != nil {
		return nil, fmt.Errorf("-web-dir: %w", err)
	}
	return os.DirFS(dir), nil
}

func serveErr(what string, err error) error {
	if err == nil || errors.Is(err, http.ErrServerClosed) || errors.Is(err, net.ErrClosed) {
		return nil
	}
	return fmt.Errorf("%s: %w", what, err)
}

func newLogger(cfg config.Config) *slog.Logger {
	var level slog.Level
	_ = level.UnmarshalText([]byte(cfg.LogLevel))
	opts := &slog.HandlerOptions{Level: level}
	if cfg.LogFormat == "json" {
		return slog.New(slog.NewJSONHandler(os.Stderr, opts))
	}
	return slog.New(slog.NewTextHandler(os.Stderr, opts))
}

// logListening prints the URLs the server can be opened at: with an
// unspecified host, one per local address.
func logListening(log *slog.Logger, cfg config.Config, port int) {
	host, _, _ := net.SplitHostPort(cfg.Listen)
	var hosts []string
	if ip := net.ParseIP(host); host == "" || (ip != nil && ip.IsUnspecified()) {
		addrs, _ := net.InterfaceAddrs()
		for _, a := range addrs {
			if n, ok := a.(*net.IPNet); ok && n.IP.To4() != nil && !n.IP.IsLinkLocalUnicast() {
				hosts = append(hosts, n.IP.String())
			}
		}
	} else {
		hosts = []string{host}
	}
	urls := make([]string, 0, len(hosts))
	for _, h := range hosts {
		urls = append(urls, "https://"+net.JoinHostPort(h, strconv.Itoa(port)))
	}
	log.Info("mumble-neo listening (HTTPS on tcp, HTTP/3 + WebTransport on udp)",
		"listen", cfg.Listen, "port", port, "tls", string(cfg.TLSMode()), "urls", urls)
}

func addrOf(l net.Listener) net.Addr {
	if l == nil {
		return nil
	}
	return l.Addr()
}

// certInfo reads the served certificates for the status window's probes:
// the HTTPS one (also the WebSocket relay's) and the QUIC one, which in
// development mode rotates by itself.
func certInfo(mode config.TLSMode, tcp, quic certs.Source) func() []monitor.CertInfo {
	var (
		mu       sync.Mutex
		lastExp  time.Time
		lastSelf bool
	)
	selfSigned := func() bool {
		exp := tcp.NotAfter()
		mu.Lock()
		defer mu.Unlock()
		if exp.Equal(lastExp) {
			return lastSelf
		}
		lastExp, lastSelf = exp, mode == config.TLSDev
		if mode == config.TLSFiles {
			if c, err := tcp.GetCertificate(&tls.ClientHelloInfo{}); err == nil && c != nil && len(c.Certificate) > 0 {
				if leaf, err := x509.ParseCertificate(c.Certificate[0]); err == nil {
					lastSelf = bytes.Equal(leaf.RawIssuer, leaf.RawSubject)
				}
			}
		}
		return lastSelf
	}
	return func() []monitor.CertInfo {
		out := []monitor.CertInfo{{Name: "HTTPS", NotAfter: tcp.NotAfter(), SelfSigned: selfSigned()}}
		if quic != tcp {
			out = append(out, monitor.CertInfo{Name: "QUIC", NotAfter: quic.NotAfter(), SelfSigned: mode == config.TLSDev, Rotating: mode == config.TLSDev})
		}
		return out
	}
}
