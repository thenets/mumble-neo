package state

import (
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store/memstore"
	"google.golang.org/protobuf/proto"
)

// What Administration > Overview and Bans show: each session's transport in
// UserStats, and who made each ban.

func withTransport(tr pb.SessionTransport) joinOpt {
	return func(j *Join) { j.Transport = tr }
}

func TestUserStatsTransport(t *testing.T) {
	h := newHarness(t, nil)
	_, admin := h.join("admin", withTransport(pb.SessionTransport_SESSION_TRANSPORT_QUIC))
	h.admin(admin)
	_, relay := h.join("relay", withTransport(pb.SessionTransport_SESSION_TRANSPORT_RELAY))
	_, classic := h.join("classic", withTransport(pb.SessionTransport_SESSION_TRANSPORT_CLASSIC))
	_, old := h.join("plain")

	for _, tc := range []struct {
		c    *client
		want pb.SessionTransport
	}{
		{admin, pb.SessionTransport_SESSION_TRANSPORT_QUIC},
		{relay, pb.SessionTransport_SESSION_TRANSPORT_RELAY},
		{classic, pb.SessionTransport_SESSION_TRANSPORT_CLASSIC},
		{old, pb.SessionTransport_SESSION_TRANSPORT_UNSPECIFIED},
	} {
		us := h.stats(admin, &pb.UserStatsGet{Session: uint32(tc.c.session), StatsOnly: true}).GetUserStats()
		if us == nil || us.Transport != tc.want {
			t.Errorf("%s: transport %v, want %v", tc.c.name, us.GetTransport(), tc.want)
		}
	}
}

func TestUserStatsTransportNeedsLinkStats(t *testing.T) {
	h := newHarness(t, nil)
	_, a := h.join("a")
	_, b := h.join("b", withTransport(pb.SessionTransport_SESSION_TRANSPORT_RELAY))
	// Same channel: link stats, transport included.
	if us := h.stats(a, &pb.UserStatsGet{Session: uint32(b.session)}).GetUserStats(); us.GetTransport() != pb.SessionTransport_SESSION_TRANSPORT_RELAY {
		t.Fatalf("same channel: %v", us)
	}
	// Elsewhere, without extended rights: none.
	h.admin(b)
	elsewhere := h.newChannel(b, model.RootChannel, "Elsewhere")
	h.mustOK(b, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(elsewhere))})
	if us := h.stats(a, &pb.UserStatsGet{Session: uint32(b.session)}).GetUserStats(); us.GetTransport() != pb.SessionTransport_SESSION_TRANSPORT_UNSPECIFIED {
		t.Fatalf("other channel: %v", us)
	}
}

func TestKickBanRecordsWhoBanned(t *testing.T) {
	st := memstore.New()
	h := newHarnessStore(t, st, nil)
	_, mod := h.join("mod")
	h.admin(mod)
	_, victim := h.join("victim", withAddr("198.51.100.7"))
	if code := h.kick(mod, &pb.Kick{Session: uint32(victim.session), Ban: true}); code != pb.Code_CODE_OK {
		t.Fatalf("ban: %v", code)
	}
	stored, _ := st.Bans(ctxT(t))
	if len(stored) != 1 || stored[0].BannedBy != "mod" {
		t.Fatalf("stored %+v", stored)
	}
	bl, _ := h.banList(mod)
	if len(bl.GetBans()) != 1 || bl.Bans[0].BannedBy != "mod" {
		t.Fatalf("ban list %+v", bl)
	}
}

func TestBanListSetCreditsNewBansKeepsOld(t *testing.T) {
	st := memstore.New()
	start := time.Unix(1_700_000_000, 0)
	// An older ban without an author, and one by "alice".
	if err := st.SetBans(ctxT(t), []model.Ban{
		{Fingerprint: fpOf("old"), Start: start},
		{Fingerprint: fpOf("eve"), Start: start, BannedBy: "alice"},
	}); err != nil {
		t.Fatal(err)
	}
	h := newHarnessStore(t, st, nil)
	_, mod := h.join("mod")
	h.admin(mod)

	bl, _ := h.banList(mod)
	if len(bl.GetBans()) != 2 || bl.Bans[0].BannedBy != "" || bl.Bans[1].BannedBy != "alice" {
		t.Fatalf("loaded %+v", bl)
	}
	// The client edits the reasons, tries to rewrite the author, and adds one.
	bl.Bans[0].Reason = "edited"
	bl.Bans[1].BannedBy = "forged"
	bans := append(bl.Bans, &pb.Ban{Address: []byte{192, 0, 2, 9}, BannedBy: "forged"})
	if r := h.setBanList(mod, bans...); r.GetCode() != pb.Code_CODE_OK {
		t.Fatalf("set: %v", r)
	}
	stored, _ := st.Bans(ctxT(t))
	if len(stored) != 3 || stored[0].BannedBy != "" || stored[0].Reason != "edited" || stored[1].BannedBy != "alice" || stored[2].BannedBy != "mod" {
		t.Fatalf("stored %+v", stored)
	}
}
