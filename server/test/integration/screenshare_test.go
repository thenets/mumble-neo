package integration

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/mumble-neo/server/internal/neoclient"
	"github.com/mumble-neo/server/internal/pb"
	"github.com/mumble-neo/server/internal/voiceprobe"
	"github.com/mumble-neo/server/internal/wire"
)

// Screen sharing end to end (docs/protocol.md section 9) on the production
// backend: real Chromium VP9 frames from the validator's golden vectors
// relayed between neoclient peers.

func vp9Vector(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("../../internal/vp9/testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// realGOP is keyframe s320-00 plus n deltas of the same 320x180 sequence.
func realGOP(t *testing.T, n int) []wire.VideoFrame {
	frames := []wire.VideoFrame{{Keyframe: true, Data: vp9Vector(t, "real/s320-00.bin")}}
	for i := 1; i <= n; i++ {
		frames = append(frames, wire.VideoFrame{TS: uint32(i) * 33333, Data: vp9Vector(t, fmt.Sprintf("real/s320-%02d.bin", i))})
	}
	return frames
}

// sharer joins with the screen-share-v1 capability.
func sharer(w *world, t *testing.T, name string, probe byte) *neoclient.Client {
	return w.probe(t, name, probe, neoclient.Options{ScreenShare: true})
}

// gopsDone counts the finished GOPs from sender (for WaitVideo conditions,
// which run under the client's lock).
func gopsDone(gops []*neoclient.VideoGOP, sender uint32) int {
	n := 0
	for _, g := range gops {
		if g.Done && g.Header.Sender == sender {
			n++
		}
	}
	return n
}

func TestScreenShareEndToEnd(t *testing.T) {
	w := newWorld(t)
	admin := w.admin(t, "admin")
	room := mkChannel(t, admin, 0, "Room")
	alice := sharer(w, t, "alice", 1)
	bob := sharer(w, t, "bob", 2)
	carol := sharer(w, t, "carol", 3)
	move(t, carol, room, alice, bob)

	id, err := alice.ShareStart(ctx(t), &pb.ScreenShareStart{
		Codec: "vp09.00.10.08", CodedWidth: 320, CodedHeight: 180, Framerate: 30, HasAudio: true, AudioChannels: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	carol.AwaitState(t, wait, "alice's share in carol's mirror", func(s *neoclient.State) bool {
		return s.UserNamed("alice").ScreenShare.GetShareId() == id
	})

	// Watching needs the sharer's channel.
	if err := carol.Watch(ctx(t), alice.Session(), true); neoclient.CodeOf(err) != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("watch from another channel: %v", err)
	}
	mark := alice.Mark()
	if err := bob.Watch(ctx(t), alice.Session(), true); err != nil {
		t.Fatal(err)
	}
	neoclient.AwaitSince(t, alice, mark, wait, func(kr *pb.KeyframeRequest) bool { return kr.ShareId == id })
	move(t, carol, 0, alice, bob)
	if err := carol.Watch(ctx(t), alice.Session(), true); err != nil {
		t.Fatal(err)
	}

	// One GOP reaches both viewers byte for byte; voice keeps flowing next
	// to it, and share audio does not ride the voice path: alice is
	// self-muted, her share audio still arrives, her voice does not.
	gop := realGOP(t, 7)
	from := alice.Session()
	if _, err := alice.SendVideoGOP(id, 1, gop...); err != nil {
		t.Fatal(err)
	}
	for _, rx := range []*neoclient.Client{bob, carol} {
		rx.AwaitVideo(t, wait, "GOP 1", func(gs []*neoclient.VideoGOP) bool { return gopsDone(gs, from) == 1 })
		g := rx.VideoGOPs(alice.Session())[0]
		if g.Header.ShareID != id || g.Header.GOP != 1 || len(g.Frames) != len(gop) {
			t.Fatalf("GOP %+v with %d frames", g.Header, len(g.Frames))
		}
		for i, f := range g.Frames {
			if !bytes.Equal(f.Data, gop[i].Data) || f.Keyframe != (i == 0) {
				t.Fatalf("frame %d altered", i)
			}
		}
	}
	change(t, alice, &pb.UserStateChange{SelfMute: yes})
	opus := voiceprobe.Frame(9, 1) // an encrypted body, as far as the server can tell
	for seq := uint16(0); seq < 10; seq += 2 {
		if err := alice.SendShareAudio(seq, opus, false, false); err != nil {
			t.Fatal(err)
		}
		_ = alice.SendProbe(wire.TargetNormal)
		time.Sleep(20 * time.Millisecond)
	}
	for _, rx := range []*neoclient.Client{bob, carol} {
		if err := rx.WaitShareAudio(alice.Session(), 5, wait); err != nil {
			t.Fatalf("%s: share audio: %v", rx.Self().GetName(), err)
		}
		rx.ExpectNoNewAudioFrom(t, alice.Session(), 0, quiet)
	}
	if n := len(admin.ShareAudio(alice.Session())); n != 0 {
		t.Fatalf("share audio reached a non-subscriber (%d)", n)
	}

	// bob leaves the channel: his subscription ends, carol's stays.
	move(t, bob, room, alice, carol)
	if _, err := alice.SendVideoGOP(id, 2, realGOP(t, 3)...); err != nil {
		t.Fatal(err)
	}
	carol.AwaitVideo(t, wait, "GOP 2", func(gs []*neoclient.VideoGOP) bool { return gopsDone(gs, from) == 2 })
	time.Sleep(quiet)
	if n := len(bob.VideoGOPs(alice.Session())); n != 1 {
		t.Fatalf("bob got %d GOPs after leaving the channel", n)
	}

	// A late joiner's snapshot carries the share; alice moving ends it for
	// everyone in the move delta.
	dave := sharer(w, t, "dave", 4)
	if dave.UserNamed("alice").ScreenShare.GetShareId() != id {
		t.Fatal("snapshot lacks the share")
	}
	move(t, alice, room, bob, carol, dave)
	for _, o := range []*neoclient.Client{bob, carol, dave, admin} {
		o.AwaitState(t, wait, "share ended", func(s *neoclient.State) bool { return s.UserNamed("alice").ScreenShare == nil })
	}
	for _, c := range []*neoclient.Client{alice, bob, carol, dave, admin} {
		if v := c.Violations(); len(v) != 0 {
			t.Fatalf("%s: violations %v", c.Self().GetName(), v)
		}
	}
}

// TestScreenShareSharerLeaves: a sharer's disconnect ends the share; its
// viewers' open GOP stream is reset.
func TestScreenShareSharerLeaves(t *testing.T) {
	w := newWorld(t)
	alice := sharer(w, t, "alice", 1)
	bob := sharer(w, t, "bob", 2)
	id, err := alice.ShareStart(ctx(t), &pb.ScreenShareStart{Codec: "vp09.00.10.08", CodedWidth: 320, CodedHeight: 180, Framerate: 30})
	if err != nil {
		t.Fatal(err)
	}
	if err := bob.Watch(ctx(t), alice.Session(), true); err != nil {
		t.Fatal(err)
	}
	// A GOP left open: bob's stream stays open too.
	if _, err := alice.WriteVideoGOP(id, 1, realGOP(t, 2)...); err != nil {
		t.Fatal(err)
	}
	bob.AwaitVideo(t, wait, "the open GOP", func(gs []*neoclient.VideoGOP) bool { return len(gs) == 1 && len(gs[0].Frames) == 3 })
	sess := alice.Session()
	alice.Close()
	// 0x13 when the share ends first, 0x11 when the relay sees alice's 0x04
	// die with her session first.
	bob.AwaitVideo(t, wait, "a reset when the sharer left", func(gs []*neoclient.VideoGOP) bool {
		return gs[0].Reset == wire.VideoResetEnded || gs[0].Reset == wire.VideoResetSuperseded
	})
	if err := bob.WaitGone("alice", wait); err != nil {
		t.Fatal(err)
	}
	if _, _, ok := w.Manager().Video().Snapshot().Viewers(id); ok {
		t.Fatalf("share of departed session %d still relayed", sess)
	}
}

// TestScreenShareModes: the web client's two share modes need nothing of the
// server beyond framerate 1..max_fps: a High quality share (declared 5 fps,
// frames 200 ms apart) and, restarted in place, a Fast one (declared 30 fps,
// frames on a 33.3 ms clock, the same picture sent again while the screen is
// still) both pass the validator and reach the viewer, who keeps watching
// across the restart without a new ScreenShareWatch.
func TestScreenShareModes(t *testing.T) {
	w := newWorld(t)
	alice := sharer(w, t, "alice", 1)
	bob := sharer(w, t, "bob", 2)
	from := alice.Session()

	hq, err := alice.ShareStart(ctx(t), &pb.ScreenShareStart{Codec: "vp09.00.10.08", CodedWidth: 320, CodedHeight: 180, Framerate: 5})
	if err != nil {
		t.Fatal(err)
	}
	bob.AwaitState(t, wait, "the 5 fps share", func(s *neoclient.State) bool {
		return s.UserNamed("alice").ScreenShare.GetShareId() == hq && s.UserNamed("alice").ScreenShare.GetFramerate() == 5
	})
	if err := bob.Watch(ctx(t), from, true); err != nil {
		t.Fatal(err)
	}
	slow := realGOP(t, 4)
	for i := range slow {
		slow[i].TS = uint32(i) * 200_000
	}
	if _, err := alice.SendVideoGOP(hq, 1, slow...); err != nil {
		t.Fatal(err)
	}
	bob.AwaitVideo(t, wait, "the 5 fps GOP", func(gs []*neoclient.VideoGOP) bool { return gopsDone(gs, from) == 1 })

	fast, err := alice.ShareStart(ctx(t), &pb.ScreenShareStart{Codec: "vp09.00.10.08", CodedWidth: 320, CodedHeight: 180, Framerate: 30})
	if err != nil {
		t.Fatal(err)
	}
	bob.AwaitState(t, wait, "the 30 fps share", func(s *neoclient.State) bool {
		return s.UserNamed("alice").ScreenShare.GetShareId() == fast && s.UserNamed("alice").ScreenShare.GetFramerate() == 30
	})
	// A still screen on the frame clock: the last delta again, slot after slot.
	clock := realGOP(t, 3)
	last := clock[len(clock)-1].Data
	for i := 0; i < 20; i++ {
		clock = append(clock, wire.VideoFrame{Data: last})
	}
	for i := range clock {
		clock[i].TS = uint32(float64(i) * 1e6 / 30)
	}
	if _, err := alice.SendVideoGOP(fast, 2, clock...); err != nil {
		t.Fatal(err)
	}
	bob.AwaitVideo(t, wait, "the 30 fps GOP", func(gs []*neoclient.VideoGOP) bool { return gopsDone(gs, from) == 2 })
	gs := bob.VideoGOPs(from)
	g := gs[len(gs)-1]
	if g.Header.ShareID != fast || len(g.Frames) != len(clock) {
		t.Fatalf("fast GOP %+v with %d frames, want share %d with %d", g.Header, len(g.Frames), fast, len(clock))
	}
	for i, f := range g.Frames {
		if f.TS != clock[i].TS {
			t.Fatalf("frame %d ts %d, want %d", i, f.TS, clock[i].TS)
		}
	}
	for _, c := range []*neoclient.Client{alice, bob} {
		if v := c.Violations(); len(v) != 0 {
			t.Fatalf("%s: violations %v", c.Self().GetName(), v)
		}
	}
}
