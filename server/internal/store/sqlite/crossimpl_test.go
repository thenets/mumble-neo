package sqlite

// The cross-implementation round trip with the Rust store
// (core/neo-server/tests/cross_impl.rs). Both sides implement the same three
// operations on one database file; scripts/rust-port/store-roundtrip.sh
// chains them so each implementation reopens what the other wrote:
//
//   - seed:   a fresh database with boundary values (uint32 ids, int32
//     positions, all-ones permission masks, int64 times), every table filled.
//   - mutate: updates, deletes with their cascades, pending blobs (publish,
//     expiry, pruning), and writes that must fail as a whole (a duplicate name
//     or key leaves no user and no allocated id behind). Each result is
//     checked here.
//   - dump:   everything the store returns through its API, as text that the
//     Rust side writes byte for byte the same.
//
// Without NEO_XIMPL_OP the test is skipped. NEO_XIMPL_DB is the database
// file, NEO_XIMPL_OUT the dump file.

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"net/netip"
	"os"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/store"
)

const (
	xT0 = int64(1_700_000_000) * 1_000_000_000
	xT1 = xT0 + 1000*1_000_000_000
	// The largest uint32: channel and user ids, max_users.
	xMaxU32 = math.MaxUint32
)

func xh(n byte) model.Hash {
	var h model.Hash
	for i := range h {
		h[i] = n
	}
	return h
}

func xt(n int64) time.Time { return fromNS(n) }

func TestCrossImpl(t *testing.T) {
	op := os.Getenv("NEO_XIMPL_OP")
	if op == "" {
		t.Skip("NEO_XIMPL_OP not set (scripts/rust-port/store-roundtrip.sh)")
	}
	path := os.Getenv("NEO_XIMPL_DB")
	if path == "" {
		t.Fatal("NEO_XIMPL_DB not set")
	}
	ctx := context.Background()
	if op == "open-fails" {
		// Opening must fail with an error containing NEO_XIMPL_WANT (a
		// newer schema, a migration that fails).
		want := os.Getenv("NEO_XIMPL_WANT")
		s, err := OpenStore(ctx, path)
		if err == nil {
			s.Close()
			t.Fatalf("opened %s; want an error containing %q", path, want)
		}
		if want == "" || !strings.Contains(err.Error(), want) {
			t.Fatalf("error %q does not contain %q", err, want)
		}
		return
	}
	s, err := OpenStore(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := s.Close(); err != nil {
			t.Fatal(err)
		}
	}()
	switch op {
	case "seed":
		xSeed(t, ctx, s)
	case "mutate":
		xMutate(t, ctx, s)
	case "dump":
		out := os.Getenv("NEO_XIMPL_OUT")
		if out == "" {
			t.Fatal("NEO_XIMPL_OUT not set")
		}
		if err := os.WriteFile(out, []byte(xDump(t, ctx, s)), 0o644); err != nil {
			t.Fatal(err)
		}
	default:
		t.Fatalf("unknown NEO_XIMPL_OP %q", op)
	}
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func xSeed(t *testing.T, ctx context.Context, s *Store) {
	must(t, s.SetMeta(ctx, store.MetaAdminTokenHash, strings.Repeat("ab", 32)))
	must(t, s.SetMeta(ctx, "x.note", "héllo ☃ 'q\" \t end"))
	must(t, s.SetConfigValue(ctx, "max-users", "50"))
	must(t, s.SetConfigValue(ctx, "welcome-text", "<b>hi</b> ünïcödé"))
	must(t, s.SetConfigValue(ctx, "empty", ""))

	for _, ch := range []model.Channel{
		{ID: 1, Parent: 0, Name: "Lobby", Description: "d1", DescriptionHash: xh(1), Position: math.MinInt32, MaxUsers: xMaxU32, InheritACL: true},
		{ID: 2, Parent: 1, Name: "Sub ☃", Position: math.MaxInt32, InheritACL: false},
		{ID: 3, Parent: 2, Name: "Deep", InheritACL: true},
		{ID: xMaxU32, Parent: 0, Name: "Max", Position: -1, MaxUsers: 1, InheritACL: true},
		{ID: 5, Parent: 0, Name: "Other", InheritACL: true},
	} {
		must(t, s.PutChannel(ctx, ch))
	}
	must(t, s.AddLink(ctx, model.ChannelLink{A: 5, B: 1}))
	must(t, s.AddLink(ctx, model.ChannelLink{A: 3, B: xMaxU32}))
	must(t, s.AddLink(ctx, model.ChannelLink{A: 2, B: 5}))
	must(t, s.AddLink(ctx, model.ChannelLink{A: 1, B: 5})) // idempotent

	users := []struct {
		u model.RegisteredUser
		k model.UserKey
	}{
		{model.RegisteredUser{Name: "Alice", Comment: "c", CommentHash: xh(2), Created: xt(xT0), LastChannel: 1},
			model.UserKey{Fingerprint: "AA11", SPKI: []byte{1, 2, 3}, Added: xt(xT0), LastUsed: xt(xT0)}},
		{model.RegisteredUser{Name: "Bøb Straße", AvatarHash: xh(3), Created: xt(xT0 + 1), LastSeen: xt(xT0 + 2), LastChannel: xMaxU32, LastUsed: xt(xT0 + 5)},
			model.UserKey{Fingerprint: "bb22", SPKI: []byte{4}, Added: xt(xT0 + 1)}},
		{model.RegisteredUser{Name: "Σίσυφος", Created: xt(math.MaxInt64), LastSeen: xt(math.MaxInt64)},
			model.UserKey{Fingerprint: "cc33", Added: xt(math.MaxInt64), LastUsed: xt(math.MaxInt64)}},
	}
	for i, x := range users {
		id, err := s.CreateUser(ctx, x.u, x.k)
		must(t, err)
		if id != model.UserID(i+1) {
			t.Fatalf("user %d got id %d", i+1, id)
		}
	}
	must(t, s.AddKey(ctx, model.UserKey{Fingerprint: "DD44", UserID: 1, SPKI: []byte{5, 6}, Added: xt(xT0 + 3), LastUsed: xt(xT0 + 4)}))

	must(t, s.SetACL(ctx, 1, model.ChannelACL{
		InheritACL: false,
		Entries: []model.ACLEntry{
			{ApplyHere: true, ApplySubs: true, Group: "admin", Grant: math.MaxUint64},
			{ApplyHere: true, HasUser: true, UserID: 2, Grant: 0x8, Deny: 0x4},
			{ApplySubs: true, HasUser: true, UserID: xMaxU32, Deny: 1 << 63},
		},
		Groups: []model.Group{
			{Name: "mods", Inherit: true, Inheritable: true, Add: []model.UserID{1, xMaxU32, 2}, Remove: []model.UserID{3}},
			{Name: "empty"},
		},
	}))
	must(t, s.SetACL(ctx, 3, model.ChannelACL{
		InheritACL: true,
		Entries:    []model.ACLEntry{{ApplyHere: true, Group: "all", Grant: 0x8, Deny: 0x4}},
		Groups:     []model.Group{{Name: "g3", Inheritable: true, Add: []model.UserID{2}, Remove: []model.UserID{1}}},
	}))

	must(t, s.SetBans(ctx, []model.Ban{
		{Address: netip.MustParsePrefix("2001:DB8::1/64"), Fingerprint: "FF", Name: "n", Reason: "r ☃", Start: xt(xT0), Duration: time.Hour, BannedBy: "Alice"},
		{Name: "x", Start: xt(xT0)},
		{Address: netip.MustParsePrefix("10.0.0.1/8"), Start: xt(1), Duration: time.Duration(math.MaxInt64 - 1)},
		{Address: netip.MustParsePrefix("::ffff:1.2.3.4/128"), Start: xt(xT0), Duration: 1},
	}))

	must(t, s.SetGuestAvatar(ctx, "GG55", xh(4), xt(xT0+10)))
	must(t, s.SetGuestAvatar(ctx, "gg66", xh(5), xt(xT0+20)))
	if k, err := s.ClassicIdentity(ctx, "0123abcd", []byte{9, 9, 9}); err != nil || string(k) != "\x09\x09\x09" {
		t.Fatalf("classic identity: %x %v", k, err)
	}

	must(t, s.PutBlob(ctx, model.Blob{Hash: xh(10), Mime: "image/png", Data: []byte("pub"), Created: xt(xT0)}))
	must(t, s.PutBlob(ctx, model.Blob{Hash: xh(13), Mime: "", Data: nil, Created: xt(xT0)}))
	for _, b := range []struct {
		h       byte
		data    string
		expires int64
	}{{11, "pending-long", xT0 + 1_000_000_000_000_000}, {12, "pending-short", xT0 + 100}} {
		fresh, err := s.PutBlobUpload(ctx, model.Blob{Hash: xh(b.h), Mime: "text/plain", Data: []byte(b.data)},
			store.BlobUploadLimits{Now: xt(xT0), Expires: xt(b.expires), PendingCount: 2})
		if err != nil || !fresh {
			t.Fatalf("upload %d: %v %v", b.h, fresh, err)
		}
	}
	// The pending budget is full (two pending): refused, nothing stored.
	if _, err := s.PutBlobUpload(ctx, model.Blob{Hash: xh(15), Mime: "x", Data: []byte("x")},
		store.BlobUploadLimits{Now: xt(xT0), Expires: xt(xT0 + 1000), PendingCount: 2}); !errors.Is(err, store.ErrPendingBlobsFull) {
		t.Fatalf("third pending upload: %v", err)
	}
}

func xMutate(t *testing.T, ctx context.Context, s *Store) {
	must(t, s.UpdateUser(ctx, model.RegisteredUser{ID: 1, Name: "ALICE renamed", LastSeen: xt(xT1), LastChannel: 2}))
	must(t, s.TouchUsers(ctx, []model.UserSeen{{UserID: 2, LastSeen: xt(xT1), LastChannel: 3}, {UserID: 999, LastSeen: xt(xT1)}}))

	// Writes that fail leave nothing behind (no user, no key, no id used).
	if _, err := s.CreateUser(ctx, model.RegisteredUser{Name: "alice RENAMED", Created: xt(xT1)},
		model.UserKey{Fingerprint: "ee77"}); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("duplicate name: %v", err)
	}
	if _, err := s.CreateUser(ctx, model.RegisteredUser{Name: "Dave", Created: xt(xT1)},
		model.UserKey{Fingerprint: "dd44"}); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("duplicate key: %v", err)
	}
	if _, err := s.KeyByFingerprint(ctx, "ee77"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("a failed create left its key: %v", err)
	}
	id, err := s.CreateUser(ctx, model.RegisteredUser{Name: "Dave", Created: xt(xT1)}, model.UserKey{Fingerprint: "EE88", Added: xt(xT1)})
	must(t, err)
	if id != 4 {
		t.Fatalf("Dave got id %d, want 4 (failed creates must not use ids)", id)
	}
	if err := s.UpdateUser(ctx, model.RegisteredUser{ID: 4, Name: "bøb straße"}); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("rename onto a taken name: %v", err)
	}
	if err := s.UpdateUser(ctx, model.RegisteredUser{ID: 999, Name: "nobody"}); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("update of an unknown user: %v", err)
	}
	if err := s.AddKey(ctx, model.UserKey{Fingerprint: "ff99", UserID: 999}); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("key for an unknown user: %v", err)
	}
	if err := s.RemoveKey(ctx, "CC33"); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("removing a last key: %v", err)
	}
	must(t, s.RemoveKey(ctx, "aa11"))

	// Cascades: the user's keys, group memberships and user ACL entries.
	must(t, s.DeleteUser(ctx, 2))
	if err := s.DeleteUser(ctx, 2); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("deleting a deleted user: %v", err)
	}
	// Cascades: links, ACL entries and groups of the subtree.
	must(t, s.DeleteChannels(ctx, []model.ChannelID{2, 3, 12345}))
	if err := s.DeleteChannels(ctx, []model.ChannelID{0}); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("deleting the root: %v", err)
	}
	must(t, s.RemoveLink(ctx, model.ChannelLink{A: 5, B: 1}))
	must(t, s.RemoveLink(ctx, model.ChannelLink{A: 5, B: 1})) // idempotent
	must(t, s.PutChannel(ctx, model.Channel{ID: 5, Parent: xMaxU32, Name: "Other moved", Position: 7, InheritACL: false}))

	must(t, s.UpdateConfigValues(ctx, map[string]string{"max-users": "60", "new": "v"}, []string{"empty", "absent"}))
	must(t, s.DeleteMeta(ctx, "x.note"))

	if n, err := s.PruneExpiredBans(ctx, xt(xT1)); err != nil || n != 1 {
		t.Fatalf("prune bans: %d %v", n, err)
	}

	must(t, s.UseBlobs(ctx, []model.Hash{xh(11), xh(11), xh(10)}, xt(xT1), true))
	if err := s.UseBlobs(ctx, []model.Hash{xh(12)}, xt(xT1), false); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("an expired pending blob is usable: %v", err)
	}
	if n, err := s.PrunePendingBlobs(ctx, xt(xT1)); err != nil || n != 1 {
		t.Fatalf("prune pending: %d %v", n, err)
	}
	fresh, err := s.PutBlobUpload(ctx, model.Blob{Hash: xh(14), Mime: "a/b", Data: []byte("p14"), Created: xt(xT1 - 5)},
		store.BlobUploadLimits{Now: xt(xT1), Expires: xt(xT1 + 50), MaxBytes: 1000, PendingBytes: 100})
	if err != nil || !fresh {
		t.Fatalf("upload 14: %v %v", fresh, err)
	}
	// Uploading published content again keeps it published, and is not new.
	fresh, err = s.PutBlobUpload(ctx, model.Blob{Hash: xh(10), Data: []byte("pub")},
		store.BlobUploadLimits{Now: xt(xT1 + 1), Expires: xt(xT1 + 99)})
	if err != nil || fresh {
		t.Fatalf("re-upload 10: %v %v", fresh, err)
	}
	if _, err := s.PutBlobUpload(ctx, model.Blob{Hash: xh(16), Data: make([]byte, 2000)},
		store.BlobUploadLimits{Now: xt(xT1), Expires: xt(xT1 + 50), MaxBytes: 1000}); !errors.Is(err, store.ErrBlobStoreFull) {
		t.Fatalf("over the byte limit: %v", err)
	}
	must(t, s.DeletePendingBlob(ctx, xh(11))) // published: kept
	if ok, err := s.DeleteUnusedBlob(ctx, xh(13), xt(xT0+1)); err != nil || !ok {
		t.Fatalf("delete unused 13: %v %v", ok, err)
	}
	if ok, err := s.DeleteUnusedBlob(ctx, xh(10), xt(xT0+1)); err != nil || ok {
		t.Fatalf("delete used 10: %v %v", ok, err)
	}

	must(t, s.TouchGuestAvatar(ctx, "gg55", xt(xT1)))
	if n, err := s.PruneGuestAvatars(ctx, xt(xT0+30), 0); err != nil || n != 1 {
		t.Fatalf("prune guest avatars: %d %v", n, err)
	}
	if k, err := s.ClassicIdentity(ctx, "0123abcd", []byte{1}); err != nil || string(k) != "\x09\x09\x09" {
		t.Fatalf("classic identity kept: %x %v", k, err)
	}
	must(t, s.SetACL(ctx, 1, model.ChannelACL{
		InheritACL: true,
		Entries:    []model.ACLEntry{{ApplyHere: true, Group: "~sub_0", Grant: 0x400}},
		Groups:     []model.Group{{Name: "mods", Add: []model.UserID{4}}},
	}))
}

func xhex(s string) string { return hex.EncodeToString([]byte(s)) }

func xDump(t *testing.T, ctx context.Context, s *Store) string {
	var b strings.Builder
	p := func(format string, a ...any) { fmt.Fprintf(&b, format+"\n", a...) }

	v, err := s.SchemaVersion(ctx)
	must(t, err)
	p("schema %d", v)
	for _, k := range []string{store.MetaServerID, store.MetaAdminTokenHash, store.MetaSchemaVersion, "x.note"} {
		v, err := s.GetMeta(ctx, k)
		switch {
		case errors.Is(err, store.ErrNotFound):
			p("meta %s -", xhex(k))
		case err != nil:
			t.Fatal(err)
		default:
			p("meta %s %s", xhex(k), xhex(v))
		}
	}
	cfg, err := s.ConfigValues(ctx)
	must(t, err)
	keys := make([]string, 0, len(cfg))
	for k := range cfg {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		p("config %s %s", xhex(k), xhex(cfg[k]))
	}

	chs, err := s.Channels(ctx)
	must(t, err)
	for _, c := range chs {
		p("channel %d %d %s %s %x %d %d %t", c.ID, c.Parent, xhex(c.Name), xhex(c.Description), c.DescriptionHash, c.Position, c.MaxUsers, c.InheritACL)
	}
	links, err := s.Links(ctx)
	must(t, err)
	for _, l := range links {
		p("link %d %d", l.A, l.B)
	}
	acls, err := s.ACLs(ctx)
	must(t, err)
	ids := make([]model.ChannelID, 0, len(acls))
	for id := range acls {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	for _, id := range ids {
		a := acls[id]
		p("acl %d %t", id, a.InheritACL)
		for i, e := range a.Entries {
			user := "-"
			if e.HasUser {
				user = fmt.Sprint(e.UserID)
			}
			p("  entry %d %t %t %s %s %d %d", i, e.ApplyHere, e.ApplySubs, user, xhex(e.Group), uint64(e.Grant), uint64(e.Deny))
		}
		for i, g := range a.Groups {
			p("  group %d %s %t %t add=%v remove=%v", i, xhex(g.Name), g.Inherit, g.Inheritable, g.Add, g.Remove)
		}
	}

	us, err := s.Users(ctx)
	must(t, err)
	n, err := s.UserCount(ctx)
	must(t, err)
	p("users %d", n)
	for _, u := range us {
		p("user %d %s %s %x %x %d %d %d %d", u.ID, xhex(u.Name), xhex(u.Comment), u.CommentHash, u.AvatarHash,
			ns(u.Created), ns(u.LastSeen), u.LastChannel, ns(u.LastUsed))
		ks, err := s.UserKeys(ctx, u.ID)
		must(t, err)
		for _, k := range ks {
			p("  key %s %d %x %d %d", xhex(string(k.Fingerprint)), k.UserID, k.SPKI, ns(k.Added), ns(k.LastUsed))
		}
	}
	for _, name := range []string{"alice renamed", "BØB STRASSE", "bøb straße", "ΣΊΣΥΦΟΣ", "σίσυφοσ", "dave", "nobody"} {
		u, err := s.UserByName(ctx, name)
		switch {
		case errors.Is(err, store.ErrNotFound):
			p("byname %s -", xhex(name))
		case err != nil:
			t.Fatal(err)
		default:
			p("byname %s %d", xhex(name), u.ID)
		}
	}
	for _, fp := range []model.Fingerprint{"AA11", "bb22", "CC33", "dd44", "ee88", "ee77"} {
		k, err := s.KeyByFingerprint(ctx, fp)
		switch {
		case errors.Is(err, store.ErrNotFound):
			p("bykey %s -", fp)
		case err != nil:
			t.Fatal(err)
		default:
			p("bykey %s %d", fp, k.UserID)
		}
	}
	kc, err := s.KeyCounts(ctx)
	must(t, err)
	uids := make([]model.UserID, 0, len(kc))
	for id := range kc {
		uids = append(uids, id)
	}
	sort.Slice(uids, func(i, j int) bool { return uids[i] < uids[j] })
	for _, id := range uids {
		p("keycount %d %d", id, kc[id])
	}
	byIDs, err := s.UsersByIDs(ctx, []model.UserID{4, 1, 999, 3})
	must(t, err)
	byNames, err := s.UsersByNames(ctx, []string{"DAVE", "σίσυφοσ", "nobody"})
	must(t, err)
	p("byids %s byname %s", xUserIDs(byIDs), xUserIDs(byNames))

	bans, err := s.Bans(ctx)
	must(t, err)
	for _, bn := range bans {
		addr := ""
		if bn.Address.IsValid() {
			addr = bn.Address.String()
		}
		p("ban %s %s %s %s %d %d %s", xhex(addr), xhex(string(bn.Fingerprint)), xhex(bn.Name), xhex(bn.Reason),
			ns(bn.Start), int64(bn.Duration), xhex(bn.BannedBy))
	}

	for _, fp := range []model.Fingerprint{"gg55", "GG66"} {
		h, err := s.GuestAvatar(ctx, fp)
		must(t, err)
		p("guest %s %x", fp, h)
	}
	gs, err := s.GuestAvatars(ctx)
	must(t, err)
	for _, h := range gs {
		p("guestavatar %x", h)
	}

	info, err := s.BlobInfo(ctx)
	must(t, err)
	for _, m := range info {
		p("blob %x %s %d %d %d %d", m.Hash, xhex(m.Mime), m.Size, ns(m.Created), ns(m.LastUsed), ns(m.PendingUntil))
	}
	total, err := s.BlobBytes(ctx)
	must(t, err)
	p("blobbytes %d", total)
	var all []model.Hash
	for i := byte(10); i <= 16; i++ {
		all = append(all, xh(i))
	}
	has, err := s.HasBlobs(ctx, all)
	must(t, err)
	var present []string
	for _, h := range all {
		if has[h] {
			present = append(present, fmt.Sprintf("%02x", h[0]))
		}
	}
	p("hasblobs %s", strings.Join(present, ","))
	return b.String()
}

func xUserIDs(us []model.RegisteredUser) string {
	var ids []string
	for _, u := range us {
		ids = append(ids, fmt.Sprint(u.ID))
	}
	return "[" + strings.Join(ids, " ") + "]"
}
