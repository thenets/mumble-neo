package certs

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"golang.org/x/crypto/acme/autocert"
)

// TestACMECacheCrossImpl is the Go half of the ACME cache round trip with
// the Rust server (scripts/rust-port/acme-cache-roundtrip.sh); it skips
// unless one of its variables is set.
//
//   - MUMBLE_NEO_ACME_CACHE names a cache the Rust server wrote (its ACME
//     test, core/neo-server/tests/acme.rs): autocert must serve its
//     certificate for neo.test without asking a CA (the directory URL
//     points nowhere), and read its account key.
//   - MUMBLE_NEO_ACME_WRITE names a directory to write a cache in
//     autocert's encoding (DirCache, EC key then chain), for the Rust
//     server to serve.
func TestACMECacheCrossImpl(t *testing.T) {
	read, write := os.Getenv("MUMBLE_NEO_ACME_CACHE"), os.Getenv("MUMBLE_NEO_ACME_WRITE")
	if read == "" && write == "" {
		t.Skip("MUMBLE_NEO_ACME_CACHE or MUMBLE_NEO_ACME_WRITE not set")
	}
	const domain = "neo.test"
	if read != "" {
		a, err := NewACME([]string{domain}, "", "https://127.0.0.1:1/directory", read)
		if err != nil {
			t.Fatal(err)
		}
		hello := &tls.ClientHelloInfo{
			ServerName:       domain,
			SupportedProtos:  []string{"h2", "http/1.1"},
			CipherSuites:     []uint16{tls.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256},
			SignatureSchemes: []tls.SignatureScheme{tls.ECDSAWithP256AndSHA256},
			SupportedCurves:  []tls.CurveID{tls.CurveP256},
		}
		c, err := a.GetCertificate(hello)
		if err != nil {
			t.Fatalf("autocert did not serve the Rust cache: %v", err)
		}
		if len(c.Certificate) != 2 {
			t.Fatalf("chain of %d certificates, want leaf and root", len(c.Certificate))
		}
		leaf, err := x509.ParseCertificate(c.Certificate[0])
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Contains(leaf.DNSNames, domain) {
			t.Fatalf("leaf names %v", leaf.DNSNames)
		}
		if !a.NotAfter().Equal(leaf.NotAfter) {
			t.Fatalf("NotAfter %v, leaf %v", a.NotAfter(), leaf.NotAfter)
		}
		b, err := os.ReadFile(filepath.Join(read, "acme_account+key"))
		if err != nil {
			t.Fatal(err)
		}
		block, _ := pem.Decode(b)
		if block == nil || block.Type != "EC PRIVATE KEY" {
			t.Fatalf("account key block %v", block)
		}
		if _, err := x509.ParseECPrivateKey(block.Bytes); err != nil {
			t.Fatalf("account key: %v", err)
		}
		t.Logf("served %s, not after %s", domain, leaf.NotAfter.UTC().Format(time.RFC3339))
	}
	if write != "" {
		if err := os.MkdirAll(write, 0o700); err != nil {
			t.Fatal(err)
		}
		cache := autocert.DirCache(write)
		ctx := context.Background()
		keyPEM := func(k *ecdsa.PrivateKey) []byte {
			der, err := x509.MarshalECPrivateKey(k)
			if err != nil {
				t.Fatal(err)
			}
			return pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der})
		}
		account, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		if err := cache.Put(ctx, "acme_account+key", keyPEM(account)); err != nil {
			t.Fatal(err)
		}
		key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		now := time.Now()
		tmpl := &x509.Certificate{
			SerialNumber: big.NewInt(7),
			DNSNames:     []string{domain},
			NotBefore:    now.Add(-time.Hour),
			NotAfter:     now.Add(90 * 24 * time.Hour),
		}
		der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
		if err != nil {
			t.Fatal(err)
		}
		var buf bytes.Buffer
		buf.Write(keyPEM(key))
		if err := pem.Encode(&buf, &pem.Block{Type: "CERTIFICATE", Bytes: der}); err != nil {
			t.Fatal(err)
		}
		if err := cache.Put(ctx, domain, buf.Bytes()); err != nil {
			t.Fatal(err)
		}
		t.Logf("wrote a cache for %s in %s", domain, write)
	}
}
