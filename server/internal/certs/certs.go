package certs

// Wave 1 (agent 3: transport/ certs/ web/ cmd/) owns this file.
//
// Certificate sources shared by the TCP and QUIC listeners:
//   - Dev: the TCP listener uses the long-lived self-signed certificate from
//     Ensure (devcert.go); the QUIC listener uses Rotating: ECDSA P-256,
//     13-day validity (WebTransport serverCertificateHashes allows at most
//     14), a new one every 24 h, current + next both served and published.
//   - Files: -tls-cert/-tls-key, reloaded on SIGHUP or file change.
//   - ACME: golang.org/x/crypto/acme/autocert for -acme-domains.

import (
	"crypto/tls"
	"errors"
	"time"
)

// ErrUnimplemented is returned until Wave 1 lands.
var ErrUnimplemented = errors.New("certs: unimplemented (Wave 1)")

// Source supplies certificates to a tls.Config and, for pinning, their hashes.
// It satisfies web.CertInfo.
type Source interface {
	GetCertificate(*tls.ClientHelloInfo) (*tls.Certificate, error)
	// Hashes returns SHA-256 digests of the DER leaf certificates browsers
	// should pin (current first); nil for CA-issued certificates.
	Hashes() [][32]byte
	// NotAfter is the current certificate's expiry.
	NotAfter() time.Time
}

// RotatingOptions configures NewRotating.
type RotatingOptions struct {
	Hosts    []string      // SANs (default: localhost + every interface address)
	Validity time.Duration // default 13 days
	Rotate   time.Duration // default 24 hours
	Now      func() time.Time
}

// NewRotating returns the dev QUIC certificate source.
func NewRotating(opts RotatingOptions) (Source, error) { return nil, ErrUnimplemented }

// NewFileSource loads a PEM pair and reloads it on Reload / file change.
func NewFileSource(certFile, keyFile string) (Source, error) { return nil, ErrUnimplemented }

// NewACME returns an autocert-backed source caching in dir.
func NewACME(domains []string, email, directoryURL, dir string) (Source, error) {
	return nil, ErrUnimplemented
}
