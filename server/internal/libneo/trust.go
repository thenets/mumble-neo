package libneo

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"time"

	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
)

// Certificate trust, the policy of desktop-tauri/src/trust.rs:
//
//   - the HTTPS certificate (the info fetch and the relay): one the system
//     verifies for the host is accepted silently; otherwise one whose
//     SHA-256 is in ConnectOptions.pinned_cert_sha256 is accepted; otherwise
//     the attempt fails with an UntrustedCertError the app turns into the
//     TOFU question (or, when pins were given, a loud warning that the
//     certificate changed);
//   - the QUIC certificate cannot be pinned (it rotates): it is accepted when
//     the info, fetched over a trusted HTTPS connection, lists its hash in
//     webtransport.certHashes, under the browser's serverCertificateHashes
//     rules; without certHashes (a CA certificate) the system verifies it.

// UntrustedCertError is an HTTPS certificate the system does not trust and
// no pin matches.
type UntrustedCertError struct {
	Cert   *x509.Certificate
	SHA256 [32]byte
	// Reason is why the system refused it ("self-signed", "expired", ...).
	Reason string
	// PinMismatch: pins were given and this certificate matches none.
	PinMismatch bool
}

func (e *UntrustedCertError) Error() string {
	if e.PinMismatch {
		return fmt.Sprintf("the server's certificate (SHA-256 %x) is not the one you trusted", e.SHA256)
	}
	return fmt.Sprintf("the server's certificate is not trusted (%s; SHA-256 %x)", e.Reason, e.SHA256)
}

// Proto is the Status.untrusted_cert for the app.
func (e *UntrustedCertError) Proto() *lnpb.UntrustedCert {
	u := &lnpb.UntrustedCert{
		Sha256:      e.SHA256[:],
		Reason:      e.Reason,
		PinMismatch: e.PinMismatch,
	}
	if c := e.Cert; c != nil {
		u.Der = c.Raw
		u.Subject = c.Subject.CommonName
		u.DnsNames = c.DNSNames
		for _, ip := range c.IPAddresses {
			u.IpAddresses = append(u.IpAddresses, ip.String())
		}
		u.NotAfterUnix = c.NotAfter.Unix()
	}
	return u
}

// httpsTLS is the client TLS configuration for the HTTPS listener (info and
// relay) of host: system trust (roots; nil = the system pool), else a pin.
func httpsTLS(host string, roots *x509.CertPool, pins [][]byte) *tls.Config {
	return &tls.Config{
		MinVersion: tls.VersionTLS12,
		ServerName: host,
		// Verified below: the standard check, then the pins.
		InsecureSkipVerify: true, //nolint:gosec // replaced by VerifyConnection
		VerifyConnection: func(cs tls.ConnectionState) error {
			return verifyHTTPS(cs.PeerCertificates, host, roots, pins, time.Now())
		},
	}
}

func verifyHTTPS(chain []*x509.Certificate, host string, roots *x509.CertPool, pins [][]byte, now time.Time) error {
	if len(chain) == 0 {
		return errors.New("libneo: the server sent no certificate")
	}
	leaf := chain[0]
	inter := x509.NewCertPool()
	for _, c := range chain[1:] {
		inter.AddCert(c)
	}
	_, verr := leaf.Verify(x509.VerifyOptions{Roots: roots, Intermediates: inter, DNSName: host, CurrentTime: now})
	if verr == nil {
		return nil
	}
	sum := sha256.Sum256(leaf.Raw)
	for _, p := range pins {
		if bytes.Equal(p, sum[:]) {
			return nil
		}
	}
	return &UntrustedCertError{Cert: leaf, SHA256: sum, Reason: untrustedReason(leaf, verr, now), PinMismatch: len(pins) > 0}
}

// untrustedReason names why x509 refused a certificate, for the TOFU sheet.
func untrustedReason(c *x509.Certificate, err error, now time.Time) string {
	var inv x509.CertificateInvalidError
	var host x509.HostnameError
	var unk x509.UnknownAuthorityError
	switch {
	case now.After(c.NotAfter):
		return "expired"
	case now.Before(c.NotBefore):
		return "not yet valid"
	case errors.As(err, &host):
		return "issued for another host name"
	case errors.As(err, &unk) || isSelfSigned(c):
		if isSelfSigned(c) {
			return "self-signed"
		}
		return "issued by an unknown authority"
	case errors.As(err, &inv):
		return "invalid: " + inv.Error()
	}
	return err.Error()
}

func isSelfSigned(c *x509.Certificate) bool {
	return bytes.Equal(c.RawIssuer, c.RawSubject) && c.CheckSignature(c.SignatureAlgorithm, c.RawTBSCertificate, c.Signature) == nil
}

// quicTLS is the client TLS configuration for the WebTransport session:
// pinned by the info's certHashes when it lists any, else verified by the
// system (roots) for host.
func quicTLS(host string, roots *x509.CertPool, hashes [][32]byte) *tls.Config {
	conf := &tls.Config{MinVersion: tls.VersionTLS13, ServerName: host, RootCAs: roots}
	if len(hashes) > 0 {
		conf.InsecureSkipVerify = true //nolint:gosec // replaced by the pin check
		conf.VerifyPeerCertificate = func(raw [][]byte, _ [][]*x509.Certificate) error {
			return verifyCertHash(raw, hashes, time.Now())
		}
	}
	return conf
}

// verifyCertHash applies the rules browsers enforce on
// serverCertificateHashes: the leaf's SHA-256 is listed, it is ECDSA, valid
// now and for at most 14 days.
func verifyCertHash(raw [][]byte, hashes [][32]byte, now time.Time) error {
	if len(raw) == 0 {
		return errors.New("libneo: the server sent no QUIC certificate")
	}
	sum := sha256.Sum256(raw[0])
	matched := false
	for _, h := range hashes {
		if h == sum {
			matched = true
			break
		}
	}
	if !matched {
		return fmt.Errorf("libneo: QUIC certificate %x is not among the info's certHashes", sum)
	}
	cert, err := x509.ParseCertificate(raw[0])
	if err != nil {
		return err
	}
	if _, ok := cert.PublicKey.(*ecdsa.PublicKey); !ok {
		return errors.New("libneo: a pinned QUIC certificate must be ECDSA")
	}
	if cert.NotAfter.Sub(cert.NotBefore) > 14*24*time.Hour {
		return errors.New("libneo: a pinned QUIC certificate may be valid for at most 14 days")
	}
	if now.Before(cert.NotBefore) || now.After(cert.NotAfter) {
		return errors.New("libneo: the QUIC certificate is not currently valid")
	}
	return nil
}

// hostOf is the host of a host:port authority, without IPv6 brackets.
func hostOf(authority string) string {
	if h, _, err := net.SplitHostPort(authority); err == nil {
		return h
	}
	return authority
}
