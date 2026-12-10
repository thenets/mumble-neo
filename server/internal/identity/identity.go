// Package identity implements the client identity scheme: the handshake
// transcript a client signs, signature verification (ECDSA P-256 / SHA-256,
// IEEE P1363 r||s as produced by WebCrypto) and fingerprints.
//
// Transcript and Fingerprint are the wire contract (docs/protocol.md); keep
// them byte-for-byte. testdata/webcrypto_vectors.json holds signatures made
// by real WebCrypto (regenerate with testdata/gen-webcrypto-vectors.mjs) so
// the Go side is pinned to what browsers actually emit.
package identity

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"math/big"
	"net"
	"strconv"
	"strings"

	"github.com/thenets/mumble-neo/server/internal/model"
)

// TranscriptPrefix starts every signed handshake transcript.
const TranscriptPrefix = "mumble-neo/1 auth\x00"

const (
	// ChallengeSize is the length of ServerHello.challenge.
	ChallengeSize = 32
	// ServerIDSize is the length of ServerHello.server_id.
	ServerIDSize = 16
	// SignatureSize is the length of a P1363 P-256 signature (r||s).
	SignatureSize = 64

	// maxSPKISize bounds the input ParsePublicKey looks at. A P-256 SPKI with
	// an uncompressed point is exactly 91 bytes; anything much larger is not
	// one and is not worth handing to an ASN.1 parser.
	maxSPKISize = 256
	// p256SPKISize is the length of the canonical P-256 SPKI WebCrypto exports.
	p256SPKISize = 91
)

// Errors returned by Verify / ParsePublicKey.
var (
	ErrBadKey       = errors.New("identity: public key is not a P-256 SPKI")
	ErrBadSignature = errors.New("identity: signature does not verify")
	// ErrSignatureFormat is a signature that is not 64 bytes of r||s (for
	// example ASN.1/DER). It wraps ErrBadSignature.
	ErrSignatureFormat = errors.New("identity: signature is not 64-byte P1363 r||s")
)

// Transcript builds the bytes a client signs:
//
//	"mumble-neo/1 auth\x00" || uvarint(len(authority)) || authority || challenge || serverID
//
// authority is the host:port the client dialled (the CONNECT :authority),
// normalised by NormalizeAuthority.
func Transcript(authority string, challenge, serverID []byte) []byte {
	b := make([]byte, 0, len(TranscriptPrefix)+binary.MaxVarintLen64+len(authority)+len(challenge)+len(serverID))
	b = append(b, TranscriptPrefix...)
	b = binary.AppendUvarint(b, uint64(len(authority)))
	b = append(b, authority...)
	b = append(b, challenge...)
	return append(b, serverID...)
}

// Fingerprint is the lowercase hex SHA-256 of a DER SubjectPublicKeyInfo.
func Fingerprint(spki []byte) model.Fingerprint {
	sum := sha256.Sum256(spki)
	return model.Fingerprint(hex.EncodeToString(sum[:]))
}

// NormalizeAuthority lowercases the host and adds the default port 443 when
// none is given, so "Example.org" and "example.org:443" compare equal.
// IPv6 literals keep their brackets. A numeric port loses leading zeros.
func NormalizeAuthority(authority string) string {
	host, port, err := net.SplitHostPort(authority)
	if err != nil {
		// No port (or not parseable as host:port): the whole thing is the host.
		host, port = authority, "443"
		if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
			host = host[1 : len(host)-1]
		}
	}
	if port == "" {
		port = "443"
	}
	if n, err := strconv.ParseUint(port, 10, 16); err == nil {
		port = strconv.FormatUint(n, 10)
	}
	return net.JoinHostPort(strings.ToLower(host), port)
}

// ParsePublicKey parses a DER SPKI and checks it is an ECDSA P-256 key in
// the canonical encoding WebCrypto exports (named curve, uncompressed
// point, no trailing bytes). Non-canonical encodings are refused because the
// fingerprint is computed over the bytes: two encodings of one key would
// otherwise be two identities.
func ParsePublicKey(spki []byte) (*ecdsa.PublicKey, error) {
	if len(spki) != p256SPKISize || len(spki) > maxSPKISize {
		return nil, ErrBadKey
	}
	k, err := x509.ParsePKIXPublicKey(spki)
	if err != nil {
		return nil, ErrBadKey
	}
	pub, ok := k.(*ecdsa.PublicKey)
	if !ok || pub.Curve != elliptic.P256() {
		return nil, ErrBadKey
	}
	// x509 already rejects points that are off the curve (it decodes through
	// crypto/ecdh); re-encoding proves the bytes were the canonical form.
	again, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil || !bytes.Equal(again, spki) {
		return nil, ErrBadKey
	}
	return pub, nil
}

// MarshalPublicKey returns the DER SPKI of pub, the bytes a client sends as
// Authenticate.public_key_spki (identical to WebCrypto's exportKey("spki")).
func MarshalPublicKey(pub *ecdsa.PublicKey) ([]byte, error) {
	if pub == nil || pub.Curve != elliptic.P256() {
		return nil, ErrBadKey
	}
	return x509.MarshalPKIXPublicKey(pub)
}

// GenerateKey makes a fresh P-256 identity key.
func GenerateKey() (*ecdsa.PrivateKey, error) {
	return ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
}

// Verify checks a P1363 (r||s, 64 bytes) ECDSA P-256 SHA-256 signature over
// transcript by the key in spki. It deliberately does not use
// ecdsa.VerifyASN1: WebCrypto emits raw r||s, and accepting DER as well
// would give one signature two valid encodings.
//
// The error is ErrBadKey for an unusable key and wraps ErrBadSignature for
// anything wrong with the signature.
func Verify(spki, transcript, signature []byte) error {
	pub, err := ParsePublicKey(spki)
	if err != nil {
		return err
	}
	return VerifyKey(pub, transcript, signature)
}

// VerifyKey is Verify with an already parsed key.
func VerifyKey(pub *ecdsa.PublicKey, transcript, signature []byte) error {
	if len(signature) != SignatureSize {
		return errors.Join(ErrBadSignature, ErrSignatureFormat)
	}
	r := new(big.Int).SetBytes(signature[:32])
	s := new(big.Int).SetBytes(signature[32:])
	digest := sha256.Sum256(transcript)
	// ecdsa.Verify rejects r or s outside [1, n-1].
	if !ecdsa.Verify(pub, digest[:], r, s) {
		return ErrBadSignature
	}
	return nil
}

// SignFunc signs msg with an identity key held elsewhere (the native macOS
// client keeps its key in Swift, in CryptoKit) and returns the 64-byte P1363
// r||s signature of ECDSA P-256 over SHA-256(msg), as SignP1363 does.
type SignFunc func(msg []byte) ([]byte, error)

// KeySigner is the SignFunc of a key in memory.
func KeySigner(key *ecdsa.PrivateKey) SignFunc {
	return func(msg []byte) ([]byte, error) { return SignP1363(key, msg) }
}

// Sign calls f and checks the shape of what it returned: a nil SignFunc or
// a signature that is not 64 bytes is an error (wrapping ErrSignatureFormat
// for the latter), so a broken signer fails here rather than at the server.
func (f SignFunc) Sign(msg []byte) ([]byte, error) {
	if f == nil {
		return nil, errors.New("identity: no signer")
	}
	sig, err := f(msg)
	if err != nil {
		return nil, err
	}
	if len(sig) != SignatureSize {
		return nil, errors.Join(ErrBadSignature, ErrSignatureFormat)
	}
	return sig, nil
}

// SignP1363 signs transcript with key and returns r||s (64 bytes), exactly
// like WebCrypto's ECDSA sign. Used by neoclient and tests.
func SignP1363(key *ecdsa.PrivateKey, transcript []byte) ([]byte, error) {
	if key == nil || key.Curve != elliptic.P256() {
		return nil, ErrBadKey
	}
	digest := sha256.Sum256(transcript)
	r, s, err := ecdsa.Sign(rand.Reader, key, digest[:])
	if err != nil {
		return nil, err
	}
	sig := make([]byte, SignatureSize)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return sig, nil
}
