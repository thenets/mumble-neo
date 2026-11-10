package identity

import (
	"bytes"
	"errors"
	"testing"
)

// TestSignFuncWebCryptoVectors stands in for a signer outside Go (the macOS
// client signs in CryptoKit, which emits the same P1363 r||s as WebCrypto):
// a SignFunc that answers with the vectors' WebCrypto signatures yields
// signatures Verify accepts for the vectors' keys, and Sign refuses the
// shapes a broken signer could return.
func TestSignFuncWebCryptoVectors(t *testing.T) {
	for i, v := range loadVectors(t) {
		spki, want := unhex(t, v.SPKI), unhex(t, v.Signature)
		tr := Transcript(v.Authority, unhex(t, v.Challenge), unhex(t, v.ServerID))
		var asked []byte
		external := SignFunc(func(msg []byte) ([]byte, error) {
			asked = bytes.Clone(msg)
			return bytes.Clone(want), nil
		})
		sig, err := external.Sign(tr)
		if err != nil {
			t.Fatalf("vector %d: %v", i, err)
		}
		if !bytes.Equal(asked, tr) {
			t.Fatalf("vector %d: the signer was asked to sign other bytes", i)
		}
		if err := Verify(spki, tr, sig); err != nil {
			t.Fatalf("vector %d: %v", i, err)
		}
		// A signer answering with DER (what CryptoKit's derRepresentation
		// gives) is refused before anything reaches the server.
		der := SignFunc(func([]byte) ([]byte, error) { return toDER(want), nil })
		if _, err := der.Sign(tr); !errors.Is(err, ErrSignatureFormat) {
			t.Fatalf("vector %d: DER signature from a signer: %v", i, err)
		}
	}
	if _, err := SignFunc(nil).Sign([]byte("x")); err == nil {
		t.Fatal("nil SignFunc signed")
	}
	refuse := errors.New("refused")
	if _, err := SignFunc(func([]byte) ([]byte, error) { return nil, refuse }).Sign([]byte("x")); !errors.Is(err, refuse) {
		t.Fatalf("signer error lost: %v", err)
	}
}

func TestKeySigner(t *testing.T) {
	key, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	spki, err := MarshalPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	msg := Transcript("h:1", bytes.Repeat([]byte{1}, ChallengeSize), bytes.Repeat([]byte{2}, ServerIDSize))
	sig, err := KeySigner(key).Sign(msg)
	if err != nil {
		t.Fatal(err)
	}
	if err := Verify(spki, msg, sig); err != nil {
		t.Fatal(err)
	}
}
