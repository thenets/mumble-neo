package state

// Wave 3 (stats agent) owns this file: helpers for Ping / UserStats.

import (
	"math"
	"net/netip"
	"time"

	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/pb"
	"google.golang.org/protobuf/proto"
)

// statsKey is the client.extra key holding *speechSample.
const statsKey = "stats.speech"

// speechSample tracks when a client last sent voice. The actor never sees
// voice frames, so it samples the session's datagram counter whenever it
// looks (Ping, UserStatsGet): a counter that moved since the previous look
// means the client spoke in between.
type speechSample struct {
	recv      uint32
	lastSpoke time.Time
}

// sampleSpeech updates and returns the time c last spoke (its join time if
// it never did).
func (a *Actor) sampleSpeech(c *client, cs ConnStats) time.Time {
	if c.extra == nil {
		c.extra = make(map[string]any)
	}
	s, _ := c.extra[statsKey].(*speechSample)
	if s == nil {
		s = &speechSample{recv: cs.DatagramsRecv, lastSpoke: c.joined}
		if cs.DatagramsRecv != 0 {
			s.lastSpoke = a.opts.Now()
		}
		c.extra[statsKey] = s
		return s.lastSpoke
	}
	if cs.DatagramsRecv != s.recv {
		s.recv, s.lastSpoke = cs.DatagramsRecv, a.opts.Now()
	}
	return s.lastSpoke
}

// serverView is the server's side of a session's datagram stats as a Pong
// (client_time_us left 0).
func (a *Actor) serverView(cs ConnStats) *pb.Pong {
	rtt := cs.RTT.Microseconds()
	rtt = max(0, min(rtt, math.MaxUint32))
	return &pb.Pong{
		ServerTimeUs: uint64(a.opts.Now().UnixMicro()),
		DgramRecv:    cs.DatagramsRecv,
		DgramLost:    cs.DatagramsLost,
		QuicRttUs:    uint32(rtt),
	}
}

// secsSince is whole seconds from t to now, clamped to uint32.
func (a *Actor) secsSince(t time.Time) uint32 {
	if t.IsZero() {
		return 0
	}
	s := int64(a.opts.Now().Sub(t) / time.Second)
	return uint32(max(0, min(s, math.MaxUint32)))
}

// addrBytes is a in 4-byte (IPv4, v4-mapped included) or 16-byte form; nil
// when unknown.
func addrBytes(a netip.Addr) []byte {
	if !a.IsValid() {
		return nil
	}
	if a = a.Unmap(); a.Is4() {
		b := a.As4()
		return b[:]
	}
	b := a.As16()
	return b[:]
}

// statsExtended reports whether viewer may see everything about target
// (client software, fingerprint, address): itself, or Ban / Register in root.
func (a *Actor) statsExtended(viewer, target *client) bool {
	return viewer == target ||
		a.has(viewer, model.RootChannel, model.PermBan) ||
		a.has(viewer, model.RootChannel, model.PermRegister)
}

// cloneStatsPing copies a Ping for keeping past the handler.
func cloneStatsPing(p *pb.Ping) *pb.Ping { return proto.Clone(p).(*pb.Ping) }
