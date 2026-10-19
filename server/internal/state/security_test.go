package state

import (
	"net/netip"
	"testing"

	"github.com/mumble-neo/server/internal/config"
	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/pb"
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
