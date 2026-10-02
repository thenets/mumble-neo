package devcert

import (
	"crypto/x509"
	"encoding/pem"
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestEnsureWritesUsableCertificate(t *testing.T) {
	dir := t.TempDir()
	certPath := filepath.Join(dir, "cert.pem")
	keyPath := filepath.Join(dir, "key.pem")

	if err := Ensure(certPath, keyPath); err != nil {
		t.Fatalf("Ensure: %v", err)
	}

	raw, err := os.ReadFile(certPath)
	if err != nil {
		t.Fatalf("read cert: %v", err)
	}
	block, _ := pem.Decode(raw)
	if block == nil {
		t.Fatal("certificate is not valid PEM")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatalf("parse certificate: %v", err)
	}

	// The whole point is that a browser on the LAN considers the origin secure,
	// which requires the LAN address to be in the SANs.
	if err := cert.VerifyHostname("localhost"); err != nil {
		t.Errorf("certificate does not cover localhost: %v", err)
	}
	if err := cert.VerifyHostname("127.0.0.1"); err != nil {
		t.Errorf("certificate does not cover 127.0.0.1: %v", err)
	}

	lan := lanAddress(t)
	if lan == nil {
		t.Skip("no non-loopback address on this machine")
	}
	if err := cert.VerifyHostname(lan.String()); err != nil {
		t.Errorf("certificate does not cover the LAN address %s: %v", lan, err)
	}

	// The key file must not be world readable.
	st, err := os.Stat(keyPath)
	if err != nil {
		t.Fatalf("stat key: %v", err)
	}
	if st.Mode().Perm()&0o077 != 0 {
		t.Errorf("key permissions are %v, want no group or world access", st.Mode().Perm())
	}
}

func TestEnsureIsIdempotent(t *testing.T) {
	dir := t.TempDir()
	certPath := filepath.Join(dir, "cert.pem")
	keyPath := filepath.Join(dir, "key.pem")

	if err := Ensure(certPath, keyPath); err != nil {
		t.Fatalf("first Ensure: %v", err)
	}
	first, err := os.ReadFile(certPath)
	if err != nil {
		t.Fatal(err)
	}

	// A browser that has accepted the certificate should not be warned again
	// after a restart, so regeneration must not happen.
	if err := Ensure(certPath, keyPath); err != nil {
		t.Fatalf("second Ensure: %v", err)
	}
	second, err := os.ReadFile(certPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(first) != string(second) {
		t.Error("certificate was regenerated on the second call")
	}
}

func TestEnsureRequiresBothPaths(t *testing.T) {
	dir := t.TempDir()
	if err := Ensure("", filepath.Join(dir, "key.pem")); err == nil {
		t.Error("expected an error when the cert path is empty")
	}
	if err := Ensure(filepath.Join(dir, "cert.pem"), ""); err == nil {
		t.Error("expected an error when the key path is empty")
	}
}

func lanAddress(t *testing.T) net.IP {
	t.Helper()
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil
	}
	for _, a := range addrs {
		ipNet, ok := a.(*net.IPNet)
		if !ok {
			continue
		}
		if ipNet.IP.IsLoopback() || ipNet.IP.IsLinkLocalUnicast() {
			continue
		}
		return ipNet.IP
	}
	return nil
}
