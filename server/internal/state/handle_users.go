package state

import (
	"math"
	"slices"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// maxPluginField bounds plugin_context / plugin_identity.
const maxPluginField = 256

// handleUserStateChange handles UserStateChange: move (Enter/Move),
// mute/deaf/suppress/priority (MuteDeafen), self flags, recording, comment,
// avatar reset, listening add/remove/volume (Listen, listener limits), plugin
// context/identity; broadcasts UserState deltas and republishes voice routes.
// Everything is validated before anything is applied.
func (a *Actor) handleUserStateChange(k *call, m *pb.UserStateChange) *Status {
	src := k.c
	t, st := a.target(k, m.Session)
	if st != nil {
		return st
	}
	self := t == src

	// --- validation ---------------------------------------------------
	selfOnly := m.SelfMute != nil || m.SelfDeaf != nil || m.Recording != nil ||
		len(m.ListeningAdd) > 0 || len(m.ListeningRemove) > 0 || len(m.ListeningVolume) > 0 ||
		m.PluginContext != nil || m.PluginIdentity != nil
	if selfOnly && !self {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "self_mute, self_deaf, recording, listening and plugin fields apply only to yourself")
	}

	var dest *channel
	if m.ChannelId != nil && model.ChannelID(*m.ChannelId) != t.channel {
		if dest, st = a.channel(*m.ChannelId); st != nil {
			return st
		}
		if !self {
			if st := a.need(src, t.channel, model.PermMove); st != nil {
				return st
			}
		}
		if !a.has(src, dest.ID, model.PermMove) && !a.has(t, dest.ID, model.PermEnter) {
			return denied(model.PermEnter, dest.ID)
		}
		if dest.MaxUsers > 0 && uint32(len(a.usersIn(dest.ID))) >= dest.MaxUsers && !a.has(src, dest.ID, model.PermWrite) {
			return &Status{Code: pb.Code_CODE_CHANNEL_FULL, Channel: dest.ID, Message: "the channel is full"}
		}
	}

	if m.Mute != nil || m.Deaf != nil || m.Suppress != nil || m.PrioritySpeaker != nil {
		if st := protected(src, t); st != nil {
			return st
		}
		if st := a.need(src, t.channel, model.PermMuteDeafen); st != nil {
			return st
		}
	}

	if m.Recording != nil && *m.Recording && !a.cfg.AllowRecording {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "recording is not allowed on this server")
	}

	if m.Comment != nil {
		if !self {
			if st := protected(src, t); st != nil {
				return st
			}
			if st := a.need(src, model.RootChannel, model.PermResetUserContent); st != nil {
				return st
			}
			if *m.Comment != "" {
				return statusf(pb.Code_CODE_INVALID_ARGUMENT, "another user's comment can only be cleared")
			}
		}
		if uint32(len(*m.Comment)) > a.cfg.MaxCommentLength {
			return statusf(pb.Code_CODE_TEXT_TOO_LONG, "comment longer than %d bytes", a.cfg.MaxCommentLength)
		}
	}
	if m.ResetAvatar != nil && *m.ResetAvatar && !self {
		if st := protected(src, t); st != nil {
			return st
		}
		if st := a.need(src, model.RootChannel, model.PermResetUserContent); st != nil {
			return st
		}
	}

	if len(m.PluginContext) > maxPluginField || (m.PluginIdentity != nil && len(*m.PluginIdentity) > maxPluginField) {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "plugin context/identity longer than %d bytes", maxPluginField)
	}

	// Listening.
	var addL []model.ChannelID
	for _, id := range m.ListeningAdd {
		ch, st := a.channel(id)
		if st != nil {
			return st
		}
		if _, already := t.listening[ch.ID]; already || slices.Contains(addL, ch.ID) {
			continue
		}
		if st := a.need(t, ch.ID, model.PermListen); st != nil {
			return st
		}
		if lim := a.cfg.MaxListenersPerChannel; lim > 0 && uint32(a.listenerCount(ch.ID)) >= lim {
			return &Status{Code: pb.Code_CODE_CHANNEL_LISTENER_LIMIT, Channel: ch.ID, Message: "too many listeners in that channel"}
		}
		addL = append(addL, ch.ID)
	}
	var rmL []model.ChannelID
	for _, id := range m.ListeningRemove {
		ch := model.ChannelID(id)
		if _, ok := t.listening[ch]; ok && !slices.Contains(rmL, ch) {
			rmL = append(rmL, ch)
		}
	}
	if lim := a.cfg.MaxListenersPerUser; lim > 0 && len(addL) > 0 &&
		uint32(len(t.listening)+len(addL)-len(rmL)) > lim {
		return &Status{Code: pb.Code_CODE_USER_LISTENER_LIMIT, Message: "you listen to too many channels"}
	}
	for id, v := range m.ListeningVolume {
		ch := model.ChannelID(id)
		_, listening := t.listening[ch]
		if !listening && !slices.Contains(addL, ch) {
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "not listening to channel %d", id)
		}
		if math.IsNaN(float64(v)) || v < 0 || v > 100 {
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "listening volume out of range")
		}
	}

	// Long comments are stored before anything changes.
	var commentHash model.Hash
	if m.Comment != nil {
		h, err := a.textAsBlob(*m.Comment)
		if err != nil {
			a.log.Error("state: store comment blob", "err", err)
			return statusf(pb.Code_CODE_INTERNAL, "could not store the comment")
		}
		commentHash = h
	}

	// --- apply ----------------------------------------------------------
	us := &pb.UserState{Session: uint32(t.session), Actor: uint32(src.session)}
	setB := func(field *bool, v bool, out **bool) {
		if *field != v {
			*field = v
			b := v
			*out = &b
		}
	}
	if m.Mute != nil {
		setB(&t.mute, *m.Mute, &us.Mute)
		if !*m.Mute {
			setB(&t.deaf, false, &us.Deaf)
		}
	}
	if m.Deaf != nil {
		setB(&t.deaf, *m.Deaf, &us.Deaf)
		if *m.Deaf {
			setB(&t.mute, true, &us.Mute)
		}
	}
	if m.Suppress != nil {
		setB(&t.suppress, *m.Suppress, &us.Suppress)
	}
	if m.PrioritySpeaker != nil {
		setB(&t.prioritySpeaker, *m.PrioritySpeaker, &us.PrioritySpeaker)
	}
	if m.SelfMute != nil {
		setB(&t.selfMute, *m.SelfMute, &us.SelfMute)
	}
	// Self-deafen is independent of self-mute: it only stops what you hear.
	if m.SelfDeaf != nil {
		setB(&t.selfDeaf, *m.SelfDeaf, &us.SelfDeaf)
	}
	if m.Recording != nil {
		setB(&t.recording, *m.Recording, &us.Recording)
	}
	userChanged := false
	if m.Comment != nil && (*m.Comment != t.comment || commentHash != t.commentHash) {
		t.comment, t.commentHash = *m.Comment, commentHash
		if commentHash.IsZero() {
			c := t.comment
			us.Comment = &c
			us.CommentHash = []byte{}
		} else {
			us.CommentHash = slices.Clone(commentHash[:])
		}
		userChanged = true
	}
	if m.ResetAvatar != nil && *m.ResetAvatar && !t.avatarHash.IsZero() {
		t.avatarHash = model.Hash{}
		us.AvatarHash = []byte{}
		userChanged = true
	}
	if m.PluginContext != nil {
		t.pluginContext = string(m.PluginContext)
		a.voiceDirty = true
	}
	if m.PluginIdentity != nil && *m.PluginIdentity != t.pluginIdentity {
		pi := *m.PluginIdentity
		t.pluginIdentity = pi
		us.PluginIdentity = &pi
	}
	for _, ch := range addL {
		t.listening[ch] = 1
		us.ListeningAdd = append(us.ListeningAdd, uint32(ch))
	}
	for _, ch := range rmL {
		delete(t.listening, ch)
		us.ListeningRemove = append(us.ListeningRemove, uint32(ch))
	}
	for id, v := range m.ListeningVolume {
		if _, ok := t.listening[model.ChannelID(id)]; ok {
			t.listening[model.ChannelID(id)] = v
			if us.ListeningVolume == nil {
				us.ListeningVolume = map[uint32]float32{}
			}
			us.ListeningVolume[id] = v
		}
	}
	// An admin mute (or deafen) ends a screen share and a camera; self-mute
	// does not.
	if us.Mute != nil && *us.Mute {
		a.endShare(t, us, src.session)
		a.endCamera(t, us, src.session)
	}
	var old model.ChannelID
	moved := dest != nil
	if moved {
		old = a.setChannel(t, dest.ID, us)
	}

	if !isEmptyUserDelta(us) {
		a.broadcastUser(t, us)
	}
	a.voiceDirty = true
	if moved {
		a.afterMove(t, old)
	}
	if userChanged {
		a.storeUser(t)
	}
	return nil
}

// listenerCount is how many sessions listen to ch.
func (a *Actor) listenerCount(ch model.ChannelID) int {
	n := 0
	for _, c := range a.clients {
		if _, ok := c.listening[ch]; ok {
			n++
		}
	}
	return n
}

// handlePermissionQuery handles PermissionQuery: replies PermissionInfo for
// the channel (with the Cached bit set).
func (a *Actor) handlePermissionQuery(k *call, m *pb.PermissionQuery) *Status {
	ch, st := a.channel(m.ChannelId)
	if st != nil {
		return st
	}
	k.reply(a, &pb.ServerMessage{Msg: &pb.ServerMessage_Permission{Permission: &pb.PermissionInfo{
		ChannelId:   uint32(ch.ID),
		Permissions: uint64(a.permIn(k.c, ch.ID) | model.PermCached),
	}}})
	return nil
}
