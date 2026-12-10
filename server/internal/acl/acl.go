// Ported from Mumble's src/ACL.cpp and src/Group.cpp
// (https://github.com/mumble-voip/mumble):
// Copyright The Mumble Developers. All rights reserved.
// Used under the BSD 3-Clause licence, whose text is in proto/mumble/LICENSE.

// Package acl is the permission engine: a pure port of murmur's
// ChanACL::effectivePermissions / hasPermission and Group::appliesToUser /
// Group::members (src/ACL.cpp and src/Group.cpp in mumble-voip/mumble), plus
// a per-(session, channel) cache.
//
// Semantics (ported from upstream master, not paraphrased):
//   - The whole chain root → target is walked top-down starting from
//     model.PermDefault. At a channel whose InheritACL is false the granted
//     set is reset to the default (but the Traverse / Write tracking below is
//     not). An entry applies when (channel == target && ApplyHere) ||
//     (channel != target && ApplySubs), and only if its user/group matches;
//     a matching applying entry ORs in its grants and then clears its denies.
//   - Traverse is tracked separately: an entry affects it when it would apply
//     or has ApplyHere (so "deny Traverse on A, here only" still blocks every
//     channel below A). Write is tracked from applying entries. If, after any
//     channel of the chain, Traverse is lost and Write is not held, the
//     result is model.PermNone.
//   - Root-only bits (model.PermRootOnly) are only granted by root entries
//     when the target is the root itself; Has checks them in the root.
//   - Holding Write implies Traverse, Enter, MuteDeafen, Move, MakeChannel,
//     LinkChannel, TextMessage, MakeTempChannel and Listen, plus the root-only
//     bits when the target is the root (Speak and Whisper are not implied).
//   - Group expressions: any run of the prefixes "!" (invert), "~" (evaluate
//     in the ACL's channel instead of the target), "#" (access token,
//     case-insensitive) and "$" (identity fingerprint); then the specials
//     none, all, auth, strong, in, out, sub[,offset[,mindesc[,maxdesc]]], or
//     a named group with inherit / inheritable / add / remove.
//   - A superuser (admin fingerprint) has model.PermAll.
//
// Everything here is pure and has no locks: the state actor is the only
// caller.
package acl

import (
	"slices"
	"strconv"
	"strings"

	"github.com/thenets/mumble-neo/server/internal/model"
)

// Tree is the read-only view of channels, ACLs and groups the engine needs.
// The state actor implements it over its in-memory state.
type Tree interface {
	// Channel returns a channel (temporary ones included).
	Channel(id model.ChannelID) (model.Channel, bool)
	// Parent returns the parent of id; ok is false for the root.
	Parent(id model.ChannelID) (parent model.ChannelID, ok bool)
	// ACL returns the channel's own entries and groups (not inherited ones).
	ACL(id model.ChannelID) model.ChannelACL
}

// Subject is the user whose permissions are evaluated.
type Subject interface {
	// Session is the user's session id (cache key).
	Session() model.SessionID
	// UserID is the registered id, or model.NoUser.
	UserID() model.UserID
	// Channel is the user's current channel (for in / out / sub groups).
	Channel() model.ChannelID
	// Tokens are the user's access tokens (#token groups).
	Tokens() []string
	// Fingerprint is the identity fingerprint ($fp groups).
	Fingerprint() model.Fingerprint
	// SuperUser reports immutable superuser rights (-admin-fingerprints).
	SuperUser() bool
}

// maxDepth bounds every walk up the tree so a malformed Tree (a parent
// cycle) cannot hang the actor.
const maxDepth = 4096

// writeImplies is what holding Write adds (murmur's post-walk expansion).
const writeImplies = model.PermTraverse | model.PermEnter | model.PermMuteDeafen | model.PermMove |
	model.PermMakeChannel | model.PermLinkChannel | model.PermTextMessage | model.PermMakeTempChannel |
	model.PermListen | model.PermScreenShare | model.PermCamera

// path returns the chain from the root down to ch inclusive.
func path(t Tree, ch model.ChannelID) []model.ChannelID {
	var up []model.ChannelID
	cur := ch
	for range maxDepth {
		up = append(up, cur)
		p, ok := t.Parent(cur)
		if !ok {
			break
		}
		cur = p
	}
	slices.Reverse(up)
	return up
}

func inheritACL(t Tree, ch model.ChannelID) bool {
	c, ok := t.Channel(ch)
	return ok && c.InheritACL
}

// Evaluate returns s's effective permissions in channel ch (without
// model.PermCached). A channel the tree does not know yields model.PermNone.
func Evaluate(t Tree, s Subject, ch model.ChannelID) model.Perm {
	if s.SuperUser() {
		return model.PermAll
	}
	if _, ok := t.Channel(ch); !ok {
		return model.PermNone
	}

	def := model.PermDefault
	granted := def
	traverse, write := true, false
	userID := s.UserID()

	for _, c := range path(t, ch) {
		if !inheritACL(t, c) {
			granted = def
		}
		for _, e := range t.ACL(c).Entries {
			var match bool
			if e.HasUser {
				match = userID != model.NoUser && e.UserID == userID
			} else {
				match = IsMember(t, ch, c, e.Group, s)
			}
			if !match {
				continue
			}
			applyFromSelf := c == ch && e.ApplyHere
			applyInherited := c != ch && e.ApplySubs
			apply := applyFromSelf || applyInherited
			applyTraverse := applyInherited || e.ApplyHere

			if applyTraverse {
				if e.Grant&model.PermTraverse != 0 {
					traverse = true
				}
				if e.Deny&model.PermTraverse != 0 {
					traverse = false
				}
			}
			if apply {
				if e.Grant&model.PermWrite != 0 {
					write = true
				}
				if e.Deny&model.PermWrite != 0 {
					write = false
				}
			}
			if c == model.RootChannel && applyFromSelf {
				granted |= e.Grant & model.PermRootOnly
			}
			if apply {
				granted |= e.Grant & (model.PermAll &^ model.PermRootOnly)
				granted &^= e.Deny
			}
		}
		if !traverse && !write {
			return model.PermNone
		}
	}

	if granted&model.PermWrite != 0 {
		granted |= writeImplies
		if ch == model.RootChannel {
			granted |= model.PermRootOnly
		}
	}
	return granted
}

// Has reports whether s has every bit of perm in ch. Root-only bits are
// checked in the root channel.
func Has(t Tree, s Subject, ch model.ChannelID, perm model.Perm) bool {
	return hasWith(perm, ch, func(c model.ChannelID) model.Perm { return Evaluate(t, s, c) })
}

func hasWith(perm model.Perm, ch model.ChannelID, eval func(model.ChannelID) model.Perm) bool {
	perm &^= model.PermCached
	if local := perm &^ model.PermRootOnly; local != 0 && !eval(ch).Has(local) {
		return false
	}
	if root := perm & model.PermRootOnly; root != 0 && !eval(model.RootChannel).Has(root) {
		return false
	}
	return true
}

// IsMember reports whether s is in the group expression name, as murmur's
// Group::isMember(current, aclChannel, name, user) does. current is the
// channel being evaluated, aclChannel the channel the ACL entry belongs to.
func IsMember(t Tree, current, aclChannel model.ChannelID, name string, s Subject) bool {
	invert, isToken, isHash := false, false, false
	context := current

prefixes:
	for name != "" {
		switch name[0] {
		case '!':
			invert = true
		case '~':
			context = aclChannel
		case '#':
			isToken = true
		case '$':
			isHash = true
		default:
			break prefixes
		}
		name = name[1:]
	}
	if name == "" {
		return false // murmur returns false here, not the inverse
	}

	var matches bool
	switch {
	case isToken:
		for _, tok := range s.Tokens() {
			if strings.EqualFold(tok, name) {
				matches = true
				break
			}
		}
	case isHash:
		matches = strings.EqualFold(string(s.Fingerprint()), name)
	case name == "none":
		matches = false
	case name == "all":
		matches = true
	case name == "auth":
		matches = s.UserID() != model.NoUser
	case name == "strong":
		// Every mumble-neo identity is a verified key.
		matches = true
	case name == "in":
		matches = s.Channel() == context
	case name == "out":
		matches = s.Channel() != context
	case name == "sub" || strings.HasPrefix(name, "sub,"):
		m, ok := subMatches(t, current, context, name, s)
		if !ok {
			return invert // murmur's RET_FALSE
		}
		matches = m
	default:
		uid := s.UserID()
		matches = uid != model.NoUser && slices.Contains(GroupMembers(t, context, name), uid)
	}
	return matches != invert
}

// subMatches implements "sub,offset,mindesc,maxdesc". ok is false where
// murmur returns RET_FALSE early (the result is then "false", inverted).
func subMatches(t Tree, current, context model.ChannelID, spec string, s Subject) (matches, ok bool) {
	args := ""
	if len(spec) > 4 {
		args = spec[4:]
	}
	offset, minDesc, maxDesc := 0, 1, 1000
	parts := strings.Split(args, ",")
	if len(parts) >= 1 && parts[0] != "" {
		offset = qtToInt(parts[0])
	}
	if len(parts) >= 2 && parts[1] != "" {
		minDesc = qtToInt(parts[1])
	}
	if len(parts) >= 3 && parts[2] != "" {
		maxDesc = qtToInt(parts[2])
	}

	home := path(t, s.Channel())
	cur := path(t, current)

	idx := slices.Index(cur, context) + offset
	if idx >= len(cur) {
		return false, false
	} else if idx < 0 {
		idx = 0
	}
	if !slices.Contains(home, cur[idx]) {
		return false, false
	}
	minD, maxD := idx+minDesc, idx+maxDesc
	depth := len(home) - 1
	return depth >= minD && depth <= maxD, true
}

// qtToInt mimics QString::toInt: 0 on any parse failure or int overflow.
func qtToInt(s string) int {
	v, err := strconv.ParseInt(strings.TrimSpace(s), 10, 32)
	if err != nil {
		return 0
	}
	return int(v)
}

// findGroup returns the group called name defined on ch itself.
func findGroup(t Tree, ch model.ChannelID, name string) (model.Group, bool) {
	gs := t.ACL(ch).Groups
	// A later definition replaces an earlier one, as in murmur's qhGroups.
	for i := len(gs) - 1; i >= 0; i-- {
		if gs[i].Name == name {
			return gs[i], true
		}
	}
	return model.Group{}, false
}

// GroupMembers returns the effective member user ids of the named group in
// ch, following inherit / inheritable / add / remove up the tree (sorted).
func GroupMembers(t Tree, ch model.ChannelID, name string) []model.UserID {
	var stack []model.Group
	cur := ch
	for range maxDepth {
		if g, ok := findGroup(t, cur, name); ok {
			if cur != ch && !g.Inheritable {
				break
			}
			stack = append(stack, g)
			if !g.Inherit {
				break
			}
		}
		p, ok := t.Parent(cur)
		if !ok {
			break
		}
		cur = p
	}
	set := map[model.UserID]struct{}{}
	for i := len(stack) - 1; i >= 0; i-- {
		for _, id := range stack[i].Add {
			set[id] = struct{}{}
		}
		for _, id := range stack[i].Remove {
			delete(set, id)
		}
	}
	out := make([]model.UserID, 0, len(set))
	for id := range set {
		out = append(out, id)
	}
	slices.Sort(out)
	return out
}

// lookupGroup is murmur's Group::getGroup: the nearest definition of name at
// or above ch, provided it is ch's own or inheritable.
func lookupGroup(t Tree, ch model.ChannelID, name string) (model.Group, model.ChannelID, bool) {
	cur := ch
	for range maxDepth {
		if g, ok := findGroup(t, cur, name); ok {
			if cur == ch || g.Inheritable {
				return g, cur, true
			}
			return model.Group{}, 0, false
		}
		p, ok := t.Parent(cur)
		if !ok {
			break
		}
		cur = p
	}
	return model.Group{}, 0, false
}

// groupNames is murmur's Group::groupNames: every group visible in ch.
func groupNames(t Tree, ch model.ChannelID) []string {
	names := map[string]struct{}{}
	for _, c := range path(t, ch) {
		for _, g := range t.ACL(c).Groups {
			if c != ch && !g.Inheritable {
				delete(names, g.Name)
			} else {
				names[g.Name] = struct{}{}
			}
		}
	}
	out := make([]string, 0, len(names))
	for n := range names {
		out = append(out, n)
	}
	slices.Sort(out)
	return out
}

// EffectiveACL is the AclGet view of a channel: inherited entries first
// (marked Inherited), then the channel's own; groups own and inherited with
// their inherited members.
type EffectiveACL struct {
	InheritACL bool
	Entries    []EffectiveEntry
	Groups     []EffectiveGroup
}

// EffectiveEntry is an ACL entry and where it came from.
type EffectiveEntry struct {
	model.ACLEntry
	Inherited bool
	From      model.ChannelID
}

// EffectiveGroup is a group with its inherited membership.
type EffectiveGroup struct {
	model.Group
	// Inherited is murmur's ChanGroup.inherited: the parent chain offers an
	// inheritable group of this name (the channel may also define its own).
	Inherited        bool
	InheritedMembers []model.UserID
}

// Effective builds the AclGet view of ch, as murmur's msgACL query does.
// Groups are sorted by name.
func Effective(t Tree, ch model.ChannelID) EffectiveACL {
	out := EffectiveACL{InheritACL: inheritACL(t, ch)}

	// Channels whose entries are shown: ch, then up while the channel
	// inherits; the first non-inheriting ancestor is still included.
	var chain []model.ChannelID
	cur := ch
	for range maxDepth {
		chain = append(chain, cur)
		if cur != ch && !inheritACL(t, cur) {
			break
		}
		p, ok := t.Parent(cur)
		if !ok {
			break
		}
		cur = p
	}
	for i := len(chain) - 1; i >= 0; i-- {
		c := chain[i]
		for _, e := range t.ACL(c).Entries {
			if c == ch || e.ApplySubs {
				out.Entries = append(out.Entries, EffectiveEntry{ACLEntry: e, Inherited: c != ch, From: c})
			}
		}
	}

	parent, hasParent := t.Parent(ch)
	for _, name := range groupNames(t, ch) {
		eg := EffectiveGroup{Group: model.Group{Name: name, Inherit: true, Inheritable: true}}
		if g, ok := findGroup(t, ch, name); ok {
			eg.Inherit = g.Inherit
			eg.Inheritable = g.Inheritable
			eg.Add = slices.Clone(g.Add)
			eg.Remove = slices.Clone(g.Remove)
		}
		if hasParent {
			if pg, at, ok := lookupGroup(t, parent, name); ok {
				eg.Inherited = pg.Inheritable
				eg.InheritedMembers = GroupMembers(t, at, name)
			}
		}
		out.Groups = append(out.Groups, eg)
	}
	return out
}
