package integration

import (
	"bytes"
	"crypto/rand"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/e2ee"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// End-to-end encrypted audio through the real server (docs/e2ee.md), with
// the Go implementation of the scheme on both ends: a sender key reaches only
// the recipient it was wrapped for, the server relays the encrypted frame
// byte for byte, and what it relays is not the audio. The web client's
// implementation is pinned to the same bytes by
// server/internal/e2ee/testdata/vectors.json.

// peerKey verifies peer's agreement key as rx sees it in the roster and
// returns it.
func peerKey(t *testing.T, rx, peer *neoclient.Client) *pb.E2EeKey {
	t.Helper()
	u := rx.User(peer.Session())
	if u == nil || u.E2EeKey == nil {
		t.Fatalf("%s has no agreement key for %s", rx.Self().GetName(), peer.Self().GetName())
	}
	k := u.E2EeKey
	if string(identity.Fingerprint(k.IdentitySpki)) != u.GetFingerprint() {
		t.Fatalf("the published identity does not match %s's fingerprint", peer.Self().GetName())
	}
	if err := e2ee.VerifyAgreementKey(k.IdentitySpki, rx.ServerID(), k.DhPublic, k.Signature); err != nil {
		t.Fatalf("%s's agreement key does not verify: %v", peer.Self().GetName(), err)
	}
	return k
}

func TestE2eeVoiceThroughServer(t *testing.T) {
	w := newWorld(t)
	alice := w.probe(t, "alice", 1)
	bob := w.probe(t, "bob", 2)
	carol := w.probe(t, "carol", 3)
	for _, c := range []*neoclient.Client{alice, bob, carol} {
		if _, err := c.WaitUser("carol", wait); err != nil {
			t.Fatal(err)
		}
	}

	// Alice wraps a fresh sender key for bob only.
	bobKey := peerKey(t, alice, bob)
	bobPub, err := e2ee.ParseDHPublic(bobKey.DhPublic)
	if err != nil {
		t.Fatal(err)
	}
	alicePub := alice.AgreementKey().PublicKey().Bytes()
	wAB, err := e2ee.WrapKey(alice.AgreementKey(), bobPub, alicePub, bobKey.DhPublic)
	if err != nil {
		t.Fatal(err)
	}
	sk := make([]byte, e2ee.SenderKeySize)
	_, _ = rand.Read(sk)
	nonce := make([]byte, e2ee.NonceSize)
	_, _ = rand.Read(nonce)
	const keyID = 1
	wrapped, err := e2ee.Wrap(wAB, nonce, sk, alice.Session(), bob.Session(), e2ee.StreamNormal, keyID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := alice.Request(ctx(t), &pb.E2EeSenderKeys{Stream: 0, KeyId: keyID, Entries: []*pb.E2EeSenderKeys_Entry{
		{Session: bob.Session(), Wrapped: wrapped},
	}}); err != nil {
		t.Fatal(err)
	}

	// Bob receives it from alice, verifies alice and unwraps it.
	got := neoclient.Await(t, bob, wait, func(k *pb.E2EeSenderKey) bool { return k.Sender == alice.Session() })
	aliceKey := peerKey(t, bob, alice)
	alicePubKey, _ := e2ee.ParseDHPublic(aliceKey.DhPublic)
	wBob, err := e2ee.WrapKey(bob.AgreementKey(), alicePubKey, aliceKey.DhPublic, bob.AgreementKey().PublicKey().Bytes())
	if err != nil {
		t.Fatal(err)
	}
	bobSK, err := e2ee.Unwrap(wBob, got.Wrapped, got.Sender, bob.Session(), uint8(got.Stream), got.KeyId)
	if err != nil || !bytes.Equal(bobSK, sk) {
		t.Fatalf("bob could not unwrap alice's key: %v", err)
	}
	// Carol, in the same channel, was sent nothing.
	if n := neoclient.Count(carol, func(*pb.E2EeSenderKey) bool { return true }); n != 0 {
		t.Fatalf("carol got %d sender keys", n)
	}

	// Alice seals and sends frames to her channel.
	fk, _ := e2ee.FrameKey(sk, alice.Session(), e2ee.StreamNormal, keyID)
	plain := append([]byte{0xfc}, bytes.Repeat([]byte("the-plaintext-opus-"), 4)...)
	var sent [][]byte
	baseB, baseC := bob.AudioCount(alice.Session()), carol.AudioCount(alice.Session())
	for i := uint32(0); i < 5; i++ {
		seq := uint16(100 + 2*i)
		body, _, err := e2ee.Seal(fk, e2ee.Frame{Type: wire.TypeVoice, Sender: alice.Session(), Seq: seq, KeyID: keyID, Counter: i, Opus: plain})
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(body, plain[1:20]) {
			t.Fatal("the sealed body contains the plaintext")
		}
		sent = append(sent, body)
		if err := alice.SendVoice(wire.TargetNormal, seq, body, neoclient.VoiceFlags{}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := bob.WaitNewAudio(alice.Session(), baseB+4, wait); err != nil {
		t.Fatal(err)
	}
	if _, err := carol.WaitNewAudio(alice.Session(), baseC+4, wait); err != nil {
		t.Fatal(err)
	}

	// What the server forwarded is exactly what alice sealed: never the audio.
	for _, f := range bob.Frames(alice.Session())[baseB:] {
		if !bytes.Contains(bytes.Join(sent, nil), f.Body) || bytes.Contains(f.Body, plain[1:20]) {
			t.Fatalf("the server altered or exposed a frame: %x", f.Body)
		}
		o, err := e2ee.Open(fk, wire.TypeVoice, f.Terminator, f.Sender, f.Seq, f.Body, nil)
		if err != nil || !bytes.Equal(o.Opus, plain) {
			t.Fatalf("bob cannot open a frame: %v", err)
		}
	}
	// Carol got the same ciphertext (the router sent it to her channel) and
	// cannot open it: a key she could guess or derive does not work.
	carolFK, _ := e2ee.FrameKey(make([]byte, 32), alice.Session(), e2ee.StreamNormal, keyID)
	for _, f := range carol.Frames(alice.Session())[baseC:] {
		if bytes.Contains(f.Body, plain[1:20]) {
			t.Fatal("carol received plaintext")
		}
		if _, err := e2ee.Open(carolFK, wire.TypeVoice, f.Terminator, f.Sender, f.Seq, f.Body, nil); err == nil {
			t.Fatal("carol opened a frame without the key")
		}
	}

	// A frame the server (or anyone) modified fails authentication.
	f := bob.Frames(alice.Session())[baseB]
	tampered := bytes.Clone(f.Body)
	tampered[len(tampered)-1] ^= 1
	if _, err := e2ee.Open(fk, wire.TypeVoice, f.Terminator, f.Sender, f.Seq, tampered, nil); err == nil {
		t.Fatal("a tampered frame opened")
	}
	if _, err := e2ee.Open(fk, wire.TypeVoice, f.Terminator, carol.Session(), f.Seq, f.Body, nil); err == nil {
		t.Fatal("a frame relabelled as carol's opened")
	}
}
