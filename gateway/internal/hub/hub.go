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
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/mumble-neo/gateway/internal/auth"
	webrtctransport "github.com/mumble-neo/gateway/internal/transport/webrtc"
	"github.com/mumble-neo/gateway/internal/voicemap"
)

// Config configures the hub.
type Config struct {
	// Servers is the list a browser can pick from. When empty, MumbleAddr is
	// used as a single default entry so a minimal setup still works.
	Servers []Server

	// AllowAnyServer lets a browser connect to an address the gateway was not
	// configured with.
	//
	// This is what makes the client useful as a general Mumble client rather
	// than a front end for one server, and it is what Mumble's own client does.
	// It is also an SSRF primitive: anyone who can reach the gateway can make
	// it open a connection to any host:port it can see, including internal
	// ones. Fine for a trusted network, which is the only thing this gateway is
	// currently safe for, since it has no authentication of its own.
	AllowAnyServer bool

	// MumbleAddr is host:port of the default server, used when Servers is empty.
	MumbleAddr string

	// ServerPassword, when set, is the password used for the default server.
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
	// ICEPublicIPs replace the host candidates' private addresses (1:1 NAT,
	// containers). ICEUDPMux, shared by every session, puts all of them on one
	// UDP port. Both are optional; see webrtctransport.Config.
	ICEPublicIPs []string
	ICEUDPMux    webrtctransport.UDPMux

	// TURNURLs, TURNSecret and TURNTTL hand each browser a time-limited TURN
	// credential (coturn --use-auth-secret). See browserICEServers.
	TURNURLs   []string
	TURNSecret string
	TURNTTL    time.Duration

	// SessionTTL evicts sessions whose socket went away without a close frame.
	SessionTTL time.Duration

	// MaxNameLength bounds a display name.
	MaxNameLength int

	// AllowAnyOrigin accepts the websocket handshake regardless of the Origin
	// header. It is off by default because a gateway bound to a LAN address has
	// an origin that is not localhost, and without this the browser refuses the
	// connection. Turning it on means any page on the network can drive a
	// session, so it is an explicit decision rather than a default.
	AllowAnyOrigin bool

	// Auth is single sign-on. Nil means mode off: today's behaviour exactly.
	// See identity.go for what each mode changes.
	Auth Authenticator

	// Certs holds signed-in users' Mumble client certificates. Nil means
	// signed-in users connect without one (they keep their locked name and
	// tokens, but murmur cannot register them).
	Certs CertStore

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
	if len(h.cfg.Servers) == 0 && h.cfg.MumbleAddr != "" {
		h.cfg.Servers = []Server{{
			ID:       "default",
			Name:     h.cfg.MumbleAddr,
			Address:  h.cfg.MumbleAddr,
			Password: h.cfg.ServerPassword,
		}}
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
		// The page and its websocket come from the same place, so a browser's
		// Origin names the host it asked for -- the request's Host. That holds
		// on localhost, on a LAN address and behind a proxy that forwards Host,
		// so the check never needs relaxing in a real deployment; AllowAnyOrigin
		// exists for a dev server on another origin.
		CheckOrigin: func(r *http.Request) bool {
			if h.cfg.AllowAnyOrigin {
				return true
			}
			origin := r.Header.Get("Origin")
			if origin == "" {
				return true // non-browser client
			}
			return sameHost(origin, r.Host)
		},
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

// ServersJSON is the body of GET /api/servers: what a browser needs to build
// its server picker.
type ServersJSON struct {
	Servers []Server `json:"servers"`
	// AllowAny reports whether the browser may type an address the gateway was
	// not configured with.
	AllowAny bool `json:"allowAny"`
}

// ServeServers handles the server list. It is a plain HTTP endpoint rather than a
// control message because the browser needs it *before* it can send hello.
func (h *Hub) ServeServers(w http.ResponseWriter, r *http.Request) {
	id := h.identify(r)
	if h.refuseUnauthenticated(w, id) {
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if h.mode() == auth.ModeOff {
		// The list changes only on restart, so it is safe to cache briefly.
		w.Header().Set("Cache-Control", "public, max-age=60")
	} else {
		// passwordRequired depends on who is asking, so no shared cache may
		// keep it, and the browser must not reuse a guest's answer after
		// signing in.
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Vary", "Cookie")
	}
	_ = json.NewEncoder(w).Encode(ServersJSON{
		Servers:  h.ServersFor(id),
		AllowAny: h.AllowsAnyServer(),
	})
}

// ServeWS handles one browser's websocket for the lifetime of the connection.
//
// Identity is read here, once, from the upgrade request's cookie: a browser's
// WebSocket cannot send anything else, and nothing the greeting says is
// trusted about who the user is. A session outlives its cookie's expiry; the
// next connection is the one that notices.
func (h *Hub) ServeWS(w http.ResponseWriter, r *http.Request) {
	id := h.identify(r)
	if h.refuseUnauthenticated(w, id) {
		return
	}
	conn, err := h.upgrader.Upgrade(w, r, nil)
	if err != nil {
		h.log.Warn("websocket upgrade failed", "error", err)
		return
	}

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	sid := h.nextID.next()
	s := newSession(h, sid, conn)
	s.identity = id
	h.register(s)
	defer h.unregister(sid)

	if id != nil {
		h.log.Info("browser connected", "session", sid, "sessions", h.Sessions(),
			"user", id.Username, "sub", id.Subject)
	} else {
		h.log.Info("browser connected", "session", sid, "sessions", h.Sessions())
	}
	defer func() {
		s.close()
		h.log.Info("browser disconnected", "session", sid, "sessions", h.Sessions())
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

// sameHost reports whether an Origin header points at the host being served.
// Comparing host and port rather than the full origin is deliberate: the scheme
// legitimately differs when the gateway sits behind a TLS terminator.
func sameHost(origin, host string) bool {
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	return u.Host == host
}

var errNoTransport = errors.New("hub: transport unavailable")
