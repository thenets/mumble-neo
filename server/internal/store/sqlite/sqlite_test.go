package sqlite

import (
	"context"
	"database/sql"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/store"
	"github.com/thenets/mumble-neo/server/internal/store/storetest"
)

func openTemp(t *testing.T) *Store {
	t.Helper()
	s, err := OpenDir(context.Background(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestContract(t *testing.T) {
	storetest.Run(t, func(t *testing.T) store.Store { return openTemp(t) })
}

func TestReopen(t *testing.T) {
	storetest.RunReopen(t, func(t *testing.T, dir string) store.Store {
		s, err := Open(context.Background(), filepath.Join(dir, FileName))
		if err != nil {
			t.Fatal(err)
		}
		return s
	})
}

func TestPragmas(t *testing.T) {
	s := openTemp(t)
	defer s.Close()
	ctx := context.Background()
	check := func(db *sql.DB, pragma, want string) {
		t.Helper()
		var got string
		if err := db.QueryRowContext(ctx, "PRAGMA "+pragma).Scan(&got); err != nil {
			t.Fatalf("PRAGMA %s: %v", pragma, err)
		}
		if !strings.EqualFold(got, want) {
			t.Fatalf("PRAGMA %s = %q, want %q", pragma, got, want)
		}
	}
	for _, db := range []*sql.DB{s.w, s.r} {
		check(db, "journal_mode", "wal")
		check(db, "foreign_keys", "1")
		check(db, "synchronous", "1") // NORMAL
		check(db, "busy_timeout", "10000")
	}
	check(s.r, "query_only", "1")
}

func TestMigrationsIdempotent(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), FileName)
	var serverID string
	for i := 0; i < 3; i++ {
		s, err := OpenStore(ctx, path)
		if err != nil {
			t.Fatalf("open #%d: %v", i, err)
		}
		v, err := s.SchemaVersion(ctx)
		if err != nil || v != LatestSchemaVersion() || v < 1 {
			t.Fatalf("schema version = %d, %v; want %d", v, err, LatestSchemaVersion())
		}
		id, err := s.GetMeta(ctx, store.MetaServerID)
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			serverID = id
		} else if id != serverID {
			t.Fatalf("server id regenerated: %q -> %q", serverID, id)
		}
		acls, _ := s.ACLs(ctx)
		if n := len(acls[model.RootChannel].Entries); n != 3 {
			t.Fatalf("open #%d: root has %d ACL entries, want 3 (seed ran again?)", i, n)
		}
		if chs, _ := s.Channels(ctx); len(chs) != 1 {
			t.Fatalf("open #%d: channels = %+v", i, chs)
		}
		if err := s.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestMigrationsOrdered(t *testing.T) {
	ms, err := migrations()
	if err != nil {
		t.Fatal(err)
	}
	if len(ms) == 0 || ms[0].version != 1 {
		t.Fatalf("migrations = %+v", ms)
	}
	for i, m := range ms {
		if m.version != i+1 || strings.TrimSpace(m.sql) == "" {
			t.Fatalf("migration %d = %q (version %d)", i, m.name, m.version)
		}
	}
}

func TestBlobPendingMigrationPreservesExistingBlobs(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), FileName)
	ms, err := migrations()
	if err != nil {
		t.Fatal(err)
	}
	w, err := sql.Open("sqlite", dsn(path, false))
	if err != nil {
		t.Fatal(err)
	}
	old := &Store{w: w, now: time.Now}
	if err := old.migrateTo(ctx, ms[:6]); err != nil {
		t.Fatal(err)
	}
	hash := model.Hash{1, 2, 3}
	then := time.Now().Add(-24 * time.Hour).UnixNano()
	if _, err := w.ExecContext(ctx, `INSERT INTO blobs(hash, mime, size, data, created, last_used)
		VALUES (?, 'text/plain', 3, ?, ?, ?)`, hash[:], []byte("old"), then, then); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}

	s, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if n, err := s.PrunePendingBlobs(ctx, time.Now()); n != 0 || err != nil {
		t.Fatalf("pruned pre-migration content: %d, %v", n, err)
	}
	if b, err := s.GetBlob(ctx, hash); err != nil || string(b.Data) != "old" {
		t.Fatalf("pre-migration blob: %q, %v", b.Data, err)
	}
}

// A migration that fails rolls back whole, the ones before it stay
// committed, and the next open retries it (the Rust store must do the same:
// core/neo-server/tests/store.rs, scripts/rust-port/store-roundtrip.sh).
func TestFailedMigrationRollsBackAndRetries(t *testing.T) {
	ctx := context.Background()
	ms, err := migrations()
	if err != nil {
		t.Fatal(err)
	}
	raw := func(path string, fn func(*sql.DB)) {
		t.Helper()
		db, err := sql.Open("sqlite", dsn(path, false))
		if err != nil {
			t.Fatal(err)
		}
		fn(db)
		if err := db.Close(); err != nil {
			t.Fatal(err)
		}
	}
	version := func(db *sql.DB) string {
		var v string
		if err := db.QueryRowContext(ctx, `SELECT value FROM meta WHERE key='schema_version'`).Scan(&v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	hasColumn := func(db *sql.DB, table, col string) bool {
		var n int
		if err := db.QueryRowContext(ctx, `SELECT count(*) FROM pragma_table_info(?) WHERE name=?`, table, col).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n > 0
	}
	for _, c := range []struct {
		from              int
		obstacle, failing string
		stays             string
		rolledBack        [2]string // a column the failed migration adds
		kept              [2]string // a column of a migration before it, or ""
	}{
		{6, "blobs_pending", "0007_blob_pending.sql", "6", [2]string{"blobs", "pending_until"}, [2]string{}},
		{4, "users_last_used", "0006_user_last_used.sql", "5", [2]string{"users", "last_used"}, [2]string{"guest_avatars", "last_used"}},
	} {
		t.Run(c.failing, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), FileName)
			raw(path, func(db *sql.DB) {
				old := &Store{w: db, now: time.Now}
				if err := old.migrateTo(ctx, ms[:c.from]); err != nil {
					t.Fatal(err)
				}
				hash := model.Hash{7}
				if _, err := db.ExecContext(ctx, `INSERT INTO blobs(hash, mime, size, data, created, last_used)
					VALUES (?, 'text/plain', 3, 'old', 1, 1)`, hash[:]); err != nil {
					t.Fatal(err)
				}
				// An index named like one the failing migration creates.
				if _, err := db.ExecContext(ctx, `CREATE INDEX `+c.obstacle+` ON blobs(created)`); err != nil {
					t.Fatal(err)
				}
			})
			if s, err := OpenStore(ctx, path); err == nil {
				s.Close()
				t.Fatal("the migration did not fail")
			} else if !strings.Contains(err.Error(), "migration "+c.failing) {
				t.Fatalf("err = %v", err)
			}
			raw(path, func(db *sql.DB) {
				if v := version(db); v != c.stays {
					t.Fatalf("schema version %s after the failure, want %s", v, c.stays)
				}
				if hasColumn(db, c.rolledBack[0], c.rolledBack[1]) {
					t.Fatalf("%s.%s survived the rollback", c.rolledBack[0], c.rolledBack[1])
				}
				if c.kept[0] != "" && !hasColumn(db, c.kept[0], c.kept[1]) {
					t.Fatalf("%s.%s of an earlier migration is gone", c.kept[0], c.kept[1])
				}
				if _, err := db.ExecContext(ctx, `DROP INDEX `+c.obstacle); err != nil {
					t.Fatal(err)
				}
			})
			s, err := OpenStore(ctx, path)
			if err != nil {
				t.Fatalf("retry: %v", err)
			}
			defer s.Close()
			if v, err := s.SchemaVersion(ctx); err != nil || v != LatestSchemaVersion() {
				t.Fatalf("schema version after the retry = %d, %v", v, err)
			}
			if b, err := s.GetBlob(ctx, model.Hash{7}); err != nil || string(b.Data) != "old" {
				t.Fatalf("blob after the retry: %q, %v", b.Data, err)
			}
		})
	}
}

func TestRefusesNewerSchema(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), FileName)
	s, err := OpenStore(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetMeta(ctx, store.MetaSchemaVersion, strconv.Itoa(LatestSchemaVersion()+1)); err != nil {
		t.Fatal(err)
	}
	s.Close()
	if s, err := OpenStore(ctx, path); err == nil {
		s.Close()
		t.Fatal("opened a database from a newer server")
	} else if !strings.Contains(err.Error(), "newer") {
		t.Fatalf("err = %v", err)
	}
}

// A reader is not blocked by an open write transaction (WAL).
func TestReadDuringWrite(t *testing.T) {
	s := openTemp(t)
	defer s.Close()
	ctx := context.Background()
	if err := s.PutBlob(ctx, model.Blob{Hash: model.Hash{1}, Mime: "a/b", Data: []byte("x")}); err != nil {
		t.Fatal(err)
	}
	inTx := make(chan struct{})
	release := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		_ = s.tx(ctx, func(tx *sql.Tx) error {
			if _, err := tx.ExecContext(ctx, `INSERT INTO config(key, value) VALUES('k', 'v')`); err != nil {
				return err
			}
			close(inTx)
			<-release
			return nil
		})
	}()
	<-inTx
	b, err := s.GetBlob(ctx, model.Hash{1})
	if err != nil || string(b.Data) != "x" {
		t.Fatalf("GetBlob during write tx = %+v, %v", b, err)
	}
	if m, _ := s.ConfigValues(ctx); len(m) != 0 {
		t.Fatalf("reader saw uncommitted data: %v", m)
	}
	close(release)
	wg.Wait()
	if m, _ := s.ConfigValues(ctx); m["k"] != "v" {
		t.Fatalf("committed data not visible: %v", m)
	}
}

// A database from before guest avatars had a last-used time (schema 4)
// upgrades in place: its rows count as used at the upgrade, so none is
// forgotten by a retention prune right after it, and pruning works on them.
func TestGuestAvatarLastUsedMigration(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), FileName)
	ms, err := migrations()
	if err != nil {
		t.Fatal(err)
	}
	w, err := sql.Open("sqlite", dsn(path, false))
	if err != nil {
		t.Fatal(err)
	}
	old := &Store{w: w, now: time.Now}
	if err := old.migrateTo(ctx, ms[:4]); err != nil {
		t.Fatal(err)
	}
	h := model.Hash{1, 2, 3}
	longAgo := time.Now().Add(-365 * 24 * time.Hour).UnixNano()
	if _, err := w.ExecContext(ctx, `INSERT INTO guest_avatars(fingerprint, avatar_hash, updated) VALUES('aa', ?, ?)`, h[:], longAgo); err != nil {
		t.Fatal(err)
	}
	w.Close()

	before := time.Now()
	s, err := OpenStore(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if v, _ := s.SchemaVersion(ctx); v != LatestSchemaVersion() {
		t.Fatalf("schema version = %d, want %d", v, LatestSchemaVersion())
	}
	if got, err := s.GuestAvatar(ctx, "aa"); err != nil || got != h {
		t.Fatalf("guest avatar after upgrade = %x, %v", got, err)
	}
	// Retention counted from the upgrade: a 30-day prune keeps it...
	if n, err := s.PruneGuestAvatars(ctx, before.Add(-30*24*time.Hour), 0); err != nil || n != 0 {
		t.Fatalf("prune right after upgrade = %d, %v", n, err)
	}
	// ...and a cutoff past the upgrade drops it.
	if n, err := s.PruneGuestAvatars(ctx, time.Now().Add(time.Minute), 0); err != nil || n != 1 {
		t.Fatalf("prune past the upgrade = %d, %v", n, err)
	}
}

// A database from before accounts had a last-used time (schema 5) upgrades
// in place: every account counts as used at the upgrade, however long ago
// it was created or last seen, so the first -account-retention sweep after
// it deletes none of them.
func TestUserLastUsedMigration(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), FileName)
	ms, err := migrations()
	if err != nil {
		t.Fatal(err)
	}
	w, err := sql.Open("sqlite", dsn(path, false))
	if err != nil {
		t.Fatal(err)
	}
	old := &Store{w: w, now: time.Now}
	if err := old.migrateTo(ctx, ms[:5]); err != nil {
		t.Fatal(err)
	}
	longAgo := time.Now().Add(-3 * 365 * 24 * time.Hour).UnixNano()
	if _, err := w.ExecContext(ctx, `INSERT INTO users(name, name_fold, created, last_seen) VALUES('Old', 'old', ?, ?)`, longAgo, longAgo); err != nil {
		t.Fatal(err)
	}
	w.Close()

	before := time.Now().Add(-time.Second) // strftime('%s') truncates to the second
	s, err := OpenStore(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	u, err := s.UserByName(ctx, "old")
	if err != nil {
		t.Fatal(err)
	}
	if u.LastUsed.Before(before) || u.LastUsed.After(time.Now()) {
		t.Fatalf("LastUsed after upgrade = %v, want the upgrade time (about %v)", u.LastUsed, before)
	}
	if u.LastSeen.UnixNano() != longAgo {
		t.Fatalf("LastSeen changed by the upgrade: %v", u.LastSeen)
	}
}
