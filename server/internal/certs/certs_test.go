package certs

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/tls"
	"crypto/x509"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.now }
func (c *fakeClock) Add(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()
}

func served(t *testing.T, s Source) *x509.Certificate {
	t.Helper()
	c, err := s.GetCertificate(&tls.ClientHelloInfo{})
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(c.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	return leaf
}

func TestRotatingCertificateShape(t *testing.T) {
	clock := &fakeClock{now: time.Date(2026, 10, 19, 12, 0, 0, 0, time.UTC)}
	r, err := NewRotating(RotatingOptions{Now: clock.Now, Hosts: []string{"localhost", "192.168.1.10"}})
	if err != nil {
		t.Fatal(err)
	}
	leaf := served(t, r)
	if span := leaf.NotAfter.Sub(leaf.NotBefore); span > MaxValidity {
		t.Errorf("validity %v exceeds %v", span, MaxValidity)
	}
	if want := clock.Now().Add(-time.Hour); !leaf.NotBefore.Equal(want) {
		t.Errorf("NotBefore = %v, want %v", leaf.NotBefore, want)
	}
	if want := clock.Now().Add(13 * 24 * time.Hour); !leaf.NotAfter.Equal(want) {
		t.Errorf("NotAfter = %v, want %v", leaf.NotAfter, want)
	}
	pub, ok := leaf.PublicKey.(*ecdsa.PublicKey)
	if !ok || pub.Curve != elliptic.P256() {
		t.Errorf("key is %T, want ECDSA P-256", leaf.PublicKey)
	}
	if leaf.IsCA {
		t.Error("rotating certificate must not be a CA")
	}
	if err := leaf.VerifyHostname("192.168.1.10"); err != nil {
		t.Error(err)
	}
	if !r.NotAfter().Equal(leaf.NotAfter) {
		t.Errorf("NotAfter() = %v, want %v", r.NotAfter(), leaf.NotAfter)
	}
	hashes := r.Hashes()
	if len(hashes) != 2 || hashes[0] == hashes[1] {
		t.Fatalf("Hashes = %x, want two distinct digests", hashes)
	}
	if hashes[0] != Hash(leaf.Raw) {
		t.Error("first hash is not the served certificate's")
	}
}

func TestRotatingRotation(t *testing.T) {
	clock := &fakeClock{now: time.Date(2026, 10, 19, 12, 0, 0, 0, time.UTC)}
	r, err := NewRotating(RotatingOptions{Now: clock.Now, Hosts: []string{"localhost"}})
	if err != nil {
		t.Fatal(err)
	}
	h0 := r.Hashes()
	clock.Add(23 * time.Hour)
	if h := r.Hashes(); h[0] != h0[0] || h[1] != h0[1] {
		t.Fatal("rotated before 24 h")
	}
	clock.Add(time.Hour)
	h1 := r.Hashes()
	if h1[0] != h0[1] {
		t.Fatal("after rotation the old next certificate must be current")
	}
	if h1[1] == h0[0] || h1[1] == h0[1] {
		t.Fatal("after rotation a fresh next certificate must be minted")
	}
	if got := Hash(served(t, r).Raw); got != h1[0] {
		t.Fatal("GetCertificate does not serve the current certificate")
	}
	// Every certificate a page may still pin stays valid while it is listed.
	for range 30 {
		clock.Add(24 * time.Hour)
		leaf := served(t, r)
		if clock.Now().After(leaf.NotAfter) || clock.Now().Before(leaf.NotBefore) {
			t.Fatalf("served an invalid certificate at %v", clock.Now())
		}
	}
	if err := r.Rotate(); err != nil {
		t.Fatal(err)
	}
}

func TestRotatingRejectsLongValidity(t *testing.T) {
	if _, err := NewRotating(RotatingOptions{Validity: 14 * 24 * time.Hour}); err == nil {
		t.Error("validity of 14 days + 1 h backdate accepted")
	}
	if _, err := NewRotating(RotatingOptions{Validity: 24 * time.Hour, Rotate: 24 * time.Hour}); err == nil {
		t.Error("rotation period equal to validity accepted")
	}
}

func TestFileSourceReload(t *testing.T) {
	dir := t.TempDir()
	certPath, keyPath := filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
	if err := Ensure(certPath, keyPath); err != nil {
		t.Fatal(err)
	}
	f, err := NewFileSource(certPath, keyPath)
	if err != nil {
		t.Fatal(err)
	}
	if f.Hashes() != nil {
		t.Error("file source must not publish hashes")
	}
	first := served(t, f)
	if !f.NotAfter().Equal(first.NotAfter) {
		t.Error("NotAfter mismatch")
	}
	if f.Changed() {
		t.Error("Changed right after load")
	}

	// Replace the pair (Ensure only writes missing files).
	os.Remove(certPath)
	os.Remove(keyPath)
	if err := Ensure(certPath, keyPath); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(time.Minute)
	_ = os.Chtimes(certPath, future, future)
	if !f.Changed() {
		t.Fatal("Changed did not notice the new files")
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go f.Watch(ctx, 10*time.Millisecond, nil)
	deadline := time.Now().Add(5 * time.Second)
	for Hash(served(t, f).Raw) == Hash(first.Raw) {
		if time.Now().After(deadline) {
			t.Fatal("Watch did not reload the changed certificate")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// A broken file keeps the previous certificate.
	current := Hash(served(t, f).Raw)
	if err := os.WriteFile(certPath, []byte("garbage"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := f.Reload(); err == nil {
		t.Fatal("Reload accepted garbage")
	}
	if Hash(served(t, f).Raw) != current {
		t.Fatal("a failed reload replaced the certificate")
	}
}

func TestNewFileSourceMissing(t *testing.T) {
	if _, err := NewFileSource("/nonexistent/cert.pem", "/nonexistent/key.pem"); err == nil {
		t.Fatal("missing files accepted")
	}
}

func TestACMESource(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "acme")
	a, err := NewACME([]string{"voice.example.com"}, "ops@example.com", "", dir)
	if err != nil {
		t.Fatal(err)
	}
	if a.Hashes() != nil || !a.NotAfter().IsZero() {
		t.Error("ACME source must publish no hashes and no expiry before a handshake")
	}
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		t.Errorf("cache dir not created: %v", err)
	}
	// A name outside the whitelist is refused without contacting the CA.
	if _, err := a.GetCertificate(&tls.ClientHelloInfo{ServerName: "other.example.com"}); err == nil {
		t.Error("certificate issued for a name not in -acme-domains")
	}
	if _, err := NewACME(nil, "", "", dir); err == nil {
		t.Error("no domains accepted")
	}
}
