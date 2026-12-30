package web

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strings"
	"sync"
	"time"
)

// SessionPath is the WebTransport endpoint advertised in /api/v1/info. It
// mirrors transport.SessionPath (this package does not import transport).
const SessionPath = "/neo/v1"

// RelayPath is the WebSocket relay endpoint, mirroring transport.RelayPath.
const RelayPath = "/neo/v1/ws"

// ProtocolVersion is the wire major version in /api/v1/info.
const ProtocolVersion = 1

// NewHandler builds the HTTP handler: /healthz, /api/v1/info and the SPA.
func NewHandler(opts Options) (http.Handler, error) {
	if opts.PublicURL != "" {
		opts.PublicURL = strings.TrimRight(opts.PublicURL, "/")
	}
	if opts.Started.IsZero() {
		opts.Started = time.Now()
	}
	h := &handler{opts: opts}
	if opts.Static != nil {
		if _, err := fs.Stat(opts.Static, "index.html"); err == nil {
			h.static = opts.Static
			h.uiBuild = UIBuild(opts.Static)
		}
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", h.health)
	mux.HandleFunc("/api/v1/info", h.info)
	if opts.Relay != nil {
		mux.Handle(RelayPath, opts.Relay)
	}
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
	})
	mux.HandleFunc("/", h.spa)
	if opts.AltSvc == "" {
		return mux, nil
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Alt-Svc", opts.AltSvc)
		mux.ServeHTTP(w, r)
	}), nil
}

type handler struct {
	opts    Options
	static  fs.FS    // nil when the frontend is not built
	uiBuild string   // the SPA's build id, read once at startup; "" without one
	gzipped sync.Map // file name -> []byte: its gzip, made on first request (the files never change)
}

// UIBuildFile is the file the web build writes beside index.html with its
// build id (web/build/uiBuild.ts): {"id": "<hex>"}.
const UIBuildFile = "ui-build.json"

// UIBuild returns the build id of the SPA in fsys, or "" when it has none
// (a stub dist, a build from before the id existed, a malformed file).
func UIBuild(fsys fs.FS) string {
	if fsys == nil {
		return ""
	}
	b, err := fs.ReadFile(fsys, UIBuildFile)
	if err != nil {
		return ""
	}
	var v struct {
		ID string `json:"id"`
	}
	if json.Unmarshal(b, &v) != nil || len(v.ID) > 64 {
		return ""
	}
	for _, c := range v.ID {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c == '-' || c == '_') {
			return ""
		}
	}
	return v.ID
}

func (h *handler) health(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		methodNotAllowed(w, "GET, HEAD")
		return
	}
	body := Health{
		Status:  "ok",
		Version: h.opts.Version,
		Commit:  h.opts.Commit,
		UptimeS: int64(time.Since(h.opts.Started) / time.Second),
		StoreOK: true,
	}
	if h.opts.Sessions != nil {
		body.Sessions = h.opts.Sessions()
	}
	if h.opts.StoreOK != nil {
		body.StoreOK = h.opts.StoreOK()
	}
	status := http.StatusOK
	if !body.StoreOK {
		body.Status = "degraded"
		status = http.StatusServiceUnavailable
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, status, body)
}

func (h *handler) info(w http.ResponseWriter, r *http.Request) {
	hdr := w.Header()
	hdr.Set("Access-Control-Allow-Origin", "*")
	hdr.Set("Cache-Control", "no-store")
	switch r.Method {
	case http.MethodGet, http.MethodHead:
	case http.MethodOptions:
		hdr.Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
		hdr.Set("Access-Control-Allow-Headers", "Content-Type")
		hdr.Set("Access-Control-Max-Age", "600")
		w.WriteHeader(http.StatusNoContent)
		return
	default:
		methodNotAllowed(w, "GET, HEAD, OPTIONS")
		return
	}
	writeJSON(w, http.StatusOK, h.buildInfo(r))
}

func (h *handler) buildInfo(r *http.Request) Info {
	base := h.opts.PublicURL
	if base == "" {
		base = "https://" + r.Host
	}
	info := Info{
		Name:             h.opts.Name,
		Version:          h.opts.Version,
		Backend:          "go",
		Protocol:         ProtocolVersion,
		PasswordRequired: h.opts.PasswordRequired,
		MaxUsers:         h.opts.MaxUsers,
		UI:               h.uiBuild,
		WebTransport: WebTransportInfo{
			URL:        base + SessionPath,
			CertHashes: []string{},
		},
	}
	if h.opts.Live != nil {
		info.Name, info.MaxUsers = h.opts.Live()
	}
	if h.opts.Relay != nil {
		info.Relay = &RelayInfo{URL: RelayPath}
	}
	if h.opts.Certs != nil {
		for _, d := range h.opts.Certs.Hashes() {
			info.WebTransport.CertHashes = append(info.WebTransport.CertHashes, base64.StdEncoding.EncodeToString(d[:]))
		}
		if na := h.opts.Certs.NotAfter(); !na.IsZero() {
			info.WebTransport.CertNotAfter = na.UTC().Format(time.RFC3339)
		}
	}
	return info
}

// spa serves files from the build and falls back to index.html for client
// routes (paths without a file extension).
func (h *handler) spa(w http.ResponseWriter, r *http.Request) {
	securityHeaders(w.Header())
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		methodNotAllowed(w, "GET, HEAD")
		return
	}
	if h.static == nil {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, notBuiltPage)
		return
	}
	name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if name == "" {
		name = "index.html"
	}
	if st, err := fs.Stat(h.static, name); err == nil && !st.IsDir() {
		h.serveFile(w, r, name)
		return
	}
	// A missing asset is a real 404 (a stale tab asking for an old hashed
	// bundle must not get HTML back); anything else is a client route.
	if path.Ext(name) != "" {
		http.NotFound(w, r)
		return
	}
	h.serveFile(w, r, "index.html")
}

func (h *handler) serveFile(w http.ResponseWriter, r *http.Request, name string) {
	b, err := fs.ReadFile(h.static, name)
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	if strings.HasPrefix(name, "assets/") {
		// Vite content-hashes everything under assets/.
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "no-cache")
	}
	var mod time.Time
	if st, err := fs.Stat(h.static, name); err == nil {
		mod = st.ModTime()
	}
	if compressible(name, len(b)) {
		w.Header().Add("Vary", "Accept-Encoding")
		if acceptsGzip(r) {
			// The type is the file's, set before the bytes become a gzip:
			// ServeContent would sniff the compressed bytes for an extension
			// its table lacks (.txt, .map on a host without a mime database)
			// and send application/x-gzip, which a browser offers to download.
			w.Header().Set("Content-Type", contentType(name, b))
			b = h.gzip(name, b)
			w.Header().Set("Content-Encoding", "gzip")
		}
	}
	http.ServeContent(w, r, name, mod, bytes.NewReader(b))
}

// compressible says whether a file is worth gzipping: text and WebAssembly
// (the noise removers' .wasm shrink to a quarter), not images, fonts or the
// already-compressed DeepFilterNet model.
func compressible(name string, size int) bool {
	if size < 1024 {
		return false
	}
	switch path.Ext(name) {
	case ".html", ".js", ".mjs", ".css", ".json", ".map", ".svg", ".wasm", ".txt":
		return true
	}
	return false
}

// contentType is the type http.ServeContent gives the uncompressed file:
// from the extension, else sniffed from its first bytes.
func contentType(name string, b []byte) string {
	if t := mime.TypeByExtension(path.Ext(name)); t != "" {
		return t
	}
	return http.DetectContentType(b)
}

// acceptsGzip reports whether the request's Accept-Encoding allows gzip.
func acceptsGzip(r *http.Request) bool {
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		coding, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		if !strings.EqualFold(strings.TrimSpace(coding), "gzip") {
			continue
		}
		q := strings.ReplaceAll(params, " ", "")
		return !(q == "q=0" || strings.HasPrefix(q, "q=0.") && strings.Trim(q[4:], "0") == "")
	}
	return false
}

// gzip returns the gzip of file name's contents b, compressing it only the first time.
func (h *handler) gzip(name string, b []byte) []byte {
	if v, ok := h.gzipped.Load(name); ok {
		return v.([]byte)
	}
	var buf bytes.Buffer
	zw, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	_, _ = zw.Write(b)
	_ = zw.Close()
	v, _ := h.gzipped.LoadOrStore(name, buf.Bytes())
	return v.([]byte)
}

// contentSecurityPolicy confines the client to its own origin: scripts,
// workers and audio worklets come from the build (the engine worker is a
// same-origin module; blob: stays allowed for workers only), blobs fetched
// from a server render only as images or media, and connect-src allows any
// https: and wss: origin because the client fetches /api/v1/info from, and
// opens WebTransport sessions and relay WebSockets to, servers other than
// this one ('self' alone does not cover wss: in every browser). No inline script or
// style: React sets styles through the CSSOM, which style-src does not govern.
// 'wasm-unsafe-eval' lets the engine worker compile RNNoise's WebAssembly (a
// same-origin asset); it allows WebAssembly compilation only, not JS eval.
const contentSecurityPolicy = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; " +
	"connect-src 'self' https: wss:; img-src 'self' blob: data:; media-src 'self' blob:; " +
	"style-src 'self'; frame-ancestors 'self'; base-uri 'none'; object-src 'none'; form-action 'self'"

func securityHeaders(h http.Header) {
	h.Set("Content-Security-Policy", contentSecurityPolicy)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
}

func methodNotAllowed(w http.ResponseWriter, allow string) {
	w.Header().Set("Allow", allow)
	writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		http.Error(w, "encode response", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(append(b, '\n'))
}

const notBuiltPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>mumble-neo</title></head>
<body>
<h1>mumble-neo</h1>
<p>The server is running, but this binary was built without the web client.
Build it with <code>make web</code> (or <code>npm run build</code> in <code>web/</code>),
copy <code>web/dist</code> to <code>server/web/dist</code> and rebuild, or start
the server with <code>-web-dir web/dist</code>.</p>
</body></html>
`
