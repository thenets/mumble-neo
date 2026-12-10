package integration

import (
	"bytes"
	"errors"
	"testing"
	"time"

	e2eeclient "github.com/thenets/mumble-neo/server/internal/e2ee/client"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// The Go client state machine (internal/e2ee/client) through the real
// server, as the web client runs it: peers verify each other's agreement
// keys from the roster, a talker makes and distributes sender keys lazily,
// rekeys when someone leaves (at once) or joins (make before break), and a
// session that left can open nothing sealed after it left, nor a joiner
// anything sealed before it joined.

// e2eePeer joins with the e2ee state machine on.
func e2eePeer(t *testing.T, w *world, name string) *neoclient.Client {
	t.Helper()
	return w.Client(t, name, neoclient.Options{E2ee: &e2eeclient.Options{}})
}

// talker sends 20 ms frames of target 0 from c, numbered from seq, each
// carrying its seq in the Opus payload so a receiver can tell them apart.
type talker struct {
	t   *testing.T
	c   *neoclient.Client
	seq uint16
}

func voicePacket(seq uint16) []byte { return []byte{0xf8, byte(seq >> 8), byte(seq), 0x5a} }

// talk sends n frames 20 ms apart. Frames the client may not seal yet (just
// after a removal, inside the 100 ms coalescing interval) are skipped, as
// an encoder's frame would be.
func (tk *talker) talk(n int) (first uint16) {
	tk.t.Helper()
	first = tk.seq
	for range n {
		err := tk.c.SendEncrypted(wire.TargetNormal, tk.seq, voicePacket(tk.seq), false, nil)
		if err != nil && !errors.Is(err, e2eeclient.ErrWait) {
			tk.t.Fatalf("send: %v", err)
		}
		tk.seq += 2
		time.Sleep(20 * time.Millisecond)
	}
	return first
}

// decryptedSince waits until rx opened a frame from tx with seq >= from.
func decryptedSince(t *testing.T, rx, tx *neoclient.Client, from uint16) e2eeclient.Opened {
	t.Helper()
	var got e2eeclient.Opened
	deadline := time.Now().Add(wait)
	for time.Now().Before(deadline) {
		for _, o := range rx.Decrypted(tx.Session()) {
			if o.Seq >= from {
				if !bytes.Equal(o.Opus, voicePacket(o.Seq)) {
					t.Fatalf("%s decrypted the wrong plaintext", rx.Self().GetName())
				}
				got = o
				return got
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("%s decrypted nothing from %s at or after seq %d", rx.Self().GetName(), tx.Self().GetName(), from)
	return got
}

// ciphertextSince is what rx received from tx at or after seq, as relayed.
func ciphertextSince(rx, tx *neoclient.Client, from uint16) []neoclient.AudioFrame {
	var out []neoclient.AudioFrame
	for _, f := range rx.Frames(tx.Session()) {
		if f.Seq >= from {
			out = append(out, f)
		}
	}
	return out
}

// cannotOpen feeds frames to c's state machine and fails if any opens, now
// or after the hold time (a key arriving late would release it).
func cannotOpen(t *testing.T, c, tx *neoclient.Client, frames []neoclient.AudioFrame) {
	t.Helper()
	if len(frames) == 0 {
		t.Fatal("no frames to try")
	}
	before := len(c.Decrypted(tx.Session()))
	for _, f := range frames {
		_, st := c.E2ee().Open(e2eeclient.Received{Type: wire.TypeVoice, Context: f.Context, Sender: f.Sender, Seq: f.Seq, Terminator: f.Terminator, Body: f.Body})
		if st == e2eeclient.StatusOpened {
			t.Fatalf("%s opened a frame (seq %d) it must not", c.Self().GetName(), f.Seq)
		}
	}
	time.Sleep(2500 * time.Millisecond) // past the 2 s hold
	for _, o := range c.Decrypted(tx.Session())[before:] {
		for _, f := range frames {
			if o.Seq == f.Seq {
				t.Fatalf("%s opened held frame %d later", c.Self().GetName(), o.Seq)
			}
		}
	}
}

func TestE2eeClientRekeyThroughServer(t *testing.T) {
	w := newWorld(t)
	admin := w.admin(t, "admin")
	away := mkChannel(t, admin, 0, "Away")
	move(t, admin, away)

	alice := e2eePeer(t, w, "alice")
	bob := e2eePeer(t, w, "bob")
	carol := e2eePeer(t, w, "carol")
	for _, c := range []*neoclient.Client{alice, bob, carol} {
		if _, err := c.WaitUser("carol", wait); err != nil {
			t.Fatal(err)
		}
	}
	tk := &talker{t: t, c: alice, seq: 100}

	// Everyone in the root channel hears alice; the server relayed only
	// ciphertext.
	start := tk.talk(5)
	decryptedSince(t, bob, alice, start)
	decryptedSince(t, carol, alice, start)
	for _, f := range ciphertextSince(bob, alice, start) {
		if bytes.Contains(f.Body, voicePacket(f.Seq)) {
			t.Fatal("the server relayed plaintext")
		}
	}
	k1 := alice.E2ee().Stats().Streams[0]
	if k1.Audience != 2 {
		t.Fatalf("alice's stream 0: %+v", k1)
	}
	preJoin := ciphertextSince(bob, alice, start)

	// Carol leaves: alice's next key leaves her out, at once.
	move(t, carol, away, alice, bob)
	afterLeave := tk.talk(10)
	decryptedSince(t, bob, alice, afterLeave)
	k2 := alice.E2ee().Stats().Streams[0]
	if k2.KeyID <= k1.KeyID || k2.Audience != 1 {
		t.Fatalf("no rekey on leave: %+v then %+v", k1, k2)
	}
	if n := neoclient.Count(carol, func(k *pb.E2EeSenderKey) bool { return k.Sender == alice.Session() && k.KeyId >= k2.KeyID }); n != 0 {
		t.Fatalf("carol was sent %d keys made after she left", n)
	}
	// What bob received after the move is nothing carol can open.
	cannotOpen(t, carol, alice, ciphertextSince(bob, alice, afterLeave))

	// Dave joins: alice rekeys for him (make before break: bob keeps
	// hearing throughout), and he can open nothing from before.
	dave := e2eePeer(t, w, "dave")
	if _, err := alice.WaitUser("dave", wait); err != nil {
		t.Fatal(err)
	}
	afterJoin := tk.talk(15)
	decryptedSince(t, dave, alice, afterJoin)
	decryptedSince(t, bob, alice, afterJoin)
	k3 := alice.E2ee().Stats().Streams[0]
	if k3.KeyID <= k2.KeyID || k3.Audience != 2 {
		t.Fatalf("no rekey on join: %+v then %+v", k2, k3)
	}
	cannotOpen(t, dave, alice, preJoin)

	// Nothing failed authentication anywhere: every drop was a missing key.
	for _, c := range []*neoclient.Client{bob, carol, dave} {
		if st := c.E2ee().Stats(); st.AuthFailed != 0 || st.Replayed != 0 || st.WrongContext != 0 {
			t.Fatalf("%s: %+v", c.Self().GetName(), st)
		}
	}
}
