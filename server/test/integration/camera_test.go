package integration

import (
	"bytes"
	"cmp"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/neotest"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Camera video end to end (docs/protocol.md section 12) on the production
// backend: real Chromium VP9 frames relayed on 0x05/0x15 between neoclient
// peers, next to screen shares and to clients that only speak
// screen-share-v2.

// camUser joins with camera-v1 and screen-share-v2.
func camUser(w *world, t *testing.T, name string, probe byte) *neoclient.Client {
	return w.probe(t, name, probe, neoclient.Options{Camera: true, ScreenShare: true})
}

// cam320 is a one-layer 320x180 camera (the real/s320 vectors).
func cam320() *pb.CameraStart {
	return &pb.CameraStart{Codec: "vp09.00.10.08", CodedWidth: 320, CodedHeight: 180, Framerate: 30}
}

// camGOPs counts the finished 0x15 GOPs from sender.
func camGOPs(gops []*neoclient.VideoGOP, sender uint32) int {
	n := 0
	for _, g := range gops {
		if g.Done && g.Camera && g.Header.Sender == sender {
			n++
		}
	}
	return n
}

func noViolations(t *testing.T, cs ...*neoclient.Client) {
	t.Helper()
	for _, c := range cs {
		if v := c.Violations(); len(v) != 0 {
			t.Fatalf("%s: violations %v", c.Self().GetName(), v)
		}
	}
}

// TestCameraEndToEnd: start and stop, UserState.camera in the snapshot and
// in deltas (to every client, old ones included), watching and frames on
// 0x15, a camera and a screen share live at once from one user, the
// capability gate (an old client is refused and never sent camera video),
// the Camera permission, the per-channel cap, a relay (WebSocket) sender
// and viewer, and a channel move ending the camera.
func TestCameraEndToEnd(t *testing.T) {
	w := newWorld(t, neotest.Options{Configure: func(c *config.Config) { c.MaxCamerasPerChannel = 3; c.VideoTranscode = "off" }})
	admin := w.admin(t, "admin")
	room := mkChannel(t, admin, 0, "Room")
	alice := camUser(w, t, "alice", 1)
	bob := camUser(w, t, "bob", 2)
	old := sharer(w, t, "old", 3) // screen-share-v2 only, like the native clients
	relay := w.RelayClient(t, "relay", neoclient.Options{ProbeID: 4, Camera: true})

	id, err := alice.CameraStart(ctx(t), cam320())
	if err != nil {
		t.Fatal(err)
	}
	for _, o := range []*neoclient.Client{bob, old, relay, admin} {
		o.AwaitState(t, wait, "alice's camera", func(s *neoclient.State) bool {
			c := s.UserNamed("alice").Camera
			return c.GetShareId() == id && c.GetWidth() == 320 && len(c.GetLayers()) == 1
		})
	}
	// A late joiner's snapshot carries it.
	late := sharer(w, t, "late", 5)
	if late.UserNamed("alice").Camera.GetShareId() != id {
		t.Fatal("snapshot lacks the camera")
	}

	// The old client: refused, and its 0x05 streams are reset with 0x13.
	if err := old.WatchCamera(ctx(t), alice.Session(), true, nil); neoclient.CodeOf(err) != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("old client CameraWatch: %v", err)
	}
	if _, err := old.CameraStart(ctx(t), cam320()); neoclient.CodeOf(err) != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("old client CameraStart: %v", err)
	}
	u, err := old.OpenCameraUp(id, 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	if code, err := u.WaitReset(wait); err != nil || code != wire.VideoResetEnded {
		t.Fatalf("old client 0x05: code %#x, %v", code, err)
	}

	// A screen share at the same time, in its own field and id.
	sid, err := alice.ShareStart(ctx(t), &pb.ScreenShareStart{Codec: "vp09.00.10.08", CodedWidth: 320, CodedHeight: 180, Framerate: 30})
	if err != nil {
		t.Fatal(err)
	}
	if sid == id {
		t.Fatal("screen share and camera share an id")
	}
	bob.AwaitState(t, wait, "both live", func(s *neoclient.State) bool {
		u := s.UserNamed("alice")
		return u.ScreenShare.GetShareId() == sid && u.Camera.GetShareId() == id
	})

	// bob watches both, the relay peer the camera, old the screen share.
	mark := alice.Mark()
	if err := bob.WatchCamera(ctx(t), alice.Session(), true, nil); err != nil {
		t.Fatal(err)
	}
	neoclient.AwaitSince(t, alice, mark, wait, func(kr *pb.KeyframeRequest) bool { return kr.ShareId == id && kr.Layer == 0 })
	for _, err := range []error{
		bob.Watch(ctx(t), alice.Session(), true),
		relay.WatchCamera(ctx(t), alice.Session(), true, &pb.CameraViewCap{MaxShortSide: 720}),
		old.Watch(ctx(t), alice.Session(), true),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	gop := realGOP(t, 7)
	from := alice.Session()
	if _, err := alice.SendCameraGOP(id, 0, 1, gop...); err != nil {
		t.Fatal(err)
	}
	if _, err := alice.SendVideoGOP(sid, 1, realGOP(t, 3)...); err != nil {
		t.Fatal(err)
	}
	for _, rx := range []*neoclient.Client{bob, relay} {
		rx.AwaitVideo(t, wait, "camera GOP", func(gs []*neoclient.VideoGOP) bool { return camGOPs(gs, from) == 1 })
		var g *neoclient.VideoGOP
		for _, x := range rx.VideoGOPs(from) {
			if x.Camera {
				g = &x
			}
		}
		if g.Header.ShareID != id || g.Header.Layer != 0 || len(g.Frames) != len(gop) {
			t.Fatalf("%s: camera GOP %+v with %d frames", rx.Self().GetName(), g.Header, len(g.Frames))
		}
		for i, f := range g.Frames {
			if !bytes.Equal(f.Data, gop[i].Data) || f.Keyframe != (i == 0) {
				t.Fatalf("frame %d altered", i)
			}
		}
	}
	for _, rx := range []*neoclient.Client{bob, old} {
		rx.AwaitVideo(t, wait, "screen GOP", func(gs []*neoclient.VideoGOP) bool {
			for _, g := range gs {
				if g.Done && !g.Camera && g.Header.ShareID == sid {
					return true
				}
			}
			return false
		})
	}
	// A camera stream for the screen share's id (or the other way round)
	// is reset with 0x13.
	u, err = alice.OpenCameraUp(sid, 0, 9)
	if err != nil {
		t.Fatal(err)
	}
	if code, err := u.WaitReset(wait); err != nil || code != wire.VideoResetEnded {
		t.Fatalf("0x05 for a screen share: code %#x, %v", code, err)
	}

	// A camera from the relay peer reaches a QUIC viewer.
	rid, err := relay.CameraStart(ctx(t), cam320())
	if err != nil {
		t.Fatal(err)
	}
	bob.AwaitState(t, wait, "relay camera", func(s *neoclient.State) bool { return s.UserNamed("relay").Camera.GetShareId() == rid })
	if err := bob.WatchCamera(ctx(t), relay.Session(), true, nil); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	if _, err := relay.SendCameraGOP(rid, 0, 1, realGOP(t, 5)...); err != nil {
		t.Fatal(err)
	}
	bob.AwaitVideo(t, wait, "relay camera GOP", func(gs []*neoclient.VideoGOP) bool { return camGOPs(gs, relay.Session()) == 1 })

	// The per-channel cap (3): alice, relay, bob; then a fourth is refused.
	if _, err := bob.CameraStart(ctx(t), cam320()); err != nil {
		t.Fatal(err)
	}
	carol := camUser(w, t, "carol", 6)
	if _, err := carol.CameraStart(ctx(t), cam320()); neoclient.CodeOf(err) != pb.Code_CODE_CONFLICT {
		t.Fatalf("fourth camera in a channel: %v", err)
	}

	// The Camera permission: denied in Room.
	if _, err := admin.Request(ctx(t), &pb.AclSet{ChannelId: room, InheritAcls: true, Acls: []*pb.AclEntry{
		{ApplyHere: true, ApplySubs: true, Group: neoclientString("all"), Deny: uint64(model.PermCamera)},
	}}); err != nil {
		t.Fatal(err)
	}
	move(t, carol, room)
	if _, err := carol.CameraStart(ctx(t), cam320()); neoclient.CodeOf(err) != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("camera without Camera: %v", err)
	}

	// alice moving ends her camera and her share for everyone, in the move
	// delta; bob's subscription to it ends with it.
	move(t, alice, room, bob, old, admin)
	for _, o := range []*neoclient.Client{bob, old, admin, late} {
		o.AwaitState(t, wait, "alice's video ended", func(s *neoclient.State) bool {
			u := s.UserNamed("alice")
			return u.Camera == nil && u.ScreenShare == nil
		})
	}
	// Stop ends bob's.
	if err := bob.CameraStop(ctx(t)); err != nil {
		t.Fatal(err)
	}
	old.AwaitState(t, wait, "bob's camera ended", func(s *neoclient.State) bool { return s.UserNamed("bob").Camera == nil })
	time.Sleep(quiet)
	noViolations(t, alice, bob, old, relay, admin, late, carol)
	for _, g := range old.VideoGOPs(0) {
		if g.Camera {
			t.Fatal("the old client got camera video")
		}
	}
}

func neoclientString(s string) *string { return &s }

// TestCameraGrid: one viewer subscribes to many cameras with one
// CameraWatch (and changes their caps in a burst, under the CameraWatch
// rate limit), and gets every camera's video.
func TestCameraGrid(t *testing.T) {
	const n = 12
	w := newWorld(t)
	w.InProcess(t, "the video relay's viewer lists (Manager().Video().Snapshot)")
	viewer := camUser(w, t, "viewer", 1)
	var senders []*neoclient.Client
	var subs []*pb.CameraSubscription
	ids := map[uint32]uint32{}
	for i := range n {
		s := camUser(w, t, "cam"+string(rune('a'+i)), byte(10+i))
		id, err := s.CameraStart(ctx(t), cam320())
		if err != nil {
			t.Fatal(err)
		}
		senders = append(senders, s)
		ids[s.Session()] = id
		subs = append(subs, &pb.CameraSubscription{Session: s.Session(), Watch: true, Cap: &pb.CameraViewCap{MaxShortSide: 360}})
	}
	viewer.AwaitState(t, wait, "every camera", func(s *neoclient.State) bool {
		k := 0
		for _, u := range s.Users {
			if u.Camera != nil {
				k++
			}
		}
		return k == n
	})
	if err := viewer.CameraWatch(ctx(t), subs...); err != nil {
		t.Fatal(err)
	}
	// Grid tiles resizing: the caps change several times in a row.
	for i := range 5 {
		for _, s := range subs {
			s.Cap = &pb.CameraViewCap{MaxShortSide: uint32(180 + 90*i), MaxFps: 30}
		}
		if err := viewer.CameraWatch(ctx(t), subs...); err != nil {
			t.Fatalf("cap change %d: %v", i, err)
		}
	}
	relay := w.Manager().Video()
	for _, s := range senders {
		if _, viewers, ok := relay.Snapshot().Viewers(ids[s.Session()]); !ok || !slices.Equal(viewers, []model.SessionID{model.SessionID(viewer.Session())}) {
			t.Fatalf("camera %d viewers %v", ids[s.Session()], viewers)
		}
	}
	var wg sync.WaitGroup
	for _, s := range senders {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := s.SendCameraGOP(ids[s.Session()], 0, 1, realGOP(t, 5)...); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	viewer.AwaitVideo(t, wait, "a GOP of every camera", func(gs []*neoclient.VideoGOP) bool {
		for _, s := range senders {
			if camGOPs(gs, s.Session()) != 1 {
				return false
			}
		}
		return true
	})
	noViolations(t, append(senders, viewer)...)
}

// TestCameraViewerCap: a viewer's cap bounds the rung the server sends and
// changes it while watching, without a new subscription. A two-layer L1T3
// camera (1280x720 and 320x180); the viewer climbs to the large layer with
// every temporal layer; a 180p cap takes it to the small layer at that
// layer's next keyframe (asked for); an 8 fps cap leaves only temporal
// layer 0 at once.
func TestCameraViewerCap(t *testing.T) {
	w := newWorld(t, neotest.Options{Configure: func(c *config.Config) { c.VideoTranscode = "off" }})
	w.InProcess(t, "the video relay's per-viewer layer state (Manager().Video().ViewerState)")
	alice := camUser(w, t, "alice", 1)
	v := camUser(w, t, "viewer", 2)
	id, err := alice.CameraStart(ctx(t), &pb.CameraStart{
		Codec: "vp09.00.10.08", CodedWidth: 1280, CodedHeight: 720, Framerate: 30, TemporalLayers: 3,
		Layers: []*pb.ScreenShareLayer{{Width: 1280, Height: 720, Bitrate: 1_500_000}, {Width: 320, Height: 180, Bitrate: 300_000}},
	})
	if err != nil {
		t.Fatal(err)
	}
	v.AwaitState(t, wait, "the camera", func(s *neoclient.State) bool { return s.UserNamed("alice").Camera.GetShareId() == id })
	if err := v.WatchCamera(ctx(t), alice.Session(), true, nil); err != nil {
		t.Fatal(err)
	}

	// The sender: both layers at 30 fps, T pattern 0,2,1,2, a keyframe a
	// second, and one soon after a KeyframeRequest (as in
	// TestScreenShareLayers).
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		big := []string{"s720-00", "s720-01", "s720-02", "s720-03", "s720-04"}
		small := []string{"s320-00", "s320-01", "s320-02", "s320-03", "s320-04", "s320-05", "s320-06", "s320-07"}
		tPattern := [4]uint8{0, 2, 1, 2}
		var ups [2]*neoclient.VideoUp
		var gops [2]uint32
		var pos, asked [2]int
		askedFor := func(layer int) int {
			return neoclient.Count(alice, func(kr *pb.KeyframeRequest) bool { return kr.ShareId == id && kr.Layer == uint32(layer) })
		}
		defer func() {
			for _, u := range ups {
				if u != nil {
					_ = u.Close()
				}
			}
		}()
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			for layer, names := range [2][]string{big, small} {
				key := i%30 == 0
				if n := askedFor(layer); n != asked[layer] {
					asked[layer], key = n, true
				}
				if key {
					if ups[layer] != nil {
						_ = ups[layer].Close()
					}
					gops[layer]++
					u, err := alice.OpenCameraUp(id, uint8(layer), gops[layer])
					if err != nil {
						t.Error(err)
						return
					}
					ups[layer], pos[layer] = u, 0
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
					t.Error(err)
					return
				}
			}
			time.Sleep(33 * time.Millisecond)
		}
	}()
	defer func() { close(stop); <-done }()

	relay := w.Manager().Video()
	state := func() (st struct{ Layer, Target, MaxTemporal int }) {
		vs, _ := relay.ViewerState(id, model.SessionID(v.Session()))
		st.Layer, st.Target, st.MaxTemporal = vs.Layer, vs.Target, vs.MaxTemporal
		return st
	}
	waitState := func(what string, within time.Duration, cond func(l, target, maxT int) bool) {
		t.Helper()
		deadline := time.Now().Add(within)
		for {
			s := state()
			if cond(s.Layer, s.Target, s.MaxTemporal) {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("%s: viewer at %+v", what, s)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	// No cap: up to the large layer, every temporal layer (one up step
	// after ~5 s on a local link).
	waitState("no cap", 20*time.Second, func(l, target, maxT int) bool { return l == 0 && target == 0 && maxT == 2 })

	// 180p: the small layer, at its next keyframe, which is asked for.
	mark := alice.Mark()
	if err := v.WatchCamera(ctx(t), alice.Session(), true, &pb.CameraViewCap{MaxShortSide: 180}); err != nil {
		t.Fatal(err)
	}
	neoclient.AwaitSince(t, alice, mark, wait, func(kr *pb.KeyframeRequest) bool { return kr.ShareId == id && kr.Layer == 1 })
	waitState("180p cap", wait, func(l, target, maxT int) bool { return l == 1 && target == 1 })
	// The subscription was not restarted: still one viewer, still watching.
	if _, viewers, _ := relay.Snapshot().Viewers(id); len(viewers) != 1 {
		t.Fatalf("viewers %v", viewers)
	}

	// 8 fps on top: temporal layer 0 only, at once.
	if err := v.WatchCamera(ctx(t), alice.Session(), true, &pb.CameraViewCap{MaxShortSide: 180, MaxFps: 8}); err != nil {
		t.Fatal(err)
	}
	waitState("8 fps cap", wait, func(l, target, maxT int) bool { return l == 1 && maxT == 0 })
	at := len(v.VideoGOPs(alice.Session()))
	time.Sleep(1500 * time.Millisecond)

	// What the viewer received agrees: 0x15 streams, gop increasing, layer
	// 1 then 0 then 1, and nothing above T0 on the streams opened under the
	// 8 fps cap (a stream still open when it came keeps its earlier frames).
	gs := v.VideoGOPs(alice.Session())
	late := gs[at:]
	slices.SortStableFunc(gs, func(a, b neoclient.VideoGOP) int { return cmp.Compare(a.Header.GOP, b.Header.GOP) })
	var layers []uint8
	for _, g := range gs {
		if !g.Camera || g.Header.ShareID != id {
			t.Fatalf("stream %+v (camera %v)", g.Header, g.Camera)
		}
		if len(g.Frames) == 0 {
			continue
		}
		if len(layers) == 0 || layers[len(layers)-1] != g.Header.Layer {
			layers = append(layers, g.Header.Layer)
		}
	}
	if len(layers) < 3 || layers[0] != 1 || !slices.Contains(layers, 0) || layers[len(layers)-1] != 1 {
		t.Fatalf("layers %v", layers)
	}
	n := 0
	for _, g := range late {
		for _, f := range g.Frames {
			if f.Temporal != 0 {
				t.Fatalf("T%d frame under an 8 fps cap (stream %+v)", f.Temporal, g.Header)
			}
			n++
		}
	}
	if n == 0 {
		t.Fatal("no frames under the 8 fps cap")
	}
	noViolations(t, alice, v)
}
