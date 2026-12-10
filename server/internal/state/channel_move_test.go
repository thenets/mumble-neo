package state

import (
	"testing"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"google.golang.org/protobuf/proto"
)

// Administration > Channels moves a channel by drag and drop (or Move into…)
// as one ChannelUpdate with the new parent and position, then renumbers the
// new siblings with position-only updates.

func TestChannelDropSequence(t *testing.T) {
	h := newHarness(t, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	lobby := h.newChannel(admin, 0, "Lobby")
	gaming := h.newChannel(admin, 0, "Gaming")
	squad := h.newChannel(admin, gaming, "Squad")
	h.mustOK(admin, &pb.ChannelUpdate{ChannelId: uint32(lobby), Position: proto.Int32(0)})
	h.mustOK(admin, &pb.ChannelUpdate{ChannelId: uint32(gaming), Position: proto.Int32(1)})

	// Drop Squad before Lobby: Squad to root at 0, then Lobby 1, Gaming 2.
	h.mustOK(admin, &pb.ChannelUpdate{ChannelId: uint32(squad), Parent: proto.Uint32(0), Position: proto.Int32(0)})
	h.mustOK(admin, &pb.ChannelUpdate{ChannelId: uint32(lobby), Position: proto.Int32(1)})
	h.mustOK(admin, &pb.ChannelUpdate{ChannelId: uint32(gaming), Position: proto.Int32(2)})
	for id, want := range map[model.ChannelID][2]int32{squad: {0, 0}, lobby: {0, 1}, gaming: {0, 2}} {
		ch := h.a.chans[id]
		if int32(ch.Parent) != want[0] || ch.Position != want[1] {
			t.Errorf("channel %d: parent %d position %d, want %v", id, ch.Parent, ch.Position, want)
		}
	}
	// Drop Gaming into Lobby (nest), persisted.
	h.mustOK(admin, &pb.ChannelUpdate{ChannelId: uint32(gaming), Parent: proto.Uint32(uint32(lobby)), Position: proto.Int32(0)})
	chs, _ := h.st.Channels(ctxT(t))
	for _, ch := range chs {
		if ch.ID == gaming && (ch.Parent != lobby || ch.Position != 0) {
			t.Fatalf("stored %+v", ch)
		}
	}
	// Into its own subtree: refused.
	if got := h.code(admin, &pb.ChannelUpdate{ChannelId: uint32(lobby), Parent: proto.Uint32(uint32(gaming))}); got != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("into own subtree: %v", got)
	}
}

func TestChannelMoveNeedsAdmin(t *testing.T) {
	h := newHarness(t, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	_, user := h.join("user")
	a := h.newChannel(admin, 0, "A")
	b := h.newChannel(admin, 0, "B")
	if got := h.code(user, &pb.ChannelUpdate{ChannelId: uint32(a), Parent: proto.Uint32(uint32(b))}); got != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("unprivileged nest: %v", got)
	}
	if got := h.code(user, &pb.ChannelUpdate{ChannelId: uint32(a), Position: proto.Int32(3)}); got != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("unprivileged reorder: %v", got)
	}
	if ch := h.a.chans[a]; ch.Parent != 0 || ch.Position != 0 {
		t.Fatalf("changed anyway: %+v", ch.Channel)
	}
}
