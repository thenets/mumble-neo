package state

// Wave 3 (stats agent) owns this file.

import "github.com/mumble-neo/server/internal/pb"

// handlePluginData handles PluginDataSend: plugin rate limit, payload size <=
// 1000 bytes; delivers PluginData to the listed receivers.
func (a *Actor) handlePluginData(k *call, m *pb.PluginDataSend) *Status {
	return unimplemented("PluginDataSend")
}
