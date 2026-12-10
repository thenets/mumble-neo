package state

import (
	"fmt"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/voice"
	"google.golang.org/protobuf/proto"
)

func shout(ch uint32, group string) *pb.VoiceTargetSet_Target {
	return &pb.VoiceTargetSet_Target{ChannelId: proto.Uint32(ch), Children: true, Links: true, Group: group}
}

// TestVoiceTargetFollowsACL: resolved voice targets are cached between
// snapshot rebuilds, but an ACL change re-resolves them.
func TestVoiceTargetFollowsACL(t *testing.T) {
	h := newHarness(t, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	far := h.newChannel(admin, 0, "Far")
	_, a := h.join("a")
	_, c := h.join("c")
	h.mustOK(c, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(far))})
	h.mustOK(a, &pb.VoiceTargetSet{Id: 2, Targets: []*pb.VoiceTargetSet_Target{{ChannelId: proto.Uint32(uint32(far))}}})
	if rc, err := h.a.opts.Router.Snapshot().Recipients(a.session, 2); err != nil || len(rc) != 1 {
		t.Fatalf("shout before the ACL change: %v %v", rc, err)
	}
	h.mustOK(a, &pb.UserStateChange{SelfMute: proto.Bool(true)}) // a rebuild that changes nothing relevant
	h.mustOK(a, &pb.UserStateChange{SelfMute: proto.Bool(false)})
	h.a.chans[far].acl.Entries = []model.ACLEntry{{ApplyHere: true, Group: "all", Deny: model.PermWhisper}}
	h.a.aclChanged()
	h.mustOK(a, &pb.UserStateChange{SelfMute: proto.Bool(false)}) // drain: publish the rebuilt snapshot
	if rc, err := h.a.opts.Router.Snapshot().Recipients(a.session, 2); err != nil || len(rc) != 0 {
		t.Fatalf("shout after Whisper was denied: %v %v", rc, err)
	}
}

// TestVoiceTargetTotalLimits: entries, whispered sessions and group filters
// are capped across all of a session's targets, after deduplication, so one
// session cannot make every snapshot rebuild resolve 30 x 32 entries.
func TestVoiceTargetTotalLimits(t *testing.T) {
	h := newHarness(t, nil)
	_, a := h.join("a")
	_, b := h.join("b")

	// Entries: two per target fill the budget over 16 targets.
	per := 2
	for id := 1; id <= voice.MaxTargetEntries/per; id++ {
		h.mustOK(a, &pb.VoiceTargetSet{Id: uint32(id), Targets: []*pb.VoiceTargetSet_Target{shout(0, ""), shout(0, "admin")}})
	}
	if got := h.code(a, &pb.VoiceTargetSet{Id: 30, Targets: []*pb.VoiceTargetSet_Target{shout(0, "")}}); got != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("entry %d over the per-session total: %v", voice.MaxTargetEntries+1, got)
	}
	// Redefining a target counts its new entries instead of its old ones.
	h.mustOK(a, &pb.VoiceTargetSet{Id: 1, Targets: []*pb.VoiceTargetSet_Target{shout(0, "")}})
	h.mustOK(a, &pb.VoiceTargetSet{Id: 30, Targets: []*pb.VoiceTargetSet_Target{shout(0, "")}})
	// Duplicate entries count once.
	h.mustOK(a, &pb.VoiceTargetSet{Id: 2, Targets: []*pb.VoiceTargetSet_Target{shout(0, ""), shout(0, ""), shout(0, ""), shout(0, "admin")}})
	if n := len(a.targets[2].Entries); n != 2 {
		t.Fatalf("duplicate entries kept: %d entries", n)
	}
	for id := 1; id <= 30; id++ {
		h.mustOK(a, &pb.VoiceTargetSet{Id: uint32(id)}) // clear
	}

	// Whispered sessions: deduplicated, then at most MaxTargetSessions in all.
	many := make([]uint32, 0, 256)
	for i := 0; i < 256; i++ {
		many = append(many, uint32(b.session))
	}
	h.mustOK(a, &pb.VoiceTargetSet{Id: 1, Targets: []*pb.VoiceTargetSet_Target{{Sessions: many}}})
	if n := len(a.targets[1].Entries[0].Sessions); n != 1 {
		t.Fatalf("duplicate sessions kept: %d", n)
	}
	ids := func(from, n int) []uint32 {
		var out []uint32
		for i := 0; i < n; i++ {
			out = append(out, uint32(from+i))
		}
		return out
	}
	h.mustOK(a, &pb.VoiceTargetSet{Id: 2, Targets: []*pb.VoiceTargetSet_Target{{Sessions: ids(1000, voice.MaxTargetSessions-1)}}})
	if got := h.code(a, &pb.VoiceTargetSet{Id: 3, Targets: []*pb.VoiceTargetSet_Target{{Sessions: ids(5000, 1)}}}); got != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("session %d over the per-session total: %v", voice.MaxTargetSessions+1, got)
	}
	h.mustOK(a, &pb.VoiceTargetSet{Id: 1})
	h.mustOK(a, &pb.VoiceTargetSet{Id: 2})

	// Distinct group filters.
	for g := 0; g < voice.MaxTargetGroups; g++ {
		h.mustOK(a, &pb.VoiceTargetSet{Id: uint32(g + 1), Targets: []*pb.VoiceTargetSet_Target{shout(0, fmt.Sprintf("g%d", g))}})
	}
	h.mustOK(a, &pb.VoiceTargetSet{Id: 10, Targets: []*pb.VoiceTargetSet_Target{shout(0, "g0")}}) // reused name
	if got := h.code(a, &pb.VoiceTargetSet{Id: 11, Targets: []*pb.VoiceTargetSet_Target{shout(0, "another")}}); got != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("group filter %d: %v", voice.MaxTargetGroups+1, got)
	}
}
