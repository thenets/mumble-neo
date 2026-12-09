// Ported from Mumble's src/crypto/CryptStateOCB2.cpp
// (https://github.com/mumble-voip/mumble):
// Copyright The Mumble Developers. All rights reserved.
// Used under the BSD 3-Clause licence, whose text is in proto/mumble/LICENSE.

package cryptstate

import "crypto/subtle"

// OCB2 (Rogaway, draft-krovetz-ocb-00) without associated data, over AES-128,
// as upstream CryptStateOCB2::ocb_encrypt / ocb_decrypt. Blocks are 128-bit
// big-endian numbers for the doubling in GF(2^128).

// times2 doubles b in GF(2^128) (upstream S2).
func times2(b *[BlockSize]byte) {
	carry := b[0] >> 7
	for i := 0; i < BlockSize-1; i++ {
		b[i] = b[i]<<1 | b[i+1]>>7
	}
	b[BlockSize-1] = b[BlockSize-1]<<1 ^ carry*0x87
}

// times3 sets b to 3·b (upstream S3).
func times3(b *[BlockSize]byte) {
	d := *b
	times2(&d)
	subtle.XORBytes(b[:], b[:], d[:])
}

// lengthBlock is the block holding the bit length of the final block.
func lengthBlock(n int) [BlockSize]byte {
	var t [BlockSize]byte
	bits := uint64(n) * 8
	for i := 0; i < 8; i++ {
		t[BlockSize-1-i] = byte(bits >> (8 * i))
	}
	return t
}

// ocbEncrypt writes the encryption of plain to dst (same length) and the
// full tag to tag. With fixXEXStar (always, but in tests) a plaintext whose
// second-to-last block is zero in its first 15 bytes gets the low bit of its
// first byte flipped before encryption, so the receiver sees byte 0 = 1;
// without it such a plaintext makes ocbEncrypt return false (upstream's test
// hook for the decrypter's check).
func (c *CryptState) ocbEncrypt(dst, plain []byte, nonce, tag *[BlockSize]byte, fixXEXStar bool) bool {
	var delta, checksum, tmp, pad [BlockSize]byte
	ok := true
	c.block.Encrypt(delta[:], nonce[:])

	for len(plain) > BlockSize {
		// Counter-cryptanalysis of https://eprint.iacr.org/2019/311 section 9:
		// an attack needs the second-to-last block (the last one this loop
		// handles) all zero except its last byte.
		flip := false
		if len(plain)-BlockSize <= BlockSize && allZero(plain[:BlockSize-1]) {
			if fixXEXStar {
				flip = true
			} else {
				ok = false
			}
		}
		times2(&delta)
		subtle.XORBytes(tmp[:], delta[:], plain[:BlockSize])
		if flip {
			tmp[0] ^= 1
		}
		c.block.Encrypt(tmp[:], tmp[:])
		subtle.XORBytes(dst[:BlockSize], delta[:], tmp[:])
		subtle.XORBytes(checksum[:], checksum[:], plain[:BlockSize])
		if flip {
			checksum[0] ^= 1
		}
		plain = plain[BlockSize:]
		dst = dst[BlockSize:]
	}

	n := len(plain)
	times2(&delta)
	tmp = lengthBlock(n)
	subtle.XORBytes(tmp[:], tmp[:], delta[:])
	c.block.Encrypt(pad[:], tmp[:])
	copy(tmp[:], plain)
	copy(tmp[n:], pad[n:])
	subtle.XORBytes(checksum[:], checksum[:], tmp[:])
	subtle.XORBytes(tmp[:], pad[:], tmp[:])
	copy(dst, tmp[:n])

	times3(&delta)
	subtle.XORBytes(tmp[:], delta[:], checksum[:])
	c.block.Encrypt(tag[:], tmp[:])
	return ok
}

// ocbDecrypt writes the decryption of enc to dst (same length) and the full
// expected tag to tag; the caller compares it with the packet's. It returns
// false when the final block has the shape of the XEX* attack (equal to
// delta in its first 15 bytes).
func (c *CryptState) ocbDecrypt(dst, enc []byte, nonce, tag *[BlockSize]byte) bool {
	var delta, checksum, tmp, pad [BlockSize]byte
	ok := true
	c.block.Encrypt(delta[:], nonce[:])

	for len(enc) > BlockSize {
		times2(&delta)
		subtle.XORBytes(tmp[:], delta[:], enc[:BlockSize])
		c.block.Decrypt(tmp[:], tmp[:])
		subtle.XORBytes(dst[:BlockSize], delta[:], tmp[:])
		subtle.XORBytes(checksum[:], checksum[:], dst[:BlockSize])
		enc = enc[BlockSize:]
		dst = dst[BlockSize:]
	}

	n := len(enc)
	times2(&delta)
	tmp = lengthBlock(n)
	subtle.XORBytes(tmp[:], tmp[:], delta[:])
	c.block.Encrypt(pad[:], tmp[:])
	tmp = [BlockSize]byte{}
	copy(tmp[:], enc)
	subtle.XORBytes(tmp[:], tmp[:], pad[:])
	subtle.XORBytes(checksum[:], checksum[:], tmp[:])
	copy(dst, tmp[:n])

	// Counter-cryptanalysis (2019/311 section 9): in an attack the decrypted
	// last block equals delta ^ len(128). Smaller lengths are feasible too, so
	// check the padded block, all of it but the last byte (which the length
	// alone changes).
	if subtle.ConstantTimeCompare(tmp[:BlockSize-1], delta[:BlockSize-1]) == 1 {
		ok = false
	}

	times3(&delta)
	subtle.XORBytes(tmp[:], delta[:], checksum[:])
	c.block.Encrypt(tag[:], tmp[:])
	return ok
}

func allZero(b []byte) bool {
	var acc byte
	for _, x := range b {
		acc |= x
	}
	return acc == 0
}
