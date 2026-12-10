package state

// Full-state encoders, the join snapshot
// and the voice snapshot.

import (
	"slices"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/voice"
	"github.com/thenets/mumble-neo/server/internal/wire"
	"google.golang.org/protobuf/proto"
)

// serverConfig is the ServerConfig message.
func (a *Actor) serverConfig() *pb.ServerConfig {
	c := a.cfg
	return &pb.ServerConfig{
		ServerName:          c.ServerName,
		MaxBandwidth:        c.MaxBandwidth,
		MaxUsers:            c.MaxUsers,
		TextMessageLength:   c.TextMessageLength,
		MaxAttachmentBytes:  c.MaxAttachmentBytes,
		MaxAvatarBytes:      c.MaxAvatarBytes,
		MaxCommentLength:    c.MaxCommentLength,
		InlineTextThreshold: c.InlineTextThreshold,
		AllowRecording:      c.AllowRecording,
		SuggestPositional:   c.SuggestPositional,
		SuggestPushToTalk:   c.SuggestPushToTalk,
		MessageLimit:        c.MessageLimit,
		MessageBurst:        c.MessageBurst,
		PluginMessageLimit:  c.PluginMessageLimit,
		PluginMessageBurst:  c.PluginMessageBurst,
		MaxVoiceDatagram:    wire.MaxVoiceDatagram,
		ChannelNestingLimit: c.ChannelNestingLimit,
		MaxListenersPerUser: c.MaxListenersPerUser,
		RegisteredOnly:      c.RegisteredOnly,
		MaxRegisteredUsers:  proto.Uint32(c.MaxRegisteredUsers),
		ScreenShare: &pb.ScreenShareConfig{
			Enabled:             c.ScreenShare,
			MaxWidth:            c.MaxVideoWidth,
			MaxHeight:           c.MaxVideoHeight,
			MaxFps:              c.MaxVideoFPS,
			MaxBitrate:          c.MaxVideoBandwidth,
			MaxFrameBytes:       c.MaxVideoFrameBytes,
			MaxAudioBitrate:     c.MaxShareAudioBandwidth,
			MaxSharesPerChannel: c.MaxScreenSharesPerChannel,
			Transcode:           c.ScreenShare && a.opts.Transcode,
		},
		Camera: &pb.CameraConfig{
			Enabled:              c.Camera,
			MaxWidth:             c.MaxCameraWidth,
			MaxHeight:            c.MaxCameraHeight,
			MaxFps:               c.MaxCameraFPS,
			MaxBitrate:           c.MaxCameraBandwidth,
			MaxFrameBytes:        c.MaxCameraFrameBytes,
			MaxCamerasPerChannel: c.MaxCamerasPerChannel,
			Transcode:            a.cameraTranscode(),
		},
	}
}

// channelStateFull describes ch completely, can_enter as seen by viewer
// (viewer's view is recorded in viewer.canEnter).
func (a *Actor) channelStateFull(ch *channel, viewer *client) *pb.ChannelState {
	cs := &pb.ChannelState{
		ChannelId:       uint32(ch.ID),
		Name:            proto.String(ch.Name),
		Position:        proto.Int32(ch.Position),
		Temporary:       proto.Bool(ch.Temporary),
		MaxUsers:        proto.Uint32(ch.MaxUsers),
		Links:           ch.linkList(),
		EnterRestricted: proto.Bool(a.enterRestricted[ch.ID]),
	}
	if ch.ID != model.RootChannel {
		cs.Parent = proto.Uint32(uint32(ch.Parent))
	}
	if !ch.DescriptionHash.IsZero() {
		cs.DescriptionHash = ch.DescriptionHash[:]
	} else {
		cs.Description = proto.String(ch.Description)
		cs.DescriptionHash = []byte{}
	}
	if viewer != nil {
		ce := a.has(viewer, ch.ID, model.PermEnter)
		viewer.canEnter[ch.ID] = ce
		cs.CanEnter = proto.Bool(ce)
	}
	return cs
}

// userStateFull describes c completely as viewer sees it (listening_volume
// only for c itself).
func (a *Actor) userStateFull(c *client, viewer *client) *pb.UserState {
	us := &pb.UserState{
		Session:         uint32(c.session),
		Name:            proto.String(c.name),
		ChannelId:       proto.Uint32(uint32(c.channel)),
		Mute:            proto.Bool(c.mute),
		Deaf:            proto.Bool(c.deaf),
		Suppress:        proto.Bool(c.suppress),
		SelfMute:        proto.Bool(c.selfMute),
		SelfDeaf:        proto.Bool(c.selfDeaf),
		PrioritySpeaker: proto.Bool(c.prioritySpeaker),
		Recording:       proto.Bool(c.recording),
		AvatarHash:      hashBytes(c.avatarHash),
		Fingerprint:     proto.String(string(c.fingerprint)),
		Listening:       c.listenList(),
		PluginIdentity:  proto.String(c.pluginIdentity),
		UserId:          proto.Uint32(uint32(c.userID)),
		ScreenShare:     c.shareInfo(),
		Camera:          c.cameraInfo(),
		E2EeKey:         c.e2eeKey,
		Bridged:         proto.Bool(c.bridged),
	}
	if !c.commentHash.IsZero() {
		us.CommentHash = c.commentHash[:]
	} else {
		us.Comment = proto.String(c.comment)
		us.CommentHash = []byte{}
	}
	if viewer == c && len(c.listening) > 0 {
		us.ListeningVolume = map[uint32]float32{}
		for ch, v := range c.listening {
			if v != 1 {
				us.ListeningVolume[uint32(ch)] = v
			}
		}
	}
	return us
}

func hashBytes(h model.Hash) []byte {
	if h.IsZero() {
		return []byte{}
	}
	return slices.Clone(h[:])
}

// channelOrder returns every channel id parents first (breadth first,
// siblings by position, name, id).
func (a *Actor) channelOrder() []model.ChannelID {
	return a.subtree(model.RootChannel)
}

// sendSnapshot enqueues the joiner's snapshot as one Send (so it is atomic
// with respect to every other frame): ServerConfig, ChannelStates parents
// first, UserStates (the joiner included), ServerSync carrying the current
// state_version. Everything before ServerSync carries state_version 0.
func (a *Actor) sendSnapshot(c *client) bool {
	var buf []byte
	add := func(m *pb.ServerMessage) {
		var err error
		if buf, err = wire.AppendFrame(buf, m); err != nil {
			a.log.Error("state: encode snapshot", "err", err)
		}
	}
	add(&pb.ServerMessage{Msg: &pb.ServerMessage_ServerConfig{ServerConfig: a.serverConfig()}})
	for _, id := range a.channelOrder() {
		add(channelMsg(a.channelStateFull(a.chans[id], c)))
	}
	for _, u := range a.clientList() {
		add(userMsg(a.userStateFull(u, c)))
	}
	add(&pb.ServerMessage{StateVersion: a.version, Msg: &pb.ServerMessage_ServerSync{ServerSync: &pb.ServerSync{
		Session:         uint32(c.session),
		WelcomeText:     a.welcome,
		RootPermissions: uint64(a.permIn(c, model.RootChannel)),
	}}})
	return c.conn.Send(buf)
}

// publishVoice rebuilds the voice.Snapshot from current state (normal routes:
// channel + links where the sender has Speak + listeners; voice targets
// 1..30; deafened recipients excluded; KeepPosition when plugin contexts
// match) and publishes it on the router. Called at most once per drain.
func (a *Actor) publishVoice() {
	in := &voice.Input{
		Version:      a.version,
		MaxBandwidth: a.cfg.MaxBandwidth,
		// Whisper and group answers change only with the ACL generation
		// or a session's own permission inputs (tokens, registration).
		PermEpoch: a.permEpoch<<32 ^ a.perms.Generation(),
		Channels:  make([]voice.Channel, 0, len(a.chans)),
		Users:     make([]voice.User, 0, len(a.clients)),
		CanSpeak: func(s model.SessionID, ch model.ChannelID) bool {
			c := a.clients[s]
			return c != nil && a.has(c, ch, model.PermSpeak)
		},
		CanWhisper: func(s model.SessionID, ch model.ChannelID) bool {
			c := a.clients[s]
			return c != nil && a.has(c, ch, model.PermWhisper)
		},
		InGroup: func(s model.SessionID, ch model.ChannelID, group string) bool {
			c := a.clients[s]
			return c != nil && a.isMember(c, ch, group)
		},
	}
	for _, ch := range a.chans {
		vc := voice.Channel{ID: ch.ID, Parent: ch.Parent}
		for l := range ch.links {
			vc.Links = append(vc.Links, l)
		}
		in.Channels = append(in.Channels, vc)
	}
	for _, c := range a.clientList() {
		u := voice.User{
			Session:         c.session,
			Channel:         c.channel,
			Sink:            c.conn.Voice(),
			Mute:            c.mute,
			Deaf:            c.deaf,
			Suppress:        c.suppress,
			SelfMute:        c.selfMute,
			SelfDeaf:        c.selfDeaf,
			PrioritySpeaker: c.prioritySpeaker,
			PluginContext:   c.pluginContext,
		}
		for l := range c.listening {
			u.Listening = append(u.Listening, l)
		}
		for _, t := range c.targets {
			u.Targets = append(u.Targets, t)
		}
		in.Users = append(in.Users, u)
	}
	a.opts.Router.Publish(a.builder.Build(in))
}

// VoiceBucket returns a session's live bandwidth bucket (nil if unknown or
// unlimited). Call on the actor goroutine (used by the stats handlers).
func (a *Actor) voiceBucket(s model.SessionID) *voice.Bucket { return a.builder.Bucket(s) }

// cloneUserState deep-copies a UserState.
func cloneUserState(us *pb.UserState) *pb.UserState { return proto.Clone(us).(*pb.UserState) }

// isEmptyUserDelta reports whether a UserState delta changes nothing.
func isEmptyUserDelta(us *pb.UserState) bool {
	cp := cloneUserState(us)
	cp.Session, cp.Actor = 0, 0
	return proto.Size(cp) == 0
}
