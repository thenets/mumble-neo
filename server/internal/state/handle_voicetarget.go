package state

// Wave 2 (agent 8) owns this file.

import "github.com/mumble-neo/server/internal/pb"

// handleVoiceTargetSet handles VoiceTargetSet: id 1..30; stores the target
// definition and re-resolves recipients (Whisper permission, group, links,
// children) into the voice snapshot.
func (a *Actor) handleVoiceTargetSet(k *call, m *pb.VoiceTargetSet) *Status {
	return unimplemented("VoiceTargetSet")
}
