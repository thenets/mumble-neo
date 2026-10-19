// Wave 1 (agent 3: transport/ certs/ web/ cmd/) owns this file.

// Package certs owns the server's TLS certificates. This file (ported from
// gateway/internal/devcert) generates the long-lived self-signed TCP
// certificate for local development; the rotating short-lived QUIC certificate
// and file reload / autocert are Wave 1 work (see certs.go).
//
// Serving the gateway over plain HTTP only works for browsers on localhost,
// because browsers treat localhost as a secure origin and nothing else that way.
// A device on the LAN gets an insecure origin, and on an insecure origin
// getUserMedia does not exist and WebRTC is restricted -- which in practice
// means the client cannot capture a microphone at all.
//
// So LAN testing needs HTTPS. This package mints a self-signed certificate
// covering localhost and every non-loopback address of the machine, which is
// enough for a browser to consider the origin secure once the user accepts the
// certificate warning.
//
// This is deliberately not a solution for deployment: a self-signed certificate
// that every visitor must click through is not a security story. Production needs
// a real certificate, which means a real domain and a real CA.
package certs

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"time"
)

// Ensure regenerates certPath and keyPath unless both already exist.
//
// Generating once and reusing keeps the certificate fingerprint stable across
// restarts, so a browser that has already accepted it does not start warning
// again. An empty path disables the check.
func Ensure(certPath, keyPath string) error {
	if certPath == "" || keyPath == "" {
		return fmt.Errorf("devcert: both cert and key paths are required")
	}
	if fileExists(certPath) && fileExists(keyPath) {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(certPath), 0o755); err != nil {
		return fmt.Errorf("devcert: create directory: %w", err)
	}

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return fmt.Errorf("devcert: generate key: %w", err)
	}

	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return fmt.Errorf("devcert: serial number: %w", err)
	}

	now := time.Now()
	template := x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			Organization: []string{"mumble-neo development"},
			CommonName:   "mumble-neo",
		},
		// NotBefore is backdated slightly to tolerate a little clock skew
		// between the server and the browser.
		NotBefore: now.Add(-time.Hour),
		// A year is plenty for a development certificate and avoids the
		// question entirely during a long-lived setup.
		NotAfter: now.Add(365 * 24 * time.Hour),
		ExtKeyUsage: []x509.ExtKeyUsage{
			x509.ExtKeyUsageServerAuth,
		},
		// Self-signed, so it is also its own authority and therefore needs
		// CertSign alongside DigitalSignature.
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
		DNSNames:              []string{"localhost"},
		IPAddresses:           localAddresses(),
	}

	der, err := x509.CreateCertificate(rand.Reader, &template, &template, &key.PublicKey, key)
	if err != nil {
		return fmt.Errorf("devcert: create certificate: %w", err)
	}

	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	if err := os.WriteFile(certPath, certPEM, 0o644); err != nil {
		return fmt.Errorf("devcert: write certificate: %w", err)
	}

	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return fmt.Errorf("devcert: marshal key: %w", err)
	}
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	// The key is world-readable only to the owner: it is still a private key and
	// the permissions cost nothing.
	if err := os.WriteFile(keyPath, keyPEM, 0o600); err != nil {
		return fmt.Errorf("devcert: write key: %w", err)
	}
	return nil
}

// localAddresses returns every address a browser on this network might use to
// reach us: loopback plus each non-loopback local address.
func localAddresses() []net.IP {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		// Fall back to loopback rather than failing: a certificate that works on
		// localhost is still better than none.
		return []net.IP{net.IPv4(127, 0, 0, 1), net.IPv6loopback}
	}

	out := []net.IP{net.IPv4(127, 0, 0, 1), net.IPv6loopback}
	for _, a := range addrs {
		ipNet, ok := a.(*net.IPNet)
		if !ok || ipNet.IP.IsLinkLocalUnicast() || ipNet.IP.IsLinkLocalMulticast() {
			continue
		}
		out = append(out, ipNet.IP)
	}
	return out
}

func fileExists(path string) bool {
	st, err := os.Stat(path)
	return err == nil && !st.IsDir() && st.Size() > 0
}
