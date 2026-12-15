package state

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/netip"
	"sync"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/config"
	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store"
	"github.com/thenets/mumble-neo/server/internal/store/memstore"
	"github.com/thenets/mumble-neo/server/internal/voice"
)

// superHarness has "root" as an -admin-fingerprints superuser and a
// moderator "mod" that holds Ban, Kick and Register in root through the
// ACL (delegated rights, not a superuser).
func superHarness(t *testing.T, tweak func(*config.Config)) (*harness, *client) {
	t.Helper()
	h := newHarness(t, func(c *config.Config) {
		c.AdminFingerprints = []string{string(fpOf("root"))}
		if tweak != nil {
			tweak(c)
		}
	})
	_, mod := h.join("mod")
	h.grantRoot(model.PermBan | model.PermKick | model.PermRegister)
	return h, mod
}

// A delegated moderator can neither put a superuser's fingerprint on the
// ban list nor kick-ban it, and no ban (fingerprint or address) keeps a
// superuser out.
func TestSuperuserCannotBeBanned(t *testing.T) {
	h, mod := superHarness(t, nil)
	_, su := h.join("root")
	if !su.superUser {
		t.Fatal("root is not a superuser")
	}

	res := h.setBanList(mod, &pb.Ban{Fingerprint: string(fpOf("root")), Reason: "coup"})
	if res.GetCode() != pb.Code_CODE_ADMIN_PROTECTED {
		t.Fatalf("BanListSet with the superuser's fingerprint: %v", res)
	}
	if len(h.a.bans) != 0 {
		t.Fatalf("ban list changed: %+v", h.a.bans)
	}
	if code := h.kick(mod, &pb.Kick{Session: uint32(su.session), Ban: true}); code != pb.Code_CODE_ADMIN_PROTECTED {
		t.Fatalf("kick-ban of the superuser: %v", code)
	}
	if _, ok := h.a.clients[su.session]; !ok {
		t.Fatal("superuser was removed")
	}

	// An address ban covering the superuser's address (allowed: it bans
	// others too) and a fingerprint ban that predates -admin-fingerprints.
	h.a.remove(su, pb.RemoveReason_REMOVE_REASON_LEFT, "", 0)
	if st := h.a.replaceBans([]model.Ban{
		{Address: netip.MustParsePrefix("192.0.2.0/24"), Start: h.now},
		{Fingerprint: fpOf("root"), Start: h.now},
	}); st != nil {
		t.Fatal(st)
	}
	if res, _ := h.tryJoin("root"); res.Session == 0 {
		t.Fatalf("superuser locked out by a ban: %+v", res.Reject)
	}
	if res, _ := h.tryJoin("someone"); res.Reject.GetReason() != pb.RejectReason_REJECT_REASON_BANNED {
		t.Fatalf("address ban does not apply to others: %+v", res)
	}
	// A ban list that already holds the entry can still be edited.
	if res := h.setBanList(mod,
		&pb.Ban{Address: []byte{192, 0, 2, 0}, MaskBits: 24},
		&pb.Ban{Fingerprint: string(fpOf("root"))},
		&pb.Ban{Fingerprint: string(fpOf("troll"))},
	); res.GetCode() != pb.Code_CODE_OK {
		t.Fatalf("editing a list with an existing superuser entry: %v", res)
	}
}

// countingStore counts the store reads the actor makes.
type countingStore struct {
	*memstore.Store
	mu                          sync.Mutex
	getBlob, hasBlobs, userByID int
	userKeys                    int
	failDeleteMeta, failSetACL  bool
}

var errInjected = errors.New("injected store failure")

func (s *countingStore) UserKeys(ctx context.Context, id model.UserID) ([]model.UserKey, error) {
	s.mu.Lock()
	s.userKeys++
	s.mu.Unlock()
	return s.Store.UserKeys(ctx, id)
}

func (s *countingStore) DeleteMeta(ctx context.Context, key string) error {
	if s.failDeleteMeta {
		return errInjected
	}
	return s.Store.DeleteMeta(ctx, key)
}

func (s *countingStore) SetACL(ctx context.Context, ch model.ChannelID, acl model.ChannelACL) error {
	if s.failSetACL {
		return errInjected
	}
	return s.Store.SetACL(ctx, ch, acl)
}

func (s *countingStore) GetBlob(ctx context.Context, h model.Hash) (model.Blob, error) {
	s.mu.Lock()
	s.getBlob++
	s.mu.Unlock()
	return s.Store.GetBlob(ctx, h)
}

func (s *countingStore) UseBlobs(ctx context.Context, hs []model.Hash, now time.Time, publish bool) error {
	s.mu.Lock()
	s.hasBlobs++
	s.mu.Unlock()
	return s.Store.UseBlobs(ctx, hs, now, publish)
}

func (s *countingStore) User(ctx context.Context, id model.UserID) (model.RegisteredUser, error) {
	s.mu.Lock()
	s.userByID++
	s.mu.Unlock()
	return s.Store.User(ctx, id)
}

// newCountingHarness is newHarness on a countingStore.
func newCountingHarness(t *testing.T) (*harness, *countingStore) {
	t.Helper()
	cs := &countingStore{Store: memstore.New()}
	cfg := config.Default()
	cfg.AdminToken = "test-admin-token"
	h := &harness{t: t, st: cs.Store, cfg: &cfg, now: time.Unix(1_800_000_000, 0)}
	a, err := New(Options{Config: &cfg, Store: cs, Router: voice.NewRouter(), Logger: discardLogger(),
		Now: func() time.Time { return h.now }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = a.seen.Close() })
	h.a = a
	return h, cs
}

// Forwarded attachments are checked for existence in one batched query,
// never by loading their content on the actor.
func TestForwardedAttachmentsBatchedExistence(t *testing.T) {
	h, cs := newCountingHarness(t)
	_, alice := h.join("alice")
	var hashes [][]byte
	for i := 0; i < maxAttachments; i++ {
		data := append([]byte{byte(i)}, pngBytes...)
		hh := model.Hash(sha256.Sum256(data))
		if err := h.st.PutBlob(ctxT(t), model.Blob{Hash: hh, Mime: "image/png", Data: data, Created: h.now}); err != nil {
			t.Fatal(err)
		}
		hashes = append(hashes, hh[:])
	}
	cs.getBlob, cs.hasBlobs = 0, 0
	if code := h.code(alice, &pb.TextMessageSend{ChannelIds: []uint32{0}, Attachments: hashes}); code != pb.Code_CODE_OK {
		t.Fatalf("forward: %v", code)
	}
	if cs.getBlob != 0 || cs.hasBlobs != 1 {
		t.Fatalf("store reads: GetBlob %d, HasBlobs %d; want 0 and 1", cs.getBlob, cs.hasBlobs)
	}
	missing := append(hashes[:1:1], make([]byte, 32))
	if code := h.code(alice, &pb.TextMessageSend{ChannelIds: []uint32{0}, Attachments: missing}); code != pb.Code_CODE_NOT_FOUND {
		t.Fatalf("unknown attachment: %v", code)
	}
}

// AclSet resolves its user ids with one batched query and caps the group
// members of the whole request.
func TestAclSetBatchedUserLookup(t *testing.T) {
	h, cs := newCountingHarness(t)
	_, admin := h.join("admin")
	h.admin(admin)
	carol := register(t, h.st, "carol")
	add := []uint32{uint32(carol), 9999, uint32(carol)}
	uid := uint32(carol)
	ghost := uint32(4242)
	set := func(groups []*pb.Group, entries ...*pb.AclEntry) *pb.Result {
		return h.banDo(admin, &pb.ClientMessage{Msg: &pb.ClientMessage_AclSet{AclSet: &pb.AclSet{
			ChannelId: 0, InheritAcls: true, Groups: groups, Acls: entries,
		}}}).GetResult()
	}
	cs.userByID = 0
	res := set([]*pb.Group{{Name: "g1", Add: add, Inherit: true, Inheritable: true}, {Name: "g2", Remove: add}},
		&pb.AclEntry{ApplyHere: true, UserId: &uid, Grant: uint64(model.PermSpeak)},
		&pb.AclEntry{ApplyHere: true, UserId: &ghost, Grant: uint64(model.PermSpeak)})
	if res.GetCode() != pb.Code_CODE_OK {
		t.Fatalf("AclSet: %v", res)
	}
	if cs.userByID != 0 {
		t.Fatalf("%d per-id User lookups", cs.userByID)
	}
	acl := h.a.chans[model.RootChannel].acl
	if len(acl.Groups) != 2 || len(acl.Groups[0].Add) != 1 || len(acl.Groups[1].Remove) != 1 || len(acl.Entries) != 1 {
		t.Fatalf("stored ACL: %+v", acl)
	}

	// 4096 members in total, spread over groups, is the limit.
	var groups []*pb.Group
	for i := 0; i < 3; i++ {
		groups = append(groups, &pb.Group{Name: fmt.Sprintf("big%d", i), Add: make([]uint32, 1500)})
	}
	if res := set(groups); res.GetCode() != pb.Code_CODE_INVALID_ARGUMENT {
		t.Fatalf("4500 group members: %v", res)
	}
}

// A Register holder cannot rename or delete an offline superuser's account
// or unlink its keys; a superuser can. The superuser is admitted on a
// -registered-only, password-protected server even unregistered.
func TestSuperuserAccountProtected(t *testing.T) {
	h, mod := superHarness(t, nil)
	_, su := h.join("root")
	uid := h.register(su, su)
	// A second, ordinary key on the superuser's account.
	ctx := ctxT(t)
	if err := h.st.AddKey(ctx, model.UserKey{Fingerprint: fpOf("root-laptop"), UserID: uid}); err != nil {
		t.Fatal(err)
	}
	h.leave(su)

	name := "pwned"
	if code := h.regCode(mod, &pb.UserListUpdate{UserId: uint32(uid), Name: &name}); code != pb.Code_CODE_ADMIN_PROTECTED {
		t.Fatalf("rename offline superuser account: %v", code)
	}
	if code := h.regCode(mod, &pb.UserListUpdate{UserId: uint32(uid), Remove: true}); code != pb.Code_CODE_ADMIN_PROTECTED {
		t.Fatalf("delete offline superuser account: %v", code)
	}
	if code := h.regCode(mod, &pb.KeyRemove{Fingerprint: string(fpOf("root"))}); code != pb.Code_CODE_ADMIN_PROTECTED {
		t.Fatalf("remove the superuser key: %v", code)
	}
	if code := h.regCode(mod, &pb.KeyRemove{Fingerprint: string(fpOf("root-laptop"))}); code != pb.Code_CODE_ADMIN_PROTECTED {
		t.Fatalf("remove another key of the superuser account: %v", code)
	}
	if _, err := h.st.User(ctx, uid); err != nil {
		t.Fatalf("account gone: %v", err)
	}

	// Ordinary accounts stay editable.
	_, bob := h.join("bob")
	bid := h.register(mod, bob)
	h.leave(bob)
	if code := h.regCode(mod, &pb.UserListUpdate{UserId: uint32(bid), Remove: true}); code != pb.Code_CODE_OK {
		t.Fatalf("delete ordinary account: %v", code)
	}

	// The superuser itself may edit its account.
	_, su = h.join("root")
	if code := h.regCode(su, &pb.KeyRemove{Fingerprint: string(fpOf("root-laptop"))}); code != pb.Code_CODE_OK {
		t.Fatalf("superuser removes its own extra key: %v", code)
	}
	h.leave(su)

	// Another superuser may delete it.
	h.a.superFPs[fpOf("root2")] = true
	_, su2 := h.join("root2")
	if code := h.regCode(su2, &pb.UserListUpdate{UserId: uint32(uid), Remove: true}); code != pb.Code_CODE_OK {
		t.Fatalf("superuser deletes the account: %v", code)
	}

	// Admission: registered-only and the server password do not apply.
	h.cfg.RegisteredOnly = true
	h.cfg.ServerPassword = "secret"
	if res, _ := h.tryJoin("root"); res.Session == 0 {
		t.Fatalf("unregistered superuser refused: %+v", res.Reject)
	}
	if res, _ := h.tryJoin("eve", withPassword("secret")); res.Reject.GetReason() != pb.RejectReason_REJECT_REASON_REGISTERED_ONLY {
		t.Fatalf("registered-only does not apply to others: %+v", res)
	}
}

// banFor matches an address with an IPv6 zone against a ban prefix.
func TestBanForZonedAddress(t *testing.T) {
	h := newHarness(t, nil)
	if st := h.a.replaceBans([]model.Ban{{Address: netip.MustParsePrefix("fe80::/64"), Start: h.now}}); st != nil {
		t.Fatal(st)
	}
	if _, ok := h.a.banFor(fpOf("x"), netip.MustParseAddr("fe80::1%eth0")); !ok {
		t.Fatal("zoned address escapes its ban")
	}
}

// Kick-banning a registered user bans every key of the account and voids
// its pending link codes.
func TestKickBanRegisteredBansAccount(t *testing.T) {
	h := newHarness(t, nil)
	_, mod := h.join("mod")
	h.admin(mod)
	_, victim := h.join("victim")
	uid := h.register(mod, victim)
	if err := h.st.AddKey(ctxT(t), model.UserKey{Fingerprint: fpOf("victim-phone"), UserID: uid}); err != nil {
		t.Fatal(err)
	}
	code, _ := h.a.newLinkCode(uid)
	if c := h.kick(mod, &pb.Kick{Session: uint32(victim.session), Ban: true, Reason: "spam"}); c != pb.Code_CODE_OK {
		t.Fatalf("kick-ban: %v", c)
	}
	res, _ := h.tryJoin("victim", withFP(fpOf("victim-phone")), withAddr("198.51.100.7"))
	if res.Reject.GetReason() != pb.RejectReason_REJECT_REASON_BANNED {
		t.Fatalf("other key of the banned account: %+v", res)
	}
	if _, ok := h.a.peekLinkCode(code); ok {
		t.Fatal("link code of the banned account still redeemable")
	}
	// An unregistered victim is banned by fingerprint and address only.
	_, other := h.join("other", withAddr("203.0.113.9"))
	n := len(h.a.bans)
	if c := h.kick(mod, &pb.Kick{Session: uint32(other.session), Ban: true}); c != pb.Code_CODE_OK || len(h.a.bans) != n+1 {
		t.Fatalf("kick-ban unregistered: %v, %d bans", c, len(h.a.bans))
	}
}

// A bootstrap token that cannot be spent fails the admission and grants
// nothing.
func TestBootstrapSpendFailureRejects(t *testing.T) {
	h, cs := newCountingHarness(t)
	tok := h.a.BootstrapToken()
	if tok == "" {
		t.Fatal("no bootstrap token armed")
	}
	cs.failDeleteMeta = true
	res, _ := h.tryJoin("boss", withAuth(func(a *pb.Authenticate) { a.AdminBootstrapToken = tok }))
	if res.Session != 0 {
		t.Fatal("admitted although the token could not be spent")
	}
	if admins := h.rootAdmins(); len(admins) != 0 {
		t.Fatalf("admin granted: %v", admins)
	}
}

// When storing the creator's admin group fails, the channel is created
// without it in memory too.
func TestChannelCreatorAdminGroupNotAppliedOnStoreFailure(t *testing.T) {
	h, cs := newCountingHarness(t)
	register(t, h.st, "carol")
	_, carol := h.join("carol")
	if carol.userID == model.NoUser {
		t.Fatal("carol not registered")
	}
	h.grantRoot(model.PermMakeChannel)
	cs.failSetACL = true
	r := h.do(carol, &pb.ChannelCreate{Parent: 0, Name: "mine"}).GetResult()
	if r.GetCode() != pb.Code_CODE_OK {
		t.Fatalf("create: %v", r)
	}
	if g := h.a.chans[model.ChannelID(r.ChannelId)].acl.Groups; len(g) != 0 {
		t.Fatalf("admin group applied in memory only: %+v", g)
	}
}

// UserListGet counts keys with one query, not one per user.
func TestUserListGetBatchedKeyCounts(t *testing.T) {
	h, cs := newCountingHarness(t)
	_, admin := h.join("admin")
	h.admin(admin)
	for _, n := range []string{"a", "b", "c", "d"} {
		register(t, h.st, n)
	}
	cs.userKeys = 0
	m := h.regDo(admin, &pb.UserListGet{})
	if l := m.GetUserList(); l == nil || len(l.Users) != 4 || l.Users[0].KeyCount != 1 {
		t.Fatalf("UserList: %v", m)
	}
	if cs.userKeys != 0 {
		t.Fatalf("%d per-user key lookups", cs.userKeys)
	}
}

// blobCheck runs the pre-upload check.
func (h *harness) blobCheck(c *client, put *pb.BlobPut) pb.Code {
	h.t.Helper()
	done := make(chan *pb.Result, 1)
	h.a.handle(&BlobCheck{Session: c.session, Put: put, Done: done})
	h.a.afterDrain()
	return (<-done).GetCode()
}

// uploadFresh is upload with the Fresh flag (the session layer created the
// blob for this upload).
func (h *harness) uploadFresh(c *client, purpose pb.BlobPurpose, target uint32, mime string, data []byte) *pb.Result {
	h.t.Helper()
	hash := model.Hash(sha256.Sum256(data))
	limits := store.BlobUploadLimits{Now: h.now, Expires: h.now.Add(time.Minute)}
	fresh, err := h.st.PutBlobUpload(ctxT(h.t), model.Blob{Hash: hash, Mime: mime, Data: data}, limits)
	if err != nil {
		h.t.Fatal(err)
	}
	done := make(chan *pb.Result, 1)
	h.a.handle(&BlobUploaded{Session: c.session, Put: &pb.BlobPut{Purpose: purpose, TargetId: target, Size: uint64(len(data)), Mime: mime, Sha256: hash[:]}, Hash: hash, Fresh: fresh, Done: done})
	h.a.afterDrain()
	return <-done
}

func (h *harness) stored(data []byte) bool {
	h.t.Helper()
	hash := model.Hash(sha256.Sum256(data))
	have, err := h.st.HasBlobs(ctxT(h.t), []model.Hash{hash})
	if err != nil {
		h.t.Fatal(err)
	}
	return have[hash]
}

// The pre-upload check applies the purpose's permission rules; an
// attachment needs TextMessage in the uploader's channel.
func TestBlobCheck(t *testing.T) {
	h := newHarness(t, nil)
	_, alice := h.join("alice")
	_, bob := h.join("bob")
	put := func(p pb.BlobPurpose, target uint32) *pb.BlobPut {
		return &pb.BlobPut{Purpose: p, TargetId: target, Size: 10, Mime: "image/png", Sha256: make([]byte, 32)}
	}
	cases := []struct {
		name string
		put  *pb.BlobPut
		want pb.Code
	}{
		{"own avatar", put(pb.BlobPurpose_BLOB_PURPOSE_AVATAR, 0), pb.Code_CODE_OK},
		{"other's avatar", put(pb.BlobPurpose_BLOB_PURPOSE_AVATAR, uint32(alice.session)), pb.Code_CODE_PERMISSION_DENIED},
		{"own comment", put(pb.BlobPurpose_BLOB_PURPOSE_COMMENT, uint32(bob.session)), pb.Code_CODE_OK},
		{"unknown session", put(pb.BlobPurpose_BLOB_PURPOSE_COMMENT, 999), pb.Code_CODE_NOT_FOUND},
		{"root description", put(pb.BlobPurpose_BLOB_PURPOSE_CHANNEL_DESCRIPTION, 0), pb.Code_CODE_PERMISSION_DENIED},
		{"unknown channel", put(pb.BlobPurpose_BLOB_PURPOSE_CHANNEL_DESCRIPTION, 77), pb.Code_CODE_NOT_FOUND},
		{"attachment", put(pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0), pb.Code_CODE_OK},
		{"no purpose", put(pb.BlobPurpose_BLOB_PURPOSE_UNSPECIFIED, 0), pb.Code_CODE_INVALID_ARGUMENT},
	}
	for _, c := range cases {
		if got := h.blobCheck(bob, c.put); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
	// Deny TextMessage in root: attachments are refused.
	root := h.a.chans[model.RootChannel]
	root.acl.Entries = append(root.acl.Entries, model.ACLEntry{Group: "all", ApplyHere: true, ApplySubs: true, Deny: model.PermTextMessage})
	h.a.aclChanged()
	if got := h.blobCheck(bob, put(pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0)); got != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("attachment without TextMessage: %v", got)
	}
	// An upload that got past the check but is refused when applied is
	// deleted when it was stored for this upload and nothing uses it.
	img := append([]byte{1}, pngBytes...)
	if r := h.uploadFresh(bob, pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", img); r.GetCode() != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("attachment applied without TextMessage: %v", r)
	}
	if h.stored(img) {
		t.Fatal("refused fresh upload kept")
	}
	// Content someone uses is kept even if this upload stored it.
	if r := h.uploadFresh(alice, pb.BlobPurpose_BLOB_PURPOSE_AVATAR, 0, "image/png", img); r.GetCode() != pb.Code_CODE_OK {
		t.Fatalf("avatar: %v", r)
	}
	if r := h.uploadFresh(bob, pb.BlobPurpose_BLOB_PURPOSE_ATTACHMENT, 0, "image/png", img); r.GetCode() != pb.Code_CODE_PERMISSION_DENIED {
		t.Fatalf("attachment applied without TextMessage: %v", r)
	}
	if !h.stored(img) {
		t.Fatal("blob in use deleted")
	}
}

// Unreferenced blobs go after -blob-gc-age (6 h by default).
func TestPruneBlobsDefaultAge(t *testing.T) {
	h := newHarness(t, nil)
	data := append([]byte{2}, pngBytes...)
	hash := model.Hash(sha256.Sum256(data))
	if err := h.st.PutBlob(ctxT(t), model.Blob{Hash: hash, Mime: "image/png", Data: data, Created: time.Now().Add(-7 * time.Hour)}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := contextWithCancel()
	stopped := make(chan struct{})
	go func() { _ = h.a.Run(ctx); close(stopped) }()
	n, err := PruneBlobs(ctxT(t), h.a, h.st, time.Now())
	cancel()
	<-stopped
	if err != nil || n != 1 || h.stored(data) {
		t.Fatalf("prune: %d %v", n, err)
	}
}
