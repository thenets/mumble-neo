package sqlite

import (
	"context"
	"database/sql"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"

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
