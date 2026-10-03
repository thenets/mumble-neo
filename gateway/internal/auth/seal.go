package auth

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// A sealer turns a plaintext into a cookie value that is both encrypted and
// authenticated, and back.
//
// The session cookie carries an email address and group memberships, which is
// nobody's business but the user's and the gateway's, so it is encrypted
// (AES-256-GCM), not merely signed. It is then also MACed (HMAC-SHA256) under
// a separate key. GCM already authenticates, so the MAC is belt and braces:
// it means a forged cookie is rejected by a plain constant-time compare before
// any decryption runs, and that a GCM nonce collision (random 96-bit nonces,
// so astronomically unlikely at our volumes) would still not let anyone forge
// one. Both keys come from SessionKey through HKDF with distinct labels, and
// every label includes the cookie's name, so an mn_oidc value can never be
// replayed as an mn_session value or vice versa.
//
// Wire format: base64url(version || nonce || ciphertext+tag) "." base64url(mac)
// where mac = HMAC(macKey, name "." body). Expiry lives inside the plaintext,
// because a cookie's Max-Age is advice to the browser, not a check we can
// rely on.
type sealer struct {
	name   string
	aead   cipher.AEAD
	macKey []byte
}

const sealVersion = 1

func newSealer(key []byte, name string) (*sealer, error) {
	encKey, err := hkdf.Key(sha256.New, key, nil, "mumble-neo cookie enc "+name, 32)
	if err != nil {
		return nil, err
	}
	macKey, err := hkdf.Key(sha256.New, key, nil, "mumble-neo cookie mac "+name, 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(encKey)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &sealer{name: name, aead: aead, macKey: macKey}, nil
}

func (s *sealer) mac(body []byte) []byte {
	m := hmac.New(sha256.New, s.macKey)
	m.Write([]byte(s.name))
	m.Write([]byte{'.'})
	m.Write(body)
	return m.Sum(nil)
}

func (s *sealer) seal(plain []byte) string {
	nonce := make([]byte, s.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		panic("auth: no randomness: " + err.Error())
	}
	body := append([]byte{sealVersion}, nonce...)
	body = s.aead.Seal(body, nonce, plain, []byte(s.name))
	return base64.RawURLEncoding.EncodeToString(body) + "." +
		base64.RawURLEncoding.EncodeToString(s.mac(body))
}

var errBadCookie = errors.New("auth: cookie is malformed or was not issued by this gateway")

func (s *sealer) open(value string) ([]byte, error) {
	b64body, b64mac, ok := strings.Cut(value, ".")
	if !ok {
		return nil, errBadCookie
	}
	body, err1 := base64.RawURLEncoding.DecodeString(b64body)
	tag, err2 := base64.RawURLEncoding.DecodeString(b64mac)
	if err1 != nil || err2 != nil || !hmac.Equal(tag, s.mac(body)) {
		return nil, errBadCookie
	}
	ns := s.aead.NonceSize()
	if len(body) < 1+ns || body[0] != sealVersion {
		return nil, errBadCookie
	}
	plain, err := s.aead.Open(nil, body[1:1+ns], body[1+ns:], []byte(s.name))
	if err != nil {
		return nil, errBadCookie
	}
	return plain, nil
}

// maxSessionPlaintext bounds the serialised Identity so the cookie stays
// under browsers' 4096-byte limit (name, value and attributes together). The
// sealed value is 4/3 * (29 + plaintext) + 44 bytes; 2700 bytes of JSON makes
// about 3.7KB, leaving room for the name and attributes.
const maxSessionPlaintext = 2700

// maxDisplayName is where a display name is clipped if, with every group
// already dropped, the identity still does not fit.
const maxDisplayName = 64

// encodeIdentity serialises id for the session cookie, shrinking it to fit if
// it has to. Groups go first, and from the end of the (sorted) list, so the
// outcome is deterministic: the same user always loses the same groups. This
// fails closed in the sense that matters: a dropped group only ever costs the
// user an ACL grant, never gives them one. Each drop is logged so an operator
// with hundreds of groups finds out why #some-group does not work.
func (a *Authenticator) encodeIdentity(id *Identity) ([]byte, error) {
	plain, err := json.Marshal(id)
	if err != nil || len(plain) <= maxSessionPlaintext {
		return plain, err
	}
	all := id.Groups
	// Largest k such that the first k groups fit.
	lo, hi := 0, len(all)
	for lo < hi {
		mid := (lo + hi + 1) / 2
		id.Groups = all[:mid]
		if b, _ := json.Marshal(id); len(b) <= maxSessionPlaintext {
			lo = mid
		} else {
			hi = mid - 1
		}
	}
	id.Groups = all[:lo]
	if lo == 0 {
		id.Groups = nil
	}
	if lo < len(all) {
		a.log.Warn("auth: too many groups to fit in the session cookie; dropped some",
			"user", id.Username, "kept", lo, "dropped", all[lo:])
	}
	if plain, _ = json.Marshal(id); len(plain) <= maxSessionPlaintext {
		return plain, nil
	}
	if r := []rune(id.DisplayName); len(r) > maxDisplayName {
		id.DisplayName = string(r[:maxDisplayName])
	}
	if plain, _ = json.Marshal(id); len(plain) <= maxSessionPlaintext {
		return plain, nil
	}
	return nil, fmt.Errorf("identity for %q is %d bytes even without groups (max %d)", id.Subject, len(plain), maxSessionPlaintext)
}

// usernameFrom picks the Mumble username: the configured claim, else the local
// part of the email address, else the subject. The subject always exists, so
// a username always does; it is just less friendly.
func usernameFrom(claims map[string]any, claim, sub string) string {
	if u := stringClaim(claims, claim); u != "" {
		return u
	}
	if e := stringClaim(claims, "email"); e != "" {
		if i := strings.LastIndexByte(e, '@'); i > 0 {
			return e[:i]
		}
	}
	return sub
}

// stringClaim returns a claim if it is a non-blank string.
func stringClaim(claims map[string]any, name string) string {
	s, _ := claims[name].(string)
	return strings.TrimSpace(s)
}

// groupsFrom accepts the shapes providers actually emit: an array of strings
// (Pocket ID), a single string (some providers when there is one group), or
// nothing. Non-string elements are skipped rather than failing the sign-in.
// The result is sorted and deduplicated so truncation is deterministic.
func groupsFrom(v any) []string {
	var out []string
	switch g := v.(type) {
	case string:
		out = append(out, g)
	case []any:
		for _, e := range g {
			if s, ok := e.(string); ok {
				out = append(out, s)
			}
		}
	case []string:
		out = append(out, g...)
	}
	seen := map[string]bool{}
	clean := out[:0]
	for _, s := range out {
		s = strings.TrimSpace(s)
		if s != "" && !seen[s] {
			seen[s] = true
			clean = append(clean, s)
		}
	}
	if len(clean) == 0 {
		return nil
	}
	sort.Strings(clean)
	return clean
}

// LoadOrCreateKey reads a 32+ byte key from path, creating it (0600) if absent.
//
// A new key is 32 random bytes written as hex, so an operator can read it,
// copy it, or replace it with one from their secret store; whatever the file
// holds (surrounding whitespace trimmed) is the key. Creation is atomic (write
// a temp file, then link it into place, which fails if another process got
// there first), so two gateways starting at once on a shared volume agree on
// one key instead of signing each other's users out.
func LoadOrCreateKey(path string) ([]byte, error) {
	if key, err := readKey(path); err == nil || !errors.Is(err, os.ErrNotExist) {
		return key, err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("auth: creating key directory: %w", err)
	}
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return nil, err
	}
	tmp, err := os.CreateTemp(dir, ".session.key-*")
	if err != nil {
		return nil, fmt.Errorf("auth: creating session key: %w", err)
	}
	defer os.Remove(tmp.Name())
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return nil, err
	}
	if _, err := fmt.Fprintf(tmp, "%x\n", raw); err != nil {
		tmp.Close()
		return nil, err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return nil, err
	}
	if err := tmp.Close(); err != nil {
		return nil, err
	}
	if err := os.Link(tmp.Name(), path); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, fmt.Errorf("auth: installing session key: %w", err)
	}
	return readKey(path)
}

func readKey(path string) ([]byte, error) {
	// The key forges sessions: anyone who can read it can sign in as anyone. An
	// operator-provisioned file with group or other permission is refused rather
	// than tightened, because tightening would hide that it may already have
	// been read -- and a key that leaked has to be rotated, not just chmod'ed.
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("auth: session key %s is not a regular file", path)
	}
	if perm := info.Mode().Perm(); perm&0o077 != 0 {
		return nil, fmt.Errorf("auth: session key %s is readable by other users (mode %#o); "+
			"if it may have been read, delete it to rotate (every user signs in again), "+
			"otherwise run: chmod 600 %s", path, perm, path)
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	b = bytes.TrimSpace(b)
	if len(b) < MinSessionKeyLen {
		return nil, fmt.Errorf("auth: session key %s is %d bytes, need at least %d", path, len(b), MinSessionKeyLen)
	}
	return b, nil
}
