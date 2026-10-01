// Command mumble-neo-gateway is the bridge between browsers and a Mumble server.
//
// It serves the web client, terminates the browser's control websocket, runs a
// WebRTC peer connection for audio, and owns one Mumble client per browser. The
// result is a single binary with no external services: point a browser at it and
// it is in the channel.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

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
		listen      = flag.String("listen", "127.0.0.1:8080", "address to serve the web client on")
		mumbleAddr  = flag.String("mumble", "127.0.0.1:64738", "Mumble server host:port")
		password    = flag.String("password", "", "Mumble server password (guests need none)")
		defaultName = flag.String("name", "guest", "display name used when the browser supplies none")
		transport   = flag.String("transport", "webrtc", "browser transport: webrtc or webtransport")
		slots       = flag.Int("slots", 4, "simultaneous speakers to render (one audio stream each)")
		iceServers  = flag.String("ice", "", "comma separated STUN/TURN URLs")
		icePortMin  = flag.Uint("ice-port-min", 0, "first UDP port for ICE")
		icePortMax  = flag.Uint("ice-port-max", 0, "last UDP port for ICE")
		logLevel    = flag.String("log-level", "info", "debug, info, warn or error")
		devMode     = flag.Bool("dev", false, "serve the frontend from disk instead of the embedded build")
		webDir      = flag.String("web", "", "directory to serve the frontend from (implies -dev)")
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

	h := hub.New(hub.Config{
		MumbleAddr:     *mumbleAddr,
		ServerPassword: *password,
		DefaultName:    *defaultName,
		Transport:      *transport,
		Slots:          *slots,
		ICEServers:     splitAndTrim(*iceServers),
		UDPPortMin:     uint16(*icePortMin),
		UDPPortMax:     uint16(*icePortMax),
		Log:            log,
	})

	mux := http.NewServeMux()
	mux.HandleFunc("/ws", h.ServeWS)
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
		ReadHeaderTimeout: 10 * time.Second,
		// No WriteTimeout: websockets and long-lived streams would be killed by it.
		IdleTimeout: 120 * time.Second,
	}

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", *listen, err)
	}

	log.Info("gateway listening",
		"url", "http://"+ln.Addr().String(),
		"mumble", *mumbleAddr,
		"transport", *transport)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	errCh := make(chan error, 1)
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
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
