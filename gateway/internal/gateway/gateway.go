// Package gateway assembles the gateway's HTTP surface.
//
// It exists so that the binary and the integration tests exercise the same
// routes. When the route table lived in cmd/gateway/main.go, a test could only
// reach /ws, and any test-specific server it built instead was free to drift:
// adding a route to the binary would not have broken a single test, and a route
// a test relied on could vanish without anything failing.
//
// Everything here is the shipped behaviour. New() does the flag-independent
// assembly and Handler() returns the finished handler, so a test that serves it
// over httptest is testing what the binary runs.
package gateway

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/mumble-neo/gateway/internal/auth"
	"github.com/mumble-neo/gateway/internal/certstore"
	"github.com/mumble-neo/gateway/internal/devcert"
	"github.com/mumble-neo/gateway/internal/hub"
	webrtctransport "github.com/mumble-neo/gateway/internal/transport/webrtc"
	"github.com/mumble-neo/gateway/web"
)

// Config is the gateway's configuration. It carries no TLS material: TLS
// changes what the browser will allow (getUserMedia needs a secure origin), so
// it is resolved separately and handed to Serve.
type Config struct {
	// MumbleAddr is the default Mumble server, used when Servers is empty.
	MumbleAddr string
	// Servers is the named list a browser picks from in its greeting.
	Servers []hub.Server
	// ServerPassword authenticates against MumbleAddr.
	ServerPassword string

	// AllowAnyServer lets a browser reach an address the gateway was not
	// configured with. This is an SSRF primitive; see the README.
	AllowAnyServer bool
	// AllowAnyOrigin accepts websockets from any origin. Neither a LAN address
	// nor a reverse proxy needs it: the origin check compares Origin with Host,
	// and those match whenever the page and the websocket come from the same
	// place. It exists for a dev server on a different origin.
	AllowAnyOrigin bool

	// DefaultName is used when a browser supplies no name.
	DefaultName string
	// Transport is the browser transport name; only "webrtc" is implemented.
	Transport string
	// Slots is how many simultaneous speakers to render.
	Slots int
	// MaxNameLength bounds a display name. Zero means the hub's default.
	MaxNameLength int

	// ICEServers are STUN/TURN URLs. The browser transport parses them.
	ICEServers []string
	// UDPPortMin and UDPPortMax bound the ICE port range. Both or neither.
	UDPPortMin, UDPPortMax uint16
	// ICEUDPPort, when non-zero, carries every browser's media on this one UDP
	// port (an ICE UDP mux) instead of a port per browser from the range.
	ICEUDPPort int
	// ICEPublicIPs are advertised in place of the gateway's own addresses in
	// its host candidates: the address browsers reach it on when it sits
	// behind 1:1 NAT, such as a container with its UDP port(s) published.
	// Empty advertises the local addresses, as before.
	ICEPublicIPs []string
	// TURNURLs, TURNSecret and TURNTTL hand each browser a time-limited TURN
	// credential (coturn --use-auth-secret), the one path a browser that
	// refuses direct UDP has. Empty URLs or secret hands out none.
	TURNURLs   []string
	TURNSecret string
	TURNTTL    time.Duration

	// Dev serves the frontend from WebDir instead of the embedded build.
	Dev    bool
	WebDir string

	// Auth configures single sign-on. The zero value (Mode "") is mode off.
	// SessionKey may be left empty: it is then loaded from, or created at,
	// <DataDir>/session.key.
	Auth auth.Config
	// DataDir holds state that must survive restarts: the session key and the
	// per-user Mumble certificates (<DataDir>/certs). Required when SSO is on.
	// Losing the certificates orphans every murmur registration made with them.
	DataDir string

	// Log receives operational messages. Defaults to slog.Default.
	Log *slog.Logger
}

// Gateway is a constructed but not yet listening gateway.
type Gateway struct {
	hub     *hub.Hub
	mux     *http.ServeMux
	udpMux  webrtctransport.UDPMux
	handler http.Handler
	log     *slog.Logger
}

// New builds the hub and the route table.
func New(cfg Config) (*Gateway, error) {
	log := cfg.Log
	if log == nil {
		log = slog.Default()
	}

	if err := validateICE(cfg); err != nil {
		return nil, err
	}
	authn, certs, err := buildAuth(cfg, log)
	if err != nil {
		return nil, err
	}
	// Bound last among the things that can fail, so a failed New leaks no
	// socket.
	var udpMux webrtctransport.UDPMux
	if cfg.ICEUDPPort != 0 {
		udpMux, err = webrtctransport.ListenUDPMux(cfg.ICEUDPPort, log)
		if err != nil {
			return nil, err
		}
	}
	if len(cfg.ICEPublicIPs) > 0 {
		log.Info("advertising ICE host candidates on public addresses",
			"ips", strings.Join(cfg.ICEPublicIPs, ","))
	}
	hcfg := hub.Config{
		Servers:        cfg.Servers,
		AllowAnyServer: cfg.AllowAnyServer,
		MumbleAddr:     cfg.MumbleAddr,
		ServerPassword: cfg.ServerPassword,
		DefaultName:    cfg.DefaultName,
		Transport:      cfg.Transport,
		Slots:          cfg.Slots,
		MaxNameLength:  cfg.MaxNameLength,
		ICEServers:     cfg.ICEServers,
		UDPPortMin:     cfg.UDPPortMin,
		UDPPortMax:     cfg.UDPPortMax,
		ICEPublicIPs:   cfg.ICEPublicIPs,
		ICEUDPMux:      udpMux,
		TURNURLs:       cfg.TURNURLs,
		TURNSecret:     cfg.TURNSecret,
		TURNTTL:        cfg.TURNTTL,
		AllowAnyOrigin: cfg.AllowAnyOrigin,
		Log:            log,
	}
	// Assigned only when SSO is on, so mode off leaves the hub exactly as it
	// was (and a nil *certstore.Store never hides inside a non-nil interface).
	if authn.Mode() != auth.ModeOff {
		hcfg.Auth = authn
		hcfg.Certs = certs
	}
	h := hub.New(hcfg)

	// The mux is deliberately API-only. Everything it serves is either the
	// signalling websocket or a small JSON endpoint, so the frontend handler can
	// wrap it without needing to enumerate paths.
	mux := http.NewServeMux()
	// /api/me and /auth/* in every mode: the frontend asks /api/me
	// unconditionally, and in mode off it answers {"mode":"off"} while /auth/*
	// answers 404.
	authn.Register(mux)
	mux.HandleFunc("/ws", h.ServeWS)
	mux.HandleFunc("/api/servers", h.ServeServers)
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":   "ok",
			"sessions": h.Sessions(),
		})
	})

	g := &Gateway{hub: h, mux: mux, udpMux: udpMux, log: log}
	switch {
	case cfg.Dev:
		dir := cfg.WebDir
		if dir == "" {
			dir = DefaultDevWebDir
		}
		g.handler = devHandler(mux, dir)
		log.Info("serving frontend from disk", "dir", dir)
	default:
		g.handler = web.Handler(mux, log)
	}
	return g, nil
}

// buildAuth constructs the authenticator (always; mode off is inert) and, when
// SSO is on, the certificate store, both rooted in cfg.DataDir.
func buildAuth(cfg Config, log *slog.Logger) (*auth.Authenticator, *certstore.Store, error) {
	ac := cfg.Auth
	if ac.Log == nil {
		ac.Log = log
	}
	mode, err := auth.ParseMode(string(ac.Mode))
	if err != nil {
		return nil, nil, err
	}
	ac.Mode = mode

	var certs *certstore.Store
	if mode != auth.ModeOff {
		if cfg.DataDir == "" {
			return nil, nil, errors.New("SSO needs a data directory (-data-dir) for its session key and the users' Mumble certificates")
		}
		if err := os.MkdirAll(cfg.DataDir, 0o700); err != nil {
			return nil, nil, fmt.Errorf("create data directory: %w", err)
		}
		if len(ac.SessionKey) == 0 {
			ac.SessionKey, err = auth.LoadOrCreateKey(filepath.Join(cfg.DataDir, "session.key"))
			if err != nil {
				return nil, nil, err
			}
		}
		certs, err = certstore.Open(filepath.Join(cfg.DataDir, "certs"))
		if err != nil {
			return nil, nil, err
		}
	}

	// Discovery is bounded: an unreachable provider should stop startup with
	// a message, not hang it.
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	a, err := auth.New(ctx, ac)
	if err != nil {
		return nil, nil, err
	}
	return a, certs, nil
}

// DefaultDevWebDir is where `make run` expects the Vite build to be.
const DefaultDevWebDir = "../web/dist"

// Handler returns the complete handler: API routes, plus the frontend with its
// single-page-app fallback.
func (g *Gateway) Handler() http.Handler { return g.handler }

// API returns the API-only handler, for a test that does not need the frontend.
func (g *Gateway) API() http.Handler { return g.mux }

// Hub exposes the session registry, so a test can assert on session counts.
func (g *Gateway) Hub() *hub.Hub { return g.hub }

// Server wraps Handler in an http.Server with the timeouts the gateway needs.
func (g *Gateway) Server(addr string) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           g.handler,
		ReadHeaderTimeout: 10 * time.Second,
		// No WriteTimeout: websockets and long-lived streams would be killed by it.
		IdleTimeout: 120 * time.Second,
	}
}

// ListenAndServe binds addr and serves until ctx is cancelled.
//
// TLS is not handled here. It is decided before the gateway is built, because a
// secure origin changes what the browser will let the client do, so callers
// resolve it first and pass an already-configured listener.
func (g *Gateway) ListenAndServe(ctx context.Context, addr string) error {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", addr, err)
	}
	return g.Serve(ctx, ln)
}

// Serve runs on an existing listener, which is what makes the address knowable
// when it is 127.0.0.1:0.
func (g *Gateway) Serve(ctx context.Context, ln net.Listener) error {
	return g.serve(ctx, ln, nil)
}

// ServeTLS is Serve over an already-configured TLS config. It takes the config
// rather than cert paths because the caller has to decide about TLS before the
// gateway is built, so passing paths here would imply the decision happens
// later than it actually does.
func (g *Gateway) ServeTLS(ctx context.Context, ln net.Listener, tlsConf *tls.Config) error {
	return g.serve(ctx, ln, tlsConf)
}

func (g *Gateway) serve(ctx context.Context, ln net.Listener, tlsConf *tls.Config) error {
	srv := g.Server(ln.Addr().String())
	if tlsConf != nil {
		srv.TLSConfig = tlsConf
	}

	errCh := make(chan error, 1)
	go func() {
		// ServeTLS serves over the listener we already have; Serve only works
		// when there is no certificate configured.
		var err error
		if tlsConf != nil {
			err = srv.ServeTLS(ln, "", "")
		} else {
			err = srv.Serve(ln)
		}
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	defer g.Close()
	if err := srv.Shutdown(shutdownCtx); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// Close releases what New bound outside the HTTP server: the shared ICE UDP
// port, if one was configured. Serve and ServeTLS call it when they return
// after shutdown; call it directly only for a gateway that is never served.
func (g *Gateway) Close() error {
	if g.udpMux == nil {
		return nil
	}
	err := g.udpMux.Close()
	g.udpMux = nil
	return err
}

// validateICE rejects ICE settings that would otherwise fail per browser, at
// offer time, where the only symptom is a call that never connects.
func validateICE(cfg Config) error {
	if (cfg.UDPPortMin == 0) != (cfg.UDPPortMax == 0) {
		return fmt.Errorf("ice port range: set both -ice-port-min and -ice-port-max, or neither (got %d-%d)",
			cfg.UDPPortMin, cfg.UDPPortMax)
	}
	if cfg.UDPPortMin > cfg.UDPPortMax {
		return fmt.Errorf("ice port range: -ice-port-min %d is above -ice-port-max %d", cfg.UDPPortMin, cfg.UDPPortMax)
	}
	if cfg.ICEUDPPort < 0 || cfg.ICEUDPPort > 65535 {
		return fmt.Errorf("-ice-udp-port %d is out of range 1-65535", cfg.ICEUDPPort)
	}
	if _, err := webrtctransport.ParsePublicIPs(strings.Join(cfg.ICEPublicIPs, ",")); err != nil {
		return fmt.Errorf("-ice-public-ip: %w", err)
	}
	return nil
}

// TLSConfig resolves the listener's TLS settings from the certificate flags.
//
// It returns a nil config and the "http" scheme when no certificate was asked
// for. The tlsDir form mints a self-signed certificate covering localhost and
// every local address, which is what makes a LAN address work at all: browsers
// treat only localhost as a secure origin, so a plain-HTTP LAN address silently
// loses the microphone and nothing explains why.
func TLSConfig(certPath, keyPath, tlsDir string) (*tls.Config, string, error) {
	load := func(c, k string) (tls.Certificate, error) {
		return tls.LoadX509KeyPair(c, k)
	}

	switch {
	case certPath != "" && keyPath != "":
		cert, err := load(certPath, keyPath)
		if err != nil {
			return nil, "", fmt.Errorf("load TLS key pair: %w", err)
		}
		return tlsConfigFor(cert), "https", nil

	case tlsDir != "":
		certPath := filepath.Join(tlsDir, "cert.pem")
		keyPath := filepath.Join(tlsDir, "key.pem")
		if err := devcert.Ensure(certPath, keyPath); err != nil {
			return nil, "", fmt.Errorf("generate development certificate: %w", err)
		}
		cert, err := load(certPath, keyPath)
		if err != nil {
			return nil, "", fmt.Errorf("load development certificate: %w", err)
		}
		return tlsConfigFor(cert), "https", nil
	}
	return nil, "http", nil
}

func tlsConfigFor(cert tls.Certificate) *tls.Config {
	return &tls.Config{
		Certificates: []tls.Certificate{cert},
		MinVersion:   tls.VersionTLS12,
	}
}

// devHandler serves the API from api and the frontend from disk, with a
// permissive cache policy so hot reload actually reloads.
func devHandler(api http.Handler, dir string) http.Handler {
	files := http.FileServer(http.Dir(dir))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/ws") || r.URL.Path == "/healthz" ||
			strings.HasPrefix(r.URL.Path, "/api/") || strings.HasPrefix(r.URL.Path, "/auth/") {
			api.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		// Single-page app: unknown paths fall back to index.html so client-side
		// routing works on reload.
		if r.URL.Path != "/" {
			if _, err := os.Stat(dir + r.URL.Path); err != nil {
				http.ServeFile(w, r, dir+"/index.html")
				return
			}
		}
		files.ServeHTTP(w, r)
	})
}

// LANURL builds a URL for a non-loopback address, since "listening on
// 0.0.0.0" is not something anyone can paste into a browser.
func LANURL(scheme, addr string) string {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return ""
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsUnspecified() {
		return ""
	}
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return ""
	}
	for _, a := range addrs {
		ipNet, ok := a.(*net.IPNet)
		if !ok || ipNet.IP.IsLoopback() || ipNet.IP.IsLinkLocalUnicast() {
			continue
		}
		return scheme + "://" + net.JoinHostPort(ipNet.IP.String(), port)
	}
	return ""
}

var _ = devcert.Ensure
