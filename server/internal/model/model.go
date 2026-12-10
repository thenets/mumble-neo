// Package model holds the plain domain types shared by the state actor, the
// ACL engine, the store and the voice router: ids, permission bits and the
// persisted records. It has no behaviour beyond small helpers and imports
// nothing from the server, so every other package can depend on it.
package model

import (
	"net/netip"
	"time"
)

// SessionID identifies a connected user for the lifetime of one connection.
// Allocated by the state actor starting at 1; 0 means "none" / "the server".
type SessionID uint32

// ChannelID identifies a channel. RootChannel (0) always exists.
type ChannelID uint32

// UserID identifies a registered account. Allocated by the store starting at
// 1; 0 means "not registered".
type UserID uint32

// RootChannel is the id of the root channel.
const RootChannel ChannelID = 0

// NoUser is the zero UserID: the session is not registered.
const NoUser UserID = 0

// Fingerprint is the lowercase hex SHA-256 of an identity's DER SPKI
// (64 characters).
type Fingerprint string

// Hash is a SHA-256 digest identifying a blob.
type Hash [32]byte

// IsZero reports whether h is the zero hash ("no blob").
func (h Hash) IsZero() bool { return h == Hash{} }

// Channel is a channel record. Temporary channels exist only in the actor's
// memory and are never written to the store.
type Channel struct {
	ID     ChannelID
	Parent ChannelID // ignored for RootChannel
	Name   string
	// Description is the full description text (may be long; the actor
	// decides whether to send it inline or by DescriptionHash).
	Description string
	// DescriptionHash is the blob holding Description when it is long, or zero.
	DescriptionHash Hash
	Position        int32
	Temporary       bool
	MaxUsers        uint32 // 0 = unlimited
	// InheritACL: whether ACL evaluation continues into the parent channel.
	InheritACL bool
}

// ChannelLink is an undirected link between two channels (A < B when stored).
type ChannelLink struct{ A, B ChannelID }

// Normalize orders the pair so A <= B.
func (l ChannelLink) Normalize() ChannelLink {
	if l.A > l.B {
		return ChannelLink{l.B, l.A}
	}
	return l
}

// ACLEntry is one access control entry of a channel. Exactly one of
// UserID (when HasUser) and Group applies.
type ACLEntry struct {
	ApplyHere bool
	ApplySubs bool
	HasUser   bool
	UserID    UserID
	// Group is a group expression with optional prefixes: "!" invert, "~"
	// evaluate in the ACL's channel, "#token", "$fingerprint", and the
	// special groups all, auth, in, out, sub,a,b,c.
	Group string
	Grant Perm
	Deny  Perm
}

// Group is a named group defined on a channel.
type Group struct {
	Name        string
	Inherit     bool // inherit members from the parent's group of the same name
	Inheritable bool // subchannels may inherit this group
	Add         []UserID
	Remove      []UserID
}

// ChannelACL is everything ACL-related stored for one channel.
type ChannelACL struct {
	InheritACL bool
	Entries    []ACLEntry // in evaluation order
	Groups     []Group
}

// Ban is a ban list entry. It matches when Address (if valid) contains the
// client address, or Fingerprint (if set) equals the client's, and it has not
// expired.
type Ban struct {
	Address     netip.Prefix // invalid (zero) = no address match
	Fingerprint Fingerprint
	Name        string
	Reason      string
	Start       time.Time
	Duration    time.Duration // 0 = permanent
	BannedBy    string        // the admin's name ("" = not recorded)
}

// Expired reports whether the ban no longer applies at now.
func (b Ban) Expired(now time.Time) bool {
	return b.Duration > 0 && !now.Before(b.Start.Add(b.Duration))
}

// RegisteredUser is a registered account.
type RegisteredUser struct {
	ID          UserID
	Name        string
	Comment     string
	CommentHash Hash
	AvatarHash  Hash
	Created     time.Time
	LastSeen    time.Time // zero = never disconnected
	LastChannel ChannelID
	// LastUsed is when the account was last used: registered, connected
	// or disconnected. -account-retention ages on it.
	LastUsed time.Time
}

// UserKey links an identity public key to a registered account. An account
// may have several (one per browser/device).
type UserKey struct {
	Fingerprint Fingerprint
	UserID      UserID
	SPKI        []byte // DER SubjectPublicKeyInfo
	Added       time.Time
	LastUsed    time.Time
}

// Blob is stored content addressed by its SHA-256.
type Blob struct {
	Hash    Hash
	Mime    string
	Data    []byte
	Created time.Time
}

// UserSeen is a batched last-seen update.
type UserSeen struct {
	UserID      UserID
	LastSeen    time.Time
	LastChannel ChannelID
}
