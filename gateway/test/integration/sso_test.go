package integration

// End-to-end single sign-on: a fake OIDC provider (oidctest), the real gateway
// (gatewaytest, so the shipped routes and wiring), and a real murmur that is
// asked, from outside the gateway, what it actually saw: which name, which
// certificate hash, which registered user, which channel.
//
// The browser here is a cookie jar and a websocket. Voice is not involved: SSO
// changes who connects, not how audio flows, and the voice suite already covers
// the path once a session exists.

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/mumble-neo/gateway/internal/auth"
	"github.com/mumble-neo/gateway/internal/gatewaytest"
	"github.com/mumble-neo/gateway/internal/hub"
	"github.com/mumble-neo/gateway/internal/mumble"
	"github.com/mumble-neo/gateway/internal/murmurtest"
	"github.com/mumble-neo/gateway/internal/oidctest"
)

const (
	ssoClientID     = "mumble-neo"
	ssoClientSecret = "very-secret-client-secret"
)

// ssoWorld is a provider, a murmur and a gateway with SSO in the given mode.
type ssoWorld struct {
	provider *oidctest.Provider
	murmur   *murmurtest.Server
	gateway  *gatewaytest.Server
	logs     *syncBuffer
}

func newSSOWorld(t *testing.T, mode auth.Mode, murmurOpts []murmurtest.Option, gwOpts ...gatewaytest.Option) *ssoWorld {
	t.Helper()
	p := oidctest.New(t)
	srv := murmurtest.Start(t, murmurOpts...)
	return startSSOGateway(t, p, srv, mode, gwOpts...)
}

func startSSOGateway(t *testing.T, p *oidctest.Provider, srv *murmurtest.Server, mode auth.Mode, gwOpts ...gatewaytest.Option) *ssoWorld {
	t.Helper()
	logs := &syncBuffer{}
	opts := append([]gatewaytest.Option{
		gatewaytest.WithMumbleAddr(srv.Addr),
		gatewaytest.WithLogOutput(logs),
		gatewaytest.WithAuth(auth.Config{
			Mode:         mode,
			Issuer:       p.Issuer(),
			ClientID:     ssoClientID,
			ClientSecret: ssoClientSecret,
			ProviderName: "Pocket ID",
			HTTPClient:   p.Client(),
		}),
	}, gwOpts...)
	gw := gatewaytest.Start(t, opts...)
	p.RegisterClient(ssoClientID, ssoClientSecret, gw.CallbackURL())
	return &ssoWorld{provider: p, murmur: srv, gateway: gw, logs: logs}
}

// signIn signs a new browser in as u.
func (w *ssoWorld) signIn(t *testing.T, u oidctest.User) *http.Client {
	t.Helper()
	w.provider.SetUser(u)
	return w.provider.LoginClient(t, w.gateway.URL)
}

// guest is a browser that has not signed in.
func guest() *http.Client {
	jar, _ := cookiejar.New(nil)
	return &http.Client{Jar: jar, Timeout: 10 * time.Second}
}

var (
	userAlice = oidctest.User{Subject: "u-alice", Username: "alice", Name: "Alice", Groups: []string{"mods"}}
	userBob   = oidctest.User{Subject: "u-bob", Username: "bob", Name: "Bob", Groups: []string{"users"}}
)

// getJSON fetches path with c's cookies and decodes the body when it is JSON.
func getJSON(t *testing.T, c *http.Client, base, path string) (int, http.Header, map[string]any) {
	t.Helper()
	res, err := c.Get(base + path)
	if err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	var out map[string]any
	if strings.HasPrefix(res.Header.Get("Content-Type"), "application/json") {
		if err := json.Unmarshal(body, &out); err != nil {
			t.Fatalf("GET %s: decoding %q: %v", path, body, err)
		}
	}
	return res.StatusCode, res.Header, out
}

// passwordRequired maps server id to its passwordRequired value (nil when
// absent) from /api/servers.
func passwordRequired(t *testing.T, c *http.Client, base string) map[string]any {
	t.Helper()
	code, _, body := getJSON(t, c, base, "/api/servers")
	if code != http.StatusOK {
		t.Fatalf("/api/servers: %d", code)
	}
	out := map[string]any{}
	for _, s := range body["servers"].([]any) {
		m := s.(map[string]any)
		out[m["id"].(string)] = m["passwordRequired"]
	}
	return out
}

// wsBrowser is a browser's control websocket, without the media half.
type wsBrowser struct {
	t    *testing.T
	conn *websocket.Conn
	msgs chan map[string]any
}

// openWS opens /ws with c's cookies. It returns the HTTP status when the
// upgrade is refused.
func openWS(t *testing.T, c *http.Client, wsURL string) (*wsBrowser, int, error) {
	t.Helper()
	d := websocket.Dialer{Jar: c.Jar, HandshakeTimeout: 10 * time.Second}
	conn, res, err := d.Dial(wsURL, nil)
	if err != nil {
		status := 0
		if res != nil {
			status = res.StatusCode
		}
		return nil, status, err
	}
	b := &wsBrowser{t: t, conn: conn, msgs: make(chan map[string]any, 256)}
	go func() {
		defer close(b.msgs)
		for {
			_, data, err := conn.ReadMessage()
			if err != nil {
				return
			}
			var m map[string]any
			if json.Unmarshal(data, &m) == nil {
				b.msgs <- m
			}
		}
	}()
	t.Cleanup(func() { _ = conn.Close() })
	return b, 0, nil
}

func mustOpenWS(t *testing.T, c *http.Client, wsURL string) *wsBrowser {
	t.Helper()
	b, status, err := openWS(t, c, wsURL)
	if err != nil {
		t.Fatalf("open /ws: status %d: %v", status, err)
	}
	return b
}

func (b *wsBrowser) send(m map[string]any) {
	b.t.Helper()
	if err := b.conn.WriteJSON(m); err != nil {
		b.t.Fatalf("websocket write: %v", err)
	}
}

func (b *wsBrowser) hello(name string, extra map[string]any) {
	m := map[string]any{"type": "hello", "name": name, "transport": "webrtc"}
	for k, v := range extra {
		m[k] = v
	}
	b.send(m)
}

// next returns the next message of one of the given types, failing on
// timeout. An error arriving while waiting for something else is returned
// too, so a test sees why its welcome never came.
func (b *wsBrowser) next(within time.Duration, types ...string) map[string]any {
	b.t.Helper()
	timeout := time.After(within)
	for {
		select {
		case m, ok := <-b.msgs:
			if !ok {
				b.t.Fatalf("websocket closed while waiting for %v", types)
			}
			for _, typ := range types {
				if m["type"] == typ {
					return m
				}
			}
		case <-timeout:
			b.t.Fatalf("no %v within %s", types, within)
		}
	}
}

// join greets and waits for the welcome, failing on an error.
func (b *wsBrowser) join(name string, extra map[string]any) map[string]any {
	b.t.Helper()
	b.hello(name, extra)
	m := b.next(settle, "welcome", "error")
	if m["type"] != "welcome" {
		b.t.Fatalf("join as %q refused: %v", name, m["message"])
	}
	return m
}

// joinRefused greets and returns the error message, failing on a welcome.
func (b *wsBrowser) joinRefused(name string, extra map[string]any) string {
	b.t.Helper()
	b.hello(name, extra)
	m := b.next(settle, "welcome", "error")
	if m["type"] != "error" {
		b.t.Fatalf("join as %q was admitted; want it refused", name)
	}
	msg, _ := m["message"].(string)
	return msg
}

func selfName(welcome map[string]any) string {
	self, _ := welcome["self"].(map[string]any)
	name, _ := self["name"].(string)
	return name
}

// admin dials murmur's SuperUser, which doubles as an observer.
func admin(t *testing.T, srv *murmurtest.Server) *identityClient {
	t.Helper()
	return mustDialIdentity(t, srv, "SuperUser", dialOpts{password: srv.SuperUser(t)})
}

// syncBuffer is a goroutine-safe log sink.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// TestSSOOffIsUnchanged: with no SSO configured the gateway answers /api/me as
// "off", 404s the sign-in routes rather than serving the app for them, keeps
// /api/servers as it was (no passwordRequired, shared caching), and a guest
// joins a password-protected configured server with the gateway's password,
// exactly as before.
func TestSSOOffIsUnchanged(t *testing.T) {
	srv := murmurtest.Start(t, murmurtest.WithPassword("server-pw"))
	gw := gatewaytest.Start(t, gatewaytest.WithMumbleAddr(srv.Addr), gatewaytest.WithPassword("server-pw"))
	c := guest()

	code, _, me := getJSON(t, c, gw.URL, "/api/me")
	if code != 200 || me["mode"] != "off" || me["authenticated"] != false {
		t.Fatalf("/api/me: %d %v", code, me)
	}
	if code, _, _ := getJSON(t, c, gw.URL, "/auth/login"); code != http.StatusNotFound {
		t.Errorf("/auth/login in mode off: %d, want 404", code)
	}
	if pr := passwordRequired(t, c, gw.URL); pr["default"] != nil {
		t.Errorf("mode off /api/servers carries passwordRequired: %v", pr)
	}
	if _, h, _ := getJSON(t, c, gw.URL, "/api/servers"); h.Get("Cache-Control") != "public, max-age=60" {
		t.Errorf("mode off Cache-Control: %q", h.Get("Cache-Control"))
	}

	b := mustOpenWS(t, c, gw.WSURL)
	if got := selfName(b.join("carol", nil)); got != "carol" {
		t.Errorf("joined as %q, want the chosen name", got)
	}
}

// TestSSORequiredRefusesGuests: in required mode a browser that has not signed
// in gets 401 from /ws (before the upgrade) and /api/servers, and still gets
// /api/me (so the app can show its sign-in screen) and the app itself. A signed
// in browser gets everything. The log names the user and never carries the
// client secret or the session cookie.
func TestSSORequiredRefusesGuests(t *testing.T) {
	w := newSSOWorld(t, auth.ModeRequired, nil)
	anon := guest()

	if _, status, err := openWS(t, anon, w.gateway.WSURL); err == nil || status != http.StatusUnauthorized {
		t.Errorf("/ws without signing in: status %d err %v; want 401", status, err)
	}
	if code, _, _ := getJSON(t, anon, w.gateway.URL, "/api/servers"); code != http.StatusUnauthorized {
		t.Errorf("/api/servers without signing in: %d, want 401", code)
	}
	code, _, me := getJSON(t, anon, w.gateway.URL, "/api/me")
	if code != 200 || me["mode"] != "required" || me["authenticated"] != false || me["providerName"] != "Pocket ID" {
		t.Errorf("/api/me without signing in: %d %v", code, me)
	}
	if res, err := anon.Get(w.gateway.URL + "/"); err != nil || res.StatusCode != 200 {
		t.Errorf("the app itself is not served to a guest: %v %v", res, err)
	} else {
		res.Body.Close()
	}

	alice := w.signIn(t, userAlice)
	if code, _, _ := getJSON(t, alice, w.gateway.URL, "/api/servers"); code != 200 {
		t.Errorf("/api/servers signed in: %d", code)
	}
	b := mustOpenWS(t, alice, w.gateway.WSURL)
	if got := selfName(b.join("", nil)); got != "alice" {
		t.Errorf("signed in as alice but joined as %q", got)
	}

	logs := w.logs.String()
	if !strings.Contains(logs, "user=alice") || !strings.Contains(logs, "sub=u-alice") {
		t.Errorf("the join was not logged with the user's name and subject:\n%s", logs)
	}
	if strings.Contains(logs, ssoClientSecret) {
		t.Error("the client secret appears in the log")
	}
	u, _ := url.Parse(w.gateway.URL)
	for _, ck := range alice.Jar.Cookies(u) {
		if strings.Contains(logs, ck.Value) {
			t.Errorf("the %s cookie's value appears in the log", ck.Name)
		}
	}
}

// TestSSOPasswordRule: with SSO on, the configured server password is applied
// for signed-in users only. A guest must type it (missing or wrong is murmur's
// own rejection), a signed-in user never does, and /api/servers tells each of
// them which applies. The signed-in user's name is the identity's, whatever
// the greeting asked for.
func TestSSOPasswordRule(t *testing.T) {
	w := newSSOWorld(t, auth.ModeOptional,
		[]murmurtest.Option{murmurtest.WithPassword("server-pw")},
		gatewaytest.WithPassword("server-pw"))
	anon := guest()

	if pr := passwordRequired(t, anon, w.gateway.URL); pr["default"] != true {
		t.Errorf("guest passwordRequired = %v; want true", pr)
	}
	if _, h, _ := getJSON(t, anon, w.gateway.URL, "/api/servers"); !strings.Contains(h.Get("Cache-Control"), "no-store") {
		t.Errorf("Cache-Control %q; a per-caller answer must not be cached", h.Get("Cache-Control"))
	}

	msg := mustOpenWS(t, anon, w.gateway.WSURL).joinRefused("guest1", map[string]any{"serverId": "default"})
	if !containsAny(strings.ToLower(msg), "password") {
		t.Errorf("guest without a password: %q; want murmur's password rejection", msg)
	}
	msg = mustOpenWS(t, anon, w.gateway.WSURL).joinRefused("guest2",
		map[string]any{"serverId": "default", "serverPassword": "wrong"})
	if !containsAny(strings.ToLower(msg), "password") {
		t.Errorf("guest with the wrong password: %q", msg)
	}
	mustOpenWS(t, anon, w.gateway.WSURL).join("guest3",
		map[string]any{"serverId": "default", "serverPassword": "server-pw"})

	alice := w.signIn(t, userAlice)
	if pr := passwordRequired(t, alice, w.gateway.URL); pr["default"] != false {
		t.Errorf("signed-in passwordRequired = %v; want false", pr)
	}
	welcome := mustOpenWS(t, alice, w.gateway.WSURL).join("mallory", map[string]any{"serverId": "default"})
	if got := selfName(welcome); got != "alice" {
		t.Errorf("asked for %q while signed in as alice, joined as %q", "mallory", got)
	}
	obs := admin(t, w.murmur)
	waitFor(t, "murmur to see alice", settle, func() bool { _, ok := obs.UserByName("alice"); return ok })
	if _, ok := obs.UserByName("mallory"); ok {
		t.Error("murmur has a user called mallory")
	}

	// A guest cannot take a signed-in user's name: murmur would let the newer
	// connection from the gateway's address replace hers.
	msg = mustOpenWS(t, anon, w.gateway.WSURL).joinRefused("Alice",
		map[string]any{"serverId": "default", "serverPassword": "server-pw"})
	if !strings.Contains(msg, "signed-in") {
		t.Errorf("guest taking alice's name: %q", msg)
	}
}

// TestSSOCertificateIsPersistent: the gateway presents a per-user certificate,
// murmur registers the user against it, and a later session -- after the
// browser reconnects, and after the gateway restarts on the same data
// directory -- is the same registered user.
func TestSSOCertificateIsPersistent(t *testing.T) {
	w := newSSOWorld(t, auth.ModeOptional, nil)
	obs := admin(t, w.murmur)

	alice := w.signIn(t, userAlice)
	first := mustOpenWS(t, alice, w.gateway.WSURL)
	first.join("", nil)
	var u mumble.User
	waitFor(t, "alice to appear with a certificate hash", settle, func() bool {
		var ok bool
		u, ok = obs.UserByName("alice")
		return ok && u.CertHash != ""
	})
	if err := obs.RegisterUser(ctxFor(t, 5*time.Second), u.Session); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "alice to be registered", settle, func() bool {
		u, _ = obs.UserByName("alice")
		return u.Registered
	})
	id, hash := u.UserID, u.CertHash
	t.Logf("alice registered as user %d with certificate %s", id, hash)

	_ = first.conn.Close()
	waitFor(t, "alice to leave", settle, func() bool { _, ok := obs.UserByName("alice"); return !ok })

	again := mustOpenWS(t, alice, w.gateway.WSURL)
	again.join("", nil)
	waitFor(t, "alice to come back registered", settle, func() bool {
		u, _ = obs.UserByName("alice")
		return u.Registered
	})
	if u.UserID != id || u.CertHash != hash {
		t.Fatalf("reconnected as user %d / %s, was %d / %s", u.UserID, u.CertHash, id, hash)
	}
	_ = again.conn.Close()
	waitFor(t, "alice to leave again", settle, func() bool { _, ok := obs.UserByName("alice"); return !ok })

	// A new gateway on the same data directory: a restart.
	w.gateway.Stop(t)
	w2 := startSSOGateway(t, w.provider, w.murmur, auth.ModeOptional, gatewaytest.WithDataDir(w.gateway.DataDir))
	alice2 := w2.signIn(t, userAlice)
	mustOpenWS(t, alice2, w2.gateway.WSURL).join("", nil)
	waitFor(t, "alice to come back through the restarted gateway", settle, func() bool {
		u, _ = obs.UserByName("alice")
		return u.Registered
	})
	if u.UserID != id {
		t.Fatalf("after a gateway restart alice is user %d, was %d", u.UserID, id)
	}
	t.Logf("same registered user %d after reconnect and gateway restart", id)
}

// tokenRoom makes a channel only "#mods" may enter.
func tokenRoom(t *testing.T, obs *identityClient) uint32 {
	t.Helper()
	ctx := ctxFor(t, 10*time.Second)
	room, err := obs.CreateChannel(ctx, "mods-only", 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := obs.SetACL(ctx, room, true, []mumble.ACLEntry{
		{Group: "all", ApplyHere: true, ApplySubs: true, Deny: mumble.PermEnter},
		{Group: "#mods", ApplyHere: true, ApplySubs: true, Grant: mumble.PermEnter},
	}); err != nil {
		t.Fatal(err)
	}
	return room
}

// enters asks the gateway to move the browser into room and reports whether
// murmur put the user there.
func enters(t *testing.T, b *wsBrowser, obs *identityClient, name string, room uint32) bool {
	t.Helper()
	b.send(map[string]any{"type": "join", "to": room})
	deadline := time.Now().Add(quiet)
	for time.Now().Before(deadline) {
		if u, ok := obs.UserByName(name); ok && u.ChannelID == room {
			return true
		}
		time.Sleep(25 * time.Millisecond)
	}
	return false
}

// TestSSOGroupsAreAccessTokens: identity provider groups reach murmur as access
// tokens, so a "#mods" channel admits a signed-in member of mods and refuses a
// signed-in user who is not.
func TestSSOGroupsAreAccessTokens(t *testing.T) {
	w := newSSOWorld(t, auth.ModeOptional, nil)
	obs := admin(t, w.murmur)
	room := tokenRoom(t, obs)

	bobB := mustOpenWS(t, w.signIn(t, userBob), w.gateway.WSURL)
	bobB.join("", nil)
	waitFor(t, "bob on the server", settle, func() bool { _, ok := obs.UserByName("bob"); return ok })
	if enters(t, bobB, obs, "bob", room) {
		t.Fatal("bob (groups: users) entered a #mods channel; the ACL did not take or tokens leak")
	}
	// Murmur's refusal carries no reason text, only the permission and the
	// channel; the browser must still be told something it can show.
	m := bobB.next(settle, "denied")
	if msg, _ := m["message"].(string); !strings.Contains(msg, "mods-only") {
		t.Errorf("bob's browser was told %v; want a refusal naming the channel", m)
	}
	// And his roster must not show him in the room he was refused: the gateway
	// used to apply the move locally before murmur answered, and kept it.
	time.Sleep(500 * time.Millisecond)
	rosterChannel := uint32(0)
	for drained := false; !drained; {
		select {
		case m := <-bobB.msgs:
			if r, ok := m["roster"].(map[string]any); ok && m["type"] == "roster" {
				self, _ := r["self"].(map[string]any)
				ch, _ := self["channel"].(float64)
				rosterChannel = uint32(ch)
			}
		default:
			drained = true
		}
	}
	if rosterChannel == room {
		t.Errorf("bob's roster shows him in the #mods channel murmur refused him (murmur has him in root)")
	}

	aliceB := mustOpenWS(t, w.signIn(t, userAlice), w.gateway.WSURL)
	aliceB.join("", nil)
	waitFor(t, "alice on the server", settle, func() bool { _, ok := obs.UserByName("alice"); return ok })
	if !enters(t, aliceB, obs, "alice", room) {
		t.Fatal("alice (groups: mods) could not enter the #mods channel")
	}
}

// TestSSOArbitraryAddressGetsNoIdentity: the privacy rule. A signed-in user who
// types an address the gateway was not configured with keeps the locked name,
// but murmur there sees no certificate and no tokens. The same murmur reached
// under a different spelling of its address ("localhost" rather than the
// configured "127.0.0.1") stands in for "some other server", so the positive
// control runs on the very same server.
func TestSSOArbitraryAddressGetsNoIdentity(t *testing.T) {
	p := oidctest.New(t)
	srv := murmurtest.Start(t)
	w := startSSOGateway(t, p, srv, auth.ModeOptional,
		gatewaytest.WithServers(hub.Server{ID: "main", Name: "Main", Address: srv.Addr}),
		gatewaytest.WithAllowAnyServer(true))
	obs := admin(t, srv)
	room := tokenRoom(t, obs)
	other := strings.Replace(srv.Addr, "127.0.0.1", "localhost", 1)

	alice := w.signIn(t, userAlice)
	b := mustOpenWS(t, alice, w.gateway.WSURL)
	if got := selfName(b.join("someone-else", map[string]any{"serverAddress": other})); got != "alice" {
		t.Errorf("joined an arbitrary address as %q; the locked name applies everywhere", got)
	}
	var u mumble.User
	waitFor(t, "alice via the arbitrary address", settle, func() bool {
		var ok bool
		u, ok = obs.UserByName("alice")
		return ok
	})
	if u.CertHash != "" {
		t.Errorf("an arbitrary address received alice's certificate (hash %s)", u.CertHash)
	}
	if enters(t, b, obs, "alice", room) {
		t.Error("an arbitrary address received alice's group tokens: she entered the #mods channel")
	}
	_ = b.conn.Close()
	waitFor(t, "alice to leave", settle, func() bool { _, ok := obs.UserByName("alice"); return !ok })

	// Positive control: the configured entry, same server.
	b = mustOpenWS(t, alice, w.gateway.WSURL)
	b.join("", map[string]any{"serverId": "main"})
	waitFor(t, "alice with her certificate", settle, func() bool {
		u, _ = obs.UserByName("alice")
		return u.CertHash != ""
	})
	if !enters(t, b, obs, "alice", room) {
		t.Error("through the configured server alice could not enter the #mods channel")
	}
}

// TestSSODuplicateLoginIsExplained: the same user joining from a second tab
// makes murmur drop the first session; the first browser is told exactly that,
// with a code the app uses to stop instead of reconnecting.
func TestSSODuplicateLoginIsExplained(t *testing.T) {
	w := newSSOWorld(t, auth.ModeOptional, nil)
	obs := admin(t, w.murmur)

	first := mustOpenWS(t, w.signIn(t, userAlice), w.gateway.WSURL)
	first.join("", nil)
	waitFor(t, "alice on the server", settle, func() bool { _, ok := obs.UserByName("alice"); return ok })
	before, _ := obs.UserByName("alice")

	second := mustOpenWS(t, w.signIn(t, userAlice), w.gateway.WSURL)
	second.join("", nil)

	m := first.next(settle, "error")
	if m["code"] != "session-replaced" || !strings.Contains(m["message"].(string), "another tab or device") {
		t.Fatalf("the first tab was told %v; want code session-replaced and a clear message", m)
	}
	t.Logf("first tab: %s", m["message"])
	waitFor(t, "the second session to be alice's", settle, func() bool {
		u, ok := obs.UserByName("alice")
		return ok && u.Session != before.Session
	})
}

// TestSSOBadCookieIsAGuest: a session cookie that has expired or been tampered
// with identifies nobody. In optional mode that browser is a guest (its chosen
// name, the password to type); in required mode it is refused.
func TestSSOBadCookieIsAGuest(t *testing.T) {
	p := oidctest.New(t)
	srv := murmurtest.Start(t, murmurtest.WithPassword("server-pw"))
	w := startSSOGateway(t, p, srv, auth.ModeOptional, gatewaytest.WithPassword("server-pw"))
	base, _ := url.Parse(w.gateway.URL)

	session := func(c *http.Client) *http.Cookie {
		for _, ck := range c.Jar.Cookies(base) {
			if ck.Name == auth.SessionCookie {
				return ck
			}
		}
		t.Fatal("no session cookie after signing in")
		return nil
	}
	withCookie := func(value string) *http.Client {
		c := guest()
		c.Jar.SetCookies(base, []*http.Cookie{{Name: auth.SessionCookie, Value: value, Path: "/"}})
		return c
	}

	// Tampered: one character of the sealed value changed.
	good := session(w.signIn(t, userAlice)).Value
	i := len(good) / 2
	flip := byte('A')
	if good[i] == 'A' {
		flip = 'B'
	}
	tampered := withCookie(good[:i] + string(flip) + good[i+1:])
	if _, _, me := getJSON(t, tampered, w.gateway.URL, "/api/me"); me["authenticated"] != false {
		t.Errorf("a tampered cookie authenticated: %v", me)
	}
	if pr := passwordRequired(t, tampered, w.gateway.URL); pr["default"] != true {
		t.Errorf("a tampered cookie is not treated as a guest by /api/servers: %v", pr)
	}
	b := mustOpenWS(t, tampered, w.gateway.WSURL)
	if got := selfName(b.join("visitor", map[string]any{"serverId": "default", "serverPassword": "server-pw"})); got != "visitor" {
		t.Errorf("a tampered cookie joined as %q; want the guest's own name", got)
	}

	// Expired: a gateway with a one-second session, its cookie replayed after
	// it lapsed (a browser would drop it; an attacker would not).
	short := startSSOGatewayTTL(t, p, srv, auth.ModeRequired, time.Second)
	sbase, _ := url.Parse(short.gateway.URL)
	signed := short.signIn(t, userAlice)
	var value string
	for _, ck := range signed.Jar.Cookies(sbase) {
		if ck.Name == auth.SessionCookie {
			value = ck.Value
		}
	}
	if value == "" {
		t.Fatal("no session cookie from the short-lived gateway")
	}
	time.Sleep(2100 * time.Millisecond)
	replay := guest()
	replay.Jar.SetCookies(sbase, []*http.Cookie{{Name: auth.SessionCookie, Value: value, Path: "/"}})
	if _, _, me := getJSON(t, replay, short.gateway.URL, "/api/me"); me["authenticated"] != false {
		t.Errorf("an expired session still authenticates: %v", me)
	}
	if _, status, err := openWS(t, replay, short.gateway.WSURL); err == nil || status != http.StatusUnauthorized {
		t.Errorf("required mode with an expired cookie: status %d err %v; want 401", status, err)
	}
}

func startSSOGatewayTTL(t *testing.T, p *oidctest.Provider, srv *murmurtest.Server, mode auth.Mode, ttl time.Duration) *ssoWorld {
	t.Helper()
	gw := gatewaytest.Start(t,
		gatewaytest.WithMumbleAddr(srv.Addr),
		gatewaytest.WithAuth(auth.Config{
			Mode: mode, Issuer: p.Issuer(), ClientID: ssoClientID, ClientSecret: ssoClientSecret,
			HTTPClient: p.Client(), SessionTTL: ttl,
		}))
	p.RegisterClient(ssoClientID, ssoClientSecret, gw.CallbackURL())
	return &ssoWorld{provider: p, murmur: srv, gateway: gw}
}
