// Package store is the persistence contract. Two implementations share one
// behavioural test suite (storetest): store/sqlite (modernc.org/sqlite, WAL,
// <data-dir>/neo.db, embedded migrations) for the server, and
// store/memstore for tests.
//
// Rules every implementation follows:
//   - The root channel (id 0, name "Root", InheritACL true) always exists
//     after Open and cannot be deleted.
//   - Channel ids are chosen by the caller (the state actor allocates them so
//     temporary channels, which are never stored, share the id space).
//     Registered user ids are allocated by the store, starting at 1.
//   - Writes are durable when the call returns. Methods are safe for
//     concurrent use, although the state actor is the only writer.
//   - Not-found conditions return ErrNotFound; uniqueness violations return
//     ErrConflict. Slices returned are owned by the caller.
//   - Every method takes a context for cancellation; implementations may
//     ignore it.
package store

import (
	"context"
	"errors"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
)

// Errors.
var (
	ErrNotFound         = errors.New("store: not found")
	ErrConflict         = errors.New("store: conflict")
	ErrClosed           = errors.New("store: closed")
	ErrBlobStoreFull    = errors.New("store: blob storage full")
	ErrPendingBlobsFull = errors.New("store: pending blob storage full")
)

// Well-known meta keys.
const (
	// MetaServerID holds the 16-byte server id (hex) sent in ServerHello.
	MetaServerID = "server_id"
	// MetaAdminTokenHash holds the SHA-256 (hex) of the unused admin bootstrap
	// token; deleted once the token is redeemed.
	MetaAdminTokenHash = "admin_token_sha256"
	// MetaSchemaVersion holds the migration version.
	MetaSchemaVersion = "schema_version"
)

// Store is the complete persistence interface.
type Store interface {
	// Close releases the store. Further calls return ErrClosed.
	Close() error

	// Meta is a small key/value table for server-level facts (server id,
	// bootstrap token hash, schema version). GetMeta returns ErrNotFound.
	GetMeta(ctx context.Context, key string) (string, error)
	SetMeta(ctx context.Context, key, value string) error
	DeleteMeta(ctx context.Context, key string) error

	// Config holds runtime overrides of config values set by admins
	// (key = flag name; config.Settings). Values are strings in flag syntax.
	ConfigValues(ctx context.Context) (map[string]string, error)
	SetConfigValue(ctx context.Context, key, value string) error
	DeleteConfigValue(ctx context.Context, key string) error
	// UpdateConfigValues sets every key of set and deletes every key of
	// remove (absent keys are ignored), atomically: one ServerConfigSet is
	// stored whole or not at all.
	UpdateConfigValues(ctx context.Context, set map[string]string, remove []string) error

	// ClassicIdentity returns the neo identity key (PKCS#8 DER) the bridge
	// uses for a classic Mumble client certificate, keyed by the
	// certificate's hash as Mumble shows it (lowercase hex SHA-1 of the DER).
	// When there is none yet it stores fresh and returns it, atomically, so
	// two connections with one certificate end up with the same key.
	ClassicIdentity(ctx context.Context, certHash string, fresh []byte) ([]byte, error)

	// GuestAvatar returns the avatar remembered for a guest's key (zero
	// when none); SetGuestAvatar remembers one, used at now, a zero hash
	// forgets it. TouchGuestAvatar marks a remembered avatar used at now
	// (no-op when there is none). GuestAvatars lists every remembered
	// avatar (for garbage collection). PruneGuestAvatars forgets the
	// avatars last used before before, then all but the keep most recently
	// used (keep 0: no count limit), and returns how many it forgot.
	GuestAvatar(ctx context.Context, fp model.Fingerprint) (model.Hash, error)
	SetGuestAvatar(ctx context.Context, fp model.Fingerprint, h model.Hash, now time.Time) error
	TouchGuestAvatar(ctx context.Context, fp model.Fingerprint, now time.Time) error
	GuestAvatars(ctx context.Context) ([]model.Hash, error)
	PruneGuestAvatars(ctx context.Context, before time.Time, keep int) (int, error)

	// Channels returns every persisted channel, root included, ordered by id.
	Channels(ctx context.Context) ([]model.Channel, error)
	// PutChannel inserts or replaces a channel (Temporary must be false).
	PutChannel(ctx context.Context, ch model.Channel) error
	// DeleteChannels deletes channels (the caller passes the whole subtree)
	// together with their links, ACL entries and groups. Unknown ids are
	// ignored. Deleting the root returns ErrConflict.
	DeleteChannels(ctx context.Context, ids []model.ChannelID) error

	// Links returns every link, normalised (A < B).
	Links(ctx context.Context) ([]model.ChannelLink, error)
	// AddLink / RemoveLink are idempotent.
	AddLink(ctx context.Context, l model.ChannelLink) error
	RemoveLink(ctx context.Context, l model.ChannelLink) error

	// ACLs returns every channel's own ACL entries and groups (channels with
	// none may be absent; their InheritACL lives on model.Channel).
	ACLs(ctx context.Context) (map[model.ChannelID]model.ChannelACL, error)
	// SetACL atomically replaces a channel's entries and groups (and its
	// InheritACL flag on the channel row).
	SetACL(ctx context.Context, ch model.ChannelID, acl model.ChannelACL) error

	// CreateUser registers a user (ID ignored, allocated) together with its
	// first key. Name uniqueness is case-insensitive (ErrConflict); so is the
	// key fingerprint. A zero LastUsed is stored as Created.
	CreateUser(ctx context.Context, u model.RegisteredUser, key model.UserKey) (model.UserID, error)
	User(ctx context.Context, id model.UserID) (model.RegisteredUser, error)
	// UserByName is case-insensitive.
	UserByName(ctx context.Context, name string) (model.RegisteredUser, error)
	Users(ctx context.Context) ([]model.RegisteredUser, error)
	// UserCount is the number of registered users (for
	// -max-registered-users), without reading them.
	UserCount(ctx context.Context) (int, error)
	// UsersByIDs returns the users among ids, ordered by id; unknown ids
	// are skipped. One query, for batched lookups on the actor.
	UsersByIDs(ctx context.Context, ids []model.UserID) ([]model.RegisteredUser, error)
	// UsersByNames returns the users whose names match one of names
	// (case-insensitive), ordered by id; unknown names are skipped.
	UsersByNames(ctx context.Context, names []string) ([]model.RegisteredUser, error)
	// UpdateUser replaces name, comment, hashes and last-seen fields
	// (Created and LastUsed are kept).
	UpdateUser(ctx context.Context, u model.RegisteredUser) error
	// DeleteUser removes the user, their keys, group memberships and user
	// ACL entries.
	DeleteUser(ctx context.Context, id model.UserID) error
	// TouchUsers applies batched last-seen / last-channel updates, and
	// raises LastUsed to LastSeen (never lowers it); unknown ids are
	// ignored.
	TouchUsers(ctx context.Context, seen []model.UserSeen) error

	// AddKey links another key to an existing user (ErrConflict if the
	// fingerprint is already linked anywhere).
	AddKey(ctx context.Context, k model.UserKey) error
	KeyByFingerprint(ctx context.Context, fp model.Fingerprint) (model.UserKey, error)
	UserKeys(ctx context.Context, id model.UserID) ([]model.UserKey, error)
	// KeyCounts returns the number of keys of every user that has any.
	KeyCounts(ctx context.Context) (map[model.UserID]int, error)
	// RemoveKey unlinks a key. Removing a user's last key returns ErrConflict.
	RemoveKey(ctx context.Context, fp model.Fingerprint) error

	// Bans returns the ban list; SetBans replaces it atomically.
	Bans(ctx context.Context) ([]model.Ban, error)
	SetBans(ctx context.Context, bans []model.Ban) error

	// PutBlob stores content under b.Hash (the caller has verified it).
	// Storing an existing hash refreshes LastUsed and makes it permanent
	// until normal garbage collection.
	PutBlob(ctx context.Context, b model.Blob) error
	// PutBlobUpload stores a pending upload, returning whether it is new.
	// Only new content counts against the limits. Existing published blobs
	// remain published. Expired pending blobs are reclaimed before admission.
	PutBlobUpload(ctx context.Context, b model.Blob, limits BlobUploadLimits) (bool, error)
	// UseBlobs checks all hashes exist and have not expired. If publish is
	// true, it also releases their pending budget and refreshes LastUsed.
	UseBlobs(ctx context.Context, hashes []model.Hash, now time.Time, publish bool) error
	PrunePendingBlobs(ctx context.Context, now time.Time) (int, error)
	DeletePendingBlob(ctx context.Context, h model.Hash) error
	GetBlob(ctx context.Context, h model.Hash) (model.Blob, error)
	// HasBlobs reports which of hashes are stored, reading neither the
	// content nor refreshing LastUsed. The map holds only stored hashes.
	HasBlobs(ctx context.Context, hashes []model.Hash) (map[model.Hash]bool, error)
	// BlobBytes is the total size of every stored blob's content.
	BlobBytes(ctx context.Context) (int64, error)
	// BlobInfo lists stored blobs without their data (for garbage collection).
	BlobInfo(ctx context.Context) ([]BlobMeta, error)
	DeleteBlob(ctx context.Context, h model.Hash) error
	// DeleteUnusedBlob removes a published blob only if it is still unused
	// since the cutoff, even if another goroutine recently stored it.
	DeleteUnusedBlob(ctx context.Context, h model.Hash, cutoff time.Time) (bool, error)
}

type BlobUploadLimits struct {
	Now, Expires time.Time
	MaxBytes     uint64 // Total stored bytes, zero for unlimited.
	ReserveBytes uint64 // Space reserved for immediately applied uploads.
	PendingBytes uint64 // Pending subset, zero for unlimited.
	PendingCount int    // Pending subset, zero for unlimited.
}

// BlobMeta describes a stored blob without its content.
type BlobMeta struct {
	Hash    model.Hash
	Mime    string
	Size    int64
	Created time.Time
	// LastUsed is when the blob was last stored, published, or fetched
	// (fetches refresh at most every BlobTouchInterval).
	LastUsed     time.Time
	PendingUntil time.Time
}
