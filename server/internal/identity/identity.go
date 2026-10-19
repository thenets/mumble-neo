// Package identity implements the client identity scheme: the handshake
// transcript a client signs, signature verification (ECDSA P-256 / SHA-256,
// IEEE P1363 r||s as produced by WebCrypto) and fingerprints.
//
// Wave 1 (agent 4: identity/ neoclient/ voiceprobe/ netimpair/) owns this
// file. Transcript and Fingerprint are already real because their bytes are
// the wire contract (docs/protocol.md); keep them byte-for-byte.
package identity

import (
	"crypto/ecdsa"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"

	"github.com/mumble-neo/server/internal/model"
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
)

// Errors returned by Verify / ParsePublicKey.
var (
	ErrBadKey        = errors.New("identity: public key is not a P-256 SPKI")
	ErrBadSignature  = errors.New("identity: signature does not verify")
	ErrUnimplemented = errors.New("identity: unimplemented (Wave 1)")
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
// IPv6 literals keep their brackets.
func NormalizeAuthority(authority string) string {
	panic("identity.NormalizeAuthority: unimplemented (Wave 1)")
}

// ParsePublicKey parses a DER SPKI and checks it is an ECDSA P-256 key.
func ParsePublicKey(spki []byte) (*ecdsa.PublicKey, error) {
	return nil, ErrUnimplemented
}

// Verify checks a P1363 (r||s, 64 bytes) ECDSA P-256 SHA-256 signature over
// transcript by the key in spki. It must not use ecdsa.VerifyASN1: split r
// and s and use ecdsa.Verify.
func Verify(spki, transcript, signature []byte) error {
	return ErrUnimplemented
}

// SignP1363 signs transcript with key and returns r||s (64 bytes), exactly
// like WebCrypto's ECDSA sign. Used by neoclient and tests.
func SignP1363(key *ecdsa.PrivateKey, transcript []byte) ([]byte, error) {
	return nil, ErrUnimplemented
}
