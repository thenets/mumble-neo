package state

// Wave 2 (agent 8) owns this file.

import "github.com/mumble-neo/server/internal/pb"

// handleUserStateChange handles UserStateChange: move (Enter/Move),
// mute/deaf/suppress/priority (MuteDeafen), self flags, recording, comment,
// avatar reset, listening add/remove/volume (Listen, listener limits), plugin
// context/identity; broadcasts UserState deltas and republishes voice routes.
func (a *Actor) handleUserStateChange(k *call, m *pb.UserStateChange) *Status {
	return unimplemented("UserStateChange")
}
