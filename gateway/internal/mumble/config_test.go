package mumble

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"net"
	"testing"
	"time"

	"github.com/mumble-neo/gateway/internal/mumble/MumbleProto"
)

func selfSigned(t *testing.T, cn string) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()),
		Subject:      pkix.Name{CommonName: cn},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth, x509.ExtKeyUsageServerAuth},
		IsCA:         true,
		DNSNames:     []string{"localhost"},

		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

// presented runs one TLS handshake against a server shaped like murmur -- it asks
// for a client certificate and verifies nothing -- and returns the hash of what
// the client presented, or nil.
//
// The server names an unrelated CA in its CertificateRequest. That is the case
// that would defeat tls.Config.Certificates, which Go filters by the CAs the
// server names, and it is why Config uses GetClientCertificate instead.
func presented(t *testing.T, cfg Config) []byte {
	t.Helper()
	serverCert := selfSigned(t, "server")
	unrelated := selfSigned(t, "some other CA")
	leaf, _ := x509.ParseCertificate(unrelated.Certificate[0])
	pool := x509.NewCertPool()
	pool.AddCert(leaf)

	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{
		Certificates: []tls.Certificate{serverCert},
		ClientAuth:   tls.RequestClientCert,
		ClientCAs:    pool,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	got := make(chan []byte, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			got <- nil
			return
		}
		defer conn.Close()
		tc := conn.(*tls.Conn)
		if err := tc.Handshake(); err != nil {
			got <- nil
			return
		}
		certs := tc.ConnectionState().PeerCertificates
		if len(certs) == 0 {
			got <- nil
			return
		}
		sum := sha1.Sum(certs[0].Raw)
		got <- sum[:]
	}()

	cfg.Address = ln.Addr().String()
	cfg = cfg.withDefaults()
	raw, err := net.Dial("tcp", cfg.Address)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	c := tls.Client(raw, cfg.TLSConfig)
	if err := c.Handshake(); err != nil {
		t.Fatalf("handshake: %v", err)
	}
	select {
	case h := <-got:
		return h
	case <-time.After(5 * time.Second):
		t.Fatal("server did not finish the handshake")
		return nil
	}
}

func TestClientCertificateIsPresented(t *testing.T) {
	cert := selfSigned(t, "alice")
	want := sha1.Sum(cert.Certificate[0])

	t.Run("built TLS config", func(t *testing.T) {
		h := presented(t, Config{InsecureSkipVerify: true, ClientCertificate: &cert})
		if string(h) != string(want[:]) {
			t.Fatalf("server saw certificate %x, want %x", h, want)
		}
	})

	t.Run("caller's TLS config", func(t *testing.T) {
		other := selfSigned(t, "not alice")
		callers := &tls.Config{
			InsecureSkipVerify: true, //nolint:gosec // test server
			Certificates:       []tls.Certificate{other},
		}
		h := presented(t, Config{TLSConfig: callers, ClientCertificate: &cert})
		if string(h) != string(want[:]) {
			t.Fatalf("server saw certificate %x, want %x (ClientCertificate must win)", h, want)
		}
		// The caller's config is shared state; it must not have been changed.
		if len(callers.Certificates) != 1 || callers.GetClientCertificate != nil {
			t.Fatal("the caller's TLSConfig was modified")
		}
	})

	t.Run("none", func(t *testing.T) {
		if h := presented(t, Config{InsecureSkipVerify: true}); h != nil {
			t.Fatalf("a certificate was presented without one being configured: %x", h)
		}
	})
}

// The reject types are what a user is told when murmur refuses them, and an
// earlier list numbered them wrongly. Pin them to the protocol's own enum.
func TestRejectTypesMatchTheProtocol(t *testing.T) {
	pairs := map[RejectType]MumbleProto.Reject_RejectType{
		RejectNone:              MumbleProto.Reject_None,
		RejectWrongVersion:      MumbleProto.Reject_WrongVersion,
		RejectInvalidUsername:   MumbleProto.Reject_InvalidUsername,
		RejectWrongUserPW:       MumbleProto.Reject_WrongUserPW,
		RejectWrongServerPW:     MumbleProto.Reject_WrongServerPW,
		RejectUsernameInUse:     MumbleProto.Reject_UsernameInUse,
		RejectServerFull:        MumbleProto.Reject_ServerFull,
		RejectNoCertificate:     MumbleProto.Reject_NoCertificate,
		RejectAuthenticatorFail: MumbleProto.Reject_AuthenticatorFail,
	}
	for ours, theirs := range pairs {
		if int32(ours) != int32(theirs) {
			t.Errorf("%s is %d here and %d in Mumble.proto", theirs, ours, theirs)
		}
	}
}
