package web

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

type fakeCerts struct {
	hashes   [][32]byte
	notAfter time.Time
}

func (f fakeCerts) Hashes() [][32]byte  { return f.hashes }
func (f fakeCerts) NotAfter() time.Time { return f.notAfter }

var spaFS = fstest.MapFS{
	"index.html":          {Data: []byte("<!doctype html><title>neo</title>")},
	"assets/app-abc12.js": {Data: []byte("console.log(1)")},
	"favicon.svg":         {Data: []byte("<svg/>")},
}

func newTestHandler(t *testing.T, mod func(*Options)) http.Handler {
	t.Helper()
	opts := Options{
		Name:     "test server",
		Version:  "v1.2.3",
		Commit:   "abc1234",
		MaxUsers: 42,
		Certs:    fakeCerts{hashes: [][32]byte{{1}, {2}}, notAfter: time.Date(2026, 11, 1, 12, 0, 0, 0, time.UTC)},
		Static:   spaFS,
		AltSvc:   `h3=":8443"; ma=86400`,
		Started:  time.Now().Add(-90 * time.Second),
	}
	if mod != nil {
		mod(&opts)
	}
	h, err := NewHandler(opts)
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func do(h http.Handler, method, target, host string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, target, nil)
	if host != "" {
		r.Host = host
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

// An admin's change of the name or user limit shows in /api/v1/info at once.
func TestInfoLive(t *testing.T) {
	name, users := "before", uint32(5)
	h := newTestHandler(t, func(o *Options) {
		o.Live = func() (string, uint32) { return name, users }
	})
	for _, want := range []struct {
		name  string
		users uint32
	}{{"before", 5}, {"after", 9}} {
		name, users = want.name, want.users
		w := do(h, http.MethodGet, "/api/v1/info", "192.168.1.10:8443")
		var info Info
		if err := json.Unmarshal(w.Body.Bytes(), &info); err != nil {
			t.Fatal(err)
		}
		if info.Name != want.name || info.MaxUsers != want.users {
			t.Fatalf("info = %+v, want %s/%d", info, want.name, want.users)
		}
	}
}

func TestInfo(t *testing.T) {
	h := newTestHandler(t, nil)
	w := do(h, http.MethodGet, "/api/v1/info", "192.168.1.10:8443")
	if w.Code != http.StatusOK {
		t.Fatalf("status %d", w.Code)
	}
	for k, v := range map[string]string{
		"Access-Control-Allow-Origin": "*",
		"Cache-Control":               "no-store",
		"Content-Type":                "application/json",
		"Alt-Svc":                     `h3=":8443"; ma=86400`,
	} {
		if got := w.Header().Get(k); got != v {
			t.Errorf("%s = %q, want %q", k, got, v)
		}
	}

	// Exact shape of the info response without optional fields.
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"name", "version", "backend", "protocol", "webtransport", "passwordRequired", "maxUsers"} {
		if _, ok := raw[k]; !ok {
			t.Errorf("missing key %q", k)
		}
	}
	if len(raw) != 7 {
		t.Errorf("unexpected keys in %s", w.Body.String())
	}
	var info Info
	if err := json.Unmarshal(w.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	want := Info{
		Name: "test server", Version: "v1.2.3", Backend: "go", Protocol: 1, MaxUsers: 42,
		WebTransport: WebTransportInfo{
			URL: "https://192.168.1.10:8443/neo/v1",
			CertHashes: []string{
				base64.StdEncoding.EncodeToString(append([]byte{1}, make([]byte, 31)...)),
				base64.StdEncoding.EncodeToString(append([]byte{2}, make([]byte, 31)...)),
			},
			CertNotAfter: "2026-11-01T12:00:00Z",
		},
	}
	if info.Name != want.Name || info.Version != want.Version || info.Backend != want.Backend || info.Protocol != 1 || info.MaxUsers != 42 ||
		info.PasswordRequired || info.WebTransport.URL != want.WebTransport.URL ||
		info.WebTransport.CertNotAfter != want.WebTransport.CertNotAfter ||
		strings.Join(info.WebTransport.CertHashes, ",") != strings.Join(want.WebTransport.CertHashes, ",") {
		t.Errorf("info = %+v\nwant  %+v", info, want)
	}
}

// The SPA's build id (ui-build.json) is read once at startup and published as
// info.ui; without one (a stub dist, a dev build) there is no ui key at all.
func TestInfoUIBuild(t *testing.T) {
	withID := fstest.MapFS{
		"index.html":    {Data: []byte("<!doctype html>")},
		"ui-build.json": {Data: []byte(`{"id":"0123abcd4567"}`)},
	}
	h := newTestHandler(t, func(o *Options) { o.Static = withID })
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(do(h, http.MethodGet, "/api/v1/info", "").Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	if string(raw["ui"]) != `"0123abcd4567"` {
		t.Errorf("ui = %s, want \"0123abcd4567\"", raw["ui"])
	}
	// Read at startup: a later change to the file is not picked up.
	withID["ui-build.json"] = &fstest.MapFile{Data: []byte(`{"id":"ffff"}`)}
	_ = json.Unmarshal(do(h, http.MethodGet, "/api/v1/info", "").Body.Bytes(), &raw)
	if string(raw["ui"]) != `"0123abcd4567"` {
		t.Errorf("ui after a file change = %s", raw["ui"])
	}

	for name, fsys := range map[string]fstest.MapFS{
		"no file":   spaFS,
		"malformed": {"index.html": {Data: []byte("x")}, "ui-build.json": {Data: []byte(`{"id":`)}},
		"bad chars": {"index.html": {Data: []byte("x")}, "ui-build.json": {Data: []byte(`{"id":"<script>"}`)}},
		"empty id":  {"index.html": {Data: []byte("x")}, "ui-build.json": {Data: []byte(`{"id":""}`)}},
		// Without index.html the SPA is "not built" and its id is ignored.
		"not built": {"ui-build.json": {Data: []byte(`{"id":"abc"}`)}},
	} {
		h := newTestHandler(t, func(o *Options) { o.Static = fsys })
		var raw map[string]json.RawMessage
		if err := json.Unmarshal(do(h, http.MethodGet, "/api/v1/info", "").Body.Bytes(), &raw); err != nil {
			t.Fatal(err)
		}
		if v, ok := raw["ui"]; ok {
			t.Errorf("%s: ui = %s, want no key", name, v)
		}
	}
	if got := UIBuild(nil); got != "" {
		t.Errorf("UIBuild(nil) = %q", got)
	}
}

// With a relay handler, info advertises it as a URL relative to the info
// URL, the same whatever -public-url says, and the handler serves it.
func TestInfoRelay(t *testing.T) {
	served := false
	h := newTestHandler(t, func(o *Options) {
		o.PublicURL = "https://quic.example.com:9443"
		o.Relay = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			served = true
			w.WriteHeader(http.StatusTeapot)
		})
	})
	w := do(h, http.MethodGet, "/api/v1/info", "proxy.example.com")
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	if got := string(raw["relay"]); got != `{"url":"/neo/v1/ws"}` {
		t.Errorf("relay = %s", got)
	}
	if w := do(h, http.MethodGet, "/neo/v1/ws", "proxy.example.com"); w.Code != http.StatusTeapot || !served {
		t.Errorf("relay path: status %d, served %v", w.Code, served)
	}
	// Without one there is no "relay" key (an old server, to the client).
	w = do(newTestHandler(t, nil), http.MethodGet, "/api/v1/info", "")
	if strings.Contains(w.Body.String(), "relay") {
		t.Errorf("info without relay: %s", w.Body.String())
	}
}

func TestInfoCAAndPublicURL(t *testing.T) {
	h := newTestHandler(t, func(o *Options) {
		o.Certs = fakeCerts{} // CA certificate: no hashes, expiry unknown
		o.PublicURL = "https://voice.example.com/"
		o.PasswordRequired = true
	})
	w := do(h, http.MethodGet, "/api/v1/info", "internal:8443")
	if !strings.Contains(w.Body.String(), `"certHashes":[]`) {
		t.Errorf("certHashes must be an empty array, got %s", w.Body.String())
	}
	if strings.Contains(w.Body.String(), "certNotAfter") {
		t.Errorf("certNotAfter must be omitted when unknown: %s", w.Body.String())
	}
	var info Info
	_ = json.Unmarshal(w.Body.Bytes(), &info)
	if info.WebTransport.URL != "https://voice.example.com/neo/v1" {
		t.Errorf("URL = %q", info.WebTransport.URL)
	}
	if !info.PasswordRequired {
		t.Error("passwordRequired lost")
	}
}

func TestInfoCORSPreflight(t *testing.T) {
	h := newTestHandler(t, nil)
	w := do(h, http.MethodOptions, "/api/v1/info", "")
	if w.Code != http.StatusNoContent {
		t.Fatalf("status %d", w.Code)
	}
	if w.Header().Get("Access-Control-Allow-Origin") != "*" || !strings.Contains(w.Header().Get("Access-Control-Allow-Methods"), "GET") {
		t.Errorf("preflight headers: %v", w.Header())
	}
	if w := do(h, http.MethodPost, "/api/v1/info", ""); w.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST = %d", w.Code)
	}
}

func TestHealth(t *testing.T) {
	storeOK := true
	h := newTestHandler(t, func(o *Options) {
		o.Sessions = func() int { return 3 }
		o.StoreOK = func() bool { return storeOK }
	})
	w := do(h, http.MethodGet, "/healthz", "")
	var body Health
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if w.Code != http.StatusOK || body.Status != "ok" || body.Sessions != 3 || !body.StoreOK ||
		body.Version != "v1.2.3" || body.Commit != "abc1234" || body.UptimeS < 89 {
		t.Errorf("healthz = %d %+v", w.Code, body)
	}
	for _, k := range []string{`"status"`, `"version"`, `"commit"`, `"sessions"`, `"uptime_s"`, `"store_ok"`} {
		if !strings.Contains(w.Body.String(), k) {
			t.Errorf("healthz lacks %s", k)
		}
	}
	storeOK = false
	w = do(h, http.MethodGet, "/healthz", "")
	_ = json.Unmarshal(w.Body.Bytes(), &body)
	if w.Code != http.StatusServiceUnavailable || body.Status != "degraded" {
		t.Errorf("degraded healthz = %d %+v", w.Code, body)
	}
}

func TestSPA(t *testing.T) {
	h := newTestHandler(t, nil)
	cases := []struct {
		path, wantBody, wantCache string
		wantCode                  int
	}{
		{"/", "<!doctype html>", "no-cache", 200},
		{"/channel/3", "<!doctype html>", "no-cache", 200}, // client route
		{"/favicon.svg", "<svg/>", "no-cache", 200},
		{"/assets/app-abc12.js", "console.log", "immutable", 200},
		{"/assets/app-old.js", "", "", 404}, // stale bundle: no HTML fallback
		{"/api/v2/nothing", "", "", 404},
	}
	for _, c := range cases {
		w := do(h, http.MethodGet, c.path, "")
		if w.Code != c.wantCode {
			t.Errorf("%s: status %d, want %d", c.path, w.Code, c.wantCode)
			continue
		}
		if c.wantCode != 200 {
			continue
		}
		body, _ := io.ReadAll(w.Body)
		if !strings.HasPrefix(string(body), c.wantBody) {
			t.Errorf("%s: body %q", c.path, body)
		}
		if !strings.Contains(w.Header().Get("Cache-Control"), c.wantCache) {
			t.Errorf("%s: Cache-Control %q, want %q", c.path, w.Header().Get("Cache-Control"), c.wantCache)
		}
		if w.Header().Get("Alt-Svc") == "" {
			t.Errorf("%s: no Alt-Svc", c.path)
		}
	}
}

func TestSPANotBuilt(t *testing.T) {
	h := newTestHandler(t, func(o *Options) { o.Static = fstest.MapFS{".gitkeep": {}}; o.AltSvc = "" })
	w := do(h, http.MethodGet, "/", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), "without the web client") {
		t.Errorf("not-built page: %d %q", w.Code, w.Body.String())
	}
	if w.Header().Get("Alt-Svc") != "" {
		t.Error("Alt-Svc sent although none configured")
	}
}

// Every page the SPA handler serves carries a Content-Security-Policy, so a
// hostile server's attachment or message cannot run script in our origin.
func TestSPASecurityHeaders(t *testing.T) {
	built := newTestHandler(t, nil)
	notBuilt := newTestHandler(t, func(o *Options) { o.Static = fstest.MapFS{".gitkeep": {}} })
	for _, c := range []struct {
		h    http.Handler
		path string
	}{{built, "/"}, {built, "/channel/3"}, {built, "/assets/app-abc12.js"}, {notBuilt, "/"}} {
		w := do(c.h, http.MethodGet, c.path, "")
		csp := w.Header().Get("Content-Security-Policy")
		for _, want := range []string{
			"default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "worker-src 'self' blob:",
			"connect-src 'self' https: wss:", "img-src 'self' blob: data:", "media-src 'self' blob:",
			"style-src 'self'", "frame-ancestors 'self'", "base-uri 'none'", "object-src 'none'",
		} {
			if !strings.Contains(csp, want) {
				t.Errorf("%s: CSP %q lacks %q", c.path, csp, want)
			}
		}
		// WebAssembly compilation (RNNoise) is the one exception; script eval and inline code stay out.
		if strings.Contains(strings.ReplaceAll(csp, "'wasm-unsafe-eval'", ""), "unsafe") {
			t.Errorf("%s: CSP %q allows unsafe sources", c.path, csp)
		}
		if got := w.Header().Get("X-Content-Type-Options"); got != "nosniff" {
			t.Errorf("%s: X-Content-Type-Options %q", c.path, got)
		}
		if got := w.Header().Get("Referrer-Policy"); got != "no-referrer" {
			t.Errorf("%s: Referrer-Policy %q", c.path, got)
		}
	}
	// The not-built page must render under its own policy: no inline styles.
	if w := do(notBuilt, http.MethodGet, "/", ""); strings.Contains(w.Body.String(), "style=") {
		t.Error("not-built page uses an inline style the CSP blocks")
	}
}

// Text and WebAssembly assets go out gzipped to a client that accepts it
// (the DeepFilterNet .wasm is 10 MB raw); small files, already-compressed
// ones and clients that do not ask get the bytes as they are.
func TestSPAGzip(t *testing.T) {
	wasm := bytes.Repeat([]byte("\x00asm wasm body "), 1000)
	model := bytes.Repeat([]byte{0x1f, 0x8b, 9}, 1000)
	h := newTestHandler(t, func(o *Options) {
		o.Static = fstest.MapFS{
			"index.html":              {Data: []byte("<!doctype html><title>neo</title>")},
			"assets/df_bg-abc.wasm":   {Data: wasm},
			"assets/model-abc.tar.gz": {Data: model},
			"assets/app-abc12.js":     {Data: []byte("console.log(1)")},
		}
	})
	get := func(target, accept string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, target, nil)
		if accept != "" {
			r.Header.Set("Accept-Encoding", accept)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	for _, accept := range []string{"gzip, deflate, br, zstd", "br;q=1.0, gzip;q=0.8"} {
		w := get("/assets/df_bg-abc.wasm", accept)
		if w.Header().Get("Content-Encoding") != "gzip" || w.Header().Get("Content-Type") != "application/wasm" {
			t.Fatalf("%q: Content-Encoding %q, Content-Type %q", accept, w.Header().Get("Content-Encoding"), w.Header().Get("Content-Type"))
		}
		if !strings.Contains(w.Header().Get("Vary"), "Accept-Encoding") || !strings.Contains(w.Header().Get("Cache-Control"), "immutable") {
			t.Errorf("%q: Vary %q, Cache-Control %q", accept, w.Header().Get("Vary"), w.Header().Get("Cache-Control"))
		}
		zr, err := gzip.NewReader(w.Body)
		if err != nil {
			t.Fatal(err)
		}
		got, _ := io.ReadAll(zr)
		if !bytes.Equal(got, wasm) || w.Body.Len() > len(wasm)/4 {
			t.Errorf("%q: gunzipped %d bytes (want %d) from %d", accept, len(got), len(wasm), w.Body.Len())
		}
	}
	for _, c := range []struct{ target, accept string }{
		{"/assets/df_bg-abc.wasm", ""},
		{"/assets/df_bg-abc.wasm", "gzip;q=0, br"},
		{"/assets/df_bg-abc.wasm", "identity"},
		{"/assets/model-abc.tar.gz", "gzip"},
		{"/assets/app-abc12.js", "gzip"}, // too small to bother
	} {
		w := get(c.target, c.accept)
		if w.Code != 200 || w.Header().Get("Content-Encoding") != "" {
			t.Errorf("%s with %q: status %d, Content-Encoding %q", c.target, c.accept, w.Code, w.Header().Get("Content-Encoding"))
		}
	}
}

// A gzipped file has the type of the file, not of its gzip: .txt and .map are
// not in net/http's built-in table, and sniffing the compressed bytes would
// say application/x-gzip (a browser then offers the notices as a download).
func TestSPAGzipKeepsTheFileType(t *testing.T) {
	h := newTestHandler(t, func(o *Options) {
		o.Static = fstest.MapFS{
			"index.html":              {Data: []byte("<!doctype html><title>neo</title>")},
			"THIRD_PARTY_NOTICES.txt": {Data: bytes.Repeat([]byte("Third party notices\n"), 200)},
			"assets/a.js.map":         {Data: bytes.Repeat([]byte(`{"version":3}`), 200)},
		}
	})
	for _, target := range []string{"/THIRD_PARTY_NOTICES.txt", "/assets/a.js.map"} {
		plain := do(h, http.MethodGet, target, "")
		r := httptest.NewRequest(http.MethodGet, target, nil)
		r.Header.Set("Accept-Encoding", "gzip")
		gz := httptest.NewRecorder()
		h.ServeHTTP(gz, r)
		ct := gz.Header().Get("Content-Type")
		if gz.Header().Get("Content-Encoding") != "gzip" || ct != plain.Header().Get("Content-Type") || !strings.HasPrefix(ct, "text/plain") {
			t.Errorf("%s: gzipped Content-Type %q (Content-Encoding %q), uncompressed %q", target, ct, gz.Header().Get("Content-Encoding"), plain.Header().Get("Content-Type"))
		}
	}
}
