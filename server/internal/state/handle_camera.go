package state

import (
	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/video"
	"github.com/thenets/mumble-neo/server/internal/vp9"
)

// Camera video (docs/protocol.md section 12): CameraStart / Stop / Watch
// and the implicit ends (move, disconnect, losing Camera, admin mute,
// cameras turned off, the relay's strike rule). A camera is a liveVideo of
// video.KindCamera kept in c.camera and a.cameras, beside (and independent
// of) the screen share in c.share; keyframe requests, the strike rule and
// publishVideo are shared with screen sharing (handle_screenshare.go).

// The cameras' transcoded layer: the smallest client layer fitted into
// 320x180 (180x320 upright), added only when that is smaller than the
// layer itself, at cameraTranscodeBitrate (its nominal rate; the relay
// picks the running one).
const (
	cameraTranscodeLong    = 320
	cameraTranscodeShort   = 180
	cameraTranscodeBitrate = 150_000
)

// cameraTranscode reports whether cameras get a transcoded layer: the
// relay has a transcoder and -camera-transcode is on.
func (a *Actor) cameraTranscode() bool {
	return a.cfg.Camera && a.opts.Transcode && a.cfg.CameraTranscode
}

// cameraGate refuses the camera requests when cameras are off
// (UNIMPLEMENTED) or the client never advertised camera-v1
// (INVALID_ARGUMENT).
func (a *Actor) cameraGate(c *client) *Status {
	if !a.cfg.Camera {
		return statusf(pb.Code_CODE_UNIMPLEMENTED, "camera video is disabled on this server")
	}
	if !c.cameraV1 {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "the client did not advertise the camera-v1 capability")
	}
	return nil
}

// cameraInfo is the camera's UserState.camera.
func (s *liveVideo) cameraInfo() *pb.CameraInfo {
	return &pb.CameraInfo{
		ShareId: s.id, Codec: s.codec, Width: s.width, Height: s.height, Framerate: s.framerate,
		Layers: s.layers, TemporalLayers: s.temporal,
	}
}

// cameraInfo is c's camera for the snapshot (nil when it has none).
func (c *client) cameraInfo() *pb.CameraInfo {
	if c.camera == nil {
		return nil
	}
	return c.camera.cameraInfo()
}

// cameraEnded is the UserState.camera of a camera that ended.
func cameraEnded() *pb.CameraInfo { return &pb.CameraInfo{} }

// cameraTranscodedLayer is the transcoded layer of a camera whose smallest
// client layer is src, or nil when it would not be smaller than src.
func cameraTranscodedLayer(src *pb.ScreenShareLayer) *pb.ScreenShareLayer {
	maxW, maxH := uint32(cameraTranscodeLong), uint32(cameraTranscodeShort)
	if src.Height > src.Width {
		maxW, maxH = maxH, maxW
	}
	l := fitLayer(src, maxW, maxH, cameraTranscodeBitrate)
	if l.Width >= src.Width || l.Height >= src.Height {
		return nil
	}
	return l
}

// handleCameraStart handles CameraStart: checks Camera in the caller's
// channel, the codec, size (either orientation), frame rate, layers and
// temporal layers and the per-channel cap, then starts (or replaces) the
// caller's camera, replies CameraStarted and broadcasts UserState.camera.
// A replaced camera's viewers keep watching the new one, with their caps.
func (a *Actor) handleCameraStart(k *call, m *pb.CameraStart) *Status {
	c := k.c
	if st := a.cameraGate(c); st != nil {
		return st
	}
	if st := a.need(c, c.channel, model.PermCamera); st != nil {
		return st
	}
	cfg := a.cfg
	long, short := max(m.CodedWidth, m.CodedHeight), min(m.CodedWidth, m.CodedHeight)
	switch {
	case !vp9.CodecAllowed(m.Codec):
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "codec %q is not VP9 profile 0 8-bit (vp09.00.LL.08)", m.Codec)
	case short < 16 || long > cfg.MaxCameraWidth || short > cfg.MaxCameraHeight ||
		m.CodedWidth%2 != 0 || m.CodedHeight%2 != 0:
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "coded size must be even, at least 16x16, within %dx%d in either orientation",
			cfg.MaxCameraWidth, cfg.MaxCameraHeight)
	case m.Framerate < 1 || m.Framerate > cfg.MaxCameraFPS:
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "framerate must be 1 to %d", cfg.MaxCameraFPS)
	}
	if st := checkLayers(m.Layers, m.TemporalLayers, m.CodedWidth, m.CodedHeight, cfg.MaxCameraBandwidth); st != nil {
		return st
	}
	if uint32(a.camerasIn(c.channel, c)) >= cfg.MaxCamerasPerChannel {
		return &Status{Code: pb.Code_CODE_CONFLICT, Channel: c.channel, Message: "too many cameras in this channel"}
	}

	s := &liveVideo{
		id: a.allocShare(), kind: video.KindCamera, codec: m.Codec, width: m.CodedWidth, height: m.CodedHeight,
		framerate: m.Framerate, temporal: max(m.TemporalLayers, 1),
		viewers: map[model.SessionID]video.Cap{},
	}
	for _, l := range m.Layers {
		s.layers = append(s.layers, &pb.ScreenShareLayer{Width: l.Width, Height: l.Height, Bitrate: l.Bitrate})
	}
	if len(s.layers) == 0 {
		s.layers = []*pb.ScreenShareLayer{{Width: m.CodedWidth, Height: m.CodedHeight, Bitrate: cfg.MaxCameraBandwidth}}
	}
	s.clientLayers = len(s.layers)
	if a.cameraTranscode() {
		if tl := cameraTranscodedLayer(s.layers[s.clientLayers-1]); tl != nil {
			s.layers = append(s.layers, tl)
		}
	}
	if old := c.camera; old != nil {
		delete(a.cameras, old.id)
		s.viewers = old.viewers
	}
	c.camera = s
	a.cameras[s.id] = c
	// Published now, not after the drain (see handleScreenShareStart).
	a.videoDirty = false
	a.trackShares()
	a.publishVideo()
	k.reply(a, &pb.ServerMessage{Msg: &pb.ServerMessage_CameraStarted{CameraStarted: &pb.CameraStarted{ShareId: s.id}}})
	a.broadcastUser(c, &pb.UserState{Session: uint32(c.session), Camera: s.cameraInfo(), Actor: uint32(c.session)})
	return nil
}

// handleCameraStop handles CameraStop (OK when no camera is live).
func (a *Actor) handleCameraStop(k *call, _ *pb.CameraStop) *Status {
	if st := a.cameraGate(k.c); st != nil {
		return st
	}
	a.endCamera(k.c, nil, k.c.session)
	return nil
}

// viewCap is a CameraViewCap as the relay takes it (nil: no cap).
func viewCap(m *pb.CameraViewCap) video.Cap {
	if m == nil {
		return video.Cap{}
	}
	clamp := func(v uint32) int { return int(min(v, 1<<31-1)) }
	return video.Cap{MaxShortSide: clamp(m.MaxShortSide), MaxFPS: clamp(m.MaxFps), MaxBitrate: clamp(m.MaxBitrate)}
}

// handleCameraWatch handles CameraWatch: every entry is checked first (one
// per session, not yourself; watching needs a live camera of someone in
// your channel; unwatching always passes), then all are applied. A new
// subscription asks for a keyframe of the camera's smallest client layer;
// one already there only takes the new cap.
func (a *Actor) handleCameraWatch(k *call, m *pb.CameraWatch) *Status {
	c := k.c
	if st := a.cameraGate(c); st != nil {
		return st
	}
	subs := m.Subscriptions
	if len(subs) == 0 || len(subs) > config.MaxCamerasPerChannelLimit {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "subscriptions must have 1 to %d entries", config.MaxCamerasPerChannelLimit)
	}
	seen := make(map[model.SessionID]bool, len(subs))
	for _, sub := range subs {
		if sub == nil {
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "empty subscription")
		}
		sess := model.SessionID(sub.Session)
		if sess == c.session || sess == 0 {
			return &Status{Code: pb.Code_CODE_INVALID_ARGUMENT, Session: sess, Message: "you cannot watch your own camera"}
		}
		if seen[sess] {
			return &Status{Code: pb.Code_CODE_INVALID_ARGUMENT, Session: sess, Message: "a session is listed twice"}
		}
		seen[sess] = true
		if !sub.Watch {
			continue
		}
		t, ok := a.clients[sess]
		switch {
		case !ok:
			return &Status{Code: pb.Code_CODE_NOT_FOUND, Session: sess, Message: "no such session"}
		case t.camera == nil:
			return &Status{Code: pb.Code_CODE_NOT_FOUND, Session: sess, Message: "that user has no camera on"}
		case t.channel != c.channel:
			return &Status{Code: pb.Code_CODE_INVALID_ARGUMENT, Session: sess, Message: "you must be in the camera's channel"}
		}
	}
	for _, sub := range subs {
		t := a.clients[model.SessionID(sub.Session)]
		if t == nil || t.camera == nil {
			continue // only unwatch entries get here without a camera
		}
		s := t.camera
		old, was := s.viewers[c.session]
		if !sub.Watch {
			if was {
				delete(s.viewers, c.session)
				a.videoDirty = true
			}
			continue
		}
		vc := viewCap(sub.Cap)
		if !was || old != vc {
			s.viewers[c.session] = vc
			a.videoDirty = true
		}
		if !was {
			// A viewer's first stream is of the smallest client layer
			// (the relay has no bandwidth estimate for it yet).
			a.requestKeyframe(t, s, s.clientLayers-1)
		}
	}
	return nil
}

// camerasIn counts the live cameras in ch, not counting except's.
func (a *Actor) camerasIn(ch model.ChannelID, except *client) int {
	n := 0
	for _, c := range a.cameras {
		if c != except && c.channel == ch {
			n++
		}
	}
	return n
}

// endCamera ends c's camera, if any. With us the end rides that delta
// (camera with share_id 0); otherwise it is broadcast on its own with actor
// as the responsible session.
func (a *Actor) endCamera(c *client, us *pb.UserState, actor model.SessionID) {
	if c.camera == nil {
		return
	}
	delete(a.cameras, c.camera.id)
	c.camera = nil
	a.videoDirty = true
	if us != nil {
		us.Camera = cameraEnded()
		return
	}
	a.broadcastUser(c, &pb.UserState{Session: uint32(c.session), Camera: cameraEnded(), Actor: uint32(actor)})
}
