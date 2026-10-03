package hub

import (
	"fmt"
	"net"
	"strconv"
	"strings"

	"github.com/mumble-neo/gateway/internal/auth"
)

// DefaultPort is Mumble's port for both control and voice. Applied when a user
// types a bare hostname, which is what they almost always do.
const DefaultPort = "64738"

// Server is a Mumble server a browser can connect to.
type Server struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Address string `json:"address"`
	// Password is deliberately not serialised: it stays server-side and is only
	// ever used when this entry is chosen. A browser cannot read it.
	Password string `json:"-"`
	// PasswordRequired is only set in /api/servers responses, and only when SSO
	// is on: whether THIS caller must type the server password itself (a guest,
	// for a server that has one). Absent in mode off, which is today's answer.
	PasswordRequired *bool `json:"passwordRequired,omitempty"`
}

// Choice is what a browser asked to connect to. A browser may name a configured
// server by ID, or supply an arbitrary address.
type Choice struct {
	ID      string
	Address string
	// Password is consulted for an arbitrary address, and for a configured
	// server that has no stored password. A configured server WITH a stored
	// password always uses that one, so a page cannot substitute its own.
	Password string
}

// Resolve turns a browser's choice into a concrete server.
//
// Resolution order:
//
//  1. An ID that matches a configured server wins. Its stored password is used,
//     so a hostile page cannot swap in the credential for a known server. A
//     configured server with NO stored password takes the browser's, which is
//     how a public gateway fronts a password-protected server without handing
//     the password to everyone who can reach the page.
//  2. Otherwise an address is used, if arbitrary servers are permitted.
//  3. Otherwise the first configured server is the default.
func (h *Hub) Resolve(choice Choice) (Server, error) {
	s, _, err := h.resolve(choice)
	return s, err
}

// resolve is Resolve, also reporting whether the result is one of the
// configured servers. That is what decides whether a signed-in user's
// certificate and group tokens may be sent: never to an address a browser
// typed in.
//
// With SSO on, an address equal to a configured server's address is treated
// as that configured server, so the password rule and the identity apply the
// same way however the browser spelled its choice. In mode off resolution is
// exactly what it always was.
func (h *Hub) resolve(choice Choice) (Server, bool, error) {
	if id := strings.TrimSpace(choice.ID); id != "" {
		if s, ok := h.serverByID(id); ok {
			return withBrowserPassword(s, choice), true, nil
		}
		// Fall through: a stale link naming a removed server should still be
		// able to fall back to the default rather than fail outright.
	}

	if addr := strings.TrimSpace(choice.Address); addr != "" {
		if !h.cfg.AllowAnyServer {
			return Server{}, false, fmt.Errorf("this gateway only serves a fixed list of servers")
		}
		normalised, err := NormaliseAddress(addr)
		if err != nil {
			return Server{}, false, err
		}
		if h.mode() != auth.ModeOff {
			if s, ok := h.serverByAddress(normalised); ok {
				return withBrowserPassword(s, choice), true, nil
			}
		}
		return Server{
			ID:       "custom",
			Name:     normalised,
			Address:  normalised,
			Password: choice.Password,
		}, false, nil
	}

	if len(h.cfg.Servers) > 0 {
		return withBrowserPassword(h.cfg.Servers[0], choice), true, nil
	}
	return Server{}, false, fmt.Errorf("no mumble server is configured")
}

// serverByAddress finds a configured server whose address is addr, comparing
// normalised forms without regard to case.
func (h *Hub) serverByAddress(addr string) (Server, bool) {
	for _, s := range h.cfg.Servers {
		n, err := NormaliseAddress(s.Address)
		if err != nil {
			continue
		}
		if strings.EqualFold(n, addr) {
			return s, true
		}
	}
	return Server{}, false
}

// withBrowserPassword fills in the browser's password for a configured server
// that stores none. A stored password is never overridden.
func withBrowserPassword(s Server, choice Choice) Server {
	if s.Password == "" {
		s.Password = choice.Password
	}
	return s
}

func (h *Hub) serverByID(id string) (Server, bool) {
	for _, s := range h.cfg.Servers {
		if strings.EqualFold(s.ID, id) || strings.EqualFold(s.Name, id) {
			return s, true
		}
	}
	return Server{}, false
}

// PublicServers returns the list for the browser, without passwords.
func (h *Hub) PublicServers() []Server {
	out := make([]Server, 0, len(h.cfg.Servers))
	for _, s := range h.cfg.Servers {
		s.Password = ""
		s.PasswordRequired = nil
		out = append(out, s)
	}
	return out
}

// ServersFor returns the list for one caller. With SSO on, every entry says
// whether this caller has to supply the password: a guest does for a server
// that has one, a signed-in user never does (the gateway supplies it). In mode
// off it is PublicServers, unchanged.
func (h *Hub) ServersFor(id *auth.Identity) []Server {
	out := h.PublicServers()
	if h.mode() == auth.ModeOff {
		return out
	}
	for i, s := range h.cfg.Servers {
		required := id == nil && s.Password != ""
		out[i].PasswordRequired = &required
	}
	return out
}

// AllowsAnyServer reports whether arbitrary addresses are accepted.
func (h *Hub) AllowsAnyServer() bool { return h.cfg.AllowAnyServer }

// NormaliseAddress validates a user-supplied Mumble address, fills in the
// default port when one is missing, and strips a pasted scheme.
//
// Being forgiving about the port matters: every Mumble user types a hostname,
// not host:port, and rejecting that would look like a broken form. Being strict
// about ambiguity also matters: an address with several colons and no brackets
// could be an IPv6 literal or a host:port, and guessing wrong connects to
// something the user did not mean.
func NormaliseAddress(addr string) (string, error) {
	// Leading and trailing whitespace is a paste artefact; whitespace inside the
	// address is a typo, and the two deserve different treatment.
	addr = strings.TrimSpace(addr)
	if addr == "" {
		return "", fmt.Errorf("address is empty")
	}
	if strings.ContainsAny(addr, " \t\r\n") {
		return "", fmt.Errorf("address contains whitespace")
	}

	for _, scheme := range []string{"mumble://", "mumble:", "https://", "http://", "//"} {
		if strings.HasPrefix(strings.ToLower(addr), scheme) {
			addr = addr[len(scheme):]
			break
		}
	}
	if addr == "" {
		return "", fmt.Errorf("address is empty")
	}
	if strings.Contains(addr, "/") {
		return "", fmt.Errorf("address must be a host or host:port, without a path")
	}

	// Already bracketed, which is how an IPv6 host is written with a port.
	if strings.HasPrefix(addr, "[") {
		end := strings.Index(addr, "]")
		if end < 0 {
			return "", fmt.Errorf("%q has an unclosed bracket", addr)
		}
		host := addr[1:end]
		rest := addr[end+1:]
		if host == "" {
			return "", fmt.Errorf("address is missing a host")
		}
		if rest == "" {
			return net.JoinHostPort(host, DefaultPort), nil
		}
		if !strings.HasPrefix(rest, ":") {
			return "", fmt.Errorf("%q is not a valid host:port", addr)
		}
		if err := validatePort(rest[1:]); err != nil {
			return "", err
		}
		// JoinHostPort leaves an already-bracketed IPv6 host alone.
		return net.JoinHostPort(host, rest[1:]), nil
	}

	switch strings.Count(addr, ":") {
	case 0:
		return net.JoinHostPort(addr, DefaultPort), nil

	case 1:
		host, port, _ := strings.Cut(addr, ":")
		if host == "" {
			return "", fmt.Errorf("address is missing a host")
		}
		if err := validatePort(port); err != nil {
			return "", err
		}
		return net.JoinHostPort(host, port), nil

	default:
		// Several colons: a bare IPv6 literal, or something ambiguous.
		if ip := net.ParseIP(addr); ip != nil {
			return net.JoinHostPort(addr, DefaultPort), nil
		}
		return "", fmt.Errorf(
			"%q is ambiguous: if this is an IPv6 address with a port, write it as [address]:port",
			addr)
	}
}

// validatePort checks a port string without touching the host.
func validatePort(port string) error {
	if port == "" {
		return fmt.Errorf("address is missing a port")
	}
	n, err := strconv.Atoi(port)
	if err != nil {
		return fmt.Errorf("%q is not a valid port", port)
	}
	if n < 1 || n > 65535 {
		return fmt.Errorf("port %d is out of range", n)
	}
	return nil
}
