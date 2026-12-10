package session_test

import (
	"net/netip"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/identity"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/session"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// TestKickBanOverQUIC: an -admin-fingerprints superuser bans a user; everyone
// sees UserRemoved, the victim's session closes with 202, the key and the
// address are refused on reconnect, and BanListSet both lifts the address
// ban and removes a newly banned online user.
func TestKickBanOverQUIC(t *testing.T) {
	t.Parallel()
	adminKey, err := identity.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	spki, err := identity.MarshalPublicKey(&adminKey.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	s := startServer(t, func(c *config.Config, _ *session.Options) {
		c.AdminFingerprints = []string{string(identity.Fingerprint(spki))}
	})
	ao := s.opts("admin", 1)
	ao.Key = adminKey
	admin := neoclient.Join(t, s.url, ao)
	vo := s.opts("victim", 2)
	vo.AllowViolations = true
	victim := neoclient.Join(t, s.url, vo)
	wo := s.opts("watcher", 3)
	wo.AllowViolations = true
	watcher := neoclient.Join(t, s.url, wo)
	if _, err := watcher.WaitUser("victim", 5*time.Second); err != nil {
		t.Fatal(err)
	}

	// A plain user may not kick.
	if _, err := watcher.Request(ctxT(t), &pb.Kick{Session: victim.Session()}); neoclient.CodeOf(err) != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("unprivileged kick: %v", err)
	}
	// Nor kick the superuser.
	if _, err := watcher.Request(ctxT(t), &pb.Kick{Session: admin.Session()}); neoclient.CodeOf(err) != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("unprivileged kick of admin: %v", err)
	}

	before := time.Now().Unix()
	if _, err := neoclient.Call[*pb.Result](ctxT(t), admin, &pb.Kick{
		Session: victim.Session(), Reason: "spam", Ban: true, BanDurationS: 3600,
	}); err != nil {
		t.Fatal(err)
	}
	vs, as := victim.Session(), admin.Session()
	for _, c := range []*neoclient.Client{admin, watcher} {
		neoclient.Await(t, c, 5*time.Second, func(ur *pb.UserRemoved) bool {
			return ur.Session == vs && ur.Reason == pb.RemoveReason_REMOVE_REASON_BANNED &&
				ur.Actor == as && ur.Message == "spam"
		})
	}
	ce, err := victim.AwaitClose(5 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if ce.Code != wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_BANNED) || ce.Message != "spam" {
		t.Fatalf("victim closed with %v %q", ce.Code, ce.Message)
	}

	// Same key: refused with the expiry.
	vo.Key = victim.Key()
	rj := neoclient.JoinRejected(t, s.url, vo)
	if rj.Reason != pb.RejectReason_REJECT_REASON_BANNED || rj.Reject == nil ||
		rj.Reject.BanExpiresUnix < before+3600 || rj.Reject.BanExpiresUnix > time.Now().Unix()+3600 {
		t.Fatalf("by key: %+v", rj)
	}
	// Fresh key from the same address: refused too.
	if rj := neoclient.JoinRejected(t, s.url, s.opts("sock", 4)); rj.Reason != pb.RejectReason_REJECT_REASON_BANNED {
		t.Fatalf("by address: %+v", rj)
	}

	bl, err := neoclient.Call[*pb.BanList](ctxT(t), admin, &pb.BanListGet{})
	if err != nil {
		t.Fatal(err)
	}
	if len(bl.Bans) != 1 || bl.Bans[0].Fingerprint != string(victim.Fingerprint()) || bl.Bans[0].MaskBits != 32 ||
		netip.AddrFrom4([4]byte(bl.Bans[0].Address)) != netip.MustParseAddr("127.0.0.1") {
		t.Fatalf("ban list %+v", bl)
	}

	// Replace the list: keep the victim's key ban, drop the address ban, ban
	// the watcher's key (it is online and goes now).
	if _, err := neoclient.Call[*pb.Result](ctxT(t), admin, &pb.BanListSet{Bans: []*pb.Ban{
		{Fingerprint: string(victim.Fingerprint()), Reason: "spam"},
		{Fingerprint: string(watcher.Fingerprint()), Reason: "lurking"},
	}}); err != nil {
		t.Fatal(err)
	}
	ce, err = watcher.AwaitClose(5 * time.Second)
	if err != nil || ce.Code != wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_BANNED) || ce.Message != "lurking" {
		t.Fatalf("watcher close %+v %v", ce, err)
	}
	if rj := neoclient.JoinRejected(t, s.url, vo); rj.Reason != pb.RejectReason_REJECT_REASON_BANNED || rj.Reject.GetBanExpiresUnix() != 0 {
		t.Fatalf("permanent key ban: %+v", rj)
	}
	neoclient.Join(t, s.url, s.opts("newcomer", 5))
	if admin.CloseErr() != nil {
		t.Fatalf("admin closed: %v", admin.CloseErr())
	}
}
