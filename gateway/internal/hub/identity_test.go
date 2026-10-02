package hub

import (
	"crypto/tls"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/mumble-neo/gateway/internal/auth"
)

// fakeAuth identifies whoever sends the cookie "who=<username>".
type fakeAuth struct {
	mode  auth.Mode
	users map[string]*auth.Identity
}

func (f *fakeAuth) Mode() auth.Mode { return f.mode }

func (f *fakeAuth) Identify(r *http.Request) (*auth.Identity, bool) {
	c, err := r.Cookie("who")
	if err != nil {
		return nil, false
	}
	id, ok := f.users[c.Value]
	return id, ok
}

type fakeCerts struct {
	calls []string
	fail  bool
}

func (f *fakeCerts) Get(issuer, subject, cn string) (tls.Certificate, error) {
	f.calls = append(f.calls, issuer+"|"+subject+"|"+cn)
	if f.fail {
		return tls.Certificate{}, errors.New("disk on fire")
	}
	return tls.Certificate{Certificate: [][]byte{[]byte(subject)}}, nil
}

var alice = &auth.Identity{Issuer: "https://id", Subject: "sub-a", Username: "alice", Groups: []string{"mods", "users"}}

func ssoHub(mode auth.Mode) (*Hub, *fakeCerts) {
	certs := &fakeCerts{}
	h := New(Config{
		Servers: []Server{
			{ID: "main", Name: "Main", Address: "mumble.example.com:64738", Password: "stored"},
			{ID: "open", Name: "Open", Address: "open.example.com:64738"},
		},
		AllowAnyServer: true,
		Auth:           &fakeAuth{mode: mode, users: map[string]*auth.Identity{"alice": alice}},
		Certs:          certs,
	})
	return h, certs
}

func TestPlanModeOffIsUnchanged(t *testing.T) {
	h := New(Config{
		Servers:        []Server{{ID: "main", Address: "mumble.example.com:64738", Password: "stored"}},
		AllowAnyServer: true,
	})
	p, err := h.plan(nil, clientMessage{Name: "bob", ServerID: "main", ServerPassword: "typed"})
	if err != nil {
		t.Fatal(err)
	}
	if p.name != "bob" || p.password != "stored" || p.cert != nil || p.tokens != nil {
		t.Fatalf("mode off plan = %+v; want bob, the stored password, no cert, no tokens", p)
	}
	// An address equal to a configured one stays an arbitrary address in mode
	// off, as it always was.
	p, _ = h.plan(nil, clientMessage{ServerAddress: "mumble.example.com", ServerPassword: "typed"})
	if p.configured || p.password != "typed" {
		t.Fatalf("mode off address plan = %+v", p)
	}
}

func TestPlanSignedIn(t *testing.T) {
	h, certs := ssoHub(auth.ModeOptional)
	p, err := h.plan(alice, clientMessage{Name: "not-alice", ServerID: "main", ServerPassword: "typed"})
	if err != nil {
		t.Fatal(err)
	}
	if p.name != "alice" {
		t.Errorf("name = %q; the signed-in name must win over the greeting", p.name)
	}
	if p.password != "stored" {
		t.Errorf("password = %q; a signed-in user gets the configured password", p.password)
	}
	if p.cert == nil || strings.Join(p.tokens, ",") != "mods,users" {
		t.Errorf("cert %v tokens %v; want the user's certificate and groups", p.cert != nil, p.tokens)
	}
	if len(certs.calls) != 1 || certs.calls[0] != "https://id|sub-a|alice" {
		t.Errorf("certificate lookups %v; want one keyed by issuer and subject", certs.calls)
	}

	// The configured server's address, typed in, is still that server.
	p, _ = h.plan(alice, clientMessage{ServerAddress: "MUMBLE.example.com"})
	if !p.configured || p.cert == nil || p.password != "stored" {
		t.Errorf("configured address typed in: %+v", p)
	}

	// An arbitrary address: locked name, but no certificate and no tokens.
	p, _ = h.plan(alice, clientMessage{Name: "x", ServerAddress: "elsewhere.example.org", ServerPassword: "theirs"})
	if p.configured || p.cert != nil || p.tokens != nil || p.name != "alice" || p.password != "theirs" {
		t.Errorf("arbitrary address plan = %+v; want alice, no cert, no tokens, the typed password", p)
	}
}

func TestPlanGuestWithSSO(t *testing.T) {
	h, certs := ssoHub(auth.ModeOptional)
	p, err := h.plan(nil, clientMessage{Name: "bob", ServerID: "main", ServerPassword: "typed"})
	if err != nil {
		t.Fatal(err)
	}
	if p.password != "typed" {
		t.Errorf("guest password = %q; a guest must use their own password, not the configured one", p.password)
	}
	p, _ = h.plan(nil, clientMessage{Name: "bob", ServerID: "main"})
	if p.password != "" {
		t.Errorf("guest without a password got %q", p.password)
	}
	if p.cert != nil || p.tokens != nil || len(certs.calls) != 0 {
		t.Error("a guest was given a certificate or tokens")
	}
}

func TestPlanCertificateFailureIsAnError(t *testing.T) {
	h, certs := ssoHub(auth.ModeOptional)
	certs.fail = true
	if _, err := h.plan(alice, clientMessage{ServerID: "main"}); err == nil {
		t.Fatal("connecting without the user's certificate would present them as somebody else; want an error")
	}
}

func get(t *testing.T, h http.HandlerFunc, path, who string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(http.MethodGet, path, nil)
	if who != "" {
		r.AddCookie(&http.Cookie{Name: "who", Value: who})
	}
	w := httptest.NewRecorder()
	h(w, r)
	return w
}

func TestServersPerCaller(t *testing.T) {
	h, _ := ssoHub(auth.ModeOptional)
	decode := func(w *httptest.ResponseRecorder) map[string]any {
		var body struct {
			Servers []map[string]any `json:"servers"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		out := map[string]any{}
		for _, s := range body.Servers {
			if _, leaked := s["password"]; leaked {
				t.Fatal("a password was serialised")
			}
			out[s["id"].(string)] = s["passwordRequired"]
		}
		return out
	}

	guest := get(t, h.ServeServers, "/api/servers", "")
	if got := decode(guest); got["main"] != true || got["open"] != false {
		t.Errorf("guest passwordRequired = %v; want main true, open false", got)
	}
	if cc := guest.Header().Get("Cache-Control"); !strings.Contains(cc, "no-store") || !strings.Contains(cc, "private") {
		t.Errorf("Cache-Control %q: the answer varies by caller and must not be cached", cc)
	}
	if got := decode(get(t, h.ServeServers, "/api/servers", "alice")); got["main"] != false || got["open"] != false {
		t.Errorf("signed-in passwordRequired = %v; want false everywhere", got)
	}

	// Mode off: no passwordRequired at all, and the old caching.
	off := New(Config{Servers: []Server{{ID: "main", Address: "a:1", Password: "p"}}})
	w := get(t, off.ServeServers, "/api/servers", "")
	if strings.Contains(w.Body.String(), "passwordRequired") {
		t.Errorf("mode off response mentions passwordRequired: %s", w.Body)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "public, max-age=60" {
		t.Errorf("mode off Cache-Control changed to %q", cc)
	}
}

func TestRequiredModeRefusesGuests(t *testing.T) {
	h, _ := ssoHub(auth.ModeRequired)
	if w := get(t, h.ServeServers, "/api/servers", ""); w.Code != http.StatusUnauthorized {
		t.Errorf("/api/servers for a guest: %d, want 401", w.Code)
	}
	if w := get(t, h.ServeWS, "/ws", ""); w.Code != http.StatusUnauthorized {
		t.Errorf("/ws for a guest: %d, want 401 before any upgrade", w.Code)
	}
	if w := get(t, h.ServeServers, "/api/servers", "alice"); w.Code != http.StatusOK {
		t.Errorf("/api/servers signed in: %d", w.Code)
	}
	// Optional mode lets guests through.
	opt, _ := ssoHub(auth.ModeOptional)
	if w := get(t, opt.ServeServers, "/api/servers", ""); w.Code != http.StatusOK {
		t.Errorf("optional mode refused a guest: %d", w.Code)
	}
}
