// Ported from Mumble's src/tests/TestCrypt/TestCrypt.cpp
// (https://github.com/mumble-voip/mumble):
// Copyright The Mumble Developers. All rights reserved.
// Used under the BSD 3-Clause licence, whose text is in proto/mumble/LICENSE.

package cryptstate

import (
	"bytes"
	"encoding/hex"
	"errors"
	"strings"
	"testing"
)

// The tests below port upstream src/tests/TestCrypt/TestCrypt.cpp one to one
// (testvectors, authcrypt, xexstarAttack, ivrecovery, reverserecovery,
// tamper), plus the OCB2-AES128 vectors of draft-krovetz-ocb-00 that
// Grumble's ocb2 tests carry.

var (
	key0to15 = mustHex("000102030405060708090a0b0c0d0e0f")
	nonceFF  = mustHex("ffeeddccbbaa99887766554433221100")
)

func mustHex(s string) []byte {
	b, err := hex.DecodeString(strings.ReplaceAll(s, " ", ""))
	if err != nil {
		panic(err)
	}
	return b
}

func block(b []byte) *[BlockSize]byte { return (*[BlockSize]byte)(b) }

func newState(t *testing.T, key, eiv, div []byte) *CryptState {
	t.Helper()
	c := new(CryptState)
	if err := c.SetKey(key, eiv, div); err != nil {
		t.Fatal(err)
	}
	return c
}

// TestOCBVectors: draft-krovetz-ocb-00 OCB2-AES-128 vectors (no header);
// the 0-byte and 40-byte ones are upstream's testvectors().
func TestOCBVectors(t *testing.T) {
	vectors := []struct{ plain, cipher, tag string }{
		{"", "", "BF3108130773AD5EC70EC69E7875A7B0"},
		{"0001020304050607", "C636B3A868F429BB", "A45F5FDEA5C088D1D7C8BE37CABC8C5C"},
		{"000102030405060708090A0B0C0D0E0F", "52E48F5D19FE2D9869F0C4A4B3D2BE57", "F7EE49AE7AA5B5E6645DB6B3966136F9"},
		{"000102030405060708090A0B0C0D0E0F1011121314151617",
			"F75D6BC8B4DC8D66B836A2B08B32A636CC579E145D323BEB", "A1A50F822819D6E0A216784AC24AC84C"},
		{"000102030405060708090A0B0C0D0E0F101112131415161718191A1B1C1D1E1F",
			"F75D6BC8B4DC8D66B836A2B08B32A636CEC3C555037571709DA25E1BB0421A27", "09CA6C73F0B5C6C5FD587122D75F2AA3"},
		{"000102030405060708090A0B0C0D0E0F101112131415161718191A1B1C1D1E1F2021222324252627",
			"F75D6BC8B4DC8D66B836A2B08B32A6369F1CD3C5228D79FD6C267F5F6AA7B231C7DFB9D59951AE9C", "9DB0CDF880F73E3E10D4EB3217766688"},
	}
	c := newState(t, key0to15, key0to15, key0to15)
	for _, v := range vectors {
		plain, want, wantTag := mustHex(v.plain), mustHex(v.cipher), mustHex(v.tag)
		got := make([]byte, len(plain))
		var tag [BlockSize]byte
		if !c.ocbEncrypt(got, plain, block(key0to15), &tag, true) {
			t.Fatalf("%d bytes: encrypt reported failure", len(plain))
		}
		if !bytes.Equal(got, want) || !bytes.Equal(tag[:], wantTag) {
			t.Fatalf("%d bytes: got %x tag %x, want %x tag %x", len(plain), got, tag, want, wantTag)
		}
		dec := make([]byte, len(want))
		var dtag [BlockSize]byte
		if !c.ocbDecrypt(dec, want, block(key0to15), &dtag) || dtag != tag || !bytes.Equal(dec, plain) {
			t.Fatalf("%d bytes: decrypt got %x tag %x", len(plain), dec, dtag)
		}
	}
}

func TestTimes2Times3(t *testing.T) {
	in := mustHex("80ffffffffffffffffffffffffffff fe")
	b := *block(in)
	times2(&b)
	if want := mustHex("01ffffffffffffffffffffffffffff7b"); !bytes.Equal(b[:], want) {
		t.Fatalf("times2 = %x, want %x", b, want)
	}
	b = *block(in)
	times3(&b)
	if want := mustHex("81000000000000000000000000000085"); !bytes.Equal(b[:], want) {
		t.Fatalf("times3 = %x, want %x", b, want)
	}
}

// TestAuthCrypt is upstream authcrypt(): every length 0-127 round trips.
func TestAuthCrypt(t *testing.T) {
	for n := 0; n < 128; n++ {
		c := newState(t, key0to15, nonceFF, nonceFF)
		src := make([]byte, n)
		for i := range src {
			src[i] = byte(i + 1)
		}
		enc := make([]byte, n)
		dec := make([]byte, n)
		var etag, dtag [BlockSize]byte
		if !c.ocbEncrypt(enc, src, block(nonceFF), &etag, true) {
			t.Fatalf("len %d: encrypt failed", n)
		}
		if !c.ocbDecrypt(dec, enc, block(nonceFF), &dtag) {
			t.Fatalf("len %d: decrypt failed", n)
		}
		if etag != dtag || !bytes.Equal(src, dec) {
			t.Fatalf("len %d: round trip mismatch", n)
		}
	}
}

// TestXEXStarAttack is upstream xexstarAttack(): the forgery of
// https://eprint.iacr.org/2019/311 section 4.1 is detected on both sides,
// and the encrypter's fix changes byte 0 instead of failing.
func TestXEXStarAttack(t *testing.T) {
	c := newState(t, key0to15, nonceFF, nonceFF)
	src := make([]byte, 2*BlockSize)
	src[BlockSize-1] = BlockSize * 8 // first block: len(second block)
	for i := BlockSize; i < 2*BlockSize; i++ {
		src[i] = 42
	}
	enc := make([]byte, 2*BlockSize)
	dec := make([]byte, 2*BlockSize)
	var etag, dtag [BlockSize]byte

	failedEncrypt := !c.ocbEncrypt(enc, src, block(nonceFF), &etag, false)

	// The attack.
	enc[BlockSize-1] ^= BlockSize * 8
	for i := 0; i < BlockSize; i++ {
		etag[i] = src[BlockSize+i] ^ enc[BlockSize+i]
	}
	failedDecrypt := !c.ocbDecrypt(dec[:BlockSize], enc[:BlockSize], block(nonceFF), &dtag)
	if etag != dtag {
		t.Fatalf("forged tag %x != computed %x: attack not reproduced", etag, dtag)
	}
	if !failedEncrypt || !failedDecrypt {
		t.Fatalf("attack not detected: encrypt %v decrypt %v", failedEncrypt, failedDecrypt)
	}

	if !c.ocbEncrypt(enc, src, block(nonceFF), &etag, true) {
		t.Fatal("encrypt with the fix failed")
	}
	if !c.ocbDecrypt(dec, enc, block(nonceFF), &dtag) {
		t.Fatal("decrypt of fixed packet failed")
	}
	if etag != dtag {
		t.Fatal("tags differ after the fix")
	}
	if src[0] != 0 || dec[0] != 1 {
		t.Fatalf("src[0]=%d dec[0]=%d, want 0 and 1", src[0], dec[0])
	}
}

// pair returns an encrypter and a matching decrypter, the encrypter's IV
// forced to 0x55..., as upstream's ivrecovery and reverserecovery.
func pair(t *testing.T) (enc, dec *CryptState) {
	t.Helper()
	enc, err := New()
	if err != nil {
		t.Fatal(err)
	}
	if err := enc.SetEncryptIV(bytes.Repeat([]byte{0x55}, BlockSize)); err != nil {
		t.Fatal(err)
	}
	dec = newState(t, enc.Key(), enc.DecryptIV(), enc.EncryptIV())
	return enc, dec
}

var secret = []byte("abcdefghi\x00")

// TestIVRecovery is upstream ivrecovery().
func TestIVRecovery(t *testing.T) {
	enc, dec := pair(t)
	crypted := enc.Encrypt(nil, secret)
	got, err := dec.Decrypt(nil, crypted)
	if err != nil || !bytes.Equal(got, secret) {
		t.Fatalf("decrypt = %q, %v", got, err)
	}
	if _, err := dec.Decrypt(nil, crypted); err == nil {
		t.Fatal("accepted the same IV twice")
	}

	// Recover from lost packets.
	for range 16 {
		crypted = enc.Encrypt(nil, secret)
	}
	if _, err := dec.Decrypt(nil, crypted); err != nil {
		t.Fatalf("after 15 lost: %v", err)
	}

	// Wraparound.
	for i := range 128 {
		dec.Lost = 0
		for range 15 {
			crypted = enc.Encrypt(nil, secret)
		}
		if _, err := dec.Decrypt(nil, crypted); err != nil {
			t.Fatalf("round %d: %v", i, err)
		}
		if dec.Lost != 14 {
			t.Fatalf("round %d: lost = %d, want 14", i, dec.Lost)
		}
	}
	if !bytes.Equal(enc.EncryptIV(), dec.DecryptIV()) {
		t.Fatal("IVs out of step after wraparound")
	}

	// Wrap too far.
	for range 257 {
		crypted = enc.Encrypt(nil, secret)
	}
	if _, err := dec.Decrypt(nil, crypted); err == nil {
		t.Fatal("accepted a packet 257 ahead")
	}

	// Resync.
	if err := dec.SetDecryptIV(enc.EncryptIV()); err != nil {
		t.Fatal(err)
	}
	crypted = enc.Encrypt(nil, secret)
	if _, err := dec.Decrypt(nil, crypted); err != nil {
		t.Fatalf("after resync: %v", err)
	}
}

// TestReverseRecovery is upstream reverserecovery(): out-of-order packets up
// to 30 back are accepted, not beyond, and never twice.
func TestReverseRecovery(t *testing.T) {
	enc, dec := pair(t)
	var crypted [512][]byte
	for i := range 128 {
		crypted[i] = enc.Encrypt(nil, secret)
	}
	i := 0
	for ; i < 30; i++ {
		if _, err := dec.Decrypt(nil, crypted[127-i]); err != nil {
			t.Fatalf("packet %d back: %v", i, err)
		}
	}
	for ; i < 128; i++ {
		if _, err := dec.Decrypt(nil, crypted[127-i]); err == nil {
			t.Fatalf("accepted packet %d back", i)
		}
	}
	for i = 0; i < 30; i++ {
		if _, err := dec.Decrypt(nil, crypted[127-i]); err == nil {
			t.Fatalf("replay of packet %d back accepted", i)
		}
	}

	// Extensive replay test.
	for i := range 512 {
		crypted[i] = enc.Encrypt(nil, secret)
	}
	for i := range 512 {
		if _, err := dec.Decrypt(nil, crypted[i]); err != nil {
			t.Fatalf("packet %d: %v", i, err)
		}
	}
	for i := range 512 {
		if _, err := dec.Decrypt(nil, crypted[i]); err == nil {
			t.Fatalf("replay of packet %d accepted", i)
		}
	}
}

// TestTamper is upstream tamper(): every single-bit flip of the packet's
// first len(plain) bytes is rejected, and the original still decrypts.
func TestTamper(t *testing.T) {
	c := newState(t, key0to15, nonceFF, nonceFF)
	msg := []byte("It was a funky funky town!\x00")
	enc := c.Encrypt(nil, msg)
	for i := 0; i < len(msg)*8; i++ {
		enc[i/8] ^= 1 << (i % 8)
		if _, err := c.Decrypt(nil, enc); err == nil {
			t.Fatalf("bit %d flipped: accepted", i)
		}
		enc[i/8] ^= 1 << (i % 8)
	}
	if got, err := c.Decrypt(nil, enc); err != nil || !bytes.Equal(got, msg) {
		t.Fatalf("untampered: %q, %v", got, err)
	}
}

// TestPacketLayout pins the 4-byte header against the OCB primitive.
func TestPacketLayout(t *testing.T) {
	c := newState(t, key0to15, nonceFF, nonceFF)
	plain := []byte("hello")
	pkt := c.Encrypt([]byte("prefix"), plain)
	if !bytes.HasPrefix(pkt, []byte("prefix")) {
		t.Fatal("Encrypt did not append")
	}
	pkt = pkt[len("prefix"):]
	if len(pkt) != len(plain)+Overhead {
		t.Fatalf("len = %d", len(pkt))
	}
	// The first packet uses the incremented IV (0xff + 1 carries into byte 1).
	iv := *block(nonceFF)
	iv[0], iv[1] = 0x00, 0xef
	if !bytes.Equal(c.EncryptIV(), iv[:]) {
		t.Fatalf("encrypt IV %x, want %x", c.EncryptIV(), iv)
	}
	if pkt[0] != iv[0] {
		t.Fatalf("ivbyte = %#x, want %#x", pkt[0], iv[0])
	}
	want := make([]byte, len(plain))
	var tag [BlockSize]byte
	c.ocbEncrypt(want, plain, &iv, &tag, true)
	if !bytes.Equal(pkt[1:4], tag[:3]) || !bytes.Equal(pkt[4:], want) {
		t.Fatalf("packet %x, want tag %x body %x", pkt, tag[:3], want)
	}
}

// TestIVCarry: the encrypt IV is a little-endian counter over all 16 bytes.
func TestIVCarry(t *testing.T) {
	iv := append(bytes.Repeat([]byte{0xff}, 3), make([]byte, 13)...)
	enc := newState(t, key0to15, iv, iv)
	dec := newState(t, key0to15, iv, iv)
	pkt := enc.Encrypt(nil, secret)
	if want := append([]byte{0, 0, 0, 1}, make([]byte, 12)...); !bytes.Equal(enc.EncryptIV(), want) {
		t.Fatalf("IV after carry = %x", enc.EncryptIV())
	}
	if _, err := dec.Decrypt(nil, pkt); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(dec.DecryptIV(), enc.EncryptIV()) {
		t.Fatal("decrypt IV did not follow the carry")
	}
}

// TestStats: late and lost accounting, including a late packet from before
// a wraparound of the low byte.
func TestStats(t *testing.T) {
	enc, dec := pair(t)
	var pkts [][]byte
	for range 6 {
		pkts = append(pkts, enc.Encrypt(nil, secret))
	}
	// Deliver 0, 1, 4 (2 and 3 lost), then 3 late, then 5.
	for _, i := range []int{0, 1, 4} {
		if _, err := dec.Decrypt(nil, pkts[i]); err != nil {
			t.Fatal(err)
		}
	}
	if dec.Good != 3 || dec.Lost != 2 || dec.Late != 0 {
		t.Fatalf("good/lost/late = %d/%d/%d, want 3/2/0", dec.Good, dec.Lost, dec.Late)
	}
	if _, err := dec.Decrypt(nil, pkts[3]); err != nil {
		t.Fatal(err)
	}
	if dec.Good != 4 || dec.Lost != 1 || dec.Late != 1 {
		t.Fatalf("good/lost/late = %d/%d/%d, want 4/1/1", dec.Good, dec.Lost, dec.Late)
	}
	// Upstream quirk: a lost count of exactly 1 does not go down to 0.
	if _, err := dec.Decrypt(nil, pkts[2]); err != nil {
		t.Fatal(err)
	}
	if dec.Lost != 1 || dec.Late != 2 {
		t.Fatalf("lost/late = %d/%d, want 1/2", dec.Lost, dec.Late)
	}
	if _, err := dec.Decrypt(nil, pkts[5]); err != nil {
		t.Fatal(err)
	}
	if dec.LastGood.IsZero() {
		t.Fatal("LastGood not set")
	}

	// Late across the wrap: put the decrypter just past a 0xff->0x00 step.
	enc, dec = pair(t) // enc IV 0x55.., so the low byte wraps after 170 packets
	var last []byte
	var beforeWrap []byte
	for range 172 {
		p := enc.Encrypt(nil, secret)
		if p[0] == 0xff {
			beforeWrap = p // held back
			continue
		}
		if _, err := dec.Decrypt(nil, p); err != nil {
			t.Fatalf("ivbyte %#x: %v", p[0], err)
		}
		last = p
		if p[0] == 0x01 {
			break
		}
	}
	if beforeWrap == nil || last[0] != 0x01 {
		t.Fatalf("setup: beforeWrap %v last %#x", beforeWrap != nil, last[0])
	}
	if _, err := dec.Decrypt(nil, beforeWrap); err != nil {
		t.Fatalf("late packet from before the wrap: %v", err)
	}
	if _, err := dec.Decrypt(nil, beforeWrap); !errors.Is(err, ErrReplay) {
		t.Fatalf("its replay: %v, want ErrReplay", err)
	}
}

func TestErrors(t *testing.T) {
	var c CryptState
	if _, err := c.Decrypt(nil, make([]byte, 10)); !errors.Is(err, ErrNoKey) {
		t.Fatalf("no key: %v", err)
	}
	if err := c.SetKey(make([]byte, 15), make([]byte, 16), make([]byte, 16)); err == nil {
		t.Fatal("short key accepted")
	}
	c2 := newState(t, key0to15, nonceFF, nonceFF)
	if _, err := c2.Decrypt(nil, []byte{1, 2, 3}); !errors.Is(err, ErrShort) {
		t.Fatalf("short: %v", err)
	}
	pkt := c2.Encrypt(nil, secret)
	pkt[len(pkt)-1] ^= 1
	out, err := c2.Decrypt([]byte("x"), pkt)
	if !errors.Is(err, ErrAuth) || string(out) != "x" {
		t.Fatalf("tampered: %q, %v", out, err)
	}
	// A failed packet leaves the IV alone: the next good one still decrypts.
	if _, err := c2.Decrypt(nil, c2.Encrypt(nil, secret)); err != nil {
		t.Fatal(err)
	}
}

// FuzzRoundTrip: whatever the plaintext and starting IV, a fresh pair
// round trips it, and a mangled packet never panics.
func FuzzRoundTrip(f *testing.F) {
	f.Add([]byte(""), byte(0), []byte{0})
	f.Add(make([]byte, 32), byte(0xff), []byte{1, 2, 3})
	f.Add([]byte("It was a funky funky town!"), byte(7), make([]byte, 40))
	f.Fuzz(func(t *testing.T, plain []byte, ivLow byte, junk []byte) {
		if len(plain) > 2048 {
			return
		}
		iv := bytes.Repeat([]byte{0x33}, BlockSize)
		iv[0] = ivLow
		enc := newState(t, key0to15, iv, nonceFF)
		dec := newState(t, key0to15, nonceFF, iv)
		pkt := enc.Encrypt(nil, plain)
		got, err := dec.Decrypt(nil, pkt)
		if err != nil {
			t.Fatalf("decrypt: %v", err)
		}
		// The XEX* fix flips byte 0 of a second-to-last block that is zero
		// in its first 15 bytes.
		want := plain
		if n := len(plain); n > BlockSize {
			k := (n-1)/BlockSize*BlockSize - BlockSize // second-to-last block
			if allZero(plain[k : k+BlockSize-1]) {
				want = bytes.Clone(plain)
				want[k] ^= 1
			}
		}
		if !bytes.Equal(got, want) {
			t.Fatalf("round trip: got %x want %x", got, want)
		}
		_, _ = dec.Decrypt(nil, junk)
		_, _ = dec.Decrypt(nil, append(pkt[:0:0], pkt...))
	})
}

// Regression: a decrypt IV whose byte 1 is zero (1 session in 256, since New
// draws IVs at random) must not make fresh packets look like replays. The
// history starts zeroed, so "never seen" used to read as "seen with byte 1 =
// 0": in-order packets were safe (no history check there, as upstream), but
// any gap while byte 1 was still 0 made the next packet a "replay", and every
// one after it too until byte 0 wrapped: up to 255 packets, five seconds of
// voice, dropped after a single lost packet.
func TestSecondIVByteZero(t *testing.T) {
	key := bytes.Repeat([]byte{7}, KeySize)
	iv := mustHex("1000 0102 0304 0506 0708 090a 0b0c 0d0e")
	other := make([]byte, BlockSize)

	t.Run("in order", func(t *testing.T) {
		enc, dec := newState(t, key, iv, other), newState(t, key, other, iv)
		for i := range 600 {
			pkt := enc.Encrypt(nil, []byte{byte(i), 1, 2, 3})
			if _, err := dec.Decrypt(nil, pkt); err != nil {
				t.Fatalf("packet %d: %v", i, err)
			}
		}
	})

	t.Run("after a lost packet", func(t *testing.T) {
		enc, dec := newState(t, key, iv, other), newState(t, key, other, iv)
		for i := range 600 {
			pkt := enc.Encrypt(nil, []byte{byte(i), 1, 2, 3})
			if i == 5 || i == 300 {
				continue // lost on the way
			}
			if _, err := dec.Decrypt(nil, pkt); err != nil {
				t.Fatalf("packet %d: %v", i, err)
			}
		}
		if dec.Lost != 2 {
			t.Errorf("Lost = %d, want 2", dec.Lost)
		}
	})

	t.Run("a real replay is still refused", func(t *testing.T) {
		enc, dec := newState(t, key, iv, other), newState(t, key, other, iv)
		var pkts [][]byte
		for i := range 10 {
			pkts = append(pkts, enc.Encrypt(nil, []byte{byte(i)}))
		}
		for i, p := range pkts {
			if i == 4 {
				continue // arrives late, below
			}
			if _, err := dec.Decrypt(nil, p); err != nil {
				t.Fatalf("packet %d: %v", i, err)
			}
		}
		if _, err := dec.Decrypt(nil, pkts[4]); err != nil {
			t.Fatalf("late packet: %v", err)
		}
		if _, err := dec.Decrypt(nil, pkts[4]); !errors.Is(err, ErrReplay) {
			t.Fatalf("replayed late packet: got %v, want ErrReplay", err)
		}
		if _, err := dec.Decrypt(nil, pkts[7]); !errors.Is(err, ErrReplay) {
			t.Fatalf("replayed packet: got %v, want ErrReplay", err)
		}
	})
}
