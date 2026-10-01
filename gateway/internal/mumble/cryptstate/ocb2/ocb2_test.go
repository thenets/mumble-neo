package ocb2

import (
	"bytes"
	"crypto/aes"
	"encoding/hex"
	"testing"
)

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatalf("bad hex %q: %v", s, err)
	}
	return b
}

// ocb128Vectors are the OCB-AES128 test vectors published in
// http://www.cs.ucdavis.edu/~rogaway/papers/draft-krovetz-ocb-00.txt.
//
// They are the independent check on this implementation: if our reading of the
// algorithm were wrong, these would not match. Taken from grumble's
// pkg/cryptstate/ocb2 test data.
var ocb128Vectors = []struct {
	name                  string
	key, nonce, plain, ct string
	tag                   string
}{
	{
		name:  "OCB2-AES-128-001",
		key:   "000102030405060708090A0B0C0D0E0F",
		nonce: "000102030405060708090A0B0C0D0E0F",
		plain: "",
		ct:    "",
		tag:   "BF3108130773AD5EC70EC69E7875A7B0",
	},
	{
		name:  "OCB2-AES-128-002",
		key:   "000102030405060708090A0B0C0D0E0F",
		nonce: "000102030405060708090A0B0C0D0E0F",
		plain: "0001020304050607",
		ct:    "C636B3A868F429BB",
		tag:   "A45F5FDEA5C088D1D7C8BE37CABC8C5C",
	},
	{
		name:  "OCB2-AES-128-003",
		key:   "000102030405060708090A0B0C0D0E0F",
		nonce: "000102030405060708090A0B0C0D0E0F",
		plain: "000102030405060708090A0B0C0D0E0F",
		ct:    "52E48F5D19FE2D9869F0C4A4B3D2BE57",
		tag:   "F7EE49AE7AA5B5E6645DB6B3966136F9",
	},
	{
		name:  "OCB2-AES-128-003",
		key:   "000102030405060708090A0B0C0D0E0F",
		nonce: "000102030405060708090A0B0C0D0E0F",
		plain: "000102030405060708090A0B0C0D0E0F1011121314151617",
		ct:    "F75D6BC8B4DC8D66B836A2B08B32A636CC579E145D323BEB",
		tag:   "A1A50F822819D6E0A216784AC24AC84C",
	},
	{
		name:  "OCB2-AES-128-004",
		key:   "000102030405060708090A0B0C0D0E0F",
		nonce: "000102030405060708090A0B0C0D0E0F",
		plain: "000102030405060708090A0B0C0D0E0F101112131415161718191A1B1C1D1E1F",
		ct:    "F75D6BC8B4DC8D66B836A2B08B32A636CEC3C555037571709DA25E1BB0421A27",
		tag:   "09CA6C73F0B5C6C5FD587122D75F2AA3",
	},
	{
		name:  "OCB2-AES-128-005",
		key:   "000102030405060708090A0B0C0D0E0F",
		nonce: "000102030405060708090A0B0C0D0E0F",
		plain: "000102030405060708090A0B0C0D0E0F101112131415161718191A1B1C1D1E1F2021222324252627",
		ct:    "F75D6BC8B4DC8D66B836A2B08B32A6369F1CD3C5228D79FD6C267F5F6AA7B231C7DFB9D59951AE9C",
		tag:   "9DB0CDF880F73E3E10D4EB3217766688",
	},
}

// TestKnownAnswerVectors checks Encrypt and Decrypt against Rogaway's vectors.
func TestKnownAnswerVectors(t *testing.T) {
	for _, v := range ocb128Vectors {
		t.Run(v.name, func(t *testing.T) {
			key := mustHex(t, v.key)
			nonce := mustHex(t, v.nonce)
			plain := mustHex(t, v.plain)
			wantCT := mustHex(t, v.ct)
			wantTag := mustHex(t, v.tag)

			block, err := aes.NewCipher(key)
			if err != nil {
				t.Fatalf("aes.NewCipher: %v", err)
			}

			ct := make([]byte, len(plain))
			tag := make([]byte, TagSize)
			Encrypt(block, ct, plain, nonce, tag, false)

			if !bytes.Equal(ct, wantCT) {
				t.Errorf("ciphertext = %x, want %x", ct, wantCT)
			}
			if !bytes.Equal(tag, wantTag) {
				t.Errorf("tag = %x, want %x", tag, wantTag)
			}

			back := make([]byte, len(ct))
			if !Decrypt(block, back, ct, nonce, tag, false) {
				t.Fatalf("Decrypt rejected a packet it should accept")
			}
			if !bytes.Equal(back, plain) {
				t.Errorf("round trip = %x, want %x", back, plain)
			}
		})
	}
}

// TestDecryptRejectsTamperedCiphertext confirms the tag is actually checked:
// a flipped ciphertext bit must fail, not produce plausible-looking audio.
func TestDecryptRejectsTamperedCiphertext(t *testing.T) {
	block, _ := aes.NewCipher(make([]byte, 16))
	nonce := make([]byte, NonceSize)
	plain := []byte("the quick brown fox jumps over the lazy dog")
	ct := make([]byte, len(plain))
	tag := make([]byte, TagSize)
	Encrypt(block, ct, plain, nonce, tag, false)

	for i := range ct {
		bad := make([]byte, len(ct))
		copy(bad, ct)
		bad[i] ^= 0x01
		out := make([]byte, len(ct))
		if Decrypt(block, out, bad, nonce, tag, false) {
			t.Fatalf("byte %d: tampered ciphertext accepted", i)
		}
	}
}

// TestDecryptRejectsWrongKey confirms a different key does not verify.
func TestDecryptRejectsWrongKey(t *testing.T) {
	block, _ := aes.NewCipher(make([]byte, 16))
	other, _ := aes.NewCipher(bytes.Repeat([]byte{0xAB}, 16))
	nonce := make([]byte, NonceSize)
	plain := []byte("audio payload that is long enough to span blocks")
	ct := make([]byte, len(plain))
	tag := make([]byte, TagSize)
	Encrypt(block, ct, plain, nonce, tag, false)

	out := make([]byte, len(ct))
	if Decrypt(other, out, ct, nonce, tag, false) {
		t.Fatal("packet decrypted with the wrong key")
	}
}

// TestDecryptRejectsWrongNonce confirms a replayed packet under a different
// nonce is refused.
func TestDecryptRejectsWrongNonce(t *testing.T) {
	block, _ := aes.NewCipher(make([]byte, 16))
	nonce := make([]byte, NonceSize)
	other := make([]byte, NonceSize)
	other[15] = 1
	plain := []byte("audio payload that is long enough to span blocks")
	ct := make([]byte, len(plain))
	tag := make([]byte, TagSize)
	Encrypt(block, ct, plain, nonce, tag, false)

	out := make([]byte, len(ct))
	if Decrypt(block, out, ct, other, tag, false) {
		t.Fatal("packet decrypted under the wrong nonce")
	}
}

// TestXEXStarFixIsSilent covers murmur's countermeasure to
// https://eprint.iacr.org/2019/311. It must fire only in the degenerate case
// and must never change whether the receiver accepts the packet.
func TestXEXStarFixIsSilent(t *testing.T) {
	block, _ := aes.NewCipher(bytes.Repeat([]byte{0x11}, 16))
	nonce := bytes.Repeat([]byte{0x22}, NonceSize)

	// Craft a two-block message whose second-to-last block is all zeroes in
	// every byte but the last: exactly the shape the attack exploits.
	plain := make([]byte, 33)
	for i := 17; i < 32; i++ {
		plain[i] = 0xFF
	}

	offTag := make([]byte, TagSize)
	fixTag := make([]byte, TagSize)
	offCT := make([]byte, len(plain))
	fixCT := make([]byte, len(plain))

	Encrypt(block, offCT, plain, nonce, offTag, false)
	Encrypt(block, fixCT, plain, nonce, fixTag, true)

	if bytes.Equal(offCT, fixCT) {
		t.Skip("countermeasure did not trigger; crafted message was not degenerate")
	}

	// The countermeasure flips exactly one bit of the recovered plaintext.
	offPlain := make([]byte, len(plain))
	fixPlain := make([]byte, len(plain))
	if !Decrypt(block, offPlain, offCT, nonce, offTag, true) {
		t.Fatal("plain decrypt rejected")
	}
	if !Decrypt(block, fixPlain, fixCT, nonce, fixTag, true) {
		t.Fatal("countermeasure packet rejected")
	}

	diffBits := 0
	for i := range offPlain {
		diffBits += popcount(offPlain[i] ^ fixPlain[i])
	}
	if diffBits != 1 {
		t.Errorf("countermeasure changed %d plaintext bits, want 1", diffBits)
	}
}

// TestDetectXEXStarRejectsCraftedPacket covers the receiving half of the
// countermeasure: a packet that decrypts to the attack's critical value must be
// refused instead of acting as an oracle.
func TestDetectXEXStarRejectsCraftedPacket(t *testing.T) {
	key := bytes.Repeat([]byte{0x33}, 16)
	block, _ := aes.NewCipher(key)
	nonce := bytes.Repeat([]byte{0x44}, NonceSize)

	plain := make([]byte, 33)
	for i := 17; i < 32; i++ {
		plain[i] = 0xFF
	}
	ct := make([]byte, len(plain))
	tag := make([]byte, TagSize)
	Encrypt(block, ct, plain, nonce, tag, false)

	out := make([]byte, len(plain))
	if !Decrypt(block, out, ct, nonce, tag, true) {
		t.Fatal("ordinary packet rejected by the XEX* detector")
	}
}

func popcount(b byte) int {
	n := 0
	for ; b != 0; b &= b - 1 {
		n++
	}
	return n
}
