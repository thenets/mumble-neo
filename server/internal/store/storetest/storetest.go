// Package storetest is the behavioural contract suite every store.Store
// implementation must pass: call Run from each implementation's tests, and
// RunReopen from persistent ones.
package storetest

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"net/netip"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/store"
)

var bg = context.Background()

// t0 is a fixed instant with sub-second precision, to catch truncation.
var t0 = time.Unix(1_700_000_000, 123_456_789)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func wantErr(t *testing.T, err, want error, what string) {
	t.Helper()
	if !errors.Is(err, want) {
		t.Fatalf("%s: err = %v, want %v", what, err, want)
	}
}

func hash(b byte) model.Hash {
	var h model.Hash
	for i := range h {
		h[i] = b + byte(i)
	}
	return h
}

// Run runs the suite. open must return a fresh, empty store each call; the
// suite closes it.
func Run(t *testing.T, open func(t *testing.T) store.Store) {
	fresh := func(t *testing.T) store.Store {
		s := open(t)
		t.Cleanup(func() { s.Close() })
		return s
	}
	t.Run("FreshSeed", func(t *testing.T) { testFreshSeed(t, fresh(t)) })
	t.Run("Meta", func(t *testing.T) { testMeta(t, fresh(t)) })
	t.Run("Config", func(t *testing.T) { testConfig(t, fresh(t)) })
	t.Run("ClassicIdentity", func(t *testing.T) { testClassicIdentity(t, fresh(t)) })
	t.Run("GuestAvatars", func(t *testing.T) { testGuestAvatars(t, fresh(t)) })
	t.Run("GuestAvatarPrune", func(t *testing.T) { testGuestAvatarPrune(t, fresh(t)) })
	t.Run("Channels", func(t *testing.T) { testChannels(t, fresh(t)) })
	t.Run("Links", func(t *testing.T) { testLinks(t, fresh(t)) })
	t.Run("ChannelsCascade", func(t *testing.T) { testChannelsCascade(t, fresh(t)) })
	t.Run("ACLRoundTrip", func(t *testing.T) { testACL(t, fresh(t)) })
	t.Run("Users", func(t *testing.T) { testUsers(t, fresh(t)) })
	t.Run("UserNamesCaseInsensitive", func(t *testing.T) { testUserNames(t, fresh(t)) })
	t.Run("Keys", func(t *testing.T) { testKeys(t, fresh(t)) })
	t.Run("BatchedLookups", func(t *testing.T) { testBatched(t, fresh(t)) })
	t.Run("DeleteUserCascade", func(t *testing.T) { testDeleteUser(t, fresh(t)) })
	t.Run("TouchUsers", func(t *testing.T) { testTouch(t, fresh(t)) })
	t.Run("UserLastUsed", func(t *testing.T) { testUserLastUsed(t, fresh(t)) })
	t.Run("UserCount", func(t *testing.T) { testUserCount(t, fresh(t)) })
	t.Run("SeenWriter", func(t *testing.T) { testSeenWriter(t, fresh(t)) })
	t.Run("Bans", func(t *testing.T) { testBans(t, fresh(t)) })
	t.Run("Blobs", func(t *testing.T) { testBlobs(t, fresh(t)) })
	t.Run("PendingBlobs", func(t *testing.T) { testPendingBlobs(t, fresh(t)) })
	t.Run("ConcurrentPendingBlobs", func(t *testing.T) { testConcurrentPendingBlobs(t, fresh(t)) })
	t.Run("Concurrent", func(t *testing.T) { testConcurrent(t, fresh(t)) })
	t.Run("Closed", func(t *testing.T) { testClosed(t, open(t)) })
}

func testConcurrentPendingBlobs(t *testing.T, s store.Store) {
	now := time.Now()
	limits := store.BlobUploadLimits{Now: now, Expires: now.Add(time.Minute), PendingBytes: 8}
	start := make(chan struct{})
	results := make(chan error, 8)
	for i := range cap(results) {
		go func() {
			<-start
			_, err := s.PutBlobUpload(bg, model.Blob{Hash: hash(byte(i)), Data: []byte("ab")}, limits)
			results <- err
		}()
	}
	close(start)
	admitted := 0
	for range cap(results) {
		if err := <-results; err == nil {
			admitted++
		} else {
			wantErr(t, err, store.ErrPendingBlobsFull, "concurrent staging")
		}
	}
	if admitted != 4 {
		t.Fatalf("admitted %d uploads, want 4", admitted)
	}
}

func testPendingBlobs(t *testing.T, s store.Store) {
	now := time.Now().Truncate(time.Millisecond)
	limits := store.BlobUploadLimits{
		Now: now, Expires: now.Add(time.Minute), MaxBytes: 10, PendingBytes: 5, PendingCount: 2,
	}
	put := func(id byte, data string) (bool, error) {
		return s.PutBlobUpload(bg, model.Blob{Hash: hash(id), Mime: "text/plain", Data: []byte(data)}, limits)
	}
	for id := byte(1); id <= 2; id++ {
		if fresh, err := put(id, "ab"); !fresh || err != nil {
			t.Fatalf("stage blob %d: fresh %v, %v", id, fresh, err)
		}
	}
	if fresh, err := put(1, "ab"); fresh || err != nil {
		t.Fatalf("deduplicate at the pending cap: fresh %v, %v", fresh, err)
	}
	_, err := put(3, "x")
	wantErr(t, err, store.ErrPendingBlobsFull, "pending item count")
	err = s.UseBlobs(bg, []model.Hash{hash(1), hash(9)}, now, true)
	wantErr(t, err, store.ErrNotFound, "publish group containing a missing blob")
	_, err = put(3, "x")
	wantErr(t, err, store.ErrPendingBlobsFull, "failed publish retained the group budget")
	must(t, s.UseBlobs(bg, []model.Hash{hash(1), hash(1)}, now, true))
	_, err = put(3, "wxyz")
	wantErr(t, err, store.ErrPendingBlobsFull, "pending byte limit")
	if fresh, err := put(3, "xyz"); !fresh || err != nil {
		t.Fatalf("stage after publishing: fresh %v, %v", fresh, err)
	}
	must(t, s.DeletePendingBlob(bg, hash(1)))
	must(t, s.PutBlob(bg, model.Blob{Hash: hash(3), Mime: "text/plain", Data: []byte("xyz")}))
	if fresh, err := put(3, "xyz"); fresh || err != nil {
		t.Fatalf("duplicate published blob: fresh %v, %v", fresh, err)
	}
	if _, err := s.GetBlob(bg, hash(2)); err != nil {
		t.Fatal(err)
	}
	cutoff := limits.Expires
	err = s.UseBlobs(bg, []model.Hash{hash(2)}, cutoff, true)
	wantErr(t, err, store.ErrNotFound, "publish after expiry")
	if n, err := s.PrunePendingBlobs(bg, cutoff); n != 1 || err != nil {
		t.Fatalf("pruned uploads: count %d, %v", n, err)
	}
	for _, id := range []byte{1, 3} {
		if _, err := s.GetBlob(bg, hash(id)); err != nil {
			t.Fatalf("published blob %d was pruned: %v", id, err)
		}
	}
	must(t, s.UseBlobs(bg, []model.Hash{hash(1)}, cutoff, true))
	deleted, err := s.DeleteUnusedBlob(bg, hash(1), now)
	must(t, err)
	if deleted {
		t.Fatal("garbage collection deleted a blob used since it was scanned")
	}
	limits.Now, limits.Expires = cutoff, cutoff.Add(time.Minute)
	limits.ReserveBytes = 2
	_, err = put(4, "wxyz")
	wantErr(t, err, store.ErrPendingBlobsFull, "pending blob would consume reserved space")
	limits.ReserveBytes = 0
	if fresh, err := put(4, "wxyz"); !fresh || err != nil {
		t.Fatalf("upload using reserved space: fresh %v, %v", fresh, err)
	}
	limits.Now, limits.Expires = limits.Expires, limits.Expires.Add(time.Minute)
	if fresh, err := put(5, "xyz"); !fresh || err != nil {
		t.Fatalf("admission after pending blob expired: fresh %v, %v", fresh, err)
	}
	have, err := s.HasBlobs(bg, []model.Hash{hash(4)})
	must(t, err)
	if have[hash(4)] {
		t.Fatal("admission left the expired blob in the store")
	}
}

func testGuestAvatars(t *testing.T, s store.Store) {
	if h, err := s.GuestAvatar(bg, "aa"); err != nil || !h.IsZero() {
		t.Fatalf("unknown guest = %x, %v", h, err)
	}
	must(t, s.SetGuestAvatar(bg, "AA", hash(1), t0))
	must(t, s.SetGuestAvatar(bg, "bb", hash(1), t0))
	must(t, s.SetGuestAvatar(bg, "cc", hash(2), t0))
	if h, err := s.GuestAvatar(bg, "aa"); err != nil || h != hash(1) {
		t.Fatalf("guest aa (fingerprint case-insensitive) = %x, %v", h, err)
	}
	must(t, s.SetGuestAvatar(bg, "aa", hash(3), t0))
	if h, _ := s.GuestAvatar(bg, "aa"); h != hash(3) {
		t.Fatalf("replaced avatar = %x", h)
	}
	if hs, err := s.GuestAvatars(bg); err != nil || !reflect.DeepEqual(hs, []model.Hash{hash(1), hash(2), hash(3)}) {
		t.Fatalf("all = %x, %v", hs, err)
	}
	must(t, s.SetGuestAvatar(bg, "aa", model.Hash{}, t0))
	must(t, s.SetGuestAvatar(bg, "zz", model.Hash{}, t0))
	if h, _ := s.GuestAvatar(bg, "aa"); !h.IsZero() {
		t.Fatalf("cleared avatar = %x", h)
	}
	if hs, _ := s.GuestAvatars(bg); len(hs) != 2 {
		t.Fatalf("after clear = %x", hs)
	}
}

// testGuestAvatarPrune: avatars last used before the cutoff are forgotten,
// a touch (case-insensitive fingerprint) or a set counts as use, and the
// count limit keeps the most recently used.
func testGuestAvatarPrune(t *testing.T, s store.Store) {
	day := 24 * time.Hour
	must(t, s.SetGuestAvatar(bg, "old", hash(1), t0))
	must(t, s.SetGuestAvatar(bg, "touched", hash(2), t0))
	must(t, s.SetGuestAvatar(bg, "recent", hash(3), t0.Add(5*day)))
	must(t, s.TouchGuestAvatar(bg, "TOUCHED", t0.Add(6*day)))
	must(t, s.TouchGuestAvatar(bg, "nobody", t0.Add(6*day))) // no row: no-op
	n, err := s.PruneGuestAvatars(bg, t0.Add(day), 0)
	if err != nil || n != 1 {
		t.Fatalf("prune by age = %d, %v; want 1", n, err)
	}
	if h, _ := s.GuestAvatar(bg, "old"); !h.IsZero() {
		t.Fatal("old avatar kept")
	}
	if h, _ := s.GuestAvatar(bg, "nobody"); !h.IsZero() {
		t.Fatal("touch created a row")
	}
	if hs, _ := s.GuestAvatars(bg); !reflect.DeepEqual(hs, []model.Hash{hash(2), hash(3)}) {
		t.Fatalf("after age prune = %x", hs)
	}
	// Count limit: keep the 2 most recently used of 4.
	must(t, s.SetGuestAvatar(bg, "newest", hash(4), t0.Add(7*day)))
	must(t, s.SetGuestAvatar(bg, "older", hash(5), t0.Add(2*day)))
	n, err = s.PruneGuestAvatars(bg, time.Time{}, 2)
	if err != nil || n != 2 {
		t.Fatalf("prune by count = %d, %v; want 2", n, err)
	}
	if hs, _ := s.GuestAvatars(bg); !reflect.DeepEqual(hs, []model.Hash{hash(2), hash(4)}) {
		t.Fatalf("after count prune = %x, want touched + newest", hs)
	}
	if n, err := s.PruneGuestAvatars(bg, time.Time{}, 0); err != nil || n != 0 {
		t.Fatalf("no limits pruned %d, %v", n, err)
	}
}

func testFreshSeed(t *testing.T, s store.Store) {
	chs, err := s.Channels(bg)
	must(t, err)
	if !reflect.DeepEqual(chs, []model.Channel{store.DefaultRoot()}) {
		t.Fatalf("fresh channels = %+v, want only root", chs)
	}
	acls, err := s.ACLs(bg)
	must(t, err)
	if len(acls) != 1 || !reflect.DeepEqual(acls[model.RootChannel], store.DefaultRootACL()) {
		t.Fatalf("fresh ACLs = %+v, want murmur's default root ACL", acls)
	}
	// Spot-check the murmur defaults rather than trusting DefaultRootACL.
	root := acls[model.RootChannel]
	if e := root.Entries[0]; e.Group != "admin" || e.Grant != model.PermWrite || !e.ApplyHere || !e.ApplySubs {
		t.Fatalf("root ACL[0] = %+v", e)
	}
	if e := root.Entries[2]; e.Group != "all" || e.Grant != model.PermSelfRegister || e.ApplySubs {
		t.Fatalf("root ACL[2] = %+v", e)
	}
	if g := root.Groups; len(g) != 1 || g[0].Name != store.AdminGroup || !g[0].Inherit || !g[0].Inheritable {
		t.Fatalf("root groups = %+v", g)
	}
	id, err := s.GetMeta(bg, store.MetaServerID)
	must(t, err)
	if b, err := hex.DecodeString(id); err != nil || len(b) != 16 {
		t.Fatalf("server id %q is not 16 hex bytes", id)
	}
	if v, err := s.GetMeta(bg, store.MetaSchemaVersion); err != nil || v == "" || v == "0" {
		t.Fatalf("schema version = %q, %v", v, err)
	}
	wantErr(t, s.DeleteChannels(bg, []model.ChannelID{model.RootChannel}), store.ErrConflict, "deleting root")
	wantErr(t, s.DeleteChannels(bg, []model.ChannelID{5, model.RootChannel}), store.ErrConflict, "deleting root in a list")
	users, err := s.Users(bg)
	must(t, err)
	if len(users) != 0 {
		t.Fatalf("fresh users = %+v", users)
	}
	bans, err := s.Bans(bg)
	must(t, err)
	if len(bans) != 0 {
		t.Fatalf("fresh bans = %+v", bans)
	}
	links, err := s.Links(bg)
	must(t, err)
	if len(links) != 0 {
		t.Fatalf("fresh links = %+v", links)
	}
}

func testMeta(t *testing.T, s store.Store) {
	_, err := s.GetMeta(bg, "x")
	wantErr(t, err, store.ErrNotFound, "missing meta")
	must(t, s.SetMeta(bg, "x", "1"))
	must(t, s.SetMeta(bg, "x", "2"))
	if v, err := s.GetMeta(bg, "x"); err != nil || v != "2" {
		t.Fatalf("meta = %q, %v", v, err)
	}
	must(t, s.SetMeta(bg, "empty", ""))
	if v, err := s.GetMeta(bg, "empty"); err != nil || v != "" {
		t.Fatalf("empty meta = %q, %v", v, err)
	}
	must(t, s.DeleteMeta(bg, "x"))
	_, err = s.GetMeta(bg, "x")
	wantErr(t, err, store.ErrNotFound, "deleted meta")
	must(t, s.DeleteMeta(bg, "never-set"))
}

// The first key stored for a certificate is the one every later
// connection with it gets.
func testClassicIdentity(t *testing.T, s store.Store) {
	k, err := s.ClassicIdentity(bg, "aa", []byte{1, 2})
	must(t, err)
	if !bytes.Equal(k, []byte{1, 2}) {
		t.Fatalf("first identity = %x", k)
	}
	k, err = s.ClassicIdentity(bg, "aa", []byte{3})
	must(t, err)
	if !bytes.Equal(k, []byte{1, 2}) {
		t.Fatalf("second identity = %x, want the first", k)
	}
	k, err = s.ClassicIdentity(bg, "bb", []byte{3})
	must(t, err)
	if !bytes.Equal(k, []byte{3}) {
		t.Fatalf("other certificate = %x", k)
	}
}

func testConfig(t *testing.T, s store.Store) {
	m, err := s.ConfigValues(bg)
	must(t, err)
	if len(m) != 0 {
		t.Fatalf("fresh config = %v", m)
	}
	must(t, s.SetConfigValue(bg, "max-users", "10"))
	must(t, s.SetConfigValue(bg, "server-name", "neo"))
	must(t, s.SetConfigValue(bg, "max-users", "20"))
	m, err = s.ConfigValues(bg)
	must(t, err)
	if !reflect.DeepEqual(m, map[string]string{"max-users": "20", "server-name": "neo"}) {
		t.Fatalf("config = %v", m)
	}
	m["server-name"] = "mutated"
	must(t, s.DeleteConfigValue(bg, "max-users"))
	must(t, s.DeleteConfigValue(bg, "absent"))
	m, err = s.ConfigValues(bg)
	must(t, err)
	if !reflect.DeepEqual(m, map[string]string{"server-name": "neo"}) {
		t.Fatalf("config after delete = %v (returned maps must be copies)", m)
	}
	// One ServerConfigSet: sets and deletes together.
	must(t, s.UpdateConfigValues(bg, map[string]string{"max-users": "5", "welcome-text": "hi\nthere", "server-name": "neo2"},
		[]string{"absent"}))
	must(t, s.UpdateConfigValues(bg, map[string]string{"registered-only": "true"}, []string{"server-name", "max-users"}))
	must(t, s.UpdateConfigValues(bg, nil, nil))
	m, err = s.ConfigValues(bg)
	must(t, err)
	if !reflect.DeepEqual(m, map[string]string{"welcome-text": "hi\nthere", "registered-only": "true"}) {
		t.Fatalf("config after update = %v", m)
	}
}

func sampleChannels() []model.Channel {
	return []model.Channel{
		{ID: 1, Parent: 0, Name: "Lobby", Description: "welcome", Position: -3, MaxUsers: 10, InheritACL: true},
		{ID: 2, Parent: 1, Name: "Games", Description: string(bytes.Repeat([]byte("x"), 5000)), DescriptionHash: hash(7), Position: 2, InheritACL: false},
		{ID: 7, Parent: 2, Name: "Ünïcode ✓", InheritACL: true},
	}
}

func testChannels(t *testing.T, s store.Store) {
	want := append([]model.Channel{store.DefaultRoot()}, sampleChannels()...)
	// Insert out of order: Channels sorts by id.
	for i := len(want) - 1; i >= 1; i-- {
		must(t, s.PutChannel(bg, want[i]))
	}
	got, err := s.Channels(bg)
	must(t, err)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("channels =\n%+v\nwant\n%+v", got, want)
	}

	// Updating a channel keeps its links and ACL (an INSERT OR REPLACE
	// would cascade them away).
	must(t, s.AddLink(bg, model.ChannelLink{A: 1, B: 2}))
	acl := model.ChannelACL{InheritACL: false, Entries: []model.ACLEntry{{ApplyHere: true, Group: "all", Deny: model.PermEnter}}}
	must(t, s.SetACL(bg, 2, acl))
	moved := want[2]
	moved.Parent, moved.Name, moved.DescriptionHash, moved.Description = 7, "Games2", model.Hash{}, ""
	must(t, s.PutChannel(bg, moved))
	got, err = s.Channels(bg)
	must(t, err)
	if !reflect.DeepEqual(got[2], moved) {
		t.Fatalf("updated channel = %+v, want %+v", got[2], moved)
	}
	if links, _ := s.Links(bg); len(links) != 1 {
		t.Fatalf("update dropped links: %v", links)
	}
	if acls, _ := s.ACLs(bg); len(acls[2].Entries) != 1 {
		t.Fatalf("update dropped ACL: %+v", acls[2])
	}

	// The root can be renamed but stays parentless.
	root := store.DefaultRoot()
	root.Name, root.Parent, root.Description = "Home", 5, "root text"
	must(t, s.PutChannel(bg, root))
	got, _ = s.Channels(bg)
	if got[0].Name != "Home" || got[0].Parent != model.RootChannel || got[0].Description != "root text" {
		t.Fatalf("root after put = %+v", got[0])
	}

	if err := s.PutChannel(bg, model.Channel{ID: 9, Name: "tmp", Temporary: true}); err == nil {
		t.Fatal("PutChannel accepted a temporary channel")
	}
	if got, _ := s.Channels(bg); len(got) != 4 {
		t.Fatalf("temporary channel stored: %+v", got)
	}

	// Returned slices are the caller's.
	got[1].Name = "mutated"
	if again, _ := s.Channels(bg); again[1].Name != "Lobby" {
		t.Fatal("Channels result aliases store state")
	}
}

func testLinks(t *testing.T, s store.Store) {
	for _, c := range sampleChannels() {
		must(t, s.PutChannel(bg, c))
	}
	must(t, s.AddLink(bg, model.ChannelLink{A: 7, B: 1}))
	must(t, s.AddLink(bg, model.ChannelLink{A: 1, B: 7})) // idempotent, either order
	must(t, s.AddLink(bg, model.ChannelLink{A: 2, B: 0}))
	links, err := s.Links(bg)
	must(t, err)
	if want := []model.ChannelLink{{A: 0, B: 2}, {A: 1, B: 7}}; !reflect.DeepEqual(links, want) {
		t.Fatalf("links = %v, want %v", links, want)
	}
	wantErr(t, s.AddLink(bg, model.ChannelLink{A: 1, B: 99}), store.ErrNotFound, "link to unknown channel")
	wantErr(t, s.AddLink(bg, model.ChannelLink{A: 2, B: 2}), store.ErrConflict, "self link")
	must(t, s.RemoveLink(bg, model.ChannelLink{A: 7, B: 1}))
	must(t, s.RemoveLink(bg, model.ChannelLink{A: 7, B: 1})) // idempotent
	must(t, s.RemoveLink(bg, model.ChannelLink{A: 50, B: 60}))
	links, _ = s.Links(bg)
	if want := []model.ChannelLink{{A: 0, B: 2}}; !reflect.DeepEqual(links, want) {
		t.Fatalf("links after remove = %v, want %v", links, want)
	}
}

func testChannelsCascade(t *testing.T, s store.Store) {
	for _, c := range sampleChannels() {
		must(t, s.PutChannel(bg, c))
	}
	must(t, s.PutChannel(bg, model.Channel{ID: 3, Parent: 0, Name: "keep", InheritACL: true}))
	must(t, s.AddLink(bg, model.ChannelLink{A: 2, B: 0}))
	must(t, s.AddLink(bg, model.ChannelLink{A: 3, B: 7}))
	must(t, s.AddLink(bg, model.ChannelLink{A: 3, B: 0}))
	must(t, s.SetACL(bg, 2, model.ChannelACL{InheritACL: true,
		Entries: []model.ACLEntry{{ApplyHere: true, Group: "all", Deny: model.PermSpeak}},
		Groups:  []model.Group{{Name: "mods", Add: []model.UserID{1}}}}))
	must(t, s.SetACL(bg, 3, model.ChannelACL{InheritACL: true, Entries: []model.ACLEntry{{ApplyHere: true, Group: "in", Grant: model.PermSpeak}}}))
	must(t, s.DeleteChannels(bg, []model.ChannelID{1, 2, 7, 1234}))
	chs, _ := s.Channels(bg)
	if len(chs) != 2 || chs[1].ID != 3 {
		t.Fatalf("channels after delete = %+v", chs)
	}
	links, _ := s.Links(bg)
	if want := []model.ChannelLink{{A: 0, B: 3}}; !reflect.DeepEqual(links, want) {
		t.Fatalf("cascade left links=%v, want %v", links, want)
	}
	acls, _ := s.ACLs(bg)
	if a, ok := acls[2]; ok && (len(a.Entries) != 0 || len(a.Groups) != 0) {
		t.Fatalf("cascade left ACL for 2: %+v", a)
	}
	if len(acls[3].Entries) != 1 || !reflect.DeepEqual(acls[model.RootChannel], store.DefaultRootACL()) {
		t.Fatalf("cascade touched other ACLs: %+v", acls)
	}
	must(t, s.DeleteChannels(bg, nil))
	// A deleted id can be reused, with nothing left over.
	must(t, s.PutChannel(bg, model.Channel{ID: 2, Name: "again", InheritACL: true}))
	acls, _ = s.ACLs(bg)
	if a, ok := acls[2]; ok && len(a.Entries)+len(a.Groups) != 0 {
		t.Fatalf("reused id inherited old ACL: %+v", a)
	}
}

func testACL(t *testing.T, s store.Store) {
	for _, c := range sampleChannels() {
		must(t, s.PutChannel(bg, c))
	}
	acl := model.ChannelACL{
		InheritACL: false,
		Entries: []model.ACLEntry{
			{ApplyHere: true, ApplySubs: true, Group: "all", Deny: model.PermAll},
			{ApplyHere: true, HasUser: true, UserID: 42, Grant: model.PermEnter | model.PermSpeak},
			{ApplySubs: true, Group: "~sub,1,2", Grant: model.PermMakeChannel},
			{ApplyHere: true, Group: "!#token", Grant: model.PermResetUserContent | model.PermRootOnly, Deny: model.PermWrite},
			{ApplyHere: true, Group: "$abcdef", Grant: model.PermListen},
			{ApplyHere: true, HasUser: true, UserID: 0, Grant: model.PermWhisper}, // user 0 is still a user entry
		},
		Groups: []model.Group{
			{Name: "zeta", Inherit: true, Inheritable: false, Add: []model.UserID{9, 3, 5}, Remove: []model.UserID{7}},
			{Name: "alpha", Inherit: false, Inheritable: true},
			{Name: "mid", Inherit: true, Inheritable: true, Remove: []model.UserID{2, 1}},
		},
	}
	must(t, s.SetACL(bg, 2, acl))
	acls, err := s.ACLs(bg)
	must(t, err)
	if !reflect.DeepEqual(acls[2], acl) {
		t.Fatalf("ACL round trip:\n got %+v\nwant %+v", acls[2], acl)
	}
	chs, _ := s.Channels(bg)
	for _, c := range chs {
		if c.ID == 2 && c.InheritACL {
			t.Fatal("SetACL did not store InheritACL on the channel")
		}
	}

	// InheritACL flips without entries; the channel row follows.
	must(t, s.SetACL(bg, 1, model.ChannelACL{InheritACL: false}))
	chs, _ = s.Channels(bg)
	if chs[1].ID != 1 || chs[1].InheritACL {
		t.Fatalf("channel 1 = %+v, want InheritACL false", chs[1])
	}
	acls, _ = s.ACLs(bg)
	if a, ok := acls[1]; ok && (a.InheritACL || len(a.Entries)+len(a.Groups) != 0) {
		t.Fatalf("empty ACL for 1 = %+v", a)
	}

	// Replacing shrinks atomically.
	short := model.ChannelACL{InheritACL: true, Entries: acl.Entries[3:4], Groups: acl.Groups[2:]}
	must(t, s.SetACL(bg, 2, short))
	acls, _ = s.ACLs(bg)
	if !reflect.DeepEqual(acls[2], short) {
		t.Fatalf("shrunk ACL = %+v, want %+v", acls[2], short)
	}

	// Duplicate group names are rejected and leave the old ACL in place.
	dup := model.ChannelACL{InheritACL: false, Entries: acl.Entries, Groups: []model.Group{{Name: "g"}, {Name: "g"}}}
	wantErr(t, s.SetACL(bg, 2, dup), store.ErrConflict, "duplicate group names")
	acls, _ = s.ACLs(bg)
	if !reflect.DeepEqual(acls[2], short) {
		t.Fatalf("failed SetACL was not atomic: %+v", acls[2])
	}

	// Duplicate members collapse to the first occurrence.
	must(t, s.SetACL(bg, 7, model.ChannelACL{InheritACL: true, Groups: []model.Group{{Name: "d", Add: []model.UserID{4, 4, 2}}}}))
	acls, _ = s.ACLs(bg)
	if got := acls[7].Groups[0].Add; !reflect.DeepEqual(got, []model.UserID{4, 2}) {
		t.Fatalf("deduped members = %v", got)
	}

	wantErr(t, s.SetACL(bg, 99, acl), store.ErrNotFound, "SetACL on unknown channel")

	// Returned ACLs are copies.
	acls[2].Groups[0].Remove[0] = 1000
	acls[2].Entries[0].Grant = 0
	again, _ := s.ACLs(bg)
	if !reflect.DeepEqual(again[2], short) {
		t.Fatal("ACLs result aliases store state")
	}
	// The caller's input is not aliased either.
	in := model.ChannelACL{InheritACL: true, Groups: []model.Group{{Name: "x", Add: []model.UserID{1}}}}
	must(t, s.SetACL(bg, 7, in))
	in.Groups[0].Add[0] = 99
	again, _ = s.ACLs(bg)
	if again[7].Groups[0].Add[0] != 1 {
		t.Fatal("SetACL aliases its input")
	}
}

func sameTime(a, b time.Time) bool { return a.Equal(b) }

func checkUser(t *testing.T, got, want model.RegisteredUser) {
	t.Helper()
	if got.ID != want.ID || got.Name != want.Name || got.Comment != want.Comment || got.CommentHash != want.CommentHash ||
		got.AvatarHash != want.AvatarHash || !sameTime(got.Created, want.Created) || !sameTime(got.LastSeen, want.LastSeen) ||
		got.LastChannel != want.LastChannel {
		t.Fatalf("user =\n%+v\nwant\n%+v", got, want)
	}
}

func checkKey(t *testing.T, got, want model.UserKey) {
	t.Helper()
	if got.Fingerprint != want.Fingerprint || got.UserID != want.UserID || !bytes.Equal(got.SPKI, want.SPKI) ||
		!sameTime(got.Added, want.Added) || !sameTime(got.LastUsed, want.LastUsed) {
		t.Fatalf("key =\n%+v\nwant\n%+v", got, want)
	}
}

func testUsers(t *testing.T, s store.Store) {
	alice := model.RegisteredUser{ID: 77, Name: "Alice", Comment: "hi", CommentHash: hash(1), AvatarHash: hash(2),
		Created: t0, LastSeen: t0.Add(time.Hour), LastChannel: 3}
	id, err := s.CreateUser(bg, alice, model.UserKey{Fingerprint: "fa", SPKI: []byte{1, 2, 3}, Added: t0})
	must(t, err)
	if id != 1 {
		t.Fatalf("first user id = %d, want 1 (ID in the argument is ignored)", id)
	}
	alice.ID = id
	got, err := s.User(bg, id)
	must(t, err)
	checkUser(t, got, alice)

	bob := model.RegisteredUser{Name: "bob", Created: t0}
	bid, err := s.CreateUser(bg, bob, model.UserKey{Fingerprint: "fb"})
	must(t, err)
	if bid != 2 {
		t.Fatalf("second user id = %d", bid)
	}
	bob.ID = bid

	_, err = s.User(bg, 99)
	wantErr(t, err, store.ErrNotFound, "User(99)")
	_, err = s.UserByName(bg, "carol")
	wantErr(t, err, store.ErrNotFound, "UserByName(carol)")

	users, err := s.Users(bg)
	must(t, err)
	if len(users) != 2 || users[0].ID != 1 || users[1].ID != 2 {
		t.Fatalf("users = %+v", users)
	}
	checkUser(t, users[0], alice)
	checkUser(t, users[1], bob)

	// A key collision fails the whole registration.
	_, err = s.CreateUser(bg, model.RegisteredUser{Name: "carol"}, model.UserKey{Fingerprint: "FA"})
	wantErr(t, err, store.ErrConflict, "CreateUser with a linked fingerprint")
	_, err = s.UserByName(bg, "carol")
	wantErr(t, err, store.ErrNotFound, "half-created user")

	// UpdateUser replaces the mutable fields and keeps Created.
	upd := alice
	upd.Name, upd.Comment, upd.CommentHash, upd.AvatarHash = "Alicia", "", model.Hash{}, hash(9)
	upd.LastSeen, upd.LastChannel, upd.Created = t0.Add(2*time.Hour), 0, t0.Add(-time.Hour)
	must(t, s.UpdateUser(bg, upd))
	got, _ = s.User(bg, id)
	upd.Created = alice.Created
	checkUser(t, got, upd)
	if _, err := s.UserByName(bg, "alice"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("old name still resolves: %v", err)
	}
	wantErr(t, s.UpdateUser(bg, model.RegisteredUser{ID: 99, Name: "x"}), store.ErrNotFound, "UpdateUser(99)")

	// Ids are never reused.
	must(t, s.DeleteUser(bg, bid))
	cid, err := s.CreateUser(bg, model.RegisteredUser{Name: "carol"}, model.UserKey{Fingerprint: "fc"})
	must(t, err)
	if cid != 3 {
		t.Fatalf("id after deletion = %d, want 3", cid)
	}
	users, _ = s.Users(bg)
	users[0].Name = "mutated"
	if u, _ := s.User(bg, id); u.Name != "Alicia" {
		t.Fatal("Users result aliases store state")
	}
}

func testUserNames(t *testing.T, s store.Store) {
	id, err := s.CreateUser(bg, model.RegisteredUser{Name: "Alice"}, model.UserKey{Fingerprint: "fa"})
	must(t, err)
	for _, n := range []string{"alice", "ALICE", "aLiCe"} {
		_, err := s.CreateUser(bg, model.RegisteredUser{Name: n}, model.UserKey{Fingerprint: model.Fingerprint("k" + n)})
		wantErr(t, err, store.ErrConflict, "duplicate name "+n)
		u, err := s.UserByName(bg, n)
		if err != nil || u.ID != id || u.Name != "Alice" {
			t.Fatalf("UserByName(%q) = %+v, %v", n, u, err)
		}
	}
	// Non-ASCII names fold too.
	uid, err := s.CreateUser(bg, model.RegisteredUser{Name: "Ärger"}, model.UserKey{Fingerprint: "fu"})
	must(t, err)
	_, err = s.CreateUser(bg, model.RegisteredUser{Name: "äRGER"}, model.UserKey{Fingerprint: "fv"})
	wantErr(t, err, store.ErrConflict, "duplicate non-ASCII name")
	if u, err := s.UserByName(bg, "ÄRGER"); err != nil || u.ID != uid {
		t.Fatalf("UserByName(ÄRGER) = %+v, %v", u, err)
	}

	// Renaming onto another user's name (any case) conflicts; changing the
	// case of one's own name does not.
	wantErr(t, s.UpdateUser(bg, model.RegisteredUser{ID: uid, Name: "ALICE"}), store.ErrConflict, "rename onto alice")
	must(t, s.UpdateUser(bg, model.RegisteredUser{ID: id, Name: "ALICE"}))
	if u, _ := s.UserByName(bg, "alice"); u.Name != "ALICE" {
		t.Fatalf("case-only rename = %+v", u)
	}
	// Distinct names stay distinct.
	_, err = s.CreateUser(bg, model.RegisteredUser{Name: "Alice2"}, model.UserKey{Fingerprint: "fw"})
	must(t, err)
}

func testKeys(t *testing.T, s store.Store) {
	k1 := model.UserKey{Fingerprint: "aa11", SPKI: []byte("spki-1"), Added: t0, LastUsed: t0.Add(time.Minute)}
	id, err := s.CreateUser(bg, model.RegisteredUser{Name: "alice"}, k1)
	must(t, err)
	k1.UserID = id
	got, err := s.KeyByFingerprint(bg, "aa11")
	must(t, err)
	checkKey(t, got, k1)
	// Fingerprints are compared case-insensitively and stored lowercase.
	got, err = s.KeyByFingerprint(bg, "AA11")
	must(t, err)
	checkKey(t, got, k1)

	k2 := model.UserKey{Fingerprint: "00FF", UserID: id, SPKI: []byte("spki-2"), Added: t0}
	must(t, s.AddKey(bg, k2))
	k2.Fingerprint = "00ff"
	wantErr(t, s.AddKey(bg, model.UserKey{Fingerprint: "aA11", UserID: id}), store.ErrConflict, "AddKey duplicate")
	wantErr(t, s.AddKey(bg, model.UserKey{Fingerprint: "new", UserID: 99}), store.ErrNotFound, "AddKey unknown user")
	_, err = s.KeyByFingerprint(bg, "new")
	wantErr(t, err, store.ErrNotFound, "key of failed AddKey")

	keys, err := s.UserKeys(bg, id)
	must(t, err)
	if len(keys) != 2 {
		t.Fatalf("UserKeys = %+v", keys)
	}
	checkKey(t, keys[0], k2) // ordered by fingerprint
	checkKey(t, keys[1], k1)
	keys[0].SPKI[0] = 'X'
	if again, _ := s.KeyByFingerprint(bg, "00ff"); again.SPKI[0] != 's' {
		t.Fatal("UserKeys aliases SPKI")
	}
	if none, err := s.UserKeys(bg, 99); err != nil || len(none) != 0 {
		t.Fatalf("UserKeys(99) = %v, %v", none, err)
	}

	wantErr(t, s.RemoveKey(bg, "nope"), store.ErrNotFound, "RemoveKey unknown")
	must(t, s.RemoveKey(bg, "AA11"))
	_, err = s.KeyByFingerprint(bg, "aa11")
	wantErr(t, err, store.ErrNotFound, "removed key")
	wantErr(t, s.RemoveKey(bg, "00ff"), store.ErrConflict, "removing the last key")
	if keys, _ := s.UserKeys(bg, id); len(keys) != 1 {
		t.Fatalf("last key was removed: %+v", keys)
	}
	// A removed fingerprint can be linked again, to anyone.
	bid, err := s.CreateUser(bg, model.RegisteredUser{Name: "bob"}, model.UserKey{Fingerprint: "aa11"})
	must(t, err)
	if k, _ := s.KeyByFingerprint(bg, "aa11"); k.UserID != bid {
		t.Fatalf("relinked key = %+v", k)
	}
}

func testDeleteUser(t *testing.T, s store.Store) {
	must(t, s.PutChannel(bg, model.Channel{ID: 1, Name: "a", InheritACL: true}))
	id, err := s.CreateUser(bg, model.RegisteredUser{Name: "alice"}, model.UserKey{Fingerprint: "fa"})
	must(t, err)
	other, err := s.CreateUser(bg, model.RegisteredUser{Name: "bob"}, model.UserKey{Fingerprint: "fb"})
	must(t, err)
	must(t, s.AddKey(bg, model.UserKey{Fingerprint: "fc", UserID: id}))
	must(t, s.SetACL(bg, 1, model.ChannelACL{InheritACL: true,
		Entries: []model.ACLEntry{
			{ApplyHere: true, HasUser: true, UserID: id, Grant: model.PermSpeak},
			{ApplyHere: true, Group: "g", Grant: model.PermEnter},
			{ApplyHere: true, HasUser: true, UserID: other, Grant: model.PermMove},
		},
		Groups: []model.Group{{Name: "g", Add: []model.UserID{other, id}, Remove: []model.UserID{id}}},
	}))
	must(t, s.DeleteUser(bg, id))
	wantErr(t, s.DeleteUser(bg, id), store.ErrNotFound, "deleting twice")
	_, err = s.User(bg, id)
	wantErr(t, err, store.ErrNotFound, "deleted user")
	for _, fp := range []model.Fingerprint{"fa", "fc"} {
		_, err := s.KeyByFingerprint(bg, fp)
		wantErr(t, err, store.ErrNotFound, "key survived user deletion")
	}
	if _, err := s.UserByName(bg, "alice"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("name survived deletion: %v", err)
	}
	acls, _ := s.ACLs(bg)
	want := model.ChannelACL{InheritACL: true,
		Entries: []model.ACLEntry{
			{ApplyHere: true, Group: "g", Grant: model.PermEnter},
			{ApplyHere: true, HasUser: true, UserID: other, Grant: model.PermMove},
		},
		Groups: []model.Group{{Name: "g", Add: []model.UserID{other}, Remove: []model.UserID{}}},
	}
	got := acls[1]
	if len(got.Groups) == 1 && len(got.Groups[0].Remove) == 0 {
		got.Groups[0].Remove = []model.UserID{} // nil and empty are equivalent
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ACL after DeleteUser =\n%+v\nwant\n%+v", got, want)
	}
	// The name is free again.
	_, err = s.CreateUser(bg, model.RegisteredUser{Name: "Alice"}, model.UserKey{Fingerprint: "fa"})
	must(t, err)
}

func testTouch(t *testing.T, s store.Store) {
	a, _ := s.CreateUser(bg, model.RegisteredUser{Name: "a", Created: t0}, model.UserKey{Fingerprint: "fa"})
	b, _ := s.CreateUser(bg, model.RegisteredUser{Name: "b", Comment: "keep"}, model.UserKey{Fingerprint: "fb"})
	must(t, s.TouchUsers(bg, nil))
	must(t, s.TouchUsers(bg, []model.UserSeen{
		{UserID: a, LastSeen: t0.Add(time.Second), LastChannel: 4},
		{UserID: 99, LastSeen: t0, LastChannel: 1}, // unknown: ignored
		{UserID: b, LastSeen: t0.Add(2 * time.Second), LastChannel: 0},
	}))
	ua, _ := s.User(bg, a)
	ub, _ := s.User(bg, b)
	if !ua.LastSeen.Equal(t0.Add(time.Second)) || ua.LastChannel != 4 || !ua.Created.Equal(t0) || ua.Name != "a" {
		t.Fatalf("touched a = %+v", ua)
	}
	if !ub.LastSeen.Equal(t0.Add(2*time.Second)) || ub.Comment != "keep" {
		t.Fatalf("touched b = %+v", ub)
	}
	if _, err := s.User(bg, 99); !errors.Is(err, store.ErrNotFound) {
		t.Fatal("TouchUsers created a user")
	}
}

// LastUsed (for -account-retention) starts at Created unless given, is
// raised by TouchUsers and never lowered by it, and UpdateUser keeps it.
func testUserLastUsed(t *testing.T, s store.Store) {
	a, err := s.CreateUser(bg, model.RegisteredUser{Name: "a", Created: t0}, model.UserKey{Fingerprint: "fa"})
	must(t, err)
	b, err := s.CreateUser(bg, model.RegisteredUser{Name: "b", Created: t0, LastUsed: t0.Add(time.Hour)}, model.UserKey{Fingerprint: "fb"})
	must(t, err)
	if u, _ := s.User(bg, a); !sameTime(u.LastUsed, t0) {
		t.Fatalf("a.LastUsed = %v, want Created %v", u.LastUsed, t0)
	}
	if u, _ := s.User(bg, b); !sameTime(u.LastUsed, t0.Add(time.Hour)) {
		t.Fatalf("b.LastUsed = %v, want the given %v", u.LastUsed, t0.Add(time.Hour))
	}
	must(t, s.TouchUsers(bg, []model.UserSeen{
		{UserID: a, LastSeen: t0.Add(2 * time.Hour)},
		{UserID: b, LastSeen: t0.Add(-time.Hour)}, // older: LastSeen follows, LastUsed does not go back
	}))
	ua, _ := s.User(bg, a)
	ub, _ := s.User(bg, b)
	if !sameTime(ua.LastUsed, t0.Add(2*time.Hour)) {
		t.Fatalf("touched a.LastUsed = %v", ua.LastUsed)
	}
	if !sameTime(ub.LastUsed, t0.Add(time.Hour)) || !sameTime(ub.LastSeen, t0.Add(-time.Hour)) {
		t.Fatalf("touched b = %+v", ub)
	}
	upd := ua
	upd.Name, upd.LastUsed = "a2", t0.Add(-24*time.Hour)
	must(t, s.UpdateUser(bg, upd))
	if u, _ := s.User(bg, a); u.Name != "a2" || !sameTime(u.LastUsed, t0.Add(2*time.Hour)) {
		t.Fatalf("UpdateUser changed LastUsed: %+v", u)
	}
	users, err := s.Users(bg)
	must(t, err)
	if len(users) != 2 || !sameTime(users[0].LastUsed, t0.Add(2*time.Hour)) || !sameTime(users[1].LastUsed, t0.Add(time.Hour)) {
		t.Fatalf("Users() LastUsed = %+v", users)
	}
}

func testUserCount(t *testing.T, s store.Store) {
	if n, err := s.UserCount(bg); err != nil || n != 0 {
		t.Fatalf("empty UserCount = %d, %v", n, err)
	}
	a, _ := s.CreateUser(bg, model.RegisteredUser{Name: "a"}, model.UserKey{Fingerprint: "fa"})
	_, _ = s.CreateUser(bg, model.RegisteredUser{Name: "b"}, model.UserKey{Fingerprint: "fb"})
	if n, err := s.UserCount(bg); err != nil || n != 2 {
		t.Fatalf("UserCount = %d, %v; want 2", n, err)
	}
	must(t, s.DeleteUser(bg, a))
	if n, err := s.UserCount(bg); err != nil || n != 1 {
		t.Fatalf("UserCount after delete = %d, %v; want 1", n, err)
	}
}

func testSeenWriter(t *testing.T, s store.Store) {
	a, _ := s.CreateUser(bg, model.RegisteredUser{Name: "a"}, model.UserKey{Fingerprint: "fa"})
	b, _ := s.CreateUser(bg, model.RegisteredUser{Name: "b"}, model.UserKey{Fingerprint: "fb"})
	w := store.NewSeenWriter(s, time.Hour, func(err error) { t.Error(err) })
	w.Record(model.UserSeen{UserID: a, LastSeen: t0, LastChannel: 1})
	w.Record(model.UserSeen{UserID: a, LastSeen: t0.Add(time.Minute), LastChannel: 2}) // coalesced: last wins
	w.Record(model.UserSeen{UserID: model.NoUser, LastSeen: t0})                       // ignored
	if u, _ := s.User(bg, a); !u.LastSeen.IsZero() {
		t.Fatal("SeenWriter wrote synchronously")
	}
	must(t, w.Flush(bg))
	if u, _ := s.User(bg, a); !u.LastSeen.Equal(t0.Add(time.Minute)) || u.LastChannel != 2 {
		t.Fatalf("after flush a = %+v", u)
	}
	must(t, w.Flush(bg)) // nothing queued
	w.Record(model.UserSeen{UserID: b, LastSeen: t0, LastChannel: 5})
	must(t, w.Close()) // Close flushes
	if u, _ := s.User(bg, b); !u.LastSeen.Equal(t0) || u.LastChannel != 5 {
		t.Fatalf("after close b = %+v", u)
	}
	w.Record(model.UserSeen{UserID: b, LastSeen: t0.Add(time.Hour)})
	wantErr(t, w.Flush(bg), store.ErrClosed, "Flush after Close")
	must(t, w.Close())

	// The ticker flushes on its own.
	w = store.NewSeenWriter(s, 5*time.Millisecond, nil)
	defer w.Close()
	w.Record(model.UserSeen{UserID: a, LastSeen: t0.Add(time.Hour), LastChannel: 9})
	deadline := time.Now().Add(5 * time.Second)
	for {
		if u, _ := s.User(bg, a); u.LastChannel == 9 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("periodic flush never happened")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func checkBans(t *testing.T, got, want []model.Ban) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("bans = %+v, want %+v", got, want)
	}
	for i := range want {
		g, w := got[i], want[i]
		if g.Address != w.Address || g.Fingerprint != w.Fingerprint || g.Name != w.Name || g.Reason != w.Reason ||
			!g.Start.Equal(w.Start) || g.Duration != w.Duration || g.BannedBy != w.BannedBy {
			t.Fatalf("ban %d = %+v, want %+v", i, g, w)
		}
	}
}

func testBans(t *testing.T, s store.Store) {
	now := time.Now()
	bans := []model.Ban{
		{Address: netip.MustParsePrefix("203.0.113.0/24"), Name: "net", Reason: "spam", Start: t0, Duration: 0, BannedBy: "mod"},
		{Fingerprint: "deadbeef", Name: "key", Reason: "rude", Start: now.Add(-2 * time.Hour), Duration: time.Hour, BannedBy: "admin"}, // expired
		{Address: netip.MustParsePrefix("2001:db8::1/128"), Fingerprint: "cafe", Start: now.Add(-time.Minute), Duration: 24 * time.Hour},
		{Address: netip.MustParsePrefix("::ffff:198.51.100.7/128"), Start: now.Add(-time.Hour), Duration: time.Hour}, // expires exactly now-ish
		{Name: "empty"},
	}
	must(t, s.SetBans(bg, bans))
	got, err := s.Bans(bg)
	must(t, err)
	checkBans(t, got, bans)
	if got[0].Address.Addr().Is4() != true || !got[3].Address.Addr().Is4In6() {
		t.Fatalf("address families changed: %v %v", got[0].Address, got[3].Address)
	}
	for i, wantExpired := range []bool{false, true, false, true, false} {
		if got[i].Expired(now) != wantExpired {
			t.Fatalf("ban %d Expired(now) = %v", i, !wantExpired)
		}
	}
	got[0].Name = "mutated"
	again, _ := s.Bans(bg)
	checkBans(t, again, bans)

	if p, ok := s.(store.BanPruner); ok {
		n, err := p.PruneExpiredBans(bg, now)
		must(t, err)
		if n != 2 {
			t.Fatalf("pruned %d bans, want 2", n)
		}
		left, _ := s.Bans(bg)
		checkBans(t, left, []model.Ban{bans[0], bans[2], bans[4]})
		if n, _ := p.PruneExpiredBans(bg, now); n != 0 {
			t.Fatalf("second prune removed %d", n)
		}
		// Far future: only permanent bans survive.
		n, _ = p.PruneExpiredBans(bg, now.Add(48*time.Hour))
		left, _ = s.Bans(bg)
		if n != 1 {
			t.Fatalf("future prune removed %d", n)
		}
		checkBans(t, left, []model.Ban{bans[0], bans[4]})
	}

	must(t, s.SetBans(bg, bans[:1]))
	got, _ = s.Bans(bg)
	checkBans(t, got, bans[:1])
	must(t, s.SetBans(bg, nil))
	if got, _ := s.Bans(bg); len(got) != 0 {
		t.Fatalf("bans after clear = %+v", got)
	}
}

func testBlobs(t *testing.T, s store.Store) {
	h := hash(1)
	data := []byte("hello, blob")
	created := time.Now().Add(-2 * time.Hour).Round(time.Microsecond)
	must(t, s.PutBlob(bg, model.Blob{Hash: h, Mime: "text/plain", Data: data, Created: created}))
	data[0] = 'J' // the store copied it
	b, err := s.GetBlob(bg, h)
	must(t, err)
	if b.Hash != h || b.Mime != "text/plain" || string(b.Data) != "hello, blob" || !b.Created.Equal(created) {
		t.Fatalf("GetBlob = %+v", b)
	}
	b.Data[0] = 'Y'
	if b2, _ := s.GetBlob(bg, h); string(b2.Data) != "hello, blob" {
		t.Fatal("GetBlob aliases stored data")
	}
	_, err = s.GetBlob(bg, hash(2))
	wantErr(t, err, store.ErrNotFound, "missing blob")

	// Storing an existing hash is a no-op for the content.
	must(t, s.PutBlob(bg, model.Blob{Hash: h, Mime: "image/png", Data: []byte("other")}))
	if b, _ := s.GetBlob(bg, h); b.Mime != "text/plain" || string(b.Data) != "hello, blob" {
		t.Fatalf("re-put changed the blob: %+v", b)
	}

	// Empty content and a zero Created (the store fills it in).
	before := time.Now().Add(-time.Second)
	must(t, s.PutBlob(bg, model.Blob{Hash: hash(3), Mime: "application/octet-stream"}))
	if b, err := s.GetBlob(bg, hash(3)); err != nil || len(b.Data) != 0 || b.Created.Before(before) {
		t.Fatalf("empty blob = %+v, %v", b, err)
	}

	// LastUsed starts at Created and moves forward on use.
	old := hash(4)
	must(t, s.PutBlob(bg, model.Blob{Hash: old, Mime: "image/webp", Data: make([]byte, 1234), Created: created}))
	info, err := s.BlobInfo(bg)
	must(t, err)
	if len(info) != 3 {
		t.Fatalf("BlobInfo = %+v", info)
	}
	byHash := map[model.Hash]store.BlobMeta{}
	for i, m := range info {
		if i > 0 && bytes.Compare(info[i-1].Hash[:], m.Hash[:]) >= 0 {
			t.Fatalf("BlobInfo not ordered by hash: %+v", info)
		}
		byHash[m.Hash] = m
	}
	m := byHash[old]
	if m.Mime != "image/webp" || m.Size != 1234 || !m.Created.Equal(created) || !m.LastUsed.Equal(created) {
		t.Fatalf("BlobInfo(old) = %+v", m)
	}
	if byHash[h].Size != int64(len("hello, blob")) {
		t.Fatalf("BlobInfo(h) = %+v", byHash[h])
	}
	if byHash[h].LastUsed.Before(time.Now().Add(-time.Hour)) {
		t.Fatalf("fetched blob LastUsed not refreshed: %+v", byHash[h])
	}
	_, err = s.GetBlob(bg, old)
	must(t, err)
	info, _ = s.BlobInfo(bg)
	for _, m := range info {
		if m.Hash == old && !m.LastUsed.After(created.Add(time.Hour)) {
			t.Fatalf("GetBlob did not refresh LastUsed: %+v", m)
		}
	}

	must(t, s.DeleteBlob(bg, h))
	must(t, s.DeleteBlob(bg, h)) // idempotent
	_, err = s.GetBlob(bg, h)
	wantErr(t, err, store.ErrNotFound, "deleted blob")
	if info, _ := s.BlobInfo(bg); len(info) != 2 {
		t.Fatalf("BlobInfo after delete = %+v", info)
	}
}

func testBatched(t *testing.T, s store.Store) {
	var ids []model.UserID
	for i, n := range []string{"Alice", "bob", "Ärger"} {
		id, err := s.CreateUser(bg, model.RegisteredUser{Name: n, Created: t0},
			model.UserKey{Fingerprint: model.Fingerprint(fmt.Sprintf("f%d", i))})
		must(t, err)
		ids = append(ids, id)
	}
	must(t, s.AddKey(bg, model.UserKey{Fingerprint: "f9", UserID: ids[1]}))

	names := func(us []model.RegisteredUser) string {
		var out []string
		for _, u := range us {
			out = append(out, u.Name)
		}
		return strings.Join(out, ",")
	}
	us, err := s.UsersByIDs(bg, []model.UserID{ids[2], 999, ids[0], ids[0]})
	must(t, err)
	if names(us) != "Alice,Ärger" {
		t.Fatalf("UsersByIDs = %q", names(us))
	}
	if us, err := s.UsersByIDs(bg, nil); err != nil || len(us) != 0 {
		t.Fatalf("UsersByIDs(nil) = %v, %v", us, err)
	}
	us, err = s.UsersByNames(bg, []string{"ALICE", "nobody", "äRGER", "alice"})
	must(t, err)
	if names(us) != "Alice,Ärger" {
		t.Fatalf("UsersByNames = %q", names(us))
	}
	// More than one query's worth of parameters.
	many := make([]model.UserID, 0, 1200)
	for i := 0; i < 1200; i++ {
		many = append(many, model.UserID(1000+i))
	}
	many = append(many, ids[1])
	us, err = s.UsersByIDs(bg, many)
	must(t, err)
	if names(us) != "bob" {
		t.Fatalf("UsersByIDs(many) = %q", names(us))
	}
	us[0].Name = "mutated"
	if u, _ := s.User(bg, ids[1]); u.Name != "bob" {
		t.Fatal("UsersByIDs aliases store state")
	}

	counts, err := s.KeyCounts(bg)
	must(t, err)
	if len(counts) != 3 || counts[ids[0]] != 1 || counts[ids[1]] != 2 || counts[ids[2]] != 1 {
		t.Fatalf("KeyCounts = %v", counts)
	}

	must(t, s.PutBlob(bg, model.Blob{Hash: hash(1), Mime: "text/plain", Data: []byte("abc"), Created: t0}))
	must(t, s.PutBlob(bg, model.Blob{Hash: hash(2), Mime: "text/plain", Data: []byte("hello"), Created: t0}))
	has, err := s.HasBlobs(bg, []model.Hash{hash(1), hash(3), hash(2)})
	must(t, err)
	if len(has) != 2 || !has[hash(1)] || !has[hash(2)] {
		t.Fatalf("HasBlobs = %v", has)
	}
	// HasBlobs does not touch LastUsed.
	info, _ := s.BlobInfo(bg)
	for _, m := range info {
		if !m.LastUsed.Equal(t0) {
			t.Fatalf("HasBlobs refreshed LastUsed: %+v", m)
		}
	}
	n, err := s.BlobBytes(bg)
	must(t, err)
	if n != 8 {
		t.Fatalf("BlobBytes = %d, want 8", n)
	}
}

// testConcurrent runs one writer (as the state actor would) against several
// readers (as blob fetch goroutines would); run it under -race.
func testConcurrent(t *testing.T, s store.Store) {
	const n = 40
	for i := 0; i < 4; i++ {
		must(t, s.PutBlob(bg, model.Blob{Hash: hash(byte(100 + i)), Mime: "x/y", Data: []byte{byte(i)}}))
	}
	var wg sync.WaitGroup
	errc := make(chan error, 64)
	stop := make(chan struct{})
	wg.Add(1)
	go func() { // writer
		defer wg.Done()
		defer close(stop)
		for i := 1; i <= n; i++ {
			id := model.ChannelID(i)
			if err := s.PutChannel(bg, model.Channel{ID: id, Name: fmt.Sprint("c", i), InheritACL: true}); err != nil {
				errc <- err
				return
			}
			if err := s.SetACL(bg, id, model.ChannelACL{InheritACL: true, Entries: []model.ACLEntry{{ApplyHere: true, Group: "all", Grant: model.PermSpeak}}}); err != nil {
				errc <- err
				return
			}
			if err := s.PutBlob(bg, model.Blob{Hash: hash(byte(i)), Mime: "x/y", Data: []byte{byte(i)}}); err != nil {
				errc <- err
				return
			}
			if _, err := s.CreateUser(bg, model.RegisteredUser{Name: fmt.Sprint("u", i)}, model.UserKey{Fingerprint: model.Fingerprint(fmt.Sprint("f", i))}); err != nil {
				errc <- err
				return
			}
		}
	}()
	for r := 0; r < 6; r++ {
		wg.Add(1)
		go func(r int) { // readers
			defer wg.Done()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				b, err := s.GetBlob(bg, hash(byte(100+(i+r)%4)))
				if err != nil || len(b.Data) != 1 {
					errc <- fmt.Errorf("reader GetBlob: %+v, %v", b, err)
					return
				}
				if _, err := s.Channels(bg); err != nil {
					errc <- err
					return
				}
				if _, err := s.ACLs(bg); err != nil {
					errc <- err
					return
				}
				if _, err := s.KeyByFingerprint(bg, "f1"); err != nil && !errors.Is(err, store.ErrNotFound) {
					errc <- err
					return
				}
			}
		}(r)
	}
	wg.Wait()
	close(errc)
	for err := range errc {
		t.Fatal(err)
	}
	chs, _ := s.Channels(bg)
	users, _ := s.Users(bg)
	if len(chs) != n+1 || len(users) != n {
		t.Fatalf("after concurrent run: %d channels, %d users", len(chs), len(users))
	}
}

func testClosed(t *testing.T, s store.Store) {
	must(t, s.Close())
	if err := s.Close(); err != nil && !errors.Is(err, store.ErrClosed) {
		t.Fatalf("second Close: %v", err)
	}
	_, err := s.GetMeta(bg, store.MetaServerID)
	wantErr(t, err, store.ErrClosed, "GetMeta after Close")
	wantErr(t, s.SetMeta(bg, "x", "y"), store.ErrClosed, "SetMeta after Close")
	_, err = s.Channels(bg)
	wantErr(t, err, store.ErrClosed, "Channels after Close")
	wantErr(t, s.PutChannel(bg, model.Channel{ID: 1}), store.ErrClosed, "PutChannel after Close")
	_, err = s.GetBlob(bg, hash(1))
	wantErr(t, err, store.ErrClosed, "GetBlob after Close")
	_, err = s.CreateUser(bg, model.RegisteredUser{Name: "a"}, model.UserKey{Fingerprint: "f"})
	wantErr(t, err, store.ErrClosed, "CreateUser after Close")
}

// RunReopen checks that everything written survives Close and reopening.
// open must open the store at dir, creating it when absent.
func RunReopen(t *testing.T, open func(t *testing.T, dir string) store.Store) {
	dir := t.TempDir()
	s := open(t, dir)
	serverID, err := s.GetMeta(bg, store.MetaServerID)
	must(t, err)
	version, err := s.GetMeta(bg, store.MetaSchemaVersion)
	must(t, err)
	chans := sampleChannels()
	for _, c := range chans {
		must(t, s.PutChannel(bg, c))
	}
	must(t, s.AddLink(bg, model.ChannelLink{A: 1, B: 7}))
	acl := model.ChannelACL{InheritACL: false,
		Entries: []model.ACLEntry{{ApplyHere: true, HasUser: true, UserID: 1, Grant: model.PermAll}, {ApplySubs: true, Group: "g", Deny: model.PermSpeak}},
		Groups:  []model.Group{{Name: "g", Inherit: true, Add: []model.UserID{1, 2}, Remove: []model.UserID{3}}}}
	must(t, s.SetACL(bg, 2, acl))
	alice := model.RegisteredUser{Name: "Alice", Comment: "c", CommentHash: hash(3), AvatarHash: hash(4), Created: t0, LastSeen: t0.Add(time.Hour), LastChannel: 2}
	id, err := s.CreateUser(bg, alice, model.UserKey{Fingerprint: "fa", SPKI: []byte{9}, Added: t0})
	must(t, err)
	alice.ID = id
	must(t, s.AddKey(bg, model.UserKey{Fingerprint: "fb", UserID: id, Added: t0}))
	bans := []model.Ban{{Address: netip.MustParsePrefix("10.0.0.0/8"), Name: "n", Reason: "r", Start: t0, Duration: time.Hour}}
	must(t, s.SetBans(bg, bans))
	must(t, s.PutBlob(bg, model.Blob{Hash: hash(5), Mime: "image/png", Data: []byte("png"), Created: t0}))
	uploadTime := time.Now()
	expires := uploadTime.Add(time.Minute)
	_, err = s.PutBlobUpload(bg, model.Blob{Hash: hash(7), Mime: "image/png", Data: []byte("draft")},
		store.BlobUploadLimits{Now: uploadTime, Expires: expires})
	must(t, err)
	must(t, s.SetConfigValue(bg, "server-name", "neo"))
	must(t, s.SetMeta(bg, store.MetaAdminTokenHash, "abc"))
	must(t, s.SetGuestAvatar(bg, "fg", hash(6), t0))
	must(t, s.Close())

	s = open(t, dir)
	defer s.Close()
	if v, _ := s.GetMeta(bg, store.MetaServerID); v != serverID {
		t.Fatalf("server id changed across reopen: %q -> %q", serverID, v)
	}
	if v, _ := s.GetMeta(bg, store.MetaSchemaVersion); v != version {
		t.Fatalf("schema version changed across reopen: %q -> %q", version, v)
	}
	if v, _ := s.GetMeta(bg, store.MetaAdminTokenHash); v != "abc" {
		t.Fatalf("admin token hash = %q", v)
	}
	if h, _ := s.GuestAvatar(bg, "fg"); h != hash(6) {
		t.Fatalf("guest avatar after reopen = %x", h)
	}
	chs, _ := s.Channels(bg)
	if want := append([]model.Channel{store.DefaultRoot()}, chans...); !reflect.DeepEqual(chs, want) {
		t.Fatalf("channels after reopen = %+v", chs)
	}
	if links, _ := s.Links(bg); !reflect.DeepEqual(links, []model.ChannelLink{{A: 1, B: 7}}) {
		t.Fatalf("links after reopen = %v", links)
	}
	acls, _ := s.ACLs(bg)
	if !reflect.DeepEqual(acls[2], acl) || !reflect.DeepEqual(acls[model.RootChannel], store.DefaultRootACL()) || len(acls) != 2 {
		t.Fatalf("ACLs after reopen = %+v (the seed must not run twice)", acls)
	}
	u, err := s.UserByName(bg, "alice")
	must(t, err)
	checkUser(t, u, alice)
	if keys, _ := s.UserKeys(bg, id); len(keys) != 2 || !bytes.Equal(keys[0].SPKI, []byte{9}) || !keys[0].Added.Equal(t0) {
		t.Fatalf("keys after reopen = %+v", keys)
	}
	got, _ := s.Bans(bg)
	checkBans(t, got, bans)
	if b, err := s.GetBlob(bg, hash(5)); err != nil || string(b.Data) != "png" || !b.Created.Equal(t0) {
		t.Fatalf("blob after reopen = %+v, %v", b, err)
	}
	must(t, s.UseBlobs(bg, []model.Hash{hash(7)}, uploadTime, false))
	if n, err := s.PrunePendingBlobs(bg, expires); n != 1 || err != nil {
		t.Fatalf("prune pending blob after reopen: count %d, %v", n, err)
	}
	if _, err := s.GetBlob(bg, hash(5)); err != nil {
		t.Fatalf("published blob was pruned after reopen: %v", err)
	}
	if m, _ := s.ConfigValues(bg); m["server-name"] != "neo" {
		t.Fatalf("config after reopen = %v", m)
	}
	// Ids keep counting from where they were.
	id2, err := s.CreateUser(bg, model.RegisteredUser{Name: "bob"}, model.UserKey{Fingerprint: "fc"})
	must(t, err)
	if id2 != id+1 {
		t.Fatalf("id after reopen = %d, want %d", id2, id+1)
	}
}
