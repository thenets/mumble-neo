package state

// Wave 3 (acl agent) owns this file.

import (
	"errors"
	"slices"
	"strings"

	"github.com/mumble-neo/server/internal/acl"
	"github.com/mumble-neo/server/internal/model"
	"github.com/mumble-neo/server/internal/pb"
	"github.com/mumble-neo/server/internal/store"
)

// handleTokensSet handles TokensSet: replaces the session's access tokens,
// invalidates its permission cache, sends PermissionInfo{flush}.
func (a *Actor) handleTokensSet(k *call, m *pb.TokensSet) *Status {
	if len(m.Tokens) > aclMaxTokens {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "at most %d tokens", aclMaxTokens)
	}
	tokens := make([]string, 0, len(m.Tokens))
	for _, t := range m.Tokens {
		if !aclValidToken(t) {
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "invalid token")
		}
		if !slices.ContainsFunc(tokens, func(o string) bool { return strings.EqualFold(o, t) }) {
			tokens = append(tokens, t)
		}
	}
	same := len(tokens) == len(k.c.tokens)
	for _, t := range tokens {
		same = same && slices.ContainsFunc(k.c.tokens, func(o string) bool { return strings.EqualFold(o, t) })
	}
	k.c.tokens = tokens
	if !same { // an unchanged set (e.g. re-sent after reconnect) needs no flush
		a.sessionPermsChanged(k.c)
	}
	return nil
}

// handlePermissionQuery lives in handle_users.go (core, Wave 2).

// canEditACL is murmur's msgACL check: Write in the channel, or Write in
// the root (so a channel owner cannot lock the administrators out).
func (a *Actor) canEditACL(c *client, ch model.ChannelID) *Status {
	if a.has(c, ch, model.PermWrite) || a.has(c, model.RootChannel, model.PermWrite) {
		return nil
	}
	return denied(model.PermWrite, ch)
}

// handleAclGet handles AclGet: Write on the channel; replies AclState
// (inherited entries/groups included).
func (a *Actor) handleAclGet(k *call, m *pb.AclGet) *Status {
	ch, st := a.channel(m.ChannelId)
	if st != nil {
		return st
	}
	if st := a.canEditACL(k.c, ch.ID); st != nil {
		return st
	}
	eff := acl.Effective(a.chans, ch.ID)
	out := &pb.AclState{ChannelId: uint32(ch.ID), InheritAcls: eff.InheritACL}
	for _, g := range eff.Groups {
		out.Groups = append(out.Groups, &pb.Group{
			Name:             g.Name,
			Inherited:        g.Inherited,
			Inherit:          g.Inherit,
			Inheritable:      g.Inheritable,
			Add:              aclUserIDs(g.Add),
			Remove:           aclUserIDs(g.Remove),
			InheritedMembers: aclUserIDs(g.InheritedMembers),
		})
	}
	for _, e := range eff.Entries {
		pe := &pb.AclEntry{
			ApplyHere: e.ApplyHere,
			ApplySubs: e.ApplySubs,
			Inherited: e.Inherited,
			Grant:     uint64(e.Grant),
			Deny:      uint64(e.Deny),
		}
		if e.HasUser {
			id := uint32(e.UserID)
			pe.UserId = &id
		} else {
			g := e.Group
			pe.Group = &g
		}
		out.Acls = append(out.Acls, pe)
	}
	k.reply(a, &pb.ServerMessage{Msg: &pb.ServerMessage_Acl{Acl: out}})
	return nil
}

func aclUserIDs(ids []model.UserID) []uint32 {
	if len(ids) == 0 {
		return nil
	}
	out := make([]uint32, len(ids))
	for i, id := range ids {
		out[i] = uint32(id)
	}
	return out
}

// handleAclSet handles AclSet: Write on the channel; replaces own entries and
// groups, persists, bumps the ACL cache generation, sends
// PermissionInfo{flush} to everyone and re-evaluates suppress/can_enter.
func (a *Actor) handleAclSet(k *call, m *pb.AclSet) *Status {
	ch, st := a.channel(m.ChannelId)
	if st != nil {
		return st
	}
	if st := a.canEditACL(k.c, ch.ID); st != nil {
		return st
	}
	if ch.Temporary {
		return statusf(pb.Code_CODE_TEMPORARY_CHANNEL, "temporary channels have no editable ACL")
	}
	newACL, st := a.parseACL(m)
	if st != nil {
		return st
	}

	// murmur: if the editor would lose Write here, give them Write and
	// Traverse in this channel so they can still undo the change.
	old, oldInherit := ch.acl, ch.InheritACL
	ch.acl, ch.InheritACL = newACL, newACL.InheritACL
	keeps := acl.Evaluate(a.chans, k.c, ch.ID).Has(model.PermWrite)
	ch.acl, ch.InheritACL = old, oldInherit
	if !keeps {
		e := model.ACLEntry{ApplyHere: true, Grant: model.PermWrite | model.PermTraverse}
		if k.c.userID != model.NoUser {
			e.HasUser, e.UserID = true, k.c.userID
		} else {
			e.Group = "$" + string(k.c.fingerprint)
		}
		newACL.Entries = append(newACL.Entries, e)
	}

	ctx, cancel := a.storeCtx()
	defer cancel()
	if err := a.store().SetACL(ctx, ch.ID, newACL); err != nil {
		if errors.Is(err, store.ErrConflict) {
			return statusf(pb.Code_CODE_INVALID_ARGUMENT, "duplicate group names")
		}
		a.log.Warn("state: store ACL", "channel", ch.ID, "err", err)
		return statusf(pb.Code_CODE_INTERNAL, "could not store the ACL")
	}
	ch.acl = newACL
	ch.InheritACL = newACL.InheritACL
	a.log.Info("ACL updated", "channel", ch.ID, "by", k.c.session,
		"entries", len(newACL.Entries), "groups", len(newACL.Groups))
	a.aclChanged()
	return nil
}

// parseACL validates an AclSet and converts it, dropping inherited
// entries/groups and (like murmur's removeInvalidUserIDs) user ids that are
// not registered.
func (a *Actor) parseACL(m *pb.AclSet) (model.ChannelACL, *Status) {
	out := model.ChannelACL{InheritACL: m.InheritAcls}
	if len(m.Acls) > aclMaxACLEntries {
		return out, statusf(pb.Code_CODE_INVALID_ARGUMENT, "at most %d ACL entries", aclMaxACLEntries)
	}
	if len(m.Groups) > aclMaxACLGroups {
		return out, statusf(pb.Code_CODE_INVALID_ARGUMENT, "at most %d groups", aclMaxACLGroups)
	}

	// Every user id the request names, resolved in one batched query.
	var ids []model.UserID
	total := 0
	for _, g := range m.Groups {
		total += len(g.Add) + len(g.Remove)
		for _, id := range g.Add {
			ids = append(ids, model.UserID(id))
		}
		for _, id := range g.Remove {
			ids = append(ids, model.UserID(id))
		}
	}
	if total > aclMaxGroupMembers {
		return out, statusf(pb.Code_CODE_INVALID_ARGUMENT, "at most %d group members in total", aclMaxGroupMembers)
	}
	for _, e := range m.Acls {
		if e.UserId != nil {
			ids = append(ids, model.UserID(*e.UserId))
		}
	}
	known := map[model.UserID]bool{}
	if len(ids) > 0 {
		ctx, cancel := a.storeCtx()
		users, err := a.store().UsersByIDs(ctx, ids)
		cancel()
		if err != nil {
			a.log.Warn("state: look up users for ACL", "err", err)
			return out, statusf(pb.Code_CODE_INTERNAL, "could not look up users")
		}
		for _, u := range users {
			known[u.ID] = true
		}
	}
	exists := func(id uint32) (bool, *Status) { return known[model.UserID(id)], nil }
	members := func(ids []uint32) ([]model.UserID, *Status) {
		var out []model.UserID
		for _, id := range ids {
			ok, st := exists(id)
			if st != nil {
				return nil, st
			}
			if ok && !slices.Contains(out, model.UserID(id)) {
				out = append(out, model.UserID(id))
			}
		}
		return out, nil
	}

	names := map[string]bool{}
	for _, g := range m.Groups {
		if g.GetInherited() && len(g.Add) == 0 && len(g.Remove) == 0 && g.Inherit && g.Inheritable {
			// An echo of an inherited group the channel does not define
			// itself (AclGet shows it with these defaults). Defining it
			// locally like this would mean the same, so it is dropped. An
			// inherited group with local changes is the channel's own
			// definition (murmur's ChanGroup.inherited is set whenever the
			// parent offers the name) and is kept.
			continue
		}
		if !aclValidGroupName(g.Name) {
			return out, statusf(pb.Code_CODE_INVALID_ARGUMENT, "invalid group name %q", g.Name)
		}
		if names[g.Name] {
			return out, statusf(pb.Code_CODE_INVALID_ARGUMENT, "group %q defined twice", g.Name)
		}
		names[g.Name] = true
		if len(g.Add)+len(g.Remove) > aclMaxGroupMembers {
			return out, statusf(pb.Code_CODE_INVALID_ARGUMENT, "group %q has too many members", g.Name)
		}
		add, st := members(g.Add)
		if st != nil {
			return out, st
		}
		remove, st := members(g.Remove)
		if st != nil {
			return out, st
		}
		out.Groups = append(out.Groups, model.Group{
			Name: g.Name, Inherit: g.Inherit, Inheritable: g.Inheritable, Add: add, Remove: remove,
		})
	}

	for _, e := range m.Acls {
		if e.GetInherited() {
			continue
		}
		hasUser, hasGroup := e.UserId != nil, e.Group != nil
		if hasUser == hasGroup {
			return out, statusf(pb.Code_CODE_INVALID_ARGUMENT, "an ACL entry needs exactly one of user_id and group")
		}
		if (e.Grant|e.Deny)&^uint64(model.PermAll) != 0 {
			return out, statusf(pb.Code_CODE_INVALID_ARGUMENT, "unknown permission bits")
		}
		me := model.ACLEntry{
			ApplyHere: e.ApplyHere, ApplySubs: e.ApplySubs,
			Grant: model.Perm(e.Grant), Deny: model.Perm(e.Deny),
		}
		if hasUser {
			ok, st := exists(*e.UserId)
			if st != nil {
				return out, st
			}
			if !ok {
				continue // murmur drops entries for unknown users
			}
			me.HasUser, me.UserID = true, model.UserID(*e.UserId)
		} else {
			if !aclValidGroupExpr(*e.Group) {
				return out, statusf(pb.Code_CODE_INVALID_ARGUMENT, "invalid group expression %q", *e.Group)
			}
			me.Group = *e.Group
		}
		out.Entries = append(out.Entries, me)
	}
	return out, nil
}

// handleQueryUsers handles QueryUsers: replies QueryUsersResult resolving
// registered ids and names (at most aclMaxQueryUsers, two batched store
// reads), in request order, unknown ones skipped.
func (a *Actor) handleQueryUsers(k *call, m *pb.QueryUsers) *Status {
	if len(m.Ids)+len(m.Names) > aclMaxQueryUsers {
		return statusf(pb.Code_CODE_INVALID_ARGUMENT, "at most %d ids and names", aclMaxQueryUsers)
	}
	ctx, cancel := a.storeCtx()
	defer cancel()
	byID := map[model.UserID]model.RegisteredUser{}
	byName := map[string]model.RegisteredUser{}
	if len(m.Ids) > 0 {
		ids := make([]model.UserID, len(m.Ids))
		for i, id := range m.Ids {
			ids[i] = model.UserID(id)
		}
		us, err := a.store().UsersByIDs(ctx, ids)
		if err != nil {
			a.log.Warn("state: query users", "err", err)
			return statusf(pb.Code_CODE_INTERNAL, "could not look up users")
		}
		for _, u := range us {
			byID[u.ID] = u
		}
	}
	if len(m.Names) > 0 {
		us, err := a.store().UsersByNames(ctx, m.Names)
		if err != nil {
			a.log.Warn("state: query users", "err", err)
			return statusf(pb.Code_CODE_INTERNAL, "could not look up users")
		}
		for _, u := range us {
			byName[store.FoldName(u.Name)] = u
		}
	}
	out := &pb.QueryUsersResult{}
	add := func(u model.RegisteredUser, ok bool) {
		if ok {
			out.Ids = append(out.Ids, uint32(u.ID))
			out.Names = append(out.Names, u.Name)
		}
	}
	for _, id := range m.Ids {
		u, ok := byID[model.UserID(id)]
		add(u, ok)
	}
	for _, name := range m.Names {
		u, ok := byName[store.FoldName(name)]
		add(u, ok)
	}
	k.reply(a, &pb.ServerMessage{Msg: &pb.ServerMessage_QueryUsers{QueryUsers: out}})
	return nil
}
