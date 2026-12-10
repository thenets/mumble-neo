package libneo

import (
	"context"
	"encoding/binary"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/quic-go/webtransport-go"
	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/libneo/camera"
	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// The camera glue without a server: a session built by hand around a fake
// conn, fed ServerMessages through onMessage.

type nopCamSink struct{}

func (nopCamSink) CameraFrame(*CameraFrame) {}

// camTestSession is a synced session of a camera-enabled client, self 1 in
// channel 0, with camera limits in its ServerConfig.
func camTestSession(t *testing.T, cn conn) (*Client, *session, *fakeSink) {
	t.Helper()
	sink := newSink()
	c, err := NewClient(mustConfig(t, &lnpb.ClientConfig{ClientName: "test", Camera: true}), sink)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	if rc := c.SetCameraSink(nopCamSink{}); rc != OK {
		t.Fatalf("SetCameraSink %d", rc)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	r := &runner{c: c, ctx: ctx, cancel: cancel, opts: &lnpb.ConnectOptions{}}
	s := &session{
		c: c, r: r, conn: cn, ctx: ctx, cancel: cancel,
		out: make(chan []byte, controlQueue), voiceQ: make(chan voiceItem, voiceQueue),
		own: map[uint32]time.Time{}, targets: map[uint32]func(bool){}, calls: map[uint32]func(*pb.ServerMessage){},
		camOn: true,
	}
	s.view = newCamView(s)
	s.cfg.Store(&pb.ServerConfig{Camera: &pb.CameraConfig{Enabled: true, MaxWidth: 1280, MaxHeight: 720, MaxFps: 30, MaxBitrate: 2_000_000, MaxFrameBytes: 256 << 10}})
	u32 := func(v uint32) *uint32 { return &v }
	s.onMessage(&pb.ServerMessage{Msg: &pb.ServerMessage_UserState{UserState: &pb.UserState{Session: 1, ChannelId: u32(0)}}})
	s.self.Store(1)
	s.onMessage(&pb.ServerMessage{Msg: &pb.ServerMessage_ServerSync{ServerSync: &pb.ServerSync{Session: 1}}})
	s.synced.Store(true)
	c.sess.Store(s)
	return c, s, sink
}

func cam(share uint32) *pb.CameraInfo {
	return &pb.CameraInfo{ShareId: share, Codec: "vp09.00.10.08", Width: 320, Height: 180, Framerate: 30, TemporalLayers: 1,
		Layers: []*pb.ScreenShareLayer{{Width: 320, Height: 180, Bitrate: 150_000}}}
}

func userState(session uint32, channel *uint32, ci *pb.CameraInfo) *pb.ServerMessage {
	return &pb.ServerMessage{Msg: &pb.ServerMessage_UserState{UserState: &pb.UserState{Session: session, ChannelId: channel, Camera: ci}}}
}

func chanPtr(v uint32) *uint32 { return &v }

// drainControl returns the ClientMessages queued for the control stream.
func drainControl(t *testing.T, s *session) []*pb.ClientMessage {
	t.Helper()
	var out []*pb.ClientMessage
	for {
		select {
		case b := <-s.out:
			var m pb.ClientMessage
			// Strip wire.EncodeFrame's uvarint length prefix.
			n, k := binary.Uvarint(b)
			if err := proto.Unmarshal(b[k:k+int(n)], &m); err != nil {
				t.Fatal(err)
			}
			out = append(out, &m)
		default:
			return out
		}
	}
}

func cameraEvents(t *testing.T, sink *fakeSink) []*lnpb.CameraEvent {
	t.Helper()
	var out []*lnpb.CameraEvent
	for _, ev := range sink.snapshot() {
		if ev.kind == EventCamera {
			var e lnpb.CameraEvent
			if err := proto.Unmarshal(ev.payload, &e); err != nil {
				t.Fatal(err)
			}
			out = append(out, &e)
		}
	}
	return out
}

func waitCameraEvents(t *testing.T, sink *fakeSink, n int) []*lnpb.CameraEvent {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		evs := cameraEvents(t, sink)
		if len(evs) >= n {
			return evs
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d camera events, want %d", len(evs), n)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("no %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestSendRefusesCameraMessages(t *testing.T) {
	c := newTestClient(t, newSink())
	for _, m := range []*pb.ClientMessage{
		{Msg: &pb.ClientMessage_CameraStart{CameraStart: &pb.CameraStart{}}},
		{Msg: &pb.ClientMessage_CameraStop{CameraStop: &pb.CameraStop{}}},
		{Msg: &pb.ClientMessage_CameraWatch{CameraWatch: &pb.CameraWatch{}}},
	} {
		if rc := c.Send(mustMarshal(t, m)); rc != ErrInvalid {
			t.Errorf("Send(%T) = %d, want ErrInvalid", m.Msg, rc)
		}
	}
}

func TestCameraCallsNeedOptInAndConnection(t *testing.T) {
	c := newTestClient(t, newSink())
	opts := mustMarshal(t, &lnpb.CameraStartOptions{CaptureWidth: 640, CaptureHeight: 360})
	// No opt-in, no callbacks.
	if rc := c.CameraStart(opts); rc != ErrState {
		t.Fatalf("CameraStart without camera: %d", rc)
	}
	if rc := c.CameraWatch(mustMarshal(t, &lnpb.CameraWatchSet{})); rc != ErrState {
		t.Fatalf("CameraWatch without camera: %d", rc)
	}
	if _, rc := c.CameraFrame(0); rc != ErrState {
		t.Fatalf("CameraFrame: %d", rc)
	}
	if rc := c.CameraStop(); rc != OK {
		t.Fatalf("CameraStop when off: %d", rc)
	}
	// Bad options are refused before the state.
	for _, o := range []*lnpb.CameraStartOptions{{}, {CaptureWidth: 640}, {CaptureWidth: 640, CaptureHeight: 360, TemporalLayers: 4},
		{CaptureWidth: 640, CaptureHeight: 360, Quality: 9}, {CaptureWidth: 640, CaptureHeight: 360, CodecLevel: 123}} {
		if rc := c.CameraStart(mustMarshal(t, o)); rc != ErrInvalid {
			t.Errorf("CameraStart(%v) = %d, want ErrInvalid", o, rc)
		}
	}
	if rc := c.CameraSubmit(1, 0, 0x80, 0, nil); rc != ErrInvalid {
		t.Fatalf("CameraSubmit with unknown flags: %d", rc)
	}
	// The callbacks are set before connecting only.
	c.mu.Lock()
	c.run = &runner{}
	c.mu.Unlock()
	if rc := c.SetCameraSink(nopCamSink{}); rc != ErrState {
		t.Fatalf("SetCameraSink while running: %d", rc)
	}
	c.mu.Lock()
	c.run = nil
	c.mu.Unlock()
}

func TestCameraRosterAndPlanner(t *testing.T) {
	_, s, _ := camTestSession(t, nil)
	v := s.view
	s.onMessage(userState(2, chanPtr(0), cam(20)))
	s.onMessage(userState(3, chanPtr(5), cam(30))) // another channel
	s.onMessage(userState(4, chanPtr(0), nil))     // no camera
	v.mu.Lock()
	v.wants = []*lnpb.CameraWant{{Session: 2}, {Session: 3}, {Session: 4}, {Session: 1}}
	v.applyWantsLocked()
	got := v.planner.Next()
	v.mu.Unlock()
	if len(got) != 1 || got[0].Session != 2 || !got[0].Watch || got[0].Cap.MaxShortSide != camera.UnmeasuredShortSide {
		t.Fatalf("first batch %+v", got)
	}
	v.mu.Lock()
	v.planner.OnResult(got, true, nil)
	v.mu.Unlock()
	// A delta without the camera field leaves it as it was.
	s.onMessage(userState(2, nil, nil))
	v.mu.Lock()
	if next := v.planner.Next(); next != nil {
		t.Fatalf("unset camera field changed something: %+v", next)
	}
	v.mu.Unlock()
	// 3 joins our channel: wanted and live now.
	s.onMessage(userState(3, chanPtr(0), nil))
	v.mu.Lock()
	if next := v.planner.Next(); len(next) != 1 || next[0].Session != 3 {
		t.Fatalf("after 3 joined: %+v", next)
	}
	v.mu.Unlock()
	// share_id 0 ends 2's camera: no longer applied, nothing to send for it.
	s.onMessage(userState(2, nil, &pb.CameraInfo{}))
	v.mu.Lock()
	if _, ok := v.planner.Applied(2); ok {
		t.Fatal("ended camera still applied")
	}
	v.mu.Unlock()
}

func TestCameraViewerLifecycle(t *testing.T) {
	_, s, sink := camTestSession(t, nil)
	v := s.view
	s.onMessage(userState(2, chanPtr(0), cam(20)))
	v.mu.Lock()
	v.wants = []*lnpb.CameraWant{{Session: 2}}
	v.applyWantsLocked()
	v.mu.Unlock()
	// The pump creates the viewer before the CameraWatch goes out.
	v.pump(time.Now())
	if v.viewer(2) == nil {
		t.Fatal("no viewer before the subscription")
	}
	msgs := drainControl(t, s)
	if len(msgs) != 1 || len(msgs[0].GetCameraWatch().GetSubscriptions()) != 1 {
		t.Fatalf("control %v", msgs)
	}
	// One in flight: no second batch until its Result.
	s.onMessage(userState(5, chanPtr(0), cam(50)))
	v.mu.Lock()
	v.wants = append(v.wants, &lnpb.CameraWant{Session: 5})
	v.applyWantsLocked()
	v.mu.Unlock()
	v.pump(time.Now().Add(time.Second))
	if len(drainControl(t, s)) != 0 {
		t.Fatal("a second CameraWatch while one is in flight")
	}
	// Its reply is the core's: not forwarded.
	s.onMessage(&pb.ServerMessage{Req: msgs[0].Req, Msg: &pb.ServerMessage_Result{Result: &pb.Result{}}})
	for _, ev := range sink.snapshot() {
		if ev.kind == EventServerMessage {
			var sm pb.ServerMessage
			_ = proto.Unmarshal(ev.payload, &sm)
			if sm.Req == msgs[0].Req {
				t.Fatal("the CameraWatch Result was forwarded")
			}
		}
	}
	// A refusal: watch_refused, and the viewer created for it goes.
	v.pump(time.Now().Add(2 * time.Second))
	msgs = drainControl(t, s)
	if len(msgs) != 1 {
		t.Fatalf("second batch %v", msgs)
	}
	s.onMessage(&pb.ServerMessage{Req: msgs[0].Req, Msg: &pb.ServerMessage_Result{Result: &pb.Result{Code: pb.Code_CODE_NOT_FOUND, Session: 5}}})
	if v.viewer(5) != nil {
		t.Fatal("viewer of a refused camera kept")
	}
	eventually(t, "a watch_refused event", func() bool {
		for _, e := range cameraEvents(t, sink) {
			if r := e.GetWatchRefused(); r != nil && r.Session == 5 && r.Code == pb.Code_CODE_NOT_FOUND {
				return true
			}
		}
		return false
	})
	// A restarted camera updates the viewer; leaving our channel ends it.
	s.onMessage(userState(2, nil, cam(21)))
	if vw := v.viewer(2); vw == nil || vw.v.Info().ShareID != 21 {
		t.Fatal("viewer not updated to the new share id")
	}
	s.onMessage(userState(2, chanPtr(9), nil))
	if v.viewer(2) != nil {
		t.Fatal("viewer kept after its user left our channel")
	}
	// Our own move ends every viewer and forgets what was applied.
	s.onMessage(userState(6, chanPtr(0), cam(60)))
	v.mu.Lock()
	v.wants = []*lnpb.CameraWant{{Session: 6}}
	v.applyWantsLocked()
	v.mu.Unlock()
	v.pump(time.Now().Add(3 * time.Second))
	msgs = drainControl(t, s)
	s.onMessage(&pb.ServerMessage{Req: msgs[0].Req, Msg: &pb.ServerMessage_Result{Result: &pb.Result{}}})
	s.onMessage(userState(1, chanPtr(7), nil))
	if v.viewer(6) != nil {
		t.Fatal("viewer kept after we changed channel")
	}
	eventually(t, "three viewer ended events", func() bool {
		ended := 0
		for _, e := range cameraEvents(t, sink) {
			if e.GetViewer().GetEnded() {
				ended++
			}
		}
		return ended >= 3
	})
}

// startLive turns the camera on in s and answers its CameraStart.
func startLive(t *testing.T, c *Client, s *session, share uint32) {
	t.Helper()
	if rc := c.CameraStart(mustMarshal(t, &lnpb.CameraStartOptions{CaptureWidth: 320, CaptureHeight: 180, TemporalLayers: 1})); rc != OK {
		t.Fatalf("CameraStart %d", rc)
	}
	msgs := drainControl(t, s)
	if len(msgs) != 1 || msgs[0].GetCameraStart().GetCodedWidth() != 320 || msgs[0].GetCameraStart().GetCodec() != "vp09.00.10.08" {
		t.Fatalf("control %v", msgs)
	}
	s.onMessage(&pb.ServerMessage{Req: msgs[0].Req, Msg: &pb.ServerMessage_CameraStarted{CameraStarted: &pb.CameraStarted{ShareId: share}}})
	c.cam.mu.Lock()
	live := c.cam.sender != nil && c.cam.sender.ShareID() == share
	c.cam.mu.Unlock()
	if !live {
		t.Fatal("no Sender after CameraStarted")
	}
}

func TestCameraKeyframeRequestConsumed(t *testing.T) {
	c, s, sink := camTestSession(t, &stallConn{})
	startLive(t, c, s, 77)
	before := len(sink.snapshot())
	s.onMessage(&pb.ServerMessage{Msg: &pb.ServerMessage_KeyframeRequest{KeyframeRequest: &pb.KeyframeRequest{ShareId: 77}}})
	// Another share id's is the app's.
	s.onMessage(&pb.ServerMessage{Msg: &pb.ServerMessage_KeyframeRequest{KeyframeRequest: &pb.KeyframeRequest{ShareId: 5}}})
	// Events are delivered in order: once the second is seen, a forwarded
	// first would have been seen too.
	forwarded := func() []uint32 {
		var ids []uint32
		for _, ev := range sink.snapshot()[before:] {
			var sm pb.ServerMessage
			if ev.kind == EventServerMessage && proto.Unmarshal(ev.payload, &sm) == nil && sm.GetKeyframeRequest() != nil {
				ids = append(ids, sm.GetKeyframeRequest().GetShareId())
			}
		}
		return ids
	}
	eventually(t, "the other KeyframeRequest forwarded", func() bool { return len(forwarded()) > 0 })
	if ids := forwarded(); len(ids) != 1 || ids[0] != 5 {
		t.Fatalf("forwarded KeyframeRequests for %v, want only 5", ids)
	}
}

func TestCameraEndedByServer(t *testing.T) {
	for _, tc := range []struct {
		name   string
		msg    *pb.ServerMessage
		reason lnpb.CameraStopReason
	}{
		{"strike rule", &pb.ServerMessage{Msg: &pb.ServerMessage_Result{Result: &pb.Result{Code: pb.Code_CODE_INVALID_ARGUMENT, Message: "invalid GOPs"}}}, lnpb.CameraStopReason_CAMERA_STOP_REASON_INVALID_GOPS},
		{"share id 0", userState(1, nil, &pb.CameraInfo{}), lnpb.CameraStopReason_CAMERA_STOP_REASON_SERVER_ENDED},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, s, sink := camTestSession(t, &stallConn{})
			startLive(t, c, s, 9)
			s.onMessage(tc.msg)
			if _, rc := c.CameraFrame(0); rc != ErrState {
				t.Fatalf("camera still on: %d", rc)
			}
			var stopped *lnpb.CameraStoppedEvent
			for _, e := range waitCameraEvents(t, sink, 2) {
				if e.GetStopped() != nil {
					stopped = e.GetStopped()
				}
			}
			if stopped == nil || stopped.Reason != tc.reason {
				t.Fatalf("stopped %v", stopped)
			}
		})
	}
	// share id 0 while a restart is outstanding belongs to the old camera.
	c, s, _ := camTestSession(t, &stallConn{})
	startLive(t, c, s, 9)
	c.CameraReplace(mustMarshal(t, &lnpb.CameraStartOptions{CaptureWidth: 320, CaptureHeight: 180}))
	s.onMessage(userState(1, nil, &pb.CameraInfo{}))
	if _, rc := c.CameraFrame(0); rc == ErrState {
		t.Fatal("a stale end turned a restarting camera off")
	}
}

// stallConn opens uni streams whose writes never progress (a stalled
// relay): only the write deadline ends them.
type stallConn struct {
	conn
	mu      sync.Mutex
	streams []*stallStream
}

func (c *stallConn) OpenUniStreamSync(context.Context) (sendStream, error) {
	s := &stallStream{cancelled: make(chan struct{})}
	c.mu.Lock()
	c.streams = append(c.streams, s)
	c.mu.Unlock()
	return s, nil
}

type stallStream struct {
	mu        sync.Mutex
	deadline  time.Time
	cancelled chan struct{}
	code      webtransport.StreamErrorCode
	once      sync.Once
}

func (s *stallStream) Write(b []byte) (int, error) {
	s.mu.Lock()
	d := s.deadline
	s.mu.Unlock()
	select {
	case <-time.After(time.Until(d)):
		return 0, errTimeout
	case <-s.cancelled:
		return 0, &webtransport.StreamError{ErrorCode: s.code}
	}
}
func (s *stallStream) Close() error { return nil }
func (s *stallStream) CancelWrite(c webtransport.StreamErrorCode) {
	s.once.Do(func() { s.code = c; close(s.cancelled) })
}
func (s *stallStream) SetWriteDeadline(t time.Time) error {
	s.mu.Lock()
	s.deadline = t
	s.mu.Unlock()
	return nil
}

var errTimeout = errors.New("deadline exceeded")

func TestUpStreamNeverBlocks(t *testing.T) {
	sc := &stallConn{}
	_, s, _ := camTestSession(t, sc)
	hdr := append([]byte{byte(wire.StreamCameraUp)}, wire.AppendVideoUpHeader(nil, wire.VideoHeader{ShareID: 1, GOP: 1})...)
	u := s.openCameraUp(hdr, 1000)
	if u == nil {
		t.Fatal("no stream")
	}
	start := time.Now()
	for range 100 {
		u.Write(make([]byte, 100))
	}
	if time.Since(start) > 100*time.Millisecond {
		t.Fatal("Write blocked on a stalled stream")
	}
	if n, ok := u.DesiredSize(); !ok || n > 0 || u.Buffered() < 9_000 {
		t.Fatalf("DesiredSize %d %v, Buffered %d", n, ok, u.Buffered())
	}
	// Reset cancels the write in progress at once.
	u.Reset(wire.VideoResetSuperseded)
	if _, ok := u.DesiredSize(); ok {
		t.Fatal("stream alive after Reset")
	}
	deadline := time.Now().Add(time.Second)
	for {
		sc.mu.Lock()
		var code webtransport.StreamErrorCode
		var done bool
		if len(sc.streams) == 1 {
			select {
			case <-sc.streams[0].cancelled:
				done, code = true, sc.streams[0].code
			default:
			}
		}
		sc.mu.Unlock()
		if done {
			if code != webtransport.StreamErrorCode(wire.VideoResetSuperseded) {
				t.Fatalf("reset with %#x", code)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Reset did not cancel the stalled write")
		}
		time.Sleep(5 * time.Millisecond)
	}
	// The session-wide limit of video streams.
	var open []any
	for range maxVideoStreams + 2 {
		if st := s.openCameraUp(hdr, 1000); st != nil {
			open = append(open, st)
		}
	}
	if len(open) > maxVideoStreams {
		t.Fatalf("%d streams open", len(open))
	}
}

// A peer's STOP_SENDING arrives as the write error: PeerCode reports it.
func TestUpStreamPeerCode(t *testing.T) {
	_, s, _ := camTestSession(t, &peerResetConn{code: wire.VideoResetBandwidth})
	u := s.openCameraUp([]byte{byte(wire.StreamCameraUp)}, 1000)
	u.Write([]byte{1, 2, 3})
	deadline := time.Now().Add(2 * time.Second)
	for {
		if code, ok := u.PeerCode(); ok {
			if code != wire.VideoResetBandwidth {
				t.Fatalf("peer code %#x", code)
			}
			if _, alive := u.DesiredSize(); alive {
				t.Fatal("stream alive after a peer reset")
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("no peer code")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

type peerResetConn struct {
	conn
	code uint32
}

func (c *peerResetConn) OpenUniStreamSync(context.Context) (sendStream, error) {
	return &peerResetStream{code: c.code}, nil
}

type peerResetStream struct{ code uint32 }

func (s *peerResetStream) Write([]byte) (int, error) {
	return 0, &webtransport.StreamError{ErrorCode: webtransport.StreamErrorCode(s.code), Remote: true}
}
func (s *peerResetStream) Close() error                             { return nil }
func (s *peerResetStream) CancelWrite(webtransport.StreamErrorCode) {}
func (s *peerResetStream) SetWriteDeadline(time.Time) error         { return nil }
