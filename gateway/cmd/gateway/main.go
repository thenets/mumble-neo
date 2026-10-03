// Command mumble-neo-gateway is the bridge between browsers and a Mumble server.
//
// It serves the web client, terminates the browser's control websocket, runs a
// WebRTC peer connection for audio, and owns one Mumble client per browser. The
// result is a single binary with no external services: point a browser at it and
// it is in the channel.
package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/mumble-neo/gateway/internal/devcert"
	"github.com/mumble-neo/gateway/internal/hub"
	"github.com/mumble-neo/gateway/web"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "gateway: %v\n", err)
		os.Exit(1)
	}
}

func run() error {
	var (
		listen         = flag.String("listen", "127.0.0.1:8080", "address to serve the web client on")
		mumbleAddr     = flag.String("mumble", "127.0.0.1:64738", "Mumble server host:port")
		password       = flag.String("password", "", "password for the default Mumble server")
		servers        = flag.String("servers", "", "comma separated name=host:port list offered to browsers")
		allowAnyServer = flag.Bool("allow-any-server", true, "let browsers connect to any Mumble address (an SSRF primitive; see README)")
		defaultName    = flag.String("name", "guest", "display name used when the browser supplies none")
		transport      = flag.String("transport", "webrtc", "browser transport: webrtc or webtransport")
		slots          = flag.Int("slots", 4, "simultaneous speakers to render (one audio stream each)")
		iceServers     = flag.String("ice", "", "comma separated STUN/TURN URLs")
		icePortMin     = flag.Uint("ice-port-min", 0, "first UDP port for ICE")
		icePortMax     = flag.Uint("ice-port-max", 0, "last UDP port for ICE")
		turnURLs       = flag.String("turn-url", "", "comma separated TURN URLs handed to browsers with a per-session credential; the shared secret is read from $MUMBLE_NEO_TURN_SECRET")
		turnTTL        = flag.Duration("turn-ttl", 24*time.Hour, "lifetime of each browser's TURN credential")
		icePublicIP    = flag.String("ice-public-ip", "", "comma separated public addresses to advertise in place of the local one (1:1 NAT, e.g. a cloud instance)")
		logLevel       = flag.String("log-level", "info", "debug, info, warn or error")
		devMode        = flag.Bool("dev", false, "serve the frontend from disk instead of the embedded build")
		tlsCert        = flag.String("tls-cert", "", "TLS certificate; enables HTTPS")
		tlsKey         = flag.String("tls-key", "", "TLS private key")
		tlsDir         = flag.String("tls-dir", "", "generate a self-signed certificate here for LAN testing")
		allowAnyOrigin = flag.Bool("allow-any-origin", false, "accept websockets from any origin (needed when binding to a LAN address)")
		webDir         = flag.String("web", "", "directory to serve the frontend from (implies -dev)")
	)
	flag.Parse()

	level, err := parseLevel(*logLevel)
	if err != nil {
		return err
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))
	slog.SetDefault(log)

	if *webDir != "" {
		*devMode = true
	}

	// Decide on TLS before the hub is built: a secure origin changes what the
	// browser will let the client do.
	scheme := "http"
	var tlsConf *tls.Config
	if *tlsCert != "" && *tlsKey != "" {
		cert, err := tls.LoadX509KeyPair(*tlsCert, *tlsKey)
		if err != nil {
			return fmt.Errorf("load TLS key pair: %w", err)
		}
		tlsConf = &tls.Config{
			Certificates: []tls.Certificate{cert},
			MinVersion:   tls.VersionTLS12,
		}
		scheme = "https"
	} else if *tlsDir != "" {
		certPath := filepath.Join(*tlsDir, "cert.pem")
		keyPath := filepath.Join(*tlsDir, "key.pem")
		if err := devcert.Ensure(certPath, keyPath); err != nil {
			return fmt.Errorf("generate development certificate: %w", err)
		}
		cert, err := tls.LoadX509KeyPair(certPath, keyPath)
		if err != nil {
			return fmt.Errorf("load development certificate: %w", err)
		}
		tlsConf = &tls.Config{
			Certificates: []tls.Certificate{cert},
			MinVersion:   tls.VersionTLS12,
		}
		scheme = "https"
	}

	// The hub's websocket check is permissive because Mumble's own trust model
	// is "anyone who can reach the port may join", but a browser enforces its own
	// origin rules. Serving on a LAN address means the origin is no longer
	// localhost, so the check has to be opted into explicitly rather than
	// happening by accident.
	if *allowAnyOrigin {
		log.Warn("accepting websocket connections from any origin")
	}

	preset, err := parseServers(*servers)
	if err != nil {
		return err
	}

	h := hub.New(hub.Config{
		Servers:        preset,
		AllowAnyServer: *allowAnyServer,
		MumbleAddr:     *mumbleAddr,
		ServerPassword: *password,
		DefaultName:    *defaultName,
		Transport:      *transport,
		Slots:          *slots,
		ICEServers:     splitAndTrim(*iceServers),
		UDPPortMin:     uint16(*icePortMin),
		UDPPortMax:     uint16(*icePortMax),
		PublicIPs:      splitAndTrim(*icePublicIP),
		TURNURLs:       splitAndTrim(*turnURLs),
		TURNSecret:     os.Getenv("MUMBLE_NEO_TURN_SECRET"),
		TURNTTL:        *turnTTL,
		AllowAnyOrigin: *allowAnyOrigin,
		Log:            log,
	})

	mux := http.NewServeMux()
	mux.HandleFunc("/ws", h.ServeWS)
	mux.HandleFunc("/api/servers", h.ServeServers)
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":   "ok",
			"sessions": h.Sessions(),
		})
	})

	var handler http.Handler = mux
	if *devMode {
		dir := *webDir
		if dir == "" {
			dir = defaultDevWebDir
		}
		handler = devHandler(mux, dir, log)
		log.Info("serving frontend from disk", "dir", dir)
	} else {
		handler = web.Handler(mux, log)
	}

	srv := &http.Server{
		Addr:              *listen,
		Handler:           handler,
		TLSConfig:         tlsConf,
		ReadHeaderTimeout: 10 * time.Second,
		// No WriteTimeout: websockets and long-lived streams would be killed by it.
		IdleTimeout: 120 * time.Second,
	}

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", *listen, err)
	}

	if *allowAnyServer {
		log.Warn("arbitrary Mumble servers are allowed: anyone who can reach this gateway can make it connect to any host it can see")
	}

	log.Info("gateway listening",
		"url", scheme+"://"+ln.Addr().String(),
		"lan_url", lanURL(scheme, ln.Addr().String()),
		"mumble", *mumbleAddr,
		"transport", *transport)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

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
		log.Info("shutting down")
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return srv.Shutdown(shutdownCtx)
}

const defaultDevWebDir = "../web/dist"

// lanURL builds a URL for a non-loopback address, since "listening on 0.0.0.0"
// is not something anyone can paste into a browser.
func lanURL(scheme, addr string) string {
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

func parseLevel(s string) (slog.Level, error) {
	var level slog.Level
	if err := level.UnmarshalText([]byte(strings.ToLower(s))); err != nil {
		return 0, fmt.Errorf("invalid log level %q", s)
	}
	return level, nil
}

func splitAndTrim(s string) []string {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	parts := strings.Split(s, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// parseServers reads the -servers flag, which is a comma separated list of
// name=host:port entries. A bare host:port is accepted and named after itself,
// because requiring a name for a single server is friction for no benefit.
func parseServers(spec string) ([]hub.Server, error) {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return nil, nil
	}

	var out []hub.Server
	for _, part := range strings.Split(spec, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		name, addr, ok := strings.Cut(part, "=")
		if !ok {
			name, addr = "", part
		}
		addr, err := hub.NormaliseAddress(addr)
		if err != nil {
			return nil, fmt.Errorf("bad -servers entry %q: %w", part, err)
		}
		id := strings.TrimSpace(name)
		if id == "" {
			id = addr
		}
		out = append(out, hub.Server{ID: id, Name: strings.TrimSpace(name), Address: addr})
	}
	return out, nil
}

// devHandler serves the API from mux and the frontend from disk, with a
// permissive cache policy so hot reload actually reloads.
func devHandler(api http.Handler, dir string, log *slog.Logger) http.Handler {
	files := http.FileServer(http.Dir(dir))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/ws") || r.URL.Path == "/healthz" {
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
