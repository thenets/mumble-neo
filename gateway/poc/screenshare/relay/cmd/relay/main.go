// Command relay runs the screen-share proof of concept.
//
// It serves the two browser pages (sharer and viewer) and the websocket that
// carries frames between them and a real Mumble server.
//
//	go run ./poc/screenshare/relay -mumble 127.0.0.1:64738 -listen 127.0.0.1:8090
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/gorilla/websocket"

	"github.com/mumble-neo/gateway/poc/screenshare/pacer"
	"github.com/mumble-neo/gateway/poc/screenshare/payload"
	"github.com/mumble-neo/gateway/poc/screenshare/relay"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "relay: %v\n", err)
		os.Exit(1)
	}
}

func run() error {
	var (
		listen = flag.String("listen", "127.0.0.1:8090", "address to serve the harness on")
		mumble = flag.String("mumble", "127.0.0.1:64738", "Mumble server host:port")
		limit  = flag.Int("message-limit", pacer.DefaultLimit, "must match the server's pluginmessagelimit")
		burst  = flag.Int("message-burst", pacer.DefaultBurst, "must match the server's pluginmessageburst")
		dataID = flag.String("data-id", "mumble-neo/screenshare", "plugin dataID")
		logLvl = flag.String("log-level", "info", "debug, info, warn, error")
	)
	flag.Parse()

	level, err := parseLevel(*logLvl)
	if err != nil {
		return err
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))
	slog.SetDefault(log)

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	r, err := relay.New(ctx, relay.Config{
		MumbleAddr:   *mumble,
		SharerName:   "poc-sharer",
		ViewerName:   "poc-viewer",
		MessageLimit: *limit,
		MessageBurst: *burst,
		DataID:       *dataID,
		Log:          log,
	})
	if err != nil {
		return err
	}
	defer r.Close()

	srv := newServer(r, log)
	httpSrv := &http.Server{
		Addr:              *listen,
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
		// No WriteTimeout: the viewer socket is long-lived and a write deadline
		// would sever it mid-session.
	}

	sharer, viewer := r.Sessions()
	log.Info("relay ready",
		"url", "http://"+*listen,
		"mumble", *mumble,
		"dataID", *dataID,
		"sharer_session", sharer,
		"viewer_session", viewer,
		"message_limit", *limit,
		"message_burst", *burst)

	errCh := make(chan error, 1)
	go func() {
		if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
		log.Info("shutting down")
	}
	shutdownCtx, shutCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer shutCancel()
	return httpSrv.Shutdown(shutdownCtx)
}

func parseLevel(s string) (slog.Level, error) {
	var l slog.Level
	if err := l.UnmarshalText([]byte(s)); err != nil {
		return 0, fmt.Errorf("invalid log level %q", s)
	}
	return l, nil
}

type server struct {
	relay    *relay.Relay
	log      *slog.Logger
	upgrader websocket.Upgrader
	// pageDir holds the static harness. Populated by newServer from the embedded
	// copy in js/.
	pages map[string][]byte
}

func newServer(r *relay.Relay, log *slog.Logger) http.Handler {
	s := &server{
		relay: r,
		log:   log,
		upgrader: websocket.Upgrader{
			ReadBufferSize: 4096, WriteBufferSize: 1 << 20,
		},
		pages: loadPages(),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/sharer", s.servePage("sharer.html"))
	mux.HandleFunc("/viewer", s.servePage("viewer.html"))
	mux.HandleFunc("/ws/sharer", s.handleSharer)
	mux.HandleFunc("/ws/viewer", s.handleViewer)
	mux.HandleFunc("/stats", s.handleStats)
	mux.HandleFunc("/reset", s.handleReset)
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok"})
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/sharer", http.StatusFound)
	})
	return mux
}

func (s *server) servePage(name string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		body, ok := s.pages[name]
		if !ok {
			http.Error(w, "page not embedded", http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(body)
	}
}

func (s *server) handleStats(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(s.relay.Stats())
}

func (s *server) handleReset(w http.ResponseWriter, _ *http.Request) {
	s.relay.ResetCounters()
	s.handleStats(w, nil)
}

// handleSharer accepts frames from the browser and relays them.
func (s *server) handleSharer(w http.ResponseWriter, r *http.Request) {
	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		s.log.Warn("sharer upgrade failed", "error", err)
		return
	}
	defer conn.Close()

	s.relay.AttachSharer(conn)
	defer s.relay.DetachSharer(conn)

	s.log.Info("sharer attached")
	defer s.log.Info("sharer detached")

	// The browser sends a compact JSON header then raw bytes; anything else is
	// ignored. Binary framing rather than base64, because a frame is up to a few
	// kilobytes and base64 would add a third for nothing.
	conn.SetReadLimit(1 << 20)
	for {
		msgType, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		if msgType != websocket.BinaryMessage {
			continue
		}
		// Header is a single JSON line terminated by \n, then the payload.
		nl := indexByte(data, '\n')
		if nl < 0 {
			continue
		}
		var hdr struct {
			Seq    uint16 `json:"seq"`
			Width  uint16 `json:"width"`
			Height uint16 `json:"height"`
			Codec  string `json:"codec"`
		}
		if err := json.Unmarshal(data[:nl], &hdr); err != nil {
			s.log.Debug("bad frame header", "error", err)
			continue
		}
		codec, err := payload.CodecFromContentType(hdr.Codec)
		if err != nil {
			s.log.Debug("unsupported codec", "codec", hdr.Codec)
			continue
		}

		frame := payload.Frame{
			Sequence: hdr.Seq,
			Width:    hdr.Width,
			Height:   hdr.Height,
			Codec:    codec,
			Data:     data[nl+1:],
		}
		if err := s.relay.SendFrame(frame); err != nil {
			s.log.Warn("relay send failed", "error", err)
		}
	}
}

// handleViewer streams reassembled frames to the browser.
func (s *server) handleViewer(w http.ResponseWriter, r *http.Request) {
	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		s.log.Warn("viewer upgrade failed", "error", err)
		return
	}
	defer conn.Close()

	s.relay.AttachViewer(conn)
	defer s.relay.DetachViewer(conn)

	s.log.Info("viewer attached", "viewers", s.relay.Stats().ViewerCount)
	defer s.log.Info("viewer detached")

	// Read until the peer goes away, so close frames are handled.
	go func() {
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				conn.Close()
				return
			}
		}
	}()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-time.After(30 * time.Second):
			_ = conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second))
		}
	}
}

func indexByte(b []byte, c byte) int {
	for i := range b {
		if b[i] == c {
			return i
		}
	}
	return -1
}
