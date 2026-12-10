package state

import (
	"reflect"
	"strings"
	"testing"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store/memstore"
	"google.golang.org/protobuf/proto"
)

// serverConfigs returns the ServerConfig messages in msgs.
func serverConfigs(msgs []*pb.ServerMessage) []*pb.ServerConfig {
	var out []*pb.ServerConfig
	for _, m := range msgs {
		if sc := m.GetServerConfig(); sc != nil {
			out = append(out, sc)
		}
	}
	return out
}

func storedSettings(t *testing.T, h *harness) map[string]string {
	t.Helper()
	m, err := h.st.ConfigValues(ctxT(t))
	if err != nil {
		t.Fatal(err)
	}
	return m
}

// Only Write in root may change settings, and never a bridged session.
func TestServerConfigSetPermission(t *testing.T) {
	h := newHarness(t, nil)
	_, bob := h.join("bob")
	_, classic := h.join("classic", asBridged())
	h.admin(classic)
	set := &pb.ServerConfigSet{MaxUsers: proto.Uint32(5)}

	r := aclDo(h, bob, set).GetResult()
	if r.GetCode() != pb.Code_CODE_PERMISSION_DENIED || model.Perm(r.Permission) != model.PermWrite || r.ChannelId != 0 {
		t.Fatalf("non-admin: %v", r)
	}
	if code := aclCode(h, classic, set); code != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("bridged admin: %v", code)
	}
	if h.a.Config().MaxUsers != 100 || len(storedSettings(t, h)) != 0 {
		t.Fatal("a refused request changed something")
	}

	// Write in root through the ACL (not only a superuser) is enough.
	aclOK(h, h.adminClient(), &pb.AclSet{ChannelId: 0, InheritAcls: true, Acls: []*pb.AclEntry{
		groupEntry("all", true, true, model.PermWrite, 0),
	}})
	aclOK(h, bob, set)
	if h.a.Config().MaxUsers != 5 {
		t.Fatal("not applied")
	}
}

// adminClient joins a superuser.
func (h *harness) adminClient() *client {
	_, c := h.join("root-admin")
	h.admin(c)
	return c
}

// A change applies at once, is stored, and reaches everyone as a complete
// ServerConfig (with the welcome text and the actor) before the Result.
func TestServerConfigSetAppliesLive(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.WelcomeText = "flag welcome" })
	aConn, alice := h.join("alice")
	bConn, bob := h.join("bob")
	h.admin(alice)
	am, bm := aConn.mark(), bConn.mark()

	aclOK(h, alice, &pb.ServerConfigSet{
		ServerName:          proto.String("Den"),
		MaxUsers:            proto.Uint32(3),
		TextMessageLength:   proto.Uint32(10),
		AllowRecording:      proto.Bool(true),
		MaxBandwidth:        proto.Uint32(64000),
		ChannelNestingLimit: proto.Uint32(1),
		RegisteredOnly:      proto.Bool(true),
		WelcomeText:         proto.String("new **welcome**"),
	})

	for name, msgs := range map[string][]*pb.ServerMessage{"alice": aConn.since(am), "bob": bConn.since(bm)} {
		scs := serverConfigs(msgs)
		if len(scs) != 1 {
			t.Fatalf("%s got %d ServerConfigs", name, len(scs))
		}
		sc := scs[0]
		if sc.ServerName != "Den" || sc.MaxUsers != 3 || sc.TextMessageLength != 10 || !sc.AllowRecording ||
			sc.MaxBandwidth != 64000 || sc.ChannelNestingLimit != 1 || !sc.RegisteredOnly ||
			sc.GetWelcomeText() != "new **welcome**" || sc.Actor != uint32(alice.session) {
			t.Fatalf("%s: ServerConfig %v", name, sc)
		}
		// Untouched values are still there: the message is complete.
		if sc.MessageBurst != 5 || sc.MaxCommentLength != 5000 || !sc.GetScreenShare().GetEnabled() {
			t.Fatalf("%s: incomplete ServerConfig %v", name, sc)
		}
	}
	msgs := aConn.since(am)
	if msgs[len(msgs)-1].GetResult() == nil || msgs[0].GetServerConfig() == nil {
		t.Fatal("ServerConfig must come before the Result")
	}

	// In effect for every check, at once.
	if code := aclCode(h, bob, &pb.TextMessageSend{Message: "longer than ten", ChannelIds: []uint32{0}}); code != pb.Code_CODE_TEXT_TOO_LONG {
		t.Fatalf("long text: %v", code)
	}
	if code := aclCode(h, alice, &pb.ChannelCreate{Parent: uint32(h.newChannel(alice, 0, "a")), Name: "b"}); code != pb.Code_CODE_NESTING_LIMIT {
		t.Fatalf("nesting: %v", code)
	}
	aclOK(h, bob, &pb.UserStateChange{Recording: proto.Bool(true)})
	if res, _ := h.tryJoin("carol"); res.Reject.GetReason() != pb.RejectReason_REJECT_REASON_REGISTERED_ONLY {
		t.Fatalf("registered only: %+v", res)
	}
	aclOK(h, alice, &pb.ServerConfigSet{RegisteredOnly: proto.Bool(false)})
	h.join("carol")
	if res, _ := h.tryJoin("dave"); res.Reject.GetReason() != pb.RejectReason_REJECT_REASON_SERVER_FULL {
		t.Fatalf("max users: %+v", res)
	}
	if got := h.a.Config(); got.ServerName != "Den" || got.MaxBandwidth != 64000 {
		t.Fatalf("Config() = %+v", got)
	}
	// A later joiner gets the new values and welcome text in its snapshot.
	aclOK(h, alice, &pb.ServerConfigSet{MaxUsers: proto.Uint32(10)})
	eConn, _ := h.join("erin")
	var sync *pb.ServerSync
	var sc *pb.ServerConfig
	for _, m := range eConn.all() {
		if m.GetServerSync() != nil {
			sync = m.GetServerSync()
		}
		if m.GetServerConfig() != nil {
			sc = m.GetServerConfig()
		}
	}
	if sync.GetWelcomeText() != "new **welcome**" || sc.GetMaxUsers() != 10 || sc.GetServerName() != "Den" || sc.WelcomeText != nil {
		t.Fatalf("snapshot: %v / %v", sc, sync)
	}

	want := map[string]string{
		"server-name": "Den", "max-users": "10", "text-message-length": "10", "allow-recording": "true",
		"max-bandwidth": "64000", "channel-nesting-limit": "1", "registered-only": "false",
		"welcome-text": "new **welcome**",
	}
	if got := storedSettings(t, h); !reflect.DeepEqual(got, want) {
		t.Fatalf("stored %v\nwant %v", got, want)
	}
}

// Out-of-range values, unknown or contradictory resets: INVALID_ARGUMENT
// naming the field, and nothing applied or stored.
func TestServerConfigSetValidation(t *testing.T) {
	h := newHarness(t, nil)
	conn, alice := h.join("alice")
	h.admin(alice)
	cases := []struct {
		field string
		m     *pb.ServerConfigSet
	}{
		{"max_users", &pb.ServerConfigSet{ServerName: proto.String("ok"), MaxUsers: proto.Uint32(0)}},
		{"max_users", &pb.ServerConfigSet{MaxUsers: proto.Uint32(config.MaxUsersLimit + 1)}},
		{"server_name", &pb.ServerConfigSet{ServerName: proto.String(" ")}},
		{"max_bandwidth", &pb.ServerConfigSet{MaxBandwidth: proto.Uint32(10)}},
		{"text_message_length", &pb.ServerConfigSet{TextMessageLength: proto.Uint32(0)}},
		{"max_attachment_bytes", &pb.ServerConfigSet{MaxAttachmentBytes: proto.Uint32(300 << 20)}},
		{"max_avatar_bytes", &pb.ServerConfigSet{MaxAvatarBytes: proto.Uint32(17 << 20)}},
		{"message_burst", &pb.ServerConfigSet{MessageBurst: proto.Uint32(0)}},
		{"message_limit", &pb.ServerConfigSet{MessageLimit: proto.Uint32(5000)}},
		{"channel_nesting_limit", &pb.ServerConfigSet{ChannelNestingLimit: proto.Uint32(0)}},
		{"welcome_text", &pb.ServerConfigSet{WelcomeText: proto.String(strings.Repeat("x", 5001))}},
		{"bogus", &pb.ServerConfigSet{ResetFields: []string{"bogus"}}},
		{"max_users", &pb.ServerConfigSet{MaxUsers: proto.Uint32(4), ResetFields: []string{"max_users"}}},
	}
	for _, tc := range cases {
		mark := conn.mark()
		r := aclDo(h, alice, tc.m).GetResult()
		if r.GetCode() != pb.Code_CODE_INVALID_ARGUMENT || !strings.Contains(r.Message, tc.field) {
			t.Errorf("%s: %v", tc.field, r)
		}
		if len(serverConfigs(conn.since(mark))) != 0 {
			t.Errorf("%s: ServerConfig sent for a refused request", tc.field)
		}
	}
	if h.a.Config().ServerName != "mumble-neo" || len(storedSettings(t, h)) != 0 {
		t.Fatal("a refused request changed something")
	}
	// An empty request changes nothing and says OK.
	mark := conn.mark()
	aclOK(h, alice, &pb.ServerConfigSet{})
	if len(serverConfigs(conn.since(mark))) != 0 {
		t.Fatal("empty request broadcast a ServerConfig")
	}
}

// A reset puts the flag value back and forgets the stored one.
func TestServerConfigSetReset(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.MaxUsers, c.WelcomeText = 50, "flag welcome" })
	conn, alice := h.join("alice")
	h.admin(alice)
	aclOK(h, alice, &pb.ServerConfigSet{MaxUsers: proto.Uint32(7), WelcomeText: proto.String("stored"), ServerName: proto.String("S")})
	mark := conn.mark()
	aclOK(h, alice, &pb.ServerConfigSet{ResetFields: []string{"max_users", "welcome_text"}})
	scs := serverConfigs(conn.since(mark))
	if len(scs) != 1 || scs[0].MaxUsers != 50 || scs[0].GetWelcomeText() != "flag welcome" || scs[0].ServerName != "S" {
		t.Fatalf("after reset: %v", scs)
	}
	if got := storedSettings(t, h); !reflect.DeepEqual(got, map[string]string{"server-name": "S"}) {
		t.Fatalf("stored %v", got)
	}
	// Resetting what is not stored is fine; the welcome text did not
	// change, so it is not repeated.
	mark = conn.mark()
	aclOK(h, alice, &pb.ServerConfigSet{ResetFields: []string{"welcome_text"}})
	if scs := serverConfigs(conn.since(mark)); len(scs) != 1 || scs[0].WelcomeText != nil {
		t.Fatalf("second reset: %v", scs)
	}
}

// Stored settings win over the flags at start; one that no longer fits is
// ignored (and kept).
func TestServerConfigStoredAtStart(t *testing.T) {
	st := memstore.New()
	ctx := ctxT(t)
	if err := st.UpdateConfigValues(ctx, map[string]string{
		"server-name": "Stored", "max-users": "2", "welcome-text": "stored welcome", "message-burst": "0",
	}, nil); err != nil {
		t.Fatal(err)
	}
	h := newHarnessStore(t, st, func(c *config.Config) { c.WelcomeTextFile = "/nonexistent/but/overridden" })
	conn, _ := h.join("alice")
	var sc *pb.ServerConfig
	var sync *pb.ServerSync
	for _, m := range conn.all() {
		if m.GetServerConfig() != nil {
			sc = m.GetServerConfig()
		}
		if m.GetServerSync() != nil {
			sync = m.GetServerSync()
		}
	}
	if sc.ServerName != "Stored" || sc.MaxUsers != 2 || sc.MessageBurst != 5 || sc.WelcomeText != nil || sc.Actor != 0 {
		t.Fatalf("snapshot ServerConfig %v", sc)
	}
	if sync.WelcomeText != "stored welcome" {
		t.Fatalf("welcome %q", sync.WelcomeText)
	}
	if m, _ := st.ConfigValues(ctx); m["message-burst"] != "0" {
		t.Fatal("an ignored stored value was deleted")
	}
}

// Turning screen sharing off ends every live share; on again, shares work.
func TestServerConfigSetScreenShareOff(t *testing.T) {
	h, _ := shareHarness(t, nil)
	aConn, alice := h.join("alice", capable())
	_, bob := h.join("bob", capable())
	h.admin(alice)
	startShare(h, bob)
	mark := aConn.mark()
	aclOK(h, alice, &pb.ServerConfigSet{ScreenShareEnabled: proto.Bool(false)})
	if bob.share != nil || len(h.a.shares) != 0 {
		t.Fatal("share still live")
	}
	if s := lastShare(aConn.since(mark), bob.session); s == nil || s.ShareId != 0 {
		t.Fatalf("no end delta: %v", s)
	}
	if code := aclCode(h, bob, startMsg()); code != pb.Code_CODE_UNIMPLEMENTED {
		t.Fatalf("start while off: %v", code)
	}
	aclOK(h, alice, &pb.ServerConfigSet{ScreenShareEnabled: proto.Bool(true)})
	startShare(h, bob)
}
