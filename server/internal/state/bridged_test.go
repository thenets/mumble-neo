package state

import (
	"testing"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
)

func asBridged() joinOpt { return func(j *Join) { j.Bridged = true } }

// bridgedIn is UserState.bridged for session s in msgs: the last value set,
// and whether any message set it.
func bridgedIn(msgs []*pb.ServerMessage, s model.SessionID) (bridged, set bool) {
	for _, us := range userStates(msgs, s) {
		if us.Bridged != nil {
			bridged, set = us.GetBridged(), true
		}
	}
	return bridged, set
}

// UserState.bridged comes from Join.Bridged (the bridge's transport
// session), in the snapshot and the join delta, false for everyone else,
// and is not repeated in later deltas.
func TestBridgedInUserState(t *testing.T) {
	h := newHarness(t, nil)
	aConn, alice := h.join("alice")
	mark := aConn.mark()
	bConn, bob := h.join("bob", asBridged())

	if !bob.bridged || alice.bridged {
		t.Fatalf("client.bridged: alice %v, bob %v", alice.bridged, bob.bridged)
	}
	if got, set := bridgedIn(aConn.since(mark), bob.session); !set || !got {
		t.Fatalf("join delta to alice: bridged %v (set %v), want true", got, set)
	}
	if got, set := bridgedIn(bConn.all(), bob.session); !set || !got {
		t.Fatalf("bob's own snapshot: bridged %v (set %v), want true", got, set)
	}
	if got, set := bridgedIn(bConn.all(), alice.session); !set || got {
		t.Fatalf("bob's snapshot of alice: bridged %v (set %v), want false", got, set)
	}
	if got, set := bridgedIn(aConn.all(), alice.session); !set || got {
		t.Fatalf("alice's own snapshot: bridged %v (set %v), want false", got, set)
	}
	cConn, _ := h.join("carol")
	if got, set := bridgedIn(cConn.all(), bob.session); !set || !got {
		t.Fatalf("a later joiner's snapshot: bridged %v (set %v), want true", got, set)
	}

	// A delta does not repeat it.
	mark = aConn.mark()
	h.mustOK(bob, &pb.UserStateChange{SelfMute: proto.Bool(true)})
	if _, set := bridgedIn(aConn.since(mark), bob.session); set {
		t.Fatal("a delta repeats bridged")
	}
}

// No client message can set it: UserStateChange has no such field, and an
// unknown field 24 (UserState.bridged's number) smuggled into one is
// ignored, for yourself and for others.
func TestBridgedNotSettableByClient(t *testing.T) {
	h := newHarness(t, nil)
	aConn, alice := h.join("alice")
	_, bob := h.join("bob")
	h.admin(alice)

	for _, target := range []*client{alice, bob} {
		usc := &pb.UserStateChange{Session: uint32(target.session)}
		if target == alice {
			usc.SelfMute = proto.Bool(true)
		} else {
			usc.Mute = proto.Bool(true)
		}
		raw := usc.ProtoReflect().GetUnknown()
		raw = protowire.AppendTag(raw, 24, protowire.VarintType)
		raw = protowire.AppendVarint(raw, 1)
		usc.ProtoReflect().SetUnknown(raw)

		mark := aConn.mark()
		h.mustOK(alice, usc)
		if target.bridged {
			t.Fatalf("%s became bridged", target.name)
		}
		if got, set := bridgedIn(aConn.since(mark), target.session); set {
			t.Fatalf("delta for %s carries bridged=%v", target.name, got)
		}
	}
	for _, c := range h.a.clientList() {
		if us := h.a.userStateFull(c, nil); us.GetBridged() {
			t.Fatalf("%s is bridged in a fresh UserState", c.name)
		}
	}
}
