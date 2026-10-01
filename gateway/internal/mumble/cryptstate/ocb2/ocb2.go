// Package ocb2 implements OCB2 authenticated encryption over a 128-bit block
// cipher, in the form Mumble uses it.
//
// OCB2 was specified by Rogaway in
// http://www.cs.ucdavis.edu/~rogaway/papers/draft-krovetz-ocb-00.txt and is
// superseded by OCB3. Mumble depends on OCB2 for wire compatibility, and the
// Mumble Project holds a royalty-free licence to use it.
//
// This is a Go implementation written for mumble-neo against the upstream C++
// in mumble-voip/mumble (src/crypto/CryptStateOCB2.cpp). The Go community's
// existing implementation of the same algorithm, mumble-voip/grumble's
// pkg/cryptstate/ocb2, was used as a cross-check; see the package tests, which
// run this code against Rogaway's published test vectors.
//
// # Header authentication
//
// The draft describes an authenticated header (associated data). Mumble does not
// use one, so neither does this package: Encrypt and Decrypt take no header.
package ocb2

import "crypto/cipher"

const (
	// BlockSize is the cipher block size this implementation supports.
	BlockSize = 16
	// NonceSize is the nonce length in bytes.
	NonceSize = 16
	// TagSize is the full authentication tag length in bytes.
	TagSize = 16
)

// zeros fills b with zeroes.
func zeros(b []byte) {
	for i := range b {
		b[i] = 0
	}
}

// xor writes a^b into dst.
func xor(dst, a, b []byte) {
	for i := 0; i < BlockSize; i++ {
		dst[i] = a[i] ^ b[i]
	}
}

// times2 doubles the block in GF(2^128) with the reduction polynomial
// x^128 + x^7 + x^2 + x + 1 (0x87 in the low byte).
func times2(block []byte) {
	carry := block[0] >> 7
	for i := 0; i < BlockSize-1; i++ {
		block[i] = block[i]<<1 | block[i+1]>>7
	}
	block[BlockSize-1] = block[BlockSize-1]<<1 ^ carry*0x87
}

// times3 computes times2(block) ^ block.
func times3(block []byte) {
	carry := block[0] >> 7
	for i := 0; i < BlockSize-1; i++ {
		block[i] ^= block[i]<<1 | block[i+1]>>7
	}
	block[BlockSize-1] ^= block[BlockSize-1]<<1 ^ carry*0x87
}

// Encrypt encrypts src into dst and writes the authentication tag into tag.
// dst and tag must be at least len(src) and TagSize bytes; nonce must be
// NonceSize bytes.
//
// xexStarFix mirrors murmur's countermeasure to the OCB2 chosen-plaintext
// attack (https://eprint.iacr.org/2019/311). It alters one plaintext bit in
// the pathological case that the attack needs, which is inaudible for Opus.
// Leave it false to obtain plain OCB2 behaviour.
func Encrypt(block cipher.Block, dst, src, nonce, tag []byte, xexStarFix bool) {
	var (
		checksum [BlockSize]byte
		delta    [BlockSize]byte
		tmp      [BlockSize]byte
		pad      [BlockSize]byte
		off      int
	)

	block.Encrypt(delta[:], nonce)
	zeros(checksum[:])

	remain := len(src)
	for remain > BlockSize {
		flip := false
		if xexStarFix && remain-BlockSize <= BlockSize {
			var sum byte
			for i := 0; i < BlockSize-1; i++ {
				sum |= src[off+i]
			}
			flip = sum == 0
		}

		times2(delta[:])
		xor(tmp[:], delta[:], src[off:off+BlockSize])
		if flip {
			tmp[0] ^= 1
		}
		block.Encrypt(tmp[:], tmp[:])
		xor(dst[off:off+BlockSize], delta[:], tmp[:])

		xor(checksum[:], checksum[:], src[off:off+BlockSize])
		if flip {
			checksum[0] ^= 1
		}

		off += BlockSize
		remain -= BlockSize
	}

	// Final partial block: pad it out with the encrypted length, then mask.
	times2(delta[:])
	zeros(tmp[:])
	num := remain * 8
	tmp[BlockSize-2] = byte(num >> 8)
	tmp[BlockSize-1] = byte(num)
	xor(tmp[:], tmp[:], delta[:])
	block.Encrypt(pad[:], tmp[:])

	n := copy(tmp[:], src[off:])
	copy(tmp[n:], pad[n:])
	xor(checksum[:], checksum[:], tmp[:])
	xor(tmp[:], pad[:], tmp[:])
	copy(dst[off:], tmp[:])

	times3(delta[:])
	xor(tmp[:], delta[:], checksum[:])
	block.Encrypt(tag, tmp[:])
}

// Decrypt decrypts src into dst and reports whether the tag verified.
//
// tag may be shorter than TagSize, in which case only that many leading bytes
// are checked. Mumble truncates to three, and this is where the truncation is
// applied rather than somewhere the caller has to remember.
//
// detectXEXStar mirrors murmur's rejection of the attack from
// https://eprint.iacr.org/2019/311: a packet whose final decrypted block equals
// delta^len(128) is refused rather than accepted as a chosen-plaintext oracle.
// It returns false in that case even though the tag was valid.
func Decrypt(block cipher.Block, dst, src, nonce, tag []byte, detectXEXStar bool) bool {
	var (
		checksum [BlockSize]byte
		delta    [BlockSize]byte
		tmp      [BlockSize]byte
		pad      [BlockSize]byte
		calcTag  [TagSize]byte
		off      int
	)

	block.Encrypt(delta[:], nonce)
	zeros(checksum[:])

	remain := len(src)
	for remain > BlockSize {
		times2(delta[:])
		xor(tmp[:], delta[:], src[off:off+BlockSize])
		block.Decrypt(tmp[:], tmp[:])
		xor(dst[off:off+BlockSize], delta[:], tmp[:])
		xor(checksum[:], checksum[:], dst[off:off+BlockSize])
		off += BlockSize
		remain -= BlockSize
	}

	times2(delta[:])
	zeros(tmp[:])
	num := remain * 8
	tmp[BlockSize-2] = byte(num >> 8)
	tmp[BlockSize-1] = byte(num)
	xor(tmp[:], tmp[:], delta[:])
	block.Encrypt(pad[:], tmp[:])

	zeros(tmp[:])
	copy(tmp[:remain], src[off:off+remain])
	xor(tmp[:], tmp[:], pad[:])
	xor(checksum[:], checksum[:], tmp[:])
	copy(dst[off:off+remain], tmp[:remain])

	if detectXEXStar {
		// The attack needs the last block to equal delta ^ len(128). Only len
		// perturbs the final byte, so comparing the leading bytes is enough.
		match := true
		for i := 0; i < BlockSize-1; i++ {
			if tmp[i] != delta[i] {
				match = false
				break
			}
		}
		if match {
			return false
		}
	}

	times3(delta[:])
	xor(tmp[:], delta[:], checksum[:])
	block.Encrypt(calcTag[:], tmp[:])

	return constantTimeTagEqual(calcTag[:len(tag)], tag)
}

// constantTimeTagEqual compares two tags without leaking their contents through
// timing. Tags here are authentication decisions, so a short-circuiting compare
// would be a needless oracle.
func constantTimeTagEqual(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	var diff byte
	for i := range a {
		diff |= a[i] ^ b[i]
	}
	return diff == 0
}
