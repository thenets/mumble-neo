package state

// Wave 3 (stats agent) owns this file.

import (
	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/pb"
)

// Plugin data limits (murmur's PluginMessage::MAX_DATA_ID_LENGTH and
// MAX_DATA_LENGTH).
const (
	maxPluginDataID = 100
	maxPluginData   = 1000
	// pluginReceiverSlack tolerates receivers that left just before the
	// message arrived; more unknown receivers than this is abuse.
	pluginReceiverSlack = 20
)

// handlePluginData handles PluginDataSend like murmur's
// msgPluginDataTransmission: no permission is needed; the data goes, as
// PluginData with the true sender, to each listed connected session once.
// Unknown sessions and the sender itself are skipped. The session layer has
// already applied the plugin rate limit (plugin_message_limit/burst).
func (a *Actor) handlePluginData(k *call, m *pb.PluginDataSend) *Status {
	switch {
	case m.DataId == "":
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "data_id is required")
	case len(m.DataId) > maxPluginDataID:
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "data_id longer than %d bytes", maxPluginDataID)
	case len(m.Data) > maxPluginData:
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "data longer than %d bytes", maxPluginData)
	case len(m.Receivers) > len(a.clients)+pluginReceiverSlack:
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "too many receivers")
	}
	var frame []byte
	seen := make(map[model.SessionID]bool, len(m.Receivers))
	for _, r := range m.Receivers {
		s := model.SessionID(r)
		if seen[s] || s == k.c.session {
			continue
		}
		seen[s] = true
		rc, ok := a.clients[s]
		if !ok {
			continue
		}
		if frame == nil {
			frame = a.encodeMsg(&pb.ServerMessage{Msg: &pb.ServerMessage_PluginData{PluginData: &pb.PluginData{
				Sender: uint32(k.c.session), DataId: m.DataId, Data: m.Data,
			}}})
			if frame == nil {
				return statusf(pb.Code_CODE_INTERNAL, "encode plugin data")
			}
		}
		a.sendFrame(rc, frame)
	}
	return nil
}
