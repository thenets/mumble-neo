package certs

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"fmt"
	"math/big"
	"net"
	"sync"
	"time"
)

var errNoCertificate = errors.New("certs: no certificate")

// Defaults for RotatingOptions.
const (
	DefaultValidity = 13 * 24 * time.Hour
	DefaultRotate   = 24 * time.Hour
	// MaxValidity is the longest NotAfter-NotBefore span browsers accept for
	// a certificate pinned with serverCertificateHashes.
	MaxValidity = 14 * 24 * time.Hour
	// backdate tolerates a little clock skew between server and browser.
	backdate = time.Hour
)

// RotatingOptions configures NewRotating.
type RotatingOptions struct {
	Hosts    []string      // SANs (default: localhost + every interface address)
	Validity time.Duration // default 13 days, counted from now (NotBefore is now-1h)
	Rotate   time.Duration // default 24 hours
	Now      func() time.Time
}

// Rotating is the development QUIC certificate source. It always holds two
// certificates: the current one, served to every handshake, and the next one,
// already minted so a page that fetched /api/v1/info just before a rotation
// still has a matching hash. Rotation is lazy: any call made at or after the
// rotation time promotes next to current and mints a new next, so no
// goroutine is needed.
type Rotating struct {
	opts RotatingOptions

	mu       sync.Mutex
	cur      *issued
	next     *issued
	rotateAt time.Time
}

type issued struct {
	cert     *tls.Certificate
	hash     [32]byte
	notAfter time.Time
}

var _ Source = (*Rotating)(nil)

// NewRotating returns the dev QUIC certificate source.
func NewRotating(opts RotatingOptions) (*Rotating, error) {
	if opts.Validity == 0 {
		opts.Validity = DefaultValidity
	}
	if opts.Rotate == 0 {
		opts.Rotate = DefaultRotate
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.Validity+backdate > MaxValidity {
		return nil, fmt.Errorf("certs: validity %v exceeds the %v serverCertificateHashes limit", opts.Validity, MaxValidity-backdate)
	}
	// The next certificate is minted now but only served after one rotation,
	// and it must still be valid when it is retired after the second.
	if 2*opts.Rotate >= opts.Validity {
		return nil, fmt.Errorf("certs: rotation period %v is too long for validity %v", opts.Rotate, opts.Validity)
	}
	if len(opts.Hosts) == 0 {
		opts.Hosts = []string{"localhost"}
		for _, ip := range localAddresses() {
			opts.Hosts = append(opts.Hosts, ip.String())
		}
	}
	r := &Rotating{opts: opts}
	now := opts.Now()
	var err error
	if r.cur, err = r.mint(now); err != nil {
		return nil, err
	}
	if r.next, err = r.mint(now); err != nil {
		return nil, err
	}
	r.rotateAt = now.Add(opts.Rotate)
	return r, nil
}

// GetCertificate serves the current certificate.
func (r *Rotating) GetCertificate(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	cur, _, err := r.state()
	if err != nil {
		return nil, err
	}
	return cur.cert, nil
}

// Hashes returns the current and the next certificate's SHA-256 digests.
func (r *Rotating) Hashes() [][32]byte {
	cur, next, _ := r.state()
	return [][32]byte{cur.hash, next.hash}
}

// NotAfter is the current certificate's expiry.
func (r *Rotating) NotAfter() time.Time {
	cur, _, _ := r.state()
	return cur.notAfter
}

// Rotate promotes the next certificate to current and mints a new next,
// regardless of the schedule.
func (r *Rotating) Rotate() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.rotateLocked(r.opts.Now())
}

func (r *Rotating) state() (cur, next *issued, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.opts.Now()
	if !now.Before(r.rotateAt) {
		// On failure keep serving the old pair; it is still valid for days.
		err = r.rotateLocked(now)
	}
	return r.cur, r.next, err
}

func (r *Rotating) rotateLocked(now time.Time) error {
	fresh, err := r.mint(now)
	if err != nil {
		return err
	}
	r.cur, r.next = r.next, fresh
	r.rotateAt = now.Add(r.opts.Rotate)
	return nil
}

func (r *Rotating) mint(now time.Time) (*issued, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("certs: generate key: %w", err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, fmt.Errorf("certs: serial number: %w", err)
	}
	tmpl := x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{Organization: []string{"mumble-neo development"}, CommonName: "mumble-neo QUIC"},
		NotBefore:    now.Add(-backdate),
		NotAfter:     now.Add(r.opts.Validity),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		// Not a CA: a certificate pinned by hash is a plain leaf.
		BasicConstraintsValid: true,
	}
	for _, h := range r.opts.Hosts {
		if ip := net.ParseIP(h); ip != nil {
			tmpl.IPAddresses = append(tmpl.IPAddresses, ip)
		} else {
			tmpl.DNSNames = append(tmpl.DNSNames, h)
		}
	}
	der, err := x509.CreateCertificate(rand.Reader, &tmpl, &tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, fmt.Errorf("certs: create certificate: %w", err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	return &issued{
		cert:     &tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf},
		hash:     Hash(der),
		notAfter: leaf.NotAfter,
	}, nil
}
