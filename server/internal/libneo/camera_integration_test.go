package libneo

import (
	"context"
	"crypto/x509"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/neotest"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Camera video against a real server: libneo sending to and watching a
// neoclient peer, and two libneo clients, on QUIC and the forced relay. The
// "encoder" hands back recorded 320x180 VP9 frames (vp9/testdata/real) for
// every order; wall-clock assertions are kept to presence and order.

func vp9Frame(t testing.TB, i int) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "vp9", "testdata", "real", fmt.Sprintf("s320-%02d.bin", i)))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// camSink records camera frames per sender; while block is set,
// CameraFrame waits on it.
type camSink struct {
	mu       sync.Mutex
	frames   map[uint32][]CameraFrame
	notify   chan struct{}
	delay    atomic.Int64 // ns to sleep in every call
	block    chan struct{}
	blockOn  atomic.Bool
	inCall   atomic.Int32
	inflight atomic.Int32
	calls    atomic.Int64
}

func newCamSink() *camSink {
	return &camSink{frames: map[uint32][]CameraFrame{}, notify: make(chan struct{}, 1), block: make(chan struct{})}
}

func (s *camSink) CameraFrame(f *CameraFrame) {
	s.inflight.Add(1)
	defer s.inflight.Add(-1)
	s.calls.Add(1)
	if s.blockOn.Load() {
		s.inCall.Add(1)
		<-s.block
		s.inCall.Add(-1)
	}
	if d := s.delay.Load(); d > 0 {
		time.Sleep(time.Duration(d))
	}
	cp := *f
	cp.Data = append([]byte(nil), f.Data...)
	s.mu.Lock()
	s.frames[f.Sender] = append(s.frames[f.Sender], cp)
	s.mu.Unlock()
	select {
	case s.notify <- struct{}{}:
	default:
	}
}

func (s *camSink) of(sender uint32) []CameraFrame {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]CameraFrame(nil), s.frames[sender]...)
}

// await waits until the frames of sender satisfy pred.
func (s *camSink) await(t *testing.T, sender uint32, within time.Duration, what string, pred func([]CameraFrame) bool) []CameraFrame {
	t.Helper()
	deadline := time.After(within)
	for {
		fs := s.of(sender)
		if pred(fs) {
			return fs
		}
		select {
		case <-s.notify:
		case <-time.After(50 * time.Millisecond):
		case <-deadline:
			t.Fatalf("camera frames from %d: no %s within %s (%d frames)", sender, what, within, len(fs))
		}
	}
}

// frames counts non-reset frames.
func frames(fs []CameraFrame) int {
	n := 0
	for _, f := range fs {
		if !f.Reset {
			n++
		}
	}
	return n
}

func newCamHarness(t *testing.T, srv *neotest.Server, name string, relay bool) (*harness, *camSink) {
	t.Helper()
	sink := newLiveSink(t)
	cfg, _ := proto.Marshal(&lnpb.ClientConfig{ClientVersion: "test", Os: "linux test", IdentitySpki: sink.spki(t), Camera: true})
	c, err := NewClient(cfg, sink)
	if err != nil {
		t.Fatal(err)
	}
	c.knobs = knobs{
		rootCAs:    x509.NewCertPool(),
		relayDelay: 2 * time.Second,
		backoff:    func(int) time.Duration { return 100 * time.Millisecond },
		statsEvery: 200 * time.Millisecond,
	}
	cs := newCamSink()
	if rc := c.SetCameraSink(cs); rc != OK {
		t.Fatalf("SetCameraSink: %d", rc)
	}
	t.Cleanup(func() {
		c.Disconnect()
		c.Close()
	})
	h := &harness{t: t, srv: srv, c: c, sink: sink}
	h.opts = &lnpb.ConnectOptions{
		Address: srv.Addr, Username: name, E2Ee: true, AutoReconnect: true,
		PinnedCertSha256: [][]byte{srv.RelayCertHashes[0][:]},
	}
	if relay {
		h.opts.Transport = lnpb.Transport_TRANSPORT_RELAY
	}
	return h, cs
}

func cam320Opts(t *testing.T, q lnpb.CameraQuality) []byte {
	return mustMarshal(t, &lnpb.CameraStartOptions{CaptureWidth: 320, CaptureHeight: 180, CaptureFps: 30, Quality: q, TemporalLayers: 1})
}

// awaitCam waits for a CAMERA event matching pred.
func awaitCam(t *testing.T, h *harness, from *int, within time.Duration, pred func(*lnpb.CameraEvent) bool) *lnpb.CameraEvent {
	t.Helper()
	return await(t, h.sink, from, within, pred)
}

func isStarted(e *lnpb.CameraEvent) bool { return e.GetStarted() != nil }

// encoder plays the host's capture and encoder: a frame every 33 ms, the
// recorded keyframe when one is ordered, deltas otherwise.
type encoder struct {
	stop    chan struct{}
	done    chan struct{}
	ordered atomic.Int64
	sent    atomic.Int64
	invalid atomic.Int64
}

func startEncoder(t *testing.T, c *Client) *encoder {
	key := vp9Frame(t, 0)
	var deltas [][]byte
	for i := 1; i <= 7; i++ {
		deltas = append(deltas, vp9Frame(t, i))
	}
	e := &encoder{stop: make(chan struct{}), done: make(chan struct{})}
	go func() {
		defer close(e.done)
		tk := time.NewTicker(33 * time.Millisecond)
		defer tk.Stop()
		n := 0
		for {
			select {
			case <-e.stop:
				return
			case <-tk.C:
			}
			o, tok := c.CameraFrame(MonoNow())
			if tok <= 0 {
				continue
			}
			e.ordered.Add(1)
			for li, l := range o.Layers {
				if !l.Encode {
					continue
				}
				data, flags := deltas[n%len(deltas)], uint8(0)
				if l.Keyframe {
					data, flags = key, CameraKeyframe
				} else {
					n++
				}
				switch c.CameraSubmit(uint32(tok), uint8(li), flags, 0, data) {
				case OK:
					e.sent.Add(1)
				case ErrInvalid:
					e.invalid.Add(1)
				}
			}
		}
	}()
	t.Cleanup(e.halt)
	return e
}

func (e *encoder) halt() {
	select {
	case <-e.stop:
	default:
		close(e.stop)
	}
	<-e.done
}

func transports(t *testing.T, run func(t *testing.T, relay bool)) {
	for _, relay := range []bool{false, true} {
		name := "quic"
		if relay {
			name = "relay"
		}
		t.Run(name, func(t *testing.T) { run(t, relay) })
	}
}

// camGOPs is the camera GOPs a neoclient received from sender.
func camGOPs(c *neoclient.Client, sender uint32) []neoclient.VideoGOP {
	var out []neoclient.VideoGOP
	for _, g := range c.VideoGOPs(sender) {
		if g.Camera {
			out = append(out, g)
		}
	}
	return out
}

// libneo sends; a neoclient peer watches and sees valid GOPs.
func TestCameraSendToNeoclient(t *testing.T) {
	transports(t, func(t *testing.T, relay bool) {
		srv := neotest.Start(t)
		h, _ := newCamHarness(t, srv, "alice", relay)
		st := h.connected()
		alice := st.Session
		bob := srv.Client(t, "bob", neoclient.Options{Camera: true})
		if rc := h.c.CameraStart(cam320Opts(t, lnpb.CameraQuality_CAMERA_QUALITY_AUTO)); rc != OK {
			t.Fatalf("CameraStart: %d", rc)
		}
		started := awaitCam(t, h, &h.ev, 10*time.Second, isStarted).GetStarted()
		if started.ShareId == 0 || started.Width != 320 || started.Height != 180 || started.Fps != 30 || started.Restart {
			t.Fatalf("started %v", started)
		}
		bob.AwaitState(t, 10*time.Second, "alice's camera", func(s *neoclient.State) bool {
			u := s.Users[alice]
			return u != nil && u.GetCamera().GetShareId() == started.ShareId
		})
		enc := startEncoder(t, h.c)
		if err := bob.WatchCamera(context.Background(), alice, true, nil); err != nil {
			t.Fatal(err)
		}
		bob.AwaitVideo(t, 15*time.Second, "alice's camera GOPs", func(gops []*neoclient.VideoGOP) bool {
			n := 0
			for _, g := range gops {
				if g.Camera && g.Header.Sender == alice {
					n += len(g.Frames)
				}
			}
			return n >= 20
		})
		for _, g := range camGOPs(bob, alice) {
			if g.Header.ShareID != started.ShareId || g.Err != nil || len(g.Frames) == 0 || !g.Frames[0].Keyframe {
				t.Fatalf("gop %+v (err %v)", g.Header, g.Err)
			}
		}
		if enc.invalid.Load() != 0 {
			t.Fatalf("%d submits failed validation", enc.invalid.Load())
		}
		// Stats: the send side is counted.
		stats := await(t, h.sink, &h.ev, 5*time.Second, func(s *lnpb.Stats) bool {
			return s.GetCameraSend().GetShareId() == started.ShareId && len(s.GetCameraSend().GetLayers()) == 1 &&
				s.GetCameraSend().GetLayers()[0].GetFramesEncoded() > 0
		})
		if stats.GetCameraSend().GetLayers()[0].GetGops() == 0 {
			t.Fatalf("send stats %v", stats.GetCameraSend())
		}
		// Stop: the peer sees it end; the stopped event says why.
		enc.halt()
		if rc := h.c.CameraStop(); rc != OK {
			t.Fatalf("CameraStop: %d", rc)
		}
		ev := awaitCam(t, h, &h.ev, 5*time.Second, func(e *lnpb.CameraEvent) bool { return e.GetStopped() != nil })
		if ev.GetStopped().Reason != lnpb.CameraStopReason_CAMERA_STOP_REASON_LOCAL {
			t.Fatalf("stopped %v", ev)
		}
		bob.AwaitState(t, 10*time.Second, "alice's camera ended", func(s *neoclient.State) bool {
			return s.Users[alice] != nil && s.Users[alice].GetCamera() == nil
		})
		if o, rc := h.c.CameraFrame(0); rc != ErrState || o.Encode != 0 {
			t.Fatalf("CameraFrame after stop: %d", rc)
		}
	})
}

// sendGOPs plays a neoclient camera: a GOP of 8 frames every 250 ms until
// stop.
func sendGOPs(t *testing.T, c *neoclient.Client, share uint32, stop <-chan struct{}) {
	key := vp9Frame(t, 0)
	var deltas [][]byte
	for i := 1; i <= 7; i++ {
		deltas = append(deltas, vp9Frame(t, i))
	}
	go func() {
		for gop := uint32(1); ; gop++ {
			fs := []wire.VideoFrame{{Keyframe: true, Data: key}}
			for i, d := range deltas {
				fs = append(fs, wire.VideoFrame{TS: uint32(i+1) * 33_333, Data: d})
			}
			_, _ = c.SendCameraGOP(share, 0, gop, fs...)
			select {
			case <-stop:
				return
			case <-time.After(250 * time.Millisecond):
			}
		}
	}()
}

// libneo watches a neoclient camera: frames in order, keyframe first, the
// layer's size, a presentation time for a 30 fps camera.
func TestCameraWatchNeoclient(t *testing.T) {
	transports(t, func(t *testing.T, relay bool) {
		srv := neotest.Start(t)
		h, cs := newCamHarness(t, srv, "alice", relay)
		h.connected()
		bob := srv.Client(t, "bob", neoclient.Options{Camera: true})
		share, err := bob.CameraStart(context.Background(), &pb.CameraStart{Codec: "vp09.00.10.08", CodedWidth: 320, CodedHeight: 180, Framerate: 30, TemporalLayers: 1})
		if err != nil {
			t.Fatal(err)
		}
		// The roster has seen bob's camera before the wanted set goes in.
		from := 0
		await(t, h.sink, &from, 10*time.Second, func(sm *pb.ServerMessage) bool {
			return sm.GetUserState().GetSession() == bob.Session() && sm.GetUserState().GetCamera().GetShareId() == share
		})
		if rc := h.c.CameraWatch(mustMarshal(t, &lnpb.CameraWatchSet{Wants: []*lnpb.CameraWant{{Session: bob.Session(), TileWidth: 640, TileHeight: 360}}})); rc != OK {
			t.Fatalf("CameraWatch: %d", rc)
		}
		v := awaitCam(t, h, &h.ev, 10*time.Second, func(e *lnpb.CameraEvent) bool { return e.GetViewer() != nil }).GetViewer()
		if v.Session != bob.Session() || v.ShareId != share || v.Ended || v.Width != 320 || v.Unsupported != "" {
			t.Fatalf("viewer %v", v)
		}
		stop := make(chan struct{})
		defer close(stop)
		sendGOPs(t, bob, share, stop)
		fs := cs.await(t, bob.Session(), 15*time.Second, "24 frames", func(fs []CameraFrame) bool { return frames(fs) >= 24 })
		if fs[0].Reset || !fs[0].Keyframe {
			t.Fatalf("first frame %+v", fs[0])
		}
		var last int64 = -1
		for i, f := range fs {
			if f.Reset {
				continue
			}
			if f.ShareID != share || f.Width != 320 || f.Height != 180 || len(f.Data) == 0 || f.PresentMonoNs == 0 {
				t.Fatalf("frame %d: %+v", i, f)
			}
			if f.TimestampUs <= last {
				t.Fatalf("frame %d: timestamp %d after %d", i, f.TimestampUs, last)
			}
			last = f.TimestampUs
		}
		stats := await(t, h.sink, &h.ev, 5*time.Second, func(s *lnpb.Stats) bool {
			return len(s.GetCameraView()) == 1 && s.GetCameraView()[0].GetFrames() > 0
		})
		if cv := stats.GetCameraView()[0]; cv.Session != bob.Session() || cv.ShareId != share || cv.Width != 320 {
			t.Fatalf("view stats %v", cv)
		}
		// bob stops: the viewer ends.
		if err := bob.CameraStop(context.Background()); err != nil {
			t.Fatal(err)
		}
		awaitCam(t, h, &h.ev, 10*time.Second, func(e *lnpb.CameraEvent) bool { return e.GetViewer().GetEnded() })
	})
}

// Two libneo clients: carol watches alice; replace and a new preset keep
// carol watching without a new wanted set; stop ends the viewer.
func TestCameraLibneoToLibneo(t *testing.T) {
	transports(t, func(t *testing.T, relay bool) {
		srv := neotest.Start(t)
		a, _ := newCamHarness(t, srv, "alice", relay)
		alice := a.connected().Session
		c, cs := newCamHarness(t, srv, "carol", relay)
		c.connected()
		if rc := a.c.CameraStart(cam320Opts(t, lnpb.CameraQuality_CAMERA_QUALITY_AUTO)); rc != OK {
			t.Fatalf("CameraStart: %d", rc)
		}
		first := awaitCam(t, a, &a.ev, 10*time.Second, isStarted).GetStarted()
		startEncoder(t, a.c)
		from := 0
		await(t, c.sink, &from, 10*time.Second, func(sm *pb.ServerMessage) bool {
			return sm.GetUserState().GetSession() == alice && sm.GetUserState().GetCamera().GetShareId() == first.ShareId
		})
		if rc := c.c.CameraWatch(mustMarshal(t, &lnpb.CameraWatchSet{Wants: []*lnpb.CameraWant{{Session: alice}}})); rc != OK {
			t.Fatalf("CameraWatch: %d", rc)
		}
		cs.await(t, alice, 15*time.Second, "frames", func(fs []CameraFrame) bool { return frames(fs) >= 10 })

		// Replace: a new share id; carol keeps receiving, now of the new one.
		if rc := a.c.CameraReplace(cam320Opts(t, lnpb.CameraQuality_CAMERA_QUALITY_AUTO)); rc != OK {
			t.Fatalf("CameraReplace: %d", rc)
		}
		second := awaitCam(t, a, &a.ev, 10*time.Second, isStarted).GetStarted()
		if second.ShareId == first.ShareId || !second.Restart {
			t.Fatalf("replace: %v after %v", second, first)
		}
		cs.await(t, alice, 15*time.Second, "frames of the new share id", func(fs []CameraFrame) bool {
			n := 0
			for _, f := range fs {
				if !f.Reset && f.ShareID == second.ShareId {
					n++
				}
			}
			return n >= 5
		})

		// A new preset: the top of the very low ladder (180p at 15 fps).
		if rc := a.c.CameraSetQuality(int32(lnpb.CameraQuality_CAMERA_QUALITY_VERY_LOW)); rc != OK {
			t.Fatalf("CameraSetQuality: %d", rc)
		}
		third := awaitCam(t, a, &a.ev, 10*time.Second, isStarted).GetStarted()
		if third.Fps != 15 || third.ShareId == second.ShareId {
			t.Fatalf("very low: %v", third)
		}
		cs.await(t, alice, 15*time.Second, "frames after the preset change", func(fs []CameraFrame) bool {
			n := 0
			for _, f := range fs {
				if !f.Reset && f.ShareID == third.ShareId {
					n++
				}
			}
			return n >= 3
		})

		// Stop: carol's viewer ends.
		a.c.CameraStop()
		awaitCam(t, c, &c.ev, 10*time.Second, func(e *lnpb.CameraEvent) bool { return e.GetViewer().GetEnded() && e.GetViewer().Session == alice })
	})
}

// A CameraStart over max_cameras_per_channel is refused: stopped REFUSED
// with CODE_CONFLICT.
func TestCameraRefusedOverChannelLimit(t *testing.T) {
	srv := neotest.Start(t, neotest.Options{Configure: func(c *config.Config) { c.MaxCamerasPerChannel = 1 }})
	bob := srv.Client(t, "bob", neoclient.Options{Camera: true})
	if _, err := bob.CameraStart(context.Background(), &pb.CameraStart{Codec: "vp09.00.10.08", CodedWidth: 320, CodedHeight: 180, Framerate: 30}); err != nil {
		t.Fatal(err)
	}
	h, _ := newCamHarness(t, srv, "alice", false)
	h.connected()
	if rc := h.c.CameraStart(cam320Opts(t, lnpb.CameraQuality_CAMERA_QUALITY_AUTO)); rc != OK {
		t.Fatalf("CameraStart: %d", rc)
	}
	st := awaitCam(t, h, &h.ev, 10*time.Second, func(e *lnpb.CameraEvent) bool { return e.GetStopped() != nil }).GetStopped()
	if st.Reason != lnpb.CameraStopReason_CAMERA_STOP_REASON_REFUSED || st.Code != pb.Code_CODE_CONFLICT {
		t.Fatalf("stopped %v", st)
	}
	if _, rc := h.c.CameraFrame(0); rc != ErrState {
		t.Fatalf("CameraFrame after a refusal: %d", rc)
	}
}

// The server ends the camera when its user moves channel: stopped
// SERVER_ENDED, and the watcher in the old channel loses the viewer.
func TestCameraServerEndsOnChannelMove(t *testing.T) {
	srv := neotest.Start(t)
	a, _ := newCamHarness(t, srv, "alice", false)
	a.opts.AdminToken = srv.BootstrapToken()
	alice := a.connected().Session
	if rc := a.c.CameraStart(cam320Opts(t, lnpb.CameraQuality_CAMERA_QUALITY_AUTO)); rc != OK {
		t.Fatalf("CameraStart: %d", rc)
	}
	awaitCam(t, a, &a.ev, 10*time.Second, isStarted)
	startEncoder(t, a.c)
	room := a.reply(a.send(&pb.ChannelCreate{Name: "Room"})).GetResult().GetChannelId()
	if room == 0 {
		t.Fatal("no channel created")
	}
	ch := room
	if r := a.reply(a.send(&pb.UserStateChange{Session: alice, ChannelId: &ch})).GetResult(); r.GetCode() != pb.Code_CODE_OK {
		t.Fatalf("move: %v", r)
	}
	st := awaitCam(t, a, &a.ev, 10*time.Second, func(e *lnpb.CameraEvent) bool { return e.GetStopped() != nil }).GetStopped()
	if st.Reason != lnpb.CameraStopReason_CAMERA_STOP_REASON_SERVER_ENDED {
		t.Fatalf("stopped %v", st)
	}
	if _, rc := a.c.CameraFrame(0); rc != ErrState {
		t.Fatalf("CameraFrame after the server ended it: %d", rc)
	}
}

// A server restart: the camera starts again on the new session by itself;
// a viewer that sends its wanted set again receives again.
func TestCameraAcrossReconnect(t *testing.T) {
	srv := neotest.Start(t)
	a, _ := newCamHarness(t, srv, "alice", false)
	a.connected()
	c, cs := newCamHarness(t, srv, "carol", false)
	c.connected()
	if rc := a.c.CameraStart(cam320Opts(t, lnpb.CameraQuality_CAMERA_QUALITY_AUTO)); rc != OK {
		t.Fatalf("CameraStart: %d", rc)
	}
	awaitCam(t, a, &a.ev, 10*time.Second, isStarted)
	startEncoder(t, a.c)

	srv.Restart(t)
	await(t, a.sink, &a.ev, 20*time.Second, phase(lnpb.Phase_PHASE_RECONNECTING))
	alice := a.awaitConnected().Session
	again := awaitCam(t, a, &a.ev, 15*time.Second, isStarted).GetStarted()
	c.awaitConnected()
	from := 0
	// carol's new session sees alice's restarted camera; she asks again.
	await(t, c.sink, &from, 15*time.Second, func(sm *pb.ServerMessage) bool {
		return sm.GetUserState().GetSession() == alice && sm.GetUserState().GetCamera().GetShareId() == again.ShareId
	})
	if rc := c.c.CameraWatch(mustMarshal(t, &lnpb.CameraWatchSet{Wants: []*lnpb.CameraWant{{Session: alice}}})); rc != OK {
		t.Fatalf("CameraWatch: %d", rc)
	}
	cs.await(t, alice, 15*time.Second, "frames after the reconnect", func(fs []CameraFrame) bool {
		n := 0
		for _, f := range fs {
			if !f.Reset && f.ShareID == again.ShareId {
				n++
			}
		}
		return n >= 5
	})
	// neo_disconnect turns the camera off with a stopped event.
	a.c.Disconnect()
	st := awaitCam(t, a, &a.ev, 5*time.Second, func(e *lnpb.CameraEvent) bool { return e.GetStopped() != nil }).GetStopped()
	if st.Reason != lnpb.CameraStopReason_CAMERA_STOP_REASON_DISCONNECTED {
		t.Fatalf("stopped %v", st)
	}
}

// A slow on_camera_frame overflows the viewer's queue: the GOP is given up
// (0x12), a Reset is delivered, and frames resume at a keyframe.
func TestCameraSlowSinkDropsGop(t *testing.T) {
	srv := neotest.Start(t)
	h, cs := newCamHarness(t, srv, "alice", false)
	h.connected()
	bob := srv.Client(t, "bob", neoclient.Options{Camera: true})
	share, err := bob.CameraStart(context.Background(), &pb.CameraStart{Codec: "vp09.00.10.08", CodedWidth: 320, CodedHeight: 180, Framerate: 30, TemporalLayers: 1})
	if err != nil {
		t.Fatal(err)
	}
	from := 0
	await(t, h.sink, &from, 10*time.Second, func(sm *pb.ServerMessage) bool {
		return sm.GetUserState().GetCamera().GetShareId() == share
	})
	cs.blockOn.Store(true)
	if rc := h.c.CameraWatch(mustMarshal(t, &lnpb.CameraWatchSet{Wants: []*lnpb.CameraWant{{Session: bob.Session()}}})); rc != OK {
		t.Fatalf("CameraWatch: %d", rc)
	}
	stop := make(chan struct{})
	defer close(stop)
	sendGOPs(t, bob, share, stop)
	// Wait until frames pile up behind the blocked call, then until the
	// queue overflowed.
	deadline := time.Now().Add(20 * time.Second)
	for {
		var drops uint32
		if s := h.c.sess.Load(); s != nil && s.view != nil {
			for _, v := range s.view.stats() {
				drops += v.QueueDrops
			}
		}
		if drops > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the viewer's queue never overflowed")
		}
		time.Sleep(50 * time.Millisecond)
	}
	cs.blockOn.Store(false)
	close(cs.block)
	fs := cs.await(t, bob.Session(), 15*time.Second, "a reset then a keyframe", func(fs []CameraFrame) bool {
		for i, f := range fs {
			if f.Reset {
				for _, g := range fs[i+1:] {
					if !g.Reset {
						return g.Keyframe
					}
				}
			}
		}
		return false
	})
	_ = fs
}

// neo_client_free while a camera frame callback runs: free waits for it,
// and no frame is delivered after it returns.
func TestCameraFreeWhileFramesInFlight(t *testing.T) {
	srv := neotest.Start(t)
	h, cs := newCamHarness(t, srv, "alice", false)
	h.connected()
	bob := srv.Client(t, "bob", neoclient.Options{Camera: true})
	share, err := bob.CameraStart(context.Background(), &pb.CameraStart{Codec: "vp09.00.10.08", CodedWidth: 320, CodedHeight: 180, Framerate: 30, TemporalLayers: 1})
	if err != nil {
		t.Fatal(err)
	}
	from := 0
	await(t, h.sink, &from, 10*time.Second, func(sm *pb.ServerMessage) bool {
		return sm.GetUserState().GetCamera().GetShareId() == share
	})
	cs.blockOn.Store(true)
	h.c.CameraWatch(mustMarshal(t, &lnpb.CameraWatchSet{Wants: []*lnpb.CameraWant{{Session: bob.Session()}}}))
	stop := make(chan struct{})
	defer close(stop)
	sendGOPs(t, bob, share, stop)
	deadline := time.Now().Add(15 * time.Second)
	for cs.inCall.Load() == 0 {
		if time.Now().After(deadline) {
			t.Fatal("no camera frame callback")
		}
		time.Sleep(5 * time.Millisecond)
	}
	freed := make(chan struct{})
	go func() {
		h.c.Disconnect()
		h.c.Close()
		close(freed)
	}()
	select {
	case <-freed:
		t.Fatal("free returned while a camera callback was in flight")
	case <-time.After(200 * time.Millisecond):
	}
	cs.blockOn.Store(false)
	close(cs.block)
	select {
	case <-freed:
	case <-time.After(10 * time.Second):
		t.Fatal("free never returned")
	}
	if n := cs.inflight.Load(); n != 0 {
		t.Fatalf("%d camera callbacks running after free", n)
	}
	n := cs.calls.Load()
	time.Sleep(300 * time.Millisecond)
	if cs.calls.Load() != n {
		t.Fatal("camera frames delivered after free")
	}
}
