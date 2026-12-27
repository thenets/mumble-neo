package sqlite

// Storage fixtures: one populated data directory per historical schema
// version (1 to 7), committed under testdata/storage/vN/neo.db.
//
// Each database is made by this package's own migrations (migrateTo with a
// prefix of migrations()), then filled with rows by SQL that matches the
// schema of that version, so it is what an older Go server left on disk. The
// tests copy a fixture and open the copy: the committed file is never
// upgraded. Another server implementation is given a copy of each vN/neo.db
// directly, as the Go server is by TestStorageFixtures, and must reach the
// same contents; manifest.json lists what to expect.
//
// Regenerate (only when a fixture must change; the diff is then reviewed):
//
//	NEO_UPDATE_FIXTURES=1 go test ./internal/store/sqlite -run TestRegenerateStorageFixtures
//
// last_used columns that a migration fills with "now" (migrations 5 and 6)
// are the only values that differ between runs for an upgraded database; the
// fixtures themselves set them explicitly, and tests assert only > 0 after
// the upgrade.

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/store"
)

const (
	fixtureDir      = "testdata/storage"
	fixtureServerID = "00112233445566778899aabbccddeeff"
	fixtureT0       = int64(1700000000) * 1e9 // 2023-11-14T22:13:20Z
)

var (
	fixtureAvatar  = []byte("avatar-bytes")
	fixtureComment = []byte("alice comment")
	fixturePending = []byte("pending-upload")
	fixtureFPAlice = strings.Repeat("a1", 32)
	fixtureFPBob   = strings.Repeat("b2", 32)
	fixtureFPBan   = strings.Repeat("c3", 32)
	fixtureFPGuest = strings.Repeat("d4", 32)
	fixtureCert    = strings.Repeat("e5", 20)
	fixtureCertKey = []byte("classic-identity-pkcs8")
	fixtureSPKI    = []byte("spki-alice")
)

func sum(b []byte) []byte { h := sha256.Sum256(b); return h[:] }

// manifestEntry is what a candidate must find in a copy of vN/neo.db.
type manifestEntry struct {
	Version       int            `json:"schema_version"`
	ServerID      string         `json:"server_id"`
	Tables        map[string]int `json:"rows"` // rows per table in the fixture as committed
	LatestVersion int            `json:"upgrades_to"`
}

var fixtureTables = []string{"meta", "config", "channels", "channel_links", "groups", "group_members", "acls",
	"users", "user_keys", "bans", "blobs", "classic_identities", "guest_avatars"}

// populate fills a database that is at schema version v.
func populate(ctx context.Context, w *sql.DB, v int) error {
	x := func(q string, args ...any) error {
		_, err := w.ExecContext(ctx, q, args...)
		if err != nil {
			return fmt.Errorf("v%d: %s: %w", v, q, err)
		}
		return nil
	}
	steps := []func() error{
		func() error { return x(`UPDATE meta SET value=? WHERE key=?`, fixtureServerID, store.MetaServerID) },
		func() error { return x(`INSERT INTO meta(key,value) VALUES('admin_token_sha256','0123abcd')`) },
		func() error { return x(`INSERT INTO config(key,value) VALUES('welcome_text','hello from v'||?),('max_users','50')`, v) },
		func() error {
			return x(`INSERT INTO channels(id,parent,name,description,position,max_users,inherit_acl) VALUES
				(1,0,'Lobby','Welcome',1,0,1),(2,1,'Sub',' ',0,5,0)`)
		},
		func() error { return x(`INSERT INTO channel_links(a,b) VALUES(1,2)`) },
		func() error {
			return x(`INSERT INTO groups(id,channel_id,position,name,inherit,inheritable) VALUES(10,1,0,'mods',1,1)`)
		},
		func() error {
			return x(`INSERT INTO group_members(group_id,user_id,member,position) VALUES(10,1,1,0),(10,7,0,0)`)
		},
		func() error {
			return x(`INSERT INTO acls(channel_id,priority,apply_here,apply_subs,user_id,group_name,grant_mask,deny_mask) VALUES
				(1,0,1,1,1,NULL,?,0),(1,1,1,0,NULL,'all',0,?)`, int64(model.PermWrite), int64(model.PermSelfRegister))
		},
	}
	// Users: the columns grow with the schema (last_used from 6).
	if v >= 6 {
		steps = append(steps, func() error {
			return x(`INSERT INTO users(id,name,name_fold,comment,comment_hash,avatar_hash,created,last_seen,last_channel,last_used) VALUES
				(1,'Alice','alice','alice comment',?,?,?,?,1,?),(7,'bob','bob','',NULL,NULL,?,0,0,?)`,
				sum(fixtureComment), sum(fixtureAvatar), fixtureT0, fixtureT0+5e9, fixtureT0+6e9, fixtureT0+1e9, fixtureT0+2e9)
		})
	} else {
		steps = append(steps, func() error {
			return x(`INSERT INTO users(id,name,name_fold,comment,comment_hash,avatar_hash,created,last_seen,last_channel) VALUES
				(1,'Alice','alice','alice comment',?,?,?,?,1),(7,'bob','bob','',NULL,NULL,?,0,0)`,
				sum(fixtureComment), sum(fixtureAvatar), fixtureT0, fixtureT0+5e9, fixtureT0+1e9)
		})
	}
	steps = append(steps, func() error {
		return x(`INSERT INTO user_keys(fingerprint,user_id,spki,added,last_used) VALUES(?,1,?,?,?),(?,7,NULL,?,0)`,
			fixtureFPAlice, fixtureSPKI, fixtureT0, fixtureT0+3e9, fixtureFPBob, fixtureT0+1e9)
	})
	// Bans: banned_by from 3.
	if v >= 3 {
		steps = append(steps, func() error {
			return x(`INSERT INTO bans(id,address,fingerprint,name,reason,start,duration,expires,banned_by) VALUES
				(1,'203.0.113.0/24','','spammer','spam',?,0,NULL,'Alice'),
				(2,'',?,'','temp',?,3600000000000,?,'')`,
				fixtureT0, fixtureFPBan, fixtureT0, fixtureT0+3600e9)
		})
	} else {
		steps = append(steps, func() error {
			return x(`INSERT INTO bans(id,address,fingerprint,name,reason,start,duration,expires) VALUES
				(1,'203.0.113.0/24','','spammer','spam',?,0,NULL),
				(2,'',?,'','temp',?,3600000000000,?)`,
				fixtureT0, fixtureFPBan, fixtureT0, fixtureT0+3600e9)
		})
	}
	// Blobs: pending_until from 7 (a not yet confirmed upload, in the year 2100).
	blob := func(name string, data []byte, mime string) func() error {
		return func() error {
			return x(`INSERT INTO blobs(hash,mime,size,data,created,last_used) VALUES(?,?,?,?,?,?)`,
				sum(data), mime, len(data), data, fixtureT0, fixtureT0+1e9)
		}
	}
	steps = append(steps, blob("avatar", fixtureAvatar, "image/png"), blob("comment", fixtureComment, "text/html"))
	if v >= 7 {
		steps = append(steps, func() error {
			return x(`INSERT INTO blobs(hash,mime,size,data,created,last_used,pending_until) VALUES(?,?,?,?,?,?,?)`,
				sum(fixturePending), "image/jpeg", len(fixturePending), fixturePending, fixtureT0, fixtureT0, int64(4102444800)*1e9)
		})
	}
	if v >= 2 {
		steps = append(steps, func() error {
			return x(`INSERT INTO classic_identities(cert_hash,key) VALUES(?,?)`, fixtureCert, fixtureCertKey)
		})
	}
	if v >= 5 {
		steps = append(steps, func() error {
			return x(`INSERT INTO guest_avatars(fingerprint,avatar_hash,updated,last_used) VALUES(?,?,?,?)`,
				fixtureFPGuest, sum(fixtureAvatar), fixtureT0, fixtureT0+9e9)
		})
	} else if v == 4 {
		steps = append(steps, func() error {
			return x(`INSERT INTO guest_avatars(fingerprint,avatar_hash,updated) VALUES(?,?,?)`,
				fixtureFPGuest, sum(fixtureAvatar), fixtureT0)
		})
	}
	for _, f := range steps {
		if err := f(); err != nil {
			return err
		}
	}
	return nil
}

func tableExists(ctx context.Context, db *sql.DB, name string) bool {
	var n int
	_ = db.QueryRowContext(ctx, `SELECT count(*) FROM sqlite_master WHERE type='table' AND name=?`, name).Scan(&n)
	return n > 0
}

func rowCounts(ctx context.Context, t *testing.T, db *sql.DB) map[string]int {
	t.Helper()
	out := map[string]int{}
	for _, tb := range fixtureTables {
		if !tableExists(ctx, db, tb) {
			continue
		}
		var n int
		if err := db.QueryRowContext(ctx, `SELECT count(*) FROM `+tb).Scan(&n); err != nil {
			t.Fatal(err)
		}
		out[tb] = n
	}
	return out
}

// buildFixture makes <dir>/neo.db at schema version v, with the Go migrations.
func buildFixture(ctx context.Context, t *testing.T, dir string, v int) manifestEntry {
	t.Helper()
	ms, err := migrations()
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, FileName)
	w, err := sql.Open("sqlite", dsn(path, false))
	if err != nil {
		t.Fatal(err)
	}
	w.SetMaxOpenConns(1)
	s := &Store{w: w, now: time.Now}
	if err := s.migrateTo(ctx, ms[:v]); err != nil {
		t.Fatal(err)
	}
	if err := populate(ctx, w, v); err != nil {
		t.Fatal(err)
	}
	counts := rowCounts(ctx, t, w)
	// One self-contained file: no -wal / -shm left behind.
	if _, err := w.ExecContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
		t.Fatal(err)
	}
	if _, err := w.ExecContext(ctx, `PRAGMA journal_mode=DELETE`); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return manifestEntry{Version: v, ServerID: fixtureServerID, Tables: counts, LatestVersion: len(ms)}
}

func TestRegenerateStorageFixtures(t *testing.T) {
	if os.Getenv("NEO_UPDATE_FIXTURES") != "1" {
		t.Skip("set NEO_UPDATE_FIXTURES=1 to rewrite testdata/storage")
	}
	ctx := context.Background()
	ms, _ := migrations()
	man := map[string]manifestEntry{}
	for v := 1; v <= len(ms); v++ {
		dir := filepath.Join(fixtureDir, fmt.Sprintf("v%d", v))
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		for _, f := range []string{FileName, FileName + "-wal", FileName + "-shm"} {
			if err := os.Remove(filepath.Join(dir, f)); err != nil && !os.IsNotExist(err) {
				t.Fatal(err)
			}
		}
		man[fmt.Sprintf("v%d", v)] = buildFixture(ctx, t, dir, v)
	}
	b, _ := json.MarshalIndent(man, "", "  ")
	if err := os.WriteFile(filepath.Join(fixtureDir, "manifest.json"), append(b, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
}

// copyFixture copies vN/neo.db into a fresh temp dir and returns its path.
func copyFixture(t *testing.T, v int) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(fixtureDir, fmt.Sprintf("v%d", v), FileName))
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(t.TempDir(), FileName)
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestStorageFixtures(t *testing.T) {
	ctx := context.Background()
	ms, err := migrations()
	if err != nil {
		t.Fatal(err)
	}
	latest := len(ms)
	if latest != 7 {
		t.Fatalf("a migration was added (latest %d): add its fixture (NEO_UPDATE_FIXTURES=1) and its assertions", latest)
	}
	raw, err := os.ReadFile(filepath.Join(fixtureDir, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var man map[string]manifestEntry
	if err := json.Unmarshal(raw, &man); err != nil {
		t.Fatal(err)
	}
	for v := 1; v <= latest; v++ {
		t.Run(fmt.Sprintf("v%d", v), func(t *testing.T) {
			me := man[fmt.Sprintf("v%d", v)]
			path := copyFixture(t, v)

			// 1. The copy as committed: still the old schema, with the manifest's rows.
			db, err := sql.Open("sqlite", "file:"+path+"?mode=ro&immutable=1")
			if err != nil {
				t.Fatal(err)
			}
			var ver, sid string
			if err := db.QueryRowContext(ctx, `SELECT value FROM meta WHERE key='schema_version'`).Scan(&ver); err != nil || ver != fmt.Sprint(v) {
				t.Fatalf("fixture schema_version = %q, %v; want %d", ver, err, v)
			}
			if err := db.QueryRowContext(ctx, `SELECT value FROM meta WHERE key='server_id'`).Scan(&sid); err != nil || sid != fixtureServerID {
				t.Fatalf("fixture server_id = %q, %v", sid, err)
			}
			if me.Version != v || me.LatestVersion != latest {
				t.Fatalf("manifest entry %+v", me)
			}
			got := rowCounts(ctx, t, db)
			for tb, n := range me.Tables {
				if got[tb] != n {
					t.Errorf("fixture rows in %s = %d, manifest %d", tb, got[tb], n)
				}
			}
			if len(got) != len(me.Tables) {
				t.Errorf("fixture tables %v, manifest %v", got, me.Tables)
			}
			// Schema shape of that version.
			for col, since := range map[string]int{"bans.banned_by": 3, "guest_avatars.last_used": 5, "users.last_used": 6, "blobs.pending_until": 7} {
				tb, c := strings.Split(col, ".")[0], strings.Split(col, ".")[1]
				if tb == "guest_avatars" && !tableExists(ctx, db, tb) {
					continue
				}
				if has := hasColumn(ctx, t, db, tb, c); has != (v >= since) {
					t.Errorf("v%d: column %s present = %v", v, col, has)
				}
			}
			db.Close()

			// 2. Open the copy with the Go server's store: it migrates to latest.
			s, err := Open(ctx, path)
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			assertUpgraded(ctx, t, s.(*Store), v, latest)
		})
	}
}

func hasColumn(ctx context.Context, t *testing.T, db *sql.DB, table, col string) bool {
	t.Helper()
	rows, err := db.QueryContext(ctx, `SELECT name FROM pragma_table_info(?)`, table)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n == col {
			return true
		}
	}
	return false
}

func assertUpgraded(ctx context.Context, t *testing.T, s *Store, v, latest int) {
	t.Helper()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	eq := func(what string, got, want any) {
		t.Helper()
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Errorf("v%d %s = %v, want %v", v, what, got, want)
		}
	}
	// Ids and the schema.
	n, err := s.SchemaVersion(ctx)
	must(err)
	eq("schema_version", n, latest)
	sid, err := s.GetMeta(ctx, store.MetaServerID)
	must(err)
	eq("server_id", sid, fixtureServerID)
	tok, err := s.GetMeta(ctx, "admin_token_sha256")
	must(err)
	eq("admin token hash", tok, "0123abcd")

	// Settings.
	cv, err := s.ConfigValues(ctx)
	must(err)
	eq("config", fmt.Sprint(cv), fmt.Sprintf("map[max_users:50 welcome_text:hello from v%d]", v))

	// Channels, links.
	chs, err := s.Channels(ctx)
	must(err)
	names := map[model.ChannelID]string{}
	for _, c := range chs {
		names[c.ID] = c.Name
	}
	eq("channels", fmt.Sprint(names), fmt.Sprintf("map[%d:%s 1:Lobby 2:Sub]", model.RootChannel, store.RootName))
	links, err := s.Links(ctx)
	must(err)
	eq("links", len(links), 1)

	// ACLs and groups: the seeded root ACL survives; channel 1 as inserted.
	acls, err := s.ACLs(ctx)
	must(err)
	root := acls[model.RootChannel]
	eq("root acl", fmt.Sprintf("%v %d %d", root.InheritACL, len(root.Entries), len(root.Groups)), "true 3 1")
	a1 := acls[1]
	eq("channel 1 acl entries", len(a1.Entries), 2)
	if len(a1.Entries) == 2 {
		e0, e1 := a1.Entries[0], a1.Entries[1]
		eq("entry 0", fmt.Sprintf("%v %v %v %d %q %v %v", e0.ApplyHere, e0.ApplySubs, e0.HasUser, e0.UserID, e0.Group, e0.Grant, e0.Deny), fmt.Sprintf("true true true 1 \"\" %v None", model.PermWrite))
		eq("entry 1", fmt.Sprintf("%v %v %v %q %v %v", e1.ApplyHere, e1.ApplySubs, e1.HasUser, e1.Group, e1.Grant, e1.Deny), fmt.Sprintf("true false false \"all\" None %v", model.PermSelfRegister))
	}
	eq("channel 1 groups", len(a1.Groups), 1)
	if len(a1.Groups) == 1 {
		g := a1.Groups[0]
		eq("group", fmt.Sprintf("%s %v %v %v %v", g.Name, g.Inherit, g.Inheritable, g.Add, g.Remove), "mods true true [1] [7]")
	}
	eq("channel 2 inherit_acl", acls[2].InheritACL, false)

	// Registrations and their key pins.
	users, err := s.Users(ctx)
	must(err)
	eq("users", len(users), 2)
	alice, err := s.UserByName(ctx, "ALICE")
	must(err)
	eq("alice", fmt.Sprintf("%d %s %q %d", alice.ID, alice.Name, alice.Comment, alice.LastChannel), "1 Alice \"alice comment\" 1")
	eq("alice created", alice.Created.UnixNano(), fixtureT0)
	eq("alice last_seen", alice.LastSeen.UnixNano(), fixtureT0+5e9)
	eq("alice avatar", hex.EncodeToString(alice.AvatarHash[:]), hex.EncodeToString(sum(fixtureAvatar)))
	eq("alice comment hash", hex.EncodeToString(alice.CommentHash[:]), hex.EncodeToString(sum(fixtureComment)))
	bob, err := s.User(ctx, 7)
	must(err)
	eq("bob", bob.Name, "bob")
	if v >= 6 {
		eq("alice last_used kept", alice.LastUsed.UnixNano(), fixtureT0+6e9)
	} else if alice.LastUsed.UnixNano() <= 0 {
		t.Errorf("v%d alice last_used not set by migration 6", v)
	}
	ak, err := s.UserKeys(ctx, 1)
	must(err)
	eq("alice keys", len(ak), 1)
	if len(ak) == 1 {
		eq("alice key", fmt.Sprintf("%s %s %d %d", ak[0].Fingerprint, ak[0].SPKI, ak[0].Added.UnixNano(), ak[0].LastUsed.UnixNano()),
			fmt.Sprintf("%s %s %d %d", fixtureFPAlice, fixtureSPKI, fixtureT0, fixtureT0+3e9))
	}
	k, err := s.KeyByFingerprint(ctx, model.Fingerprint(strings.ToUpper(fixtureFPBob)))
	must(err)
	eq("bob key owner", k.UserID, 7)

	// Classic certificate pins (from schema 2).
	if v >= 2 {
		key, err := s.ClassicIdentity(ctx, fixtureCert, []byte("must-not-replace"))
		must(err)
		eq("classic identity", string(key), string(fixtureCertKey))
	}

	// Bans.
	bans, err := s.Bans(ctx)
	must(err)
	eq("bans", len(bans), 2)
	if len(bans) == 2 {
		wantBy := ""
		if v >= 3 {
			wantBy = "Alice"
		}
		b0, b1 := bans[0], bans[1]
		eq("ban 0", fmt.Sprintf("%s %q %s %s %d %s", b0.Address, b0.Fingerprint, b0.Name, b0.Reason, b0.Duration, b0.BannedBy),
			fmt.Sprintf("203.0.113.0/24 \"\" spammer spam 0 %s", wantBy))
		eq("ban 1", fmt.Sprintf("%q %s %s %d %q", b1.Address, b1.Fingerprint, b1.Reason, b1.Duration, b1.BannedBy),
			fmt.Sprintf("\"invalid Prefix\" %s temp %d \"\"", fixtureFPBan, time.Hour))
		eq("ban start", b0.Start.UnixNano(), fixtureT0)
	}

	// Blobs: kept byte for byte; none is pending after the upgrade except the v7 one, and none is pruned.
	for _, d := range [][]byte{fixtureAvatar, fixtureComment} {
		var h model.Hash
		copy(h[:], sum(d))
		b, err := s.GetBlob(ctx, h)
		must(err)
		eq("blob "+string(d), string(b.Data), string(d))
	}
	pruned, err := s.PrunePendingBlobs(ctx, time.Now())
	must(err)
	eq("pending blobs pruned", pruned, 0)
	if v >= 7 {
		var h model.Hash
		copy(h[:], sum(fixturePending))
		b, err := s.GetBlob(ctx, h)
		must(err)
		eq("pending blob", string(b.Data), string(fixturePending))
	}

	// Guest avatars (from schema 4).
	if v >= 4 {
		h, err := s.GuestAvatar(ctx, model.Fingerprint(fixtureFPGuest))
		must(err)
		eq("guest avatar", hex.EncodeToString(h[:]), hex.EncodeToString(sum(fixtureAvatar)))
	}
}
