package session_test

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/quic-go/webtransport-go"
	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/neotest"
	"github.com/thenets/mumble-neo/server/internal/netimpair"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/session"
	"github.com/thenets/mumble-neo/server/internal/transport"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// The VP9 golden vectors of the validator (real Chromium WebCodecs output
// and hand-made malformed frames).
const vp9Testdata = "../vp9/testdata"

func vector(t testing.TB, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(vp9Testdata, name))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// gop320 is a real 320x180 GOP: a keyframe and deltas 1..n (the deltas of
// s320 repeat after 7: the validator is stateless, so any order passes).
func gop320(t testing.TB, n int) []wire.VideoFrame {
	t.Helper()
	frames := []wire.VideoFrame{{Keyframe: true, Data: vector(t, "real/s320-00.bin")}}
	for i := 0; i < n; i++ {
		frames = append(frames, wire.VideoFrame{TS: uint32(i+1) * 33333, Data: vector(t, fmt.Sprintf("real/s320-%02d.bin", 1+i%7))})
	}
	return frames
}

func start320(audio bool) *pb.ScreenShareStart {
	m := &pb.ScreenShareStart{Codec: "vp09.00.10.08", CodedWidth: 320, CodedHeight: 180, Framerate: 30}
	if audio {
		m.HasAudio, m.AudioChannels = true, 2
	}
	return m
}

func (s *testServer) sharer(t *testing.T, name string, probe byte) *neoclient.Client {
	o := s.opts(name, probe)
	o.ScreenShare = true
	return neoclient.Join(t, s.url, o)
}

// opus20 stands in for an encrypted share audio body (the server checks
// only its size, docs/e2ee.md).
var opus20 = append([]byte{0xf8, 0xff, 0xfe, 0x01, 0x02}, make([]byte, 24)...)

func TestScreenShareRelay(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	alice := s.sharer(t, "alice", 1)
	bob := s.sharer(t, "bob", 2)
	carol := s.sharer(t, "carol", 3)                    // capable, not watching
	dave := neoclient.Join(t, s.url, s.opts("dave", 4)) // no capability
	if _, err := alice.WaitUser("dave", 5*time.Second); err != nil {
		t.Fatal(err)
	}

	id, err := alice.ShareStart(ctxT(t), start320(true))
	if err != nil {
		t.Fatal(err)
	}
	// Everyone, dave included, sees the share.
	for _, c := range []*neoclient.Client{bob, carol, dave} {
		c.AwaitState(t, 5*time.Second, "alice sharing", func(st *neoclient.State) bool {
			u := st.UserNamed("alice")
			return u != nil && u.ScreenShare.GetShareId() == id && u.ScreenShare.Width == 320
		})
	}
	if err := dave.Watch(ctxT(t), alice.Session(), true); neoclient.CodeOf(err) != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("watch without capability: %v", err)
	}
	if err := bob.Watch(ctxT(t), alice.Session(), true); err != nil {
		t.Fatal(err)
	}
	neoclient.Await(t, alice, 5*time.Second, func(kr *pb.KeyframeRequest) bool { return kr.ShareId == id })

	g1 := gop320(t, 7)
	if _, err := alice.SendVideoGOP(id, 1, g1...); err != nil {
		t.Fatal(err)
	}
	// The next GOP's stream could overtake this one's last frames (QUIC
	// orders bytes per stream only) and supersede them.
	bob.AwaitVideo(t, 5*time.Second, "GOP 1", func(gops []*neoclient.VideoGOP) bool { return len(gops) == 1 && gops[0].Done })
	g2 := gop320(t, 3)
	g2[0].Data = vector(t, "real/s320-08.bin")
	g2[0].TS = 0
	if _, err := alice.SendVideoGOP(id, 5, g2...); err != nil {
		t.Fatal(err)
	}
	bob.AwaitVideo(t, 5*time.Second, "two GOPs", func(gops []*neoclient.VideoGOP) bool {
		return len(gops) == 2 && gops[0].Done && gops[1].Done
	})
	gops := bob.VideoGOPs(0)
	for i, want := range []struct {
		gop    uint32
		frames []wire.VideoFrame
	}{{1, g1}, {2, g2}} { // the 0x14 gop is bob's own counter (the sharer sent 1 and 5)
		g := gops[i]
		if g.Header != (wire.VideoHeader{Sender: alice.Session(), ShareID: id, GOP: want.gop}) {
			t.Fatalf("GOP %d header %+v", i, g.Header)
		}
		if len(g.Frames) != len(want.frames) {
			t.Fatalf("GOP %d: %d frames, want %d", i, len(g.Frames), len(want.frames))
		}
		for j, f := range g.Frames {
			w := want.frames[j]
			if f.Keyframe != (j == 0) || f.TS != w.TS || !bytes.Equal(f.Data, w.Data) {
				t.Fatalf("GOP %d frame %d differs (K %v ts %d len %d)", i, j, f.Keyframe, f.TS, len(f.Data))
			}
		}
	}

	// Share audio: Opus 20 ms only, to subscribers only, only while on.
	if err := alice.SendShareAudio(2, opus20, false, false); err != nil {
		t.Fatal(err)
	}
	if err := alice.SendShareAudio(4, []byte{0xf0, 1}, false, false); err != nil { // too short for an encrypted body
		t.Fatal(err)
	}
	if err := alice.SendShareAudio(6, opus20, false, true); err != nil { // on the 0x03 fallback stream
		t.Fatal(err)
	}
	if err := bob.WaitShareAudio(alice.Session(), 2, 5*time.Second); err != nil {
		t.Fatal(err)
	}
	// The datagram and the fallback stream body may arrive in either order.
	got := bob.ShareAudio(alice.Session())
	if got[0].Seq+got[1].Seq != 8 || !bytes.Equal(got[0].Body, opus20) || !bytes.Equal(got[1].Body, opus20) {
		t.Fatalf("share audio %+v", got)
	}
	if err := alice.ShareUpdate(ctxT(t), false); err != nil {
		t.Fatal(err)
	}
	if err := alice.SendShareAudio(8, opus20, false, false); err != nil {
		t.Fatal(err)
	}
	// A datagram after it (voice loopback) proves the path is idle, not slow.
	time.Sleep(200 * time.Millisecond)
	if n := len(bob.ShareAudio(alice.Session())); n != 2 {
		t.Fatalf("share audio while off: %d bodies", n)
	}
	for _, c := range []*neoclient.Client{carol, dave} {
		if n := len(c.VideoGOPs(0)); n != 0 {
			t.Fatalf("%d GOPs reached a non-subscriber", n)
		}
		if n := len(c.ShareAudio(alice.Session())); n != 0 {
			t.Fatalf("share audio reached a non-subscriber")
		}
	}

	// Stop: the delta reaches everyone; a stream for the old id is reset.
	if err := alice.ShareStop(ctxT(t)); err != nil {
		t.Fatal(err)
	}
	dave.AwaitState(t, 5*time.Second, "share ended", func(st *neoclient.State) bool {
		return st.UserNamed("alice").ScreenShare == nil
	})
	u, err := alice.WriteVideoGOP(id, 9, g1...)
	expectReset(t, u, err, wire.VideoResetEnded, "stream after stop")
	if st := s.m.Video().Stats(); st.Frames != uint64(len(g1)+len(g2)) || st.Invalid != 0 {
		t.Fatalf("relay stats %+v", st)
	}
}

// expectReset expects the server to stop an open 0x04 stream with want.
func expectReset(t *testing.T, u *neoclient.VideoUp, err error, want uint32, what string) {
	t.Helper()
	if err != nil {
		// The reset may already have reached a write.
		var se *webtransport.StreamError
		if errors.As(err, &se) && uint32(se.ErrorCode) == want {
			return
		}
		t.Fatalf("%s: send: %v", what, err)
	}
	code, err := u.WaitReset(5 * time.Second)
	if err != nil || code != want {
		t.Fatalf("%s: reset %#x (%v), want %#x", what, code, err, want)
	}
}

func TestScreenShareRejects(t *testing.T) {
	t.Parallel()
	s := neotest.Start(t, neotest.Options{Configure: func(c *config.Config) {
		c.MaxVideoFrameBytes = 16 << 10
	}})
	alice := s.Client(t, "alice", neoclient.Options{ScreenShare: true, AdminToken: s.BootstrapToken()})
	bob := s.Client(t, "bob", neoclient.Options{ScreenShare: true})
	// The public status counters work against either server. The monitor
	// samples them asynchronously and rate-limits status requests.
	awaitRelay := func(frames, invalid uint64) *pb.ServerStatusRelay {
		ctx := ctxT(t)
		tick := time.NewTicker(500 * time.Millisecond)
		defer tick.Stop()
		for {
			status, err := neoclient.Call[*pb.ServerStatus](ctx, alice, &pb.ServerStatusGet{})
			if err != nil {
				t.Fatal(err)
			}
			st := status.GetRelay()
			if st != nil && st.Frames >= frames && st.Invalid >= invalid {
				return st
			}
			select {
			case <-tick.C:
			case <-ctx.Done():
				t.Fatalf("relay never reached %d frames and %d invalid streams: %v", frames, invalid, st)
			}
		}
	}
	if err := bob.Watch(ctxT(t), alice.Session(), true); neoclient.CodeOf(err) != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("watch before the share: %v", err)
	}
	key := vector(t, "real/s320-00.bin")
	delta := vector(t, "real/s320-01.bin")
	k := func(b []byte) wire.VideoFrame { return wire.VideoFrame{Keyframe: true, Data: b} }
	d := func(b []byte) wire.VideoFrame { return wire.VideoFrame{Data: b} }

	cases := []struct {
		name   string
		frames []wire.VideoFrame
		raw    []byte
		start  *pb.ScreenShareStart
	}{
		{name: "delta first", frames: []wire.VideoFrame{d(delta)}},
		{name: "delta marked K", frames: []wire.VideoFrame{k(delta)}},
		{name: "keyframe not marked K", frames: []wire.VideoFrame{d(key)}},
		{name: "second keyframe in a GOP", frames: []wire.VideoFrame{k(key), d(delta), k(key)}},
		{name: "keyframe inside a GOP without K", frames: []wire.VideoFrame{k(key), d(key)}},
		{name: "garbage", frames: []wire.VideoFrame{k(vector(t, "bad/garbage-16.bin"))}},
		{name: "profile 1", frames: []wire.VideoFrame{k(vector(t, "bad/k320-profile1-444.bin"))}},
		{name: "truncated", frames: []wire.VideoFrame{k(vector(t, "bad/k320-trunc-8.bin"))}},
		{name: "wrong dims", frames: []wire.VideoFrame{k(key)},
			start: &pb.ScreenShareStart{Codec: "vp09.00.10.08", CodedWidth: 640, CodedHeight: 360, Framerate: 30}},
		{name: "oversize", frames: []wire.VideoFrame{k(vector(t, "real/s1080-00.bin"))}},
		{name: "reserved flags", raw: append([]byte{1, 0x80, 0, 0, 0, 0}, 0x82)},
		{name: "zero length", raw: []byte{0, 1, 0, 0, 0, 0}},
	}
	var shareID uint32
	for i, tc := range cases {
		m := tc.start
		if m == nil {
			m = start320(false)
		}
		// A fresh share every second case (and for its own size): strikes
		// are per share, three end it.
		if i%2 == 0 || tc.start != nil || cases[i-1].start != nil {
			var err error
			if shareID, err = alice.ShareStart(ctxT(t), m); err != nil {
				t.Fatal(err)
			}
		}
		u, err := alice.OpenVideoUp(shareID, uint32(i+1))
		if err == nil {
			if tc.raw != nil {
				err = u.WriteRaw(tc.raw)
			}
			for _, f := range tc.frames {
				if err == nil {
					err = u.WriteFrame(f)
				}
			}
		}
		expectReset(t, u, err, wire.VideoResetInvalid, tc.name)
	}

	// A stream that ends inside a frame is invalid too. The server read the
	// FIN, so QUIC delivers no STOP_SENDING: watch the relay's counter.
	id, err := alice.ShareStart(ctxT(t), start320(false))
	if err != nil {
		t.Fatal(err)
	}
	u, err := alice.OpenVideoUp(id, 1)
	if err != nil {
		t.Fatal(err)
	}
	if err := u.WriteRaw(wire.AppendVideoFrame(nil, k(key))[:100]); err != nil {
		t.Fatal(err)
	}
	if err := u.Close(); err != nil {
		t.Fatal(err)
	}
	awaitRelay(0, uint64(len(cases))+1)

	// Not the live share: 0x13 (and no strike).
	id, err = alice.ShareStart(ctxT(t), start320(false))
	if err != nil {
		t.Fatal(err)
	}
	u, err = alice.WriteVideoGOP(id+100, 1, k(key))
	expectReset(t, u, err, wire.VideoResetEnded, "another share id")
	// gop must increase.
	if err := bob.Watch(ctxT(t), alice.Session(), true); err != nil {
		t.Fatal(err)
	}
	if _, err := alice.SendVideoGOP(id, 5, k(key), d(delta)); err != nil {
		t.Fatal(err)
	}
	bob.AwaitVideo(t, 5*time.Second, "complete two-frame GOP", func(gops []*neoclient.VideoGOP) bool {
		return len(gops) == 1 && gops[0].Header.ShareID == id && gops[0].Done && len(gops[0].Frames) == 2
	})
	u, err = alice.WriteVideoGOP(id, 5, k(key))
	expectReset(t, u, err, wire.VideoResetInvalid, "repeated gop")

	// A received keyframe proves that each stream was admitted. Keep both
	// uploads open and wait for each in order before testing the third slot.
	for _, gop := range []uint32{10, 11} {
		u, err := alice.WriteVideoGOP(id, gop, wire.VideoFrame{Keyframe: true, TS: gop, Data: key})
		if err != nil {
			t.Fatal(err)
		}
		defer u.Abort()
		bob.AwaitVideo(t, 5*time.Second, fmt.Sprintf("keyframe from open GOP %d", gop), func(gops []*neoclient.VideoGOP) bool {
			for _, received := range gops {
				if received.Header.ShareID == id && len(received.Frames) > 0 && received.Frames[0].TS == gop {
					return true
				}
			}
			return false
		})
	}
	u3, err := alice.OpenVideoUp(id, 12)
	expectReset(t, u3, err, uint32(transport.StreamCodeRefused), "third stream")

	// Without the capability: video streams are refused, share audio ignored.
	plain := s.Client(t, "plain")
	u, err = plain.WriteVideoGOP(1, 1, k(key))
	expectReset(t, u, err, wire.VideoResetEnded, "no capability")
	if _, err := plain.ShareStart(ctxT(t), start320(false)); neoclient.CodeOf(err) != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("start without capability: %v", err)
	}
	// Valid: three frames before malformed input, the 2-frame GOP, and
	// one keyframe on each open upload. Invalid: every case, the truncated
	// stream and the repeated GOP.
	wantInvalid := uint64(len(cases)) + 2
	if st := awaitRelay(7, wantInvalid); st.Frames != 7 || st.Invalid != wantInvalid || st.WrongShare != 1 {
		t.Fatalf("relay stats %v", st)
	}
	if v := alice.Violations(); len(v) != 0 {
		t.Fatalf("violations %v", v)
	}
}

func TestScreenShareStrikeRule(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	alice := s.sharer(t, "alice", 1)
	bob := s.sharer(t, "bob", 2)
	id, err := alice.ShareStart(ctxT(t), start320(false))
	if err != nil {
		t.Fatal(err)
	}
	if err := bob.Watch(ctxT(t), alice.Session(), true); err != nil {
		t.Fatal(err)
	}
	garbage := wire.VideoFrame{Keyframe: true, Data: vector(t, "bad/garbage-16.bin")}
	for i := uint32(1); i <= 2; i++ {
		u, err := alice.WriteVideoGOP(id, i, garbage)
		expectReset(t, u, err, wire.VideoResetInvalid, "garbage")
	}
	if alice.Self().ScreenShare.GetShareId() != id {
		t.Fatal("share ended after two strikes")
	}
	mark := alice.Mark()
	u, err := alice.WriteVideoGOP(id, 3, garbage)
	expectReset(t, u, err, wire.VideoResetInvalid, "garbage")
	neoclient.AwaitSince(t, alice, mark, 5*time.Second, func(r *pb.Result) bool {
		return r.Code == pb.Code_CODE_INVALID_ARGUMENT
	})
	bob.AwaitState(t, 5*time.Second, "share ended by the strike rule", func(st *neoclient.State) bool {
		return st.UserNamed("alice").ScreenShare == nil
	})
	if n := len(bob.VideoGOPs(0)); n != 0 {
		t.Fatalf("invalid GOPs reached the viewer: %d", n)
	}
}

// TestScreenShareLayerStreams: each client layer has its own GOP sequence
// and its own bound of two open 0x04 streams, a layer outside the client
// layers is invalid, and T is checked against temporal_layers.
func TestScreenShareLayerStreams(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	alice := s.sharer(t, "alice", 1)
	id, err := alice.ShareStart(ctxT(t), &pb.ScreenShareStart{
		Codec: "vp09.00.10.08", CodedWidth: 642, CodedHeight: 362, Framerate: 30, TemporalLayers: 2,
		Layers: []*pb.ScreenShareLayer{{Width: 642, Height: 362, Bitrate: 1_000_000}, {Width: 320, Height: 180, Bitrate: 300_000}},
	})
	if err != nil {
		t.Fatal(err)
	}
	key0 := wire.VideoFrame{Keyframe: true, Data: vector(t, "real/s642-00.bin")}
	key1 := wire.VideoFrame{Keyframe: true, Data: vector(t, "real/s320-00.bin")}
	// Two open streams on layer 0 and two on layer 1 at once.
	var open []*neoclient.VideoUp
	for i, h := range []struct {
		layer uint8
		gop   uint32
		key   wire.VideoFrame
	}{{0, 1, key0}, {1, 1, key1}, {0, 2, key0}, {1, 2, key1}} {
		u, err := alice.WriteVideoGOPLayer(id, h.layer, h.gop, h.key)
		if err != nil {
			t.Fatalf("stream %d: %v", i, err)
		}
		open = append(open, u)
		time.Sleep(50 * time.Millisecond) // headers in gop order
	}
	for deadline := time.Now().Add(5 * time.Second); s.m.Video().Stats().Frames < 4; {
		if time.Now().After(deadline) {
			t.Fatalf("relay stats %+v", s.m.Video().Stats())
		}
		time.Sleep(5 * time.Millisecond)
	}
	u, err := alice.OpenVideoUpLayer(id, 1, 3)
	expectReset(t, u, err, uint32(transport.StreamCodeRefused), "third stream on layer 1")
	for _, u := range open {
		u.Abort()
	}
	time.Sleep(100 * time.Millisecond)
	u, err = alice.WriteVideoGOPLayer(id, 2, 1, key1)
	expectReset(t, u, err, wire.VideoResetInvalid, "layer 2")
	d := wire.VideoFrame{Temporal: 2, TS: 33333, Data: vector(t, "real/s320-01.bin")}
	u, err = alice.WriteVideoGOPLayer(id, 1, 5, key1, d)
	expectReset(t, u, err, wire.VideoResetInvalid, "T 2 of 2 temporal layers")
	k320 := key1
	u, err = alice.WriteVideoGOPLayer(id, 0, 5, k320)
	expectReset(t, u, err, wire.VideoResetInvalid, "a 320x180 keyframe on the 642x362 layer")
}

// TestScreenShareSlowViewer: a viewer behind a thin link loses GOPs (its
// streams are reset with 0x11 or 0x12) and makes the server ask the sharer
// for keyframes, while a viewer on a good link gets every frame.
func TestScreenShareSlowViewer(t *testing.T) {
	t.Parallel()
	s := startServer(t, func(_ *config.Config, o *session.Options) { o.Video.QueueBytes = 24 << 10 })
	alice := s.sharer(t, "alice", 1)
	fast := s.sharer(t, "fast", 2)
	addr := s.url[len("https://") : len(s.url)-len(transport.SessionPath)]
	p := netimpair.Start(t, addr, netimpair.Config{Bandwidth: 16 << 10, Latency: 10 * time.Millisecond})
	so := s.opts("slow", 3)
	so.ScreenShare = true
	// A small stream window: flow control, not just the proxy's queue,
	// makes the server's writes wait for this viewer.
	so.StreamReceiveWindow = 16 << 10
	slow := neoclient.Join(t, "https://"+p.Addr+transport.SessionPath, so)

	id, err := alice.ShareStart(ctxT(t), start320(false))
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range []*neoclient.Client{fast, slow} {
		if err := v.Watch(ctxT(t), alice.Session(), true); err != nil {
			t.Fatal(err)
		}
	}
	// The watches' KeyframeRequests (the second one coalesced to 1 s
	// later) are out of the way before the mark.
	time.Sleep(1500 * time.Millisecond)
	mark := alice.Mark()

	// 30 fps for 4.5 s in GOPs of 1.5 s, about 300 kbit/s: a GOP is far
	// more than the slow viewer's 24 KiB queue and 16 KiB/s link.
	const gops, perGOP = 3, 45
	var sent int
	for g := 0; g < gops; g++ {
		frames := gop320(t, perGOP-1)
		u, err := alice.OpenVideoUp(id, uint32(g+1))
		if err != nil {
			t.Fatal(err)
		}
		for _, f := range frames {
			if err := u.WriteFrame(f); err != nil {
				t.Fatal(err)
			}
			sent++
			time.Sleep(33 * time.Millisecond)
		}
		if err := u.Close(); err != nil {
			t.Fatal(err)
		}
	}
	fast.AwaitVideo(t, 10*time.Second, "every GOP on the fast link", func(gs []*neoclient.VideoGOP) bool {
		n := 0
		for _, g := range gs {
			if g.Done {
				n += len(g.Frames)
			}
		}
		return n == sent
	})
	for _, g := range fast.VideoGOPs(0) {
		if g.Reset != 0 || len(g.Frames) != perGOP {
			t.Fatalf("fast viewer GOP %d: reset %#x, %d frames", g.Header.GOP, g.Reset, len(g.Frames))
		}
	}
	slow.AwaitVideo(t, 10*time.Second, "a congestion reset on the thin link", func(gs []*neoclient.VideoGOP) bool {
		for _, g := range gs {
			if g.Reset == wire.VideoResetCongestion {
				return true
			}
		}
		return false
	})
	neoclient.AwaitSince(t, alice, mark, 5*time.Second, func(kr *pb.KeyframeRequest) bool { return kr.ShareId == id })
	var got int
	for _, g := range slow.VideoGOPs(0) {
		got += len(g.Frames)
	}
	st := s.m.Video().Stats()
	t.Logf("slow viewer: %d/%d frames; relay %+v; proxy %+v", got, sent, st, p.Stats())
	if st.Congested == 0 || got >= sent {
		t.Fatalf("slow viewer: %d congestion resets, %d/%d frames", st.Congested, got, sent)
	}
}

func TestScreenShareRateLimit(t *testing.T) {
	t.Parallel()
	s := startServer(t, nil)
	alice := s.sharer(t, "alice", 1)
	limited := 0
	for i := 0; i < 20; i++ {
		if err := alice.ShareStop(ctxT(t)); neoclient.CodeOf(err) == pb.Code_CODE_RATE_LIMITED {
			limited++
		} else if err != nil {
			t.Fatal(err)
		}
	}
	if limited < 5 || limited > 10 {
		t.Fatalf("%d of 20 rate limited (burst 10 at 2/s)", limited)
	}
	// Other requests have their own bucket.
	if _, err := alice.Ping(ctxT(t)); err != nil {
		t.Fatal(err)
	}
}
