package state

import (
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store/memstore"
	"github.com/thenets/mumble-neo/server/internal/wire"
)

// banDo sends a moderation request (not covered by the shared wrap) from c
// and returns its reply.
func (h *harness) banDo(c *client, m *pb.ClientMessage) *pb.ServerMessage {
	h.t.Helper()
	h.req++
	m.Req = h.req
	conn := c.conn.(*tconn)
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

func (h *harness) kick(c *client, k *pb.Kick) pb.Code {
	h.t.Helper()
	return h.banDo(c, &pb.ClientMessage{Msg: &pb.ClientMessage_Kick{Kick: k}}).GetResult().GetCode()
}

func (h *harness) banList(c *client) (*pb.BanList, pb.Code) {
	h.t.Helper()
	r := h.banDo(c, &pb.ClientMessage{Msg: &pb.ClientMessage_BanListGet{BanListGet: &pb.BanListGet{}}})
	return r.GetBanList(), r.GetResult().GetCode()
}

func (h *harness) setBanList(c *client, bans ...*pb.Ban) *pb.Result {
	h.t.Helper()
	r := h.banDo(c, &pb.ClientMessage{Msg: &pb.ClientMessage_BanListSet{BanListSet: &pb.BanListSet{Bans: bans}}})
	return r.GetResult()
}

// grant gives everyone perm in root through the ACL.
func (h *harness) grantRoot(perm model.Perm) {
	h.t.Helper()
	ch := h.a.chans[model.RootChannel]
	acl := ch.acl
	acl.Entries = append(acl.Entries, model.ACLEntry{Group: "all", ApplyHere: true, ApplySubs: true, Grant: perm})
	ch.acl = acl
	h.a.aclChanged()
}

func removedOf(msgs []*pb.ServerMessage, s model.SessionID) *pb.UserRemoved {
	for _, m := range msgs {
		if ur := m.GetUserRemoved(); ur != nil && ur.Session == uint32(s) {
			return ur
		}
	}
	return nil
}

func TestKickRemovesForEveryone(t *testing.T) {
	h := newHarness(t, nil)
	_, mod := h.join("mod")
	h.admin(mod)
	vconn, victim := h.join("victim")
	wconn, _ := h.join("watcher")
	mconn := mod.conn.(*tconn)
	marks := []int{mconn.mark(), vconn.mark(), wconn.mark()}

	if code := h.kick(mod, &pb.Kick{Session: uint32(victim.session), Reason: "be nice"}); code != pb.Code_CODE_OK {
		t.Fatalf("kick: %v", code)
	}
	for i, conn := range []*tconn{mconn, vconn, wconn} {
		ur := removedOf(conn.since(marks[i]), victim.session)
		if ur == nil || ur.Reason != pb.RemoveReason_REMOVE_REASON_KICKED || ur.Actor != uint32(mod.session) || ur.Message != "be nice" {
			t.Fatalf("conn %d: UserRemoved %+v", i, ur)
		}
	}
	if vconn.closed != wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_KICKED) || vconn.closed != 201 || vconn.reason != "be nice" {
		t.Fatalf("close %v %q", vconn.closed, vconn.reason)
	}
	if _, ok := h.a.clients[victim.session]; ok {
		t.Fatal("victim still online")
	}
	if len(h.a.bans) != 0 {
		t.Fatal("plain kick added a ban")
	}
	// A plain kick does not keep them out.
	h.join("victim")
}

func TestKickPermissions(t *testing.T) {
	h := newHarness(t, nil)
	_, bob := h.join("bob")
	vconn, victim := h.join("victim")

	if code := h.kick(bob, &pb.Kick{Session: uint32(victim.session)}); code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("kick without Kick: %v", code)
	}
	r := h.banDo(bob, &pb.ClientMessage{Msg: &pb.ClientMessage_Kick{Kick: &pb.Kick{Session: uint32(victim.session), Ban: true}}}).GetResult()
	if r.GetCode() != pb.Code_CODE_PERMISSION_DENIED || model.Perm(r.GetPermission()) != model.PermBan {
		t.Fatalf("ban without Ban: %v", r)
	}
	if code := h.kick(bob, &pb.Kick{Session: 9999}); code != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("unknown session: %v", code)
	}
	if _, code := h.banList(bob); code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("BanListGet: %v", code)
	}
	if r := h.setBanList(bob); r.GetCode() != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("BanListSet: %v", r)
	}

	// Kick alone does not allow banning.
	h.grantRoot(model.PermKick)
	if code := h.kick(bob, &pb.Kick{Session: uint32(victim.session), Ban: true}); code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("ban with Kick only: %v", code)
	}
	if vconn.isShut {
		t.Fatal("denied request closed the victim")
	}
	h.kick(bob, &pb.Kick{Session: uint32(victim.session)})
	if !vconn.isShut {
		t.Fatal("kick with Kick did not remove")
	}
}

func TestBanPermAllowsPlainKick(t *testing.T) {
	h := newHarness(t, nil)
	_, bob := h.join("bob")
	vconn, victim := h.join("victim")
	h.grantRoot(model.PermBan)
	if code := h.kick(bob, &pb.Kick{Session: uint32(victim.session)}); code != pb.Code_CODE_OK || !vconn.isShut {
		t.Fatalf("kick with Ban: %v", code)
	}
}

func TestKickSuperuserProtected(t *testing.T) {
	h := newHarness(t, nil)
	_, bob := h.join("bob")
	sconn, super := h.join("super")
	h.admin(super)
	h.grantRoot(model.PermKick | model.PermBan)
	r := h.banDo(bob, &pb.ClientMessage{Msg: &pb.ClientMessage_Kick{Kick: &pb.Kick{Session: uint32(super.session), Ban: true}}}).GetResult()
	if r.GetCode() != pb.Code_CODE_ADMIN_PROTECTED || sconn.isShut || len(h.a.bans) != 0 {
		t.Fatalf("protected: %v shut=%v bans=%d", r, sconn.isShut, len(h.a.bans))
	}
	// Another superuser may.
	_, other := h.join("other")
	h.admin(other)
	if code := h.kick(other, &pb.Kick{Session: uint32(super.session)}); code != pb.Code_CODE_OK || !sconn.isShut {
		t.Fatalf("superuser kick: %v", code)
	}
}

func TestKickSelf(t *testing.T) {
	h := newHarness(t, nil)
	conn, mod := h.join("mod")
	h.admin(mod)
	h.kick(mod, &pb.Kick{Reason: "bye"})
	if conn.closed != wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_KICKED) {
		t.Fatalf("self kick close %v", conn.closed)
	}
}

func TestKickBanBlocksByKeyAndAddress(t *testing.T) {
	st := memstore.New()
	h := newHarnessStore(t, st, nil)
	_, mod := h.join("mod")
	h.admin(mod)
	wconn, _ := h.join("watcher")
	vconn, victim := h.join("victim", withAddr("::ffff:198.51.100.7"))
	mark := wconn.mark()

	if code := h.kick(mod, &pb.Kick{Session: uint32(victim.session), Reason: "spam", Ban: true, BanDurationS: 3600}); code != pb.Code_CODE_OK {
		t.Fatalf("ban: %v", code)
	}
	ur := removedOf(wconn.since(mark), victim.session)
	if ur == nil || ur.Reason != pb.RemoveReason_REMOVE_REASON_BANNED || ur.Actor != uint32(mod.session) || ur.Message != "spam" {
		t.Fatalf("UserRemoved %+v", ur)
	}
	if vconn.closed != 202 {
		t.Fatalf("close %v", vconn.closed)
	}

	// Stored: one entry, fingerprint + /32 IPv4.
	stored, err := st.Bans(ctxT(t))
	if err != nil || len(stored) != 1 {
		t.Fatalf("stored bans %v %v", stored, err)
	}
	b := stored[0]
	if b.Fingerprint != fpOf("victim") || b.Address != netip.MustParsePrefix("198.51.100.7/32") ||
		b.Duration != time.Hour || b.Name != "victim" || b.Reason != "spam" || !b.Start.Equal(h.now) {
		t.Fatalf("ban %+v", b)
	}

	expires := h.now.Add(time.Hour).Unix()
	// Same key, other address.
	if res, _ := h.tryJoin("victim", withAddr("203.0.113.1")); res.Reject == nil ||
		res.Reject.Reason != pb.RejectReason_REJECT_REASON_BANNED || res.Reject.BanExpiresUnix != expires {
		t.Fatalf("by key: %+v", res)
	}
	// New key, same address (plain IPv4 this time).
	if res, _ := h.tryJoin("sock", withAddr("198.51.100.7")); res.Reject == nil || res.Reject.Reason != pb.RejectReason_REJECT_REASON_BANNED {
		t.Fatalf("by address: %+v", res)
	}
	// Neighbouring address with a new key is fine.
	h.join("neighbour", withAddr("198.51.100.8"))

	// BanList shows it in 4-byte form.
	bl, _ := h.banList(mod)
	if len(bl.GetBans()) != 1 || len(bl.Bans[0].Address) != 4 || bl.Bans[0].MaskBits != 32 ||
		bl.Bans[0].DurationS != 3600 || bl.Bans[0].StartUnix != h.now.Unix() || bl.Bans[0].Fingerprint != string(fpOf("victim")) {
		t.Fatalf("ban list %+v", bl)
	}

	// Expiry lets them back.
	h.now = h.now.Add(time.Hour)
	h.join("victim", withAddr("198.51.100.7"))
}

func TestKickBanIPv6(t *testing.T) {
	h := newHarness(t, nil)
	_, mod := h.join("mod")
	h.admin(mod)
	_, victim := h.join("victim", withAddr("2001:db8::5"))
	h.kick(mod, &pb.Kick{Session: uint32(victim.session), Ban: true})
	if h.a.bans[0].Address != netip.MustParsePrefix("2001:db8::5/128") || h.a.bans[0].Duration != 0 {
		t.Fatalf("ban %+v", h.a.bans[0])
	}
	if res, _ := h.tryJoin("x", withAddr("2001:db8::5")); res.Reject == nil || res.Reject.BanExpiresUnix != 0 {
		t.Fatalf("permanent v6 ban: %+v", res)
	}
	h.now = h.now.Add(10 * 365 * 24 * time.Hour)
	if res, _ := h.tryJoin("x", withAddr("2001:db8::5")); res.Reject == nil {
		t.Fatal("permanent ban expired")
	}
}

func TestBansPersistAcrossRestart(t *testing.T) {
	st := memstore.New()
	h := newHarnessStore(t, st, nil)
	_, mod := h.join("mod")
	h.admin(mod)
	_, victim := h.join("victim", withAddr("10.0.0.9"))
	h.kick(mod, &pb.Kick{Session: uint32(victim.session), Ban: true})

	h2 := newHarnessStore(t, st, nil)
	h2.now = h.now
	if res, _ := h2.tryJoin("victim", withAddr("10.9.9.9")); res.Reject == nil || res.Reject.Reason != pb.RejectReason_REJECT_REASON_BANNED {
		t.Fatalf("after restart by key: %+v", res)
	}
	if res, _ := h2.tryJoin("other", withAddr("10.0.0.9")); res.Reject == nil {
		t.Fatalf("after restart by address: %+v", res)
	}
}

func TestBanListSetValidation(t *testing.T) {
	h := newHarness(t, nil)
	_, mod := h.join("mod")
	h.admin(mod)
	h.setBanList(mod, &pb.Ban{Fingerprint: string(fpOf("keep"))})
	bad := []*pb.Ban{
		{},                         // nothing to match
		{Address: []byte{1, 2, 3}}, // bad length
		{Address: []byte{10, 0, 0, 0}, MaskBits: 33},
		{Address: make([]byte, 16), MaskBits: 129},
		{MaskBits: 24},       // mask without address
		{Fingerprint: "abc"}, // short
		{Fingerprint: strings.Repeat("g", 64)},
	}
	for i, b := range bad {
		if r := h.setBanList(mod, &pb.Ban{Fingerprint: string(fpOf("ok"))}, b); r.GetCode() != pb.Code_CODE_INVALID_ARGUMENT {
			t.Errorf("bad %d: %v", i, r)
		}
	}
	// Nothing changed (all or nothing).
	if len(h.a.bans) != 1 || h.a.bans[0].Fingerprint != fpOf("keep") {
		t.Fatalf("bans after rejects %+v", h.a.bans)
	}
}

func TestBanListSetRoundTripAndNormalisation(t *testing.T) {
	st := memstore.New()
	h := newHarnessStore(t, st, nil)
	_, mod := h.join("mod")
	h.admin(mod)
	mapped := netip.MustParseAddr("::ffff:172.16.5.0").AsSlice()
	upper := strings.ToUpper(string(fpOf("eve")))
	r := h.setBanList(mod,
		&pb.Ban{Address: mapped, MaskBits: 120, Reason: "net", DurationS: 60, StartUnix: h.now.Unix() - 30},
		&pb.Ban{Address: []byte{192, 0, 2, 77}, Name: "host"}, // mask 0 = single host
		&pb.Ban{Fingerprint: upper, Reason: "key"},
		&pb.Ban{Address: netip.MustParseAddr("2001:db8:1::").AsSlice(), MaskBits: 48},
	)
	if r.GetCode() != pb.Code_CODE_OK {
		t.Fatalf("set: %v", r)
	}
	want := []netip.Prefix{netip.MustParsePrefix("172.16.5.0/24"), netip.MustParsePrefix("192.0.2.77/32"), {}, netip.MustParsePrefix("2001:db8:1::/48")}
	stored, _ := st.Bans(ctxT(t))
	for i, b := range h.a.bans {
		if b.Address != want[i] || stored[i].Address != want[i] {
			t.Fatalf("ban %d: mem %v store %v want %v", i, b.Address, stored[i].Address, want[i])
		}
	}
	if h.a.bans[2].Fingerprint != fpOf("eve") || !h.a.bans[1].Start.Equal(h.now) {
		t.Fatalf("normalisation %+v", h.a.bans)
	}

	// CIDR, mapped client address, case-insensitive fingerprint, expiry.
	for _, addr := range []string{"172.16.5.200", "::ffff:172.16.5.1", "2001:db8:1:ffff::1"} {
		if res, _ := h.tryJoin("x", withAddr(addr)); res.Reject == nil {
			t.Errorf("%s not banned", addr)
		}
	}
	if res, _ := h.tryJoin("eve", withAddr("198.18.0.1")); res.Reject == nil || res.Reject.BanExpiresUnix != 0 {
		t.Errorf("fingerprint ban: %+v", res)
	}
	h.join("y", withAddr("172.16.6.1"))
	h.now = h.now.Add(30 * time.Second)
	h.join("z", withAddr("172.16.5.200"))

	bl, code := h.banList(mod)
	if code != pb.Code_CODE_OK || len(bl.Bans) != 4 || len(bl.Bans[0].Address) != 4 || bl.Bans[0].MaskBits != 24 ||
		len(bl.Bans[3].Address) != 16 || bl.Bans[3].MaskBits != 48 || bl.Bans[2].Address != nil {
		t.Fatalf("list %+v", bl)
	}

	// Empty list clears.
	h.setBanList(mod)
	if stored, _ := st.Bans(ctxT(t)); len(stored) != 0 || len(h.a.bans) != 0 {
		t.Fatal("empty set did not clear")
	}
}

func TestBanListSetRemovesMatchingOnline(t *testing.T) {
	h := newHarness(t, func(c *config.Config) {
		c.AdminFingerprints = []string{string(fpOf("root"))}
	})
	modConn, mod := h.join("mod", withAddr("10.0.0.1"))
	h.grantRoot(model.PermBan)
	aconn, a := h.join("a", withAddr("10.0.0.2"))
	bconn, b := h.join("b", withAddr("10.1.0.2"))
	cconn, c := h.join("c", withAddr("192.0.2.1"))
	rconn, _ := h.join("root", withAddr("10.0.0.3"))
	mark := cconn.mark()

	r := h.setBanList(mod,
		&pb.Ban{Address: []byte{10, 0, 0, 0}, MaskBits: 8, Reason: "range"},
		&pb.Ban{Fingerprint: string(fpOf("c")), Reason: "key"},
	)
	if r.GetCode() != pb.Code_CODE_OK {
		t.Fatalf("set: %v", r)
	}
	for _, x := range []struct {
		conn *tconn
		cl   *client
		msg  string
	}{{aconn, a, "range"}, {bconn, b, "range"}, {cconn, c, "key"}} {
		if x.conn.closed != 202 || x.conn.reason != x.msg {
			t.Errorf("%s: close %v %q", x.cl.name, x.conn.closed, x.conn.reason)
		}
	}
	ur := removedOf(modConn.since(0), a.session)
	if ur == nil || ur.Reason != pb.RemoveReason_REMOVE_REASON_BANNED || ur.Actor != uint32(mod.session) {
		t.Fatalf("UserRemoved %+v", ur)
	}
	if removedOf(cconn.since(mark), b.session) == nil && !cconn.isShut {
		t.Fatal("others not told")
	}
	if modConn.isShut || rconn.isShut {
		t.Fatalf("caller or protected superuser removed: mod=%v root=%v", modConn.isShut, rconn.isShut)
	}
	if len(h.a.clients) != 2 {
		t.Fatalf("%d clients left", len(h.a.clients))
	}
}
