package certs

import (
	"crypto/tls"
	"errors"
	"fmt"
	"net/http"
	"os"
	"slices"
	"sync"
	"time"

	"golang.org/x/crypto/acme"
	"golang.org/x/crypto/acme/autocert"
)

// ACME obtains and renews certificates from an ACME CA (Let's Encrypt by
// default) through autocert, caching them in a directory. Challenges:
// TLS-ALPN-01 on the TCP listener (its tls.Config must list
// acme.ALPNProto, see TLSNextProtos) and, optionally, HTTP-01 through
// HTTPHandler on port 80.
type ACME struct {
	mgr *autocert.Manager

	mu       sync.Mutex
	notAfter time.Time
}

var _ Source = (*ACME)(nil)

// NewACME returns an autocert-backed source caching in dir.
func NewACME(domains []string, email, directoryURL, dir string) (*ACME, error) {
	if len(domains) == 0 {
		return nil, errors.New("certs: ACME needs at least one domain")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("certs: ACME cache: %w", err)
	}
	m := &autocert.Manager{
		Prompt:     autocert.AcceptTOS,
		HostPolicy: autocert.HostWhitelist(domains...),
		Cache:      autocert.DirCache(dir),
		Email:      email,
	}
	if directoryURL != "" {
		m.Client = &acme.Client{DirectoryURL: directoryURL}
	}
	return &ACME{mgr: m}, nil
}

// GetCertificate obtains (or serves the cached) certificate for the SNI name;
// it also answers TLS-ALPN-01 challenges.
func (a *ACME) GetCertificate(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
	c, err := a.mgr.GetCertificate(hello)
	if err != nil || c == nil {
		return c, err
	}
	if slices.Contains(hello.SupportedProtos, acme.ALPNProto) {
		return c, nil // a TLS-ALPN-01 challenge certificate, not the real one
	}
	if leaf, err := leafOf(c); err == nil {
		a.mu.Lock()
		a.notAfter = leaf.NotAfter
		a.mu.Unlock()
	}
	return c, nil
}

// Hashes is nil: ACME certificates are CA-issued.
func (a *ACME) Hashes() [][32]byte { return nil }

// NotAfter is the expiry of the last certificate served (zero before the
// first handshake).
func (a *ACME) NotAfter() time.Time {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.notAfter
}

// HTTPHandler answers HTTP-01 challenges and passes everything else to
// fallback (nil redirects to HTTPS).
func (a *ACME) HTTPHandler(fallback http.Handler) http.Handler { return a.mgr.HTTPHandler(fallback) }

// TLSNextProtos is the ALPN list for a TCP listener using this source: the
// HTTP protocols plus the TLS-ALPN-01 challenge protocol.
func (a *ACME) TLSNextProtos() []string { return []string{"h2", "http/1.1", acme.ALPNProto} }
