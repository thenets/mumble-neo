// Package web is the HTTP side of the server, served on TCP (HTTPS) and on
// HTTP/3: the single-page app (embedded, or -web-dir), GET /healthz, GET
// /api/v1/info (CORS *), and the Alt-Svc header advertising h3.
//
// Wave 0 owns the JSON types below (they are wire contract, mirrored by
// web/src/contracts/api.ts); Wave 1 (agent 3: transport/ certs/ web/ cmd/)
// owns the handler.
package web

import (
	"errors"
	"io/fs"
	"net/http"
	"time"
)

// ErrUnimplemented is returned until Wave 1 lands.
var ErrUnimplemented = errors.New("web: unimplemented (Wave 1)")

// Info is the body of GET /api/v1/info.
type Info struct {
	Name             string           `json:"name"`
	Version          string           `json:"version"`
	Protocol         int              `json:"protocol"` // always 1
	WebTransport     WebTransportInfo `json:"webtransport"`
	PasswordRequired bool             `json:"passwordRequired"`
	MaxUsers         uint32           `json:"maxUsers"`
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
	Certs            CertInfo
	// Static is the SPA (Dist() or os.DirFS(-web-dir)).
	Static fs.FS
	// Sessions and StoreOK feed /healthz.
	Sessions func() int
	StoreOK  func() bool
	// AltSvc, if non-empty, is sent on every response (h3=":8443").
	AltSvc  string
	Started time.Time
}

// NewHandler builds the HTTP handler.
func NewHandler(opts Options) (http.Handler, error) {
	return nil, ErrUnimplemented
}
