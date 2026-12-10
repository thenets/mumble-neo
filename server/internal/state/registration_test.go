package state

import (
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store"
	"github.com/thenets/mumble-neo/server/internal/store/memstore"
	"github.com/thenets/mumble-neo/server/internal/wire"
	"google.golang.org/protobuf/proto"
)

// regDo sends a registration request (wrap does not know these bodies).
func (h *harness) regDo(c *client, body proto.Message) *pb.ServerMessage {
	h.t.Helper()
	h.req++
	req := h.req
	m := &pb.ClientMessage{Req: req}
	switch b := body.(type) {
	case *pb.RegisterUser:
		m.Msg = &pb.ClientMessage_Register{Register: b}
	case *pb.UserListGet:
		m.Msg = &pb.ClientMessage_UserListGet{UserListGet: b}
	case *pb.UserListUpdate:
		m.Msg = &pb.ClientMessage_UserListUpdate{UserListUpdate: b}
	case *pb.KeyLinkCreate:
		m.Msg = &pb.ClientMessage_KeyLinkCreate{KeyLinkCreate: b}
	case *pb.KeyList:
		m.Msg = &pb.ClientMessage_KeyList{KeyList: b}
	case *pb.KeyRemove:
		m.Msg = &pb.ClientMessage_KeyRemove{KeyRemove: b}
	default:
		return h.do(c, body)
	}
	conn := c.conn.(*tconn)
	mark := conn.mark()
	h.a.handle(&Request{Session: c.session, Msg: m})
	h.a.afterDrain()
	for _, sm := range conn.since(mark) {
		if sm.Req == req {
			return sm
		}
	}
	h.t.Fatalf("no reply to req %d", req)
	return nil
}

func (h *harness) regCode(c *client, body proto.Message) pb.Code {
	h.t.Helper()
	return h.regDo(c, body).GetResult().GetCode()
}

func (h *harness) leave(c *client) {
	h.a.handle(&Leave{Session: c.session, Reason: pb.RemoveReason_REMOVE_REASON_LEFT})
	h.a.afterDrain()
}

func (h *harness) register(by, who *client) model.UserID {
	h.t.Helper()
	m := h.regDo(by, &pb.RegisterUser{Session: uint32(who.session)})
	if r := m.GetResult(); r.GetCode() != pb.Code_CODE_OK || r.Session != uint32(who.session) {
		h.t.Fatalf("register %s: %v", who.name, r)
	}
	if who.userID == model.NoUser {
		h.t.Fatal("userID not set")
	}
	return who.userID
}

func (h *harness) rootAdmins() []model.UserID {
	for _, g := range h.a.chans[model.RootChannel].acl.Groups {
		if g.Name == store.AdminGroup {
			return g.Add
		}
	}
	return nil
}

func TestSelfRegisterAndReconnect(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.ServerPassword = "pw" })
	aconn, alice := h.join("alice", withPassword("pw"))
	bconn, _ := h.join("bob", withPassword("pw"))
	mark := bconn.mark()
	uid := h.register(alice, alice)

	var saw bool
	for _, us := range userStates(bconn.since(mark), alice.session) {
		if us.UserId != nil && *us.UserId == uint32(uid) {
			saw = true
		}
	}
	if !saw {
		t.Fatal("bob did not see alice's user_id")
	}
	if n := len(userStates(aconn.all(), alice.session)); n == 0 {
		t.Fatal("alice saw nothing")
	}
	ctx := ctxT(t)
	key, err := h.st.KeyByFingerprint(ctx, alice.fingerprint)
	if err != nil || key.UserID != uid {
		t.Fatalf("key row: %+v %v", key, err)
	}
	if code := h.regCode(alice, &pb.RegisterUser{}); code != pb.Code_CODE_CONFLICT {
		t.Fatalf("second register: %v", code)
	}

	// Reconnect with no password and another requested name: admitted as alice.
	h.leave(alice)
	res, _ := h.tryJoin("mallory", withFP(fpOf("alice")))
	if res.Session == 0 {
		t.Fatalf("registered rejoin: %+v", res)
	}
	c := h.a.clients[res.Session]
	if c.name != "alice" || c.userID != uid {
		t.Fatalf("rejoined as %q user %d", c.name, c.userID)
	}
	// The registered name is reserved for others.
	if res, _ := h.tryJoin("Alice", withPassword("pw")); res.Reject.GetReason() != pb.RejectReason_REJECT_REASON_USERNAME_IN_USE {
		t.Fatalf("name squat: %+v", res)
	}
}

func TestRegisterPermissions(t *testing.T) {
	h := newHarness(t, nil)
	_, alice := h.join("alice")
	_, bob := h.join("bob")
	_, root := h.join("root")
	h.admin(root)

	if code := h.regCode(bob, &pb.RegisterUser{Session: uint32(alice.session)}); code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("bob registering alice: %v", code)
	}
	if code := h.regCode(bob, &pb.RegisterUser{Session: 9999}); code != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("unknown session: %v", code)
	}
	h.register(root, alice)
	if code := h.regCode(root, &pb.RegisterUser{Session: uint32(alice.session)}); code != pb.Code_CODE_CONFLICT {
		t.Fatalf("register twice: %v", code)
	}

	// Without the @all SelfRegister entry, self registration is denied.
	r := h.a.chans[model.RootChannel]
	r.acl.Entries = slices.DeleteFunc(slices.Clone(r.acl.Entries), func(e model.ACLEntry) bool { return e.Grant&model.PermSelfRegister != 0 })
	h.a.aclChanged()
	if code := h.regCode(bob, &pb.RegisterUser{}); code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("self register without SelfRegister: %v", code)
	}
}

func TestUserListAndRename(t *testing.T) {
	h := newHarness(t, nil)
	aconn, alice := h.join("alice")
	_, bob := h.join("bob")
	_, carol := h.join("carol")
	_, root := h.join("root")
	h.admin(root)
	ua := h.register(alice, alice)
	ub := h.register(bob, bob)

	if code := h.regCode(alice, &pb.UserListGet{}); code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("user list without Register: %v", code)
	}
	list := h.regDo(root, &pb.UserListGet{}).GetUserList()
	if len(list.GetUsers()) != 2 || list.Users[0].Name != "alice" || list.Users[0].KeyCount != 1 || list.Users[1].UserId != uint32(ub) {
		t.Fatalf("user list: %v", list)
	}

	if code := h.regCode(alice, &pb.UserListUpdate{UserId: uint32(ub), Name: proto.String("robert")}); code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("rename without Register: %v", code)
	}
	for _, n := range []string{"ALICE", "carol"} {
		if code := h.regCode(root, &pb.UserListUpdate{UserId: uint32(ub), Name: proto.String(n)}); code != pb.Code_CODE_CONFLICT {
			t.Fatalf("rename to %q: %v", n, code)
		}
	}
	if code := h.regCode(root, &pb.UserListUpdate{UserId: uint32(ub), Name: proto.String("  ")}); code != pb.Code_CODE_INVALID_USERNAME {
		t.Fatalf("rename to blank: %v", code)
	}
	if code := h.regCode(root, &pb.UserListUpdate{UserId: 777, Name: proto.String("x")}); code != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("rename unknown: %v", code)
	}
	mark := aconn.mark()
	if code := h.regCode(root, &pb.UserListUpdate{UserId: uint32(ub), Name: proto.String("robert")}); code != pb.Code_CODE_OK {
		t.Fatalf("rename: %v", code)
	}
	if bob.name != "robert" {
		t.Fatalf("online name %q", bob.name)
	}
	if us := userStates(aconn.since(mark), bob.session); len(us) != 1 || us[0].GetName() != "robert" {
		t.Fatalf("rename delta: %v", us)
	}
	u, _ := h.st.User(ctxT(t), ub)
	if u.Name != "robert" {
		t.Fatalf("stored name %q", u.Name)
	}
	_ = ua
	_ = carol
}

func TestUserRemove(t *testing.T) {
	h := newHarness(t, nil)
	aconn, alice := h.join("alice")
	_, root := h.join("root")
	h.admin(root)
	uid := h.register(alice, alice)
	if err := h.a.grantAdmin(uid); err != nil {
		t.Fatal(err)
	}
	h.a.aclChanged()
	if !h.a.has(alice, model.RootChannel, model.PermWrite) {
		t.Fatal("admin group member lacks Write")
	}

	mark := aconn.mark()
	if code := h.regCode(root, &pb.UserListUpdate{UserId: uint32(uid), Remove: true}); code != pb.Code_CODE_OK {
		t.Fatalf("remove: %v", code)
	}
	if alice.userID != model.NoUser {
		t.Fatal("still registered in memory")
	}
	var unreg, flush bool
	for _, m := range aconn.since(mark) {
		if us := m.GetUserState(); us != nil && us.Session == uint32(alice.session) && us.UserId != nil && *us.UserId == 0 {
			unreg = true
		}
		if m.GetPermission().GetFlush() {
			flush = true
		}
	}
	if !unreg || !flush {
		t.Fatalf("unregister delta %v, flush %v", unreg, flush)
	}
	if slices.Contains(h.rootAdmins(), uid) {
		t.Fatal("still in admin group")
	}
	if h.a.has(alice, model.RootChannel, model.PermWrite) {
		t.Fatal("removed user keeps Write")
	}
	if _, err := h.st.KeyByFingerprint(ctxT(t), alice.fingerprint); err == nil {
		t.Fatal("key survived")
	}
	if code := h.regCode(root, &pb.UserListUpdate{UserId: uint32(uid), Remove: true}); code != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("remove twice: %v", code)
	}
}

func TestKeyLinkSecondDevice(t *testing.T) {
	h := newHarness(t, nil)
	aconn, alice := h.join("alice")
	_, bob := h.join("bob")
	uid := h.register(alice, alice)

	if code := h.regCode(bob, &pb.KeyLinkCreate{}); code != pb.Code_CODE_NOT_REGISTERED {
		t.Fatalf("unregistered link code: %v", code)
	}
	kc := h.regDo(alice, &pb.KeyLinkCreate{}).GetKeyLinkCode()
	if kc.GetCode() == "" || kc.ExpiresUnix != h.now.Add(LinkCodeTTL).Unix() {
		t.Fatalf("link code: %v", kc)
	}

	// Bad code.
	if res, _ := h.tryJoin("phone", withAuth(func(a *pb.Authenticate) { a.KeyLinkCode = "NOPE-NOPE" })); res.Reject.GetReason() != pb.RejectReason_REJECT_REASON_INVALID_LINK_CODE {
		t.Fatalf("bad code: %+v", res)
	}
	// Good code (typed in lower case without the dash): admitted as alice,
	// replacing the first session.
	typed := strings.ToLower(strings.ReplaceAll(kc.Code, "-", ""))
	res, _ := h.tryJoin("phone", withAuth(func(a *pb.Authenticate) { a.KeyLinkCode = typed }))
	if res.Session == 0 {
		t.Fatalf("link join: %+v", res)
	}
	phone := h.a.clients[res.Session]
	if phone.name != "alice" || phone.userID != uid {
		t.Fatalf("phone admitted as %q user %d", phone.name, phone.userID)
	}
	if aconn.closed != wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_REPLACED) {
		t.Fatalf("first session close code %d", aconn.closed)
	}
	if _, ok := h.a.clients[alice.session]; ok {
		t.Fatal("first session still online")
	}
	// Single use.
	if res, _ := h.tryJoin("tablet", withAuth(func(a *pb.Authenticate) { a.KeyLinkCode = kc.Code })); res.Reject.GetReason() != pb.RejectReason_REJECT_REASON_INVALID_LINK_CODE {
		t.Fatalf("code reuse: %+v", res)
	}
	// The first device's key still works, and comes back as alice.
	res, _ = h.tryJoin("whatever", withFP(fpOf("alice")))
	if c := h.a.clients[res.Session]; c == nil || c.userID != uid {
		t.Fatalf("first key rejoin: %+v", res)
	}
	alice = h.a.clients[res.Session]

	keys := h.regDo(alice, &pb.KeyList{}).GetKeys().GetFingerprints()
	if len(keys) != 2 || !slices.Contains(keys, string(fpOf("phone"))) {
		t.Fatalf("keys: %v", keys)
	}

	// Expiry.
	kc = h.regDo(alice, &pb.KeyLinkCreate{}).GetKeyLinkCode()
	h.now = h.now.Add(LinkCodeTTL + time.Second)
	if res, _ := h.tryJoin("tablet", withAuth(func(a *pb.Authenticate) { a.KeyLinkCode = kc.Code })); res.Reject.GetReason() != pb.RejectReason_REJECT_REASON_INVALID_LINK_CODE {
		t.Fatalf("expired code: %+v", res)
	}
	// A key registered to another account cannot be linked.
	_, carol := h.join("carol")
	h.register(carol, carol)
	kc = h.regDo(alice, &pb.KeyLinkCreate{}).GetKeyLinkCode()
	if res, _ := h.tryJoin("x", withFP(fpOf("carol")), withAuth(func(a *pb.Authenticate) { a.KeyLinkCode = kc.Code })); res.Reject.GetReason() != pb.RejectReason_REJECT_REASON_INVALID_LINK_CODE {
		t.Fatalf("foreign key link: %+v", res)
	}
}

func TestKeyListRemove(t *testing.T) {
	h := newHarness(t, nil)
	_, alice := h.join("alice")
	_, bob := h.join("bob")
	_, root := h.join("root")
	h.admin(root)
	uid := h.register(alice, alice)
	ub := h.register(bob, bob)
	ctx := ctxT(t)
	second := fpOf("alice-laptop")
	if err := h.st.AddKey(ctx, model.UserKey{Fingerprint: second, UserID: uid}); err != nil {
		t.Fatal(err)
	}

	if code := h.regCode(bob, &pb.KeyList{UserId: proto.Uint32(uint32(uid))}); code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("bob lists alice's keys: %v", code)
	}
	if keys := h.regDo(root, &pb.KeyList{UserId: proto.Uint32(uint32(uid))}).GetKeys().GetFingerprints(); len(keys) != 2 {
		t.Fatalf("admin key list: %v", keys)
	}
	if code := h.regCode(root, &pb.KeyList{}); code != pb.Code_CODE_NOT_REGISTERED {
		t.Fatalf("unregistered own list: %v", code)
	}
	if code := h.regCode(root, &pb.KeyList{UserId: proto.Uint32(999)}); code != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("unknown user list: %v", code)
	}

	if code := h.regCode(bob, &pb.KeyRemove{Fingerprint: string(second)}); code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("bob removes alice's key: %v", code)
	}
	if code := h.regCode(alice, &pb.KeyRemove{Fingerprint: string(alice.fingerprint)}); code != pb.Code_CODE_CONFLICT {
		t.Fatalf("remove key in use: %v", code)
	}
	if code := h.regCode(alice, &pb.KeyRemove{Fingerprint: strings.ToUpper(string(second))}); code != pb.Code_CODE_OK {
		t.Fatalf("remove own other key: %v", code)
	}
	if code := h.regCode(alice, &pb.KeyRemove{Fingerprint: string(second)}); code != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("remove twice: %v", code)
	}
	// Last key: refused even for an admin.
	if code := h.regCode(root, &pb.KeyRemove{Fingerprint: string(bob.fingerprint)}); code != pb.Code_CODE_CONFLICT {
		t.Fatalf("remove last key: %v", code)
	}
	// An admin removing the key a session uses (with another key left)
	// unregisters that session.
	if err := h.st.AddKey(ctx, model.UserKey{Fingerprint: fpOf("bob-2"), UserID: ub}); err != nil {
		t.Fatal(err)
	}
	if code := h.regCode(root, &pb.KeyRemove{Fingerprint: string(bob.fingerprint)}); code != pb.Code_CODE_OK {
		t.Fatalf("admin removes bob's live key: %v", code)
	}
	if bob.userID != model.NoUser {
		t.Fatal("bob still registered")
	}
}

func TestBootstrapToken(t *testing.T) {
	h := newHarness(t, nil)
	tok := h.a.BootstrapToken()
	if tok == "" {
		t.Fatal("no bootstrap token armed")
	}
	_, other := h.join("other")
	if code := h.code(other, &pb.ChannelCreate{Parent: 0, Name: "nope"}); code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("plain user creates channel: %v", code)
	}

	if res, _ := h.tryJoin("eve", withAuth(func(a *pb.Authenticate) { a.AdminBootstrapToken = "wrong" })); res.Reject.GetReason() != pb.RejectReason_REJECT_REASON_INVALID_LINK_CODE {
		t.Fatalf("wrong token: %+v", res)
	}
	res, _ := h.tryJoin("boss", withAuth(func(a *pb.Authenticate) { a.AdminBootstrapToken = tok }))
	if res.Session == 0 {
		t.Fatalf("bootstrap join: %+v", res)
	}
	boss := h.a.clients[res.Session]
	if boss.userID == model.NoUser || boss.name != "boss" || boss.superUser {
		t.Fatalf("boss: user %d name %q super %v", boss.userID, boss.name, boss.superUser)
	}
	if !slices.Contains(h.rootAdmins(), boss.userID) {
		t.Fatal("not in admin group")
	}
	// Root's other ACL entries are preserved.
	if len(h.a.chans[model.RootChannel].acl.Entries) != len(store.DefaultRootACL().Entries) {
		t.Fatalf("root entries changed: %v", h.a.chans[model.RootChannel].acl.Entries)
	}
	stored, _ := h.st.ACLs(ctxT(t))
	if !slices.ContainsFunc(stored[model.RootChannel].Groups, func(g model.Group) bool {
		return g.Name == store.AdminGroup && slices.Contains(g.Add, boss.userID)
	}) {
		t.Fatal("admin group not persisted")
	}
	h.newChannel(boss, 0, "Lobby")
	if !h.a.has(boss, model.RootChannel, model.PermWrite) || h.regCode(boss, &pb.UserListGet{}) != pb.Code_CODE_OK {
		t.Fatal("admin lacks Write / Register")
	}

	// Single use.
	if res, _ := h.tryJoin("eve", withAuth(func(a *pb.Authenticate) { a.AdminBootstrapToken = tok })); res.Reject.GetReason() != pb.RejectReason_REJECT_REASON_INVALID_LINK_CODE {
		t.Fatalf("token reuse: %+v", res)
	}
	if h.a.bootstrapTokenOK(tok) {
		t.Fatal("token still pending")
	}

	// A restart on the same store does not re-arm a token.
	h2 := newHarnessStore(t, h.st, func(c *config.Config) { c.AdminToken = "" })
	if h2.a.BootstrapToken() != "" {
		t.Fatal("token re-armed after bootstrap")
	}
}

// BootstrapToken is read from outside the actor (neotest, /healthz-style
// callers) while the actor spends the token: the read must not race the
// spend (go test -race).
func TestBootstrapTokenReadWhileSpent(t *testing.T) {
	h := newHarness(t, nil)
	tok := h.a.BootstrapToken()
	stop := make(chan struct{})
	read := make(chan string, 1)
	go func() {
		last := ""
		for {
			select {
			case <-stop:
				read <- last
				return
			default:
				last = h.a.BootstrapToken()
			}
		}
	}()
	h.join("boss", withAuth(func(a *pb.Authenticate) { a.AdminBootstrapToken = tok }))
	close(stop)
	<-read
	if got := h.a.BootstrapToken(); got != "" {
		t.Fatalf("token %q still pending after the bootstrap join", got)
	}
}

func TestBootstrapRegisteredKey(t *testing.T) {
	h := newHarness(t, nil)
	_, alice := h.join("alice")
	uid := h.register(alice, alice)
	h.leave(alice)
	res, _ := h.tryJoin("ignored", withFP(fpOf("alice")), withAuth(func(a *pb.Authenticate) { a.AdminBootstrapToken = h.a.BootstrapToken() }))
	c := h.a.clients[res.Session]
	if c == nil || c.userID != uid || c.name != "alice" || !slices.Contains(h.rootAdmins(), uid) {
		t.Fatalf("registered bootstrap: %+v", res)
	}
}

func TestBootstrapNameInUse(t *testing.T) {
	h := newHarness(t, nil)
	h.join("boss")
	res, _ := h.tryJoin("Boss", withFP(fpOf("other")), withAuth(func(a *pb.Authenticate) { a.AdminBootstrapToken = h.a.BootstrapToken() }))
	if res.Reject.GetReason() != pb.RejectReason_REJECT_REASON_USERNAME_IN_USE {
		t.Fatalf("bootstrap with a taken name: %+v", res)
	}
	if !h.a.bootstrapTokenOK(h.a.BootstrapToken()) {
		t.Fatal("token spent by a rejected join")
	}
}

func TestAdminFingerprintsSuperuser(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.AdminFingerprints = []string{strings.ToUpper(string(fpOf("root")))} })
	_, root := h.join("root")
	if !root.superUser {
		t.Fatal("-admin-fingerprints identity is not a superuser")
	}
}

func TestGrantAdminOffline(t *testing.T) {
	st := memstore.New()
	ctx := ctxT(t)
	now := time.Unix(1_800_000_000, 0)
	fp := fpOf("ops")
	if _, _, err := GrantAdmin(ctx, st, fp, "", now); err == nil {
		t.Fatal("grant without a name for a new key")
	}
	if _, _, err := GrantAdmin(ctx, st, "xyz", "ops", now); err == nil {
		t.Fatal("grant with a bad fingerprint")
	}
	uid, created, err := GrantAdmin(ctx, st, model.Fingerprint(strings.ToUpper(string(fp))), "ops", now)
	if err != nil || !created {
		t.Fatalf("grant: %d %v %v", uid, created, err)
	}
	again, created, err := GrantAdmin(ctx, st, fp, "", now)
	if err != nil || created || again != uid {
		t.Fatalf("grant again: %d %v %v", again, created, err)
	}

	// The actor on that store treats the key as an admin.
	h := newHarnessStore(t, st, nil)
	_, ops := h.join("someone", withFP(fp))
	if ops.userID != uid || ops.name != "ops" || !h.a.has(ops, model.RootChannel, model.PermWrite) {
		t.Fatalf("granted key: user %d name %q", ops.userID, ops.name)
	}
	acls, _ := st.ACLs(ctx)
	if len(acls[model.RootChannel].Entries) != len(store.DefaultRootACL().Entries) {
		t.Fatal("root entries not preserved")
	}
}
