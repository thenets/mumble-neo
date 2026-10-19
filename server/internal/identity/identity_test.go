package identity

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/asn1"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"os"
	"testing"
)

// TestTranscriptBytes pins the transcript layout documented in docs/protocol.md.
func TestTranscriptBytes(t *testing.T) {
	ch := bytes.Repeat([]byte{0xAA}, ChallengeSize)
	id := bytes.Repeat([]byte{0xBB}, ServerIDSize)
	got := Transcript("h:1", ch, id)
	want := append([]byte("mumble-neo/1 auth\x00\x03h:1"), append(ch, id...)...)
	if !bytes.Equal(got, want) {
		t.Fatalf("transcript\n got %x\nwant %x", got, want)
	}
}

func TestFingerprint(t *testing.T) {
	// SHA-256("") as hex.
	if got := Fingerprint(nil); got != "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" {
		t.Fatalf("fingerprint %s", got)
	}
}

type vector struct {
	Authority   string `json:"authority"`
	Challenge   string `json:"challenge"`
	ServerID    string `json:"server_id"`
	Transcript  string `json:"transcript"`
	SPKI        string `json:"spki"`
	Fingerprint string `json:"fingerprint"`
	Signature   string `json:"signature"`
}

func loadVectors(t *testing.T) []vector {
	t.Helper()
	raw, err := os.ReadFile("testdata/webcrypto_vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct{ Vectors []vector }
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Vectors) == 0 {
		t.Fatal("no vectors")
	}
	return f.Vectors
}

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// TestWebCryptoVectors verifies signatures produced by real WebCrypto
// (node's crypto.subtle, the browser API): transcript bytes, SPKI parsing,
// fingerprint and P1363 verification must all agree with it.
func TestWebCryptoVectors(t *testing.T) {
	for i, v := range loadVectors(t) {
		spki, sig := unhex(t, v.SPKI), unhex(t, v.Signature)
		tr := Transcript(v.Authority, unhex(t, v.Challenge), unhex(t, v.ServerID))
		if got := hex.EncodeToString(tr); got != v.Transcript {
			t.Fatalf("vector %d: transcript\n got %s\nwant %s", i, got, v.Transcript)
		}
		if got := string(Fingerprint(spki)); got != v.Fingerprint {
			t.Fatalf("vector %d: fingerprint %s want %s", i, got, v.Fingerprint)
		}
		if len(sig) != SignatureSize {
			t.Fatalf("vector %d: webcrypto signature is %d bytes", i, len(sig))
		}
		if err := Verify(spki, tr, sig); err != nil {
			t.Fatalf("vector %d: %v", i, err)
		}
		// Any change to the signed bytes must fail.
		bad := bytes.Clone(tr)
		bad[len(bad)-1] ^= 1
		if err := Verify(spki, bad, sig); !errors.Is(err, ErrBadSignature) {
			t.Fatalf("vector %d: tampered transcript: %v", i, err)
		}
		// The same signature re-encoded as DER must be refused.
		if err := Verify(spki, tr, toDER(sig)); !errors.Is(err, ErrBadSignature) {
			t.Fatalf("vector %d: DER accepted: %v", i, err)
		}
		// A different authority is a different transcript.
		if err := Verify(spki, Transcript(v.Authority+"x", unhex(t, v.Challenge), unhex(t, v.ServerID)), sig); err == nil {
			t.Fatalf("vector %d: other authority verified", i)
		}
	}
}

// TestGoSignatureVerifiesInWebCrypto writes a Go-made signature where the
// node generator can check it: set IDENTITY_GO_VECTOR=path and run
// `node testdata/gen-webcrypto-vectors.mjs path`. Without the variable it
// only checks SignP1363 round-trips locally.
func TestGoSignatureVerifiesInWebCrypto(t *testing.T) {
	key, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	spki, err := MarshalPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	tr := Transcript("192.168.1.10:8443", bytes.Repeat([]byte{1}, 32), bytes.Repeat([]byte{2}, 16))
	sig, err := SignP1363(key, tr)
	if err != nil {
		t.Fatal(err)
	}
	if err := Verify(spki, tr, sig); err != nil {
		t.Fatal(err)
	}
	if path := os.Getenv("IDENTITY_GO_VECTOR"); path != "" {
		b, _ := json.Marshal(map[string]string{
			"spki": hex.EncodeToString(spki), "transcript": hex.EncodeToString(tr), "signature": hex.EncodeToString(sig),
		})
		if err := os.WriteFile(path, b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestSignP1363Shape(t *testing.T) {
	key, _ := GenerateKey()
	spki, _ := MarshalPublicKey(&key.PublicKey)
	if len(spki) != p256SPKISize {
		t.Fatalf("spki %d bytes", len(spki))
	}
	// Many signatures: r or s with leading zero bytes must still be
	// left-padded to 32 bytes each.
	for i := 0; i < 300; i++ {
		tr := []byte{byte(i), byte(i >> 8)}
		sig, err := SignP1363(key, tr)
		if err != nil || len(sig) != SignatureSize {
			t.Fatalf("sig %d: %d bytes, %v", i, len(sig), err)
		}
		if err := Verify(spki, tr, sig); err != nil {
			t.Fatalf("sig %d: %v", i, err)
		}
	}
	other, _ := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	if _, err := SignP1363(other, []byte("x")); !errors.Is(err, ErrBadKey) {
		t.Fatalf("P-384 signing key: %v", err)
	}
}

func TestVerifyRejects(t *testing.T) {
	key, _ := GenerateKey()
	spki, _ := MarshalPublicKey(&key.PublicKey)
	tr := []byte("transcript")
	sig, _ := SignP1363(key, tr)

	n := elliptic.P256().Params().N
	withRS := func(r, s *big.Int) []byte {
		b := make([]byte, 64)
		r.FillBytes(b[:32])
		s.FillBytes(b[32:])
		return b
	}
	sBig := new(big.Int).SetBytes(sig[32:])
	rBig := new(big.Int).SetBytes(sig[:32])

	cases := map[string][]byte{
		"empty":      nil,
		"short":      sig[:63],
		"long":       append(bytes.Clone(sig), 0),
		"der":        toDER(sig),
		"zero r":     withRS(big.NewInt(0), sBig),
		"zero s":     withRS(rBig, big.NewInt(0)),
		"r = n":      append(padN(n), sig[32:]...),
		"s = n":      append(bytes.Clone(sig[:32]), padN(n)...),
		"s + n wrap": withRSWrap(rBig, sBig, n),
		"swapped":    append(bytes.Clone(sig[32:]), sig[:32]...),
	}
	for name, s := range cases {
		if s == nil && name != "empty" {
			continue // overflowed 256 bits, cannot be expressed
		}
		if err := Verify(spki, tr, s); !errors.Is(err, ErrBadSignature) {
			t.Errorf("%s: got %v, want ErrBadSignature", name, err)
		}
	}
	if err := Verify(spki, tr, toDER(sig)); !errors.Is(err, ErrSignatureFormat) {
		t.Errorf("DER: want ErrSignatureFormat, got %v", err)
	}

	// The other key's signature.
	key2, _ := GenerateKey()
	sig2, _ := SignP1363(key2, tr)
	if err := Verify(spki, tr, sig2); !errors.Is(err, ErrBadSignature) {
		t.Errorf("wrong key: %v", err)
	}
}

// withRSWrap returns r || (s+n) when it still fits in 32 bytes, else nil.
func withRSWrap(r, s, n *big.Int) []byte {
	s2 := new(big.Int).Add(s, n)
	if s2.BitLen() > 256 {
		return nil
	}
	b := make([]byte, 64)
	r.FillBytes(b[:32])
	s2.FillBytes(b[32:])
	return b
}

func padN(n *big.Int) []byte { return n.FillBytes(make([]byte, 32)) }

func toDER(sig []byte) []byte {
	der, err := asn1.Marshal(struct{ R, S *big.Int }{
		new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:]),
	})
	if err != nil {
		panic(err)
	}
	return der
}

func TestParsePublicKeyRejects(t *testing.T) {
	key, _ := GenerateKey()
	good, _ := MarshalPublicKey(&key.PublicKey)
	if _, err := ParsePublicKey(good); err != nil {
		t.Fatal(err)
	}

	p384, _ := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	p384SPKI, _ := x509.MarshalPKIXPublicKey(&p384.PublicKey)

	// Off-curve: the same SPKI with y+1.
	offCurve := bytes.Clone(good)
	offCurve[len(offCurve)-1] ^= 1

	// Compressed point (0x02/0x03 prefix, 33 bytes) in an otherwise valid
	// SPKI structure: not what WebCrypto exports.
	compressed := compressedSPKI(t, &key.PublicKey)

	// Infinity / zero point.
	zero := bytes.Clone(good)
	for i := 27; i < len(zero); i++ {
		zero[i] = 0
	}

	cases := map[string][]byte{
		"empty":        nil,
		"garbage":      []byte("not a key"),
		"p384":         p384SPKI,
		"off curve":    offCurve,
		"zero point":   zero,
		"compressed":   compressed,
		"trailing":     append(bytes.Clone(good), 0),
		"truncated":    good[:len(good)-1],
		"raw point":    good[26:],
		"wrong prefix": append([]byte{0x05}, good[27:]...),
	}
	for name, spki := range cases {
		if _, err := ParsePublicKey(spki); !errors.Is(err, ErrBadKey) {
			t.Errorf("%s: got %v, want ErrBadKey", name, err)
		}
		if err := Verify(spki, []byte("x"), make([]byte, 64)); !errors.Is(err, ErrBadKey) {
			t.Errorf("%s: Verify got %v, want ErrBadKey", name, err)
		}
	}

	if _, err := MarshalPublicKey(&p384.PublicKey); !errors.Is(err, ErrBadKey) {
		t.Errorf("MarshalPublicKey(P-384): %v", err)
	}
}

func compressedSPKI(t *testing.T, pub *ecdsa.PublicKey) []byte {
	t.Helper()
	type algo struct {
		Algorithm  asn1.ObjectIdentifier
		Parameters asn1.ObjectIdentifier
	}
	type spki struct {
		Algorithm algo
		PublicKey asn1.BitString
	}
	pt := elliptic.MarshalCompressed(elliptic.P256(), pub.X, pub.Y) //nolint:staticcheck // building a deliberately non-canonical key
	b, err := asn1.Marshal(spki{
		Algorithm: algo{asn1.ObjectIdentifier{1, 2, 840, 10045, 2, 1}, asn1.ObjectIdentifier{1, 2, 840, 10045, 3, 1, 7}},
		PublicKey: asn1.BitString{Bytes: pt, BitLength: len(pt) * 8},
	})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestNormalizeAuthority(t *testing.T) {
	cases := map[string]string{
		"Example.ORG":          "example.org:443",
		"example.org:443":      "example.org:443",
		"example.org:08443":    "example.org:8443",
		"192.168.1.10:8443":    "192.168.1.10:8443",
		"192.168.1.10":         "192.168.1.10:443",
		"[::1]:8443":           "[::1]:8443",
		"[::1]":                "[::1]:443",
		"[FE80::1]":            "[fe80::1]:443",
		"localhost:":           "localhost:443",
		"MiXeD.example:65535":  "mixed.example:65535",
		"host:notaport":        "host:notaport",
		"xn--bcher-kva.ch:443": "xn--bcher-kva.ch:443",
	}
	for in, want := range cases {
		if got := NormalizeAuthority(in); got != want {
			t.Errorf("NormalizeAuthority(%q) = %q, want %q", in, got, want)
		}
		// Idempotent.
		if got := NormalizeAuthority(NormalizeAuthority(in)); got != want {
			t.Errorf("NormalizeAuthority twice (%q) = %q, want %q", in, got, want)
		}
	}
}

// FuzzParsePublicKey: never panics, and anything accepted is a canonical
// P-256 key whose fingerprint is that of its own re-encoding.
func FuzzParsePublicKey(f *testing.F) {
	key, _ := GenerateKey()
	good, _ := MarshalPublicKey(&key.PublicKey)
	f.Add(good)
	f.Add(good[:90])
	f.Add([]byte{})
	f.Add(bytes.Repeat([]byte{0x30}, 91))
	p384, _ := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	p384SPKI, _ := x509.MarshalPKIXPublicKey(&p384.PublicKey)
	f.Add(p384SPKI)
	f.Fuzz(func(t *testing.T, spki []byte) {
		pub, err := ParsePublicKey(spki)
		if err != nil {
			if !errors.Is(err, ErrBadKey) {
				t.Fatalf("unexpected error type %v", err)
			}
			return
		}
		if pub.Curve != elliptic.P256() || !pub.Curve.IsOnCurve(pub.X, pub.Y) { //nolint:staticcheck // checking the parser's output
			t.Fatal("accepted a key that is not on P-256")
		}
		again, err := MarshalPublicKey(pub)
		if err != nil || !bytes.Equal(again, spki) {
			t.Fatal("accepted a non-canonical encoding")
		}
	})
}

// FuzzVerify: arbitrary signatures and transcripts never panic and never
// verify against a key that did not sign them.
func FuzzVerify(f *testing.F) {
	key, _ := GenerateKey()
	spki, _ := MarshalPublicKey(&key.PublicKey)
	tr := []byte("seed transcript")
	sig, _ := SignP1363(key, tr)
	f.Add(tr, sig)
	f.Add(tr, toDER(sig))
	f.Add([]byte{}, make([]byte, 64))
	f.Fuzz(func(t *testing.T, transcript, signature []byte) {
		err := Verify(spki, transcript, signature)
		if err == nil {
			// Only the seed (or another genuine signature by this key over
			// the same transcript) can verify. Forging one would need the
			// private key, so a success must re-verify the digest by hand.
			d := sha256.Sum256(transcript)
			r := new(big.Int).SetBytes(signature[:32])
			s := new(big.Int).SetBytes(signature[32:])
			if !ecdsa.Verify(&key.PublicKey, d[:], r, s) {
				t.Fatal("Verify accepted what ecdsa.Verify rejects")
			}
		} else if !errors.Is(err, ErrBadSignature) {
			t.Fatalf("unexpected error %v", err)
		}
	})
}
