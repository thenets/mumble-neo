package state

import (
	"slices"
	"time"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/pb"
	"github.com/mumble-neo/server/internal/video"
	"github.com/mumble-neo/server/internal/vp9"
)

// Screen sharing (docs/protocol.md section 9): ScreenShareStart / Update /
// Stop / Watch, the implicit ends (move, disconnect, losing ScreenShare,
// admin mute, the relay's strike rule), coalesced KeyframeRequests and the
// video.Input published to the relay after each drain.

// keyframeInterval is the least time between two KeyframeRequests of one
// share.
const keyframeInterval = time.Second

// screenShare is one live share.
type screenShare struct {
	id            uint32
	codec         string
	width, height uint32
	framerate     uint32
	hasAudio      bool
	audioChannels uint32
	viewers       map[model.SessionID]struct{}
	// lastKeyframe is when the last KeyframeRequest went out; pending
	// means one is owed once keyframeInterval has passed.
	lastKeyframe time.Time
	pending      bool
}

// info is the share's UserState.screen_share.
func (s *screenShare) info() *pb.ScreenShareInfo {
	return &pb.ScreenShareInfo{
		ShareId: s.id, Codec: s.codec, Width: s.width, Height: s.height, Framerate: s.framerate,
		HasAudio: s.hasAudio, AudioChannels: s.audioChannels,
	}
}

// ended is the UserState.screen_share of a share that ended.
func ended() *pb.ScreenShareInfo { return &pb.ScreenShareInfo{} }

// shareGate refuses the four requests when sharing is off (UNIMPLEMENTED)
// or the client never advertised screen-share-v1 (INVALID_ARGUMENT).
func (a *Actor) shareGate(c *client) *Status {
	if !a.cfg.ScreenShare {
		return statusf(pb.Code_CODE_UNIMPLEMENTED, "screen sharing is disabled on this server")
	}
	if !c.screenShareV1 {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "the client did not advertise the screen-share-v1 capability")
	}
	return nil
}

// handleScreenShareStart handles ScreenShareStart: checks ScreenShare in the
// caller's channel, the codec, size, frame rate and audio channels and the
// per-channel cap, then starts (or replaces) the caller's share, replies
// ScreenShareStarted and broadcasts UserState.screen_share. A replaced
// share's viewers keep watching the new one.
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
	if uint32(a.sharesIn(c.channel, c)) >= cfg.MaxScreenSharesPerChannel {
		return &Status{Code: pb.Code_CODE_CONFLICT, Channel: c.channel, Message: "too many screen shares in this channel"}
	}

	s := &screenShare{
		id: a.allocShare(), codec: m.Codec, width: m.CodedWidth, height: m.CodedHeight,
		framerate: m.Framerate, hasAudio: m.HasAudio, audioChannels: m.AudioChannels,
		viewers: map[model.SessionID]struct{}{},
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
		t.share.viewers[c.session] = struct{}{}
		a.videoDirty = true
	}
	a.requestKeyframe(t)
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

// allocShare returns an unused, non-zero share id. Ids are not reused
// while the counter has not wrapped, so a stale stream never meets a new
// share with its id.
func (a *Actor) allocShare() uint32 {
	for {
		id := a.nextShare
		a.nextShare++
		if _, used := a.shares[id]; !used && id != 0 {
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

// unwatchAll removes c from every share's viewers.
func (a *Actor) unwatchAll(c *client) {
	for _, sharer := range a.shares {
		if _, ok := sharer.share.viewers[c.session]; ok {
			delete(sharer.share.viewers, c.session)
			a.videoDirty = true
		}
	}
}

// leaveShares is the channel move hook (setChannel): c's share ends (in
// us) and c stops watching shares of the channel it left.
func (a *Actor) leaveShares(c *client, us *pb.UserState) {
	a.endShare(c, us, 0)
	for _, sharer := range a.shares {
		if sharer.channel != c.channel {
			if _, ok := sharer.share.viewers[c.session]; ok {
				delete(sharer.share.viewers, c.session)
				a.videoDirty = true
			}
		}
	}
}

// checkSharePerms ends the shares whose sharer lost ScreenShare in its
// channel (the aclChanged / sessionPermsChanged hook).
func (a *Actor) checkSharePerms(only *client) {
	for _, c := range a.clientList() {
		if (only == nil || c == only) && c.share != nil && !a.has(c, c.channel, model.PermScreenShare) {
			a.endShare(c, nil, 0)
		}
	}
}

// requestKeyframe sends sharer a KeyframeRequest now, or once
// keyframeInterval has passed since the last one (flushKeyframes).
func (a *Actor) requestKeyframe(sharer *client) {
	s := sharer.share
	if s == nil || s.pending {
		return
	}
	now := a.opts.Now()
	if !s.lastKeyframe.IsZero() && now.Sub(s.lastKeyframe) < keyframeInterval {
		s.pending = true
		a.armKeyframeWake(keyframeInterval - now.Sub(s.lastKeyframe))
		return
	}
	s.lastKeyframe = now
	a.send(sharer, &pb.ServerMessage{Msg: &pb.ServerMessage_KeyframeRequest{KeyframeRequest: &pb.KeyframeRequest{ShareId: s.id}}})
}

// flushKeyframes sends the KeyframeRequests that are due (afterDrain).
func (a *Actor) flushKeyframes() {
	now := a.opts.Now()
	var wait time.Duration
	for _, c := range a.shares {
		s := c.share
		if !s.pending {
			continue
		}
		if d := keyframeInterval - now.Sub(s.lastKeyframe); d > 0 {
			if wait == 0 || d < wait {
				wait = d
			}
			continue
		}
		s.pending = false
		a.requestKeyframe(c)
	}
	if wait > 0 {
		a.armKeyframeWake(wait)
	}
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

// handleShareKeyframe is the relay asking for a keyframe (a viewer fell
// behind or lost a stream).
func (a *Actor) handleShareKeyframe(cmd *ShareKeyframe) {
	if c := a.shares[cmd.Share]; c != nil {
		a.requestKeyframe(c)
	}
}

// handleShareStruckOut ends a share the relay saw send too many invalid
// GOPs, telling the sharer with an unsolicited Result.
func (a *Actor) handleShareStruckOut(cmd *ShareStruckOut) {
	c := a.shares[cmd.Share]
	if c == nil {
		return
	}
	a.log.Info("screen share ended: invalid video", "session", c.session, "share", cmd.Share)
	a.endShare(c, nil, 0)
	a.send(c, &pb.ServerMessage{Msg: &pb.ServerMessage_Result{Result: &pb.Result{
		Code: pb.Code_CODE_INVALID_ARGUMENT, Session: uint32(c.session),
		Message: "screen share ended: too many invalid video frames",
	}}})
}

// shareInfo is c's screen_share for the snapshot (nil when not sharing).
func (c *client) shareInfo() *pb.ScreenShareInfo {
	if c.share == nil {
		return nil
	}
	return c.share.info()
}

// publishVideo hands the relay the live shares (sharer, declared size,
// share audio, viewers with their sinks). Called at most once per drain.
func (a *Actor) publishVideo() {
	if a.opts.Video == nil {
		return
	}
	in := &video.Input{
		Version:         a.version,
		MaxBitrate:      a.cfg.MaxVideoBandwidth,
		MaxAudioBitrate: a.cfg.MaxShareAudioBandwidth,
		MaxFrameBytes:   a.cfg.MaxVideoFrameBytes,
		Shares:          make([]video.Share, 0, len(a.shares)),
	}
	for _, c := range a.shares {
		s := c.share
		vs := video.Share{
			ID: s.id, Sender: c.session, HasAudio: s.hasAudio,
			Config: vp9.Config{Width: int(s.width), Height: int(s.height)},
		}
		for v := range s.viewers {
			if vc := a.clients[v]; vc != nil {
				vs.Viewers = append(vs.Viewers, video.Viewer{Session: v, Sink: vc.conn.Video()})
			}
		}
		slices.SortFunc(vs.Viewers, func(x, y video.Viewer) int { return int(x.Session) - int(y.Session) })
		in.Shares = append(in.Shares, vs)
	}
	a.opts.Video.Publish(in)
}
