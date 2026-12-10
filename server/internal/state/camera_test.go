package state

import (
	"slices"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/video"
	"github.com/thenets/mumble-neo/server/internal/wire"
	"google.golang.org/protobuf/proto"
)

// camCapable advertises camera-v1 (and screen-share-v2) in Hello.
func camCapable() joinOpt {
	return func(j *Join) { j.Hello.Capabilities = []string{wire.CapScreenShare, wire.CapCamera} }
}

// camOnly advertises camera-v1 alone.
func camOnly() joinOpt {
	return func(j *Join) { j.Hello.Capabilities = []string{wire.CapCamera} }
}

func camMsg() *pb.CameraStart {
	return &pb.CameraStart{Codec: "vp09.00.10.08", CodedWidth: 1280, CodedHeight: 720, Framerate: 30, TemporalLayers: 3,
		Layers: []*pb.ScreenShareLayer{{Width: 1280, Height: 720, Bitrate: 1_200_000}, {Width: 640, Height: 360, Bitrate: 400_000}}}
}

func startCamera(h *harness, c *client) uint32 {
	h.t.Helper()
	m := aclOK(h, c, camMsg())
	st := m.GetCameraStarted()
	if st == nil || st.ShareId == 0 {
		h.t.Fatalf("CameraStart reply %v", m)
	}
	return st.ShareId
}

// lastCamera returns the newest UserState.camera about s in msgs.
func lastCamera(msgs []*pb.ServerMessage, s model.SessionID) *pb.CameraInfo {
	var out *pb.CameraInfo
	for _, us := range userStates(msgs, s) {
		if us.Camera != nil {
			out = us.Camera
		}
	}
	return out
}

func watchCams(h *harness, c *client, subs ...*pb.CameraSubscription) *pb.Result {
	h.t.Helper()
	return aclDo(h, c, &pb.CameraWatch{Subscriptions: subs}).GetResult()
}

func sub(c *client, on bool, vcap *pb.CameraViewCap) *pb.CameraSubscription {
	return &pb.CameraSubscription{Session: uint32(c.session), Watch: on, Cap: vcap}
}

func TestCameraStart(t *testing.T) {
	h, relay := shareHarness(t, nil)
	obsConn, _ := h.join("observer")
	_, alice := h.join("alice", camCapable())
	mark := obsConn.mark()
	shareID := startShare(h, alice)
	id := startCamera(h, alice)
	if id == shareID {
		t.Fatal("camera and screen share have the same id")
	}
	info := lastCamera(obsConn.since(mark), alice.session)
	if info == nil || info.ShareId != id || info.Width != 1280 || info.Framerate != 30 || info.TemporalLayers != 3 || len(info.Layers) != 2 {
		t.Fatalf("camera delta %v", info)
	}
	// Both live at once, each in its own field; the relay has both.
	if alice.share == nil || alice.camera == nil || relay.Snapshot().Shares() != 2 {
		t.Fatalf("share %v camera %v relay %d", alice.share, alice.camera, relay.Snapshot().Shares())
	}
	// The snapshot of a new user carries it.
	bobConn, _ := h.join("bob")
	var snap *pb.CameraInfo
	for _, us := range userStates(bobConn.all(), alice.session) {
		snap = us.Camera
	}
	if snap == nil || snap.ShareId != id {
		t.Fatalf("snapshot camera %v", snap)
	}
	// The ServerConfig carries the camera limits.
	if cc := bobConn.all()[0].GetServerConfig().GetCamera(); !cc.GetEnabled() || cc.MaxWidth != 1280 || cc.MaxHeight != 720 ||
		cc.MaxFps != 30 || cc.MaxCamerasPerChannel != 16 || cc.MaxBitrate != 2_000_000 {
		t.Fatalf("ServerConfig.camera %v", cc)
	}
	// Stopping the camera leaves the screen share.
	mark = obsConn.mark()
	aclOK(h, alice, &pb.CameraStop{})
	if got := lastCamera(obsConn.since(mark), alice.session); got == nil || got.ShareId != 0 {
		t.Fatalf("stop delta %v", got)
	}
	if alice.camera != nil || alice.share == nil || len(h.a.cameras) != 0 {
		t.Fatal("stop: wrong state")
	}
	aclOK(h, alice, &pb.CameraStop{}) // fine when off
}

func TestCameraStartValidation(t *testing.T) {
	h, _ := shareHarness(t, nil)
	_, plain := h.join("plain", capable()) // screen-share-v2 only
	_, alice := h.join("alice", camOnly())
	if code := aclCode(h, plain, camMsg()); code != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("start without camera-v1: %v", code)
	}
	if code := aclCode(h, plain, &pb.CameraWatch{Subscriptions: []*pb.CameraSubscription{sub(alice, true, nil)}}); code != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("watch without camera-v1: %v", code)
	}
	if code := aclCode(h, alice, startMsg()); code != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("screen share with camera-v1 only: %v", code)
	}
	for name, edit := range map[string]func(*pb.CameraStart){
		"codec":    func(m *pb.CameraStart) { m.Codec = "vp8" },
		"odd":      func(m *pb.CameraStart) { m.CodedWidth = 1279; m.Layers = nil },
		"too long": func(m *pb.CameraStart) { m.CodedWidth, m.CodedHeight, m.Layers = 1920, 720, nil },
		"too high": func(m *pb.CameraStart) { m.CodedWidth, m.CodedHeight, m.Layers = 1280, 960, nil },
		"fps":      func(m *pb.CameraStart) { m.Framerate = 60 },
		"no fps":   func(m *pb.CameraStart) { m.Framerate = 0 },
		"bitrate":  func(m *pb.CameraStart) { m.Layers[0].Bitrate = 1_900_000 },
		"temporal": func(m *pb.CameraStart) { m.TemporalLayers = 4 },
		"three": func(m *pb.CameraStart) {
			m.Layers = append(m.Layers, &pb.ScreenShareLayer{Width: 320, Height: 180, Bitrate: 1})
		},
		"transcoded":  func(m *pb.CameraStart) { m.Layers[1].Transcoded = true },
		"layer 0":     func(m *pb.CameraStart) { m.Layers[0].Width = 1272 },
		"not smaller": func(m *pb.CameraStart) { m.Layers[1].Height = 720 },
	} {
		m := camMsg()
		edit(m)
		if code := aclCode(h, alice, m); code != pb.Code_CODE_INVALID_ARGUMENT {
			t.Errorf("%s: %v", name, code)
		}
	}
	// Upright (a phone) fits in either orientation.
	m := &pb.CameraStart{Codec: "vp09.00.10.08", CodedWidth: 720, CodedHeight: 1280, Framerate: 30}
	if r := aclDo(h, alice, m); r.GetCameraStarted() == nil {
		t.Fatalf("upright 720x1280: %v", r)
	}
	if info := alice.camera.cameraInfo(); len(info.Layers) != 1 || info.Layers[0].Bitrate != 2_000_000 {
		t.Fatalf("empty layers: %v", info.Layers)
	}

	// Off: UNIMPLEMENTED.
	h2, _ := shareHarness(t, func(c *config.Config) { c.Camera = false })
	_, carol := h2.join("carol", camCapable())
	if code := aclCode(h2, carol, camMsg()); code != pb.Code_CODE_UNIMPLEMENTED {
		t.Fatalf("cameras off: %v", code)
	}
	if h2.a.serverConfig().Camera.GetEnabled() {
		t.Fatal("ServerConfig.camera.enabled with cameras off")
	}
}

func TestCameraTranscodedLayer(t *testing.T) {
	h, _ := shareHarness(t, nil)
	h.a.opts.Transcode = true
	_, alice := h.join("alice", camCapable())
	startCamera(h, alice)
	l := alice.camera.layers
	if len(l) != 3 || !l[2].Transcoded || l[2].Width != 320 || l[2].Height != 180 {
		t.Fatalf("layers %v", l)
	}
	if !h.a.serverConfig().Camera.GetTranscode() {
		t.Fatal("ServerConfig.camera.transcode off")
	}
	// A smallest layer of 320x180 already gets none.
	m := camMsg()
	m.Layers[1] = &pb.ScreenShareLayer{Width: 320, Height: 180, Bitrate: 150_000}
	aclOK(h, alice, m)
	if len(alice.camera.layers) != 2 {
		t.Fatalf("layers %v", alice.camera.layers)
	}
	// Upright: fitted into 180x320.
	aclOK(h, alice, &pb.CameraStart{Codec: "vp09.00.10.08", CodedWidth: 720, CodedHeight: 1280, Framerate: 30})
	if l := alice.camera.layers; len(l) != 2 || l[1].Width != 180 || l[1].Height != 320 {
		t.Fatalf("upright layers %v", l)
	}
	// -camera-transcode off: none.
	h.a.cfg.CameraTranscode = false
	startCamera(h, alice)
	if len(alice.camera.layers) != 2 || h.a.serverConfig().Camera.GetTranscode() {
		t.Fatalf("camera-transcode off: %v", alice.camera.layers)
	}
}

func TestCameraWatch(t *testing.T) {
	h, relay := shareHarness(t, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	other := h.newChannel(admin, 0, "Other")
	aliceConn, alice := h.join("alice", camCapable())
	bobConn, bob := h.join("bob", camCapable())
	_, carol := h.join("carol", camCapable())
	_, dave := h.join("dave", camCapable())

	if r := watchCams(h, carol, sub(alice, true, nil)); r.GetCode() != pb.Code_CODE_NOT_FOUND || model.SessionID(r.Session) != alice.session {
		t.Fatalf("watch a user without a camera: %v", r)
	}
	a := startCamera(h, alice)
	b := startCamera(h, bob)
	h.mustOK(dave, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(other))})
	for name, tc := range map[string]struct {
		subs []*pb.CameraSubscription
		code pb.Code
	}{
		"empty":     {nil, pb.Code_CODE_INVALID_ARGUMENT},
		"yourself":  {[]*pb.CameraSubscription{sub(alice, true, nil), sub(carol, true, nil)}, pb.Code_CODE_INVALID_ARGUMENT},
		"twice":     {[]*pb.CameraSubscription{sub(alice, true, nil), sub(alice, false, nil)}, pb.Code_CODE_INVALID_ARGUMENT},
		"no camera": {[]*pb.CameraSubscription{sub(alice, true, nil), sub(dave, true, nil)}, pb.Code_CODE_NOT_FOUND},
		"missing":   {[]*pb.CameraSubscription{{Session: 9999, Watch: true}}, pb.Code_CODE_NOT_FOUND},
	} {
		if r := watchCams(h, carol, tc.subs...); r.GetCode() != tc.code {
			t.Errorf("%s: %v", name, r)
		}
	}
	// A failing batch applies nothing.
	if _, viewers, _ := relay.Snapshot().Viewers(a); len(viewers) != 0 {
		t.Fatalf("viewers after failed batches: %v", viewers)
	}
	startCamera(h, dave)
	if r := watchCams(h, carol, sub(dave, true, nil)); r.GetCode() != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("watch across channels: %v", r)
	}
	// Too many entries.
	var many []*pb.CameraSubscription
	for i := range config.MaxCamerasPerChannelLimit + 1 {
		many = append(many, &pb.CameraSubscription{Session: uint32(1000 + i)})
	}
	if r := watchCams(h, carol, many...); r.GetCode() != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("too many entries: %v", r)
	}

	// One batch subscribes to both, asking each for a keyframe of its
	// smallest client layer.
	am, bm := aliceConn.mark(), bobConn.mark()
	if r := watchCams(h, carol, sub(alice, true, nil), sub(bob, true, &pb.CameraViewCap{MaxShortSide: 360})); r.GetCode() != pb.Code_CODE_OK {
		t.Fatalf("batch watch: %v", r)
	}
	for _, x := range []struct {
		conn *tconn
		mark int
		id   uint32
	}{{aliceConn, am, a}, {bobConn, bm, b}} {
		var got []*pb.KeyframeRequest
		for _, m := range x.conn.since(x.mark) {
			if kr := m.GetKeyframeRequest(); kr != nil {
				got = append(got, kr)
			}
		}
		if len(got) != 1 || got[0].ShareId != x.id || got[0].Layer != 1 {
			t.Fatalf("keyframe requests %v", got)
		}
	}
	if _, viewers, _ := relay.Snapshot().Viewers(b); !slices.Equal(viewers, []model.SessionID{carol.session}) {
		t.Fatalf("relay viewers %v", viewers)
	}
	if c := bob.camera.viewers[carol.session]; c != (video.Cap{MaxShortSide: 360}) {
		t.Fatalf("cap %+v", c)
	}
	// Changing the cap is no new subscription: no keyframe request.
	bm = bobConn.mark()
	if r := watchCams(h, carol, sub(bob, true, &pb.CameraViewCap{MaxFps: 15, MaxBitrate: 300_000})); r.GetCode() != pb.Code_CODE_OK {
		t.Fatalf("cap change: %v", r)
	}
	if c := bob.camera.viewers[carol.session]; c != (video.Cap{MaxFPS: 15, MaxBitrate: 300_000}) {
		t.Fatalf("cap after change %+v", c)
	}
	if got := keyframeRequests(bobConn.since(bm)); len(got) != 0 {
		t.Fatalf("a cap change asked for keyframes: %v", got)
	}
	// Unwatch always passes, also for a camera that is gone.
	if r := watchCams(h, carol, sub(alice, false, nil), &pb.CameraSubscription{Session: 9999}); r.GetCode() != pb.Code_CODE_OK {
		t.Fatalf("unwatch: %v", r)
	}
	// A replacement camera keeps its viewers and their caps.
	b2 := startCamera(h, bob)
	if _, viewers, _ := relay.Snapshot().Viewers(b2); !slices.Equal(viewers, []model.SessionID{carol.session}) {
		t.Fatalf("replacement viewers %v", viewers)
	}
	if c := bob.camera.viewers[carol.session]; c.MaxFPS != 15 {
		t.Fatalf("replacement cap %+v", c)
	}
	// Moving away unsubscribes; disconnecting too.
	h.mustOK(carol, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(other))})
	if _, viewers, _ := relay.Snapshot().Viewers(b2); len(viewers) != 0 {
		t.Fatalf("viewers after move: %v", viewers)
	}
	if r := watchCams(h, carol, sub(dave, true, nil)); r.GetCode() != pb.Code_CODE_OK {
		t.Fatalf("watch in the new channel: %v", r)
	}
	h.a.handle(&Leave{Session: carol.session, Reason: pb.RemoveReason_REMOVE_REASON_LEFT})
	h.a.afterDrain()
	if len(dave.camera.viewers) != 0 {
		t.Fatal("viewer survived its disconnect")
	}
}

func TestCameraImplicitEnds(t *testing.T) {
	h, relay := shareHarness(t, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	other := h.newChannel(admin, 0, "Other")
	obsConn, _ := h.join("observer")
	_, alice := h.join("alice", camCapable())

	// A move ends both share and camera in the delta of the channel change.
	startShare(h, alice)
	startCamera(h, alice)
	mark := obsConn.mark()
	h.mustOK(alice, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(other))})
	var moved *pb.UserState
	for _, us := range userStates(obsConn.since(mark), alice.session) {
		if us.ChannelId != nil {
			moved = us
		}
	}
	if moved == nil || moved.Camera == nil || moved.Camera.ShareId != 0 || moved.ScreenShare.GetShareId() != 0 || moved.ScreenShare == nil {
		t.Fatalf("move delta %v", moved)
	}
	if relay.Snapshot().Shares() != 0 {
		t.Fatal("relay still has video after the move")
	}
	h.mustOK(alice, &pb.UserStateChange{ChannelId: proto.Uint32(0)})

	// Self-mute does not end it; an admin mute does, in the mute's delta.
	startCamera(h, alice)
	h.mustOK(alice, &pb.UserStateChange{SelfMute: proto.Bool(true), SelfDeaf: proto.Bool(true)})
	if alice.camera == nil {
		t.Fatal("self-mute ended the camera")
	}
	mark = obsConn.mark()
	h.mustOK(admin, &pb.UserStateChange{Session: uint32(alice.session), Mute: proto.Bool(true)})
	us := userStates(obsConn.since(mark), alice.session)
	if alice.camera != nil || len(us) != 1 || us[0].Camera == nil || us[0].Camera.ShareId != 0 {
		t.Fatalf("admin mute: camera %v deltas %v", alice.camera, us)
	}
	h.mustOK(admin, &pb.UserStateChange{Session: uint32(alice.session), Mute: proto.Bool(false)})

	// Losing Camera ends it (not the screen share).
	startShare(h, alice)
	startCamera(h, alice)
	aclOK(h, admin, &pb.AclSet{ChannelId: 0, InheritAcls: true, Acls: []*pb.AclEntry{
		groupEntry("all", true, true, 0, model.PermCamera),
		groupEntry("admin", true, true, model.PermAll, 0),
	}})
	if alice.camera != nil || alice.share == nil {
		t.Fatalf("losing Camera: camera %v share %v", alice.camera, alice.share)
	}
	r := aclDo(h, alice, camMsg()).GetResult()
	if r.GetCode() != pb.Code_CODE_PERMISSION_DENIED || model.Perm(r.Permission) != model.PermCamera {
		t.Fatalf("start without Camera: %v", r)
	}
	aclOK(h, admin, &pb.AclSet{ChannelId: 0, InheritAcls: true, Acls: []*pb.AclEntry{
		groupEntry("admin", true, true, model.PermAll, 0),
	}})

	// The strike rule ends it and tells the user.
	id := startCamera(h, alice)
	aliceConn := alice.conn.(*tconn)
	mark = aliceConn.mark()
	h.a.handle(&ShareStruckOut{Share: id})
	h.a.afterDrain()
	var told bool
	for _, m := range aliceConn.since(mark) {
		if r := m.GetResult(); r != nil && m.Req == 0 && r.Code == pb.Code_CODE_INVALID_ARGUMENT {
			told = true
		}
	}
	if alice.camera != nil || alice.share == nil || !told {
		t.Fatalf("strike-out: camera %v share %v told %v", alice.camera, alice.share, told)
	}

	// The relay's keyframe wishes reach the camera's user.
	id = startCamera(h, alice)
	mark = aliceConn.mark()
	h.now = h.now.Add(5e9)
	h.a.handle(&ShareKeyframe{Share: id, Layer: 0})
	h.a.afterDrain()
	if got := keyframeRequests(aliceConn.since(mark)); !slices.Equal(got, []uint32{id}) {
		t.Fatalf("relay keyframe wish: %v", got)
	}

	// Turning cameras off ends every camera, the admin as actor.
	mark = obsConn.mark()
	aclOK(h, admin, &pb.ServerConfigSet{CameraEnabled: proto.Bool(false)})
	got := userStates(obsConn.since(mark), alice.session)
	if alice.camera != nil || alice.share == nil || len(got) != 1 || got[0].Camera.GetShareId() != 0 || got[0].Actor != uint32(admin.session) {
		t.Fatalf("cameras off: %v", got)
	}
	if code := aclCode(h, alice, camMsg()); code != pb.Code_CODE_UNIMPLEMENTED {
		t.Fatalf("start with cameras off: %v", code)
	}
	aclOK(h, admin, &pb.ServerConfigSet{ResetFields: []string{"camera_enabled"}})
	startCamera(h, alice)

	// Disconnect: UserRemoved, and the relay drops it.
	h.a.handle(&Leave{Session: alice.session, Reason: pb.RemoveReason_REMOVE_REASON_LEFT})
	h.a.afterDrain()
	if len(h.a.cameras) != 0 || relay.Snapshot().Shares() != 0 {
		t.Fatal("camera survived its user")
	}
}

func TestCameraChannelCap(t *testing.T) {
	h, _ := shareHarness(t, func(c *config.Config) { c.MaxCamerasPerChannel = 2 })
	_, a := h.join("a", camCapable())
	_, b := h.join("b", camCapable())
	_, c := h.join("c", camCapable())
	startCamera(h, a)
	startCamera(h, b)
	if r := aclDo(h, c, camMsg()).GetResult(); r.GetCode() != pb.Code_CODE_CONFLICT {
		t.Fatalf("third camera: %v", r)
	}
	startCamera(h, b) // replacing one's own does not count
	// Screen shares count apart.
	startShare(h, c)
}

func TestCameraStatus(t *testing.T) {
	h, _ := shareHarness(t, nil)
	_, admin := h.join("admin", camCapable())
	h.admin(admin)
	_, alice := h.join("alice", camCapable())
	id := startCamera(h, alice)
	watchCams(h, admin, sub(alice, true, nil))
	h.a.afterDrain()
	st := aclOK(h, admin, &pb.ServerStatusGet{}).GetServerStatus()
	if st == nil || len(st.Cameras) != 1 || len(st.Shares) != 0 || st.Overview.Cameras != 1 || st.Overview.CameraViewers != 1 {
		t.Fatalf("status %v", st)
	}
	if c := st.Cameras[0]; c.ShareId != id || c.Sharer != uint32(alice.session) || len(c.Layers) != 2 || len(c.Viewers) != 1 {
		t.Fatalf("camera status %v", c)
	}
}
