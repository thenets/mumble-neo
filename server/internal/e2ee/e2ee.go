// Package e2ee implements the end-to-end audio encryption scheme of
// docs/e2ee.md: the signed agreement key a client announces in
// Authenticate, the pairwise wrap keys, sender key wrapping, frame keys and
// frame sealing, and the replay window.
//
// The server uses only VerifyAgreementKey (it checks the announcement at the
// handshake and publishes it). Everything else is here so the Go test client
// (neoclient) and the integration suite can speak the scheme, and so the Go
// and TypeScript implementations are pinned to the same bytes by
// testdata/vectors.json. The server never holds a sender key.
package e2ee

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"math"

	"github.com/thenets/mumble-neo/server/internal/identity"
)

// Domain separation labels (docs/e2ee.md sections 2 and 3). Each ends in a
// NUL so no label is a prefix of another's input.
const (
	KeyTranscriptPrefix = "mumble-neo/1 e2ee-key\x00"
	WrapInfoPrefix      = "mumble-neo/1 e2ee wrap\x00"
	FrameInfoPrefix     = "mumble-neo/1 e2ee frame\x00"
	SenderKeyAADPrefix  = "mumble-neo/1 e2ee sender-key\x00"
)

// Sizes.
const (
	// DHPublicSize is an uncompressed P-256 point: 0x04 || X || Y.
	DHPublicSize = 65
	// SenderKeySize is the length of a sender key.
	SenderKeySize = 32
	// NonceSize is AES-GCM's nonce length.
	NonceSize = 12
	// TagSize is AES-GCM's tag length.
	TagSize = 16
	// WrappedSize is a wrapped sender key: nonce || ciphertext || tag.
	WrappedSize = NonceSize + SenderKeySize + TagSize
	// BodyHeaderSize is key_id u32 || counter u32 in front of a frame's ciphertext.
	BodyHeaderSize = 8
	// MinBody is the smallest frame body: the header and the tag of an empty payload.
	MinBody = BodyHeaderSize + TagSize
	// PositionSize is a sealed position: three float32 and a tag.
	PositionSize = 12 + TagSize
	// ReplayWindow is how far below the highest accepted counter a frame may still arrive.
	ReplayWindow = 256
)

// Streams (docs/e2ee.md section 2.3).
const (
	StreamNormal     uint8 = 0
	StreamLoopback   uint8 = 31
	StreamShareAudio uint8 = 32
)

// ValidStream reports whether s may be distributed: 0..30 or the share
// audio stream (loopback keys never leave the client).
func ValidStream(s uint32) bool { return s <= 30 || s == uint32(StreamShareAudio) }

// Nonce domains: the audio and the position of one frame share a counter.
const (
	domainAudio    = 0
	domainPosition = 1
)

// Errors.
var (
	ErrBadDHKey     = errors.New("e2ee: agreement key is not an uncompressed P-256 point")
	ErrAuth         = errors.New("e2ee: authentication failed")
	ErrShortBody    = errors.New("e2ee: frame body too short")
	ErrReplay       = errors.New("e2ee: replayed or too old frame")
	ErrBadWrapped   = errors.New("e2ee: wrapped key has the wrong size")
	ErrCounterSpent = errors.New("e2ee: frame counter exhausted")
)

// KeyTranscript is what the identity key signs to announce an agreement key:
//
//	"mumble-neo/1 e2ee-key\x00" || server_id(16) || SHA-256(identity SPKI)(32) || dh_public(65)
func KeyTranscript(serverID, identitySPKI, dhPublic []byte) []byte {
	fp := sha256.Sum256(identitySPKI)
	b := make([]byte, 0, len(KeyTranscriptPrefix)+len(serverID)+len(fp)+len(dhPublic))
	b = append(b, KeyTranscriptPrefix...)
	b = append(b, serverID...)
	b = append(b, fp[:]...)
	return append(b, dhPublic...)
}

// ParseDHPublic checks that b is an uncompressed P-256 point on the curve.
func ParseDHPublic(b []byte) (*ecdh.PublicKey, error) {
	if len(b) != DHPublicSize || b[0] != 0x04 {
		return nil, ErrBadDHKey
	}
	k, err := ecdh.P256().NewPublicKey(b)
	if err != nil {
		return nil, ErrBadDHKey
	}
	return k, nil
}

// VerifyAgreementKey checks an announcement: dhPublic is a valid point and
// signature (P1363) is identitySPKI's signature over KeyTranscript.
func VerifyAgreementKey(identitySPKI, serverID, dhPublic, signature []byte) error {
	if _, err := ParseDHPublic(dhPublic); err != nil {
		return err
	}
	return identity.Verify(identitySPKI, KeyTranscript(serverID, identitySPKI, dhPublic), signature)
}

// WrapKey derives W(sender→recipient) from this side's private agreement
// key and the other side's public one. senderPub and recipientPub are the
// two public keys in that order (one of them is mine's public key).
func WrapKey(mine *ecdh.PrivateKey, peer *ecdh.PublicKey, senderPub, recipientPub []byte) ([]byte, error) {
	z, err := mine.ECDH(peer)
	if err != nil {
		return nil, err
	}
	info := make([]byte, 0, len(WrapInfoPrefix)+2*DHPublicSize)
	info = append(info, WrapInfoPrefix...)
	info = append(info, senderPub...)
	info = append(info, recipientPub...)
	return hkdf.Key(sha256.New, z, nil, string(info), 32)
}

// SenderKeyAAD is the additional data of a wrapped sender key.
func SenderKeyAAD(sender, recipient uint32, stream uint8, keyID uint32) []byte {
	b := make([]byte, 0, len(SenderKeyAADPrefix)+13)
	b = append(b, SenderKeyAADPrefix...)
	b = binary.BigEndian.AppendUint32(b, sender)
	b = binary.BigEndian.AppendUint32(b, recipient)
	b = append(b, stream)
	return binary.BigEndian.AppendUint32(b, keyID)
}

func gcm(key []byte) (cipher.AEAD, error) {
	blk, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(blk)
}

// Wrap encrypts a sender key for one recipient with W(sender→recipient) and
// the given 12-byte nonce (random in production).
func Wrap(wrapKey, nonce, senderKey []byte, sender, recipient uint32, stream uint8, keyID uint32) ([]byte, error) {
	if len(nonce) != NonceSize || len(senderKey) != SenderKeySize {
		return nil, errors.New("e2ee: bad nonce or sender key size")
	}
	a, err := gcm(wrapKey)
	if err != nil {
		return nil, err
	}
	out := append([]byte(nil), nonce...)
	return a.Seal(out, nonce, senderKey, SenderKeyAAD(sender, recipient, stream, keyID)), nil
}

// Unwrap is Wrap's inverse; ErrAuth when anything was tampered with.
func Unwrap(wrapKey, wrapped []byte, sender, recipient uint32, stream uint8, keyID uint32) ([]byte, error) {
	if len(wrapped) != WrappedSize {
		return nil, ErrBadWrapped
	}
	a, err := gcm(wrapKey)
	if err != nil {
		return nil, err
	}
	sk, err := a.Open(nil, wrapped[:NonceSize], wrapped[NonceSize:], SenderKeyAAD(sender, recipient, stream, keyID))
	if err != nil {
		return nil, ErrAuth
	}
	return sk, nil
}

// FrameKey derives the AES-256-GCM frame key of one sender key.
func FrameKey(senderKey []byte, sender uint32, stream uint8, keyID uint32) ([]byte, error) {
	info := make([]byte, 0, len(FrameInfoPrefix)+9)
	info = append(info, FrameInfoPrefix...)
	info = binary.BigEndian.AppendUint32(info, sender)
	info = append(info, stream)
	info = binary.BigEndian.AppendUint32(info, keyID)
	return hkdf.Key(sha256.New, senderKey, nil, string(info), 32)
}

// FrameNonce is u8 domain || 0x000000 || u32 key_id || u32 counter.
func FrameNonce(domain uint8, keyID, counter uint32) []byte {
	n := make([]byte, NonceSize)
	n[0] = domain
	binary.BigEndian.PutUint32(n[4:], keyID)
	binary.BigEndian.PutUint32(n[8:], counter)
	return n
}

// FrameAAD is u8 (type<<4 | T) || u32 sender || u16 seq || u32 key_id || u32 counter.
func FrameAAD(typ uint8, terminator bool, sender uint32, seq uint16, keyID, counter uint32) []byte {
	h := typ << 4
	if terminator {
		h |= 1
	}
	b := make([]byte, 0, 15)
	b = append(b, h)
	b = binary.BigEndian.AppendUint32(b, sender)
	b = binary.BigEndian.AppendUint16(b, seq)
	b = binary.BigEndian.AppendUint32(b, keyID)
	return binary.BigEndian.AppendUint32(b, counter)
}

// Frame is the clear side of one frame.
type Frame struct {
	Type       uint8 // wire.TypeVoice or wire.TypeShareAudio
	Terminator bool
	Sender     uint32
	Seq        uint16
	KeyID      uint32
	Counter    uint32
	Opus       []byte
	// Pos, when non-nil, is sealed next to the body.
	Pos *[3]float32
}

// Seal encrypts f under frameKey: the body (key id, counter, ciphertext)
// and, when f.Pos is set, the sealed position.
func Seal(frameKey []byte, f Frame) (body, pos []byte, err error) {
	a, err := gcm(frameKey)
	if err != nil {
		return nil, nil, err
	}
	aad := FrameAAD(f.Type, f.Terminator, f.Sender, f.Seq, f.KeyID, f.Counter)
	body = make([]byte, BodyHeaderSize, BodyHeaderSize+len(f.Opus)+TagSize)
	binary.BigEndian.PutUint32(body, f.KeyID)
	binary.BigEndian.PutUint32(body[4:], f.Counter)
	body = a.Seal(body, FrameNonce(domainAudio, f.KeyID, f.Counter), f.Opus, aad)
	if f.Pos != nil {
		var p [12]byte
		for i, v := range f.Pos {
			binary.LittleEndian.PutUint32(p[4*i:], math.Float32bits(v))
		}
		pos = a.Seal(nil, FrameNonce(domainPosition, f.KeyID, f.Counter), p[:], aad)
	}
	return body, pos, nil
}

// BodyKey reads the key id and counter in front of a body.
func BodyKey(body []byte) (keyID, counter uint32, err error) {
	if len(body) < MinBody {
		return 0, 0, ErrShortBody
	}
	return binary.BigEndian.Uint32(body), binary.BigEndian.Uint32(body[4:]), nil
}

// Open decrypts a body (and a sealed position, if pos is non-nil) received
// from sender. It returns the frame with Opus and Pos filled in.
func Open(frameKey []byte, typ uint8, terminator bool, sender uint32, seq uint16, body, pos []byte) (Frame, error) {
	keyID, counter, err := BodyKey(body)
	if err != nil {
		return Frame{}, err
	}
	a, err := gcm(frameKey)
	if err != nil {
		return Frame{}, err
	}
	aad := FrameAAD(typ, terminator, sender, seq, keyID, counter)
	opus, err := a.Open(nil, FrameNonce(domainAudio, keyID, counter), body[BodyHeaderSize:], aad)
	if err != nil {
		return Frame{}, ErrAuth
	}
	f := Frame{Type: typ, Terminator: terminator, Sender: sender, Seq: seq, KeyID: keyID, Counter: counter, Opus: opus}
	if pos != nil {
		p, err := a.Open(nil, FrameNonce(domainPosition, keyID, counter), pos, aad)
		if err != nil || len(p) != 12 {
			return Frame{}, ErrAuth
		}
		var v [3]float32
		for i := range v {
			v[i] = math.Float32frombits(binary.LittleEndian.Uint32(p[4*i:]))
		}
		f.Pos = &v
	}
	return f, nil
}

// Replay is one key's replay window: the highest counter accepted and a
// bitmap of the ReplayWindow counters below it.
type Replay struct {
	have bool
	max  uint32
	bits [ReplayWindow / 64]uint64
}

// Check reports whether counter may be accepted (not seen, not too old).
// It changes nothing: call Accept once the frame authenticated.
func (r *Replay) Check(counter uint32) bool {
	if !r.have || counter > r.max {
		return true
	}
	d := r.max - counter
	if d >= ReplayWindow {
		return false
	}
	return r.bits[d/64]&(1<<(d%64)) == 0
}

// Accept records counter (after Check said yes and the frame authenticated).
func (r *Replay) Accept(counter uint32) {
	if !r.have {
		r.have, r.max = true, counter
		r.bits = [ReplayWindow / 64]uint64{1}
		return
	}
	if counter > r.max {
		shift := counter - r.max
		r.shift(shift)
		r.max = counter
		r.bits[0] |= 1
		return
	}
	d := r.max - counter
	if d < ReplayWindow {
		r.bits[d/64] |= 1 << (d % 64)
	}
}

// shift moves the bitmap n places towards older counters.
func (r *Replay) shift(n uint32) {
	if n >= ReplayWindow {
		r.bits = [ReplayWindow / 64]uint64{}
		return
	}
	words, bitsN := int(n/64), n%64
	var out [ReplayWindow / 64]uint64
	for i := len(r.bits) - 1; i >= 0; i-- {
		src := i - words
		if src < 0 {
			continue
		}
		v := r.bits[src] << bitsN
		if bitsN != 0 && src > 0 {
			v |= r.bits[src-1] >> (64 - bitsN)
		}
		out[i] = v
	}
	r.bits = out
}
