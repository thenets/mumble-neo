package state

import (
	"net/netip"
	"slices"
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

func TestJoinRejects(t *testing.T) {
	cases := []struct {
		name  string
		tweak func(*config.Config)
		setup func(h *harness)
		user  string
		opts  []joinOpt
		want  pb.RejectReason
	}{
		{name: "banned fingerprint", user: "eve", setup: func(h *harness) {
			h.a.setBans([]model.Ban{{Fingerprint: fpOf("eve"), Reason: "spam", Start: h.now}})
		}, want: pb.RejectReason_REJECT_REASON_BANNED},
		{name: "banned address", user: "eve", opts: []joinOpt{withAddr("10.1.2.3")}, setup: func(h *harness) {
			h.a.setBans([]model.Ban{{Address: netip.MustParsePrefix("10.1.0.0/16"), Start: h.now}})
		}, want: pb.RejectReason_REJECT_REASON_BANNED},
		{name: "link code without hook", user: "eve", opts: []joinOpt{withAuth(func(a *pb.Authenticate) { a.KeyLinkCode = "x" })},
			want: pb.RejectReason_REJECT_REASON_INVALID_LINK_CODE},
		{name: "wrong password", user: "eve", tweak: func(c *config.Config) { c.ServerPassword = "s3cret" },
			opts: []joinOpt{withPassword("nope")}, want: pb.RejectReason_REJECT_REASON_WRONG_SERVER_PASSWORD},
		{name: "missing password", user: "eve", tweak: func(c *config.Config) { c.ServerPassword = "s3cret" },
			want: pb.RejectReason_REJECT_REASON_WRONG_SERVER_PASSWORD},
		{name: "registered only", user: "eve", tweak: func(c *config.Config) { c.RegisteredOnly = true },
			want: pb.RejectReason_REJECT_REASON_REGISTERED_ONLY},
		{name: "empty name", user: "  \x01 ", want: pb.RejectReason_REJECT_REASON_INVALID_USERNAME},
		{name: "regex", user: "bad<name>", want: pb.RejectReason_REJECT_REASON_INVALID_USERNAME},
		{name: "online name", user: "alice", opts: []joinOpt{withFP(fpOf("other"))}, setup: func(h *harness) {
			h.join("Alice")
		}, want: pb.RejectReason_REJECT_REASON_USERNAME_IN_USE},
		{name: "registered name", user: "bob", setup: func(h *harness) {
			_, err := h.st.CreateUser(ctxT(h.t), model.RegisteredUser{Name: "Bob"}, model.UserKey{Fingerprint: fpOf("bobkey")})
			if err != nil {
				h.t.Fatal(err)
			}
		}, want: pb.RejectReason_REJECT_REASON_USERNAME_IN_USE},
		{name: "server full", user: "carol", tweak: func(c *config.Config) { c.MaxUsers = 1 }, setup: func(h *harness) {
			h.join("dave")
		}, want: pb.RejectReason_REJECT_REASON_SERVER_FULL},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t, tc.tweak)
			if tc.setup != nil {
				tc.setup(h)
			}
			res, conn := h.tryJoin(tc.user, tc.opts...)
			if res.Reject == nil || res.Reject.Reason != tc.want {
				t.Fatalf("got %+v, want reject %v", res, tc.want)
			}
			if len(conn.all()) != 0 {
				t.Fatalf("rejected session was sent %d messages", len(conn.all()))
			}
		})
	}
}

func TestBanExpiryAndPrune(t *testing.T) {
	h := newHarness(t, nil)
	h.a.setBans([]model.Ban{{Fingerprint: fpOf("eve"), Start: h.now, Duration: time.Minute}})
	if res, _ := h.tryJoin("eve"); res.Reject == nil || res.Reject.BanExpiresUnix != h.now.Add(time.Minute).Unix() {
		t.Fatalf("want ban with expiry, got %+v", res)
	}
	h.now = h.now.Add(2 * time.Minute)
	h.a.pruneBans(h.now)
	if len(h.a.bans) != 0 {
		t.Fatal("expired ban not pruned")
	}
	h.join("eve")
}

func TestRegisteredSkipsPasswordAndKeepsName(t *testing.T) {
	st := memstore.New()
	if err := st.PutChannel(ctxT(t), model.Channel{ID: 7, Name: "Lobby", InheritACL: true}); err != nil {
		t.Fatal(err)
	}
	id, err := st.CreateUser(ctxT(t), model.RegisteredUser{Name: "Robert", Comment: "hi", LastChannel: 7}, model.UserKey{Fingerprint: fpOf("rob")})
	if err != nil {
		t.Fatal(err)
	}
	h := newHarnessStore(t, st, func(c *config.Config) { c.ServerPassword = "pw" })
	_, c := h.join("whatever", withFP(fpOf("rob")))
	if c.name != "Robert" || c.userID != id || c.channel != 7 || c.comment != "hi" {
		t.Fatalf("registered join: name %q id %d channel %d comment %q", c.name, c.userID, c.channel, c.comment)
	}
	// A second key of the same account replaces the first session.
	if err := st.AddKey(ctxT(t), model.UserKey{Fingerprint: fpOf("rob2"), UserID: id}); err != nil {
		t.Fatal(err)
	}
	_, c2 := h.join("x", withFP(fpOf("rob2")))
	if _, ok := h.a.clients[c.session]; ok || c2.name != "Robert" {
		t.Fatal("same account did not replace")
	}
}

func TestSnapshotOrderAndVersions(t *testing.T) {
	h := newHarness(t, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	a := h.newChannel(admin, 0, "A")
	b := h.newChannel(admin, a, "B")
	h.newChannel(admin, b, "C")
	h.newChannel(admin, 0, "D")

	conn, c := h.join("bob")
	msgs := conn.all()
	if msgs[0].GetServerConfig() == nil {
		t.Fatalf("first message %v, want ServerConfig", msgs[0])
	}
	seen := map[uint32]bool{}
	i := 1
	for ; i < len(msgs) && msgs[i].GetChannelState() != nil; i++ {
		cs := msgs[i].GetChannelState()
		if cs.ChannelId != 0 && !seen[cs.GetParent()] {
			t.Fatalf("channel %d before its parent %d", cs.ChannelId, cs.GetParent())
		}
		if cs.CanEnter == nil || cs.Name == nil {
			t.Fatalf("snapshot ChannelState not full: %v", cs)
		}
		seen[cs.ChannelId] = true
	}
	if len(seen) != 5 {
		t.Fatalf("snapshot has %d channels, want 5", len(seen))
	}
	users := 0
	for ; i < len(msgs) && msgs[i].GetUserState() != nil; i++ {
		users++
	}
	if users != 2 {
		t.Fatalf("snapshot has %d users, want 2", users)
	}
	sync := msgs[i].GetServerSync()
	if sync == nil || sync.Session != uint32(c.session) || i != len(msgs)-1 {
		t.Fatalf("snapshot does not end with ServerSync: %v", msgs[i])
	}
	for _, m := range msgs[:i] {
		if m.StateVersion != 0 {
			t.Fatalf("snapshot message %v carries state_version", m)
		}
	}
	if msgs[i].StateVersion != h.a.version || msgs[i].StateVersion == 0 {
		t.Fatalf("ServerSync version %d, actor %d", msgs[i].StateVersion, h.a.version)
	}
	if conn.sends != 1 {
		t.Fatalf("snapshot took %d Sends, want 1 (atomic)", conn.sends)
	}

	// Deltas strictly increase for every observer.
	h.mustOK(c, &pb.UserStateChange{SelfMute: proto.Bool(true)})
	h.mustOK(c, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(a))})
	h.mustOK(admin, &pb.ChannelUpdate{ChannelId: uint32(b), Name: proto.String("B2")})
	h.join("carol")
	for _, cl := range []*client{admin, c} {
		last := uint64(0)
		for _, m := range cl.conn.(*tconn).all() {
			if m.StateVersion == 0 {
				continue
			}
			if m.StateVersion <= last {
				t.Fatalf("session %d: state_version %d after %d (%v)", cl.session, m.StateVersion, last, m)
			}
			last = m.StateVersion
		}
	}
}

func TestReplaced(t *testing.T) {
	h := newHarness(t, nil)
	conn1, c1 := h.join("alice")
	obsConn, _ := h.join("obs")
	mark := obsConn.mark()
	_, c2 := h.join("alice")
	if conn1.closed != wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_REPLACED) {
		t.Fatalf("old session closed with %v", conn1.closed)
	}
	if _, ok := h.a.clients[c1.session]; ok || c2.session == c1.session {
		t.Fatal("old session still registered")
	}
	var removed bool
	for _, m := range obsConn.since(mark) {
		if r := m.GetUserRemoved(); r != nil && r.Session == uint32(c1.session) && r.Reason == pb.RemoveReason_REMOVE_REASON_REPLACED {
			removed = true
		}
	}
	if !removed {
		t.Fatal("observer did not see UserRemoved REPLACED")
	}
}

func TestMoveAndMaxUsers(t *testing.T) {
	h := newHarness(t, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	small := h.newChannel(admin, 0, "Small")
	h.mustOK(admin, &pb.ChannelUpdate{ChannelId: uint32(small), MaxUsers: proto.Uint32(1)})
	_, a := h.join("a")
	bconn, b := h.join("b")
	h.mustOK(a, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(small))})
	if a.channel != small {
		t.Fatal("a not moved")
	}
	mark := bconn.mark()
	if got := h.code(b, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(small))}); got != pb.Code_CODE_CHANNEL_FULL {
		t.Fatalf("got %v, want CHANNEL_FULL", got)
	}
	if len(userStates(bconn.since(mark), b.session)) != 0 {
		t.Fatal("failed move broadcast a delta")
	}
	// Moving someone else needs Move.
	if got := h.code(b, &pb.UserStateChange{Session: uint32(a.session), ChannelId: proto.Uint32(0)}); got != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("move other: got %v", got)
	}
	// Admin (Write) may exceed the limit and move others.
	h.mustOK(admin, &pb.UserStateChange{Session: uint32(b.session), ChannelId: proto.Uint32(uint32(small))})
	if b.channel != small {
		t.Fatal("admin move failed")
	}
	// Enter denied by ACL.
	locked := h.newChannel(admin, 0, "Locked")
	h.a.chans[locked].acl.Entries = []model.ACLEntry{{ApplyHere: true, ApplySubs: true, Group: "all", Deny: model.PermEnter}}
	h.a.aclChanged()
	r := h.do(a, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(locked))}).GetResult()
	if r.Code != pb.Code_CODE_PERMISSION_DENIED || model.Perm(r.Permission) != model.PermEnter || r.ChannelId != uint32(locked) {
		t.Fatalf("enter locked: %v", r)
	}
	if !h.a.enterRestricted[locked] {
		t.Fatal("enter_restricted not set")
	}
}

func TestMuteDeafenPermissionsAndImplications(t *testing.T) {
	h := newHarness(t, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	_, a := h.join("a")
	_, b := h.join("b")
	if got := h.code(b, &pb.UserStateChange{Session: uint32(a.session), Mute: proto.Bool(true)}); got != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("mute other: %v", got)
	}
	h.mustOK(admin, &pb.UserStateChange{Session: uint32(a.session), Deaf: proto.Bool(true)})
	if !a.deaf || !a.mute {
		t.Fatal("deaf should imply mute")
	}
	h.mustOK(admin, &pb.UserStateChange{Session: uint32(a.session), Mute: proto.Bool(false)})
	if a.deaf || a.mute {
		t.Fatal("unmute should undeafen")
	}
	// Self flags are independent: self-deaf does not self-mute, and
	// unmuting does not undeafen.
	h.mustOK(a, &pb.UserStateChange{SelfDeaf: proto.Bool(true)})
	if !a.selfDeaf || a.selfMute {
		t.Fatalf("self deaf: selfDeaf=%v selfMute=%v, want true false", a.selfDeaf, a.selfMute)
	}
	h.mustOK(a, &pb.UserStateChange{SelfMute: proto.Bool(true)})
	h.mustOK(a, &pb.UserStateChange{SelfMute: proto.Bool(false)})
	if !a.selfDeaf || a.selfMute {
		t.Fatalf("self unmute: selfDeaf=%v selfMute=%v, want true false", a.selfDeaf, a.selfMute)
	}
	h.mustOK(a, &pb.UserStateChange{SelfDeaf: proto.Bool(false)})
	if a.selfDeaf || a.selfMute {
		t.Fatalf("self undeaf: selfDeaf=%v selfMute=%v", a.selfDeaf, a.selfMute)
	}
	h.mustOK(a, &pb.UserStateChange{SelfMute: proto.Bool(true)})
	h.mustOK(a, &pb.UserStateChange{SelfDeaf: proto.Bool(true)})
	h.mustOK(a, &pb.UserStateChange{SelfDeaf: proto.Bool(false)})
	if !a.selfMute {
		t.Fatal("undeafening should leave self mute alone")
	}
	h.mustOK(a, &pb.UserStateChange{SelfMute: proto.Bool(false)})
	if got := h.code(a, &pb.UserStateChange{Session: uint32(b.session), SelfMute: proto.Bool(true)}); got != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("self field on other: %v", got)
	}
	if got := h.code(a, &pb.UserStateChange{Recording: proto.Bool(true)}); got != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("recording disallowed: %v", got)
	}
	// Protected superuser.
	if got := h.code(a, &pb.UserStateChange{Session: uint32(admin.session), Mute: proto.Bool(true)}); got != pb.Code_CODE_ADMIN_PROTECTED {
		t.Fatalf("mute admin: %v", got)
	}
}

func TestCommentInlineAndBlob(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.InlineTextThreshold = 8; c.MaxCommentLength = 20 })
	conn, a := h.join("a")
	h.mustOK(a, &pb.UserStateChange{Comment: proto.String("short")})
	if us := userStates(conn.all(), a.session); us[len(us)-1].GetComment() != "short" {
		t.Fatalf("inline comment not sent: %v", us[len(us)-1])
	}
	h.mustOK(a, &pb.UserStateChange{Comment: proto.String("a longer comment")})
	last := userStates(conn.all(), a.session)
	us := last[len(last)-1]
	if us.Comment != nil || len(us.CommentHash) != 32 {
		t.Fatalf("long comment should go by hash: %v", us)
	}
	var h32 model.Hash
	copy(h32[:], us.CommentHash)
	if b, err := h.st.GetBlob(ctxT(t), h32); err != nil || string(b.Data) != "a longer comment" {
		t.Fatalf("comment blob: %v %q", err, b.Data)
	}
	if got := h.code(a, &pb.UserStateChange{Comment: proto.String("this comment is far too long")}); got != pb.Code_CODE_TEXT_TOO_LONG {
		t.Fatalf("too long: %v", got)
	}
}

func TestListening(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.MaxListenersPerUser = 1 })
	_, admin := h.join("admin")
	h.admin(admin)
	x := h.newChannel(admin, 0, "X")
	y := h.newChannel(admin, 0, "Y")
	aconn, a := h.join("a")
	bconn, _ := h.join("b")
	bm := bconn.mark()
	h.mustOK(a, &pb.UserStateChange{ListeningAdd: []uint32{uint32(x)}, ListeningVolume: map[uint32]float32{uint32(x): 0.5}})
	if a.listening[x] != 0.5 {
		t.Fatalf("listening %v", a.listening)
	}
	if got := h.code(a, &pb.UserStateChange{ListeningAdd: []uint32{uint32(y)}}); got != pb.Code_CODE_USER_LISTENER_LIMIT {
		t.Fatalf("limit: %v", got)
	}
	// Volume only to self.
	self := userStates(aconn.all(), a.session)
	if self[len(self)-1].ListeningVolume[uint32(x)] != 0.5 {
		t.Fatal("self did not get listening_volume")
	}
	for _, us := range userStates(bconn.since(bm), a.session) {
		if len(us.ListeningVolume) != 0 {
			t.Fatal("others got listening_volume")
		}
	}
	// Listen permission.
	h.a.chans[y].acl.Entries = []model.ACLEntry{{ApplyHere: true, Group: "all", Deny: model.PermListen}}
	h.a.aclChanged()
	h.mustOK(a, &pb.UserStateChange{ListeningRemove: []uint32{uint32(x)}})
	if got := h.code(a, &pb.UserStateChange{ListeningAdd: []uint32{uint32(y)}}); got != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("listen denied: %v", got)
	}
	// Removing a listened channel stops the listener.
	h.mustOK(a, &pb.UserStateChange{ListeningAdd: []uint32{uint32(x)}})
	h.mustOK(admin, &pb.ChannelRemove{ChannelId: uint32(x)})
	if len(a.listening) != 0 {
		t.Fatal("listener survived channel removal")
	}
}

func TestTemporaryChannelCleanup(t *testing.T) {
	h := newHarness(t, nil)
	_, a := h.join("a")
	obs, _ := h.join("obs")
	r := h.do(a, &pb.ChannelCreate{Parent: 0, Name: "tmp", Temporary: true}).GetResult()
	if r.Code != pb.Code_CODE_OK {
		t.Fatalf("create temp: %v", r)
	}
	tmp := model.ChannelID(r.ChannelId)
	if a.channel != tmp {
		t.Fatal("creator not moved into temp channel")
	}
	// Temp channels cannot hold permanent children.
	if got := h.code(a, &pb.ChannelCreate{Parent: uint32(tmp), Name: "perm"}); got != pb.Code_CODE_PERMISSION_DENIED && got != pb.Code_CODE_TEMPORARY_CHANNEL {
		t.Fatalf("permanent child of temp: %v", got)
	}
	r2 := h.do(a, &pb.ChannelCreate{Parent: uint32(tmp), Name: "inner", Temporary: true}).GetResult()
	inner := model.ChannelID(r2.ChannelId)
	if a.channel != inner {
		t.Fatal("not moved into inner")
	}
	if _, err := h.st.Channels(ctxT(t)); err != nil {
		t.Fatal(err)
	}
	chs, _ := h.st.Channels(ctxT(t))
	if len(chs) != 1 {
		t.Fatalf("temporary channels were persisted: %v", chs)
	}
	mark := obs.mark()
	h.mustOK(a, &pb.UserStateChange{ChannelId: proto.Uint32(0)})
	if _, ok := h.a.chans[inner]; ok {
		t.Fatal("inner temp channel not removed")
	}
	if _, ok := h.a.chans[tmp]; ok {
		t.Fatal("outer temp channel not removed (upward walk)")
	}
	var removed []uint32
	for _, m := range obs.since(mark) {
		if cr := m.GetChannelRemoved(); cr != nil {
			removed = append(removed, cr.ChannelId)
		}
	}
	if !slices.Equal(removed, []uint32{uint32(inner), uint32(tmp)}) {
		t.Fatalf("ChannelRemoved order %v", removed)
	}
	// Disconnect also cleans up.
	h.do(a, &pb.ChannelCreate{Parent: 0, Name: "tmp2", Temporary: true})
	t2 := a.channel
	h.a.handle(&Leave{Session: a.session, Reason: pb.RemoveReason_REMOVE_REASON_LEFT})
	if _, ok := h.a.chans[t2]; ok {
		t.Fatal("temp channel survived its last user leaving")
	}
}

func TestSuppressWithoutSpeak(t *testing.T) {
	h := newHarness(t, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	quiet := h.newChannel(admin, 0, "Quiet")
	h.a.chans[quiet].acl.Entries = []model.ACLEntry{{ApplyHere: true, ApplySubs: true, Group: "all", Deny: model.PermSpeak}}
	h.a.aclChanged()
	conn, a := h.join("a")
	h.mustOK(a, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(quiet))})
	if !a.suppress {
		t.Fatal("not suppressed without Speak")
	}
	us := userStates(conn.all(), a.session)
	if !us[len(us)-1].GetSuppress() {
		t.Fatal("suppress not in move delta")
	}
	if _, err := h.a.opts.Router.Snapshot().Recipients(a.session, 0); err == nil {
		t.Fatal("suppressed user may transmit")
	}
	// Lifting the ACL un-suppresses on flush.
	h.a.chans[quiet].acl.Entries = nil
	h.a.aclChanged()
	h.a.afterDrain()
	if a.suppress {
		t.Fatal("suppress not lifted after ACL change")
	}
	var flush bool
	for _, m := range conn.all() {
		if m.GetPermission().GetFlush() {
			flush = true
		}
	}
	if !flush {
		t.Fatal("no PermissionInfo{flush}")
	}
}

func TestChannelCRUDLinksCycles(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.ChannelNestingLimit = 3; c.ChannelCountLimit = 6 })
	_, admin := h.join("admin")
	h.admin(admin)
	_, user := h.join("user")
	if got := h.code(user, &pb.ChannelCreate{Parent: 0, Name: "nope"}); got != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("unprivileged create: %v", got)
	}
	a := h.newChannel(admin, 0, "A")
	b := h.newChannel(admin, a, "B")
	c := h.newChannel(admin, b, "C")
	if got := h.code(admin, &pb.ChannelCreate{Parent: uint32(c), Name: "D"}); got != pb.Code_CODE_NESTING_LIMIT {
		t.Fatalf("nesting: %v", got)
	}
	if got := h.code(admin, &pb.ChannelCreate{Parent: 0, Name: "a"}); got != pb.Code_CODE_INVALID_CHANNEL_NAME {
		t.Fatalf("duplicate sibling name: %v", got)
	}
	if got := h.code(admin, &pb.ChannelCreate{Parent: 0, Name: "bad/name"}); got != pb.Code_CODE_INVALID_CHANNEL_NAME {
		t.Fatalf("regex: %v", got)
	}
	// Cycles.
	if got := h.code(admin, &pb.ChannelUpdate{ChannelId: uint32(a), Parent: proto.Uint32(uint32(c))}); got != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("cycle: %v", got)
	}
	if got := h.code(admin, &pb.ChannelUpdate{ChannelId: uint32(a), Parent: proto.Uint32(uint32(a))}); got != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("self parent: %v", got)
	}
	// Reparent C to root; persisted.
	h.mustOK(admin, &pb.ChannelUpdate{ChannelId: uint32(c), Parent: proto.Uint32(0), Name: proto.String("C2"), Position: proto.Int32(5)})
	chs, _ := h.st.Channels(ctxT(t))
	var stored model.Channel
	for _, ch := range chs {
		if ch.ID == c {
			stored = ch
		}
	}
	if stored.Parent != 0 || stored.Name != "C2" || stored.Position != 5 {
		t.Fatalf("stored %+v", stored)
	}
	// Count limit: root, A, B, C2 + 2 more = 6.
	h.newChannel(admin, 0, "E")
	h.newChannel(admin, 0, "F")
	if got := h.code(admin, &pb.ChannelCreate{Parent: 0, Name: "G"}); got != pb.Code_CODE_CHANNEL_COUNT_LIMIT {
		t.Fatalf("count: %v", got)
	}
	// Links need LinkChannel on both.
	if got := h.code(user, &pb.ChannelUpdate{ChannelId: uint32(a), LinksAdd: []uint32{uint32(c)}}); got != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("link unprivileged: %v", got)
	}
	h.mustOK(admin, &pb.ChannelUpdate{ChannelId: uint32(a), LinksAdd: []uint32{uint32(c)}})
	if _, ok := h.a.chans[c].links[a]; !ok {
		t.Fatal("link not symmetric")
	}
	links, _ := h.st.Links(ctxT(t))
	if len(links) != 1 {
		t.Fatalf("stored links %v", links)
	}
	// Linked channels share target-0 voice.
	_, u2 := h.join("u2")
	h.mustOK(user, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(a))})
	h.mustOK(u2, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(c))})
	rc, err := h.a.opts.Router.Snapshot().Recipients(user.session, 0)
	if err != nil || len(rc) != 1 || rc[0].Session != u2.session {
		t.Fatalf("linked recipients %v %v", rc, err)
	}
	h.mustOK(admin, &pb.ChannelUpdate{ChannelId: uint32(c), LinksRemove: []uint32{uint32(a)}})
	if len(h.a.chans[a].links) != 0 {
		t.Fatal("unlink failed")
	}
	// Remove A: B goes too, users in it move to root.
	h.mustOK(user, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(b))})
	h.mustOK(admin, &pb.ChannelRemove{ChannelId: uint32(a)})
	if _, ok := h.a.chans[b]; ok || user.channel != 0 {
		t.Fatalf("subtree not removed / user not moved: channel %d", user.channel)
	}
	if got := h.code(admin, &pb.ChannelRemove{ChannelId: 0}); got != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("remove root: %v", got)
	}
	chs, _ = h.st.Channels(ctxT(t))
	for _, ch := range chs {
		if ch.ID == a || ch.ID == b {
			t.Fatal("removed channel still stored")
		}
	}
}

func TestCreatorJoinsAdminGroup(t *testing.T) {
	h := newHarness(t, nil)
	id, _ := h.st.CreateUser(ctxT(t), model.RegisteredUser{Name: "reg"}, model.UserKey{Fingerprint: fpOf("reg")})
	_, c := h.join("reg")
	if c.userID != id {
		t.Fatal("not registered")
	}
	// Give everyone MakeChannel at root for this test.
	root := h.a.chans[0]
	root.acl.Entries = append(root.acl.Entries, model.ACLEntry{ApplyHere: true, ApplySubs: true, Group: "all", Grant: model.PermMakeChannel})
	h.a.aclChanged()
	ch := h.newChannel(c, 0, "Mine")
	if !h.a.has(c, ch, model.PermWrite) {
		t.Fatal("creator cannot administer own channel")
	}
	acls, _ := h.st.ACLs(ctxT(t))
	if g := acls[ch].Groups; len(g) != 1 || g[0].Name != store.AdminGroup {
		t.Fatalf("stored groups %v", g)
	}
}

func TestTextRoutingAndPerms(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.TextMessageLength = 10 })
	_, admin := h.join("admin")
	h.admin(admin)
	room := h.newChannel(admin, 0, "Room")
	sub := h.newChannel(admin, room, "Sub")
	aconn, a := h.join("a")
	bconn, b := h.join("b")
	cconn, c := h.join("c")
	h.mustOK(b, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(room))})
	h.mustOK(c, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(sub))})
	texts := func(conn *tconn) []string {
		var out []string
		for _, m := range conn.all() {
			if tm := m.GetText(); tm != nil {
				out = append(out, tm.Message)
			}
		}
		return out
	}
	h.mustOK(a, &pb.TextMessageSend{ChannelIds: []uint32{uint32(room)}, Message: "room"})
	h.mustOK(a, &pb.TextMessageSend{TreeIds: []uint32{uint32(room)}, Message: "tree"})
	h.mustOK(a, &pb.TextMessageSend{Sessions: []uint32{uint32(c.session)}, Message: "dm"})
	if got := texts(bconn); !slices.Equal(got, []string{"room", "tree"}) {
		t.Fatalf("b got %v", got)
	}
	if got := texts(cconn); !slices.Equal(got, []string{"tree", "dm"}) {
		t.Fatalf("c got %v", got)
	}
	if got := texts(aconn); len(got) != 0 {
		t.Fatalf("sender got its own messages %v", got)
	}
	if got := h.code(a, &pb.TextMessageSend{ChannelIds: []uint32{0}, Message: "01234567890"}); got != pb.Code_CODE_TEXT_TOO_LONG {
		t.Fatalf("too long: %v", got)
	}
	h.a.chans[sub].acl.Entries = []model.ACLEntry{{ApplyHere: true, Group: "all", Deny: model.PermTextMessage}}
	h.a.aclChanged()
	if got := h.code(a, &pb.TextMessageSend{TreeIds: []uint32{uint32(room)}, Message: "x"}); got != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("tree with denied sub: %v", got)
	}
	if got := h.code(a, &pb.TextMessageSend{Sessions: []uint32{uint32(c.session)}, Message: "x"}); got != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("dm into denied channel: %v", got)
	}
	if got := h.code(a, &pb.TextMessageSend{Sessions: []uint32{999}, Message: "x"}); got != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("unknown session: %v", got)
	}
	if got := h.code(a, &pb.TextMessageSend{ChannelIds: []uint32{0}, Message: "x", Attachments: [][]byte{{1, 2}}}); got != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("bad attachment: %v", got)
	}
	// An attachment must name a stored blob.
	if got := h.code(a, &pb.TextMessageSend{ChannelIds: []uint32{uint32(room)}, Message: "x", Attachments: [][]byte{make([]byte, 32)}}); got != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("unknown attachment: %v", got)
	}
	stored, err := h.a.putBlob([]byte("attached file"), "text/plain")
	if err != nil {
		t.Fatal(err)
	}
	att := stored[:]
	h.mustOK(a, &pb.TextMessageSend{ChannelIds: []uint32{uint32(room)}, Message: "att", Attachments: [][]byte{att}})
	all := bconn.all()
	if tm := all[len(all)-1].GetText(); tm == nil || len(tm.Attachments) != 1 || tm.Actor != uint32(a.session) {
		t.Fatalf("attachment not passed through: %v", all[len(all)-1])
	}
}

func TestVoiceTargetsReachRouter(t *testing.T) {
	h := newHarness(t, nil)
	_, admin := h.join("admin")
	h.admin(admin)
	far := h.newChannel(admin, 0, "Far")
	_, a := h.join("a")
	_, b := h.join("b")
	_, c := h.join("c")
	h.mustOK(c, &pb.UserStateChange{ChannelId: proto.Uint32(uint32(far))})
	snap := h.a.opts.Router.Snapshot()
	if rc, _ := snap.Recipients(a.session, 0); len(rc) != 2 { // admin + b in root
		t.Fatalf("normal recipients %v", rc)
	}
	if _, err := snap.Recipients(a.session, 1); err == nil {
		t.Fatal("undefined target routes")
	}
	h.mustOK(a, &pb.VoiceTargetSet{Id: 1, Targets: []*pb.VoiceTargetSet_Target{{Sessions: []uint32{uint32(b.session)}}}})
	h.mustOK(a, &pb.VoiceTargetSet{Id: 2, Targets: []*pb.VoiceTargetSet_Target{{ChannelId: proto.Uint32(uint32(far))}}})
	snap = h.a.opts.Router.Snapshot()
	rc, err := snap.Recipients(a.session, 1)
	if err != nil || len(rc) != 1 || rc[0].Session != b.session || rc[0].Context != wire.ContextWhisper {
		t.Fatalf("whisper %v %v", rc, err)
	}
	rc, err = snap.Recipients(a.session, 2)
	if err != nil || len(rc) != 1 || rc[0].Session != c.session || rc[0].Context != wire.ContextShout {
		t.Fatalf("shout %v %v", rc, err)
	}
	if got := h.code(a, &pb.VoiceTargetSet{Id: 31}); got != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("id 31: %v", got)
	}
	h.mustOK(a, &pb.VoiceTargetSet{Id: 1})
	if _, err := h.a.opts.Router.Snapshot().Recipients(a.session, 1); err == nil {
		t.Fatal("cleared target still routes")
	}
	// Deafened recipients are excluded.
	h.mustOK(b, &pb.UserStateChange{SelfDeaf: proto.Bool(true)})
	if rc, _ := h.a.opts.Router.Snapshot().Recipients(a.session, 0); len(rc) != 1 {
		t.Fatalf("deaf recipient still routed: %v", rc)
	}
}

func TestSlowConsumerRemoved(t *testing.T) {
	h := newHarness(t, nil)
	slowConn, slow := h.join("slow")
	obs, _ := h.join("obs")
	_, a := h.join("a")
	slowConn.mu.Lock()
	slowConn.full = true
	slowConn.mu.Unlock()
	mark := obs.mark()
	h.mustOK(a, &pb.UserStateChange{SelfMute: proto.Bool(true)})
	if _, ok := h.a.clients[slow.session]; ok {
		t.Fatal("slow consumer not removed")
	}
	if slowConn.closed != wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_SLOW_CONSUMER) {
		t.Fatalf("closed %v", slowConn.closed)
	}
	var seen bool
	for _, m := range obs.since(mark) {
		if r := m.GetUserRemoved(); r != nil && r.Reason == pb.RemoveReason_REMOVE_REASON_SLOW_CONSUMER {
			seen = true
		}
	}
	if !seen {
		t.Fatal("no UserRemoved SLOW_CONSUMER")
	}
}

func TestIdleTimeout(t *testing.T) {
	h := newHarness(t, nil)
	idleConn, idle := h.join("idle")
	_, busy := h.join("busy")
	h.now = h.now.Add(50 * time.Second)
	h.mustOK(busy, &pb.UserStateChange{SelfMute: proto.Bool(true)})
	h.now = h.now.Add(20 * time.Second)
	h.a.tick(h.now)
	if _, ok := h.a.clients[idle.session]; ok {
		t.Fatal("idle session not removed")
	}
	if idleConn.closed != wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_TIMEOUT) {
		t.Fatalf("closed %v", idleConn.closed)
	}
	if _, ok := h.a.clients[busy.session]; !ok {
		t.Fatal("active session removed")
	}
}

func TestPermissionQuery(t *testing.T) {
	h := newHarness(t, nil)
	_, a := h.join("a")
	m := h.do(a, &pb.PermissionQuery{ChannelId: 0})
	pi := m.GetPermission()
	if pi == nil || !model.Perm(pi.Permissions).Has(model.PermDefault|model.PermCached) {
		t.Fatalf("PermissionInfo %v", m)
	}
	if got := h.code(a, &pb.PermissionQuery{ChannelId: 77}); got != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("unknown channel: %v", got)
	}
}

func TestBootstrapTokenArmedOnce(t *testing.T) {
	h := newHarness(t, nil)
	if h.a.BootstrapToken() != "test-admin-token" || !h.a.bootstrapTokenOK("test-admin-token") || h.a.bootstrapTokenOK("x") {
		t.Fatal("token not armed")
	}
	if err := h.a.spendBootstrapToken(); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.CreateUser(ctxT(t), model.RegisteredUser{Name: "x"}, model.UserKey{Fingerprint: fpOf("x")}); err != nil {
		t.Fatal(err)
	}
	cfg := *h.cfg
	cfg.AdminToken = ""
	a2, err := New(Options{Config: &cfg, Store: h.st, Router: h.a.opts.Router, Logger: discardLogger()})
	if err != nil {
		t.Fatal(err)
	}
	defer a2.seen.Close()
	if a2.BootstrapToken() != "" {
		t.Fatal("token re-armed after bootstrap")
	}
}

func TestRunShutdown(t *testing.T) {
	h := newHarness(t, nil)
	ctx, cancel := contextWithCancel()
	errc := make(chan error, 1)
	go func() { errc <- h.a.Run(ctx) }()
	conn := &tconn{t: t, sink: nopSink{}}
	done := make(chan JoinResult, 1)
	if err := h.a.Submit(ctxT(t), &Join{Conn: conn, Hello: &pb.Hello{}, Auth: &pb.Authenticate{Username: "x"}, Fingerprint: fpOf("x"), Done: done}); err != nil {
		t.Fatal(err)
	}
	if r := <-done; r.Session == 0 {
		t.Fatalf("join via Run: %+v", r)
	}
	sum := make(chan Summary, 1)
	_ = h.a.Submit(ctxT(t), &Inspect{Done: sum})
	if s := <-sum; s.Sessions != 1 || s.Channels != 1 {
		t.Fatalf("summary %+v", s)
	}
	cancel()
	if err := <-errc; err != nil {
		t.Fatal(err)
	}
	if conn.closed != wire.RemoveCode(pb.RemoveReason_REMOVE_REASON_SHUTDOWN) {
		t.Fatalf("closed %v", conn.closed)
	}
	if err := h.a.Submit(ctxT(t), &Inspect{Done: sum}); err != ErrStopped {
		t.Fatalf("submit after stop: %v", err)
	}
}
