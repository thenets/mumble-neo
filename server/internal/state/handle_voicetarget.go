package state

// Wave 2 (agent 8) owns this file.

import (
	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/pb"
	"github.com/mumble-neo/server/internal/voice"
	"github.com/mumble-neo/server/internal/wire"
)

// Limits on one VoiceTargetSet.
const (
	maxTargetEntries  = 32
	maxTargetSessions = 256
	maxGroupName      = 256
)

// handleVoiceTargetSet handles VoiceTargetSet: id 1..30; stores the target
// definition (an empty list clears it). The voice snapshot rebuilt after
// this drain resolves recipients (Whisper permission, group, links,
// children) on every rebuild, so later moves and ACL changes apply too.
func (a *Actor) handleVoiceTargetSet(k *call, m *pb.VoiceTargetSet) *Status {
	if m.Id < uint32(wire.TargetFirstVoiceTarget) || m.Id > uint32(wire.TargetLastVoiceTarget) {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "voice target id must be 1..30")
	}
	id := uint8(m.Id)
	if len(m.Targets) == 0 {
		delete(k.c.targets, id)
		a.voiceDirty = true
		return nil
	}
	if len(m.Targets) > maxTargetEntries {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "too many target entries")
	}
	vt := voice.VoiceTarget{ID: id}
	for _, t := range m.Targets {
		if len(t.Sessions) > maxTargetSessions || len(t.Group) > maxGroupName {
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "voice target entry too large")
		}
		e := voice.TargetEntry{Group: t.Group, Links: t.Links, Children: t.Children}
		for _, s := range t.Sessions {
			e.Sessions = append(e.Sessions, model.SessionID(s))
		}
		if t.ChannelId != nil {
			if _, st := a.channel(*t.ChannelId); st != nil {
				return st
			}
			e.HasChannel = true
			e.Channel = model.ChannelID(*t.ChannelId)
		}
		vt.Entries = append(vt.Entries, e)
	}
	k.c.targets[id] = vt
	a.voiceDirty = true
	return nil
}
