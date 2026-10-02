// Package certstore keeps one persistent Mumble client certificate per
// signed-in user.
//
// # Why a certificate per user
//
// Murmur has no notion of an external identity provider. What it does have is
// certificate-based identity: a registered user is bound to the SHA-1 hash of the
// client certificate they registered with, and every later connection presenting
// that certificate is that user -- with their ACL group memberships, admin
// rights, comment and avatar -- whatever name it claims. A different certificate
// claiming a registered name is refused. Desktop Mumble clients make a
// certificate once, on first run, and keep it forever for exactly this reason.
//
// The gateway connects on the browser's behalf, so it has to do the same thing on
// the user's behalf: give each signed-in user a certificate the first time they
// connect and present the same one every time after. That is all this package is.
//
// # Why the certificate must never change
//
// Because the hash is the identity, a certificate that is silently replaced is a
// user who has silently lost their registration: murmur would refuse them under
// their registered name, or, worse, let them in as an unregistered guest with
// none of their permissions. So this package never rotates, renews or
// regenerates a certificate it has stored:
//
//   - Certificates are valid for decades, like the ones Mumble's own certificate
//     wizard makes. Murmur does not enforce client certificate expiry, but a
//     server administrator might, and "this stopped working twenty years from
//     now" is a problem worth having.
//   - A stored file that cannot be read back -- truncated, edited, or for another
//     user -- is an error (ErrCorrupt), never a cue to make a new certificate.
//     Regenerating would make the problem invisible and permanent; failing makes
//     it visible to an operator who can restore the file from backup.
//   - The common name is fixed at creation. If the user's name later changes in
//     the identity provider the certificate keeps its old common name, which
//     murmur does not care about: it keys on the hash, and the name a session
//     uses comes from Authenticate, not from the certificate.
//
// # Keyed by issuer and subject
//
// The key is the identity provider's (issuer, subject) pair, the one identifier
// OIDC promises is stable and unique. Not the username: that can be renamed, and
// two providers can both have an "alice". The file name is a hash of the pair, so
// the raw subject never appears in a path or a directory listing.
//
// # Key type
//
// ECDSA P-256. Murmur only hashes the client certificate and never uses its key,
// and the integration suite (test/integration/identity_test.go) confirms 1.5.735
// accepts it for registration and recognises it on reconnect. It is preferred
// over the RSA 2048 that desktop clients make because generating one takes
// microseconds rather than up to a second, which matters when the first
// connection of a new user is waiting on it. Loading accepts any key type
// crypto/tls does, so a store seeded with RSA certificates still works.
package certstore

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"io/fs"
	"math/big"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"
)

// Validity is how long a new certificate is valid for. Twenty years, matching
// Mumble's own certificate wizard.
const Validity = 20 * 365 * 24 * time.Hour

// ErrCorrupt reports a stored certificate that cannot be used. It is never
// recovered from automatically; see the package documentation for why.
var ErrCorrupt = errors.New("certstore: stored certificate is unusable")

// PEM header names recording who a file belongs to. They let a load verify that
// the file it found really is this user's, which turns a hash collision or a
// file copied to the wrong name into an error instead of a stolen identity, and
// they tell an operator looking at the directory whose certificate is whose.
const (
	headerIssuer  = "Mumble-Neo-Issuer"
	headerSubject = "Mumble-Neo-Subject"
)

// Store is a directory of per-user certificates. It is safe for concurrent use,
// including by several processes sharing one directory.
type Store struct {
	dir string

	mu    sync.Mutex
	cache map[string]tls.Certificate
	// locks serialise Get per user, so two first connections of the same user
	// make one certificate between them instead of racing to make two. A
	// per-user lock rather than one store-wide lock keeps one user's key
	// generation from delaying everybody else's connection.
	locks map[string]*sync.Mutex
}

// Open opens the store at dir, creating it if needed.
//
// The directory holds private keys, so it is created 0700 and tightened to 0700
// if it already exists with looser permissions. A directory that is not owned by
// this process's user cannot be tightened, and Open fails rather than writing
// keys somewhere others can read.
func Open(dir string) (*Store, error) {
	if dir == "" {
		return nil, errors.New("certstore: no directory given")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("certstore: create %s: %w", dir, err)
	}
	info, err := os.Stat(dir)
	if err != nil {
		return nil, fmt.Errorf("certstore: %w", err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("certstore: %s is not a directory", dir)
	}
	if info.Mode().Perm() != 0o700 {
		if err := os.Chmod(dir, 0o700); err != nil {
			return nil, fmt.Errorf("certstore: restrict %s to its owner: %w", dir, err)
		}
	}
	return &Store{
		dir:   dir,
		cache: map[string]tls.Certificate{},
		locks: map[string]*sync.Mutex{},
	}, nil
}

// Get returns the user's client certificate, creating and persisting it on first
// use.
//
// The certificate is keyed by (issuer, subject). commonName is used only when the
// certificate is created; see the package documentation. A stored certificate
// that cannot be loaded is reported as ErrCorrupt and is left untouched.
func (s *Store) Get(issuer, subject, commonName string) (tls.Certificate, error) {
	if issuer == "" || subject == "" {
		return tls.Certificate{}, errors.New("certstore: issuer and subject are required")
	}
	key := fileKey(issuer, subject)

	lock := s.lockFor(key)
	lock.Lock()
	defer lock.Unlock()

	s.mu.Lock()
	cert, ok := s.cache[key]
	s.mu.Unlock()
	if ok {
		return cert, nil
	}

	path := filepath.Join(s.dir, key+".pem")
	cert, err := load(path, issuer, subject)
	if errors.Is(err, fs.ErrNotExist) {
		cert, err = s.create(path, issuer, subject, commonName)
	}
	if err != nil {
		return tls.Certificate{}, err
	}

	s.mu.Lock()
	s.cache[key] = cert
	s.mu.Unlock()
	return cert, nil
}

func (s *Store) lockFor(key string) *sync.Mutex {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.locks[key]
	if !ok {
		l = &sync.Mutex{}
		s.locks[key] = l
	}
	return l
}

// fileKey derives the file name for a user. The two fields are length-prefixed
// before hashing, so ("ab", "c") and ("a", "bc") cannot collide.
func fileKey(issuer, subject string) string {
	h := sha256.New()
	var n [8]byte
	binary.BigEndian.PutUint64(n[:], uint64(len(issuer)))
	h.Write(n[:])
	h.Write([]byte(issuer))
	h.Write([]byte(subject))
	return hex.EncodeToString(h.Sum(nil))
}

// load reads a stored certificate. A missing file is reported as fs.ErrNotExist
// so the caller can create one; anything else wrong with it is ErrCorrupt.
func load(path, issuer, subject string) (tls.Certificate, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return tls.Certificate{}, err
		}
		return tls.Certificate{}, fmt.Errorf("certstore: read %s: %w", path, err)
	}
	corrupt := func(why string) error {
		return fmt.Errorf("%w: %s: %s (refusing to replace it, because a new certificate would orphan this user's Mumble registration; restore the file or delete it deliberately)",
			ErrCorrupt, path, why)
	}

	var certPEM, keyPEM []byte
	var owner *pem.Block
	for rest := data; ; {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			break
		}
		switch block.Type {
		case "CERTIFICATE":
			if certPEM != nil {
				return tls.Certificate{}, corrupt("more than one certificate")
			}
			owner = block
			certPEM = pem.EncodeToMemory(&pem.Block{Type: block.Type, Bytes: block.Bytes})
		case "PRIVATE KEY":
			if keyPEM != nil {
				return tls.Certificate{}, corrupt("more than one private key")
			}
			keyPEM = pem.EncodeToMemory(block)
		default:
			return tls.Certificate{}, corrupt("unexpected PEM block " + block.Type)
		}
	}
	if certPEM == nil || keyPEM == nil {
		return tls.Certificate{}, corrupt("certificate or private key missing")
	}
	if owner.Headers[headerIssuer] != strconv.Quote(issuer) || owner.Headers[headerSubject] != strconv.Quote(subject) {
		return tls.Certificate{}, corrupt("the file belongs to a different user")
	}
	cert, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return tls.Certificate{}, corrupt(err.Error())
	}
	return cert, nil
}

// create makes a certificate and stores it, unless another process stored one
// first, in which case that one is returned.
//
// The write is atomic in the strong sense: the file is written and synced under a
// temporary name, then hard-linked into place. A link, unlike a rename, refuses
// to replace an existing file, so two processes creating the same user's
// certificate at once cannot both win -- the loser finds the winner's file and
// uses it. Rename would let the second silently replace the first after the first
// had already been presented to murmur.
func (s *Store) create(path, issuer, subject, commonName string) (tls.Certificate, error) {
	pemBytes, err := generate(issuer, subject, commonName)
	if err != nil {
		return tls.Certificate{}, err
	}

	tmp, err := os.CreateTemp(s.dir, ".tmp-*")
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("certstore: %w", err)
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	// CreateTemp already makes the file 0600; this is belt and braces against
	// a umask-free platform quirk, and documents the intent.
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return tls.Certificate{}, fmt.Errorf("certstore: %w", err)
	}
	if _, err := tmp.Write(pemBytes); err != nil {
		tmp.Close()
		return tls.Certificate{}, fmt.Errorf("certstore: write %s: %w", tmpName, err)
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return tls.Certificate{}, fmt.Errorf("certstore: sync %s: %w", tmpName, err)
	}
	if err := tmp.Close(); err != nil {
		return tls.Certificate{}, fmt.Errorf("certstore: %w", err)
	}

	if err := os.Link(tmpName, path); err != nil {
		if errors.Is(err, fs.ErrExist) {
			// Another process got there first. Its certificate is the one.
			return load(path, issuer, subject)
		}
		return tls.Certificate{}, fmt.Errorf("certstore: store %s: %w", path, err)
	}
	syncDir(s.dir)
	return load(path, issuer, subject)
}

// syncDir makes the new directory entry durable, so a crash right after a
// certificate was first presented cannot lose it. Best effort: not every
// platform can sync a directory, and the file itself is already synced.
func syncDir(dir string) {
	d, err := os.Open(dir)
	if err != nil {
		return
	}
	_ = d.Sync()
	_ = d.Close()
}

// generate makes a self-signed client certificate and returns it with its key as
// PEM.
func generate(issuer, subject, commonName string) ([]byte, error) {
	if commonName == "" {
		commonName = "mumble-neo user"
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("certstore: generate key: %w", err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	if err != nil {
		return nil, fmt.Errorf("certstore: serial: %w", err)
	}
	// Backdated an hour so a server with a slightly slow clock does not see a
	// certificate from the future.
	now := time.Now().Add(-time.Hour)
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: commonName},
		NotBefore:             now,
		NotAfter:              now.Add(Validity),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, fmt.Errorf("certstore: create certificate: %w", err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, fmt.Errorf("certstore: encode key: %w", err)
	}
	out := pem.EncodeToMemory(&pem.Block{
		Type: "CERTIFICATE",
		// Quoted, because a PEM header value cannot hold a newline and has its
		// surrounding whitespace trimmed, and a subject is an arbitrary string.
		Headers: map[string]string{headerIssuer: strconv.Quote(issuer), headerSubject: strconv.Quote(subject)},
		Bytes:   der,
	})
	out = append(out, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})...)
	return out, nil
}
