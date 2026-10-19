package state

// Wave 3 (stats agent) owns this file.

import "github.com/mumble-neo/server/internal/pb"

// handlePing handles Ping: records the client's datagram stats and replies
// Pong with the server's counters and QUIC RTT (from Conn.Stats).
func (a *Actor) handlePing(k *call, m *pb.Ping) *Status { return unimplemented("Ping") }

// handleUserStatsGet handles UserStatsGet: replies UserStats; details need
// Register or self, address needs Ban.
func (a *Actor) handleUserStatsGet(k *call, m *pb.UserStatsGet) *Status {
	return unimplemented("UserStatsGet")
}
