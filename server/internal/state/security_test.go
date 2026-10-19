package state

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/netip"
	"sync"
	"testing"
	"time"

	"github.com/mumble-neo/server/internal/config"
	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/pb"
	"github.com/mumble-neo/server/internal/store/memstore"
	"github.com/mumble-neo/server/internal/voice"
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
}

func (s *countingStore) GetBlob(ctx context.Context, h model.Hash) (model.Blob, error) {
	s.mu.Lock()
	s.getBlob++
	s.mu.Unlock()
	return s.Store.GetBlob(ctx, h)
}

func (s *countingStore) HasBlobs(ctx context.Context, hs []model.Hash) (map[model.Hash]bool, error) {
	s.mu.Lock()
	s.hasBlobs++
	s.mu.Unlock()
	return s.Store.HasBlobs(ctx, hs)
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
