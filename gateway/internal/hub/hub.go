// Package hub connects browser sessions to Mumble sessions.
//
// Each browser gets its *own* Mumble client rather than sharing one. That costs
// a TCP and a UDP connection per user, and it buys three things that matter far
// more: the roster shows real users instead of one gateway-shaped entry, mute,
// deafen and channel changes behave the way every other Mumble client expects,
// and the whole thing interoperates with stock desktop clients without special
// cases. The alternative, multiplexing many browsers over one Mumble identity,
// was rejected for exactly those reasons.
package hub

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/mumble-neo/gateway/internal/voicemap"
)

// Config configures the hub.
type Config struct {
	// MumbleAddr is host:port of the Mumble server.
	MumbleAddr string

	// ServerPassword, when set, is the password every session authenticates
	// with. Guests otherwise connect with no password.
	ServerPassword string

	// DefaultName is used when a browser does not supply one.
	DefaultName string

	// Transport selects the browser transport: "webrtc" or "webtransport".
	Transport string

	// Slots is how many simultaneous speakers to render. Zero means the
	// transport's default. Each slot is one negotiated audio stream carrying one
	// speaker's untouched Opus frames.
	Slots int

	// ICEServers, UDPPortMin and UDPPortMax configure WebRTC connectivity.
	ICEServers []string
	UDPPortMin uint16
	UDPPortMax uint16

	// SessionTTL evicts sessions whose socket went away without a close frame.
	SessionTTL time.Duration

	// MaxNameLength bounds a display name.
	MaxNameLength int

	Log *slog.Logger
}

// Hub owns every browser session.
type Hub struct {
	cfg Config
	log *slog.Logger

	mu       sync.RWMutex
	sessions map[string]*Session

	nextID atomic64

	upgrader websocket.Upgrader
}

func (h *Hub) withDefaults() {
	if h.cfg.DefaultName == "" {
		h.cfg.DefaultName = "guest"
	}
	if h.cfg.Transport == "" {
		h.cfg.Transport = "webrtc"
	}
	if h.cfg.Slots == 0 {
		h.cfg.Slots = voicemap.DefaultSlots
	}
	if h.cfg.SessionTTL == 0 {
		h.cfg.SessionTTL = 60 * time.Second
	}
	if h.cfg.MaxNameLength == 0 {
		h.cfg.MaxNameLength = 32
	}
	if h.cfg.Log == nil {
		h.cfg.Log = slog.Default()
	}
	h.log = h.cfg.Log

	h.upgrader = websocket.Upgrader{
		ReadBufferSize:  4096,
		WriteBufferSize: 4096,
		// This is a proof of concept that runs on the user's own machine, and
		// Mumble's own trust model is "anyone who can reach the port may join".
		// The gateway therefore does not add an origin check; the websocket is
		// reachable only alongside the HTTP server, which is the thing that
		// would need protecting in a hosted deployment.
		CheckOrigin: func(*http.Request) bool { return true },
	}
}

// New builds a hub.
func New(cfg Config) *Hub {
	h := &Hub{
		cfg:      cfg,
		sessions: map[string]*Session{},
	}
	h.withDefaults()
	return h
}

// Sessions returns the live session count.
func (h *Hub) Sessions() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.sessions)
}

func (h *Hub) register(s *Session) {
	h.mu.Lock()
	h.sessions[s.ID] = s
	h.mu.Unlock()
}

func (h *Hub) unregister(id string) {
	h.mu.Lock()
	delete(h.sessions, id)
	h.mu.Unlock()
}

// broadcast sends a snapshot to every session. Roster and chat are low rate, so
// recomputing per session is cheaper and far less error-prone than tracking
// per-subscriber state.
func (h *Hub) broadcast() {
	h.mu.RLock()
	sessions := make([]*Session, 0, len(h.sessions))
	for _, s := range h.sessions {
		sessions = append(sessions, s)
	}
	h.mu.RUnlock()

	for _, s := range sessions {
		s.sendRoster()
	}
}

// ServeWS handles one browser's websocket for the lifetime of the connection.
func (h *Hub) ServeWS(w http.ResponseWriter, r *http.Request) {
	conn, err := h.upgrader.Upgrade(w, r, nil)
	if err != nil {
		h.log.Warn("websocket upgrade failed", "error", err)
		return
	}

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	id := h.nextID.next()
	s := newSession(h, id, conn)
	h.register(s)
	defer h.unregister(id)

	h.log.Info("browser connected", "session", id, "sessions", h.Sessions())
	defer func() {
		s.close()
		h.log.Info("browser disconnected", "session", id, "sessions", h.Sessions())
	}()

	s.run(ctx)
}

// atomic64 is a tiny monotonic id source; sessions do not need cryptographic ids.
type atomic64 struct {
	mu sync.Mutex
	n  uint64
}

func (a *atomic64) next() string {
	a.mu.Lock()
	a.n++
	n := a.n
	a.mu.Unlock()
	return fmt.Sprintf("s%d", n)
}

var errNoTransport = errors.New("hub: transport unavailable")
