package e2ee

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/identity"
)

type party struct {
	id      []byte // identity SPKI
	sign    func([]byte) []byte
	dh      *ecdh.PrivateKey
	dhPub   []byte
	session uint32
}

func newParty(t *testing.T, session uint32) *party {
	t.Helper()
	k, err := identity.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	spki, err := identity.MarshalPublicKey(&k.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	dh, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return &party{
		id: spki,
		sign: func(b []byte) []byte {
			s, err := identity.SignP1363(k, b)
			if err != nil {
				t.Fatal(err)
			}
			return s
		},
		dh: dh, dhPub: dh.PublicKey().Bytes(), session: session,
	}
}

var serverID = bytes.Repeat([]byte{0xbb}, 16)

func TestAgreementKeySignature(t *testing.T) {
	a, b := newParty(t, 1), newParty(t, 2)
	sig := a.sign(KeyTranscript(serverID, a.id, a.dhPub))
	if err := VerifyAgreementKey(a.id, serverID, a.dhPub, sig); err != nil {
		t.Fatalf("valid announcement refused: %v", err)
	}
	bad := func(name string, spki, sid, pub, s []byte) {
		t.Helper()
		if VerifyAgreementKey(spki, sid, pub, s) == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	other := bytes.Repeat([]byte{0xcc}, 16)
	bad("another server", a.id, other, a.dhPub, sig)
	bad("another identity", b.id, serverID, a.dhPub, sig)
	bad("another agreement key", a.id, serverID, b.dhPub, sig)
	flipped := bytes.Clone(sig)
	flipped[10] ^= 1
	bad("flipped signature", a.id, serverID, a.dhPub, flipped)
	compressed := append([]byte{0x02}, a.dhPub[1:33]...)
	bad("compressed point", a.id, serverID, compressed, a.sign(KeyTranscript(serverID, a.id, compressed)))
	offCurve := bytes.Clone(a.dhPub)
	offCurve[64] ^= 1
	bad("point off the curve", a.id, serverID, offCurve, a.sign(KeyTranscript(serverID, a.id, offCurve)))
	// b signing a's agreement key under b's own identity is a valid
	// announcement of b's (it binds b's fingerprint), never of a's.
	bSig := b.sign(KeyTranscript(serverID, b.id, a.dhPub))
	bad("b's signature presented as a's", a.id, serverID, a.dhPub, bSig)
}

func wrapKeys(t *testing.T, a, b *party) (aSide, bSide []byte) {
	t.Helper()
	pa, _ := ParseDHPublic(a.dhPub)
	pb, _ := ParseDHPublic(b.dhPub)
	aSide, err := WrapKey(a.dh, pb, a.dhPub, b.dhPub)
	if err != nil {
		t.Fatal(err)
	}
	bSide, err = WrapKey(b.dh, pa, a.dhPub, b.dhPub)
	if err != nil {
		t.Fatal(err)
	}
	return aSide, bSide
}

func TestWrapKeyIsDirectional(t *testing.T) {
	a, b := newParty(t, 1), newParty(t, 2)
	ab, ab2 := wrapKeys(t, a, b)
	if !bytes.Equal(ab, ab2) {
		t.Fatal("both sides derived different W(a->b)")
	}
	ba, _ := wrapKeys(t, b, a)
	if bytes.Equal(ab, ba) {
		t.Fatal("W(a->b) == W(b->a)")
	}
}

func TestWrapRoundTripAndTamper(t *testing.T) {
	a, b, c := newParty(t, 1), newParty(t, 2), newParty(t, 3)
	wa, wb := wrapKeys(t, a, b)
	sk := bytes.Repeat([]byte{7}, SenderKeySize)
	nonce := make([]byte, NonceSize)
	wrapped, err := Wrap(wa, nonce, sk, a.session, b.session, 0, 5)
	if err != nil || len(wrapped) != WrappedSize {
		t.Fatalf("wrap: %v, %d bytes", err, len(wrapped))
	}
	got, err := Unwrap(wb, wrapped, a.session, b.session, 0, 5)
	if err != nil || !bytes.Equal(got, sk) {
		t.Fatalf("unwrap: %v", err)
	}
	// What a server relaying the message could change.
	for name, f := range map[string]func() error{
		"claimed sender": func() error { _, err := Unwrap(wb, wrapped, c.session, b.session, 0, 5); return err },
		"recipient":      func() error { _, err := Unwrap(wb, wrapped, a.session, c.session, 0, 5); return err },
		"stream":         func() error { _, err := Unwrap(wb, wrapped, a.session, b.session, 1, 5); return err },
		"key id":         func() error { _, err := Unwrap(wb, wrapped, a.session, b.session, 0, 6); return err },
		"wrapped bytes": func() error {
			w := bytes.Clone(wrapped)
			w[20] ^= 1
			_, err := Unwrap(wb, w, a.session, b.session, 0, 5)
			return err
		},
		"nonce": func() error {
			w := bytes.Clone(wrapped)
			w[0] ^= 1
			_, err := Unwrap(wb, w, a.session, b.session, 0, 5)
			return err
		},
		"a third party's wrap key": func() error {
			// c wraps a key of its own and the server labels it as a's.
			wc, _ := wrapKeys(t, c, b)
			forged, _ := Wrap(wc, nonce, sk, a.session, b.session, 0, 5)
			_, err := Unwrap(wb, forged, a.session, b.session, 0, 5)
			return err
		},
		"truncated": func() error { _, err := Unwrap(wb, wrapped[:WrappedSize-1], a.session, b.session, 0, 5); return err },
	} {
		if err := f(); err == nil {
			t.Errorf("%s: tampered key accepted", name)
		}
	}
}

func TestFrameRoundTripAndTamper(t *testing.T) {
	sk := bytes.Repeat([]byte{9}, SenderKeySize)
	fk, err := FrameKey(sk, 4, 0, 3)
	if err != nil {
		t.Fatal(err)
	}
	opus := []byte{31 << 3, 1, 2, 3, 4}
	f := Frame{Type: 0, Sender: 4, Seq: 100, KeyID: 3, Counter: 17, Opus: opus, Pos: &[3]float32{1, 2, 3}}
	body, pos, err := Seal(fk, f)
	if err != nil {
		t.Fatal(err)
	}
	if len(body) != BodyHeaderSize+len(opus)+TagSize || len(pos) != PositionSize {
		t.Fatalf("sizes %d %d", len(body), len(pos))
	}
	if bytes.Contains(body, opus) {
		t.Fatal("the body contains the plaintext")
	}
	got, err := Open(fk, 0, false, 4, 100, body, pos)
	if err != nil || !bytes.Equal(got.Opus, opus) || got.Pos == nil || *got.Pos != *f.Pos || got.Counter != 17 || got.KeyID != 3 {
		t.Fatalf("open: %v %+v", err, got)
	}
	// Without the position (the server stripped it): still opens.
	if _, err := Open(fk, 0, false, 4, 100, body, nil); err != nil {
		t.Fatalf("open without position: %v", err)
	}
	other, _ := FrameKey(sk, 5, 0, 3)
	otherStream, _ := FrameKey(sk, 4, 1, 3)
	flip := func(b []byte, i int) []byte { c := bytes.Clone(b); c[i] ^= 1; return c }
	for name, f := range map[string]func() error{
		"another sender's derivation": func() error { _, err := Open(other, 0, false, 4, 100, body, nil); return err },
		"another stream's derivation": func() error { _, err := Open(otherStream, 0, false, 4, 100, body, nil); return err },
		"sender field":                func() error { _, err := Open(fk, 0, false, 5, 100, body, nil); return err },
		"seq":                         func() error { _, err := Open(fk, 0, false, 4, 102, body, nil); return err },
		"terminator flag":             func() error { _, err := Open(fk, 0, true, 4, 100, body, nil); return err },
		"type (share audio)":          func() error { _, err := Open(fk, 2, false, 4, 100, body, nil); return err },
		"key id":                      func() error { _, err := Open(fk, 0, false, 4, 100, flip(body, 3), nil); return err },
		"counter":                     func() error { _, err := Open(fk, 0, false, 4, 100, flip(body, 7), nil); return err },
		"ciphertext":                  func() error { _, err := Open(fk, 0, false, 4, 100, flip(body, 9), nil); return err },
		"tag":                         func() error { _, err := Open(fk, 0, false, 4, 100, flip(body, len(body)-1), nil); return err },
		"position":                    func() error { _, err := Open(fk, 0, false, 4, 100, body, flip(pos, 0)); return err },
		"short body":                  func() error { _, err := Open(fk, 0, false, 4, 100, body[:MinBody-1], nil); return err },
	} {
		if err := f(); err == nil {
			t.Errorf("%s: tampered frame accepted", name)
		}
	}
	// A position moved from another frame of the same key does not open.
	f2 := f
	f2.Counter, f2.Seq = 18, 102
	body2, pos2, _ := Seal(fk, f2)
	if _, err := Open(fk, 0, false, 4, 100, body, pos2); err == nil {
		t.Error("a position from another frame was accepted")
	}
	if _, err := Open(fk, 0, false, 4, 102, body2, pos2); err != nil {
		t.Errorf("second frame: %v", err)
	}
}

func TestFrameNoncesNeverRepeat(t *testing.T) {
	seen := map[string]bool{}
	for _, keyID := range []uint32{1, 2, 1 << 31} {
		for counter := uint32(0); counter < 300; counter++ {
			for _, d := range []uint8{domainAudio, domainPosition} {
				n := string(FrameNonce(d, keyID, counter))
				if seen[n] {
					t.Fatalf("nonce repeated: key %d counter %d domain %d", keyID, counter, d)
				}
				seen[n] = true
			}
		}
	}
	// A terminator sent twice uses two counters: two different ciphertexts.
	fk, _ := FrameKey(bytes.Repeat([]byte{1}, 32), 1, 0, 1)
	b1, _, _ := Seal(fk, Frame{Terminator: true, Sender: 1, Seq: 8, KeyID: 1, Counter: 4})
	b2, _, _ := Seal(fk, Frame{Terminator: true, Sender: 1, Seq: 8, KeyID: 1, Counter: 5})
	if bytes.Equal(b1, b2) || len(b1) != MinBody {
		t.Fatal("the two terminator copies are identical")
	}
}

func TestReplayWindow(t *testing.T) {
	var r Replay
	accept := func(c uint32) bool {
		if !r.Check(c) {
			return false
		}
		r.Accept(c)
		return true
	}
	for _, c := range []uint32{5, 6, 8} {
		if !accept(c) {
			t.Fatalf("fresh counter %d refused", c)
		}
	}
	if accept(6) || accept(8) {
		t.Fatal("replay accepted")
	}
	if !accept(7) {
		t.Fatal("reordered counter refused")
	}
	if !accept(8 + ReplayWindow - 1 + 100) {
		t.Fatal("jump refused")
	}
	// The highest is now 363: 107 is 256 below it, out of the window; 108 the oldest inside.
	if accept(8 + 99) {
		t.Fatal("counter that slid out of the window accepted")
	}
	if !accept(8+100) || accept(8+100) {
		t.Fatal("edge of the window")
	}
	// Check alone never records.
	var q Replay
	if !q.Check(1) || !q.Check(1) {
		t.Fatal("Check recorded")
	}
	// Long runs across word boundaries.
	var w Replay
	for c := uint32(0); c < 1000; c += 3 {
		w.Accept(c)
	}
	for c := uint32(1000 - ReplayWindow); c < 1000; c++ {
		if w.Check(c) != (c%3 != 0) {
			t.Fatalf("counter %d: Check=%v", c, w.Check(c))
		}
	}
}

func TestErrors(t *testing.T) {
	if _, err := ParseDHPublic(make([]byte, 64)); !errors.Is(err, ErrBadDHKey) {
		t.Fatal(err)
	}
	if !ValidStream(0) || !ValidStream(30) || ValidStream(31) || !ValidStream(32) || ValidStream(33) {
		t.Fatal("ValidStream")
	}
}
