package e2ee

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"os"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/identity"
)

// testdata/vectors.json pins the scheme's bytes for both implementations:
// this test checks it against the Go code, web/src/e2ee/crypto.test.ts
// against WebCrypto. Regenerate with: go test ./internal/e2ee -run Vectors -update
var update = flag.Bool("update", false, "rewrite testdata/vectors.json")

type jwk struct {
	Kty string `json:"kty"`
	Crv string `json:"crv"`
	D   string `json:"d"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

type vectorParty struct {
	Session  uint32 `json:"session"`
	DHPublic string `json:"dhPublic"`
	DHJWK    jwk    `json:"dhJwk"`
}

type vectorFrame struct {
	Type       uint8     `json:"type"`
	Terminator bool      `json:"terminator"`
	Seq        uint16    `json:"seq"`
	KeyID      uint32    `json:"keyId"`
	Counter    uint32    `json:"counter"`
	Opus       string    `json:"opus"`
	Pos        []float32 `json:"pos,omitempty"`
	AAD        string    `json:"aad"`
	Body       string    `json:"body"`
	SealedPos  string    `json:"sealedPos,omitempty"`
}

type vectors struct {
	Comment       string        `json:"comment"`
	ServerID      string        `json:"serverId"`
	IdentitySPKI  string        `json:"identitySpki"`
	Fingerprint   string        `json:"fingerprint"`
	KeyTranscript string        `json:"keyTranscript"`
	Signature     string        `json:"signature"`
	Sender        vectorParty   `json:"sender"`
	Recipient     vectorParty   `json:"recipient"`
	Stream        uint8         `json:"stream"`
	KeyID         uint32        `json:"keyId"`
	SenderKey     string        `json:"senderKey"`
	WrapNonce     string        `json:"wrapNonce"`
	SenderKeyAAD  string        `json:"senderKeyAad"`
	Wrapped       string        `json:"wrapped"`
	Frames        []vectorFrame `json:"frames"`
}

func b64u(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func fixedDH(t *testing.T, seed byte) (*ecdh.PrivateKey, jwk) {
	t.Helper()
	d := bytes.Repeat([]byte{seed}, 32)
	k, err := ecdh.P256().NewPrivateKey(d)
	if err != nil {
		t.Fatal(err)
	}
	pub := k.PublicKey().Bytes()
	return k, jwk{Kty: "EC", Crv: "P-256", D: b64u(d), X: b64u(pub[1:33]), Y: b64u(pub[33:])}
}

func fixedIdentity(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	k, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), bytes.Repeat([]byte{0x11}, 32))
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func buildVectors(t *testing.T) vectors {
	t.Helper()
	sid := bytes.Repeat([]byte{0xbb}, 16)
	idKey := fixedIdentity(t)
	spki, err := identity.MarshalPublicKey(&idKey.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	a, aj := fixedDH(t, 0x21)
	b, bj := fixedDH(t, 0x42)
	tr := KeyTranscript(sid, spki, a.PublicKey().Bytes())
	sig, err := identity.SignP1363(idKey, tr)
	if err != nil {
		t.Fatal(err)
	}
	v := vectors{
		Comment:       "docs/e2ee.md test vectors; regenerate: go test ./internal/e2ee -run Vectors -update",
		ServerID:      hex.EncodeToString(sid),
		IdentitySPKI:  hex.EncodeToString(spki),
		Fingerprint:   string(identity.Fingerprint(spki)),
		KeyTranscript: hex.EncodeToString(tr),
		Signature:     hex.EncodeToString(sig),
		Sender:        vectorParty{Session: 7, DHPublic: hex.EncodeToString(a.PublicKey().Bytes()), DHJWK: aj},
		Recipient:     vectorParty{Session: 300, DHPublic: hex.EncodeToString(b.PublicKey().Bytes()), DHJWK: bj},
		Stream:        5,
		KeyID:         0x01020304,
		SenderKey:     hex.EncodeToString(bytes.Repeat([]byte{0x5c}, 32)),
		WrapNonce:     hex.EncodeToString(bytes.Repeat([]byte{0x0a}, 12)),
	}
	return fill(t, v, a, b)
}

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// fill computes every derived field of v from its inputs.
func fill(t *testing.T, v vectors, a, b *ecdh.PrivateKey) vectors {
	t.Helper()
	aPub, bPub := a.PublicKey().Bytes(), b.PublicKey().Bytes()
	w, err := WrapKey(a, b.PublicKey(), aPub, bPub)
	if err != nil {
		t.Fatal(err)
	}
	sk := unhex(t, v.SenderKey)
	v.SenderKeyAAD = hex.EncodeToString(SenderKeyAAD(v.Sender.Session, v.Recipient.Session, v.Stream, v.KeyID))
	wrapped, err := Wrap(w, unhex(t, v.WrapNonce), sk, v.Sender.Session, v.Recipient.Session, v.Stream, v.KeyID)
	if err != nil {
		t.Fatal(err)
	}
	v.Wrapped = hex.EncodeToString(wrapped)
	fk, err := FrameKey(sk, v.Sender.Session, v.Stream, v.KeyID)
	if err != nil {
		t.Fatal(err)
	}
	if v.Frames == nil {
		v.Frames = []vectorFrame{
			{Type: 0, Seq: 0xfffe, KeyID: v.KeyID, Counter: 0, Opus: "f8fffe0102030405"},
			{Type: 0, Seq: 2, KeyID: v.KeyID, Counter: 0xfffffffe, Opus: "f80a0b", Pos: []float32{1.5, -2.25, 1e6}},
			{Type: 0, Terminator: true, Seq: 4, KeyID: v.KeyID, Counter: 9, Opus: ""},
			{Type: 2, Seq: 9, KeyID: v.KeyID, Counter: 1, Opus: "fc00"},
		}
	}
	for i := range v.Frames {
		f := &v.Frames[i]
		fr := Frame{Type: f.Type, Terminator: f.Terminator, Sender: v.Sender.Session, Seq: f.Seq, KeyID: f.KeyID, Counter: f.Counter, Opus: unhex(t, f.Opus)}
		if f.Pos != nil {
			fr.Pos = &[3]float32{f.Pos[0], f.Pos[1], f.Pos[2]}
		}
		body, pos, err := Seal(fk, fr)
		if err != nil {
			t.Fatal(err)
		}
		f.AAD = hex.EncodeToString(FrameAAD(f.Type, f.Terminator, v.Sender.Session, f.Seq, f.KeyID, f.Counter))
		f.Body = hex.EncodeToString(body)
		f.SealedPos = hex.EncodeToString(pos)
	}
	return v
}

func TestVectors(t *testing.T) {
	const path = "testdata/vectors.json"
	if *update {
		v := buildVectors(t)
		out, err := json.MarshalIndent(v, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	// The announcement verifies (its signature is randomized: checked, not recomputed).
	spki, sid := unhex(t, v.IdentitySPKI), unhex(t, v.ServerID)
	if got := hex.EncodeToString(KeyTranscript(sid, spki, unhex(t, v.Sender.DHPublic))); got != v.KeyTranscript {
		t.Fatalf("key transcript\n got %s\nwant %s", got, v.KeyTranscript)
	}
	if err := VerifyAgreementKey(spki, sid, unhex(t, v.Sender.DHPublic), unhex(t, v.Signature)); err != nil {
		t.Fatalf("vector announcement: %v", err)
	}
	if string(identity.Fingerprint(spki)) != v.Fingerprint {
		t.Fatal("fingerprint")
	}
	key := func(j jwk) *ecdh.PrivateKey {
		d, _ := base64.RawURLEncoding.DecodeString(j.D)
		k, err := ecdh.P256().NewPrivateKey(d)
		if err != nil {
			t.Fatal(err)
		}
		return k
	}
	a, b := key(v.Sender.DHJWK), key(v.Recipient.DHJWK)
	want := fill(t, vectors{
		Sender: v.Sender, Recipient: v.Recipient, Stream: v.Stream, KeyID: v.KeyID,
		SenderKey: v.SenderKey, WrapNonce: v.WrapNonce, Frames: append([]vectorFrame(nil), v.Frames...),
	}, a, b)
	if want.Wrapped != v.Wrapped || want.SenderKeyAAD != v.SenderKeyAAD {
		t.Fatalf("wrapped key differs from the vector")
	}
	for i := range v.Frames {
		if g, w := want.Frames[i], v.Frames[i]; g.Body != w.Body || g.SealedPos != w.SealedPos || g.AAD != w.AAD {
			t.Fatalf("frame %d differs from the vector", i)
		}
	}
	// And the recipient side opens them.
	w, err := WrapKey(b, a.PublicKey(), a.PublicKey().Bytes(), b.PublicKey().Bytes())
	if err != nil {
		t.Fatal(err)
	}
	sk, err := Unwrap(w, unhex(t, v.Wrapped), v.Sender.Session, v.Recipient.Session, v.Stream, v.KeyID)
	if err != nil || hex.EncodeToString(sk) != v.SenderKey {
		t.Fatalf("unwrap: %v", err)
	}
}
