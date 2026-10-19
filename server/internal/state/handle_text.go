package state

// Wave 2 (agent 8) owns this file.

import (
	"slices"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/pb"
)

// maxTextTargets bounds the addressees of one text message.
const maxTextTargets = 256

// maxAttachments bounds the attachments of one text message.
const maxAttachments = 16

// handleTextMessage handles TextMessageSend: TextMessage permission per
// target channel / recipient's channel (every channel of a tree), length
// limit (TEXT_TOO_LONG), attachment hashes (32 bytes each) that must name
// stored blobs (checkAttachments, NOT_FOUND) and are passed through;
// delivers TextMessage to the resolved recipients, never back to the
// sender. The per-session message rate limit is applied by the session
// layer before the request reaches the actor.
func (a *Actor) handleTextMessage(k *call, m *pb.TextMessageSend) *Status {
	if m.Message == "" && len(m.Attachments) == 0 {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "empty message")
	}
	if uint32(len(m.Message)) > a.cfg.TextMessageLength {
		return statusf(pb.Code_CODE_TEXT_TOO_LONG, "message longer than %d bytes", a.cfg.TextMessageLength)
	}
	n := len(m.Sessions) + len(m.ChannelIds) + len(m.TreeIds)
	if n == 0 {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "no recipients")
	}
	if n > maxTextTargets {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "too many recipients")
	}
	if len(m.Attachments) > maxAttachments {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "too many attachments")
	}
	for _, h := range m.Attachments {
		if len(h) != 32 {
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "attachment hashes are 32-byte SHA-256 digests")
		}
	}

	to := map[model.SessionID]*client{}
	for _, s := range m.Sessions {
		r, ok := a.clients[model.SessionID(s)]
		if !ok {
			return &Status{Code: pb.Code_CODE_NOT_FOUND, Session: model.SessionID(s), Message: "no such session"}
		}
		if st := a.need(k.c, r.channel, model.PermTextMessage); st != nil {
			return st
		}
		to[r.session] = r
	}
	var chans []model.ChannelID
	for _, id := range m.ChannelIds {
		ch, st := a.channel(id)
		if st != nil {
			return st
		}
		chans = append(chans, ch.ID)
	}
	for _, id := range m.TreeIds {
		ch, st := a.channel(id)
		if st != nil {
			return st
		}
		chans = append(chans, a.subtree(ch.ID)...)
	}
	slices.Sort(chans)
	chans = slices.Compact(chans)
	in := map[model.ChannelID]bool{}
	for _, ch := range chans {
		if st := a.need(k.c, ch, model.PermTextMessage); st != nil {
			return st
		}
		in[ch] = true
	}
	for _, c := range a.clients {
		if in[c.channel] {
			to[c.session] = c
		}
	}
	delete(to, k.c.session)
	// Every attachment must name a stored blob (NOT_FOUND otherwise).
	if st := a.checkAttachments(k.c, m.Attachments); st != nil {
		return st
	}

	msg := &pb.ServerMessage{Msg: &pb.ServerMessage_Text{Text: &pb.TextMessage{
		Actor:       uint32(k.c.session),
		Sessions:    m.Sessions,
		ChannelIds:  m.ChannelIds,
		TreeIds:     m.TreeIds,
		Message:     m.Message,
		Attachments: m.Attachments,
	}}}
	frame := a.encodeMsg(msg)
	if frame == nil {
		return statusf(pb.Code_CODE_INTERNAL, "could not encode the message")
	}
	for _, r := range a.clientList() {
		if to[r.session] != nil {
			a.sendFrame(r, frame)
		}
	}
	return nil
}
