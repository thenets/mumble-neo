package hub

import (
	"crypto/tls"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/mumble-neo/gateway/internal/auth"
)

// Authenticator is what the hub needs from single sign-on. *auth.Authenticator
// implements it; hub tests use a fake.
type Authenticator interface {
	Mode() auth.Mode
	// Identify reads the request's session cookie. It is called once per
	// websocket, at the upgrade, and once per /api/servers request.
	Identify(r *http.Request) (*auth.Identity, bool)
}

// CertStore hands out each signed-in user's persistent Mumble client
// certificate. *certstore.Store implements it.
type CertStore interface {
	Get(issuer, subject, commonName string) (tls.Certificate, error)
}

// mode is the SSO mode, off when no authenticator is configured.
func (h *Hub) mode() auth.Mode {
	if h.cfg.Auth == nil {
		return auth.ModeOff
	}
	return h.cfg.Auth.Mode()
}

// identify returns the signed-in user behind r, or nil for a guest. In mode
// off it never asks, so nothing about a request can change today's behaviour.
func (h *Hub) identify(r *http.Request) *auth.Identity {
	if h.mode() == auth.ModeOff {
		return nil
	}
	if id, ok := h.cfg.Auth.Identify(r); ok {
		return id
	}
	return nil
}

// refuseUnauthenticated answers 401 when SSO is required and r carries no
// valid session. It reports whether it did.
func (h *Hub) refuseUnauthenticated(w http.ResponseWriter, id *auth.Identity) bool {
	if h.mode() != auth.ModeRequired || id != nil {
		return false
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusUnauthorized)
	_ = json.NewEncoder(w).Encode(map[string]string{
		"error": "sign-in required",
	})
	return true
}

// dialPlan is everything handleHello decides before it dials: who the user is
// on the Mumble server and what they present.
type dialPlan struct {
	server     Server
	configured bool
	name       string
	password   string
	cert       *tls.Certificate
	tokens     []string
}

// plan applies the SSO rules to a greeting.
//
//   - Mode off: today's behaviour. The browser's name, the configured server's
//     stored password, the browser's password only for an arbitrary address.
//   - Signed in: the name is the identity's, whatever the greeting says. For a
//     configured server the stored password is supplied, and so are the user's
//     certificate and their groups as access tokens. For an arbitrary address
//     neither the certificate nor the tokens are sent: they identify the user,
//     and an address typed into a browser is nobody the operator vouched for.
//   - Guest with SSO on: a configured server's stored password is NOT supplied;
//     the guest's own password is used, so knowing the gateway's address no
//     longer means knowing the server password.
func (h *Hub) plan(id *auth.Identity, msg clientMessage) (dialPlan, error) {
	server, configured, err := h.resolve(Choice{
		ID:       msg.ServerID,
		Address:  msg.ServerAddress,
		Password: msg.ServerPassword,
	})
	if err != nil {
		return dialPlan{}, err
	}
	p := dialPlan{
		server:     server,
		configured: configured,
		name:       sanitiseName(msg.Name, h.cfg.DefaultName, h.cfg.MaxNameLength),
		password:   server.Password,
	}
	if h.mode() == auth.ModeOff {
		return p, nil
	}

	if id == nil {
		if configured {
			p.password = msg.ServerPassword
		}
		if holder := h.signedInHolding(p.name, server.Address); holder != "" {
			// Murmur lets a second connection from the same address take a
			// name that is in use and drops the first, and every gateway
			// session comes from the gateway's address. Without this, a guest
			// typing a signed-in user's name would knock them off the server.
			return dialPlan{}, fmt.Errorf("the name %q belongs to a signed-in user; choose another", p.name)
		}
		return p, nil
	}

	p.name = sanitiseName(id.Username, h.cfg.DefaultName, h.cfg.MaxNameLength)
	if !configured {
		return p, nil
	}
	if h.cfg.Certs != nil {
		cert, err := h.cfg.Certs.Get(id.Issuer, id.Subject, p.name)
		if err != nil {
			// Not fatal to the session in principle, but connecting without
			// the certificate would present a registered user as a guest, or
			// be refused under their own name; neither is what they expect.
			h.log.Error("could not load the user's certificate",
				"user", id.Username, "sub", id.Subject, "error", err)
			return dialPlan{}, fmt.Errorf("your Mumble certificate could not be loaded; ask the administrator to check the gateway's data directory")
		}
		p.cert = &cert
	}
	p.tokens = append([]string(nil), id.Groups...)
	return p, nil
}

// signedInHolding returns the session id of a signed-in session already using
// name on the server at addr, or "".
func (h *Hub) signedInHolding(name, addr string) string {
	h.mu.RLock()
	defer h.mu.RUnlock()
	for _, s := range h.sessions {
		s.mu.RLock()
		match := s.identity != nil && s.mumble != nil &&
			strings.EqualFold(s.name, name) && s.server.Address == addr
		s.mu.RUnlock()
		if match {
			return s.ID
		}
	}
	return ""
}

// supersede marks every other session of the same user on the same server as
// replaced, so when murmur drops it (it keeps only the newest session for a
// certificate) the browser is told why rather than seeing a generic loss.
//
// It is called before dialling, because murmur drops the old session during
// the new one's authentication and the old session's disconnect can be
// processed before the new Dial even returns. If the new dial fails, the
// returned undo clears the marks again.
func (h *Hub) supersede(self *Session, id *auth.Identity, addr string) (undo func()) {
	h.mu.RLock()
	var marked []*Session
	for _, s := range h.sessions {
		if s == self {
			continue
		}
		s.mu.Lock()
		if s.identity != nil && s.identity.Issuer == id.Issuer && s.identity.Subject == id.Subject &&
			s.mumble != nil && s.server.Address == addr && !s.superseded {
			s.superseded = true
			marked = append(marked, s)
		}
		s.mu.Unlock()
	}
	h.mu.RUnlock()
	return func() {
		for _, s := range marked {
			s.mu.Lock()
			s.superseded = false
			s.mu.Unlock()
		}
	}
}

// replacedMessage is what a browser whose session was taken over is told.
const replacedMessage = "You signed in from another tab or device, so this session was closed."

// guestReplacedMessage is the same for a guest, whose session is replaced by
// anyone joining under the same name.
const guestReplacedMessage = "Someone joined this server with the same name from elsewhere, so this session was closed."

// capitalise upper-cases the first letter of an error meant for a person.
func capitalise(s string) string {
	if s == "" {
		return s
	}
	return strings.ToUpper(s[:1]) + s[1:]
}

// codeReplaced marks that error for the frontend, which stops rather than
// offering to reconnect (reconnecting would just take the session back).
const codeReplaced = "session-replaced"
