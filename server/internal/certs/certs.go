package certs

// Wave 1 (agent 3: transport/ certs/ web/ cmd/) owns this file.
//
// Certificate sources shared by the TCP and QUIC listeners:
//   - Dev: the TCP listener uses the long-lived self-signed certificate from
//     Ensure (devcert.go) loaded through a FileSource; the QUIC listener uses
//     Rotating (rotating.go): ECDSA P-256, 13-day validity (WebTransport
//     serverCertificateHashes allows at most 14), a new one every 24 h,
//     current + next both published.
//   - Files: -tls-cert/-tls-key, reloaded on SIGHUP or file change (file.go).
//   - ACME: golang.org/x/crypto/acme/autocert for -acme-domains (acme.go).

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"time"
)

// Source supplies certificates to a tls.Config and, for pinning, their hashes.
// It satisfies web.CertInfo. Every implementation is safe for concurrent use.
type Source interface {
	GetCertificate(*tls.ClientHelloInfo) (*tls.Certificate, error)
	// Hashes returns SHA-256 digests of the DER leaf certificates browsers
	// should pin (current first); nil for CA-issued certificates.
	Hashes() [][32]byte
	// NotAfter is the current certificate's expiry (zero if not yet known).
	NotAfter() time.Time
}

// Hash is the WebTransport serverCertificateHashes digest of a DER
// certificate.
func Hash(der []byte) [32]byte { return sha256.Sum256(der) }

// leafOf returns the parsed leaf of c, parsing it when tls did not. It does
// not modify c (which may be shared with concurrent handshakes).
func leafOf(c *tls.Certificate) (*x509.Certificate, error) {
	if c.Leaf != nil {
		return c.Leaf, nil
	}
	if len(c.Certificate) == 0 {
		return nil, errNoCertificate
	}
	return x509.ParseCertificate(c.Certificate[0])
}
