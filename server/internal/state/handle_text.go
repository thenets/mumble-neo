package state

// Wave 2 (agent 8) owns this file.

import "github.com/mumble-neo/server/internal/pb"

// handleTextMessage handles TextMessageSend: TextMessage permission per target
// channel / recipient channel, length limit, message rate limit, attachment
// hashes must exist; delivers TextMessage to the resolved recipients.
func (a *Actor) handleTextMessage(k *call, m *pb.TextMessageSend) *Status {
	return unimplemented("TextMessageSend")
}
