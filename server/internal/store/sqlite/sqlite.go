// Package sqlite is the production store.Store on modernc.org/sqlite (pure
// Go, CGO_ENABLED=0), in WAL mode, with embedded, numbered migrations and
// tables meta, channels, links, groups, members, acls, users, user_keys,
// bans, blobs, config.
//
// Wave 1 (agent 2: store) owns this file.
package sqlite

import (
	"context"
	"errors"

	"github.com/mumble-neo/server/internal/store"

	// The pure-Go driver, registered as "sqlite".
	_ "modernc.org/sqlite"
)

// ErrUnimplemented is returned until Wave 1 lands.
var ErrUnimplemented = errors.New("sqlite store: unimplemented (Wave 1)")

// FileName is the database file inside -data-dir.
const FileName = "neo.db"

// Open opens (creating and migrating if needed) the database at path.
func Open(ctx context.Context, path string) (store.Store, error) {
	return nil, ErrUnimplemented
}
