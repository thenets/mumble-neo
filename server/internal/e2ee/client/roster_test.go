package client

import (
	"slices"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/pb"
	"google.golang.org/protobuf/proto"
)

// The audiences of docs/e2ee.md section 4 against the router's rules
// (internal/voice/build.go): the cases of web/src/e2ee/roster.test.ts, on
// the same world, so both implementations compute the same sets.
//
//	0 root
//	├─ 1 A  (linked to 2; 2 linked to 4: transitive)
//	│   └─ 5 A1
//	│       └─ 6 A1a
//	├─ 2 B
//	├─ 3 C
//	└─ 4 D
func testRoster() *roster {
	r := newRoster()
	r.reset(1)
	ch := func(id, parent uint32, links ...uint32) {
		r.channel(&pb.ChannelState{ChannelId: id, Parent: proto.Uint32(parent), Links: links})
	}
	r.channel(&pb.ChannelState{ChannelId: 0, Name: proto.String("root")})
	ch(1, 0, 2)
	ch(2, 0, 4)
	ch(3, 0)
	ch(4, 0)
	ch(5, 1)
	ch(6, 5)
	u := func(s, c uint32, listening ...uint32) {
		r.user(&pb.UserState{Session: s, ChannelId: proto.Uint32(c), Listening: listening, Fingerprint: proto.String("fp")})
	}
	u(1, 1)
	u(2, 1)
	u(3, 2)
	u(4, 3, 4)
	u(5, 4)
	u(6, 5)
	u(7, 6)
	u(8, 3, 5)
	u(9, 0)
	return r
}

func sorted(m map[uint32]struct{}) []uint32 {
	out := sortedKeys(m)
	if out == nil {
		out = []uint32{}
	}
	return out
}

func want(t *testing.T, got map[uint32]struct{}, w ...uint32) {
	t.Helper()
	if w == nil {
		w = []uint32{}
	}
	if g := sorted(got); !slices.Equal(g, w) {
		t.Fatalf("audience %v, want %v", g, w)
	}
}

func TestRosterTarget0(t *testing.T) {
	// The link closure (both directions, transitive) and its listeners, not yourself.
	r := testRoster()
	want(t, r.audience(0, nil), 2, 3, 4, 5)
}

func TestRosterTarget0FollowsLinksAndMoves(t *testing.T) {
	r := testRoster()
	r.channel(&pb.ChannelState{ChannelId: 2, LinksRemove: []uint32{4}})
	want(t, r.audience(0, nil), 2, 3)
	r.channel(&pb.ChannelState{ChannelId: 3, LinksAdd: []uint32{1}}) // linked from the other end
	want(t, r.audience(0, nil), 2, 3, 4, 8)
	r.user(&pb.UserState{Session: 1, ChannelId: proto.Uint32(6)})
	want(t, r.audience(0, nil), 7)
	r.removeUser(7)
	want(t, r.audience(0, nil))
}

func TestRosterWhisperToSessions(t *testing.T) {
	r := testRoster()
	want(t, r.audience(1, []*pb.VoiceTargetSet_Target{{Sessions: []uint32{3, 99, 1}}}), 3)
}

func TestRosterShout(t *testing.T) {
	r := testRoster()
	tg := func(ch uint32, links, children bool) []*pb.VoiceTargetSet_Target {
		return []*pb.VoiceTargetSet_Target{{ChannelId: proto.Uint32(ch), Links: links, Children: children}}
	}
	want(t, r.audience(2, tg(1, false, false)), 2)
	want(t, r.audience(2, tg(1, false, true)), 2, 6, 7, 8)
	want(t, r.audience(2, tg(1, true, false)), 2, 3, 4, 5)
	// Children of the shouted channel only, not of the linked ones.
	want(t, r.audience(2, tg(2, true, true)), 2, 3, 4, 5)
	want(t, r.audience(2, tg(42, false, false)))
	want(t, r.audience(2, nil))
	// The group filter is ignored (a superset).
	g := tg(1, false, false)
	g[0].Group = "admin"
	want(t, r.audience(2, g), 2)
}

func TestRosterShareAudioAndLoopback(t *testing.T) {
	r := testRoster()
	want(t, r.audience(32, nil), 2)
	want(t, r.audience(31, nil))
}

func TestRosterAgreementKeyNeverReplaced(t *testing.T) {
	r := testRoster()
	k1 := &pb.E2EeKey{DhPublic: []byte{4, 1}, Signature: []byte{1}, IdentitySpki: []byte{1}}
	if !r.user(&pb.UserState{Session: 2, E2EeKey: k1}) || !r.user(&pb.UserState{Session: 2, E2EeKey: k1}) {
		t.Fatal("the same key tainted")
	}
	if r.user(&pb.UserState{Session: 2, E2EeKey: &pb.E2EeKey{DhPublic: []byte{4, 2}, Signature: []byte{1}, IdentitySpki: []byte{1}}}) {
		t.Fatal("a replaced key was accepted")
	}
	if got := r.users[2]; got.key.DhPublic[1] != 1 || !got.tainted {
		t.Fatal("the first key was replaced or the session not tainted")
	}
	if r.user(&pb.UserState{Session: 3, Fingerprint: proto.String("other")}) || !r.users[3].tainted {
		t.Fatal("a changed fingerprint did not taint")
	}
}
