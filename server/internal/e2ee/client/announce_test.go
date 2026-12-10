package client

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/e2ee"
	"github.com/thenets/mumble-neo/server/internal/identity"
)

// AnnounceSigned with a signer outside Go (the macOS client signs in
// CryptoKit): the announcement is byte for byte the vectors' one when the
// signer answers with the vectors' signature, the signer is asked to sign
// exactly the key transcript, and a broken signer fails the call.

func TestAnnounceSignedVectors(t *testing.T) {
	v := loadVectors(t)
	spki := hx(t, v.IdentitySPKI)
	withDH(t, dhOf(t, v.Sender))
	var asked []byte
	c := New(Options{})
	ek, err := c.AnnounceSigned(func(msg []byte) ([]byte, error) {
		asked = bytes.Clone(msg)
		return hx(t, v.Signature), nil
	}, spki, hx(t, v.ServerID))
	if err != nil {
		t.Fatal(err)
	}
	if want := e2ee.KeyTranscript(hx(t, v.ServerID), spki, hx(t, v.Sender.DHPublic)); !bytes.Equal(asked, want) {
		t.Fatalf("signer asked to sign\n %x\nwant %x", asked, want)
	}
	if hex.EncodeToString(ek.DhPublic) != v.Sender.DHPublic || hex.EncodeToString(ek.Signature) != v.Signature {
		t.Fatalf("announcement differs from the vectors: %x %x", ek.DhPublic, ek.Signature)
	}
	if err := e2ee.VerifyAgreementKey(spki, hx(t, v.ServerID), ek.DhPublic, ek.Signature); err != nil {
		t.Fatalf("the announcement does not verify: %v", err)
	}
}

// The identity half of the WebCrypto vectors (identity/testdata): the key
// transcript AnnounceSigned asks a signer for binds that identity's
// fingerprint, as WebCrypto computes it.
func TestAnnounceSignedWebCryptoIdentity(t *testing.T) {
	raw, err := os.ReadFile("../../identity/testdata/webcrypto_vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var vf struct {
		Vectors []map[string]string `json:"vectors"`
	}
	if err := json.Unmarshal(raw, &vf); err != nil || len(vf.Vectors) == 0 {
		t.Fatalf("vectors: %v", err)
	}
	for i, vec := range vf.Vectors {
		spki, sid := hx(t, vec["spki"]), hx(t, vec["server_id"])
		var asked []byte
		ek, err := New(Options{}).AnnounceSigned(func(msg []byte) ([]byte, error) {
			asked = bytes.Clone(msg)
			return hx(t, vec["signature"]), nil
		}, spki, sid)
		if err != nil {
			t.Fatalf("vector %d: %v", i, err)
		}
		want := e2ee.KeyTranscript(sid, spki, ek.DhPublic)
		if !bytes.Equal(asked, want) || !bytes.Contains(asked, hx(t, vec["fingerprint"])) {
			t.Fatalf("vector %d: transcript does not bind the WebCrypto fingerprint", i)
		}
		if hex.EncodeToString(ek.Signature) != vec["signature"] {
			t.Fatalf("vector %d: signature not passed through", i)
		}
	}
}

func TestAnnounceSignedRejectsBrokenSigners(t *testing.T) {
	_, spki := vectorIdentity(t)
	sid := bytes.Repeat([]byte{0xbb}, 16)
	refuse := errors.New("user cancelled")
	for name, sign := range map[string]identity.SignFunc{
		"error": func([]byte) ([]byte, error) { return nil, refuse },
		"short": func([]byte) ([]byte, error) { return make([]byte, 63), nil },
		"nil":   nil,
	} {
		c := New(Options{})
		if _, err := c.AnnounceSigned(sign, spki, sid); err == nil {
			t.Errorf("%s: announced anyway", name)
		}
		if c.conn != nil {
			t.Errorf("%s: a failed announcement started a connection", name)
		}
	}
	// Announce is a wrapper over AnnounceSigned with the key in memory.
	key, spki2 := vectorIdentity(t)
	ek, err := New(Options{}).Announce(key, spki2, sid)
	if err != nil {
		t.Fatal(err)
	}
	if err := e2ee.VerifyAgreementKey(spki2, sid, ek.DhPublic, ek.Signature); err != nil {
		t.Fatal(err)
	}
	if _, err := New(Options{}).Announce(nil, spki2, sid); err == nil {
		t.Fatal("nil key announced")
	}
}
