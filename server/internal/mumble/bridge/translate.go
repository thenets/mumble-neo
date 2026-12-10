package bridge

import (
	"google.golang.org/protobuf/proto"

	"github.com/thenets/mumble-neo/server/internal/mumble/mumblepb"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// Message translation between the neo protocol and Mumble's. Both sides
// use the same ids (a neo session id is the Mumble session id, a neo
// channel id the Mumble channel id; root is 0 on both), the same
// permission bits, and deltas with field presence, so most of it is a
// field-by-field copy. What differs:
//
//   - text: Markdown on neo, HTML on Mumble (text.go);
//   - registered user ids: neo has none for 0 (unregistered) where Mumble
//     uses 0 for SuperUser and -1 for none;
//   - user hashes: Mumble shows a certificate hash, neo has the identity
//     fingerprint (the bridge's key for a classic user is stable per
//     certificate, so the fingerprint is just as stable an identity);
//   - long comments and descriptions travel as SHA-256 blob hashes on neo
//     and as SHA-1 hashes fetched with RequestBlob on Mumble: those are not
//     bridged (the classic client sees no comment), and neither are avatars.

// mumbleNoUser is Mumble's "not registered" user id (-1 as uint32).
const mumbleNoUser = ^uint32(0)

// Bandwidth accounting (bits per second at 50 frames/s of 20 ms):
//
//   - the router charges a bridged frame body + voice.PacketOverhead bytes,
//     body = 8 + Opus + 16 (docs/e2ee.md section 3.5): Opus + 64 bytes, so
//     the Opus bitrate that fits max_bandwidth M is M - 64*400;
//   - a Mumble client sizes its bitrate so that bitrate plus its own
//     estimate of the overhead (IP, UDP, crypto, header, sequence and
//     length bytes: 37 bytes a packet at 20 ms) stays under the
//     max_bandwidth it is told, B: bitrate <= B - 37*400.
//
// Telling it B = M - (64-37)*400 makes the two agree, so a stock client at
// 20 ms never has frames dropped for bandwidth. With 10 ms packets it
// counts twice the overhead and picks a lower bitrate, which the
// normaliser's re-encoding then fits easily.
const (
	routerFrameOverhead  = 64
	classicFrameOverhead = 37
	framesPerSecond      = 50
)

// classicBandwidth is the max_bandwidth to tell Mumble clients for neo's
// max_bandwidth (0, unlimited, stays 0).
func classicBandwidth(neo uint32) uint32 {
	cut := uint32((routerFrameOverhead - classicFrameOverhead) * 8 * framesPerSecond)
	if neo == 0 {
		return 0
	}
	if neo <= cut+8000 {
		return 8000
	}
	return neo - cut
}

// opusBitrateCap is the highest Opus bitrate whose 20 ms frames fit neo's
// max_bandwidth: the ceiling for re-encoding.
func opusBitrateCap(neo uint32) int {
	if neo == 0 {
		return 128000
	}
	return max(int(neo)-routerFrameOverhead*8*framesPerSecond, 8000)
}

// channelToMumble converts a neo ChannelState (snapshot or delta). With
// withLinks false the full links list is left out: the snapshot sends links
// in a second pass, once every channel exists on the client.
func channelToMumble(c *pb.ChannelState, withLinks bool) *mumblepb.ChannelState {
	m := &mumblepb.ChannelState{
		ChannelId:         proto.Uint32(c.ChannelId),
		Parent:            c.Parent,
		Name:              c.Name,
		Position:          c.Position,
		Temporary:         c.Temporary,
		MaxUsers:          c.MaxUsers,
		IsEnterRestricted: c.EnterRestricted,
		CanEnter:          c.CanEnter,
		LinksAdd:          c.LinksAdd,
		LinksRemove:       c.LinksRemove,
	}
	if c.ChannelId == 0 {
		m.Parent = nil
	}
	if withLinks {
		m.Links = c.Links
	}
	if c.Description != nil {
		m.Description = proto.String(markdownToHTML(c.GetDescription()))
	}
	return m
}

// userToMumble converts a neo UserState (snapshot, join or delta).
func userToMumble(u *pb.UserState) *mumblepb.UserState {
	m := &mumblepb.UserState{
		Session:         proto.Uint32(u.Session),
		Name:            u.Name,
		ChannelId:       u.ChannelId,
		Mute:            u.Mute,
		Deaf:            u.Deaf,
		Suppress:        u.Suppress,
		SelfMute:        u.SelfMute,
		SelfDeaf:        u.SelfDeaf,
		PrioritySpeaker: u.PrioritySpeaker,
		Recording:       u.Recording,
		PluginIdentity:  u.PluginIdentity,
		Hash:            u.Fingerprint,
	}
	if u.Actor != 0 {
		m.Actor = proto.Uint32(u.Actor)
	}
	if u.UserId != nil {
		if id := u.GetUserId(); id != 0 {
			m.UserId = proto.Uint32(id)
		} else {
			m.UserId = proto.Uint32(mumbleNoUser)
		}
	}
	if u.Comment != nil {
		m.Comment = proto.String(markdownToHTML(u.GetComment()))
	}
	m.ListeningChannelAdd = append(append([]uint32(nil), u.Listening...), u.ListeningAdd...)
	m.ListeningChannelRemove = u.ListeningRemove
	for ch, v := range u.ListeningVolume {
		m.ListeningVolumeAdjustment = append(m.ListeningVolumeAdjustment, &mumblepb.UserState_VolumeAdjustment{
			ListeningChannel: proto.Uint32(ch), VolumeAdjustment: proto.Float32(v),
		})
	}
	return m
}

// userRemovedToMumble converts a departure. A kick or ban carries its actor
// and reason, so the Mumble client says who removed whom and why.
func userRemovedToMumble(r *pb.UserRemoved) *mumblepb.UserRemove {
	m := &mumblepb.UserRemove{Session: proto.Uint32(r.Session)}
	switch r.Reason {
	case pb.RemoveReason_REMOVE_REASON_KICKED, pb.RemoveReason_REMOVE_REASON_BANNED:
		m.Actor = proto.Uint32(r.Actor)
		m.Reason = proto.String(r.Message)
		if r.Reason == pb.RemoveReason_REMOVE_REASON_BANNED {
			m.Ban = proto.Bool(true)
		}
	}
	return m
}

// textToMumble converts a delivered text message.
func textToMumble(t *pb.TextMessage) *mumblepb.TextMessage {
	msg := markdownToHTML(t.Message)
	if n := len(t.Attachments); n > 0 {
		if msg != "" {
			msg += "<br/>"
		}
		msg += "<i>(an attachment, which classic Mumble clients cannot show)</i>"
	}
	m := &mumblepb.TextMessage{
		Session:   t.Sessions,
		ChannelId: t.ChannelIds,
		TreeId:    t.TreeIds,
		Message:   proto.String(msg),
	}
	if t.Actor != 0 {
		m.Actor = proto.Uint32(t.Actor)
	}
	return m
}

// rejectToMumble maps a neo handshake refusal. hasCert says whether the
// classic client presented a certificate (a registered-only server can then
// tell a guest that it needs one).
func rejectToMumble(r *pb.Reject, hasCert bool) *mumblepb.Reject {
	t := mumblepb.Reject_None
	reason := r.Message
	switch r.Reason {
	case pb.RejectReason_REJECT_REASON_WRONG_VERSION:
		t = mumblepb.Reject_WrongVersion
	case pb.RejectReason_REJECT_REASON_INVALID_USERNAME:
		t = mumblepb.Reject_InvalidUsername
	case pb.RejectReason_REJECT_REASON_WRONG_SERVER_PASSWORD:
		t = mumblepb.Reject_WrongServerPW
	case pb.RejectReason_REJECT_REASON_USERNAME_IN_USE:
		t = mumblepb.Reject_UsernameInUse
	case pb.RejectReason_REJECT_REASON_SERVER_FULL:
		t = mumblepb.Reject_ServerFull
	case pb.RejectReason_REJECT_REASON_BANNED:
		// Murmur refuses a banned client with no type and this text.
		if reason == "" {
			reason = "You are banned from this server."
		}
	case pb.RejectReason_REJECT_REASON_REGISTERED_ONLY:
		if !hasCert {
			t = mumblepb.Reject_NoCertificate
		}
		if reason == "" {
			reason = "This server only admits registered users."
		}
	case pb.RejectReason_REJECT_REASON_RATE_LIMITED:
		if reason == "" {
			reason = "Too many connection attempts; try again later."
		}
	}
	if reason == "" {
		reason = r.Reason.String()
	}
	return &mumblepb.Reject{Type: t.Enum(), Reason: proto.String(reason)}
}

// resultToDenied maps a refused request to the PermissionDenied a Mumble
// client shows. name is the channel or user name the request was about,
// for the denial types that show one.
func resultToDenied(r *pb.Result, name string) *mumblepb.PermissionDenied {
	m := &mumblepb.PermissionDenied{}
	t := mumblepb.PermissionDenied_Text
	switch r.Code {
	case pb.Code_CODE_PERMISSION_DENIED:
		t = mumblepb.PermissionDenied_Permission
		m.Permission = proto.Uint32(uint32(r.Permission))
		m.ChannelId = proto.Uint32(r.ChannelId)
		if r.Session != 0 {
			m.Session = proto.Uint32(r.Session)
		}
	case pb.Code_CODE_ADMIN_PROTECTED:
		t = mumblepb.PermissionDenied_SuperUser
	case pb.Code_CODE_INVALID_CHANNEL_NAME:
		t = mumblepb.PermissionDenied_ChannelName
		m.Name = proto.String(name)
	case pb.Code_CODE_TEXT_TOO_LONG:
		t = mumblepb.PermissionDenied_TextTooLong
	case pb.Code_CODE_TEMPORARY_CHANNEL:
		t = mumblepb.PermissionDenied_TemporaryChannel
	case pb.Code_CODE_INVALID_USERNAME:
		t = mumblepb.PermissionDenied_UserName
		m.Name = proto.String(name)
	case pb.Code_CODE_CHANNEL_FULL:
		t = mumblepb.PermissionDenied_ChannelFull
	case pb.Code_CODE_NESTING_LIMIT:
		t = mumblepb.PermissionDenied_NestingLimit
	case pb.Code_CODE_CHANNEL_COUNT_LIMIT:
		t = mumblepb.PermissionDenied_ChannelCountLimit
	case pb.Code_CODE_CHANNEL_LISTENER_LIMIT:
		t = mumblepb.PermissionDenied_ChannelListenerLimit
	case pb.Code_CODE_USER_LISTENER_LIMIT:
		t = mumblepb.PermissionDenied_UserListenerLimit
	}
	m.Type = t.Enum()
	if t == mumblepb.PermissionDenied_Text || r.Message != "" {
		reason := r.Message
		if reason == "" {
			reason = r.Code.String()
		}
		m.Reason = proto.String(reason)
	}
	return m
}

// deniedText is a PermissionDenied carrying only a text, for what the
// bridge refuses itself.
func deniedText(reason string) *mumblepb.PermissionDenied {
	return &mumblepb.PermissionDenied{Type: mumblepb.PermissionDenied_Text.Enum(), Reason: proto.String(reason)}
}

// userStateFromMumble converts a classic client's UserState request. self
// is the client's session (Mumble sends its own session, or none, for
// itself). It returns nil when nothing in it maps to a UserStateChange;
// register is set when it asks to register the user (user_id 0 is how a
// Mumble client asks for that).
func userStateFromMumble(m *mumblepb.UserState, self uint32) (c *pb.UserStateChange, register bool, tokens []string) {
	target := m.GetSession()
	if target == self {
		target = 0
	}
	c = &pb.UserStateChange{
		Session:         target,
		ChannelId:       m.ChannelId,
		Mute:            m.Mute,
		Deaf:            m.Deaf,
		Suppress:        m.Suppress,
		PrioritySpeaker: m.PrioritySpeaker,
		ListeningAdd:    m.ListeningChannelAdd,
		ListeningRemove: m.ListeningChannelRemove,
	}
	if target == 0 {
		c.SelfMute, c.SelfDeaf, c.Recording = m.SelfMute, m.SelfDeaf, m.Recording
		c.PluginContext, c.PluginIdentity = m.PluginContext, m.PluginIdentity
		if len(m.ListeningVolumeAdjustment) > 0 {
			c.ListeningVolume = map[uint32]float32{}
			for _, v := range m.ListeningVolumeAdjustment {
				c.ListeningVolume[v.GetListeningChannel()] = v.GetVolumeAdjustment()
			}
		}
		tokens = m.TemporaryAccessTokens
	}
	if m.Comment != nil {
		c.Comment = proto.String(htmlToMarkdown(m.GetComment()))
	}
	if m.Texture != nil && len(m.Texture) == 0 && target != 0 {
		c.ResetAvatar = proto.Bool(true)
	}
	register = m.UserId != nil && m.GetUserId() == 0
	if proto.Equal(c, &pb.UserStateChange{Session: target}) {
		c = nil
	}
	return c, register, tokens
}

// voiceTargetFromMumble converts a VoiceTarget's recipient sets.
func voiceTargetFromMumble(m *mumblepb.VoiceTarget) []*pb.VoiceTargetSet_Target {
	out := make([]*pb.VoiceTargetSet_Target, 0, len(m.Targets))
	for _, t := range m.Targets {
		out = append(out, &pb.VoiceTargetSet_Target{
			Sessions:  t.Session,
			ChannelId: t.ChannelId,
			Group:     t.GetGroup(),
			Links:     t.GetLinks(),
			Children:  t.GetChildren(),
		})
	}
	return out
}

// contextToMumble maps a neo voice context to Mumble's. Loopback has no
// context of its own in Mumble (murmur echoes it as normal speech).
func contextToMumble(c uint8) uint32 {
	switch c {
	case wire.ContextShout:
		return 1
	case wire.ContextWhisper:
		return 2
	case wire.ContextListen:
		return 3
	}
	return 0
}
