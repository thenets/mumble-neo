package libneo

import (
	"errors"
	"fmt"
	"sync"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/libneo/camera"
	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/vp9"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Camera video (docs/protocol.md section 12; docs/libneo.md, "Camera
// video"). The host owns the camera device, the VP9 encoder and decoder and
// drawing; the core owns the rest, with the web client's policy
// (package camera):
//
//   - capability: "camera-v1" goes in Hello only with ClientConfig.camera
//     and the host's camera callbacks (SetCameraSink) registered before
//     Connect (handshake.go).
//   - send (camsend.go): the host's wish (on, its capture, the preset)
//     lives on the Client and outlives sessions; each session runs a
//     camera.Sender for the share id its CameraStart got. The core sends
//     CameraStart / CameraStop itself (Send refuses them), restarts the
//     camera on a size step, a held frame rate change, a replace or a new
//     preset, and after a reconnect.
//   - view (camview.go): the host hands over the whole wanted set; the
//     core plans the CameraWatch batches, validates and orders the 0x15
//     streams and hands each sender's frames to on_camera_frame in order.
//   - roster: the session tracks who has a live camera in which channel
//     from the ServerMessages it already sees (onMessage).
//
// Locks: c.cam.mu guards the wish and the current Sender (short critical
// sections, never across a Sink call, an event post or network I/O); each
// session's camView has its own mutex for the roster, the planner and the
// viewer table, and each viewer one for its camera.Viewer.

// CameraFrame is one received camera frame as on_camera_frame gets it
// (neo_camera_frame in libneo.h). Data is valid only during the call.
type CameraFrame struct {
	Sender, ShareID uint32
	Layer           uint8
	// Reset: drop what is queued in the decoder; the next frame of this
	// sender is a keyframe. No data.
	Reset    bool
	Keyframe bool
	Temporal uint8
	// The coded size of the frame's layer.
	Width, Height uint16
	// The frame's place on this sender's media timeline (µs).
	TimestampUs int64
	// When to show it, on the MonoNow clock; 0: as soon as it is decoded.
	PresentMonoNs uint64
	Data          []byte
}

// CameraSink receives camera frames: cmd/libneo implements it with
// neo_camera_callbacks. CameraFrame runs on one goroutine per watched
// sender (frames of one sender in order, of several concurrently); it must
// not block and must not call back into the client.
type CameraSink interface {
	CameraFrame(f *CameraFrame)
}

// Camera submit flags (camera.SubmitFlags; NEO_CAMERA_* in libneo.h).
const (
	CameraKeyframe = uint8(camera.SubmitKeyframe)
	CameraSkipped  = uint8(camera.SubmitSkipped)
	CameraFailed   = uint8(camera.SubmitFailed)
)

// MaxWatchedCameras is the most cameras watched at once (the web's
// MAX_DECODED_CAMERAS); a wanted set beyond it is cut.
const MaxWatchedCameras = 25

// camState is the host's camera wish and the running Sender.
type camState struct {
	mu   sync.Mutex
	sink CameraSink // set before Connect (SetCameraSink)

	on      bool
	opts    *lnpb.CameraStartOptions
	quality camera.Quality
	// What a restart starts from: the ladder step and the rate state the
	// last Sender left (nil: the top of the ladder at its ceiling).
	index int
	rate  *camera.RateState
	// Tokens and configuration generations never repeat across Senders.
	frameBase, genBase uint32

	sess   *session // the session the camera runs (or starts) on
	sender *camera.Sender
	live   bool // a CameraStarted came for the current wish

	// An outstanding CameraStart.
	pendingReq    uint32
	pendingLadder []camera.Step
	pendingIndex  int
}

// SetCameraSink registers the camera callbacks. Only while no connection
// runs (before Connect, or after Disconnect): the capability depends on it.
func (c *Client) SetCameraSink(cs CameraSink) int32 {
	c.runMu.Lock()
	defer c.runMu.Unlock()
	c.mu.Lock()
	running := c.run != nil
	c.mu.Unlock()
	if running {
		return ErrState
	}
	c.cam.mu.Lock()
	c.cam.sink = cs
	c.cam.mu.Unlock()
	return OK
}

// cameraEnabled: the client may announce camera-v1.
func (c *Client) cameraEnabled() bool {
	c.cam.mu.Lock()
	defer c.cam.mu.Unlock()
	return c.cfg.GetCamera() && c.cam.sink != nil
}

func camEvent(e *lnpb.CameraEvent) []byte {
	b, _ := proto.Marshal(e)
	return b
}

func stoppedEvent(reason lnpb.CameraStopReason, code pb.Code, msg string) []byte {
	return camEvent(&lnpb.CameraEvent{Event: &lnpb.CameraEvent_Stopped{Stopped: &lnpb.CameraStoppedEvent{Reason: reason, Code: code, Message: msg}}})
}

func nowMs() float64 { return float64(MonoNow()) / 1e6 }

func camConfig(cfg *pb.CameraConfig) camera.Config {
	return camera.Config{
		MaxWidth: int(cfg.GetMaxWidth()), MaxHeight: int(cfg.GetMaxHeight()), MaxFps: int(cfg.GetMaxFps()),
		MaxBitrate: int(cfg.GetMaxBitrate()), MaxFrameBytes: int(cfg.GetMaxFrameBytes()),
	}
}

func validCameraOptions(o *lnpb.CameraStartOptions) bool {
	return o.GetCaptureWidth() > 0 && o.GetCaptureHeight() > 0 && o.GetCaptureWidth() <= 16384 && o.GetCaptureHeight() <= 16384 &&
		camera.Quality(o.GetQuality()).Valid() && o.GetTemporalLayers() <= wire.MaxVideoTemporalLayers &&
		vp9.CodecAllowed(codecString(o))
}

func codecString(o *lnpb.CameraStartOptions) string {
	level := o.GetCodecLevel()
	if level == 0 {
		level = 10
	}
	return fmt.Sprintf("vp09.00.%d.08", level)
}

// --- the host's calls ---------------------------------------------------------

func (c *Client) camReady() (*session, int32) {
	if !c.cameraEnabled() {
		return nil, ErrState
	}
	s := c.sess.Load()
	if s == nil || !s.synced.Load() || !s.camOn {
		return nil, ErrState
	}
	return s, OK
}

// CameraStart turns the camera on with opts (an lnpb.CameraStartOptions):
// a CameraStart goes out, and a CAMERA started event follows its
// CameraStarted (or a stopped event with the refusal). ErrState when not
// connected with camera-v1 or when the server has cameras off; ErrInvalid
// for bad options. Calling it while the camera is on is CameraReplace.
func (c *Client) CameraStart(opts []byte) int32 {
	var o lnpb.CameraStartOptions
	if err := proto.Unmarshal(opts, &o); err != nil || !validCameraOptions(&o) {
		return ErrInvalid
	}
	s, rc := c.camReady()
	if rc != OK {
		return rc
	}
	cs := &c.cam
	cs.mu.Lock()
	defer cs.mu.Unlock()
	if cfg := s.cfg.Load().GetCamera(); !cfg.GetEnabled() {
		return ErrState
	}
	cs.on, cs.opts, cs.quality = true, &o, camera.Quality(o.GetQuality())
	cs.index, cs.rate = 0, nil
	return cs.startOrOffLocked(s)
}

// CameraReplace starts the camera again with another capture (a new
// device, or a size change): a new CameraStart at the top of the new
// ladder; viewers keep watching. ErrState when the camera is off.
func (c *Client) CameraReplace(opts []byte) int32 {
	var o lnpb.CameraStartOptions
	if err := proto.Unmarshal(opts, &o); err != nil || !validCameraOptions(&o) {
		return ErrInvalid
	}
	s, rc := c.camReady()
	if rc != OK {
		return rc
	}
	cs := &c.cam
	cs.mu.Lock()
	defer cs.mu.Unlock()
	if !cs.on {
		return ErrState
	}
	cs.opts, cs.quality = &o, camera.Quality(o.GetQuality())
	cs.index, cs.rate = 0, nil
	return cs.startOrOffLocked(s)
}

// CameraSetQuality changes the send preset while the camera is on: it
// starts again at the top of the new ladder.
func (c *Client) CameraSetQuality(q int32) int32 {
	if !camera.Quality(q).Valid() {
		return ErrInvalid
	}
	s, rc := c.camReady()
	if rc != OK {
		return rc
	}
	cs := &c.cam
	cs.mu.Lock()
	defer cs.mu.Unlock()
	if !cs.on {
		return ErrState
	}
	o := proto.Clone(cs.opts).(*lnpb.CameraStartOptions)
	o.Quality = lnpb.CameraQuality(q)
	cs.opts, cs.quality = o, camera.Quality(q)
	cs.index, cs.rate = 0, nil
	return cs.startOrOffLocked(s)
}

// CameraStop turns the camera off: its GOPs end, CameraStop goes out, and
// a stopped event (LOCAL) follows. OK when it is off already.
func (c *Client) CameraStop() int32 {
	cs := &c.cam
	cs.mu.Lock()
	if !cs.on {
		cs.mu.Unlock()
		return OK
	}
	s := cs.sess
	cs.offLocked()
	cs.mu.Unlock()
	if s != nil && s.synced.Load() {
		s.sendOwn(&pb.ClientMessage{Msg: &pb.ClientMessage_CameraStop{CameraStop: &pb.CameraStop{}}})
	}
	// Posted without waiting: the caller may be the thread the host's
	// on_event hands work to, and it knows it stopped the camera.
	c.Post(EventCamera, stoppedEvent(lnpb.CameraStopReason_CAMERA_STOP_REASON_LOCAL, pb.Code_CODE_OK, ""))
	return OK
}

// CameraFrame is called for every captured frame (capture time on the
// MonoNow clock, 0: now). It returns the frame token (> 0) when some layer
// encodes this frame, 0 when none does (skip it), or ErrState when the
// camera is off. The order is filled in either case while the camera runs
// (empty while a restart waits for the server).
func (c *Client) CameraFrame(captureMonoNs uint64) (camera.Order, int64) {
	cs := &c.cam
	cs.mu.Lock()
	defer cs.mu.Unlock()
	if !cs.on {
		return camera.Order{}, ErrState
	}
	if cs.sender == nil || cs.pendingReq != 0 {
		return camera.Order{}, 0
	}
	o := cs.sender.Frame(nowMs(), int64(captureMonoNs/1000))
	if r, ok := cs.sender.TakeRescale(); ok {
		// A size step, or a frame rate changed in place that held: a new
		// CameraStart from this rate state.
		cs.rate, cs.index = &r, r.Scale
		if s := cs.sess; s == nil || cs.restartLocked(s) != OK {
			cs.offLocked()
			c.Post(EventCamera, stoppedEvent(lnpb.CameraStopReason_CAMERA_STOP_REASON_DISCONNECTED, pb.Code_CODE_OK, "could not start the camera again"))
		}
		return camera.Order{}, 0
	}
	if o.Encode == 0 {
		return o, 0
	}
	return o, int64(o.Frame)
}

// CameraSubmit hands over one encoded frame of the order token on layer
// (flags: CameraKeyframe, CameraSkipped, CameraFailed; temporal: its
// temporal layer id). OK when it was framed (or the skip / failure noted),
// ErrWait when it was dropped (a stale token from before a restart, a
// paused layer, a failed stream), ErrInvalid when it fails VP9 validation
// (the next frame of that layer is a keyframe), ErrState when the camera is
// off.
func (c *Client) CameraSubmit(token uint32, layer, flags, temporal uint8, data []byte) int32 {
	if flags&^(CameraKeyframe|CameraSkipped|CameraFailed) != 0 {
		return ErrInvalid
	}
	cs := &c.cam
	cs.mu.Lock()
	defer cs.mu.Unlock()
	if !cs.on {
		return ErrState
	}
	if cs.sender == nil {
		return ErrWait
	}
	err := cs.sender.Submit(nowMs(), token, int(layer), camera.SubmitFlags(flags), temporal, data)
	switch {
	case err == nil:
		return OK
	case errors.Is(err, camera.ErrStale), errors.Is(err, camera.ErrDropped):
		return ErrWait
	default:
		return ErrInvalid
	}
}

// --- the send side's life -----------------------------------------------------

// offLocked turns the wish off and drops the Sender (its GOPs end with FIN).
func (cs *camState) offLocked() {
	cs.on = false
	cs.live = false
	cs.dropSenderLocked()
	cs.pendingReq = 0
	cs.index, cs.rate = 0, nil
}

// dropSenderLocked closes the Sender, keeping what the next one continues.
func (cs *camState) dropSenderLocked() {
	if cs.sender == nil {
		return
	}
	cs.frameBase = max(cs.frameBase, cs.sender.LastToken())
	cs.genBase = max(cs.genBase, cs.sender.ConfigGen())
	cs.sender.Close()
	cs.sender = nil
}

// restartLocked sends a CameraStart for the wish at cs.index (from cs.rate)
// on s. The running Sender, if any, ends now; its successor starts with the
// reply.
func (cs *camState) restartLocked(s *session) int32 {
	cfg := s.cfg.Load().GetCamera()
	if !cfg.GetEnabled() {
		return ErrState
	}
	cs.dropSenderLocked()
	o := cs.opts
	ladder := camera.Ladder(int(o.GetCaptureWidth()), int(o.GetCaptureHeight()), cs.quality, camConfig(cfg))
	idx := max(0, min(len(ladder)-1, cs.index))
	st := ladder[idx]
	msg := &pb.CameraStart{
		Codec: codecString(o), CodedWidth: uint32(st.Width), CodedHeight: uint32(st.Height),
		Framerate: uint32(st.Fps), TemporalLayers: max(1, o.GetTemporalLayers()),
	}
	for _, l := range st.Layers {
		msg.Layers = append(msg.Layers, &pb.ScreenShareLayer{Width: uint32(l.Width), Height: uint32(l.Height), Bitrate: uint32(l.Bitrate)})
	}
	req := s.c.nextReq()
	s.addCall(req, func(sm *pb.ServerMessage) { s.c.camStartReply(s, req, sm) })
	if err := s.sendControl(&pb.ClientMessage{Req: req, Msg: &pb.ClientMessage_CameraStart{CameraStart: msg}}); err != nil {
		s.takeCall(req)
		cs.pendingReq = 0
		return ErrWait
	}
	cs.sess = s
	cs.pendingReq, cs.pendingLadder, cs.pendingIndex = req, ladder, idx
	return OK
}

// startOrOffLocked restarts the camera, or turns it off when the
// CameraStart cannot go out (the server has cameras off, the control queue
// is full).
func (cs *camState) startOrOffLocked(s *session) int32 {
	rc := cs.restartLocked(s)
	if rc != OK {
		cs.offLocked()
	}
	return rc
}

// camStartReply takes the reply to one of our CameraStarts.
func (c *Client) camStartReply(s *session, req uint32, sm *pb.ServerMessage) {
	cs := &c.cam
	var ev []byte
	stop := false
	cs.mu.Lock()
	if cs.pendingReq != req || cs.sess != s || !cs.on {
		cs.mu.Unlock()
		return // superseded by a newer start, or turned off meanwhile
	}
	cs.pendingReq = 0
	if st := sm.GetCameraStarted(); st != nil {
		ladder, idx := cs.pendingLadder, cs.pendingIndex
		cfg := s.cfg.Load().GetCamera()
		tl := int(max(1, cs.opts.GetTemporalLayers()))
		cs.sender = camera.NewSender(camera.SenderOptions{
			ShareID: st.ShareId, Ladder: ladder, Index: idx, TemporalLayers: tl, Rate: cs.rate,
			Config: camConfig(cfg), Open: s.openCameraUp, FrameBase: cs.frameBase, ConfigGenBase: cs.genBase,
		}, nowMs())
		step := ladder[idx]
		e := &lnpb.CameraStartedEvent{
			ShareId: st.ShareId, Step: uint32(idx), Width: uint32(step.Width), Height: uint32(step.Height),
			Fps: uint32(step.Fps), TemporalLayers: uint32(tl), Restart: cs.live,
		}
		for _, l := range step.Layers {
			e.Layers = append(e.Layers, &pb.ScreenShareLayer{Width: uint32(l.Width), Height: uint32(l.Height), Bitrate: uint32(l.Bitrate)})
		}
		cs.live = true
		ev = camEvent(&lnpb.CameraEvent{Event: &lnpb.CameraEvent_Started{Started: e}})
	} else {
		r := sm.GetResult()
		// A refused restart leaves no camera we can drive: end it on the
		// server too.
		stop = cs.live
		cs.offLocked()
		ev = stoppedEvent(lnpb.CameraStopReason_CAMERA_STOP_REASON_REFUSED, r.GetCode(), r.GetMessage())
	}
	cs.mu.Unlock()
	if stop {
		s.sendOwn(&pb.ClientMessage{Msg: &pb.ClientMessage_CameraStop{CameraStop: &pb.CameraStop{}}})
	}
	c.postWait(s.ctx.Done(), EventCamera, ev)
}

// camAttach: a new session is connected; a camera still wanted starts
// again on it, from where the last one was.
func (c *Client) camAttach(s *session) {
	cs := &c.cam
	cs.mu.Lock()
	cs.sess = s
	if !cs.on {
		cs.mu.Unlock()
		return
	}
	cs.live = false
	if !s.camOn || cs.restartLocked(s) == ErrState {
		cs.offLocked()
		cs.mu.Unlock()
		c.postWait(s.ctx.Done(), EventCamera, stoppedEvent(lnpb.CameraStopReason_CAMERA_STOP_REASON_REFUSED,
			pb.Code_CODE_UNIMPLEMENTED, "the server has cameras off"))
		return
	}
	cs.mu.Unlock()
}

// camDetach: session s ended; its Sender goes (its streams died with the
// connection), the wish stays for the next session.
func (c *Client) camDetach(s *session) {
	cs := &c.cam
	cs.mu.Lock()
	defer cs.mu.Unlock()
	if cs.sess != s {
		return
	}
	if cs.sender != nil {
		r := cs.sender.Rate()
		cs.rate, cs.index = &r, cs.sender.Step()
	}
	cs.dropSenderLocked()
	cs.pendingReq = 0
	cs.live = false
	cs.sess = nil
}

// camEnd: the connection is over for good (Disconnect, FAILED): a camera
// still wanted is turned off with a stopped event.
func (c *Client) camEnd(reason lnpb.CameraStopReason, msg string) {
	cs := &c.cam
	cs.mu.Lock()
	if !cs.on {
		cs.mu.Unlock()
		return
	}
	cs.offLocked()
	cs.sess = nil
	cs.mu.Unlock()
	c.postWait(nil, EventCamera, stoppedEvent(reason, pb.Code_CODE_OK, msg))
}

// camServerEnded: the server ended our live camera (our UserState.camera
// share_id 0, or the invalid-GOP strike rule's unsolicited Result).
func (c *Client) camServerEnded(s *session, reason lnpb.CameraStopReason, code pb.Code, msg string) {
	cs := &c.cam
	cs.mu.Lock()
	// Only a camera that is live: while a CameraStart is outstanding the
	// end belongs to the camera it replaces (a stop just before a start).
	if !cs.on || cs.sess != s || cs.sender == nil || cs.pendingReq != 0 {
		cs.mu.Unlock()
		return
	}
	cs.offLocked()
	cs.mu.Unlock()
	c.postWait(s.ctx.Done(), EventCamera, stoppedEvent(reason, code, msg))
}

// camKeyframe routes a KeyframeRequest for our live camera to its Sender;
// it reports whether it was ours (then it is not forwarded).
func (c *Client) camKeyframe(s *session, kr *pb.KeyframeRequest) bool {
	cs := &c.cam
	cs.mu.Lock()
	defer cs.mu.Unlock()
	if cs.sess != s || cs.sender == nil || cs.sender.ShareID() != kr.GetShareId() {
		return false
	}
	cs.sender.RequestKeyframe(int(kr.GetLayer()))
	return true
}

// camLink feeds the last second's link to the Sender: the datagram RTT
// (ms) and the datagram loss the server's Pong reports (0..1, < 0 unknown).
func (c *Client) camLink(s *session, rttMs, loss float64) {
	cs := &c.cam
	cs.mu.Lock()
	defer cs.mu.Unlock()
	if cs.sess == s && cs.sender != nil {
		cs.sender.SetLink(rttMs, loss)
	}
}

// camSendStats is the Stats event's camera_send (nil when no camera runs on s).
func (c *Client) camSendStats(s *session) *lnpb.CameraSendStats {
	cs := &c.cam
	cs.mu.Lock()
	defer cs.mu.Unlock()
	if cs.sess != s || cs.sender == nil {
		return nil
	}
	st := cs.sender.Stats(nowMs())
	out := &lnpb.CameraSendStats{
		ShareId: cs.sender.ShareID(), Step: uint32(st.Step), Steps: uint32(st.Steps), Fps: float32(st.Fps),
		TargetFps: uint32(st.TargetFps), Bitrate: uint32(st.Bitrate), Superseded: uint32(st.Superseded),
		TemporalLayers: uint32(st.TemporalLayers),
	}
	for _, l := range st.Layers {
		out.Layers = append(out.Layers, &lnpb.CameraLayerSendStats{
			Width: uint32(l.Width), Height: uint32(l.Height), Fps: float32(l.Fps), Bitrate: uint32(l.Bitrate),
			TargetBitrate: uint32(l.TargetBitrate), ConfiguredBitrate: uint32(l.ConfiguredBitrate), Paused: l.Paused,
			Keyframes: uint32(l.Keyframes), FramesEncoded: uint32(l.FramesEncoded), Dropped: uint32(l.Dropped),
			Gops: uint32(l.Gops), BucketSkips: uint32(l.BucketSkips), BandwidthResets: uint32(l.BandwidthResets),
			QueueDrops: uint32(l.QueueDrops), Invalid: uint32(l.Invalid), EncodeMs: float32(l.EncodeMs),
		})
	}
	return out
}

// --- the session's part -----------------------------------------------------

// addCall registers fn for the reply to req: it runs on the control reader
// and the reply is not forwarded to the app.
func (s *session) addCall(req uint32, fn func(*pb.ServerMessage)) {
	s.mu.Lock()
	s.calls[req] = fn
	s.mu.Unlock()
}

func (s *session) takeCall(req uint32) func(*pb.ServerMessage) {
	s.mu.Lock()
	defer s.mu.Unlock()
	fn := s.calls[req]
	delete(s.calls, req)
	return fn
}

// sendOwn sends one of the core's own requests whose reply is dropped.
func (s *session) sendOwn(m *pb.ClientMessage) {
	m.Req = s.ownReq()
	if err := s.sendControl(m); err != nil {
		s.takeOwn(m.Req)
	}
}

// camOnMessage applies a ServerMessage to the camera state before it is
// forwarded; false when it is the core's alone (a KeyframeRequest for our
// camera).
func (s *session) camOnMessage(sm *pb.ServerMessage) bool {
	switch m := sm.Msg.(type) {
	case *pb.ServerMessage_KeyframeRequest:
		if s.camOn && s.c.camKeyframe(s, m.KeyframeRequest) {
			return false
		}
	case *pb.ServerMessage_Result:
		if sm.Req == 0 && m.Result.GetCode() == pb.Code_CODE_INVALID_ARGUMENT && s.camOn {
			// The strike rule: three invalid GOPs within 10 s.
			s.c.camServerEnded(s, lnpb.CameraStopReason_CAMERA_STOP_REASON_INVALID_GOPS, m.Result.GetCode(), m.Result.GetMessage())
		}
	}
	if s.view == nil {
		return true
	}
	self := s.self.Load()
	switch m := sm.Msg.(type) {
	case *pb.ServerMessage_UserState:
		us := m.UserState
		if self != 0 && us.Session == self && us.Camera != nil && us.Camera.GetShareId() == 0 {
			s.c.camServerEnded(s, lnpb.CameraStopReason_CAMERA_STOP_REASON_SERVER_ENDED, pb.Code_CODE_OK, "the server ended the camera")
		}
		s.view.userState(us, self)
	case *pb.ServerMessage_UserRemoved:
		s.view.userRemoved(m.UserRemoved.Session)
	case *pb.ServerMessage_ServerSync:
		s.view.synced(m.ServerSync.Session)
	}
	return true
}

// camTick runs on the session's 50 ms timer: the watch planner's next batch.
func (s *session) camTick(now time.Time) {
	if s.view != nil {
		s.view.pump(now)
	}
}
