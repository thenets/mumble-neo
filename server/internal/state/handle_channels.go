package state

// Wave 2 (agent 8) owns this file.

import "github.com/mumble-neo/server/internal/pb"

// handleChannelCreate handles ChannelCreate: MakeChannel / MakeTempChannel on
// the parent, name regex + sibling uniqueness, nesting and count limits;
// persists non-temporary channels; the creator of a temporary channel is moved
// into it; Result carries channel_id.
func (a *Actor) handleChannelCreate(k *call, m *pb.ChannelCreate) *Status {
	return unimplemented("ChannelCreate")
}

// handleChannelUpdate handles ChannelUpdate: Write on the channel (and the new
// parent for a move, no cycles), LinkChannel on both ends for links; persists
// and broadcasts ChannelState deltas.
func (a *Actor) handleChannelUpdate(k *call, m *pb.ChannelUpdate) *Status {
	return unimplemented("ChannelUpdate")
}

// handleChannelRemove handles ChannelRemove: Write on the channel; removes the
// subtree children-first, moves users to the parent, broadcasts
// ChannelRemoved.
func (a *Actor) handleChannelRemove(k *call, m *pb.ChannelRemove) *Status {
	return unimplemented("ChannelRemove")
}
