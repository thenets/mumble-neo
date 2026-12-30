package integration

import (
	"bytes"
	"cmp"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/neotest"
	"github.com/thenets/mumble-neo/server/internal/netimpair"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/transcode"
	"github.com/thenets/mumble-neo/server/internal/voiceprobe"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// TestScreenShareLayers: a share with two client layers and three temporal
// layers. Both viewers start on the small layer; the viewer on a good link
// is moved up to the large one with every temporal layer, the viewer
// behind a thin link (its estimate far below the large layer's need) stays
// on the small one. The relay rebuilds K and T, and each viewer's 0x14 gop
// increases across layers. Transcoding is pinned off: with it the share
// would list a third, transcoded layer (docs/protocol.md section 9) and the
// slow viewer would be moved onto it, so the result would depend on whether
// ffmpeg is on the PATH (TestScreenShareTranscodedLayer covers that case).
func TestScreenShareLayers(t *testing.T) {
	w := newWorld(t, neotest.Options{Configure: func(c *config.Config) { c.VideoTranscode = "off" }})
	w.InProcess(t, "the video relay's per-viewer layer state (Manager().Video().ViewerState)")
	alice := sharer(w, t, "alice", 1)
	fast := sharer(w, t, "fast", 2)
	// The slow link is a real bottleneck (DownRate, about 300 kbit/s), below
	// the small layer's full rate: on it the slow viewer's estimate reads the
	// link, and the only up step a stale estimate allows is a probe of the
	// small layer's top temporal layer, which fills the link again (a probe
	// of the large layer needs the top temporal layer held for a calm period
	// first). It used to be Config.Bandwidth, which only delays each packet
	// and limits nothing: the small layer at every temporal layer fit, the
	// estimate read 0.4-1.3 Mbit/s from whatever samples happened to count,
	// and when none counted for Tuning.EstimateMaxAge (10 s) up() probed the
	// large layer, as it should, and the switch was made over that link. The
	// slow viewer then ended on layer 0, or targeting it.
	p := w.Impair(t, netimpair.Config{DownRate: 300_000, Latency: 10 * time.Millisecond})
	slow := w.ClientVia(t, p.Addr, "slow", neoclient.Options{ProbeID: 3, ScreenShare: true, StreamReceiveWindow: 32 << 10})

	id, err := alice.ShareStart(ctx(t), &pb.ScreenShareStart{
		Codec: "vp09.00.10.08", CodedWidth: 1280, CodedHeight: 720, Framerate: 30, TemporalLayers: 3,
		Layers: []*pb.ScreenShareLayer{{Width: 1280, Height: 720, Bitrate: 3_000_000}, {Width: 320, Height: 180, Bitrate: 500_000}},
	})
	if err != nil {
		t.Fatal(err)
	}
	fast.AwaitState(t, wait, "the layered share", func(s *neoclient.State) bool {
		ss := s.UserNamed("alice").ScreenShare
		return ss.GetShareId() == id && len(ss.GetLayers()) == 2 && ss.GetTemporalLayers() == 3
	})
	mark := alice.Mark()
	for _, v := range []*neoclient.Client{fast, slow} {
		if err := v.Watch(ctx(t), alice.Session(), true); err != nil {
			t.Fatal(err)
		}
	}
	// A watch asks for a keyframe of the small layer.
	neoclient.AwaitSince(t, alice, mark, wait, func(kr *pb.KeyframeRequest) bool { return kr.ShareId == id && kr.Layer == 1 })

	// 30 fps on both layers, T pattern 0,2,1,2, a keyframe every second on
	// each (a new 0x04 stream per layer and keyframe), and, like a real
	// sharer, a keyframe of a layer soon after a KeyframeRequest for it
	// (docs/protocol.md, KeyframeRequest). That answer is what an up switch
	// relies on: the scheduled keyframes of both layers arrive together, a
	// new GOP of the layer being watched abandons an up switch still being
	// written (TestUpSwitchStartsOverOnANewGOP), and the relay asks for the
	// target's keyframe again. A sharer that never answered left the fast
	// viewer on the small layer whenever the server lost that race every
	// second, as it did on a loaded CI runner under -race.
	big := []string{"s720-00", "s720-01", "s720-02", "s720-03", "s720-04"}
	small := []string{"s320-00", "s320-01", "s320-02", "s320-03", "s320-04", "s320-05", "s320-06", "s320-07"}
	tPattern := [4]uint8{0, 2, 1, 2}
	var ups [2]*neoclient.VideoUp
	var gops [2]uint32
	var pos [2]int // frames since the layer's last keyframe
	var asked [2]int
	askedFor := func(layer int) int {
		return neoclient.Count(alice, func(kr *pb.KeyframeRequest) bool { return kr.ShareId == id && kr.Layer == uint32(layer) })
	}
	for layer := range asked {
		asked[layer] = askedFor(layer)
	}
	const seconds = 14
	for i := 0; i < seconds*30; i++ {
		for layer, names := range [2][]string{big, small} {
			key := i%30 == 0
			if n := askedFor(layer); n != asked[layer] {
				asked[layer], key = n, true
			}
			if key {
				if ups[layer] != nil {
					if err := ups[layer].Close(); err != nil {
						t.Fatal(err)
					}
				}
				gops[layer]++
				if ups[layer], err = alice.OpenVideoUpLayer(id, uint8(layer), gops[layer]); err != nil {
					t.Fatal(err)
				}
				pos[layer] = 0
			}
			n := pos[layer]
			pos[layer]++
			f := wire.VideoFrame{Keyframe: n == 0, TS: uint32(n) * 33333}
			if n == 0 {
				f.Data = vp9Vector(t, "real/"+names[0]+".bin")
			} else {
				f.Temporal = tPattern[n%4]
				f.Data = vp9Vector(t, "real/"+names[1+(n-1)%(len(names)-1)]+".bin")
			}
			if err := ups[layer].WriteFrame(f); err != nil {
				t.Fatal(err)
			}
		}
		time.Sleep(33 * time.Millisecond)
	}
	for _, u := range ups {
		_ = u.Close()
	}

	relay := w.Manager().Video()
	fs, _ := relay.ViewerState(id, model.SessionID(fast.Session()))
	ss, _ := relay.ViewerState(id, model.SessionID(slow.Session()))
	t.Logf("fast viewer %+v, slow viewer %+v", fs, ss)
	if fs.Layer != 0 || fs.MaxTemporal != 2 {
		t.Fatalf("fast viewer on layer %d, T <= %d", fs.Layer, fs.MaxTemporal)
	}
	if ss.Layer != 1 || ss.Target != 1 {
		t.Fatalf("slow viewer on layer %d (target %d)", ss.Layer, ss.Target)
	}

	// What the viewers received agrees. Streams are taken in gop order: the
	// client records each 0x14 when its header is read, on the stream's own
	// goroutine, so under load a newer stream can be recorded first; the gop
	// is what tells a viewer which stream is newer (docs/protocol.md
	// section 9), and it must still be strictly increasing.
	check := func(c *neoclient.Client) (layers []uint8, maxT uint8) {
		var last uint32
		gs := c.VideoGOPs(alice.Session())
		slices.SortStableFunc(gs, func(a, b neoclient.VideoGOP) int { return cmp.Compare(a.Header.GOP, b.Header.GOP) })
		for _, g := range gs {
			if len(g.Frames) == 0 {
				continue
			}
			if g.Header.ShareID != id || g.Header.GOP <= last || g.Header.Layer > 1 || !g.Frames[0].Keyframe {
				t.Fatalf("%s: stream %+v after gop %d", c.Self().GetName(), g.Header, last)
			}
			last = g.Header.GOP
			layers = append(layers, g.Header.Layer)
			for _, f := range g.Frames[1:] {
				if f.Keyframe {
					t.Fatalf("%s: keyframe inside a stream", c.Self().GetName())
				}
				maxT = max(maxT, f.Temporal)
			}
		}
		return layers, maxT
	}
	fl, fmaxT := check(fast)
	if fl[0] != 1 || fl[len(fl)-1] != 0 || fmaxT != 2 {
		t.Fatalf("fast viewer: layers %v, highest T %d", fl, fmaxT)
	}
	sl, _ := check(slow)
	for _, l := range sl {
		if l != 1 {
			t.Fatalf("slow viewer: layers %v", sl)
		}
	}
	for _, c := range []*neoclient.Client{alice, fast, slow} {
		if v := c.Violations(); len(v) != 0 {
			t.Fatalf("%s: violations %v", c.Self().GetName(), v)
		}
	}
}

// TestScreenShareTranscodedLayer: with -video-transcode on, ScreenShareInfo
// lists the sender's client layers and then the server's transcoded one
// (docs/protocol.md section 9, "Transcoded layer"), and the temporal layers
// stay the sender's. Skipped without an ffmpeg that can encode VP9.
func TestScreenShareTranscodedLayer(t *testing.T) {
	path, err := exec.LookPath("ffmpeg")
	if err == nil {
		err = transcode.Available(path)
	}
	if err != nil {
		t.Skipf("no usable ffmpeg: %v", err)
	}
	w := newWorld(t, neotest.Options{Configure: func(c *config.Config) { c.VideoTranscode = "on"; c.FFmpeg = path }})
	alice := sharer(w, t, "alice", 1)
	bob := sharer(w, t, "bob", 2)
	id, err := alice.ShareStart(ctx(t), &pb.ScreenShareStart{
		Codec: "vp09.00.10.08", CodedWidth: 1280, CodedHeight: 720, Framerate: 30, TemporalLayers: 3,
		Layers: []*pb.ScreenShareLayer{{Width: 1280, Height: 720, Bitrate: 3_000_000}, {Width: 320, Height: 180, Bitrate: 500_000}},
	})
	if err != nil {
		t.Fatal(err)
	}
	bob.AwaitState(t, wait, "the share with its transcoded layer", func(s *neoclient.State) bool {
		ss := s.UserNamed("alice").ScreenShare
		return ss.GetShareId() == id && len(ss.GetLayers()) == 3
	})
	ss := bob.UserNamed("alice").ScreenShare
	ls := ss.GetLayers()
	if ss.GetTemporalLayers() != 3 ||
		ls[0].GetWidth() != 1280 || ls[0].GetHeight() != 720 || ls[0].GetTranscoded() ||
		ls[1].GetWidth() != 320 || ls[1].GetHeight() != 180 || ls[1].GetTranscoded() ||
		ls[2].GetWidth() != 320 || ls[2].GetHeight() != 180 || !ls[2].GetTranscoded() {
		t.Fatalf("advertised share %v", ss)
	}
}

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

// sharer joins with the screen-share-v2 capability.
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
	w.InProcess(t, "the video relay's share list (Manager().Video().Snapshot)")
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
