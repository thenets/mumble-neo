package gateway

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestRoutesAreNotSwallowedByTheFrontend checks, for both ways of serving the
// frontend, that the gateway's own routes reach the API and only unknown paths
// fall back to index.html. A route answered with index.html fails silently:
// the browser gets a 200 and HTML where it expected JSON or a redirect.
func TestRoutesAreNotSwallowedByTheFrontend(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("<!doctype html>SPA"), 0o644); err != nil {
		t.Fatal(err)
	}
	// A relative -web path, as `-web web/dist` gives, resolved against the
	// working directory.
	wd, _ := os.Getwd()
	rel, err := filepath.Rel(wd, dir)
	if err != nil {
		t.Fatal(err)
	}

	for name, cfg := range map[string]Config{
		"dev, absolute dir": {Dev: true, WebDir: dir},
		"dev, relative dir": {Dev: true, WebDir: rel},
		"embedded":          {},
	} {
		t.Run(name, func(t *testing.T) {
			cfg.MumbleAddr = "127.0.0.1:1"
			g, err := New(cfg)
			if err != nil {
				t.Fatal(err)
			}
			srv := httptest.NewServer(g.Handler())
			defer srv.Close()

			fetch := func(path string) (int, string, string) {
				res, err := http.Get(srv.URL + path)
				if err != nil {
					t.Fatal(err)
				}
				defer res.Body.Close()
				body, _ := io.ReadAll(res.Body)
				return res.StatusCode, res.Header.Get("Content-Type"), string(body)
			}

			if code, ct, body := fetch("/api/servers"); code != 200 || !strings.HasPrefix(ct, "application/json") {
				t.Errorf("/api/servers: %d %s %.80q", code, ct, body)
			}
			code, ct, body := fetch("/api/me")
			var me map[string]any
			if code != 200 || !strings.HasPrefix(ct, "application/json") || json.Unmarshal([]byte(body), &me) != nil ||
				me["mode"] != "off" || me["authenticated"] != false {
				t.Errorf("/api/me in mode off: %d %s %.80q", code, ct, body)
			}
			for _, p := range []string{"/auth/login", "/auth/callback", "/auth/logout"} {
				if code, _, body := fetch(p); code != http.StatusNotFound || strings.Contains(body, "<!doctype html>") {
					t.Errorf("%s in mode off: %d %.80q; want a 404 from the gateway, not the SPA", p, code, body)
				}
			}
			if code, _, body := fetch("/channel/3"); code != 200 || !strings.Contains(strings.ToLower(body), "<!doctype html>") {
				t.Errorf("an SPA route: %d %.80q; want index.html", code, body)
			}
		})
	}
}

func TestSSONeedsADataDir(t *testing.T) {
	_, err := New(Config{MumbleAddr: "127.0.0.1:1", Auth: authConfigForTest()})
	if err == nil || !strings.Contains(err.Error(), "data directory") {
		t.Fatalf("err = %v; want a complaint about the data directory", err)
	}
}
