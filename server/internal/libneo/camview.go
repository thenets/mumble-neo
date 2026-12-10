package libneo

import (
	"bufio"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"time"

	"github.com/quic-go/webtransport-go"
	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/libneo/camera"
	"github.com/thenets/mumble-neo/server/internal/libneo/lnpb"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// The viewer side of camera video, one camView per session:
//
//   - the roster: each user's channel and live camera, from the snapshot
//     and the deltas (an unset field means unchanged, as neoclient/state.go
//     applies them; a camera with share_id 0 ended). A camera is live for
//     the planner only while its user is in our channel.
//   - the wanted set (CameraWatch, the host's whole set) goes to the watch
//     planner with a cap per camera; one CameraWatch is in flight at a
//     time, at most every camWatchEvery, as a core-owned request whose
//     Result goes back to the planner (a refusal is a watch_refused event).
//     A camera's viewer exists before its subscription goes out, so no
//     stream is missed.
//   - 0x15 streams (readCamera) are validated and ordered by the sender's
//     camera.Viewer; its deliveries go through a bounded per-viewer queue to
//     one goroutine per viewer that calls on_camera_frame, so a sender's
//     frames arrive in order and a slow host never blocks the stream
//     readers (which would stall the QUIC connection's other streams). An
//     overflow gives the GOP up (DropGop: cancelled 0x12, which the server
//     treats as an overflow and steps this viewer down) and hands a Reset.
//
// Session ids change with every session, so the wanted set belongs to the
// session: the host sends it again after CONNECTED.

const (
	// camWatchEvery paces CameraWatch (the server allows 5/s).
	camWatchEvery = 250 * time.Millisecond
	// camWatchRetry: a rate-limited or failed batch is sent again after this.
	camWatchRetry = time.Second
	// camQueueFrames / camQueueBytes bound each viewer's frames waiting for
	// on_camera_frame (about 2 s of video).
	camQueueFrames = 64
	camQueueBytes  = 4 << 20
)

type camUser struct {
	channel uint32
	cam     *pb.CameraInfo
}

type camView struct {
	s *session

	mu          sync.Mutex
	users       map[uint32]*camUser
	self        uint32
	selfChannel uint32
	planner     *camera.WatchPlanner
	wants       []*lnpb.CameraWant
	busy        bool // a CameraWatch is in flight
	inflight    []camera.Entry
	lastSent    time.Time
	retryAt     time.Time
	viewers     map[uint32]*camViewer
	closed      bool
}

func newCamView(s *session) *camView {
	return &camView{s: s, users: map[uint32]*camUser{}, planner: camera.NewWatchPlanner(), viewers: map[uint32]*camViewer{}}
}

// CameraWatch replaces the wanted set with set (an lnpb.CameraWatchSet).
// ErrState when not connected with camera-v1; ErrInvalid for a bad buffer.
func (c *Client) CameraWatch(set []byte) int32 {
	var ws lnpb.CameraWatchSet
	if err := proto.Unmarshal(set, &ws); err != nil {
		return ErrInvalid
	}
	for _, w := range ws.GetWants() {
		if w.GetSession() == 0 || !camera.Quality(w.GetQuality()).Valid() {
			return ErrInvalid
		}
	}
	s, rc := c.camReady()
	if rc != OK || s.view == nil {
		return ErrState
	}
	wants := ws.GetWants()
	if len(wants) > MaxWatchedCameras {
		wants = wants[:MaxWatchedCameras]
	}
	v := s.view
	v.mu.Lock()
	v.wants = wants
	v.applyWantsLocked()
	v.mu.Unlock()
	return OK
}

// CameraDecoderReset: the host's decoder of session's camera failed; the
// current GOP is given up (cancelled 0x12) and frames resume at the next
// keyframe, after a Reset delivery.
func (c *Client) CameraDecoderReset(session uint32) int32 {
	s, rc := c.camReady()
	if rc != OK || s.view == nil {
		return ErrState
	}
	vw := s.view.viewer(session)
	if vw == nil {
		return ErrInvalid
	}
	vw.mu.Lock()
	out := vw.v.DropGop()
	vw.mu.Unlock()
	vw.push(out)
	return OK
}

// applyWantsLocked hands the planner the wanted set with each camera's cap.
func (v *camView) applyWantsLocked() {
	var ws []camera.Wanted
	for _, w := range v.wants {
		var vc camera.ViewCap
		if c := w.GetCap(); c != nil {
			vc = camera.ViewCap{MaxShortSide: c.GetMaxShortSide(), MaxFps: c.GetMaxFps(), MaxBitrate: c.GetMaxBitrate()}
		} else {
			var cw, ch int
			if u := v.users[w.GetSession()]; u != nil && u.cam != nil {
				cw, ch = int(u.cam.GetWidth()), int(u.cam.GetHeight())
			}
			vc = camera.TileCap(camera.Quality(w.GetQuality()), int(w.GetTileWidth()), int(w.GetTileHeight()), cw, ch)
		}
		ws = append(ws, camera.Wanted{Session: w.GetSession(), Cap: vc})
	}
	v.planner.SetWanted(ws)
}

// liveLocked tells the planner whether session's camera can be watched now
// (live, in our channel, not ours) and keeps its viewer in step: closed
// when it cannot, updated when the camera restarted.
func (v *camView) liveLocked(session uint32, evs *[][]byte) {
	u := v.users[session]
	share := uint32(0)
	if u != nil && u.cam != nil && v.self != 0 && session != v.self && u.channel == v.selfChannel {
		share = u.cam.GetShareId()
	}
	v.planner.SetLive(session, share)
	vw := v.viewers[session]
	if vw == nil {
		return
	}
	if share == 0 {
		v.closeViewerLocked(vw, evs)
		return
	}
	info := camInfo(u.cam)
	vw.mu.Lock()
	old := vw.v.Info()
	var out []camera.Delivery
	changed := old.ShareID != info.ShareID || old.Width != info.Width || old.Height != info.Height || old.Fps != info.Fps || len(old.Layers) != len(info.Layers)
	if changed {
		out = vw.v.Update(info)
	}
	unsupported := vw.v.Unsupported()
	vw.mu.Unlock()
	if changed {
		vw.push(out)
		*evs = append(*evs, viewerEvent(session, info, false, unsupported))
	}
}

func camInfo(ci *pb.CameraInfo) camera.Info {
	info := camera.Info{ShareID: ci.GetShareId(), Codec: ci.GetCodec(), Width: int(ci.GetWidth()), Height: int(ci.GetHeight()),
		Fps: int(ci.GetFramerate()), TemporalLayers: int(ci.GetTemporalLayers())}
	for _, l := range ci.GetLayers() {
		info.Layers = append(info.Layers, camera.LayerInfo{Width: int(l.GetWidth()), Height: int(l.GetHeight()), Bitrate: int(l.GetBitrate()), Transcoded: l.GetTranscoded()})
	}
	return info
}

func viewerEvent(session uint32, info camera.Info, ended bool, unsupported string) []byte {
	return camEvent(&lnpb.CameraEvent{Event: &lnpb.CameraEvent_Viewer{Viewer: &lnpb.CameraViewerEvent{
		Session: session, ShareId: info.ShareID, Width: uint32(info.Width), Height: uint32(info.Height),
		Fps: uint32(info.Fps), Ended: ended, Unsupported: unsupported,
	}}})
}

func (v *camView) post(evs [][]byte) {
	for _, e := range evs {
		v.s.c.postWait(v.s.ctx.Done(), EventCamera, e)
	}
}

// userState applies a UserState (snapshot or delta).
func (v *camView) userState(us *pb.UserState, self uint32) {
	var evs [][]byte
	v.mu.Lock()
	u := v.users[us.Session]
	if u == nil {
		u = &camUser{}
		v.users[us.Session] = u
	}
	moved := false
	if us.ChannelId != nil && us.GetChannelId() != u.channel {
		u.channel, moved = us.GetChannelId(), true
	}
	camChanged := false
	if us.Camera != nil {
		if us.Camera.GetShareId() == 0 {
			u.cam = nil
		} else {
			u.cam = us.Camera
		}
		camChanged = true
	}
	switch {
	case v.self != 0 && us.Session == v.self && moved:
		// We changed channel: the server ended every subscription.
		v.selfChannel = u.channel
		v.planner.ChannelChanged()
		for _, vw := range v.viewers {
			v.closeViewerLocked(vw, &evs)
		}
		for sess := range v.users {
			v.liveLocked(sess, &evs)
		}
		v.applyWantsLocked()
	case moved || camChanged:
		v.liveLocked(us.Session, &evs)
		if camChanged {
			v.applyWantsLocked() // Auto caps follow the camera's shape
		}
	}
	v.mu.Unlock()
	v.post(evs)
}

func (v *camView) userRemoved(session uint32) {
	var evs [][]byte
	v.mu.Lock()
	delete(v.users, session)
	v.liveLocked(session, &evs)
	v.mu.Unlock()
	v.post(evs)
}

// synced: ServerSync named our session; the snapshot is complete.
func (v *camView) synced(self uint32) {
	var evs [][]byte
	v.mu.Lock()
	v.self = self
	v.planner.SetSelf(self)
	if u := v.users[self]; u != nil {
		v.selfChannel = u.channel
	}
	for sess := range v.users {
		v.liveLocked(sess, &evs)
	}
	v.mu.Unlock()
	v.post(evs)
}

// pump sends the planner's next batch when none is in flight.
func (v *camView) pump(now time.Time) {
	var evs [][]byte
	v.mu.Lock()
	if v.closed || v.busy || now.Sub(v.lastSent) < camWatchEvery || now.Before(v.retryAt) {
		v.mu.Unlock()
		return
	}
	batch := v.planner.Next()
	if len(batch) == 0 {
		v.mu.Unlock()
		return
	}
	// Viewers first: a stream may come before the Result.
	for _, e := range batch {
		if !e.Watch {
			continue
		}
		if v.viewers[e.Session] == nil {
			if u := v.users[e.Session]; u != nil && u.cam != nil {
				v.openViewerLocked(e.Session, u.cam, &evs)
			}
		}
	}
	s := v.s
	req := s.c.nextReq()
	s.addCall(req, func(sm *pb.ServerMessage) { v.onResult(req, sm) })
	if err := s.sendControl(&pb.ClientMessage{Req: req, Msg: &pb.ClientMessage_CameraWatch{CameraWatch: camera.Message(batch)}}); err != nil {
		s.takeCall(req)
		v.retryAt = now.Add(camWatchRetry)
	} else {
		v.busy, v.inflight, v.lastSent = true, batch, now
	}
	// Unsubscribed cameras: nothing more of them is delivered.
	for _, e := range batch {
		if !e.Watch {
			if vw := v.viewers[e.Session]; vw != nil {
				v.closeViewerLocked(vw, &evs)
			}
		}
	}
	v.mu.Unlock()
	v.post(evs)
}

func (v *camView) onResult(req uint32, sm *pb.ServerMessage) {
	var evs [][]byte
	v.mu.Lock()
	batch := v.inflight
	v.busy, v.inflight = false, nil
	r := sm.GetResult()
	ok := r == nil || r.GetCode() == pb.Code_CODE_OK
	switch v.planner.OnResult(batch, ok, r) {
	case camera.WatchRefused:
		who := r.GetSession()
		if vw := v.viewers[who]; vw != nil {
			v.closeViewerLocked(vw, &evs)
		}
		evs = append(evs, camEvent(&lnpb.CameraEvent{Event: &lnpb.CameraEvent_WatchRefused{WatchRefused: &lnpb.CameraWatchRefused{
			Session: who, Code: r.GetCode(), Message: r.GetMessage(),
		}}}))
	case camera.WatchLater:
		v.retryAt = time.Now().Add(camWatchRetry)
	}
	v.mu.Unlock()
	v.post(evs)
}

func (v *camView) viewer(session uint32) *camViewer {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.viewers[session]
}

func (v *camView) openViewerLocked(session uint32, ci *pb.CameraInfo, evs *[][]byte) {
	if len(v.viewers) >= MaxWatchedCameras {
		return
	}
	cfg := v.s.cfg.Load().GetCamera()
	limits := camera.Limits{MaxWidth: int(cfg.GetMaxWidth()), MaxHeight: int(cfg.GetMaxHeight()), MaxFrameBytes: int(cfg.GetMaxFrameBytes()), AnyOrientation: true}
	info := camInfo(ci)
	vw := &camViewer{
		c: v.s.c, session: session, v: camera.NewViewer(session, info, limits, nowMs()),
		q: make(chan *CameraFrame, camQueueFrames), done: make(chan struct{}),
	}
	v.viewers[session] = vw
	go vw.run()
	*evs = append(*evs, viewerEvent(session, info, false, vw.v.Unsupported()))
}

func (v *camView) closeViewerLocked(vw *camViewer, evs *[][]byte) {
	if v.viewers[vw.session] == vw {
		delete(v.viewers, vw.session)
	}
	vw.mu.Lock()
	info := vw.v.Info()
	vw.mu.Unlock()
	if vw.close() {
		*evs = append(*evs, viewerEvent(vw.session, info, true, ""))
	}
}

// closeAll ends every viewer (the session is over); the ended events go out
// unless the connection is being stopped.
func (v *camView) closeAll() {
	var evs [][]byte
	v.mu.Lock()
	v.closed = true
	for _, vw := range v.viewers {
		v.closeViewerLocked(vw, &evs)
	}
	v.mu.Unlock()
	for _, e := range evs {
		v.s.c.postWait(v.s.r.ctx.Done(), EventCamera, e)
	}
}

// stats is the Stats event's camera_view.
func (v *camView) stats() []*lnpb.CameraViewStats {
	v.mu.Lock()
	vws := make([]*camViewer, 0, len(v.viewers))
	for _, vw := range v.viewers {
		vws = append(vws, vw)
	}
	v.mu.Unlock()
	now := nowMs()
	var out []*lnpb.CameraViewStats
	for _, vw := range vws {
		vw.mu.Lock()
		st := vw.v.Stats(now)
		share := vw.v.Info().ShareID
		vw.mu.Unlock()
		out = append(out, &lnpb.CameraViewStats{
			Session: vw.session, ShareId: share, Layer: int32(st.Layer), Width: uint32(st.LayerWidth), Height: uint32(st.LayerHeight),
			Fps: float32(st.Fps), Bitrate: uint32(st.Bitrate), Frames: uint32(st.Frames), Keyframes: uint32(st.Keyframes),
			Rejected: uint32(st.Rejected), Dropped: uint32(st.Dropped), Resets: uint32(st.Resets), LayerSwitches: uint32(st.LayerSwitches),
			PlayoutDelayMs: float32(st.PlayoutDelayMs), Late: uint32(st.LateArrivals), QueueDrops: uint32(vw.queueDrops.Load()),
		})
	}
	return out
}

// --- one watched camera -------------------------------------------------------

type camViewer struct {
	c       *Client
	session uint32

	mu sync.Mutex // guards v
	v  *camera.Viewer

	q          chan *CameraFrame
	qBytes     atomic.Int64
	pushMu     sync.Mutex // orders pushes from several stream readers
	done       chan struct{}
	closeOnce  sync.Once
	queueDrops atomic.Uint32
}

// close ends the viewer; true the first time.
func (vw *camViewer) close() bool {
	first := false
	vw.closeOnce.Do(func() {
		first = true
		vw.mu.Lock()
		vw.v.Close()
		vw.mu.Unlock()
		close(vw.done)
	})
	return first
}

func (vw *camViewer) isClosed() bool {
	select {
	case <-vw.done:
		return true
	default:
		return false
	}
}

// push queues deliveries for on_camera_frame; on overflow the GOP is given
// up and the queue replaced by a Reset.
func (vw *camViewer) push(ds []camera.Delivery) {
	if len(ds) == 0 {
		return
	}
	vw.pushMu.Lock()
	defer vw.pushMu.Unlock()
	vw.mu.Lock()
	share := vw.v.Info().ShareID
	vw.mu.Unlock()
	for _, d := range ds {
		if vw.isClosed() {
			return
		}
		f := &CameraFrame{
			Sender: vw.session, ShareID: share, Layer: uint8(d.Layer), Reset: d.Reset, Keyframe: d.Keyframe,
			Temporal: d.Temporal, Width: uint16(d.Width), Height: uint16(d.Height), TimestampUs: d.TimestampUs, Data: d.Data,
		}
		if d.PresentMs > 0 {
			f.PresentMonoNs = uint64(d.PresentMs * 1e6)
		}
		if vw.qBytes.Load()+int64(len(d.Data)) <= camQueueBytes {
			select {
			case vw.q <- f:
				vw.qBytes.Add(int64(len(d.Data)))
				continue
			default:
			}
		}
		if f.Reset {
			vw.drain()
			vw.q <- f
			continue
		}
		// Overflow: the host is behind. Give the GOP up (the server steps
		// down) and start over at the next keyframe.
		vw.queueDrops.Add(1)
		vw.mu.Lock()
		vw.v.DropGop()
		vw.mu.Unlock()
		// Frames the host has not seen are gone with the queue: always
		// reset (harmless when it saw nothing of this GOP).
		vw.drain()
		vw.q <- &CameraFrame{Sender: vw.session, ShareID: share, Reset: true}
		return
	}
}

// drain empties the queue (pushMu held, so nothing refills it meanwhile).
func (vw *camViewer) drain() {
	for {
		select {
		case f := <-vw.q:
			vw.qBytes.Add(-int64(len(f.Data)))
		default:
			return
		}
	}
}

func (vw *camViewer) run() {
	for {
		select {
		case <-vw.done:
			return
		case f := <-vw.q:
			vw.qBytes.Add(-int64(len(f.Data)))
			if vw.isClosed() {
				return
			}
			vw.c.callCamera(f)
		}
	}
}

// callCamera delivers one frame to the camera sink, unless the client is
// closing (counted in flight, so Close waits for it).
func (c *Client) callCamera(f *CameraFrame) {
	if !c.enter() {
		return
	}
	defer c.inflight.Done()
	c.cam.mu.Lock()
	sink := c.cam.sink
	c.cam.mu.Unlock()
	if sink != nil {
		sink.CameraFrame(f)
	}
}

// --- 0x15 streams ---------------------------------------------------------------

type downStream struct{ str recvStream }

func (d downStream) Cancel(code uint32) { d.str.CancelRead(webtransport.StreamErrorCode(code)) }

// readCamera serves one 0x15 stream (after its kind byte).
func (s *session) readCamera(str recvStream, r *bufio.Reader) {
	h, err := wire.ReadVideoDownHeader(r)
	if err != nil {
		str.CancelRead(webtransport.StreamErrorCode(wire.VideoResetInvalid))
		return
	}
	vw := s.view.viewer(h.Sender)
	if vw == nil {
		str.CancelRead(webtransport.StreamErrorCode(wire.VideoResetEnded))
		return
	}
	vw.mu.Lock()
	st, err := vw.v.Accept(h, downStream{str}, nowMs())
	vw.mu.Unlock()
	if err != nil {
		return
	}
	limit := camera.FrameLimit(int(s.cfg.Load().GetCamera().GetMaxFrameBytes()))
	var buf []byte
	for {
		f, err := wire.ReadVideoFrame(r, buf, limit)
		if err != nil {
			clean := errors.Is(err, io.EOF)
			if !clean && s.ctx.Err() != nil {
				return
			}
			vw.mu.Lock()
			out := vw.v.OnStreamEnd(st, clean)
			vw.mu.Unlock()
			vw.push(out)
			return
		}
		buf = f.Data
		s.st.bytesRecv.Add(uint64(len(f.Data)))
		f.Data = append([]byte(nil), f.Data...)
		vw.mu.Lock()
		out := vw.v.OnFrame(st, f, nowMs())
		vw.mu.Unlock()
		vw.push(out)
	}
}
