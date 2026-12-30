// Package web is the HTTP side of the server, served on TCP (HTTPS) and on
// HTTP/3: the single-page app (embedded, or -web-dir), GET /healthz, GET
// /api/v1/info (CORS *), and the Alt-Svc header advertising h3.
//
// The JSON types below are wire contract, mirrored by
// web/src/contracts/api.ts; change both together.
package web

import (
	"io/fs"
	"net/http"
	"time"
)

// Info is the body of GET /api/v1/info.
type Info struct {
	Name         string           `json:"name"`
	Version      string           `json:"version"`
	Backend      string           `json:"backend"`
	Protocol     int              `json:"protocol"` // always 1
	WebTransport WebTransportInfo `json:"webtransport"`
	// Relay is present when the server offers the WebSocket relay fallback.
	Relay            *RelayInfo `json:"relay,omitempty"`
	PasswordRequired bool       `json:"passwordRequired"`
	MaxUsers         uint32     `json:"maxUsers"`
	// UI is the build id of the web client this server serves (UIBuildFile
	// in the SPA); absent when the SPA has none (not built, a dev build).
	// A page whose own id differs is stale and reloads (docs/protocol.md §1).
	UI string `json:"ui,omitempty"`
}

// RelayInfo tells the browser where the WebSocket relay is.
type RelayInfo struct {
	// URL is relative to the URL /api/v1/info was fetched from (always
	// RelayPath): the relay lives on the TCP origin that answered, never on
	// -public-url, which names the QUIC address. The client resolves it
	// against the info URL and swaps https for wss.
	URL string `json:"url"`
}

// WebTransportInfo tells the browser how to open the session.
type WebTransportInfo struct {
	// URL is https://host:port/neo/v1, from -public-url or the request Host.
	URL string `json:"url"`
	// CertHashes are base64 SHA-256 digests of the DER QUIC certificates
	// (current and next) for WebTransport serverCertificateHashes; empty
	// with a CA-signed certificate.
	CertHashes []string `json:"certHashes"`
	// CertNotAfter is the current QUIC certificate's expiry, RFC 3339.
	CertNotAfter string `json:"certNotAfter,omitempty"`
}

// Health is the body of GET /healthz.
type Health struct {
	Status   string `json:"status"` // "ok" or "degraded"
	Version  string `json:"version"`
	Commit   string `json:"commit"`
	Sessions int    `json:"sessions"`
	UptimeS  int64  `json:"uptime_s"`
	StoreOK  bool   `json:"store_ok"`
}

// CertInfo supplies the QUIC certificate hashes for /api/v1/info
// (implemented by certs).
type CertInfo interface {
	// Hashes returns SHA-256 digests of the DER certificates to pin
	// (nil with a CA certificate).
	Hashes() [][32]byte
	// NotAfter is the current certificate's expiry.
	NotAfter() time.Time
}

// Options configures the handler.
type Options struct {
	Name             string
	Version, Commit  string
	PublicURL        string // optional override of the advertised base URL
	PasswordRequired bool
	MaxUsers         uint32
	// Live, if set, gives the name and user limit in effect at each
	// request instead of Name and MaxUsers (an admin may change them while
	// the server runs).
	Live  func() (name string, maxUsers uint32)
	Certs CertInfo
	// Static is the SPA (Dist() or os.DirFS(-web-dir)).
	Static fs.FS
	// Sessions and StoreOK feed /healthz.
	Sessions func() int
	StoreOK  func() bool
	// AltSvc, if non-empty, is sent on every response (h3=":8443").
	AltSvc string
	// Relay, if set, serves RelayPath (the WebSocket relay fallback) and
	// /api/v1/info advertises it.
	Relay   http.Handler
	Started time.Time
}
