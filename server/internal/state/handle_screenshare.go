package state

import (
	"slices"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/video"
	"github.com/thenets/mumble-neo/server/internal/vp9"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Screen sharing (docs/protocol.md section 9): ScreenShareStart / Update /
// Stop / Watch, the implicit ends (move, disconnect, losing ScreenShare,
// admin mute, the relay's strike rule), coalesced KeyframeRequests and the
// video.Input published to the relay after each drain.

// keyframeInterval is the least time between two KeyframeRequests of one
// share and layer.
const keyframeInterval = time.Second

// The transcoded layer (docs/protocol.md section 9, "Transcoded layer"):
// the smallest client layer fitted into transcodeMaxW x transcodeMaxH, at
// transcodeBitrate (its nominal rate; the relay picks the running one).
const (
	transcodeMaxW    = 640
	transcodeMaxH    = 360
	transcodeBitrate = 250_000
)

// liveVideo is one live screen share or camera (kind).
type liveVideo struct {
	id            uint32
	kind          video.Kind
	codec         string
	width, height uint32
	framerate     uint32
	hasAudio      bool
	audioChannels uint32
	// layers are ScreenShareInfo.layers: the client layers, then the
	// transcoded one when the server transcodes; clientLayers counts the
	// former. temporal is ScreenShareInfo.temporal_layers (1..3).
	layers       []*pb.ScreenShareLayer
	clientLayers int
	temporal     uint32
	// viewers are the subscribers and their caps (always the zero Cap for
	// a screen share).
	viewers map[model.SessionID]video.Cap
	// lastKeyframe is when the last KeyframeRequest of each client layer
	// went out; pending means one is owed once keyframeInterval has passed.
	lastKeyframe [wire.MaxVideoLayers]time.Time
	pending      [wire.MaxVideoLayers]bool
}

// info is the share's UserState.screen_share.
func (s *liveVideo) info() *pb.ScreenShareInfo {
	return &pb.ScreenShareInfo{
		ShareId: s.id, Codec: s.codec, Width: s.width, Height: s.height, Framerate: s.framerate,
		HasAudio: s.hasAudio, AudioChannels: s.audioChannels,
		Layers: s.layers, TemporalLayers: s.temporal,
	}
}

// ended is the UserState.screen_share of a share that ended.
func ended() *pb.ScreenShareInfo { return &pb.ScreenShareInfo{} }

// shareGate refuses the four requests when sharing is off (UNIMPLEMENTED)
// or the client never advertised screen-share-v2 (INVALID_ARGUMENT).
func (a *Actor) shareGate(c *client) *Status {
	if !a.cfg.ScreenShare {
		return statusf(pb.Code_CODE_UNIMPLEMENTED, "screen sharing is disabled on this server")
	}
	if !c.screenShareV2 {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "the client did not advertise the screen-share-v2 capability")
	}
	return nil
}

// checkLayers validates the layers and temporal_layers of a
// ScreenShareStart or CameraStart whose coded size is w x h (the spec's
// table: empty or 1..2 layers, layers[0] the coded size, every later one
// even, >= 16 and strictly smaller in both dimensions than the one before,
// bitrates > 0 summing to at most max_bitrate, transcoded false;
// temporal_layers 0..3).
func checkLayers(layers []*pb.ScreenShareLayer, temporal, w, h, maxBitrate uint32) *Status {
	bad := func(format string, args ...any) *Status {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, format, args...)
	}
	if temporal > wire.MaxVideoTemporalLayers {
		return bad("temporal_layers must be 0 to %d", wire.MaxVideoTemporalLayers)
	}
	if len(layers) > wire.MaxVideoLayers {
		return bad("at most %d layers", wire.MaxVideoLayers)
	}
	var sum uint64
	for i, l := range layers {
		switch {
		case l == nil || l.Transcoded:
			return bad("layer %d: transcoded layers are the server's", i)
		case l.Bitrate == 0:
			return bad("layer %d: bitrate must be above 0", i)
		case i == 0 && (l.Width != w || l.Height != h):
			return bad("layers[0] must be the coded size %dx%d", w, h)
		case i > 0 && (l.Width < 16 || l.Height < 16 || l.Width%2 != 0 || l.Height%2 != 0):
			return bad("layer %d: size must be even, at least 16x16", i)
		case i > 0 && (l.Width >= layers[i-1].Width || l.Height >= layers[i-1].Height):
			return bad("layer %d must be smaller than layer %d in both width and height", i, i-1)
		}
		sum += uint64(l.Bitrate)
	}
	if sum > uint64(maxBitrate) {
		return bad("layer bitrates sum to %d, over max_bitrate %d", sum, maxBitrate)
	}
	return nil
}

// transcodedLayer is the transcoded layer for a share whose smallest client
// layer is src: src fitted into transcodeMaxW x transcodeMaxH keeping its
// aspect ratio (its own size when smaller), even dimensions, at least 16.
func transcodedLayer(src *pb.ScreenShareLayer) *pb.ScreenShareLayer {
	return fitLayer(src, transcodeMaxW, transcodeMaxH, transcodeBitrate)
}

// fitLayer is a transcoded layer of src fitted into maxW x maxH.
func fitLayer(src *pb.ScreenShareLayer, maxW, maxH, bitrate uint32) *pb.ScreenShareLayer {
	w, h := src.Width, src.Height
	if w > maxW || h > maxH {
		scale := min(float64(maxW)/float64(w), float64(maxH)/float64(h))
		w, h = uint32(float64(w)*scale), uint32(float64(h)*scale)
	}
	even := func(v uint32) uint32 { return max(v&^1, 16) }
	return &pb.ScreenShareLayer{Width: even(w), Height: even(h), Bitrate: bitrate, Transcoded: true}
}

// handleScreenShareStart handles ScreenShareStart: checks ScreenShare in the
// caller's channel, the codec, size, frame rate, audio channels, layers and
// temporal layers and the per-channel cap, then starts (or replaces) the
// caller's share, replies ScreenShareStarted and broadcasts
// UserState.screen_share. A replaced share's viewers keep watching the new
// one.
func (a *Actor) handleScreenShareStart(k *call, m *pb.ScreenShareStart) *Status {
	c := k.c
	if st := a.shareGate(c); st != nil {
		return st
	}
	if st := a.need(c, c.channel, model.PermScreenShare); st != nil {
		return st
	}
	cfg := a.cfg
	switch {
	case !vp9.CodecAllowed(m.Codec):
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "codec %q is not VP9 profile 0 8-bit (vp09.00.LL.08)", m.Codec)
	case m.CodedWidth < 16 || m.CodedWidth > cfg.MaxVideoWidth || m.CodedWidth%2 != 0 ||
		m.CodedHeight < 16 || m.CodedHeight > cfg.MaxVideoHeight || m.CodedHeight%2 != 0:
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "coded size must be even, 16x16 to %dx%d", cfg.MaxVideoWidth, cfg.MaxVideoHeight)
	case m.Framerate < 1 || m.Framerate > cfg.MaxVideoFPS:
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "framerate must be 1 to %d", cfg.MaxVideoFPS)
	case m.AudioChannels > 2:
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "audio_channels must be 0, 1 or 2")
	case m.HasAudio && m.AudioChannels == 0:
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "has_audio needs audio_channels 1 or 2")
	}
	if st := checkLayers(m.Layers, m.TemporalLayers, m.CodedWidth, m.CodedHeight, cfg.MaxVideoBandwidth); st != nil {
		return st
	}
	if uint32(a.sharesIn(c.channel, c)) >= cfg.MaxScreenSharesPerChannel {
		return &Status{Code: pb.Code_CODE_CONFLICT, Channel: c.channel, Message: "too many screen shares in this channel"}
	}

	s := &liveVideo{
		id: a.allocShare(), kind: video.KindScreen, codec: m.Codec, width: m.CodedWidth, height: m.CodedHeight,
		framerate: m.Framerate, hasAudio: m.HasAudio, audioChannels: m.AudioChannels,
		temporal: max(m.TemporalLayers, 1),
		viewers:  map[model.SessionID]video.Cap{},
	}
	for _, l := range m.Layers {
		s.layers = append(s.layers, &pb.ScreenShareLayer{Width: l.Width, Height: l.Height, Bitrate: l.Bitrate})
	}
	if len(s.layers) == 0 {
		s.layers = []*pb.ScreenShareLayer{{Width: m.CodedWidth, Height: m.CodedHeight, Bitrate: cfg.MaxVideoBandwidth}}
	}
	s.clientLayers = len(s.layers)
	if a.opts.Transcode {
		s.layers = append(s.layers, transcodedLayer(s.layers[s.clientLayers-1]))
	}
	if old := c.share; old != nil {
		delete(a.shares, old.id)
		s.viewers = old.viewers
	}
	c.share = s
	a.shares[s.id] = c
	// Published now, not after the drain: the sender opens its first GOP
	// stream as soon as it reads the reply, and a relay that does not know
	// the share yet resets that stream with 0x13.
	a.videoDirty = false
	a.publishVideo()
	k.reply(a, &pb.ServerMessage{Msg: &pb.ServerMessage_ScreenShareStarted{ScreenShareStarted: &pb.ScreenShareStarted{ShareId: s.id}}})
	a.broadcastUser(c, &pb.UserState{Session: uint32(c.session), ScreenShare: s.info(), Actor: uint32(c.session)})
	return nil
}

// handleScreenShareUpdate handles ScreenShareUpdate: turns share audio on
// (needs a share started with audio_channels > 0) or off.
func (a *Actor) handleScreenShareUpdate(k *call, m *pb.ScreenShareUpdate) *Status {
	c := k.c
	if st := a.shareGate(c); st != nil {
		return st
	}
	s := c.share
	if s == nil {
		return statusf(pb.Code_CODE_NOT_FOUND, "you are not sharing your screen")
	}
	if m.HasAudio && s.audioChannels == 0 {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "the share was started without audio")
	}
	if s.hasAudio == m.HasAudio {
		return nil
	}
	s.hasAudio = m.HasAudio
	a.videoDirty = true
	a.broadcastUser(c, &pb.UserState{Session: uint32(c.session), ScreenShare: s.info(), Actor: uint32(c.session)})
	return nil
}

// handleScreenShareStop handles ScreenShareStop (OK when not sharing).
func (a *Actor) handleScreenShareStop(k *call, _ *pb.ScreenShareStop) *Status {
	if st := a.shareGate(k.c); st != nil {
		return st
	}
	a.endShare(k.c, nil, k.c.session)
	return nil
}

// handleScreenShareWatch handles ScreenShareWatch: watching needs the
// sharer to be someone else in the caller's channel with a live share, and
// asks the sharer for a keyframe (coalesced); unwatching always succeeds.
func (a *Actor) handleScreenShareWatch(k *call, m *pb.ScreenShareWatch) *Status {
	c := k.c
	if st := a.shareGate(c); st != nil {
		return st
	}
	if model.SessionID(m.Session) == c.session || m.Session == 0 {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "you cannot watch your own screen share")
	}
	t, ok := a.clients[model.SessionID(m.Session)]
	if !m.Watch {
		if ok && t.share != nil {
			if _, was := t.share.viewers[c.session]; was {
				delete(t.share.viewers, c.session)
				a.videoDirty = true
			}
		}
		return nil
	}
	if !ok {
		return &Status{Code: pb.Code_CODE_NOT_FOUND, Session: model.SessionID(m.Session), Message: "no such session"}
	}
	if t.share == nil {
		return &Status{Code: pb.Code_CODE_NOT_FOUND, Session: t.session, Message: "that user is not sharing their screen"}
	}
	if t.channel != c.channel {
		return &Status{Code: pb.Code_CODE_INVALID_ARGUMENT, Session: t.session, Message: "you must be in the sharer's channel"}
	}
	if _, already := t.share.viewers[c.session]; !already {
		t.share.viewers[c.session] = video.Cap{}
		a.videoDirty = true
	}
	// A viewer's first stream is of the smallest client layer (the relay
	// has no bandwidth estimate for it yet).
	a.requestKeyframe(t, t.share, t.share.clientLayers-1)
	return nil
}

// sharesIn counts the live shares in ch, not counting except's.
func (a *Actor) sharesIn(ch model.ChannelID, except *client) int {
	n := 0
	for _, c := range a.shares {
		if c != except && c.channel == ch {
			n++
		}
	}
	return n
}

// allocShare returns an unused, non-zero share id, for a screen share or a
// camera (one id space). Ids are not reused while the counter has not
// wrapped, so a stale stream never meets a new share with its id.
func (a *Actor) allocShare() uint32 {
	for {
		id := a.nextShare
		a.nextShare++
		_, share := a.shares[id]
		_, camera := a.cameras[id]
		if !share && !camera && id != 0 {
			return id
		}
	}
}

// endShare ends c's share, if any. With us the end rides that delta
// (screen_share with share_id 0); otherwise it is broadcast on its own with
// actor as the responsible session.
func (a *Actor) endShare(c *client, us *pb.UserState, actor model.SessionID) {
	if c.share == nil {
		return
	}
	delete(a.shares, c.share.id)
	c.share = nil
	a.videoDirty = true
	if us != nil {
		us.ScreenShare = ended()
		return
	}
	a.broadcastUser(c, &pb.UserState{Session: uint32(c.session), ScreenShare: ended(), Actor: uint32(actor)})
}

// unwatchAll removes c from every share's and camera's viewers.
func (a *Actor) unwatchAll(c *client) {
	for _, sharer := range a.shares {
		if _, ok := sharer.share.viewers[c.session]; ok {
			delete(sharer.share.viewers, c.session)
			a.videoDirty = true
		}
	}
	for _, o := range a.cameras {
		if _, ok := o.camera.viewers[c.session]; ok {
			delete(o.camera.viewers, c.session)
			a.videoDirty = true
		}
	}
}

// leaveShares is the channel move hook (setChannel): c's share and camera
// end (in us) and c stops watching shares and cameras of the channel it
// left.
func (a *Actor) leaveShares(c *client, us *pb.UserState) {
	a.endShare(c, us, 0)
	a.endCamera(c, us, 0)
	for _, sharer := range a.shares {
		if sharer.channel != c.channel {
			if _, ok := sharer.share.viewers[c.session]; ok {
				delete(sharer.share.viewers, c.session)
				a.videoDirty = true
			}
		}
	}
	for _, o := range a.cameras {
		if o.channel != c.channel {
			if _, ok := o.camera.viewers[c.session]; ok {
				delete(o.camera.viewers, c.session)
				a.videoDirty = true
			}
		}
	}
}

// checkSharePerms ends the shares whose sharer lost ScreenShare in its
// channel, and the cameras whose user lost Camera (the aclChanged /
// sessionPermsChanged hook).
func (a *Actor) checkSharePerms(only *client) {
	for _, c := range a.clientList() {
		if only != nil && c != only {
			continue
		}
		if c.share != nil && !a.has(c, c.channel, model.PermScreenShare) {
			a.endShare(c, nil, 0)
		}
		if c.camera != nil && !a.has(c, c.channel, model.PermCamera) {
			a.endCamera(c, nil, 0)
		}
	}
}

// requestKeyframe sends sharer a KeyframeRequest for a client layer of s
// (its share or camera) now, or once keyframeInterval has passed since the
// last one of that layer (flushKeyframes).
func (a *Actor) requestKeyframe(sharer *client, s *liveVideo, layer int) {
	if s == nil || layer < 0 || layer >= s.clientLayers || s.pending[layer] {
		return
	}
	now := a.opts.Now()
	if last := s.lastKeyframe[layer]; !last.IsZero() && now.Sub(last) < keyframeInterval {
		s.pending[layer] = true
		a.armKeyframeWake(keyframeInterval - now.Sub(last))
		return
	}
	s.lastKeyframe[layer] = now
	a.send(sharer, &pb.ServerMessage{Msg: &pb.ServerMessage_KeyframeRequest{KeyframeRequest: &pb.KeyframeRequest{
		ShareId: s.id, Layer: uint32(layer),
	}}})
}

// flushKeyframes sends the KeyframeRequests that are due (afterDrain).
func (a *Actor) flushKeyframes() {
	now := a.opts.Now()
	var wait time.Duration
	flush := func(c *client, s *liveVideo) {
		for l := 0; l < s.clientLayers; l++ {
			if !s.pending[l] {
				continue
			}
			if d := keyframeInterval - now.Sub(s.lastKeyframe[l]); d > 0 {
				if wait == 0 || d < wait {
					wait = d
				}
				continue
			}
			s.pending[l] = false
			a.requestKeyframe(c, s, l)
		}
	}
	for _, c := range a.shares {
		flush(c, c.share)
	}
	for _, c := range a.cameras {
		flush(c, c.camera)
	}
	if wait > 0 {
		a.armKeyframeWake(wait)
	}
}

// videoByID finds a live screen share or camera by id.
func (a *Actor) videoByID(id uint32) (*client, *liveVideo) {
	if c := a.shares[id]; c != nil {
		return c, c.share
	}
	if c := a.cameras[id]; c != nil {
		return c, c.camera
	}
	return nil, nil
}

// armKeyframeWake makes the actor run a drain after d, so a pending
// KeyframeRequest goes out without waiting for other traffic.
func (a *Actor) armKeyframeWake(d time.Duration) {
	if a.kfWake != nil {
		return
	}
	a.kfWake = time.AfterFunc(d, func() {
		a.TrySubmit(&Func{Fn: func(a *Actor) { a.kfWake = nil }})
	})
}

// handleShareKeyframe is the relay asking for a keyframe of a client layer
// (a viewer fell behind, lost a stream or was switched to the layer, or
// the transcoder started on it).
func (a *Actor) handleShareKeyframe(cmd *ShareKeyframe) {
	if c, s := a.videoByID(cmd.Share); c != nil {
		a.requestKeyframe(c, s, cmd.Layer)
	}
}

// handleShareStruckOut ends a share or camera the relay saw send too many
// invalid GOPs, telling its user with an unsolicited Result.
func (a *Actor) handleShareStruckOut(cmd *ShareStruckOut) {
	c, s := a.videoByID(cmd.Share)
	if c == nil {
		return
	}
	what := "screen share"
	if s.kind == video.KindCamera {
		what = "camera"
		a.endCamera(c, nil, 0)
	} else {
		a.endShare(c, nil, 0)
	}
	a.log.Info(what+" ended: invalid video", "session", c.session, "share", cmd.Share)
	a.send(c, &pb.ServerMessage{Msg: &pb.ServerMessage_Result{Result: &pb.Result{
		Code: pb.Code_CODE_INVALID_ARGUMENT, Session: uint32(c.session),
		Message: what + " ended: too many invalid video frames",
	}}})
}

// shareInfo is c's screen_share for the snapshot (nil when not sharing).
func (c *client) shareInfo() *pb.ScreenShareInfo {
	if c.share == nil {
		return nil
	}
	return c.share.info()
}

// publishVideo hands the relay the live shares and cameras (sender, kind,
// layers, share audio, viewers with their sinks and caps). Called at most
// once per drain.
func (a *Actor) publishVideo() {
	if a.opts.Video == nil {
		return
	}
	in := &video.Input{
		Version:         a.version,
		MaxBitrate:      a.cfg.MaxVideoBandwidth,
		MaxAudioBitrate: a.cfg.MaxShareAudioBandwidth,
		MaxFrameBytes:   a.cfg.MaxVideoFrameBytes,
		Camera:          video.Limits{MaxBitrate: a.cfg.MaxCameraBandwidth, MaxFrameBytes: a.cfg.MaxCameraFrameBytes},
		Shares:          make([]video.Share, 0, len(a.shares)+len(a.cameras)),
	}
	add := func(c *client, s *liveVideo) {
		vs := video.Share{ID: s.id, Sender: c.session, Kind: s.kind, Framerate: int(s.framerate), HasAudio: s.hasAudio}
		for i, l := range s.layers {
			tl := int(s.temporal)
			if l.Transcoded {
				tl = 1
			}
			vs.Layers = append(vs.Layers, video.Layer{
				Config:  vp9.Config{Width: int(l.Width), Height: int(l.Height), TemporalLayers: tl},
				Bitrate: int(l.Bitrate), Transcoded: l.Transcoded && i == s.clientLayers,
			})
		}
		for v, vcap := range s.viewers {
			if vc := a.clients[v]; vc != nil {
				vs.Viewers = append(vs.Viewers, video.Viewer{Session: v, Sink: vc.conn.Video(), Cap: vcap})
			}
		}
		slices.SortFunc(vs.Viewers, func(x, y video.Viewer) int { return int(x.Session) - int(y.Session) })
		in.Shares = append(in.Shares, vs)
	}
	for _, c := range a.shares {
		add(c, c.share)
	}
	for _, c := range a.cameras {
		add(c, c.camera)
	}
	a.opts.Video.Publish(in)
}
