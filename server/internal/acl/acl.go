// Package acl is the permission engine: a pure port of murmur's
// ChanACL::hasPermission and Group::isMember (src/murmur/ChanACL.cpp,
// Group.cpp in mumble-voip/mumble), plus a per-(session, channel) cache.
//
// Semantics to preserve exactly (see the murmur sources):
//   - The chain is collected from the channel up toward the root, stopping
//     after the first channel whose InheritACL is false; it is then walked
//     top-down starting from model.PermDefault. At each channel an entry
//     applies when (channel == target && ApplyHere) || (channel != target &&
//     ApplySubs), and only if its user/group matches.
//   - If Traverse is lost at any channel on the way down (and Write is not
//     held), the result is model.PermNone. Write handling follows murmur
//     exactly (read the source, do not guess);
//     root-only bits (model.PermRootOnly) are evaluated in the
//     root channel only.
//   - Group expressions: "!" inverts, "~" evaluates in the ACL's channel
//     rather than the target, "#token" matches an access token, "$fp" a
//     fingerprint; specials all, auth, in, out, sub,a,b,c; named groups
//     with inherit / inheritable / add / remove.
//   - A superuser (admin fingerprint) has model.PermAll.
//
// Everything here is pure and has no locks: the state actor is the only
// caller. Wave 1 (agent 1) owns this package.
package acl

import (
	"github.com/mumble-neo/server/internal/model"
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

// Evaluate returns s's effective permissions in channel ch (without
// model.PermCached).
func Evaluate(t Tree, s Subject, ch model.ChannelID) model.Perm {
	panic("acl.Evaluate: unimplemented (Wave 1)")
}

// Has reports whether s has every bit of perm in ch. Root-only bits are
// checked in the root channel.
func Has(t Tree, s Subject, ch model.ChannelID, perm model.Perm) bool {
	panic("acl.Has: unimplemented (Wave 1)")
}

// IsMember reports whether s is in the group expression name, as murmur's
// Group::isMember(current, aclChannel, name, user) does. current is the
// channel being evaluated, aclChannel the channel the ACL entry belongs to.
func IsMember(t Tree, current, aclChannel model.ChannelID, name string, s Subject) bool {
	panic("acl.IsMember: unimplemented (Wave 1)")
}

// GroupMembers returns the effective member user ids of the named group in
// ch, following inherit / inheritable / add / remove up the tree.
func GroupMembers(t Tree, ch model.ChannelID, name string) []model.UserID {
	panic("acl.GroupMembers: unimplemented (Wave 1)")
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
	Inherited        bool // defined in an ancestor only
	InheritedMembers []model.UserID
}

// Effective builds the AclGet view of ch.
func Effective(t Tree, ch model.ChannelID) EffectiveACL {
	panic("acl.Effective: unimplemented (Wave 1)")
}
