package state

import (
	"bytes"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/e2ee"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"google.golang.org/protobuf/proto"
)

func withE2eeKey(k *pb.E2EeKey) joinOpt { return func(j *Join) { j.E2eeKey = k } }

func testKey(b byte) *pb.E2EeKey {
	return &pb.E2EeKey{
		DhPublic:     bytes.Repeat([]byte{b}, e2ee.DHPublicSize),
		Signature:    bytes.Repeat([]byte{b + 1}, 64),
		IdentitySpki: bytes.Repeat([]byte{b + 2}, 91),
	}
}

func senderKeys(of func(*pb.ServerMessage) *pb.E2EeSenderKey, msgs []*pb.ServerMessage) []*pb.E2EeSenderKey {
	var out []*pb.E2EeSenderKey
	for _, m := range msgs {
		if k := of(m); k != nil {
			out = append(out, k)
		}
	}
	return out
}

func wrapped(b byte) []byte { return bytes.Repeat([]byte{b}, e2ee.WrappedSize) }

// The agreement key verified at the handshake is published, unchanged, in
// the session's UserState: in the joiner's own snapshot, in the join delta
// to everyone else, and in later joiners' snapshots.
func TestE2eeKeyInUserState(t *testing.T) {
	h := newHarness(t, nil)
	ka, kb := testKey(1), testKey(7)
	aConn, alice := h.join("alice", withE2eeKey(ka))
	mark := aConn.mark()
	bConn, bob := h.join("bob", withE2eeKey(kb))

	find := func(msgs []*pb.ServerMessage, s model.SessionID) *pb.E2EeKey {
		for _, us := range userStates(msgs, s) {
			if us.E2EeKey != nil {
				return us.E2EeKey
			}
		}
		return nil
	}
	if got := find(aConn.since(mark), bob.session); !proto.Equal(got, kb) {
		t.Fatalf("alice saw bob's key %v, want %v", got, kb)
	}
	if got := find(bConn.all(), alice.session); !proto.Equal(got, ka) {
		t.Fatalf("bob's snapshot has alice's key %v", got)
	}
	if got := find(bConn.all(), bob.session); !proto.Equal(got, kb) {
		t.Fatalf("bob's snapshot has his own key %v", got)
	}
	// A delta (a self-mute) does not repeat it.
	mark = aConn.mark()
	h.mustOK(bob, &pb.UserStateChange{SelfMute: proto.Bool(true)})
	for _, us := range userStates(aConn.since(mark), bob.session) {
		if us.E2EeKey != nil {
			t.Fatalf("delta repeats the key: %v", us)
		}
	}
}

func TestSenderKeysFanOut(t *testing.T) {
	h := newHarness(t, nil)
	aConn, alice := h.join("alice")
	bConn, bob := h.join("bob")
	cConn, carol := h.join("carol")

	ma, mb, mc := aConn.mark(), bConn.mark(), cConn.mark()
	reply := h.mustOK(alice, &pb.E2EeSenderKeys{Stream: 5, KeyId: 9, Entries: []*pb.E2EeSenderKeys_Entry{
		{Session: uint32(bob.session), Wrapped: wrapped(0xb0)},
		{Session: uint32(carol.session), Wrapped: wrapped(0xc0)},
		{Session: 999, Wrapped: wrapped(0xee)}, // not online: skipped
	}})
	if reply.GetResult().GetCode() != pb.Code_CODE_OK {
		t.Fatalf("reply %v", reply)
	}
	get := (*pb.ServerMessage).GetSenderKey
	for _, tc := range []struct {
		conn *tconn
		mark int
		want byte
	}{{bConn, mb, 0xb0}, {cConn, mc, 0xc0}} {
		got := senderKeys(get, tc.conn.since(tc.mark))
		if len(got) != 1 || got[0].Sender != uint32(alice.session) || got[0].Stream != 5 || got[0].KeyId != 9 ||
			!bytes.Equal(got[0].Wrapped, wrapped(tc.want)) {
			t.Fatalf("recipient got %v", got)
		}
	}
	if got := senderKeys(get, aConn.since(ma)); len(got) != 0 {
		t.Fatalf("the sender got its own key back: %v", got)
	}
	// Each recipient got only its own copy, before the sender's Result
	// (make before break: the Result means the keys are queued).
	seenKey := false
	for _, m := range bConn.since(mb) {
		if m.GetSenderKey() != nil {
			seenKey = true
		}
	}
	if !seenKey {
		t.Fatal("bob got no key")
	}
	msgs := aConn.since(ma)
	if len(msgs) == 0 || msgs[len(msgs)-1].GetResult() == nil {
		t.Fatalf("alice's last message is not the Result: %v", msgs)
	}

	// The share audio stream is distributable; loopback and others are not.
	if c := h.code(alice, &pb.E2EeSenderKeys{Stream: uint32(e2ee.StreamShareAudio), KeyId: 10,
		Entries: []*pb.E2EeSenderKeys_Entry{{Session: uint32(bob.session), Wrapped: wrapped(1)}}}); c != pb.Code_CODE_OK {
		t.Fatalf("share audio stream: %v", c)
	}
}

func TestSenderKeysValidation(t *testing.T) {
	h := newHarness(t, nil)
	_, alice := h.join("alice")
	_, bob := h.join("bob")
	b := uint32(bob.session)
	entry := func(s uint32, w []byte) *pb.E2EeSenderKeys_Entry {
		return &pb.E2EeSenderKeys_Entry{Session: s, Wrapped: w}
	}
	many := make([]*pb.E2EeSenderKeys_Entry, 1025)
	for i := range many {
		many[i] = entry(uint32(1000+i), wrapped(1))
	}
	for _, tc := range []struct {
		name string
		m    *pb.E2EeSenderKeys
	}{
		{"loopback stream", &pb.E2EeSenderKeys{Stream: uint32(e2ee.StreamLoopback), KeyId: 1, Entries: []*pb.E2EeSenderKeys_Entry{entry(b, wrapped(1))}}},
		{"stream 33", &pb.E2EeSenderKeys{Stream: 33, KeyId: 1, Entries: []*pb.E2EeSenderKeys_Entry{entry(b, wrapped(1))}}},
		{"key id 0", &pb.E2EeSenderKeys{Stream: 0, KeyId: 0, Entries: []*pb.E2EeSenderKeys_Entry{entry(b, wrapped(1))}}},
		{"no entries", &pb.E2EeSenderKeys{Stream: 0, KeyId: 1}},
		{"too many entries", &pb.E2EeSenderKeys{Stream: 0, KeyId: 1, Entries: many}},
		{"short wrapped", &pb.E2EeSenderKeys{Stream: 0, KeyId: 1, Entries: []*pb.E2EeSenderKeys_Entry{entry(b, wrapped(1)[:59])}}},
		{"long wrapped", &pb.E2EeSenderKeys{Stream: 0, KeyId: 1, Entries: []*pb.E2EeSenderKeys_Entry{entry(b, append(wrapped(1), 0))}}},
		{"for yourself", &pb.E2EeSenderKeys{Stream: 0, KeyId: 1, Entries: []*pb.E2EeSenderKeys_Entry{entry(uint32(alice.session), wrapped(1))}}},
		{"duplicate", &pb.E2EeSenderKeys{Stream: 0, KeyId: 1, Entries: []*pb.E2EeSenderKeys_Entry{entry(b, wrapped(1)), entry(b, wrapped(2))}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if c := h.code(alice, tc.m); c != pb.Code_CODE_INVALID_ARGUMENT {
				t.Fatalf("code %v", c)
			}
		})
	}
}

func TestKeyRequestRelay(t *testing.T) {
	h := newHarness(t, nil)
	_, alice := h.join("alice")
	bConn, bob := h.join("bob")
	mark := bConn.mark()
	h.mustOK(alice, &pb.E2EeKeyRequest{Session: uint32(bob.session)})
	var got []*pb.E2EeKeyRequest
	for _, m := range bConn.since(mark) {
		if r := m.GetKeyRequest(); r != nil {
			got = append(got, r)
		}
	}
	if len(got) != 1 || got[0].Session != uint32(alice.session) {
		t.Fatalf("bob got %v, want a request naming alice", got)
	}
	if c := h.code(alice, &pb.E2EeKeyRequest{Session: uint32(alice.session)}); c != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("to yourself: %v", c)
	}
	if c := h.code(alice, &pb.E2EeKeyRequest{Session: 4242}); c != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("unknown session: %v", c)
	}
}

// A key is never delivered to a session after it left, nor from a sender
// after its UserRemoved: the fan-out runs on the actor, in order.
func TestSenderKeysAfterLeave(t *testing.T) {
	h := newHarness(t, nil)
	_, alice := h.join("alice")
	bConn, bob := h.join("bob")
	h.a.remove(bob, pb.RemoveReason_REMOVE_REASON_LEFT, "", 0)
	h.a.afterDrain()
	mark := bConn.mark()
	h.mustOK(alice, &pb.E2EeSenderKeys{Stream: 0, KeyId: 1, Entries: []*pb.E2EeSenderKeys_Entry{{Session: uint32(bob.session), Wrapped: wrapped(1)}}})
	if got := senderKeys((*pb.ServerMessage).GetSenderKey, bConn.since(mark)); len(got) != 0 {
		t.Fatalf("a departed session got a key: %v", got)
	}
}
