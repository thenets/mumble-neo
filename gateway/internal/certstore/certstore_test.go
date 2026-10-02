package certstore

import (
	"bytes"
	"crypto/sha1"
	"crypto/tls"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

const issuer = "https://id.example.com"

// hashOf is the identity murmur sees: the SHA-1 of the certificate's DER.
func hashOf(c tls.Certificate) [20]byte { return sha1.Sum(c.Certificate[0]) }

func mustOpen(t *testing.T, dir string) *Store {
	t.Helper()
	s, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	return s
}

func mustGet(t *testing.T, s *Store, sub, cn string) tls.Certificate {
	t.Helper()
	c, err := s.Get(issuer, sub, cn)
	if err != nil {
		t.Fatalf("Get(%q): %v", sub, err)
	}
	return c
}

// files lists the stored certificates, ignoring nothing: a leftover temporary
// file is a bug too.
func files(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range entries {
		out = append(out, e.Name())
	}
	return out
}

// The property the whole package exists for: a user's certificate survives the
// gateway restarting, because murmur's registration is keyed on its hash.
func TestCertificatePersistsAcrossOpen(t *testing.T) {
	dir := t.TempDir()
	first := mustGet(t, mustOpen(t, dir), "user-1", "alice")

	second := mustGet(t, mustOpen(t, dir), "user-1", "alice")
	if hashOf(first) != hashOf(second) {
		t.Fatal("a reopened store returned a different certificate; the user would lose their registration")
	}

	// A renamed user keeps the same certificate: identity is (issuer, subject).
	renamed := mustGet(t, mustOpen(t, dir), "user-1", "alice-renamed")
	if hashOf(first) != hashOf(renamed) {
		t.Fatal("a change of common name produced a new certificate")
	}
	if cn := renamed.Leaf.Subject.CommonName; cn != "alice" {
		t.Errorf("common name is %q, want the one fixed at creation, %q", cn, "alice")
	}
}

func TestCertificateShape(t *testing.T) {
	c := mustGet(t, mustOpen(t, t.TempDir()), "user-1", "alice")
	leaf := c.Leaf
	if leaf == nil {
		t.Fatal("Leaf is not populated")
	}
	if leaf.Subject.CommonName != "alice" {
		t.Errorf("common name %q, want alice", leaf.Subject.CommonName)
	}
	if got := time.Until(leaf.NotAfter); got < 19*365*24*time.Hour {
		t.Errorf("certificate is valid for only %s more; it must outlive any deployment", got)
	}
	if leaf.NotBefore.After(time.Now()) {
		t.Errorf("certificate is not yet valid (NotBefore %s)", leaf.NotBefore)
	}
	if c.PrivateKey == nil {
		t.Error("no private key; the certificate cannot be presented in a handshake")
	}
}

func TestUsersAreDistinct(t *testing.T) {
	s := mustOpen(t, t.TempDir())
	a := mustGet(t, s, "user-1", "alice")
	b := mustGet(t, s, "user-2", "alice")
	if hashOf(a) == hashOf(b) {
		t.Fatal("two subjects share a certificate")
	}
	other, err := s.Get("https://other.example.com", "user-1", "alice")
	if err != nil {
		t.Fatal(err)
	}
	if hashOf(other) == hashOf(a) {
		t.Fatal("the same subject at two issuers shares a certificate")
	}
}

// The file name must not reveal the subject.
func TestFileNameIsAHash(t *testing.T) {
	dir := t.TempDir()
	mustGet(t, mustOpen(t, dir), "secret-subject", "alice")
	for _, name := range files(t, dir) {
		if strings.Contains(name, "secret-subject") || strings.Contains(name, "alice") {
			t.Errorf("file name %q contains the subject or name", name)
		}
	}
	if n := len(files(t, dir)); n != 1 {
		t.Errorf("%d files in the store, want exactly 1 (a leftover temporary file?): %v", n, files(t, dir))
	}
}

func TestPermissions(t *testing.T) {
	parent := t.TempDir()
	dir := filepath.Join(parent, "certs")
	s := mustOpen(t, dir)
	mustGet(t, s, "user-1", "alice")

	info, err := os.Stat(dir)
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm != 0o700 {
		t.Errorf("directory mode %o, want 700", perm)
	}
	for _, name := range files(t, dir) {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Errorf("%s mode %o, want 600", name, perm)
		}
	}

	// An existing, looser directory is tightened.
	loose := filepath.Join(parent, "loose")
	if err := os.Mkdir(loose, 0o755); err != nil {
		t.Fatal(err)
	}
	mustOpen(t, loose)
	info, err = os.Stat(loose)
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm != 0o700 {
		t.Errorf("existing directory left at %o, want 700", perm)
	}
}

// Two first connections of the same new user, at once, must end up with one
// certificate between them -- both within a process and across two Stores on
// one directory, which is what two gateway processes look like.
func TestConcurrentFirstUseYieldsOneCertificate(t *testing.T) {
	dir := t.TempDir()
	stores := []*Store{mustOpen(t, dir), mustOpen(t, dir)}

	const n = 32
	hashes := make([][20]byte, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			c, err := stores[i%2].Get(issuer, "racer", "racer")
			errs[i] = err
			if err == nil {
				hashes[i] = hashOf(c)
			}
		}(i)
	}
	close(start)
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("Get %d: %v", i, err)
		}
		if hashes[i] != hashes[0] {
			t.Fatalf("Get %d returned a different certificate from Get 0", i)
		}
	}
	if got := files(t, dir); len(got) != 1 {
		t.Errorf("store holds %v, want exactly one file", got)
	}
	// And it is the one on disk, so the next process agrees too.
	if hashOf(mustGet(t, mustOpen(t, dir), "racer", "racer")) != hashes[0] {
		t.Error("the certificate on disk is not the one the racers were given")
	}
}

// A damaged file must be an error, never a quiet replacement: a new certificate
// would orphan the user's registration on every server they use.
func TestCorruptFileIsAnErrorAndIsKept(t *testing.T) {
	cases := map[string]func([]byte) []byte{
		"truncated": func(b []byte) []byte { return b[:len(b)/2] },
		"empty":     func([]byte) []byte { return nil },
		"garbage":   func([]byte) []byte { return []byte("not a certificate\n") },
		"no key": func(b []byte) []byte {
			i := bytes.Index(b, []byte("-----BEGIN PRIVATE KEY"))
			return b[:i]
		},
		"another user's file": func(b []byte) []byte {
			return bytes.Replace(b, []byte(`"victim"`), []byte(`"someone"`), 1)
		},
	}
	for name, damage := range cases {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			mustGet(t, mustOpen(t, dir), "victim", "victim")
			path := filepath.Join(dir, files(t, dir)[0])
			orig, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			damaged := damage(orig)
			if err := os.WriteFile(path, damaged, 0o600); err != nil {
				t.Fatal(err)
			}

			_, err = mustOpen(t, dir).Get(issuer, "victim", "victim")
			if !errors.Is(err, ErrCorrupt) {
				t.Fatalf("Get on a %s file: err = %v, want ErrCorrupt", name, err)
			}
			after, _ := os.ReadFile(path)
			if !bytes.Equal(after, damaged) {
				t.Error("the damaged file was rewritten; it must be left for an operator to restore")
			}
		})
	}
}

func TestRejectsMissingIdentity(t *testing.T) {
	s := mustOpen(t, t.TempDir())
	if _, err := s.Get("", "sub", "x"); err == nil {
		t.Error("empty issuer accepted")
	}
	if _, err := s.Get(issuer, "", "x"); err == nil {
		t.Error("empty subject accepted")
	}
}

// Subjects are arbitrary strings; ones that a PEM header could not hold verbatim
// must still round-trip.
var fileName = regexp.MustCompile(`^[0-9a-f]{64}\.pem$`)

func TestAwkwardSubjectsRoundTrip(t *testing.T) {
	dir := t.TempDir()
	for _, sub := range []string{" padded ", "line\nbreak", "colon: value", "ünïcödé", "../../etc/passwd"} {
		a := mustGet(t, mustOpen(t, dir), sub, "x")
		b := mustGet(t, mustOpen(t, dir), sub, "x")
		if hashOf(a) != hashOf(b) {
			t.Errorf("subject %q did not round-trip", sub)
		}
	}
	for _, name := range files(t, dir) {
		if !fileName.MatchString(name) {
			t.Errorf("unexpected file %q; every file should be <sha256 hex>.pem", name)
		}
	}
}

func TestFileKeyIsUnambiguous(t *testing.T) {
	if fileKey("ab", "c") == fileKey("a", "bc") {
		t.Fatal("fileKey collides when the boundary between issuer and subject moves")
	}
}
