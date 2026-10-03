package auth

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/mumble-neo/gateway/internal/oidctest"
)

// env is one fake provider and one gateway-shaped HTTP server with the
// Authenticator's routes on it, the way the gateway lane will mount them.
type env struct {
	p   *oidctest.Provider
	a   *Authenticator
	srv *httptest.Server
	cfg Config
}

const testClient = "mumble-neo"

var testKey = []byte("0123456789abcdef0123456789abcdef-test-key")

func quietLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

// setup starts a provider and a gateway. mutate may change the config (and
// the provider) before New runs discovery.
func setup(t *testing.T, mutate func(*Config, *oidctest.Provider)) *env {
	t.Helper()
	p := oidctest.New(t)
	mux := http.NewServeMux()
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	cfg := Config{
		Mode:         ModeOptional,
		Issuer:       p.Issuer(),
		ClientID:     testClient,
		ClientSecret: "s3cret",
		RedirectURL:  srv.URL + "/auth/callback",
		ProviderName: "Pocket ID",
		SessionKey:   testKey,
		HTTPClient:   p.Client(),
		Log:          quietLog(),
	}
	if mutate != nil {
		mutate(&cfg, p)
	}
	p.RegisterClient(testClient, cfg.ClientSecret, srv.URL+"/auth/callback")
	a, err := New(context.Background(), cfg)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	a.Register(mux)
	return &env{p: p, a: a, srv: srv, cfg: cfg}
}

func (e *env) browser() *http.Client { return e.p.Browser() }

func (e *env) login(t *testing.T, c *http.Client, ret string) (*http.Response, error) {
	t.Helper()
	return oidctest.Login(context.Background(), c, e.srv.URL, ret)
}

func (e *env) mustLogin(t *testing.T) *http.Client {
	t.Helper()
	c := e.browser()
	if _, err := e.login(t, c, ""); err != nil {
		t.Fatalf("login: %v", err)
	}
	return c
}

// identify runs Identify on a request carrying c's cookies for the gateway.
func (e *env) identify(c *http.Client) (*Identity, bool) {
	r := httptest.NewRequest(http.MethodGet, e.srv.URL+"/ws", nil)
	u, _ := url.Parse(e.srv.URL)
	for _, ck := range c.Jar.Cookies(u) {
		r.AddCookie(ck)
	}
	return e.a.Identify(r)
}

func (e *env) me(t *testing.T, c *http.Client) map[string]any {
	t.Helper()
	resp, err := c.Get(e.srv.URL + "/api/me")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Errorf("/api/me Cache-Control = %q", cc)
	}
	var m map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&m); err != nil {
		t.Fatal(err)
	}
	return m
}

func noFollow(c *http.Client) *http.Client {
	cc := *c
	cc.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &cc
}

func TestParseMode(t *testing.T) {
	for in, want := range map[string]Mode{"": ModeOff, "off": ModeOff, "OPTIONAL": ModeOptional, " required ": ModeRequired} {
		if got, err := ParseMode(in); err != nil || got != want {
			t.Errorf("ParseMode(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	if _, err := ParseMode("on"); err == nil {
		t.Error(`ParseMode("on") succeeded`)
	}
}

func TestHappyPath(t *testing.T) {
	for _, tc := range []struct {
		name   string
		secret string
	}{{"confidential", "s3cret"}, {"public", ""}} {
		t.Run(tc.name, func(t *testing.T) {
			e := setup(t, func(c *Config, _ *oidctest.Provider) { c.ClientSecret = tc.secret })
			c := e.browser()
			resp, err := e.login(t, c, "/rooms?id=3#x")
			if err != nil {
				t.Fatal(err)
			}
			if loc := resp.Header.Get("Location"); loc != "/rooms?id=3#x" {
				t.Errorf("callback redirected to %q, want the return path", loc)
			}

			id, ok := e.identify(c)
			if !ok {
				t.Fatal("Identify: not signed in after login")
			}
			want := Identity{Issuer: e.p.Issuer(), Subject: "u-alice", Username: "alice",
				DisplayName: "Alice Example", Email: "alice@example.com", Groups: []string{"mods"}}
			got := *id
			got.Expires = time.Time{}
			if fmt.Sprint(got) != fmt.Sprint(want) {
				t.Errorf("identity = %+v, want %+v", got, want)
			}
			if d := time.Until(id.Expires); d < 23*time.Hour || d > 24*time.Hour {
				t.Errorf("session lasts %v, want the 24h default", d)
			}

			me := e.me(t, c)
			user, _ := me["user"].(map[string]any)
			if me["mode"] != "optional" || me["authenticated"] != true || me["providerName"] != "Pocket ID" ||
				me["loginUrl"] != "/auth/login" || me["logoutUrl"] != "/auth/logout" ||
				user["username"] != "alice" || user["displayName"] != "Alice Example" ||
				user["email"] != "alice@example.com" || fmt.Sprint(user["groups"]) != "[mods]" {
				t.Errorf("/api/me = %v", me)
			}

			// The flow asked for what it should have.
			az := e.p.LastAuthorize()
			if az.Get("state") == "" || az.Get("nonce") == "" {
				t.Errorf("authorize lacked state or nonce: %v", az)
			}
			if got := az.Get("scope"); got != "openid profile email groups" {
				t.Errorf("scope = %q", got)
			}
		})
	}
}

// PKCE is used on every flow, with S256, and the verifier sent to the token
// endpoint is the one whose challenge went to authorize.
func TestPKCEAlwaysS256(t *testing.T) {
	for _, secret := range []string{"s3cret", ""} {
		e := setup(t, func(c *Config, _ *oidctest.Provider) { c.ClientSecret = secret })
		e.mustLogin(t)
		az, tok := e.p.LastAuthorize(), e.p.LastToken()
		if az.Get("code_challenge_method") != "S256" {
			t.Fatalf("secret %q: code_challenge_method = %q", secret, az.Get("code_challenge_method"))
		}
		sum := sha256.Sum256([]byte(tok.Get("code_verifier")))
		if base64.RawURLEncoding.EncodeToString(sum[:]) != az.Get("code_challenge") {
			t.Errorf("secret %q: verifier does not match challenge", secret)
		}
		// Confidential clients authenticate with Basic (no secret in the
		// form); public clients name themselves in the form.
		if secret != "" && (tok.Has("client_secret") || tok.Has("client_id")) {
			t.Errorf("confidential client sent credentials in the form: %v", tok)
		}
		if secret == "" && tok.Get("client_id") != testClient {
			t.Errorf("public client did not send client_id: %v", tok)
		}
		if errs := e.p.TokenErrors(); len(errs) != 0 {
			t.Errorf("token endpoint refused requests: %v", errs)
		}
	}
}

// A code obtained by one browser's login cannot be redeemed through another
// browser's callback: the state does not match, and even if an attacker gets
// past that the verifier would not.
func TestCodeInjectionRefused(t *testing.T) {
	e := setup(t, nil)
	victim, attacker := e.browser(), e.browser()

	// The attacker starts a sign-in and takes the provider's redirect, with
	// their code, without delivering it.
	code, state := startLogin(t, e, attacker)
	// The victim has their own login in flight.
	startLogin(t, e, victim)
	resp := callback(t, e, victim, url.Values{"code": {code}, "state": {state}})
	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("injected code: status %d, want 400", resp.StatusCode)
	}
	if _, ok := e.identify(victim); ok {
		t.Error("victim is signed in with the attacker's code")
	}
}

// startLogin walks /auth/login → authorize and returns the code and state the
// provider sent back, without visiting the callback.
func startLogin(t *testing.T, e *env, c *http.Client) (code, state string) {
	t.Helper()
	nf := noFollow(c)
	resp, err := nf.Get(e.srv.URL + "/auth/login")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	resp, err = nf.Get(resp.Header.Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	loc, err := resp.Location()
	if err != nil {
		t.Fatalf("authorize did not redirect: %d", resp.StatusCode)
	}
	return loc.Query().Get("code"), loc.Query().Get("state")
}

func callback(t *testing.T, e *env, c *http.Client, q url.Values) *http.Response {
	t.Helper()
	resp, err := noFollow(c).Get(e.srv.URL + "/auth/callback?" + q.Encode())
	if err != nil {
		t.Fatal(err)
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	return resp
}

func TestStateMismatch(t *testing.T) {
	e := setup(t, nil)
	c := e.browser()
	code, state := startLogin(t, e, c)
	if resp := callback(t, e, c, url.Values{"code": {code}, "state": {state + "x"}}); resp.StatusCode != http.StatusBadRequest {
		t.Errorf("tampered state: status %d, want 400", resp.StatusCode)
	}
	if _, ok := e.identify(c); ok {
		t.Error("signed in despite a state mismatch")
	}
	// The login cookie was consumed: replaying the right state now fails too.
	if resp := callback(t, e, c, url.Values{"code": {code}, "state": {state}}); resp.StatusCode != http.StatusBadRequest {
		t.Errorf("replay after failure: status %d, want 400", resp.StatusCode)
	}
	// A callback with no login in flight at all.
	if resp := callback(t, e, e.browser(), url.Values{"code": {code}, "state": {state}}); resp.StatusCode != http.StatusBadRequest {
		t.Errorf("callback without login cookie: status %d, want 400", resp.StatusCode)
	}
	// A provider that does not echo state.
	e.p.SetFaults(oidctest.Faults{SkipStateEcho: true})
	if _, err := e.login(t, e.browser(), ""); !isStatus(err, http.StatusBadRequest) {
		t.Errorf("no state echoed: %v, want 400", err)
	}
}

func TestLoginStateExpires(t *testing.T) {
	e := setup(t, nil)
	c := e.browser()
	code, state := startLogin(t, e, c)
	e.a.now = func() time.Time { return time.Now().Add(loginTTL + time.Minute) }
	if resp := callback(t, e, c, url.Values{"code": {code}, "state": {state}}); resp.StatusCode != http.StatusBadRequest {
		t.Errorf("stale login: status %d, want 400", resp.StatusCode)
	}
}

func isStatus(err error, status int) bool {
	var le *oidctest.LoginError
	return errors.As(err, &le) && le.Status == status
}

// Every way the provider's answer can be wrong ends in an error page and no
// session.
func TestProviderFaultsRefused(t *testing.T) {
	for _, tc := range []struct {
		name   string
		f      oidctest.Faults
		status int
	}{
		{"denied consent", oidctest.Faults{DenyConsent: true}, http.StatusForbidden},
		{"wrong nonce", oidctest.Faults{WrongNonce: true}, http.StatusBadGateway},
		{"expired ID token", oidctest.Faults{Expired: true}, http.StatusBadGateway},
		{"bad signature", oidctest.Faults{BadSignature: true}, http.StatusBadGateway},
		{"wrong audience", oidctest.Faults{WrongAudience: true}, http.StatusBadGateway},
		{"wrong issuer", oidctest.Faults{WrongIssuer: true}, http.StatusBadGateway},
		{"no ID token", oidctest.Faults{NoIDToken: true}, http.StatusBadGateway},
		{"userinfo subject differs", oidctest.Faults{UserinfoSubject: "u-mallory"}, http.StatusBadGateway},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := setup(t, nil)
			if tc.f.UserinfoSubject != "" {
				// Only consulted when the ID token lacks something.
				e.p.SetUser(oidctest.User{Subject: "u-alice", Username: "alice", Groups: []string{"g"}, UserinfoOnly: []string{"groups"}})
			}
			e.p.SetFaults(tc.f)
			c := e.browser()
			_, err := e.login(t, c, "")
			if !isStatus(err, tc.status) {
				t.Fatalf("login: %v, want status %d", err, tc.status)
			}
			if _, ok := e.identify(c); ok {
				t.Error("signed in anyway")
			}
		})
	}
}

// A wrong client secret is caught at the token endpoint.
func TestWrongClientSecret(t *testing.T) {
	e := setup(t, nil)
	e.p.RegisterClient(testClient, "a-different-secret", e.srv.URL+"/auth/callback")
	if _, err := e.login(t, e.browser(), ""); !isStatus(err, http.StatusBadGateway) {
		t.Errorf("login: %v, want 502", err)
	}
}

func TestSessionExpiry(t *testing.T) {
	e := setup(t, func(c *Config, _ *oidctest.Provider) { c.SessionTTL = time.Hour })
	c := e.mustLogin(t)
	if _, ok := e.identify(c); !ok {
		t.Fatal("not signed in")
	}
	e.a.now = func() time.Time { return time.Now().Add(time.Hour + time.Second) }
	if _, ok := e.identify(c); ok {
		t.Error("session still valid after its TTL")
	}
	if me := e.me(t, c); me["authenticated"] != false {
		t.Errorf("/api/me after expiry: %v", me)
	}
}

func TestSessionTTLClamped(t *testing.T) {
	e := setup(t, func(c *Config, _ *oidctest.Provider) { c.SessionTTL = 365 * 24 * time.Hour })
	id, _ := e.identify(e.mustLogin(t))
	if d := time.Until(id.Expires); d > MaxSessionTTL {
		t.Errorf("session lasts %v, more than MaxSessionTTL", d)
	}
}

func TestTamperedCookies(t *testing.T) {
	e := setup(t, nil)
	c := e.mustLogin(t)
	u, _ := url.Parse(e.srv.URL)
	var good string
	for _, ck := range c.Jar.Cookies(u) {
		if ck.Name == SessionCookie {
			good = ck.Value
		}
	}
	if good == "" {
		t.Fatal("no session cookie")
	}
	try := func(v string) bool {
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		r.AddCookie(&http.Cookie{Name: SessionCookie, Value: v})
		_, ok := e.a.Identify(r)
		return ok
	}
	if !try(good) {
		t.Fatal("the genuine cookie is refused")
	}
	flip := func(s string, i int) string {
		b := []byte(s)
		if b[i] == 'A' {
			b[i] = 'B'
		} else {
			b[i] = 'A'
		}
		return string(b)
	}
	other, _ := newSealer([]byte("another-key-another-key-another-key!!"), SessionCookie)
	login, _ := newSealer(testKey, loginCookie)
	plain, _ := json.Marshal(Identity{Issuer: e.p.Issuer(), Subject: "u-root", Username: "root", Expires: time.Now().Add(time.Hour)})
	otherIss, _ := json.Marshal(Identity{Issuer: "https://elsewhere", Subject: "u-alice", Username: "alice", Expires: time.Now().Add(time.Hour)})
	for name, v := range map[string]string{
		"body bit flipped":           flip(good, 5),
		"mac bit flipped":            flip(good, len(good)-3),
		"truncated":                  good[:len(good)-10],
		"no separator":               strings.Replace(good, ".", "", 1),
		"empty":                      "",
		"garbage":                    "not.base64!!",
		"another key":                other.seal(plain),
		"a login-cookie value":       login.seal(plain),
		"plain JSON":                 string(plain),
		"right key, other issuer":    e.a.sessionSeal.seal(otherIss),
		"right key, not JSON":        e.a.sessionSeal.seal([]byte("hello")),
		"right key, already expired": e.a.sessionSeal.seal(mustJSON(Identity{Issuer: e.p.Issuer(), Subject: "s", Username: "u", Expires: time.Now().Add(-time.Second)})),
	} {
		if try(v) {
			t.Errorf("%s: accepted", name)
		}
	}
}

func mustJSON(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return b
}

func TestSafeReturn(t *testing.T) {
	for in, want := range map[string]string{
		"":                              "/",
		"/":                             "/",
		"/rooms":                        "/rooms",
		"/rooms?x=1&y=2#frag":           "/rooms?x=1&y=2#frag",
		"//evil.example":                "/",
		"/\\evil.example":               "/",
		"/\t/evil.example":              "/",
		"/\n/evil.example":              "/",
		"https://evil.example/":         "/",
		"http:/evil.example":            "/",
		"javascript:alert(1)":           "/",
		"evil.example":                  "/",
		"/ok\\x":                        "/",
		"/%2F%2Fevil.example":           "/%2F%2Fevil.example", // a path, not a host
		"/" + strings.Repeat("a", 3000): "/",
	} {
		if got := SafeReturn(in); got != want {
			t.Errorf("SafeReturn(%q) = %q, want %q", in, got, want)
		}
	}
}

// The return parameter survives the round trip only when it is safe.
func TestOpenRedirectThroughLogin(t *testing.T) {
	e := setup(t, nil)
	for _, ret := range []string{"//evil.example/x", "https://evil.example", "/\\evil.example"} {
		resp, err := e.login(t, e.browser(), ret)
		if err != nil {
			t.Fatal(err)
		}
		if loc := resp.Header.Get("Location"); loc != "/" {
			t.Errorf("return %q: redirected to %q", ret, loc)
		}
	}
	// Logout's return too.
	resp, err := noFollow(e.browser()).Get(e.srv.URL + "/auth/logout?return=//evil.example")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if loc := resp.Header.Get("Location"); loc != "/" {
		t.Errorf("logout redirected to %q", loc)
	}
}

func TestUsernameFallbacks(t *testing.T) {
	for _, tc := range []struct {
		name  string
		user  oidctest.User
		claim string
		want  string
	}{
		{"preferred_username", oidctest.User{Subject: "s1", Username: "alice", Email: "a@x.org"}, "", "alice"},
		{"email local part", oidctest.User{Subject: "s1", Email: "bob.b@x.org"}, "", "bob.b"},
		{"subject", oidctest.User{Subject: "s-1234"}, "", "s-1234"},
		{"blank username", oidctest.User{Subject: "s1", Extra: map[string]any{"preferred_username": "  "}, Email: "c@x"}, "", "c"},
		{"non-string username", oidctest.User{Subject: "s1", Extra: map[string]any{"preferred_username": 42}}, "", "s1"},
		{"custom claim", oidctest.User{Subject: "s1", Username: "alice", Extra: map[string]any{"nickname": "ally"}}, "nickname", "ally"},
		{"custom claim missing", oidctest.User{Subject: "s1", Username: "alice", Email: "d@x"}, "nickname", "d"},
		{"username only in userinfo", oidctest.User{Subject: "s1", Username: "eve", UserinfoOnly: []string{"preferred_username"}}, "", "eve"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := setup(t, func(c *Config, _ *oidctest.Provider) { c.UsernameClaim = tc.claim })
			e.p.SetUser(tc.user)
			id, ok := e.identify(e.mustLogin(t))
			if !ok || id.Username != tc.want {
				t.Errorf("username = %v (ok %v), want %q", id, ok, tc.want)
			}
		})
	}
}

func TestGroupsShapes(t *testing.T) {
	for _, tc := range []struct {
		name  string
		user  oidctest.User
		claim string
		want  []string
	}{
		{"array", oidctest.User{Subject: "s", Groups: []string{"b", "a", "b"}}, "", []string{"a", "b"}},
		{"single string", oidctest.User{Subject: "s", Extra: map[string]any{"groups": "solo"}}, "", []string{"solo"}},
		{"mixed types", oidctest.User{Subject: "s", Extra: map[string]any{"groups": []any{"x", 3, nil, "y", ""}}}, "", []string{"x", "y"}},
		{"none", oidctest.User{Subject: "s"}, "", nil},
		{"wrong type", oidctest.User{Subject: "s", Extra: map[string]any{"groups": map[string]any{"a": 1}}}, "", nil},
		{"only in userinfo", oidctest.User{Subject: "s", Groups: []string{"mods"}, UserinfoOnly: []string{"groups"}}, "", []string{"mods"}},
		{"custom claim", oidctest.User{Subject: "s", Groups: []string{"ignored"}, Extra: map[string]any{"roles": []string{"admin"}}}, "roles", []string{"admin"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := setup(t, func(c *Config, _ *oidctest.Provider) { c.GroupsClaim = tc.claim })
			e.p.SetUser(tc.user)
			id, ok := e.identify(e.mustLogin(t))
			if !ok || !slices.Equal(id.Groups, tc.want) {
				t.Errorf("groups = %#v, want %#v", id.Groups, tc.want)
			}
		})
	}
}

// A broken userinfo endpoint costs the user their groups, not their sign-in.
func TestUserinfoFailureIsNotFatal(t *testing.T) {
	e := setup(t, nil)
	e.p.SetUser(oidctest.User{Subject: "s", Username: "alice", Groups: []string{"mods"}, UserinfoOnly: []string{"groups"}})
	e.p.SetFaults(oidctest.Faults{UserinfoError: true})
	id, ok := e.identify(e.mustLogin(t))
	if !ok || id.Username != "alice" || id.Groups != nil {
		t.Errorf("identity = %+v, %v", id, ok)
	}
}

// Hundreds of groups do not break the cookie; the overflow is dropped from
// the end of the sorted list.
func TestGroupsTruncatedToFitCookie(t *testing.T) {
	e := setup(t, nil)
	var groups []string
	for i := range 400 {
		groups = append(groups, fmt.Sprintf("team-%04d-with-a-long-name", i))
	}
	e.p.SetUser(oidctest.User{Subject: "s", Username: "alice", Groups: groups})
	c := e.browser()
	resp, err := e.login(t, c, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, sc := range resp.Header.Values("Set-Cookie") {
		if strings.HasPrefix(sc, SessionCookie+"=") && len(sc) > 4000 {
			t.Errorf("Set-Cookie is %d bytes", len(sc))
		}
	}
	id, ok := e.identify(c)
	if !ok {
		t.Fatal("not signed in")
	}
	if len(id.Groups) == 0 || len(id.Groups) >= len(groups) || !slices.Equal(id.Groups, groups[:len(id.Groups)]) {
		t.Errorf("kept %d groups, want a proper prefix of the sorted list", len(id.Groups))
	}
}

func TestModeOff(t *testing.T) {
	p := oidctest.New(t)
	before := p.Requests()
	// An issuer and everything else configured, but mode off: nothing may
	// be contacted, and nothing is required.
	a, err := New(context.Background(), Config{Mode: ModeOff, Issuer: p.Issuer(), ClientID: "x", HTTPClient: p.Client()})
	if err != nil {
		t.Fatal(err)
	}
	if p.Requests() != before {
		t.Errorf("mode off made %d requests to the provider", p.Requests()-before)
	}
	if a.Mode() != ModeOff {
		t.Errorf("Mode() = %q", a.Mode())
	}
	// The zero mode is off too.
	if z, err := New(context.Background(), Config{}); err != nil || z.Mode() != ModeOff {
		t.Errorf("zero config: %v, %v", z, err)
	}

	mux := http.NewServeMux()
	a.Register(mux)
	r := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	r.AddCookie(&http.Cookie{Name: SessionCookie, Value: "anything"})
	if _, ok := a.Identify(r); ok {
		t.Error("Identify succeeded in mode off")
	}
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	if got := strings.TrimSpace(w.Body.String()); got != `{"mode":"off","authenticated":false}` {
		t.Errorf("/api/me = %s", got)
	}
	for _, path := range []string{"/auth/login", "/auth/callback", "/auth/logout"} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		if w.Code != http.StatusNotFound {
			t.Errorf("%s in mode off: %d", path, w.Code)
		}
	}
	if p.Requests() != before {
		t.Errorf("mode off made %d requests to the provider", p.Requests()-before)
	}
}

func TestModeRequiredReported(t *testing.T) {
	e := setup(t, func(c *Config, _ *oidctest.Provider) { c.Mode = ModeRequired })
	if me := e.me(t, e.browser()); me["mode"] != "required" || me["authenticated"] != false || me["user"] != nil {
		t.Errorf("/api/me = %v", me)
	}
}

func TestCookieAttributes(t *testing.T) {
	for _, secure := range []bool{false, true} {
		e := setup(t, func(c *Config, _ *oidctest.Provider) { c.SecureCookies = secure })
		resp, err := noFollow(e.browser()).Get(e.srv.URL + "/auth/login")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		cks := resp.Cookies()
		if len(cks) != 1 || cks[0].Name != loginCookie {
			t.Fatalf("login set %v", cks)
		}
		ck := cks[0]
		if ck.Secure != secure || !ck.HttpOnly || ck.SameSite != http.SameSiteLaxMode || ck.Path != "/" {
			t.Errorf("secure=%v: login cookie %+v", secure, ck)
		}
		if ck.MaxAge <= 0 || ck.MaxAge > int(loginTTL/time.Second) {
			t.Errorf("login cookie Max-Age %d", ck.MaxAge)
		}
	}

	e := setup(t, nil)
	resp, err := e.login(t, e.browser(), "")
	if err != nil {
		t.Fatal(err)
	}
	var session *http.Cookie
	for _, ck := range resp.Cookies() {
		if ck.Name == SessionCookie {
			session = ck
		}
	}
	if session == nil || session.Secure || !session.HttpOnly || session.SameSite != http.SameSiteLaxMode || session.Path != "/" {
		t.Errorf("session cookie %+v", session)
	}
	// Not readable: no email in the clear.
	if strings.Contains(session.Value, "alice") {
		t.Error("session cookie is not encrypted")
	}
}

func TestLogout(t *testing.T) {
	for _, method := range []string{http.MethodPost, http.MethodGet} {
		e := setup(t, nil)
		c := e.mustLogin(t)
		req, _ := http.NewRequest(method, e.srv.URL+"/auth/logout?return=/bye", nil)
		resp, err := noFollow(c).Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusSeeOther || resp.Header.Get("Location") != "/bye" {
			t.Errorf("%s logout: %d to %q", method, resp.StatusCode, resp.Header.Get("Location"))
		}
		if _, ok := e.identify(c); ok {
			t.Errorf("%s logout left the session cookie", method)
		}
		if e.p.LastEndSession() != nil && len(e.p.LastEndSession()) > 0 {
			t.Error("provider logout without ProviderLogout")
		}
	}
}

func TestProviderLogout(t *testing.T) {
	e := setup(t, func(c *Config, _ *oidctest.Provider) { c.ProviderLogout = true })
	c := e.mustLogin(t)
	resp, err := noFollow(c).Post(e.srv.URL+"/auth/logout", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	loc, err := resp.Location()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(loc.String(), e.p.Issuer()+"/end-session?") ||
		loc.Query().Get("post_logout_redirect_uri") != e.srv.URL+"/" || loc.Query().Get("client_id") != testClient {
		t.Errorf("logout redirected to %s", loc)
	}
	if _, ok := e.identify(c); ok {
		t.Error("session survived logout")
	}
	// Following it ends at the provider, which sends us home.
	resp, err = c.Get(loc.String())
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.Request.URL.String() != e.srv.URL+"/" {
		t.Errorf("ended at %s", resp.Request.URL)
	}

	// A provider with no end_session_endpoint: just go home.
	e = setup(t, func(c *Config, p *oidctest.Provider) { c.ProviderLogout = true; p.SetEndSession(false) })
	resp, err = noFollow(e.mustLogin(t)).Post(e.srv.URL+"/auth/logout", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.Header.Get("Location") != "/" {
		t.Errorf("without end_session: redirected to %q", resp.Header.Get("Location"))
	}
}

func TestNewValidation(t *testing.T) {
	p := oidctest.New(t)
	base := Config{Mode: ModeOptional, Issuer: p.Issuer(), ClientID: "c", RedirectURL: "https://v.example/auth/callback",
		SessionKey: testKey, HTTPClient: p.Client(), Log: quietLog()}
	for name, mut := range map[string]func(*Config){
		"short key":         func(c *Config) { c.SessionKey = []byte("short") },
		"no issuer":         func(c *Config) { c.Issuer = "" },
		"no client":         func(c *Config) { c.ClientID = "" },
		"relative redirect": func(c *Config) { c.RedirectURL = "/auth/callback" },
		"bad mode":          func(c *Config) { c.Mode = "sometimes" },
		"unreachable":       func(c *Config) { c.Issuer = "https://127.0.0.1:1" },
		"issuer mismatch":   func(c *Config) { c.Issuer = p.Issuer() + "/" },
	} {
		cfg := base
		mut(&cfg)
		if _, err := New(context.Background(), cfg); err == nil {
			t.Errorf("%s: New succeeded", name)
		}
	}
	if _, err := New(context.Background(), base); err != nil {
		t.Errorf("valid config: %v", err)
	}
}

func TestLoadOrCreateKey(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sub", "session.key")
	k1, err := LoadOrCreateKey(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(k1) < MinSessionKeyLen {
		t.Errorf("key is %d bytes", len(k1))
	}
	if st, _ := os.Stat(path); st.Mode().Perm() != 0o600 {
		t.Errorf("key mode %v", st.Mode().Perm())
	}
	k2, err := LoadOrCreateKey(path)
	if err != nil || string(k1) != string(k2) {
		t.Errorf("reload gave a different key (%v)", err)
	}

	short := filepath.Join(dir, "short.key")
	os.WriteFile(short, []byte("tooshort\n"), 0o600)
	if _, err := LoadOrCreateKey(short); err == nil {
		t.Error("accepted a short key")
	}

	// Concurrent first use agrees on one key.
	race := filepath.Join(dir, "race.key")
	keys := make([]string, 8)
	var wg sync.WaitGroup
	for i := range keys {
		wg.Go(func() {
			k, err := LoadOrCreateKey(race)
			if err != nil {
				t.Error(err)
			}
			keys[i] = string(k)
		})
	}
	wg.Wait()
	for _, k := range keys[1:] {
		if k != keys[0] {
			t.Fatal("concurrent creators disagree")
		}
	}
	if ents, _ := os.ReadDir(dir); len(ents) != 3 {
		t.Errorf("leftover temp files: %v", ents)
	}
}

func TestGroupsFrom(t *testing.T) {
	for _, tc := range []struct {
		in   any
		want []string
	}{
		{nil, nil},
		{"a", []string{"a"}},
		{"", nil},
		{[]any{"b", "a", "a", 1}, []string{"a", "b"}},
		{[]string{" c "}, []string{"c"}},
		{42, nil},
	} {
		if got := groupsFrom(tc.in); !slices.Equal(got, tc.want) {
			t.Errorf("groupsFrom(%#v) = %#v, want %#v", tc.in, got, tc.want)
		}
	}
}

func TestLoadOrCreateKeyRefusesAKeyOthersCanRead(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "session.key")
	if _, err := LoadOrCreateKey(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadOrCreateKey(path); err == nil {
		t.Fatal("a world-readable session key was accepted")
	}

	// A symlink is refused even when its target is private: the link is what
	// an operator would audit, and it says nothing about who else can reach the
	// target.
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "linked.key")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadOrCreateKey(link); err == nil {
		t.Fatal("a symlinked session key was accepted")
	}
	if _, err := LoadOrCreateKey(path); err != nil {
		t.Fatalf("a private key was refused: %v", err)
	}
}
