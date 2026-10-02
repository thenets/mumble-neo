// Package web serves the built frontend from inside the binary.
//
// The production build embeds web/dist so the gateway is a single file with no
// runtime asset path to configure. During development the gateway is started
// with -dev and serves the directory instead, so a rebuild does not mean a
// restart.
package web

import (
	"embed"
	"io/fs"
	"log/slog"
	"net/http"
	"strings"
)

//go:embed all:dist
var embedded embed.FS

// Handler wraps api so that unmatched paths fall through to the embedded
// frontend, and api handles its own routes.
//
// The fallback is what makes the single-page app work on reload: a deep link
// like /channel/3 must return index.html rather than a 404, because routing
// happens in the browser.
func Handler(api http.Handler, log *slog.Logger) http.Handler {
	sub, err := fs.Sub(embedded, "dist")
	if err != nil {
		// Unreachable unless the embed directive and this path disagree, which
		// is a build-time mistake rather than a runtime condition.
		log.Error("embedded frontend missing", "error", err)
		return api
	}
	files := http.FileServer(http.FS(sub))

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isAPIPath(r.URL.Path) {
			api.ServeHTTP(w, r)
			return
		}

		path := strings.TrimPrefix(r.URL.Path, "/")
		if path != "" {
			if _, err := fs.Stat(sub, path); err == nil {
				w.Header().Set("Cache-Control", "public, max-age=3600")
				files.ServeHTTP(w, r)
				return
			}
		}

		index, err := fs.ReadFile(sub, "index.html")
		if err != nil {
			http.Error(w, "frontend not built; run make web", http.StatusNotFound)
			return
		}
		// index.html must never be cached, or a deploy leaves stale asset URLs.
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(index)
	})
}

func isAPIPath(path string) bool {
	return path == "/ws" || path == "/healthz" ||
		strings.HasPrefix(path, "/ws/") || strings.HasPrefix(path, "/api/") ||
		// The sign-in routes are the gateway's, never the SPA's: without this
		// /auth/callback would be answered with index.html and sign-in would
		// silently never complete.
		strings.HasPrefix(path, "/auth/")
}
