package state

import (
	"fmt"
	"net/netip"
	"slices"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/pb"
	"github.com/thenets/mumble-neo/server/internal/store"
)

// handleKick handles Kick: Kick (and Ban when ban is set) in root; protected
// superusers yield ADMIN_PROTECTED; removes the session with KICKED/BANNED
// and, for a ban, appends fingerprint + address to the ban list.
//
// As in murmur, Ban alone also allows a plain kick, and kicking yourself is
// allowed.
func (a *Actor) handleKick(k *call, m *pb.Kick) *Status {
	t, st := a.target(k, m.Session)
	if st != nil {
		return st
	}
	if m.Ban {
		if st := a.need(k.c, model.RootChannel, model.PermBan); st != nil {
			return st
		}
	} else if !a.has(k.c, model.RootChannel, model.PermBan) {
		if st := a.need(k.c, model.RootChannel, model.PermKick); st != nil {
			return st
		}
	}
	if st := protected(k.c, t); st != nil {
		return st
	}
	reason := pb.RemoveReason_REMOVE_REASON_KICKED
	if m.Ban {
		b := model.Ban{
			Fingerprint: t.fingerprint,
			Name:        t.name,
			Reason:      m.Reason,
			Start:       a.opts.Now().Truncate(time.Second),
			Duration:    time.Duration(m.BanDurationS) * time.Second,
			BannedBy:    k.c.name,
		}
		if t.addr.IsValid() {
			b.Address = hostPrefix(t.addr)
		}
		bans := append(slices.Clone(a.bans), b)
		if t.userID != model.NoUser {
			// A registered user is banned with every key of the account.
			extra, st := a.accountKeyBans(t, b)
			if st != nil {
				return st
			}
			bans = append(bans, extra...)
		}
		if st := a.replaceBans(bans); st != nil {
			return st
		}
		if t.userID != model.NoUser {
			a.dropLinkCodes(t.userID)
			for _, c := range a.clientsOfUser(t.userID) {
				if c != t && c != k.c && protected(k.c, c) == nil {
					a.removeBy(c, pb.RemoveReason_REMOVE_REASON_BANNED, m.Reason, k.c.session, 0)
				}
			}
		}
		reason = pb.RemoveReason_REMOVE_REASON_BANNED
	}
	a.removeBy(t, reason, m.Reason, k.c.session, 0)
	return nil
}

// handleBanListGet handles BanListGet: Ban in root; replies BanList.
func (a *Actor) handleBanListGet(k *call, m *pb.BanListGet) *Status {
	if st := a.need(k.c, model.RootChannel, model.PermBan); st != nil {
		return st
	}
	out := &pb.BanList{Bans: make([]*pb.Ban, 0, len(a.bans))}
	for _, b := range a.bans {
		out.Bans = append(out.Bans, banToPB(b))
	}
	k.reply(a, &pb.ServerMessage{Msg: &pb.ServerMessage_BanList{BanList: out}})
	return nil
}

// handleBanListSet handles BanListSet: Ban in root; replaces the ban list,
// persists, disconnects newly banned sessions (BANNED, actor = caller). The
// caller and sessions it may not kick (protected superusers) stay online.
func (a *Actor) handleBanListSet(k *call, m *pb.BanListSet) *Status {
	if st := a.need(k.c, model.RootChannel, model.PermBan); st != nil {
		return st
	}
	now := a.opts.Now().Truncate(time.Second)
	bans := make([]model.Ban, 0, len(m.Bans))
	for i, p := range m.Bans {
		b, st := banFromPB(p, now)
		if st != nil {
			st.Message = fmt.Sprintf("ban %d: %s", i, st.Message)
			return st
		}
		if b.Fingerprint != "" && a.superFPs[b.Fingerprint] && !a.hasFingerprintBan(b.Fingerprint) {
			return statusf(pb.Code_CODE_ADMIN_PROTECTED, "ban %d: the fingerprint is a protected administrator's", i)
		}
		b.BannedBy = a.bannedBy(b, k.c.name)
		bans = append(bans, b)
	}
	if st := a.replaceBans(bans); st != nil {
		return st
	}
	for _, c := range a.clientList() {
		if c == k.c || protected(k.c, c) != nil {
			continue
		}
		if b, ok := a.banFor(c.fingerprint, c.addr); ok {
			a.removeBy(c, pb.RemoveReason_REMOVE_REASON_BANNED, b.Reason, k.c.session, 0)
		}
	}
	return nil
}

// accountKeyBans returns a fingerprint-only copy of b for every other key
// of t's account.
func (a *Actor) accountKeyBans(t *client, b model.Ban) ([]model.Ban, *Status) {
	ctx, cancel := a.storeCtx()
	defer cancel()
	keys, err := a.store().UserKeys(ctx, t.userID)
	if err != nil {
		return nil, storeStatus("list keys", err)
	}
	var out []model.Ban
	for _, key := range keys {
		fp := store.NormFingerprint(key.Fingerprint)
		if fp == t.fingerprint || a.superFPs[fp] {
			continue
		}
		kb := b
		kb.Address, kb.Fingerprint = netip.Prefix{}, fp
		out = append(out, kb)
	}
	return out, nil
}

// hasFingerprintBan reports whether the current ban list already names fp
// (so a list edited round trip keeps an entry that predates
// -admin-fingerprints; it has no effect on admission).
func (a *Actor) hasFingerprintBan(fp model.Fingerprint) bool {
	for _, b := range a.bans {
		if b.Fingerprint == fp {
			return true
		}
	}
	return false
}

// bannedBy is who an entry of a BanListSet is credited to: a ban that is
// already on the list (same address, fingerprint and start) keeps its
// author; a new one is the caller's. Clients cannot set it.
func (a *Actor) bannedBy(b model.Ban, caller string) string {
	addr := normBanPrefix(b.Address)
	fp := store.NormFingerprint(b.Fingerprint)
	for _, old := range a.bans {
		if old.Address == addr && old.Fingerprint == fp && old.Start.Equal(b.Start) {
			return old.BannedBy
		}
	}
	return caller
}
