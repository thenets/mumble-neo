package state

import (
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// handlePing handles Ping: records the client's own datagram stats (shown
// as UserStats.from_client) and replies Pong with the server's counters and
// QUIC's smoothed RTT. The session layer rate-limits Ping (5/s, burst 20).
func (a *Actor) handlePing(k *call, m *pb.Ping) *Status {
	c := k.c
	c.lastPing = cloneStatsPing(m)
	cs := c.conn.Stats()
	a.sampleSpeech(c, cs)
	pong := a.serverView(cs)
	pong.ClientTimeUs = m.ClientTimeUs
	k.reply(a, &pb.ServerMessage{Msg: &pb.ServerMessage_Pong{Pong: pong}})
	return nil
}

// handleUserStatsGet handles UserStatsGet, following murmur's msgUserStats:
//
//   - yourself, or Ban / Register in root ("extended"): everything;
//   - anyone else needs Enter in the target's channel (PERMISSION_DENIED);
//   - link stats, bandwidth and idle time: extended, or same channel;
//   - details (fingerprint, client software, address): extended only, and
//     never with stats_only;
//   - session, online time and registered: always.
func (a *Actor) handleUserStatsGet(k *call, m *pb.UserStatsGet) *Status {
	t, st := a.target(k, m.Session)
	if st != nil {
		return st
	}
	extend := a.statsExtended(k.c, t)
	if !extend {
		if st := a.need(k.c, t.channel, model.PermEnter); st != nil {
			return st
		}
	}
	local := extend || t.channel == k.c.channel
	details := extend && !m.StatsOnly

	cs := t.conn.Stats()
	lastSpoke := a.sampleSpeech(t, cs)
	us := &pb.UserStats{
		Session:    uint32(t.session),
		OnlineSecs: a.secsSince(t.joined),
		Registered: t.userID != model.NoUser,
	}
	if local {
		us.IdleSecs = a.secsSince(lastSpoke)
		us.Bandwidth = cs.BytesPerSec * 8
		us.Transport = t.transport
		us.FromServer = a.serverView(cs)
		if t.lastPing != nil {
			us.FromClient = cloneStatsPing(t.lastPing)
		}
	}
	if details {
		us.Fingerprint = string(t.fingerprint)
		if h := t.hello; h != nil {
			us.ClientName, us.ClientVersion, us.Os = h.ClientName, h.ClientVersion, h.Os
		}
		us.Address = addrBytes(t.addr)
	}
	k.reply(a, &pb.ServerMessage{Msg: &pb.ServerMessage_UserStats{UserStats: us}})
	return nil
}
