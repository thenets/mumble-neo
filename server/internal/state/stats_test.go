package state

import (
	"bytes"
	"strings"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// statsConn is a tconn whose transport counters the test controls.
type statsConn struct {
	*tconn
	stats ConnStats
}

func (c *statsConn) Stats() ConnStats { return c.stats }

// withStats swaps c's Conn for one reporting cs (returns it for updates).
func withStats(c *client, cs ConnStats) *statsConn {
	sc := &statsConn{tconn: tconnOf(c), stats: cs}
	c.conn = sc
	return sc
}

func tconnOf(c *client) *tconn {
	switch v := c.conn.(type) {
	case *tconn:
		return v
	case *statsConn:
		return v.tconn
	}
	panic("tconnOf: unexpected conn")
}

// send runs one ClientMessage from c and returns the reply with its req.
func (h *harness) send(c *client, m *pb.ClientMessage) *pb.ServerMessage {
	h.t.Helper()
	h.req++
	m.Req = h.req
	conn := tconnOf(c)
	mark := conn.mark()
	h.a.handle(&Request{Session: c.session, Msg: m})
	h.a.afterDrain()
	for _, r := range conn.since(mark) {
		if r.Req == m.Req {
			return r
		}
	}
	h.t.Fatalf("no reply to req %d", m.Req)
	return nil
}

func (h *harness) ping(c *client, p *pb.Ping) *pb.Pong {
	h.t.Helper()
	r := h.send(c, &pb.ClientMessage{Msg: &pb.ClientMessage_Ping{Ping: p}})
	if r.GetPong() == nil {
		h.t.Fatalf("ping: got %v", r)
	}
	return r.GetPong()
}

func (h *harness) stats(c *client, g *pb.UserStatsGet) *pb.ServerMessage {
	h.t.Helper()
	return h.send(c, &pb.ClientMessage{Msg: &pb.ClientMessage_UserStatsGet{UserStatsGet: g}})
}

func (h *harness) plugin(c *client, p *pb.PluginDataSend) *pb.ServerMessage {
	h.t.Helper()
	return h.send(c, &pb.ClientMessage{Msg: &pb.ClientMessage_PluginData{PluginData: p}})
}

func withHello(name, version, os string) joinOpt {
	return func(j *Join) { j.Hello.ClientName, j.Hello.ClientVersion, j.Hello.Os = name, version, os }
}

func TestPingPong(t *testing.T) {
	h := newHarness(t, nil)
	_, c := h.join("alice")
	withStats(c, ConnStats{DatagramsRecv: 42, DatagramsLost: 3, RTT: 12345 * time.Microsecond})

	in := &pb.Ping{ClientTimeUs: 987654321, DgramRecv: 10, DgramLost: 1, RttMs: 15.5}
	p := h.ping(c, in)
	if p.ClientTimeUs != 987654321 || p.ServerTimeUs != uint64(h.now.UnixMicro()) {
		t.Fatalf("times: %v", p)
	}
	if p.DgramRecv != 42 || p.DgramLost != 3 || p.QuicRttUs != 12345 {
		t.Fatalf("counters: %v", p)
	}
	if c.lastPing == nil || c.lastPing.RttMs != 15.5 || c.lastPing == in {
		t.Fatalf("lastPing not stored as a copy: %v", c.lastPing)
	}
	// Ping is not a state message.
	if r := h.send(c, &pb.ClientMessage{Msg: &pb.ClientMessage_Ping{Ping: &pb.Ping{}}}); r.StateVersion != 0 {
		t.Fatalf("pong state_version %d", r.StateVersion)
	}
}

func TestUserStatsSelf(t *testing.T) {
	h := newHarness(t, nil)
	_, c := h.join("alice", withHello("neo-web", "1.2.3", "Firefox"), withAddr("::ffff:198.51.100.7"))
	sc := withStats(c, ConnStats{DatagramsRecv: 5, RTT: 20 * time.Millisecond, BytesPerSec: 5000})
	h.ping(c, &pb.Ping{ClientTimeUs: 1, DgramRecv: 7, DgramLost: 2})

	h.now = h.now.Add(90 * time.Second)
	sc.stats.DatagramsRecv = 6 // spoke since the last look
	us := h.stats(c, &pb.UserStatsGet{}).GetUserStats()
	if us == nil {
		t.Fatal("no UserStats")
	}
	if us.Session != uint32(c.session) || us.OnlineSecs != 90 || us.IdleSecs != 0 {
		t.Fatalf("basic: %v", us)
	}
	if us.Fingerprint != string(c.fingerprint) || us.ClientName != "neo-web" || us.ClientVersion != "1.2.3" || us.Os != "Firefox" {
		t.Fatalf("details: %v", us)
	}
	if !bytes.Equal(us.Address, []byte{198, 51, 100, 7}) {
		t.Fatalf("address %v", us.Address)
	}
	if us.Bandwidth != 40000 {
		t.Fatalf("bandwidth %d", us.Bandwidth)
	}
	if us.FromClient.GetDgramRecv() != 7 || us.FromClient.GetDgramLost() != 2 {
		t.Fatalf("from_client %v", us.FromClient)
	}
	if us.FromServer.GetDgramRecv() != 6 || us.FromServer.GetQuicRttUs() != 20000 {
		t.Fatalf("from_server %v", us.FromServer)
	}
	if us.Registered {
		t.Fatal("unregistered user reported registered")
	}

	// Idle grows while the counter stands still.
	h.now = h.now.Add(30 * time.Second)
	if us := h.stats(c, &pb.UserStatsGet{Session: uint32(c.session)}).GetUserStats(); us.IdleSecs != 30 || us.OnlineSecs != 120 {
		t.Fatalf("idle %d online %d", us.IdleSecs, us.OnlineSecs)
	}

	// stats_only drops details, keeps counters.
	us = h.stats(c, &pb.UserStatsGet{StatsOnly: true}).GetUserStats()
	if us.Fingerprint != "" || us.ClientName != "" || us.Address != nil || us.FromServer == nil {
		t.Fatalf("stats_only: %v", us)
	}
}

func TestUserStatsVisibility(t *testing.T) {
	h := newHarness(t, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	_, alice := h.join("alice", withHello("neo-web", "1", "Linux"))
	_, bob := h.join("bob")
	withStats(alice, ConnStats{DatagramsRecv: 9, BytesPerSec: 100})
	h.ping(alice, &pb.Ping{DgramRecv: 3})

	// Same channel, no Ban/Register: link stats, no details.
	us := h.stats(bob, &pb.UserStatsGet{Session: uint32(alice.session)}).GetUserStats()
	if us == nil {
		t.Fatal("no UserStats")
	}
	if us.Fingerprint != "" || us.ClientName != "" || us.Os != "" || us.Address != nil {
		t.Fatalf("details leaked to a peer: %v", us)
	}
	if us.FromServer.GetDgramRecv() != 9 || us.FromClient.GetDgramRecv() != 3 || us.Bandwidth != 800 {
		t.Fatalf("peer in same channel should see link stats: %v", us)
	}

	// Different channel: no link stats either.
	ch := h.newChannel(admin, model.RootChannel, "away")
	h.a.moveUser(bob, ch, 0)
	h.a.afterDrain()
	us = h.stats(bob, &pb.UserStatsGet{Session: uint32(alice.session)}).GetUserStats()
	if us.FromServer != nil || us.FromClient != nil || us.Bandwidth != 0 || us.IdleSecs != 0 || us.Fingerprint != "" {
		t.Fatalf("other channel: %v", us)
	}

	// Admin (Ban + Register in root) sees everything, from anywhere.
	h.a.moveUser(admin, ch, 0)
	h.a.afterDrain()
	us = h.stats(admin, &pb.UserStatsGet{Session: uint32(alice.session)}).GetUserStats()
	if us.Fingerprint != string(alice.fingerprint) || us.ClientName != "neo-web" || len(us.Address) != 4 || us.FromServer == nil {
		t.Fatalf("admin view: %v", us)
	}

	// Register in root alone is enough for details.
	h.a.chans[model.RootChannel].acl.Entries = append(h.a.chans[model.RootChannel].acl.Entries,
		model.ACLEntry{ApplyHere: true, ApplySubs: true, Group: "$" + string(bob.fingerprint), Grant: model.PermRegister})
	h.a.aclChanged()
	h.a.afterDrain()
	us = h.stats(bob, &pb.UserStatsGet{Session: uint32(alice.session)}).GetUserStats()
	if us.Fingerprint != string(alice.fingerprint) || len(us.Address) != 4 {
		t.Fatalf("Register holder view: %v", us)
	}

	// Without Enter in the target's channel a plain user is denied.
	h.a.moveUser(alice, ch, 0)
	h.a.moveUser(bob, model.RootChannel, 0)
	_, carol := h.join("carol")
	h.a.chans[ch].acl.Entries = append(h.a.chans[ch].acl.Entries,
		model.ACLEntry{ApplyHere: true, Group: "$" + string(carol.fingerprint), Deny: model.PermEnter})
	h.a.aclChanged()
	h.a.afterDrain()
	r := h.stats(carol, &pb.UserStatsGet{Session: uint32(alice.session)}).GetResult()
	if r.GetCode() != pb.Code_CODE_PERMISSION_DENIED || model.Perm(r.Permission) != model.PermEnter || r.ChannelId != uint32(ch) {
		t.Fatalf("want Enter denial, got %v", r)
	}
	// ...but may always inspect itself.
	if h.stats(carol, &pb.UserStatsGet{}).GetUserStats() == nil {
		t.Fatal("self stats denied")
	}

	// Unknown session.
	if r := h.stats(bob, &pb.UserStatsGet{Session: 9999}).GetResult(); r.GetCode() != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("unknown session: %v", r)
	}
}

func pluginMsgs(c *client) []*pb.ServerMessage {
	var out []*pb.ServerMessage
	for _, m := range tconnOf(c).all() {
		if m.GetPluginData() != nil {
			out = append(out, m)
		}
	}
	return out
}

func TestPluginData(t *testing.T) {
	h := newHarness(t, nil)
	_, alice := h.join("alice")
	_, bob := h.join("bob")
	_, carol := h.join("carol")
	_, dave := h.join("dave")

	r := h.plugin(alice, &pb.PluginDataSend{
		Receivers: []uint32{uint32(bob.session), uint32(bob.session), uint32(carol.session), uint32(alice.session), 9999},
		DataId:    "game.pos", Data: []byte{1, 2, 3},
	})
	if r.GetResult().GetCode() != pb.Code_CODE_OK {
		t.Fatalf("send: %v", r)
	}
	for _, c := range []*client{bob, carol} {
		got := pluginMsgs(c)
		if len(got) != 1 {
			t.Fatalf("%s got %d PluginData", c.name, len(got))
		}
		pd := got[0].GetPluginData()
		if pd.Sender != uint32(alice.session) || pd.DataId != "game.pos" || !bytes.Equal(pd.Data, []byte{1, 2, 3}) {
			t.Fatalf("%s got %v", c.name, pd)
		}
		if got[0].StateVersion != 0 || got[0].Req != 0 {
			t.Fatalf("PluginData envelope %v", got[0])
		}
	}
	if n := len(pluginMsgs(alice)); n != 0 {
		t.Fatalf("echoed to sender %d times", n)
	}
	if n := len(pluginMsgs(dave)); n != 0 {
		t.Fatalf("non-receiver got %d", n)
	}

	// Limits.
	for name, p := range map[string]*pb.PluginDataSend{
		"no id":     {Receivers: []uint32{uint32(bob.session)}, Data: []byte{1}},
		"long id":   {Receivers: []uint32{uint32(bob.session)}, DataId: strings.Repeat("x", 101), Data: []byte{1}},
		"long data": {Receivers: []uint32{uint32(bob.session)}, DataId: "x", Data: make([]byte, 1001)},
		"receivers": {Receivers: make([]uint32, 4+21), DataId: "x"},
	} {
		if c := h.plugin(alice, p).GetResult().GetCode(); c != pb.Code_CODE_INVALID_ARGUMENT {
			t.Errorf("%s: code %v", name, c)
		}
	}
	// Exactly at the limits is fine.
	ok := &pb.PluginDataSend{Receivers: []uint32{uint32(bob.session)}, DataId: strings.Repeat("x", 100), Data: make([]byte, 1000)}
	if c := h.plugin(alice, ok).GetResult().GetCode(); c != pb.Code_CODE_OK {
		t.Fatalf("at limits: %v", c)
	}
	if n := len(pluginMsgs(bob)); n != 2 {
		t.Fatalf("bob has %d PluginData, want 2", n)
	}
}
