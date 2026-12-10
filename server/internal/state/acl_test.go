package state

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/neoclient"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store"
	"github.com/thenets/mumble-neo/server/internal/store/memstore"
	"github.com/thenets/mumble-neo/server/internal/store/sqlite"
	"github.com/thenets/mumble-neo/server/internal/voice"
	"google.golang.org/protobuf/proto"
)

// aclDo is h.do for any request type (wrapped generically by neoclient).
func aclDo(h *harness, c *client, body proto.Message) *pb.ServerMessage {
	h.t.Helper()
	h.req++
	req := h.req
	cm, err := neoclient.WrapClient(req, body)
	if err != nil {
		h.t.Fatal(err)
	}
	conn := c.conn.(*tconn)
	mark := conn.mark()
	h.a.handle(&Request{Session: c.session, Msg: cm})
	h.a.afterDrain()
	for _, m := range conn.since(mark) {
		if m.Req == req {
			return m
		}
	}
	h.t.Fatalf("no reply to req %d", req)
	return nil
}

func aclCode(h *harness, c *client, body proto.Message) pb.Code {
	h.t.Helper()
	return aclDo(h, c, body).GetResult().GetCode()
}

func aclOK(h *harness, c *client, body proto.Message) *pb.ServerMessage {
	h.t.Helper()
	m := aclDo(h, c, body)
	if r := m.GetResult(); r != nil && r.Code != pb.Code_CODE_OK {
		h.t.Fatalf("%T failed: %v", body, r)
	}
	return m
}

func groupEntry(group string, here, subs bool, grant, deny model.Perm) *pb.AclEntry {
	return &pb.AclEntry{ApplyHere: here, ApplySubs: subs, Group: proto.String(group), Grant: uint64(grant), Deny: uint64(deny)}
}

func userEntry(id model.UserID, here, subs bool, grant, deny model.Perm) *pb.AclEntry {
	return &pb.AclEntry{ApplyHere: here, ApplySubs: subs, UserId: proto.Uint32(uint32(id)), Grant: uint64(grant), Deny: uint64(deny)}
}

// register creates a registered account whose key is fpOf(name).
func register(t *testing.T, st store.Store, name string) model.UserID {
	t.Helper()
	id, err := st.CreateUser(ctxT(t), model.RegisteredUser{Name: name}, model.UserKey{Fingerprint: fpOf(name)})
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// addToRootAdmin puts ids into the store's root "admin" group.
func addToRootAdmin(t *testing.T, st store.Store, ids ...model.UserID) {
	t.Helper()
	acls, err := st.ACLs(ctxT(t))
	if err != nil {
		t.Fatal(err)
	}
	root := acls[model.RootChannel]
	for i := range root.Groups {
		if root.Groups[i].Name == store.AdminGroup {
			root.Groups[i].Add = append(root.Groups[i].Add, ids...)
		}
	}
	if err := st.SetACL(ctxT(t), model.RootChannel, root); err != nil {
		t.Fatal(err)
	}
}

func hasFlush(msgs []*pb.ServerMessage) bool {
	for _, m := range msgs {
		if m.GetPermission().GetFlush() {
			return true
		}
	}
	return false
}

// lastCanEnter is the newest can_enter c was told for channel id.
func lastCanEnter(msgs []*pb.ServerMessage, id model.ChannelID) (bool, bool) {
	val, ok := false, false
	for _, m := range msgs {
		if cs := m.GetChannelState(); cs != nil && cs.ChannelId == uint32(id) && cs.CanEnter != nil {
			val, ok = *cs.CanEnter, true
		}
	}
	return val, ok
}

// TestAclSetChangesBehaviourImmediately: an AclSet denying Speak, Text and
// Enter takes effect at once for users already connected.
func TestAclSetChangesBehaviourImmediately(t *testing.T) {
	h := newHarness(t, nil)
	adminConn, admin := h.join("admin")
	h.admin(admin)
	quiet := h.newChannel(admin, 0, "Quiet")
	locked := h.newChannel(admin, 0, "Locked")
	bobConn, bob := h.join("bob")
	h.mustOK(bob, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(quiet))})
	if bob.suppress {
		t.Fatal("suppressed before any ACL")
	}
	if code := h.code(bob, &pb.TextMessageSend{ChannelIds: []uint32{uint32(quiet)}, Message: "hi"}); code != pb.Code_CODE_OK {
		t.Fatalf("text before ACL: %v", code)
	}

	// Deny Speak and TextMessage in Quiet.
	bobMark, adminMark := bobConn.mark(), adminConn.mark()
	aclOK(h, admin, &pb.AclSet{ChannelId: uint32(quiet), InheritAcls: true, Acls: []*pb.AclEntry{
		groupEntry("all", true, true, 0, model.PermSpeak|model.PermTextMessage),
	}})
	if !hasFlush(bobConn.since(bobMark)) || !hasFlush(adminConn.since(adminMark)) {
		t.Fatal("PermissionInfo{flush} not pushed to everyone")
	}
	if !bob.suppress {
		t.Fatal("bob not suppressed after Speak was denied")
	}
	us := userStates(adminConn.since(adminMark), bob.session)
	if len(us) == 0 || !us[len(us)-1].GetSuppress() {
		t.Fatal("others did not see bob's suppress")
	}
	if _, err := h.a.opts.Router.Snapshot().Recipients(bob.session, 0); err == nil {
		t.Fatal("suppressed bob may still transmit")
	}
	r := h.do(bob, &pb.TextMessageSend{ChannelIds: []uint32{uint32(quiet)}, Message: "hi"}).GetResult()
	if r.GetCode() != pb.Code_CODE_PERMISSION_DENIED || model.Perm(r.Permission) != model.PermTextMessage {
		t.Fatalf("text after deny: %v", r)
	}

	// Deny Enter in Locked: can_enter and enter_restricted change at once.
	bobMark = bobConn.mark()
	aclOK(h, admin, &pb.AclSet{ChannelId: uint32(locked), InheritAcls: true, Acls: []*pb.AclEntry{
		groupEntry("all", true, false, 0, model.PermEnter),
	}})
	if ce, ok := lastCanEnter(bobConn.since(bobMark), locked); !ok || ce {
		t.Fatalf("bob can_enter for Locked: %v (sent %v)", ce, ok)
	}
	var restricted bool
	for _, m := range bobConn.since(bobMark) {
		if cs := m.GetChannelState(); cs != nil && cs.ChannelId == uint32(locked) && cs.GetEnterRestricted() {
			restricted = true
		}
	}
	if !restricted {
		t.Fatal("enter_restricted not broadcast")
	}
	if code := h.code(bob, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(locked))}); code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("enter Locked: %v", code)
	}

	// Lifting the ACLs restores everything.
	bobMark = bobConn.mark()
	aclOK(h, admin, &pb.AclSet{ChannelId: uint32(quiet), InheritAcls: true})
	aclOK(h, admin, &pb.AclSet{ChannelId: uint32(locked), InheritAcls: true})
	if bob.suppress {
		t.Fatal("still suppressed")
	}
	if ce, ok := lastCanEnter(bobConn.since(bobMark), locked); !ok || !ce {
		t.Fatal("can_enter not restored")
	}
	h.mustOK(bob, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(locked))})
	if code := h.code(bob, &pb.TextMessageSend{ChannelIds: []uint32{uint32(locked)}, Message: "hi"}); code != pb.Code_CODE_OK {
		t.Fatalf("text after lift: %v", code)
	}
}

// TestAclSetGrantSpeak: granting Speak to one registered user un-suppresses
// only that user.
func TestAclSetGrantSpeak(t *testing.T) {
	st := memstore.New()
	carolID := register(t, st, "carol")
	h := newHarnessStore(t, st, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	stage := h.newChannel(admin, 0, "Stage")
	aclOK(h, admin, &pb.AclSet{ChannelId: uint32(stage), InheritAcls: true, Acls: []*pb.AclEntry{
		groupEntry("all", true, false, 0, model.PermSpeak),
	}})
	_, carol := h.join("carol", withFP(fpOf("carol")))
	_, bob := h.join("bob")
	for _, c := range []*client{carol, bob} {
		h.mustOK(c, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(stage))})
		if !c.suppress {
			t.Fatalf("%s not suppressed", c.name)
		}
	}
	aclOK(h, admin, &pb.AclSet{ChannelId: uint32(stage), InheritAcls: true, Acls: []*pb.AclEntry{
		groupEntry("all", true, false, 0, model.PermSpeak),
		userEntry(carolID, true, false, model.PermSpeak, 0),
	}})
	if carol.suppress || !bob.suppress {
		t.Fatalf("after grant: carol suppress %v, bob suppress %v", carol.suppress, bob.suppress)
	}
}

// TestAclGetView: inherited entries and groups (with inherited members)
// come first and are marked; own ones follow.
func TestAclGetView(t *testing.T) {
	st := memstore.New()
	carolID := register(t, st, "carol")
	addToRootAdmin(t, st, carolID)
	h := newHarnessStore(t, st, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	ch := h.newChannel(admin, 0, "Room")
	aclOK(h, admin, &pb.AclSet{ChannelId: uint32(ch), InheritAcls: true,
		Groups: []*pb.Group{{Name: "mods", Inherit: true, Inheritable: true, Add: []uint32{uint32(carolID)}}},
		Acls:   []*pb.AclEntry{groupEntry("mods", true, true, model.PermMuteDeafen, 0)},
	})
	got := aclOK(h, admin, &pb.AclGet{ChannelId: uint32(ch)}).GetAcl()
	if got == nil || got.ChannelId != uint32(ch) || !got.InheritAcls {
		t.Fatalf("AclState: %v", got)
	}
	// Root default: @admin Write (subs), @auth MakeTempChannel (subs) are
	// inherited; @all SelfRegister (root only) is not.
	var inherited, own []string
	for _, e := range got.Acls {
		if e.Inherited {
			inherited = append(inherited, e.GetGroup())
		} else {
			own = append(own, e.GetGroup())
		}
	}
	if !slices.Equal(inherited, []string{"admin", "auth"}) || !slices.Equal(own, []string{"mods"}) {
		t.Fatalf("entries: inherited %v own %v", inherited, own)
	}
	if !got.Acls[0].Inherited || got.Acls[len(got.Acls)-1].Inherited {
		t.Fatal("inherited entries not first")
	}
	var adminG, modsG *pb.Group
	for _, g := range got.Groups {
		switch g.Name {
		case "admin":
			adminG = g
		case "mods":
			modsG = g
		}
	}
	if adminG == nil || !adminG.Inherited || !slices.Equal(adminG.InheritedMembers, []uint32{uint32(carolID)}) || len(adminG.Add) != 0 {
		t.Fatalf("admin group: %v", adminG)
	}
	if modsG == nil || modsG.Inherited || !slices.Equal(modsG.Add, []uint32{uint32(carolID)}) {
		t.Fatalf("mods group: %v", modsG)
	}

	// Sending the AclState straight back is accepted and changes nothing:
	// inherited entries and echoed inherited groups are dropped.
	before := h.a.chans[ch].acl
	aclOK(h, admin, &pb.AclSet{ChannelId: uint32(ch), InheritAcls: got.InheritAcls, Groups: got.Groups, Acls: got.Acls})
	after := h.a.chans[ch].acl
	if len(after.Entries) != len(before.Entries) || len(after.Groups) != len(before.Groups) {
		t.Fatalf("round trip changed the ACL: %+v -> %+v", before, after)
	}
}

// TestAclPermissions: without Write, AclGet/AclSet are denied; a member of
// the store's default root admin group may edit every channel.
func TestAclPermissions(t *testing.T) {
	st := memstore.New()
	carolID := register(t, st, "carol")
	addToRootAdmin(t, st, carolID)
	daveID := register(t, st, "dave")
	h := newHarnessStore(t, st, nil)
	_, root := h.join("root")
	h.admin(root)
	room := h.newChannel(root, 0, "Room")
	_, bob := h.join("bob")
	_, carol := h.join("carol", withFP(fpOf("carol")))
	daveConn, dave := h.join("dave", withFP(fpOf("dave")))

	for _, body := range []proto.Message{
		&pb.AclGet{ChannelId: uint32(room)},
		&pb.AclSet{ChannelId: uint32(room), InheritAcls: true},
		&pb.AclGet{ChannelId: 0},
	} {
		r := aclDo(h, bob, body).GetResult()
		if r.GetCode() != pb.Code_CODE_PERMISSION_DENIED || model.Perm(r.Permission) != model.PermWrite {
			t.Fatalf("bob %T: %v", body, r)
		}
	}
	if code := aclCode(h, bob, &pb.AclGet{ChannelId: 999}); code != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("unknown channel: %v", code)
	}
	aclOK(h, carol, &pb.AclGet{ChannelId: uint32(room)})
	aclOK(h, carol, &pb.AclGet{ChannelId: 0})

	// carol adds dave to the root admin group with AclSet: dave can edit
	// ACLs at once and is told to flush.
	rootACL := aclOK(h, carol, &pb.AclGet{ChannelId: 0}).GetAcl()
	for _, g := range rootACL.Groups {
		if g.Name == store.AdminGroup {
			g.Add = append(g.Add, uint32(daveID))
		}
	}
	if code := aclCode(h, dave, &pb.AclGet{ChannelId: uint32(room)}); code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("dave before: %v", code)
	}
	mark := daveConn.mark()
	aclOK(h, carol, &pb.AclSet{ChannelId: 0, InheritAcls: rootACL.InheritAcls, Groups: rootACL.Groups, Acls: rootACL.Acls})
	if !hasFlush(daveConn.since(mark)) {
		t.Fatal("dave got no flush")
	}
	aclOK(h, dave, &pb.AclGet{ChannelId: uint32(room)})
	if !h.a.has(dave, model.RootChannel, model.PermKick) {
		t.Fatal("dave lacks root-only bits through admin Write")
	}
	stored, _ := st.ACLs(ctxT(t))
	if g := stored[model.RootChannel].Groups; len(g) != 1 || !slices.Contains(g[0].Add, daveID) {
		t.Fatalf("root admin group not persisted: %+v", g)
	}
}

// TestAclLockOutEscapeHatch: Write in the root lets an administrator edit a
// channel whose own ACL denies them Write; an editor who removes their own
// Write keeps an entry granting it back.
func TestAclLockOutEscapeHatch(t *testing.T) {
	st := memstore.New()
	carolID := register(t, st, "carol")
	addToRootAdmin(t, st, carolID)
	ownerID := register(t, st, "owner")
	h := newHarnessStore(t, st, nil)
	_, root := h.join("root")
	h.admin(root)
	room := h.newChannel(root, 0, "Room")
	aclOK(h, root, &pb.AclSet{ChannelId: uint32(room), InheritAcls: true, Acls: []*pb.AclEntry{
		groupEntry("all", true, true, 0, model.PermWrite),
		userEntry(ownerID, true, true, model.PermWrite, 0),
	}})
	_, carol := h.join("carol", withFP(fpOf("carol")))
	_, owner := h.join("owner", withFP(fpOf("owner")))
	_, bob := h.join("bob")
	if h.a.has(carol, room, model.PermWrite) {
		t.Fatal("setup: carol should lack Write in Room")
	}
	aclOK(h, carol, &pb.AclGet{ChannelId: uint32(room)})
	aclOK(h, carol, &pb.AclSet{ChannelId: uint32(room), InheritAcls: true, Acls: []*pb.AclEntry{
		groupEntry("all", true, true, 0, model.PermWrite),
		userEntry(ownerID, true, true, model.PermWrite, 0),
	}})
	if code := aclCode(h, bob, &pb.AclGet{ChannelId: uint32(room)}); code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("bob: %v", code)
	}

	// The channel owner denies everyone (themselves included) Write: murmur
	// adds a here-only entry so they keep Write | Traverse.
	aclOK(h, owner, &pb.AclSet{ChannelId: uint32(room), InheritAcls: true, Acls: []*pb.AclEntry{
		groupEntry("all", true, true, 0, model.PermWrite),
	}})
	es := h.a.chans[room].acl.Entries
	last := es[len(es)-1]
	if len(es) != 2 || !last.HasUser || last.UserID != ownerID || last.Grant != model.PermWrite|model.PermTraverse || !last.ApplyHere || last.ApplySubs {
		t.Fatalf("lock-out guard entry: %+v", es)
	}
	aclOK(h, owner, &pb.AclGet{ChannelId: uint32(room)})

	// An unregistered editor (Write via a #token) gets a $fingerprint entry.
	_, tok := h.join("tok")
	aclOK(h, root, &pb.AclSet{ChannelId: uint32(room), InheritAcls: true, Acls: []*pb.AclEntry{
		groupEntry("#keys", true, false, model.PermWrite, 0),
	}})
	aclOK(h, tok, &pb.TokensSet{Tokens: []string{"keys"}})
	aclOK(h, tok, &pb.AclSet{ChannelId: uint32(room), InheritAcls: true})
	es = h.a.chans[room].acl.Entries
	if len(es) != 1 || es[0].Group != "$"+string(tok.fingerprint) || !h.a.has(tok, room, model.PermWrite) {
		t.Fatalf("fingerprint guard: %+v", es)
	}
}

// TestTokensSetGroups: #token entries follow TokensSet immediately.
func TestTokensSetGroups(t *testing.T) {
	h := newHarness(t, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	club := h.newChannel(admin, 0, "Club")
	aclOK(h, admin, &pb.AclSet{ChannelId: uint32(club), InheritAcls: true, Acls: []*pb.AclEntry{
		groupEntry("all", true, false, 0, model.PermEnter),
		groupEntry("#Secret", true, false, model.PermEnter, 0),
	}})
	conn, bob := h.join("bob")
	if h.a.has(bob, club, model.PermEnter) {
		t.Fatal("bob may enter without the token")
	}
	mark := conn.mark()
	aclOK(h, bob, &pb.TokensSet{Tokens: []string{"secret", "other token"}})
	if !hasFlush(conn.since(mark)) {
		t.Fatal("no flush after TokensSet")
	}
	if ce, ok := lastCanEnter(conn.since(mark), club); !ok || !ce {
		t.Fatal("can_enter not raised by the token")
	}
	h.mustOK(bob, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(club))})
	h.mustOK(bob, &pb.UserStateChange{ChannelId: proto.Uint32(0)})

	mark = conn.mark()
	aclOK(h, bob, &pb.TokensSet{})
	if ce, ok := lastCanEnter(conn.since(mark), club); !ok || ce {
		t.Fatal("can_enter not dropped with the token")
	}
	if code := h.code(bob, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(club))}); code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("enter without token: %v", code)
	}

	tooMany := make([]string, aclMaxTokens+1)
	for i := range tooMany {
		tooMany[i] = "t" + string(rune('a'+i%26)) + string(rune('a'+i/26))
	}
	for _, bad := range [][]string{tooMany, {""}, {"a\x00b"}, {"\xff"}} {
		if code := aclCode(h, bob, &pb.TokensSet{Tokens: bad}); code != pb.Code_CODE_INVALID_ARGUMENT {
			t.Fatalf("tokens %q: %v", bad, code)
		}
	}
}

// TestAclSetValidation covers entry, group and expression checks.
func TestAclSetValidation(t *testing.T) {
	st := memstore.New()
	carolID := register(t, st, "carol")
	h := newHarnessStore(t, st, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	room := h.newChannel(admin, 0, "Room")

	set := func(groups []*pb.Group, acls ...*pb.AclEntry) pb.Code {
		return aclCode(h, admin, &pb.AclSet{ChannelId: uint32(room), InheritAcls: true, Groups: groups, Acls: acls})
	}
	bad := []*pb.AclEntry{
		{ApplyHere: true, Grant: uint64(model.PermSpeak)},
		{ApplyHere: true, UserId: proto.Uint32(uint32(carolID)), Group: proto.String("all")},
		groupEntry("all", true, false, model.PermCached, 0),
		groupEntry("all", true, false, 0, 1<<40),
	}
	for _, e := range bad {
		if code := set(nil, e); code != pb.Code_CODE_INVALID_ARGUMENT {
			t.Fatalf("entry %v: %v", e, code)
		}
	}
	for _, expr := range []string{"", "!", "~!#", "a,b", "sub,x", "sub,1,2,3,4", "#$x", "has space", "ctl\x01"} {
		if code := set(nil, groupEntry(expr, true, false, 0, 0)); code != pb.Code_CODE_INVALID_ARGUMENT {
			t.Fatalf("expression %q accepted: %v", expr, code)
		}
	}
	for _, expr := range []string{"all", "auth", "in", "out", "none", "strong", "~in", "!~sub,1", "sub", "sub,-1,2,3", "sub,,1",
		"!#tok", "#my token", "$" + string(fpOf("x")), "admin", "~mods", "!admin"} {
		if code := set(nil, groupEntry(expr, true, false, 0, 0)); code != pb.Code_CODE_OK {
			t.Fatalf("expression %q rejected: %v", expr, code)
		}
	}
	for _, name := range []string{"", "all", "Auth", "sub", "#x", "!x", "~x", "$x", "a,b", "a b"} {
		if code := set([]*pb.Group{{Name: name}}); code != pb.Code_CODE_INVALID_ARGUMENT {
			t.Fatalf("group name %q accepted: %v", name, code)
		}
	}
	if code := set([]*pb.Group{{Name: "x"}, {Name: "x"}}); code != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("duplicate groups: %v", code)
	}
	// The ACL is unchanged by rejected requests.
	set(nil)
	if code := set([]*pb.Group{{Name: "x"}, {Name: "x"}}, groupEntry("all", true, false, 0, model.PermSpeak)); code == pb.Code_CODE_OK ||
		len(h.a.chans[room].acl.Entries) != 0 {
		t.Fatal("a rejected AclSet changed the ACL")
	}

	// Unknown user ids are dropped (murmur's removeInvalidUserIDs);
	// inherited entries are ignored; grants/denies are kept as given.
	aclOK(h, admin, &pb.AclSet{ChannelId: uint32(room), InheritAcls: false,
		Groups: []*pb.Group{{Name: "crew", Inheritable: true, Add: []uint32{uint32(carolID), 9999, uint32(carolID)}, Remove: []uint32{9998}}},
		Acls: []*pb.AclEntry{
			userEntry(9999, true, false, model.PermSpeak, 0),
			{ApplyHere: true, Inherited: true, Group: proto.String("all"), Deny: uint64(model.PermEnter)},
			userEntry(carolID, true, true, model.PermKick, model.PermSpeak),
		}})
	got := h.a.chans[room].acl
	if got.InheritACL || h.a.chans[room].InheritACL {
		t.Fatal("inherit_acls not applied")
	}
	if len(got.Entries) != 1 || got.Entries[0].UserID != carolID || got.Entries[0].Grant != model.PermKick || got.Entries[0].Deny != model.PermSpeak {
		t.Fatalf("entries: %+v", got.Entries)
	}
	if len(got.Groups) != 1 || !slices.Equal(got.Groups[0].Add, []model.UserID{carolID}) || len(got.Groups[0].Remove) != 0 ||
		got.Groups[0].Inherit || !got.Groups[0].Inheritable {
		t.Fatalf("groups: %+v", got.Groups)
	}

	// Temporary channels have no editable ACL.
	r := h.do(admin, &pb.ChannelCreate{Parent: 0, Name: "tmp", Temporary: true}).GetResult()
	if code := aclCode(h, admin, &pb.AclSet{ChannelId: r.ChannelId, InheritAcls: true}); code != pb.Code_CODE_TEMPORARY_CHANNEL {
		t.Fatalf("temporary channel: %v", code)
	}
	aclOK(h, admin, &pb.AclGet{ChannelId: r.ChannelId})
}

func TestQueryUsers(t *testing.T) {
	st := memstore.New()
	carolID := register(t, st, "Carol")
	daveID := register(t, st, "dave")
	h := newHarnessStore(t, st, nil)
	_, bob := h.join("bob")
	got := aclOK(h, bob, &pb.QueryUsers{Ids: []uint32{uint32(daveID), 777, uint32(carolID)}, Names: []string{"carol", "nobody", "DAVE"}}).GetQueryUsers()
	if got == nil {
		t.Fatal("no QueryUsersResult")
	}
	wantIDs := []uint32{uint32(daveID), uint32(carolID), uint32(carolID), uint32(daveID)}
	wantNames := []string{"dave", "Carol", "Carol", "dave"}
	if !slices.Equal(got.Ids, wantIDs) || !slices.Equal(got.Names, wantNames) {
		t.Fatalf("QueryUsersResult %v %v", got.Ids, got.Names)
	}
	if code := aclCode(h, bob, &pb.QueryUsers{Ids: make([]uint32, aclMaxQueryUsers+1)}); code != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("oversized query: %v", code)
	}
	// The cap is small: QueryUsers runs on the actor.
	if code := aclCode(h, bob, &pb.QueryUsers{Ids: make([]uint32, 40), Names: make([]string, 25)}); code != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("65-entry query: %v", code)
	}
	full := &pb.QueryUsers{Ids: make([]uint32, 63), Names: []string{"carol"}}
	full.Ids[62] = uint32(daveID)
	got = aclOK(h, bob, full).GetQueryUsers()
	if !slices.Equal(got.Ids, []uint32{uint32(daveID), uint32(carolID)}) || !slices.Equal(got.Names, []string{"dave", "Carol"}) {
		t.Fatalf("64-entry query: %v %v", got.Ids, got.Names)
	}
}

// TestAclPersistsAcrossRestart: an AclSet survives closing the sqlite store
// and starting a new actor on the same directory.
func TestAclPersistsAcrossRestart(t *testing.T) {
	dir := t.TempDir()
	start := func() (*harness, *sqlite.Store) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		st, err := sqlite.OpenDir(ctx, dir)
		if err != nil {
			t.Fatal(err)
		}
		cfg := config.Default()
		h := &harness{t: t, cfg: &cfg, now: time.Unix(1_800_000_000, 0)}
		a, err := New(Options{Config: &cfg, Store: st, Router: voice.NewRouter(), Logger: discardLogger(),
			Now: func() time.Time { return h.now }})
		if err != nil {
			t.Fatal(err)
		}
		h.a = a
		return h, st
	}

	h, st := start()
	carolID := register(t, st, "carol")
	_, admin := h.join("admin")
	h.admin(admin)
	room := h.newChannel(admin, 0, "Room")
	aclOK(h, admin, &pb.AclSet{ChannelId: uint32(room), InheritAcls: false,
		Groups: []*pb.Group{{Name: "crew", Inherit: true, Add: []uint32{uint32(carolID)}}},
		Acls: []*pb.AclEntry{
			groupEntry("all", true, false, 0, model.PermEnter),
			groupEntry("crew", true, false, model.PermEnter, 0),
		}})
	want := h.a.chans[room].acl
	_ = h.a.seen.Close()
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	h2, st2 := start()
	t.Cleanup(func() { _ = h2.a.seen.Close(); _ = st2.Close() })
	ch := h2.a.chans[room]
	if ch == nil || ch.InheritACL || len(ch.acl.Entries) != len(want.Entries) || len(ch.acl.Groups) != 1 ||
		!slices.Equal(ch.acl.Groups[0].Add, []model.UserID{carolID}) {
		t.Fatalf("after restart: %+v (want %+v)", ch, want)
	}
	_, bob := h2.join("bob")
	_, carol := h2.join("carol", withFP(fpOf("carol")))
	if h2.a.has(bob, room, model.PermEnter) || !h2.a.has(carol, room, model.PermEnter) {
		t.Fatal("restored ACL does not take effect")
	}
	if !h2.a.computeEnterRestricted(room) || !h2.a.enterRestricted[room] {
		t.Fatal("enter_restricted not restored")
	}
}

// flushes returns the PermissionInfo{flush} messages in msgs.
func flushes(msgs []*pb.ServerMessage) []*pb.PermissionInfo {
	var out []*pb.PermissionInfo
	for _, m := range msgs {
		if p := m.GetPermission(); p.GetFlush() {
			out = append(out, p)
		}
	}
	return out
}

// A flush carries the receiver's fresh root mask (channel 0, Cached set).
// A bare flush (channel 0, permissions 0) read as "drop everything, then
// root = 0" left an admin without Kick, Ban, Register, Mute in root, ...
func TestFlushCarriesRootMask(t *testing.T) {
	h := newHarness(t, nil)
	aconn, admin := h.join("admin")
	h.admin(admin)
	bconn, b := h.join("b")
	locked := h.newChannel(admin, 0, "Locked")
	am, bm := aconn.mark(), bconn.mark()
	h.a.chans[locked].acl.Entries = []model.ACLEntry{{ApplyHere: true, ApplySubs: true, Group: "all", Deny: model.PermEnter}}
	h.a.aclChanged()
	h.a.afterDrain()
	check := func(name string, msgs []*pb.ServerMessage, c *client) model.Perm {
		t.Helper()
		fs := flushes(msgs)
		if len(fs) != 1 {
			t.Fatalf("%s: %d flushes, want 1", name, len(fs))
		}
		want := uint64(h.a.permIn(c, model.RootChannel) | model.PermCached)
		if fs[0].ChannelId != uint32(model.RootChannel) || fs[0].Permissions != want {
			t.Fatalf("%s: flush = channel %d perms %#x, want channel 0 perms %#x", name, fs[0].ChannelId, fs[0].Permissions, want)
		}
		return model.Perm(fs[0].Permissions)
	}
	if p := check("admin", aconn.since(am), admin); p&(model.PermKick|model.PermBan|model.PermMuteDeafen) != model.PermKick|model.PermBan|model.PermMuteDeafen {
		t.Fatalf("admin root mask %#x lacks Kick/Ban/MuteDeafen", p)
	}
	check("b", bconn.since(bm), b)

	// The per-session flush (tokens, registration) carries it too.
	am = aconn.mark()
	h.a.sessionPermsChanged(admin)
	check("admin session flush", aconn.since(am), admin)
}
