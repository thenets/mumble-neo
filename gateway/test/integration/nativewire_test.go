package integration

// This file is the wire layer of nativeClient, an independent Mumble client used
// by the interop tests.
//
// It deliberately shares nothing with the gateway's own client but the Mumble
// protocol itself. The harness in this package calls internal/mumble "an
// independent Mumble client", and for the control channel it is one -- but it is
// still our code, so a symmetric mistake in the handshake, the crypto state
// machine or the audio framing is invisible to every test that uses it. Those
// are exactly the mistakes that make every test pass and a deployment silent.
//
// So what follows is written from the protocol description and from Mumble's own
// reference behaviour, deliberately with a different structure:
//
//   - varint and protobuf are hand-rolled rather than the generated messages, so
//     a wrong field number or a wrong wire type shows up as a disagreement
//     rather than as a shared mistake.
//   - OCB2 is implemented from the algorithm, with its own nonce bookkeeping, so
//     a bug in internal/mumble/cryptstate cannot hide behind the same bug.
//   - the receiver models AudioOutputSpeech's admission rules, which is what
//     decides whether a desktop Mumble client plays a packet at all.
//
// The oracle is murmur itself: if this client can register, relay audio to the
// server and have audio relayed back, then the two implementations and the
// server agree, which is a much stronger statement than the two agreeing with
// each other.

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/subtle"
	"encoding/binary"
	"fmt"
	"math"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/mumble-neo/gateway/internal/mumble/cryptstate"
)

// Control-channel message types, in the order of Mumble's MUMBLE_ALL_TCP_MESSAGES
// X-macro. The value is the message's index in that list, not a protobuf field
// number, which is the mistake this framing invites.
const (
	nativeTypeVersion        uint16 = 0
	nativeTypeAuthenticate   uint16 = 2
	nativeTypePing           uint16 = 3
	nativeTypeReject         uint16 = 4
	nativeTypeServerSync     uint16 = 5
	nativeTypeChannelState   uint16 = 7
	nativeTypeUserRemove     uint16 = 8
	nativeTypeUserState      uint16 = 9
	nativeTypeTextMessage    uint16 = 11
	nativeTypePermissionDeny uint16 = 12
	nativeTypeCryptSetup     uint16 = 15
	nativeTypeCodecVersion   uint16 = 21
	nativeTypeUserStats      uint16 = 22
)

// UDP packet type prefixes, from MUMBLE_ALL_UDP_MESSAGES. In the 1.5 framing
// every voice datagram -- cleartext ping or encrypted anything -- starts with
// one of these.
const (
	nativeUDPAudio uint8 = 0
	nativeUDPPing  uint8 = 1
)

// Protobuf wire types.
const (
	pbVarint = iota
	pbFixed64
	pbBytes
	pbStartGroup
	pbEndGroup
	pbFixed32
)

// ---------------------------------------------------------------------------
// varint
// ---------------------------------------------------------------------------

// appendVarint writes v as a base-128 varint, little-endian groups, high bit as
// the continuation flag. Protobuf integers and Mumble's message type both use
// this, which is why it is the first thing to get right: a wrong length prefix
// desynchronises the whole control stream.
func appendVarint(dst []byte, v uint64) []byte {
	for v >= 0x80 {
		dst = append(dst, byte(v)|0x80)
		v >>= 7
	}
	return append(dst, byte(v))
}

// consumeVarint reads a varint from the front of b, returning the value and the
// rest.
func consumeVarint(b []byte) (uint64, []byte, error) {
	var v uint64
	for i := 0; i < len(b) && i < 10; i++ {
		v |= uint64(b[i]&0x7f) << (7 * uint(i))
		if b[i]&0x80 == 0 {
			return v, b[i+1:], nil
		}
	}
	return 0, nil, fmt.Errorf("native: malformed varint")
}

// ---------------------------------------------------------------------------
// protobuf
// ---------------------------------------------------------------------------

// pbWriter builds a protobuf message field by field.
//
// The generated types are not used anywhere in this file on purpose: reading a
// field by number off the wire is what a native client effectively does, and
// writing them by number is what the gateway does. Two independent expressions
// of the same field numbers is the property worth having.
type pbWriter struct {
	buf []byte
}

func (w *pbWriter) tag(field, wireType int) {
	w.buf = appendVarint(w.buf, uint64(field)<<3|uint64(wireType))
}

// uint32Field writes a non-zero uint32. Zero is left implicit, which is what
// protobuf's default semantics make equivalent for every field this client sends.
func (w *pbWriter) uint32Field(field int, v uint32) {
	if v == 0 {
		return
	}
	w.tag(field, pbVarint)
	w.buf = appendVarint(w.buf, uint64(v))
}

func (w *pbWriter) uint64Field(field int, v uint64) {
	if v == 0 {
		return
	}
	w.tag(field, pbVarint)
	w.buf = appendVarint(w.buf, v)
}

func (w *pbWriter) boolField(field int, v bool) {
	if !v {
		return
	}
	w.tag(field, pbVarint)
	w.buf = append(w.buf, 1)
}

func (w *pbWriter) int32Field(field int, v int32) {
	if v == 0 {
		return
	}
	w.tag(field, pbVarint)
	w.buf = appendVarint(w.buf, uint64(int64(v)))
}

// floatField writes a non-zero fixed32 float.
func (w *pbWriter) floatField(field int, v float32) {
	if v == 0 {
		return
	}
	w.tag(field, pbFixed32)
	var b [4]byte
	binary.LittleEndian.PutUint32(b[:], math.Float32bits(v))
	w.buf = append(w.buf, b[:]...)
}

// floatList writes a repeated float unconditionally. Unlike the singular fields
// there is no "absent means zero" shortcut for a repeated one, so a zero
// coordinate still has to be written.
func (w *pbWriter) floatList(field int, values []float32) {
	if len(values) == 0 {
		return
	}
	for _, v := range values {
		w.tag(field, pbFixed32)
		var b [4]byte
		binary.LittleEndian.PutUint32(b[:], math.Float32bits(v))
		w.buf = append(w.buf, b[:]...)
	}
}

func (w *pbWriter) stringField(field int, s string) {
	if s == "" {
		return
	}
	w.tag(field, pbBytes)
	w.buf = appendVarint(w.buf, uint64(len(s)))
	w.buf = append(w.buf, s...)
}

func (w *pbWriter) bytesField(field int, b []byte) {
	if len(b) == 0 {
		return
	}
	w.tag(field, pbBytes)
	w.buf = appendVarint(w.buf, uint64(len(b)))
	w.buf = append(w.buf, b...)
}

func (w *pbWriter) result() []byte { return w.buf }

// pbFields is a decoded protobuf message: one entry per field number, holding
// every occurrence of that field in the order they appeared.
//
// Keeping occurrences rather than concatenating them is what makes a repeated
// field readable at all. Protobuf's positional_data is three separate fixed32
// values; concatenating their bytes and reinterpreting would work by accident and
// break the moment a field had a gap.
type pbFields map[int][][]byte

// parsePB decodes a message body into its fields. Unknown fields are kept rather
// than rejected, which is what a client has to do to survive a newer server.
func parsePB(body []byte) (pbFields, error) {
	out := pbFields{}
	for len(body) > 0 {
		tag, rest, err := consumeVarint(body)
		if err != nil {
			return nil, err
		}
		field := int(tag >> 3)
		wire := int(tag & 7)
		body = rest

		var value []byte
		switch wire {
		case pbVarint:
			v, rest, err := consumeVarint(body)
			if err != nil {
				return nil, err
			}
			value = appendVarint(nil, v)
			body = rest
		case pbFixed64:
			if len(body) < 8 {
				return nil, fmt.Errorf("native: truncated fixed64 field %d", field)
			}
			value, body = body[:8], body[8:]
		case pbBytes:
			n, rest, err := consumeVarint(body)
			if err != nil {
				return nil, err
			}
			body = rest
			if uint64(len(body)) < n {
				return nil, fmt.Errorf("native: truncated bytes field %d", field)
			}
			value, body = body[:n], body[n:]
		case pbFixed32:
			if len(body) < 4 {
				return nil, fmt.Errorf("native: truncated fixed32 field %d", field)
			}
			value, body = body[:4], body[4:]
		default:
			return nil, fmt.Errorf("native: unsupported wire type %d in field %d", wire, field)
		}
		out[field] = append(out[field], value)
	}
	return out, nil
}

func (f pbFields) uint(field int) uint64 {
	occurrences := f[field]
	if len(occurrences) == 0 {
		return 0
	}
	v, _, err := consumeVarint(occurrences[0])
	if err != nil {
		return 0
	}
	return v
}

func (f pbFields) uint32(field int) uint32 { return uint32(f.uint(field)) }

func (f pbFields) bool(field int) bool { return f.uint(field) != 0 }

func (f pbFields) string(field int) string {
	occurrences := f[field]
	if len(occurrences) == 0 {
		return ""
	}
	return string(occurrences[0])
}

func (f pbFields) bytes(field int) []byte {
	occurrences := f[field]
	if len(occurrences) == 0 {
		return nil
	}
	return occurrences[0]
}

func (f pbFields) has(field int) bool { return len(f[field]) > 0 }

// floats flattens a repeated fixed32 field.
func (f pbFields) floats(field int) []float32 {
	out := make([]float32, 0, len(f[field]))
	for _, occurrence := range f[field] {
		if len(occurrence) < 4 {
			continue
		}
		out = append(out, math.Float32frombits(binary.LittleEndian.Uint32(occurrence[:4])))
	}
	return out
}

// float reads a single fixed32 field as a float, which is how protobuf encodes
// one and how the volume adjustment arrives.
func (f pbFields) float(field int) float32 {
	v := f.floats(field)
	if len(v) == 0 {
		return 0
	}
	return v[0]
}

// ---------------------------------------------------------------------------
// OCB2
// ---------------------------------------------------------------------------

const (
	// nativeBlockSize is AES's block size, which OCB2 is defined over.
	nativeBlockSize = 16
	// nativeNonceSize is the full nonce; only its first byte crosses the wire.
	nativeNonceSize = 16
	// nativeTagBytes is the truncated tag Mumble puts in the datagram header.
	nativeTagBytes = 3
	// nativeOverhead is the header cost: one nonce byte plus the tag.
	nativeOverhead = 1 + nativeTagBytes
)

// nativeOCB2 is AES-128 in OCB2 mode with Mumble's packet framing.
//
// The datagram layout is
//
//	byte 0     low byte of our nonce counter
//	bytes 1-3  the first three bytes of the 16-byte authentication tag
//	bytes 4-   ciphertext of the packet
//
// and only the low byte of the nonce is transmitted, so the receiver has to
// reconstruct the rest from its own counter. That is the entire loss and
// reordering detection mechanism, and it is why the two counters have to be kept
// in step by every packet, pings included.
type nativeOCB2 struct {
	block cipher.Block

	// cryptMu guards the decrypt direction. A CryptSetup resync replaces the nonce
	// while the read loop may be decrypting with it, so the two have to move together
	// or the loop spends its time decrypting under a nonce that is being overwritten.
	// The encrypt direction is untouched by a resync and stays unguarded.
	cryptMu sync.Mutex

	encryptIV [nativeNonceSize]byte
	decryptIV [nativeNonceSize]byte

	// history records the counter's second byte for every low byte accepted, so a
	// repeated nonce can be told from a lost one.
	history     [256]byte
	haveHistory bool

	// Atomic because a test reads them for a log line while the voice reader is still
	// counting, and the integration suite runs under the race detector.
	good, late, lost atomic.Uint32
}

// newNativeOCB2 builds the state from CryptSetup material.
//
// The field names are Mumble's and they read backwards relative to their use: the
// server calls the nonce it encrypts with server_nonce, so that is what we
// decrypt with, and client_nonce is what we encrypt with.
func newNativeOCB2(key, encryptIV, decryptIV []byte) (*nativeOCB2, error) {
	if len(key) != nativeBlockSize || len(encryptIV) != nativeNonceSize || len(decryptIV) != nativeNonceSize {
		return nil, fmt.Errorf("native: crypt material has the wrong sizes")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	s := &nativeOCB2{block: block}
	copy(s.encryptIV[:], encryptIV)
	copy(s.decryptIV[:], decryptIV)
	return s, nil
}

// nativeDouble is multiplication by two in GF(2^128) with the reduction
// polynomial x^128 + x^7 + x^2 + x + 1, which is the 0x87 the low byte
// accumulates into.
//
// Blocks are handled as big-endian byte strings, so the carry out of the top bit
// is the whole of the modular reduction.
func nativeDouble(b []byte) {
	carry := b[0] >> 7
	for i := 0; i < nativeBlockSize-1; i++ {
		b[i] = b[i]<<1 | b[i+1]>>7
	}
	b[nativeBlockSize-1] = b[nativeBlockSize-1]<<1 ^ carry*0x87
}

// nativeTriple is delta XOR 2*delta: the one step of OCB2's offset sequence that
// is not a plain doubling, and the one that produces the tag's mask.
func nativeTriple(delta []byte) []byte {
	out := make([]byte, nativeBlockSize)
	copy(out, delta)
	nativeDouble(out)
	for i := range out {
		out[i] ^= delta[i]
	}
	return out
}

func nativeXor(dst, a, b []byte) {
	for i := range dst {
		dst[i] = a[i] ^ b[i]
	}
}

// ocb2Encrypt is OCB2 as specified in Rogaway's 1997 draft, in the exact shape
// Mumble uses: no associated data, a 16-byte nonce and a 16-byte tag truncated
// to three bytes on the wire.
func ocb2Encrypt(block cipher.Block, nonce, plain []byte, tagOut []byte) []byte {
	delta := make([]byte, nativeBlockSize)
	block.Encrypt(delta, nonce)

	checksum := make([]byte, nativeBlockSize)
	ciphertext := make([]byte, len(plain))

	// The blocks are walked with an index rather than by re-slicing. Re-slicing the
	// output would leave the returned slice pointing at the tail of the buffer, and
	// the result would be a packet containing only the last block's worth of
	// ciphertext -- which the receiver rejects as a tag mismatch, with nothing in
	// the failure to say why.
	for offset := 0; len(plain)-offset > nativeBlockSize; offset += nativeBlockSize {
		nativeDouble(delta)

		// The XEX* attack of eprint 2019/311 works when the second-to-last block is
		// all zero except its last byte. Mumble flips a bit in that case, which
		// changes the audio by an inaudible amount and makes the attack pointless.
		// Skipping this is not merely less safe: the receiver detects the condition
		// and drops the packet outright, so digital silence would stop being
		// transmissible.
		flip := false
		if len(plain)-offset-nativeBlockSize <= nativeBlockSize {
			var sum byte
			for _, b := range plain[offset : offset+nativeBlockSize-1] {
				sum |= b
			}
			flip = sum == 0
		}

		tmp := make([]byte, nativeBlockSize)
		nativeXor(tmp, delta, plain[offset:offset+nativeBlockSize])
		if flip {
			tmp[0] ^= 1
		}
		block.Encrypt(tmp, tmp)
		nativeXor(ciphertext[offset:offset+nativeBlockSize], delta, tmp)
		nativeXor(checksum, checksum, plain[offset:offset+nativeBlockSize])
		if flip {
			checksum[0] ^= 1
		}
	}

	// Final block: the tail of the plaintext padded with the end of a mask that
	// encodes the length, which is what binds the packet length to the tag.
	tail := len(plain) - (len(plain)/nativeBlockSize)*nativeBlockSize
	if tail == 0 {
		tail = nativeBlockSize
	}
	nativeDouble(delta)
	lenBlock := make([]byte, nativeBlockSize)
	lenBlock[nativeBlockSize-1] = byte(tail * 8)
	tmp := make([]byte, nativeBlockSize)
	nativeXor(tmp, lenBlock, delta)

	pad := make([]byte, nativeBlockSize)
	block.Encrypt(pad, tmp)

	last := make([]byte, nativeBlockSize)
	copy(last, plain[len(plain)-tail:])
	copy(last[tail:], pad[tail:])

	nativeXor(checksum, checksum, last)
	nativeXor(last, pad, last)
	copy(ciphertext[len(plain)-tail:], last)

	delta = nativeTriple(delta)
	nativeXor(last, delta, checksum)
	block.Encrypt(tagOut, last)
	return ciphertext
}

// ocb2Decrypt is the inverse of ocb2Encrypt. It reports the full tag and whether
// the packet has the shape of an XEX* attack, which a receiver refuses to play.
func ocb2Decrypt(block cipher.Block, nonce, ciphertext []byte) (plain, tag []byte, ok bool) {
	delta := make([]byte, nativeBlockSize)
	block.Encrypt(delta, nonce)

	checksum := make([]byte, nativeBlockSize)
	plain = make([]byte, len(ciphertext))

	// Indexed rather than re-sliced, for the same reason the encryptor is: the
	// returned slice has to be the whole buffer, not what is left of it.
	for offset := 0; len(ciphertext)-offset > nativeBlockSize; offset += nativeBlockSize {
		nativeDouble(delta)
		tmp := make([]byte, nativeBlockSize)
		nativeXor(tmp, delta, ciphertext[offset:offset+nativeBlockSize])
		block.Decrypt(tmp, tmp)
		nativeXor(plain[offset:offset+nativeBlockSize], delta, tmp)
		nativeXor(checksum, checksum, plain[offset:offset+nativeBlockSize])
	}

	tail := len(ciphertext) - (len(ciphertext)/nativeBlockSize)*nativeBlockSize
	if tail == 0 {
		tail = nativeBlockSize
	}
	nativeDouble(delta)
	lenBlock := make([]byte, nativeBlockSize)
	lenBlock[nativeBlockSize-1] = byte(tail * 8)
	tmp := make([]byte, nativeBlockSize)
	nativeXor(tmp, lenBlock, delta)
	pad := make([]byte, nativeBlockSize)
	block.Encrypt(pad, tmp)

	last := make([]byte, nativeBlockSize)
	copy(last, ciphertext[len(ciphertext)-tail:])
	nativeXor(last, last, pad)
	nativeXor(checksum, checksum, last)
	copy(plain[len(plain)-tail:], last)

	// The attack leaves the decrypted final block equal to delta with only the
	// length byte touched, so a packet whose plaintext looks like that is refused.
	// The comparison is over all but the last byte, because the length genuinely
	// lives there: for a whole final block the plaintext is delta with the length
	// byte replaced, and requiring all sixteen to match would refuse every packet
	// whose length is not zero.
	ok = true
	attack := true
	for i := 0; i < nativeBlockSize-1; i++ {
		if last[i] != delta[i] {
			attack = false
			break
		}
	}
	if attack {
		ok = false
	}

	delta = nativeTriple(delta)
	nativeXor(last, delta, checksum)
	tag = make([]byte, nativeBlockSize)
	block.Encrypt(tag, last)
	return plain, tag, ok
}

// encryptNonce returns the nonce currently being encrypted with, which is what a
// CryptSetup reply has to carry so the server can realign its decrypt side.
func (s *nativeOCB2) encryptNonce() []byte {
	out := make([]byte, nativeNonceSize)
	copy(out, s.encryptIV[:])
	return out
}

// setDecryptNonce adopts a new decrypt nonce, as a CryptSetup resync answer requires.
//
// The replay history has to be forgotten with it: it records the second byte of every
// nonce accepted under the old one, and keeping it would reject the first packet of
// the new counter as a replay.
func (s *nativeOCB2) setDecryptNonce(nonce []byte) error {
	s.cryptMu.Lock()
	defer s.cryptMu.Unlock()

	if len(nonce) != nativeNonceSize {
		return fmt.Errorf("native: decrypt nonce must be %d bytes, got %d", nativeNonceSize, len(nonce))
	}
	copy(s.decryptIV[:], nonce)
	s.history = [256]byte{}
	s.haveHistory = false
	return nil
}

// encryptPacket produces one datagram and advances the sending nonce.
func (s *nativeOCB2) encryptPacket(plain []byte) []byte {
	for i := 0; i < nativeNonceSize; i++ {
		s.encryptIV[i]++
		if s.encryptIV[i] != 0 {
			break
		}
	}

	tag := make([]byte, nativeBlockSize)
	ciphertext := ocb2Encrypt(s.block, s.encryptIV[:], plain, tag)

	out := make([]byte, 0, nativeOverhead+len(ciphertext))
	out = append(out, s.encryptIV[0])
	out = append(out, tag[:nativeTagBytes]...)
	out = append(out, ciphertext...)
	return out
}

// decryptPacket authenticates and decrypts one datagram.
func (s *nativeOCB2) decryptPacket(pkt []byte) ([]byte, error) {
	s.cryptMu.Lock()
	defer s.cryptMu.Unlock()

	if len(pkt) < nativeOverhead {
		return nil, fmt.Errorf("native: datagram of %d bytes has no header", len(pkt))
	}

	saved := s.decryptIV
	nonceByte := pkt[0]
	tag := pkt[1:nativeOverhead]
	body := pkt[nativeOverhead:]

	if err := s.stepDecryptNonce(nonceByte); err != nil {
		s.decryptIV = saved
		return nil, err
	}

	plain, full, ok := ocb2Decrypt(s.block, s.decryptIV[:], body)
	if !ok {
		s.decryptIV = saved
		return nil, fmt.Errorf("native: packet looks like an XEX* attack for nonce %02x", nonceByte)
	}
	if subtle.ConstantTimeCompare(tag, full[:nativeTagBytes]) != 1 {
		s.decryptIV = saved
		return nil, fmt.Errorf("native: tag mismatch for nonce %02x: wire %x computed %x", nonceByte, tag, full[:nativeTagBytes])
	}

	if s.haveHistory && s.history[s.decryptIV[0]] == s.decryptIV[1] {
		s.decryptIV = saved
		return nil, fmt.Errorf("native: replayed nonce %02x", nonceByte)
	}

	s.history[s.decryptIV[0]] = s.decryptIV[1]
	s.haveHistory = true
	s.good.Add(1)
	return plain, nil
}

// stepDecryptNonce moves the receiving nonce to whatever the packet's single
// nonce byte implies.
//
// An in-order packet is always one ahead. Anything else is loss (a forward gap),
// reordering (a small backward move) or nonsense, and guessing wrong here is not
// a dropped packet: the counter is then wrong for every subsequent packet too, so
// one bad guess silences the whole stream. The bounds below are the same
// generous ones Mumble uses: 30 bytes of reordering and half the counter space of
// loss.
func (s *nativeOCB2) stepDecryptNonce(nonceByte byte) error {
	current := s.decryptIV[0]

	if byte(current+1) == nonceByte {
		if nonceByte < current {
			s.bumpDecryptTail(+1)
		}
		s.decryptIV[0] = nonceByte
		return nil
	}

	diff := int(nonceByte) - int(current)
	if diff > 128 {
		diff -= 256
	} else if diff < -128 {
		diff += 256
	}

	switch {
	case diff == 0:
		return fmt.Errorf("native: nonce %02x repeated", nonceByte)

	case diff < 0 && -diff <= 30:
		// Late packet, no wraparound.
		s.late.Add(1)
		s.decryptIV[0] = nonceByte

	case diff < 0:
		// Late packet from before the counter wrapped.
		s.late.Add(1)
		s.decryptIV[0] = nonceByte
		s.bumpDecryptTail(-1)

	case diff > 0:
		// Loss, with or without a wraparound.
		s.lost.Add(uint32(diff - 1))
		s.decryptIV[0] = nonceByte
		if nonceByte < current {
			s.bumpDecryptTail(+1)
		}

	default:
		return fmt.Errorf("native: nonce %02x is %d bytes from %02x", nonceByte, diff, current)
	}
	return nil
}

// bumpDecryptTail adds (or subtracts) one to the nonce from byte 1, propagating
// carry or borrow. Only ever called when the low byte has just wrapped, which is
// why it starts at byte 1.
func (s *nativeOCB2) bumpDecryptTail(by int) {
	if by > 0 {
		for i := 1; i < nativeNonceSize; i++ {
			s.decryptIV[i]++
			if s.decryptIV[i] != 0 {
				return
			}
		}
		return
	}
	for i := 1; i < nativeNonceSize; i++ {
		s.decryptIV[i]--
		if s.decryptIV[i] != 0xFF {
			return
		}
	}
}

// TestIndependentOCB2AgreesWithTheShippedOne cross-checks this file's OCB2 against
// internal/mumble/cryptstate.
//
// This is the one place where the independence is deliberately given up, and it is
// worth being explicit about why. An independent implementation is only useful if it
// is right, and "right" for a cipher means byte-identical to the one the server
// accepts. Two independent implementations that both talk to murmur successfully --
// this one in the interop tests, the shipped one in the rest of the suite -- are
// strong evidence for both. A third test that they agree with each other adds
// nothing to that evidence on its own, but it localises a failure: if the interop
// tests stop decrypting packets, this says whether the independent code or the
// shipped code moved.
//
// It caught two bugs in this file while it was being written, both of which produced
// packets that were silently the wrong length rather than loudly wrong.
func TestIndependentOCB2AgreesWithTheShippedOne(t *testing.T) {
	var key [nativeBlockSize]byte
	var nonce [nativeNonceSize]byte
	for _, fill := range [][]byte{key[:], nonce[:]} {
		if _, err := rand.Read(fill); err != nil {
			t.Fatalf("read random material: %v", err)
		}
	}

	// One nonce for both directions, so the two counters start in step and each side
	// can decrypt what the other produced. Mumble uses different nonces per direction;
	// there is nothing about the cipher that depends on that.
	mine, err := newNativeOCB2(key[:], nonce[:], nonce[:])
	if err != nil {
		t.Fatalf("newNativeOCB2: %v", err)
	}
	shipped, err := cryptstate.NewWithKey(key[:], nonce[:], nonce[:])
	if err != nil {
		t.Fatalf("cryptstate.NewWithKey: %v", err)
	}

	// Sizes either side of every block boundary, because the loop and the final-block
	// paths only differ there.
	for _, size := range []int{1, 12, 15, 16, 17, 31, 32, 33, 60, 200} {
		plain := make([]byte, size)
		if _, err := rand.Read(plain); err != nil {
			t.Fatalf("read plaintext: %v", err)
		}

		minePacket := mine.encryptPacket(plain)
		shippedPacket := make([]byte, size+4)
		if err := shipped.Encrypt(shippedPacket, plain); err != nil {
			t.Fatalf("size %d: shipped encrypt: %v", size, err)
		}
		if !bytes.Equal(minePacket, shippedPacket) {
			t.Errorf("size %d: encrypt disagrees\n  independent %x\n  shipped     %x",
				size, minePacket, shippedPacket)
		}

		back := make([]byte, size)
		n, err := shipped.Decrypt(back, minePacket)
		if err != nil {
			t.Errorf("size %d: the shipped implementation cannot decrypt this file's packet: %v", size, err)
			continue
		}
		if !bytes.Equal(back[:n], plain) {
			t.Errorf("size %d: the shipped implementation decrypted this file's packet to different bytes", size)
		}
	}
}
