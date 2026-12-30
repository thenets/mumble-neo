package state

import (
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/monitor"
	"github.com/thenets/mumble-neo/server/internal/pb"
)

// ServerStatusGet: admins only (Write in root), never a bridged session.

func TestServerStatusNeedsAdmin(t *testing.T) {
	h := newHarness(t, nil)
	_, user := h.join("user")
	m := aclDo(h, user, &pb.ServerStatusGet{})
	r := m.GetResult()
	if r == nil || r.Code != pb.Code_CODE_PERMISSION_DENIED || model.Perm(r.Permission) != model.PermWrite || r.ChannelId != uint32(model.RootChannel) {
		t.Fatalf("non-admin: %v", m)
	}
	if m.GetServerStatus() != nil {
		t.Fatal("non-admin got a status")
	}

	_, bridged := h.join("classic", func(j *Join) { j.Bridged = true })
	h.admin(bridged)
	if code := aclCode(h, bridged, &pb.ServerStatusGet{}); code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("bridged admin: %v", code)
	}

	_, admin := h.join("admin", withTransport(pb.SessionTransport_SESSION_TRANSPORT_RELAY))
	h.admin(admin)
	st := aclOK(h, admin, &pb.ServerStatusGet{}).GetServerStatus()
	if st == nil {
		t.Fatal("admin: no ServerStatus")
	}
	ov := st.Overview
	if ov.Users != 3 || ov.MaxUsers != h.cfg.MaxUsers || ov.Channels != 1 || ov.SessionsRelay != 1 || ov.Shares != 0 {
		t.Fatalf("overview %v", ov)
	}
	if st.NowMs != h.now.UnixMilli() {
		t.Fatalf("now %d", st.NowMs)
	}
}

func TestServerStatusSharesAndMonitor(t *testing.T) {
	h, _ := shareHarness(t, nil)
	mon := monitor.New(monitor.Options{Version: "v9", Now: func() time.Time { return h.now }})
	h.a.opts.Monitor = mon
	_, admin := h.join("admin", withTransport(pb.SessionTransport_SESSION_TRANSPORT_RELAY))
	h.admin(admin)
	_, alice := h.join("alice", capable(), withTransport(pb.SessionTransport_SESSION_TRANSPORT_QUIC))
	_, bob := h.join("bob", capable(), withTransport(pb.SessionTransport_SESSION_TRANSPORT_QUIC))
	id := startShare(h, alice)
	aclOK(h, bob, &pb.ScreenShareWatch{Session: uint32(alice.session), Watch: true})
	h.a.handle(&ShareKeyframe{Share: id, Layer: 0})
	h.a.handle(&ShareKeyframe{Share: id, Layer: 0})
	h.a.afterDrain()

	// The monitor knows alice's traffic; the actor adds her name.
	ctr := &monitor.Counters{}
	mon.Register(uint32(alice.session), ctr, pb.SessionTransport_SESSION_TRANSPORT_QUIC)
	mon.Register(999, &monitor.Counters{}, pb.SessionTransport_SESSION_TRANSPORT_CLASSIC) // left since
	mon.Sample()
	ctr.Out(monitor.KindShareVideo, 5000)
	h.now = h.now.Add(monitor.Interval)
	mon.Sample()

	st := aclOK(h, admin, &pb.ServerStatusGet{}).GetServerStatus()
	if st.Version != "v9" || st.Load == nil || st.Relay == nil {
		t.Fatalf("monitor parts missing: %v", st)
	}
	if len(st.Network.Sessions) != 1 || st.Network.Sessions[0].Name != "alice" || st.Network.Sessions[0].ShareOutRate != 5000 {
		t.Fatalf("sessions %v", st.Network.Sessions)
	}
	// The sample still lists 999 and is missing two live sessions.
	if ov := st.Overview; ov.Users != 3 || ov.SessionsQuic != 2 || ov.SessionsRelay != 1 || ov.SessionsClassic != 0 {
		t.Fatalf("live session counts: %v", ov)
	}
	if st.Overview.Shares != 1 || st.Overview.ShareViewers != 1 || len(st.Shares) != 1 {
		t.Fatalf("overview %v shares %d", st.Overview, len(st.Shares))
	}
	s := st.Shares[0]
	if s.ShareId != id || s.SharerName != "alice" || s.Width != 1280 || s.Height != 720 || s.KeyframeRequests != 2 || len(s.Layers) == 0 {
		t.Fatalf("share %v", s)
	}
	if len(s.Viewers) != 1 || s.Viewers[0].Name != "bob" || s.Viewers[0].Session != uint32(bob.session) {
		t.Fatalf("viewers %v", s.Viewers)
	}

	// The share ends: it leaves the status and its counters are dropped.
	aclOK(h, alice, &pb.ScreenShareStop{})
	if st := aclOK(h, admin, &pb.ServerStatusGet{}).GetServerStatus(); len(st.Shares) != 0 || len(h.a.shareStats) != 0 {
		t.Fatalf("after stop: %d shares, %d stats", len(st.Shares), len(h.a.shareStats))
	}
}
