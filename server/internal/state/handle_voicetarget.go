package state

// Wave 2 (agent 8) owns this file.

import (
	"slices"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/pb"
	"github.com/mumble-neo/server/internal/voice"
	"github.com/mumble-neo/server/internal/wire"
)

// Limits on one VoiceTargetSet message (checked before any other work). The
// per-session totals across all targets are voice.MaxTargetEntries,
// voice.MaxTargetSessions and voice.MaxTargetGroups.
const (
	maxTargetEntries  = 32  // entries in one message, before deduplication
	maxTargetSessions = 256 // sessions in one entry, before deduplication
	maxGroupName      = 256
)

// handleVoiceTargetSet handles VoiceTargetSet: id 1..30; stores the target
// definition (an empty list clears it). Sessions within an entry and
// identical entries are deduplicated; then the session's totals over all
// its targets (entries, whispered sessions, distinct group filters) must
// stay within voice.MaxTarget*, else INVALID_ARGUMENT and the old
// definition stays. The voice snapshot rebuilt after this drain resolves
// recipients (Whisper permission, group, links, children), reusing earlier
// resolutions until the definition, the tree, a membership or a permission
// changes.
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
		slices.Sort(e.Sessions)
		e.Sessions = slices.Compact(e.Sessions)
		if t.ChannelId != nil {
			if _, st := a.channel(*t.ChannelId); st != nil {
				return st
			}
			e.HasChannel = true
			e.Channel = model.ChannelID(*t.ChannelId)
		}
		if !e.HasChannel {
			// A group, links or children only mean something on a channel.
			e.Group, e.Links, e.Children = "", false, false
		}
		if len(e.Sessions) == 0 && !e.HasChannel {
			continue // reaches nobody
		}
		if !slices.ContainsFunc(vt.Entries, func(o voice.TargetEntry) bool { return sameEntry(o, e) }) {
			vt.Entries = append(vt.Entries, e)
		}
	}

	// Per-session totals, counting this definition instead of the old one.
	entries, sessions := len(vt.Entries), 0
	groups := map[string]bool{}
	count := func(t voice.VoiceTarget) {
		for _, e := range t.Entries {
			sessions += len(e.Sessions)
			if e.Group != "" {
				groups[e.Group] = true
			}
		}
	}
	count(vt)
	for oid, ot := range k.c.targets {
		if oid != id {
			entries += len(ot.Entries)
			count(ot)
		}
	}
	switch {
	case entries > voice.MaxTargetEntries:
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "at most %d voice target entries in all", voice.MaxTargetEntries)
	case sessions > voice.MaxTargetSessions:
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "at most %d whispered sessions in all voice targets", voice.MaxTargetSessions)
	case len(groups) > voice.MaxTargetGroups:
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "at most %d distinct voice target groups", voice.MaxTargetGroups)
	}
	k.c.targets[id] = vt
	a.voiceDirty = true
	return nil
}

func sameEntry(a, b voice.TargetEntry) bool {
	return a.HasChannel == b.HasChannel && a.Channel == b.Channel && a.Group == b.Group &&
		a.Links == b.Links && a.Children == b.Children && slices.Equal(a.Sessions, b.Sessions)
}
