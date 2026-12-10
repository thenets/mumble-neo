package state

import (
	"crypto/sha256"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store"
	"google.golang.org/protobuf/proto"
)

// Registration stops at -max-registered-users, for self-registration and
// for an admin registering someone else alike, with a code the client can
// name; raising the number at runtime admits the next one, the raised
// number is stored and wins over the flag after a restart, and 0 is no
// limit.
func TestRegistrationCap(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.MaxRegisteredUsers = 2 })
	admin := h.adminClient()
	_, a := h.join("a")
	_, b := h.join("b")
	_, c := h.join("c")
	_, d := h.join("d")
	h.register(a, a)
	h.register(admin, b)

	r := h.regDo(c, &pb.RegisterUser{}).GetResult()
	if r.GetCode() != pb.Code_CODE_REGISTRATION_LIMIT || !strings.Contains(r.GetMessage(), "2") {
		t.Fatalf("third self-registration: %v", r)
	}
	if c.userID != model.NoUser {
		t.Fatal("refused registration set the user id")
	}
	if code := h.regCode(admin, &pb.RegisterUser{Session: uint32(d.session)}); code != pb.Code_CODE_REGISTRATION_LIMIT {
		t.Fatalf("admin registering a third: %v", code)
	}
	if n, _ := h.st.UserCount(ctxT(t)); n != 2 {
		t.Fatalf("accounts = %d, want 2", n)
	}

	// The snapshot and every re-sent ServerConfig carry the number.
	conn := c.conn.(*tconn)
	mark := conn.mark()
	aclOK(h, admin, &pb.ServerConfigSet{MaxRegisteredUsers: proto.Uint32(3)})
	if scs := serverConfigs(conn.since(mark)); len(scs) != 1 || scs[0].MaxRegisteredUsers == nil || scs[0].GetMaxRegisteredUsers() != 3 {
		t.Fatalf("re-sent ServerConfig: %v", scs)
	}
	h.register(c, c)
	if code := h.regCode(d, &pb.RegisterUser{}); code != pb.Code_CODE_REGISTRATION_LIMIT {
		t.Fatalf("fourth at 3: %v", code)
	}
	if got := storedSettings(t, h)["max-registered-users"]; got != "3" {
		t.Fatalf("stored max-registered-users = %q", got)
	}
	if code := aclCode(h, admin, &pb.ServerConfigSet{MaxRegisteredUsers: proto.Uint32(config.MaxRegisteredUsersLimit + 1)}); code != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("out of range: %v", code)
	}

	// A restart on the same database keeps the admin's number over the flag.
	h2 := newHarnessStore(t, h.st, func(c *config.Config) { c.MaxRegisteredUsers = 2 })
	if got := h2.a.Config().MaxRegisteredUsers; got != 3 {
		t.Fatalf("after restart MaxRegisteredUsers = %d, want the stored 3", got)
	}
	conn2, _ := h2.join("e")
	var sc *pb.ServerConfig
	for _, m := range conn2.all() {
		if m.GetServerConfig() != nil {
			sc = m.GetServerConfig()
		}
	}
	if sc.GetMaxRegisteredUsers() != 3 {
		t.Fatalf("snapshot ServerConfig %v", sc)
	}

	// 0 = no limit.
	aclOK(h, admin, &pb.ServerConfigSet{MaxRegisteredUsers: proto.Uint32(0)})
	h.register(d, d)
}

// The admin bootstrap token registers its account even at the cap: it is
// how a locked-out server gets an admin back.
func TestRegistrationCapSparesBootstrapToken(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.MaxRegisteredUsers = 1 })
	_, a := h.join("a")
	h.register(a, a)
	_, boss := h.join("boss", withAuth(func(au *pb.Authenticate) { au.AdminBootstrapToken = "test-admin-token" }))
	if boss.userID == model.NoUser {
		t.Fatal("bootstrap token did not register past the cap")
	}
}

// An account not used for -account-retention is deleted with its keys, and
// the avatar only it kept is then collected. Online accounts, accounts
// named in an ACL (the admin group, any other group, a user entry) and
// accounts holding an -admin-fingerprints key stay, and so does one used
// within the period.
func TestAccountExpiry(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.AdminFingerprints = []string{string(fpOf("boss"))} })
	start := h.now
	reg := func(name string) (*client, model.UserID) {
		_, c := h.join(name)
		return c, h.register(c, c)
	}
	stale, staleID := reg("stale")
	if res := h.upload(stale, pb.BlobPurpose_BLOB_PURPOSE_AVATAR, 0, "image/png", pngBytes); res.Code != pb.Code_CODE_OK {
		t.Fatalf("avatar upload: %v", res)
	}
	avatar := model.Hash(sha256.Sum256(pngBytes))
	h.leave(stale)
	adm, admID := reg("adm")
	if err := h.a.grantAdmin(admID); err != nil {
		t.Fatal(err)
	}
	h.leave(adm)
	mod, modID := reg("mod")
	h.leave(mod)
	named, namedID := reg("named")
	h.leave(named)
	root := h.a.chans[model.RootChannel]
	acl := root.acl
	acl.Groups = append(slices.Clone(acl.Groups), model.Group{Name: "mods", Add: []model.UserID{modID}})
	acl.Entries = append(slices.Clone(acl.Entries), model.ACLEntry{ApplyHere: true, HasUser: true, UserID: namedID, Grant: model.PermSpeak})
	if err := h.st.SetACL(ctxT(t), model.RootChannel, acl); err != nil {
		t.Fatal(err)
	}
	root.acl = acl
	boss, bossID := reg("boss")
	h.leave(boss)
	_, onlineID := reg("online") // stays connected
	recent, recentID := reg("recent")
	h.leave(recent)
	h.now = start.Add(200 * 24 * time.Hour) // recent comes back after 200 days
	_, recent = h.join("recent")
	h.leave(recent)
	h.runActor()

	later := start.Add(366 * 24 * time.Hour)
	n, err := PruneAccounts(ctxT(t), h.a, h.st, later)
	if err != nil || n != 1 {
		t.Fatalf("PruneAccounts = %d, %v; want 1", n, err)
	}
	ctx := ctxT(t)
	if _, err := h.st.User(ctx, staleID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("stale account kept: %v", err)
	}
	if _, err := h.st.KeyByFingerprint(ctx, fpOf("stale")); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("stale account's key kept: %v", err)
	}
	for name, id := range map[string]model.UserID{"adm": admID, "mod": modID, "named": namedID, "boss": bossID, "online": onlineID, "recent": recentID} {
		if _, err := h.st.User(ctx, id); err != nil {
			t.Errorf("%s deleted: %v", name, err)
		}
	}
	if _, err := PruneBlobs(ctx, h.a, h.st, later.Add(h.cfg.BlobGCAge+time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.GetBlob(ctx, avatar); err == nil {
		t.Fatal("expired account's avatar blob was never collected")
	}

	// Past recent's own year it goes too; the others still stay.
	if n, err := PruneAccounts(ctx, h.a, h.st, start.Add(566*24*time.Hour)); err != nil || n != 1 {
		t.Fatalf("second sweep = %d, %v; want 1 (recent)", n, err)
	}
	if _, err := h.st.User(ctx, recentID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("recent kept past its year: %v", err)
	}
}

// -account-retention 0 never deletes an account.
func TestAccountExpiryDisabled(t *testing.T) {
	h := newHarness(t, func(c *config.Config) { c.AccountRetention = 0 })
	_, c := h.join("old")
	id := h.register(c, c)
	h.leave(c)
	h.runActor()
	if n, err := PruneAccounts(ctxT(t), h.a, h.st, h.now.Add(10*365*24*time.Hour)); err != nil || n != 0 {
		t.Fatalf("PruneAccounts = %d, %v; want 0", n, err)
	}
	if _, err := h.st.User(ctxT(t), id); err != nil {
		t.Fatalf("account deleted with retention off: %v", err)
	}
}

// Connecting counts as use, not only leaving: an account whose session
// outlived a crash (no leave recorded) still has the join time.
func TestAccountUseRecordedAtJoin(t *testing.T) {
	h := newHarness(t, nil)
	_, c := h.join("u")
	id := h.register(c, c)
	h.leave(c)
	h.now = h.now.Add(300 * 24 * time.Hour)
	h.join("u")
	if err := h.a.seen.Flush(ctxT(t)); err != nil {
		t.Fatal(err)
	}
	u, err := h.st.User(ctxT(t), id)
	if err != nil {
		t.Fatal(err)
	}
	if !u.LastUsed.Equal(h.now) {
		t.Fatalf("LastUsed = %v, want the join at %v", u.LastUsed, h.now)
	}
}
