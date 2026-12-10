package state

import (
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/video"
	"github.com/thenets/mumble-neo/server/internal/wire"
	"google.golang.org/protobuf/proto"
)

// capable advertises screen-share-v2 in Hello.
func capable() joinOpt {
	return func(j *Join) { j.Hello.Capabilities = []string{"other", wire.CapScreenShare} }
}

func startMsg() *pb.ScreenShareStart {
	return &pb.ScreenShareStart{Codec: "vp09.00.10.08", CodedWidth: 1280, CodedHeight: 720, Framerate: 30, HasAudio: true, AudioChannels: 2}
}

// shareHarness is a harness whose actor publishes to a real relay.
func shareHarness(t *testing.T, tweak func(*config.Config)) (*harness, *video.Relay) {
	h := newHarness(t, tweak)
	r := video.NewRelay(video.Options{Logger: discardLogger()})
	h.a.opts.Video = r
	return h, r
}

// startShare starts c's share and returns its id.
func startShare(h *harness, c *client) uint32 {
	h.t.Helper()
	m := aclOK(h, c, startMsg())
	st := m.GetScreenShareStarted()
	if st == nil || st.ShareId == 0 {
		h.t.Fatalf("Start reply %v", m)
	}
	return st.ShareId
}

// lastShare returns the newest UserState.screen_share about s in msgs.
func lastShare(msgs []*pb.ServerMessage, s model.SessionID) *pb.ScreenShareInfo {
	var out *pb.ScreenShareInfo
	for _, us := range userStates(msgs, s) {
		if us.ScreenShare != nil {
			out = us.ScreenShare
		}
	}
	return out
}

func keyframeRequests(msgs []*pb.ServerMessage) []uint32 {
	var out []uint32
	for _, m := range msgs {
		if kr := m.GetKeyframeRequest(); kr != nil {
			out = append(out, kr.ShareId)
		}
	}
	return out
}

// The relay knows a share by the time its sender hears ScreenShareStarted:
// a client opens its first GOP stream as soon as the reply arrives, and a
// relay that has not caught up resets it with 0x13.
func TestScreenShareStartedAfterRelayKnows(t *testing.T) {
	h, relay := shareHarness(t, nil)
	_, alice := h.join("alice", capable())
	known := make(chan bool, 1)
	alice.conn.(*tconn).onSend = func(m *pb.ServerMessage) {
		if st := m.GetScreenShareStarted(); st != nil {
			_, _, ok := relay.Snapshot().Viewers(st.ShareId)
			known <- ok
		}
	}
	startShare(h, alice)
	if !<-known {
		t.Fatal("ScreenShareStarted sent before the relay had the share")
	}
}

func TestScreenShareStart(t *testing.T) {
	h, relay := shareHarness(t, nil)
	_, alice := h.join("alice", capable())
	bobConn, _ := h.join("bob") // no capability: still sees the share
	mark := bobConn.mark()

	id := startShare(h, alice)
	info := lastShare(bobConn.since(mark), alice.session)
	// No layers in the Start: one layer of the coded size at max_bitrate.
	want := &pb.ScreenShareInfo{ShareId: id, Codec: "vp09.00.10.08", Width: 1280, Height: 720, Framerate: 30, HasAudio: true, AudioChannels: 2,
		Layers: []*pb.ScreenShareLayer{{Width: 1280, Height: 720, Bitrate: h.a.cfg.MaxVideoBandwidth}}, TemporalLayers: 1}
	if !proto.Equal(info, want) {
		t.Fatalf("broadcast screen_share %v, want %v", info, want)
	}
	if sender, _, ok := relay.Snapshot().Viewers(id); !ok || sender != alice.session {
		t.Fatalf("relay snapshot: sender %d ok %v", sender, ok)
	}

	// A late joiner's snapshot carries it.
	carolConn, _ := h.join("carol")
	if got := lastShare(carolConn.all(), alice.session); !proto.Equal(got, want) {
		t.Fatalf("snapshot screen_share %v", got)
	}
	// And a user who is not sharing has none in the snapshot.
	if got := lastShare(carolConn.all(), carolConn.sessionOf(t, h, "bob")); got != nil {
		t.Fatalf("bob has screen_share %v", got)
	}

	// Starting again replaces the share: a new id in one delta.
	mark = bobConn.mark()
	id2 := startShare(h, alice)
	if id2 == id || id2 == 0 {
		t.Fatalf("replacement id %d (old %d)", id2, id)
	}
	if got := lastShare(bobConn.since(mark), alice.session); got.GetShareId() != id2 {
		t.Fatalf("replacement delta %v", got)
	}
	if _, _, ok := relay.Snapshot().Viewers(id); ok {
		t.Fatal("replaced share still in the relay snapshot")
	}
}

// sessionOf finds a user's session in what the conn was sent.
func (c *tconn) sessionOf(t *testing.T, h *harness, name string) model.SessionID {
	t.Helper()
	for _, cl := range h.a.clients {
		if cl.name == name {
			return cl.session
		}
	}
	t.Fatalf("no user %q", name)
	return 0
}

func TestScreenShareStartValidation(t *testing.T) {
	h, _ := shareHarness(t, func(c *config.Config) { c.MaxVideoWidth, c.MaxVideoHeight, c.MaxVideoFPS = 1920, 1080, 30 })
	_, alice := h.join("alice", capable())
	_, plain := h.join("plain")
	mod := func(f func(*pb.ScreenShareStart)) *pb.ScreenShareStart { m := startMsg(); f(m); return m }
	for _, tc := range []struct {
		name string
		m    *pb.ScreenShareStart
	}{
		{"codec vp8", mod(func(m *pb.ScreenShareStart) { m.Codec = "vp8" })},
		{"codec profile 2", mod(func(m *pb.ScreenShareStart) { m.Codec = "vp09.02.10.10" })},
		{"codec 10-bit", mod(func(m *pb.ScreenShareStart) { m.Codec = "vp09.00.10.10" })},
		{"odd width", mod(func(m *pb.ScreenShareStart) { m.CodedWidth = 1279 })},
		{"tiny", mod(func(m *pb.ScreenShareStart) { m.CodedWidth = 14 })},
		{"too wide", mod(func(m *pb.ScreenShareStart) { m.CodedWidth = 1922 })},
		{"too tall", mod(func(m *pb.ScreenShareStart) { m.CodedHeight = 1082 })},
		{"zero fps", mod(func(m *pb.ScreenShareStart) { m.Framerate = 0 })},
		{"fps over max", mod(func(m *pb.ScreenShareStart) { m.Framerate = 31 })},
		{"three channels", mod(func(m *pb.ScreenShareStart) { m.AudioChannels = 3 })},
		{"audio without channels", mod(func(m *pb.ScreenShareStart) { m.AudioChannels = 0 })},
		{"four temporal layers", mod(func(m *pb.ScreenShareStart) { m.TemporalLayers = 4 })},
		{"three layers", mod(func(m *pb.ScreenShareStart) { m.Layers = layers(1280, 720, 640, 360, 320, 180) })},
		{"layer 0 not the coded size", mod(func(m *pb.ScreenShareStart) { m.Layers = layers(1270, 720) })},
		{"layer 1 as wide", mod(func(m *pb.ScreenShareStart) { m.Layers = layers(1280, 720, 1280, 360) })},
		{"layer 1 as tall", mod(func(m *pb.ScreenShareStart) { m.Layers = layers(1280, 720, 640, 720) })},
		{"layer 1 odd", mod(func(m *pb.ScreenShareStart) { m.Layers = layers(1280, 720, 641, 360) })},
		{"layer 1 tiny", mod(func(m *pb.ScreenShareStart) { m.Layers = layers(1280, 720, 14, 14) })},
		{"zero bitrate", mod(func(m *pb.ScreenShareStart) { m.Layers = layers(1280, 720, 640, 360); m.Layers[1].Bitrate = 0 })},
		{"over max_bitrate", mod(func(m *pb.ScreenShareStart) {
			m.Layers = layers(1280, 720, 640, 360)
			m.Layers[0].Bitrate = h.a.cfg.MaxVideoBandwidth
		})},
		{"transcoded from the client", mod(func(m *pb.ScreenShareStart) { m.Layers = layers(1280, 720); m.Layers[0].Transcoded = true })},
	} {
		if code := aclCode(h, alice, tc.m); code != pb.Code_CODE_INVALID_ARGUMENT {
			t.Errorf("%s: %v", tc.name, code)
		}
	}
	if alice.share != nil {
		t.Fatal("a refused Start left a share")
	}
	// Largest allowed size, no audio.
	aclOK(h, alice, mod(func(m *pb.ScreenShareStart) {
		m.CodedWidth, m.CodedHeight, m.Framerate, m.HasAudio, m.AudioChannels = 1920, 1080, 30, false, 0
	}))

	// Capability gating: every request; screen-share-v1 is retired.
	_, v1 := h.join("v1", func(j *Join) { j.Hello.Capabilities = []string{"screen-share-v1"} })
	for _, c := range []*client{plain, v1} {
		for _, body := range []proto.Message{startMsg(), &pb.ScreenShareStop{}, &pb.ScreenShareUpdate{},
			&pb.ScreenShareWatch{Session: uint32(alice.session), Watch: true}} {
			if code := aclCode(h, c, body); code != pb.Code_CODE_INVALID_ARGUMENT {
				t.Errorf("%s: %T without capability: %v", c.name, body, code)
			}
		}
	}

	off, _ := shareHarness(t, func(c *config.Config) { c.ScreenShare = false })
	_, a2 := off.join("alice", capable())
	if code := aclCode(off, a2, startMsg()); code != pb.Code_CODE_UNIMPLEMENTED {
		t.Fatalf("-screen-share=false: %v", code)
	}
}

// layers builds ScreenShareStart.layers from sizes, each at 100 kbit/s.
func layers(sizes ...uint32) []*pb.ScreenShareLayer {
	var out []*pb.ScreenShareLayer
	for i := 0; i+1 < len(sizes); i += 2 {
		out = append(out, &pb.ScreenShareLayer{Width: sizes[i], Height: sizes[i+1], Bitrate: 100_000})
	}
	return out
}

// TestScreenShareLayers: client layers and temporal layers pass through to
// ScreenShareInfo and the relay; with transcoding on, the transcoded layer
// is appended (the smallest client layer fitted into 640x360).
func TestScreenShareLayers(t *testing.T) {
	for _, tc := range []struct {
		name      string
		transcode bool
		layers    []*pb.ScreenShareLayer
		coded     [2]uint32
		want      []*pb.ScreenShareLayer
	}{
		{"two layers", false, layers(1920, 1080, 1280, 720), [2]uint32{1920, 1080}, layers(1920, 1080, 1280, 720)},
		{"two layers transcoded", true, layers(1920, 1080, 1280, 720), [2]uint32{1920, 1080},
			append(layers(1920, 1080, 1280, 720), &pb.ScreenShareLayer{Width: 640, Height: 360, Bitrate: 250_000, Transcoded: true})},
		{"small layer kept", true, layers(320, 180), [2]uint32{320, 180},
			append(layers(320, 180), &pb.ScreenShareLayer{Width: 320, Height: 180, Bitrate: 250_000, Transcoded: true})},
		{"odd aspect", true, layers(1000, 600), [2]uint32{1000, 600},
			append(layers(1000, 600), &pb.ScreenShareLayer{Width: 600, Height: 360, Bitrate: 250_000, Transcoded: true})},
		{"tall", true, layers(1080, 1920), [2]uint32{1080, 1920},
			append(layers(1080, 1920), &pb.ScreenShareLayer{Width: 202, Height: 360, Bitrate: 250_000, Transcoded: true})},
		{"thin", true, layers(1920, 16), [2]uint32{1920, 16},
			append(layers(1920, 16), &pb.ScreenShareLayer{Width: 640, Height: 16, Bitrate: 250_000, Transcoded: true})},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, relay := shareHarness(t, func(c *config.Config) { c.MaxVideoWidth, c.MaxVideoHeight = 1920, 1920 })
			h.a.opts.Transcode = tc.transcode
			_, alice := h.join("alice", capable())
			bobConn, _ := h.join("bob", capable())
			m := startMsg()
			m.CodedWidth, m.CodedHeight, m.Layers, m.TemporalLayers = tc.coded[0], tc.coded[1], tc.layers, 3
			mark := bobConn.mark()
			id := aclOK(h, alice, m).GetScreenShareStarted().GetShareId()
			info := lastShare(bobConn.since(mark), alice.session)
			if info.GetTemporalLayers() != 3 || len(info.GetLayers()) != len(tc.want) {
				t.Fatalf("info %v", info)
			}
			for i := range tc.want {
				if !proto.Equal(info.Layers[i], tc.want[i]) {
					t.Fatalf("layer %d: %v, want %v", i, info.Layers[i], tc.want[i])
				}
			}
			if got := h.a.serverConfig().GetScreenShare().GetTranscode(); got != tc.transcode {
				t.Fatalf("ServerConfig transcode %v", got)
			}
			if _, _, ok := relay.Snapshot().Viewers(id); !ok {
				t.Fatal("share not in the relay")
			}
		})
	}
}

func TestScreenSharePermission(t *testing.T) {
	h, _ := shareHarness(t, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	quiet := h.newChannel(admin, 0, "NoShare")
	aliceConn, alice := h.join("alice", capable())
	bobConn, _ := h.join("bob", capable())

	aclOK(h, admin, &pb.AclSet{ChannelId: uint32(quiet), InheritAcls: true, Acls: []*pb.AclEntry{
		groupEntry("all", true, true, 0, model.PermScreenShare),
	}})
	h.mustOK(alice, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(quiet))})
	r := aclDo(h, alice, startMsg()).GetResult()
	if r.GetCode() != pb.Code_CODE_PERMISSION_DENIED || model.Perm(r.Permission) != model.PermScreenShare || model.ChannelID(r.ChannelId) != quiet {
		t.Fatalf("Start without ScreenShare: %v", r)
	}

	// Sharing in root, then losing ScreenShare there ends the share.
	h.mustOK(alice, &pb.UserStateChange{ChannelId: proto.Uint32(0)})
	startShare(h, alice)
	mark := bobConn.mark()
	aclOK(h, admin, &pb.AclSet{ChannelId: 0, InheritAcls: true, Acls: []*pb.AclEntry{
		groupEntry("all", true, true, 0, model.PermScreenShare),
		groupEntry("admin", true, true, model.PermAll, 0),
	}})
	if alice.share != nil || len(h.a.shares) != 0 {
		t.Fatal("share survived losing ScreenShare")
	}
	if got := lastShare(bobConn.since(mark), alice.session); got == nil || got.ShareId != 0 {
		t.Fatalf("end broadcast %v", got)
	}
	_ = aliceConn
}

func TestScreenShareChannelCap(t *testing.T) {
	h, _ := shareHarness(t, func(c *config.Config) { c.MaxScreenSharesPerChannel = 2 })
	_, admin := h.join("admin")
	h.admin(admin)
	other := h.newChannel(admin, 0, "Other")
	_, a := h.join("a", capable())
	_, b := h.join("b", capable())
	_, c := h.join("c", capable())
	startShare(h, a)
	startShare(h, b)
	r := aclDo(h, c, startMsg()).GetResult()
	if r.GetCode() != pb.Code_CODE_CONFLICT {
		t.Fatalf("third share in a channel: %v", r)
	}
	// Replacing one's own share does not count against the cap.
	startShare(h, b)
	// Another channel has its own cap.
	h.mustOK(c, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(other))})
	startShare(h, c)
}

// TestScreenShareKeyframePerLayer: KeyframeRequests carry the layer and are
// coalesced per share and layer; a watch asks for the smallest client layer.
func TestScreenShareKeyframePerLayer(t *testing.T) {
	h, _ := shareHarness(t, nil)
	aliceConn, alice := h.join("alice", capable())
	_, bob := h.join("bob", capable())
	m := startMsg()
	m.Layers = layers(1280, 720, 640, 360)
	id := aclOK(h, alice, m).GetScreenShareStarted().GetShareId()
	reqs := func(mark int) []string {
		var out []string
		for _, m := range aliceConn.since(mark) {
			if kr := m.GetKeyframeRequest(); kr != nil {
				if kr.ShareId != id {
					t.Fatalf("request for share %d", kr.ShareId)
				}
				out = append(out, fmt.Sprint(kr.Layer))
			}
		}
		return out
	}
	mark := aliceConn.mark()
	aclOK(h, bob, &pb.ScreenShareWatch{Session: uint32(alice.session), Watch: true})
	h.a.handle(&ShareKeyframe{Share: id, Layer: 0}) // another layer: not coalesced with layer 1
	h.a.handle(&ShareKeyframe{Share: id, Layer: 1}) // within 1 s of the last of layer 1
	h.a.handle(&ShareKeyframe{Share: id, Layer: 2}) // not a client layer: ignored
	h.a.afterDrain()
	if got := reqs(mark); !slices.Equal(got, []string{"1", "0"}) {
		t.Fatalf("requests %v", got)
	}
	h.now = h.now.Add(time.Second)
	h.a.afterDrain()
	if got := reqs(mark); !slices.Equal(got, []string{"1", "0", "1"}) {
		t.Fatalf("after 1 s: %v", got)
	}
}

func TestScreenShareWatch(t *testing.T) {
	h, relay := shareHarness(t, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	other := h.newChannel(admin, 0, "Other")
	aliceConn, alice := h.join("alice", capable())
	_, bob := h.join("bob", capable())
	_, carol := h.join("carol", capable())
	_, dave := h.join("dave", capable())
	_, plain := h.join("plain")

	watch := func(c, sharer *client, on bool) pb.Code {
		return aclCode(h, c, &pb.ScreenShareWatch{Session: uint32(sharer.session), Watch: on})
	}
	if code := watch(bob, alice, true); code != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("watch a user who is not sharing: %v", code)
	}
	if code := aclCode(h, bob, &pb.ScreenShareWatch{Session: 9999, Watch: true}); code != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("watch a missing session: %v", code)
	}
	id := startShare(h, alice)
	if code := watch(alice, alice, true); code != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("watch yourself: %v", code)
	}
	if code := watch(plain, alice, true); code != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("watch without capability: %v", code)
	}
	h.mustOK(dave, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(other))})
	if code := watch(dave, alice, true); code != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("watch across channels: %v", code)
	}

	// Watching asks the sharer for a keyframe, at most once a second.
	mark := aliceConn.mark()
	if code := watch(bob, alice, true); code != pb.Code_CODE_OK {
		t.Fatalf("watch: %v", code)
	}
	if got := keyframeRequests(aliceConn.since(mark)); !slices.Equal(got, []uint32{id}) {
		t.Fatalf("KeyframeRequests after the first watch: %v", got)
	}
	h.now = h.now.Add(300 * time.Millisecond)
	if code := watch(carol, alice, true); code != pb.Code_CODE_OK {
		t.Fatalf("watch: %v", code)
	}
	h.a.handle(&ShareKeyframe{Share: id}) // the relay asks too
	h.a.afterDrain()
	if got := keyframeRequests(aliceConn.since(mark)); len(got) != 1 {
		t.Fatalf("KeyframeRequests within 1 s: %v", got)
	}
	h.now = h.now.Add(700 * time.Millisecond)
	h.a.afterDrain()
	if got := keyframeRequests(aliceConn.since(mark)); !slices.Equal(got, []uint32{id, id}) {
		t.Fatalf("coalesced KeyframeRequest after 1 s: %v", got)
	}
	h.now = h.now.Add(5 * time.Second)
	h.a.afterDrain()
	if got := keyframeRequests(aliceConn.since(mark)); len(got) != 2 {
		t.Fatalf("KeyframeRequest without a reason: %v", got)
	}

	if _, viewers, _ := relay.Snapshot().Viewers(id); !slices.Equal(viewers, []model.SessionID{bob.session, carol.session}) {
		t.Fatalf("relay viewers %v", viewers)
	}
	// Unwatch, and moving away, unsubscribe.
	if code := watch(carol, alice, false); code != pb.Code_CODE_OK {
		t.Fatalf("unwatch: %v", code)
	}
	if code := watch(carol, alice, false); code != pb.Code_CODE_OK {
		t.Fatalf("unwatch twice: %v", code)
	}
	h.mustOK(bob, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(other))})
	if _, viewers, _ := relay.Snapshot().Viewers(id); len(viewers) != 0 {
		t.Fatalf("viewers after unwatch and move: %v", viewers)
	}
	if alice.share == nil {
		t.Fatal("a viewer leaving ended the share")
	}

	// A replacement share keeps its viewers.
	h.mustOK(bob, &pb.UserStateChange{ChannelId: proto.Uint32(0)})
	watch(bob, alice, true)
	id2 := startShare(h, alice)
	if _, viewers, _ := relay.Snapshot().Viewers(id2); !slices.Equal(viewers, []model.SessionID{bob.session}) {
		t.Fatalf("replacement viewers %v", viewers)
	}
	// A viewer disconnecting leaves the list.
	h.a.handle(&Leave{Session: bob.session, Reason: pb.RemoveReason_REMOVE_REASON_LEFT})
	h.a.afterDrain()
	if _, viewers, _ := relay.Snapshot().Viewers(id2); len(viewers) != 0 {
		t.Fatalf("viewers after disconnect: %v", viewers)
	}
}

func TestScreenShareImplicitEnds(t *testing.T) {
	h, relay := shareHarness(t, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	other := h.newChannel(admin, 0, "Other")
	obsConn, _ := h.join("observer")
	_, alice := h.join("alice", capable())

	// A move ends it in the same delta as the channel change.
	startShare(h, alice)
	mark := obsConn.mark()
	h.mustOK(alice, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(other))})
	var moved *pb.UserState
	for _, us := range userStates(obsConn.since(mark), alice.session) {
		if us.ChannelId != nil {
			moved = us
		}
	}
	if moved == nil || moved.ScreenShare == nil || moved.ScreenShare.ShareId != 0 {
		t.Fatalf("move delta %v", moved)
	}
	if relay.Snapshot().Shares() != 0 {
		t.Fatal("relay still has the share after the move")
	}

	// Self-mute does not end it; an admin mute does.
	startShare(h, alice)
	h.mustOK(alice, &pb.UserStateChange{SelfMute: proto.Bool(true)})
	if alice.share == nil {
		t.Fatal("self-mute ended the share")
	}
	mark = obsConn.mark()
	h.mustOK(admin, &pb.UserStateChange{Session: uint32(alice.session), Mute: proto.Bool(true)})
	us := userStates(obsConn.since(mark), alice.session)
	if alice.share != nil || len(us) != 1 || !us[0].GetMute() || us[0].ScreenShare.GetShareId() != 0 || us[0].ScreenShare == nil {
		t.Fatalf("admin mute: share %v deltas %v", alice.share, us)
	}
	h.mustOK(admin, &pb.UserStateChange{Session: uint32(alice.session), Mute: proto.Bool(false)})

	// Stop ends it (and is fine when not sharing).
	startShare(h, alice)
	mark = obsConn.mark()
	aclOK(h, alice, &pb.ScreenShareStop{})
	if got := lastShare(obsConn.since(mark), alice.session); got == nil || got.ShareId != 0 {
		t.Fatalf("stop broadcast %v", got)
	}
	aclOK(h, alice, &pb.ScreenShareStop{})

	// The relay's strike rule ends it and tells the sharer.
	id := startShare(h, alice)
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
	if alice.share != nil || !told {
		t.Fatalf("strike-out: share %v, told %v", alice.share, told)
	}
	h.a.handle(&ShareStruckOut{Share: id}) // stale: ignored
	h.a.afterDrain()

	// Disconnect: UserRemoved, and the relay drops it.
	startShare(h, alice)
	h.a.handle(&Leave{Session: alice.session, Reason: pb.RemoveReason_REMOVE_REASON_LEFT})
	h.a.afterDrain()
	if len(h.a.shares) != 0 || relay.Snapshot().Shares() != 0 {
		t.Fatal("share survived its sharer")
	}
}

func TestScreenShareUpdate(t *testing.T) {
	h, _ := shareHarness(t, nil)
	obsConn, _ := h.join("observer")
	_, alice := h.join("alice", capable())
	if code := aclCode(h, alice, &pb.ScreenShareUpdate{HasAudio: true}); code != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("update without a share: %v", code)
	}
	startShare(h, alice)
	mark := obsConn.mark()
	aclOK(h, alice, &pb.ScreenShareUpdate{HasAudio: false})
	if got := lastShare(obsConn.since(mark), alice.session); got == nil || got.HasAudio || got.ShareId != alice.share.id || got.Width != 1280 {
		t.Fatalf("audio off delta %v", got)
	}
	mark = obsConn.mark()
	aclOK(h, alice, &pb.ScreenShareUpdate{HasAudio: false})
	if got := lastShare(obsConn.since(mark), alice.session); got != nil {
		t.Fatalf("no-op update broadcast %v", got)
	}

	m := startMsg()
	m.HasAudio, m.AudioChannels = false, 0
	aclOK(h, alice, m)
	if code := aclCode(h, alice, &pb.ScreenShareUpdate{HasAudio: true}); code != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("audio on for a share without audio: %v", code)
	}
}
