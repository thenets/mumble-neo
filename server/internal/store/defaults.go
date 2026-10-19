package store

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"strings"
	"time"

	"github.com/mumble-neo/server/internal/model"
)

// Wave 1 (agent 2: store) owns this file: helpers every implementation
// shares so they seed and compare identically.

// RootName is the root channel's name in a fresh store.
const RootName = "Root"

// AdminGroup is the root channel group whose members administer the server.
const AdminGroup = "admin"

// DefaultRootACL is what a fresh store holds for the root channel. It mirrors
// murmur's ServerDB defaults (Server::initialize):
//
//  1. @admin grant Write here + subs (Write implies every permission)
//  2. @auth  grant MakeTempChannel here + subs
//  3. @all   grant SelfRegister here only
//
// plus an empty "admin" group that is inherited and inheritable.
func DefaultRootACL() model.ChannelACL {
	return model.ChannelACL{
		InheritACL: true,
		Entries: []model.ACLEntry{
			{ApplyHere: true, ApplySubs: true, Group: AdminGroup, Grant: model.PermWrite},
			{ApplyHere: true, ApplySubs: true, Group: "auth", Grant: model.PermMakeTempChannel},
			{ApplyHere: true, ApplySubs: false, Group: "all", Grant: model.PermSelfRegister},
		},
		Groups: []model.Group{{Name: AdminGroup, Inherit: true, Inheritable: true}},
	}
}

// DefaultRoot is the root channel of a fresh store.
func DefaultRoot() model.Channel {
	return model.Channel{ID: model.RootChannel, Name: RootName, InheritACL: true}
}

// NewServerID returns a fresh random 16-byte server id, hex encoded, for
// MetaServerID. Implementations store one on first open and never change it.
func NewServerID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// FoldName is the key under which registered user names are unique and
// looked up: a Unicode case fold, so "Alice", "ALICE" and "alice" collide.
func FoldName(name string) string {
	return strings.ToLower(strings.ToUpper(name))
}

// NormFingerprint lowercases a fingerprint (they are hex and compared
// case-insensitively).
func NormFingerprint(fp model.Fingerprint) model.Fingerprint {
	return model.Fingerprint(strings.ToLower(string(fp)))
}

// BanPruner is implemented by stores that can drop expired bans in place
// (both sqlite and memstore do). A ban is expired when Ban.Expired(now).
type BanPruner interface {
	PruneExpiredBans(ctx context.Context, now time.Time) (int, error)
}

// BlobTouchInterval is how stale a blob's LastUsed must be before a read
// refreshes it, so hot blobs do not cost a write per fetch.
const BlobTouchInterval = time.Minute
