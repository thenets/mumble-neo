// Package sqlite is the production store.Store on modernc.org/sqlite (pure
// Go, CGO_ENABLED=0): one file <data-dir>/neo.db in WAL mode with
// synchronous=NORMAL, foreign keys and a busy timeout, and embedded, numbered
// migrations (migrations/NNNN_name.sql) tracked by meta.schema_version.
//
// Concurrency: writes go through a single-connection pool that takes the
// write lock up front (BEGIN IMMEDIATE), so the state actor's writes are
// serialised without SQLITE_BUSY upgrades; reads use a separate read-only
// pool, so blob fetch goroutines read concurrently with the writer (WAL).
package sqlite

import (
	"context"
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"

	"github.com/thenets/mumble-neo/server/internal/model"
	"github.com/thenets/mumble-neo/server/internal/store"
)

// FileName is the database file inside -data-dir.
const FileName = "neo.db"

//go:embed migrations/*.sql
var migrationFS embed.FS

type migration struct {
	version int
	name    string
	sql     string
}

// migrations returns the embedded migrations ordered by version.
func migrations() ([]migration, error) {
	ents, err := migrationFS.ReadDir("migrations")
	if err != nil {
		return nil, err
	}
	var out []migration
	for _, e := range ents {
		n := e.Name()
		num, _, ok := strings.Cut(n, "_")
		v, err := strconv.Atoi(num)
		if !ok || err != nil || v <= 0 {
			return nil, fmt.Errorf("sqlite: bad migration file name %q", n)
		}
		b, err := migrationFS.ReadFile("migrations/" + n)
		if err != nil {
			return nil, err
		}
		out = append(out, migration{version: v, name: n, sql: string(b)})
	}
	slices.SortFunc(out, func(a, b migration) int { return a.version - b.version })
	for i, m := range out {
		if m.version != i+1 {
			return nil, fmt.Errorf("sqlite: migrations not contiguous at %q", m.name)
		}
	}
	return out, nil
}

// LatestSchemaVersion is the schema version this build migrates to.
func LatestSchemaVersion() int {
	ms, err := migrations()
	if err != nil || len(ms) == 0 {
		return 0
	}
	return ms[len(ms)-1].version
}

// Store is the SQLite store.Store.
type Store struct {
	w, r   *sql.DB
	closed atomic.Bool
	now    func() time.Time
}

var (
	_ store.Store     = (*Store)(nil)
	_ store.BanPruner = (*Store)(nil)
)

// Open opens (creating and migrating if needed) the database at path.
func Open(ctx context.Context, path string) (store.Store, error) {
	return OpenStore(ctx, path)
}

// OpenDir opens <dir>/neo.db.
func OpenDir(ctx context.Context, dir string) (*Store, error) {
	return OpenStore(ctx, filepath.Join(dir, FileName))
}

func dsn(path string, readOnly bool) string {
	q := url.Values{}
	q.Set("_busy_timeout", "10000")
	q.Set("_foreign_keys", "1")
	q.Set("_synchronous", "NORMAL")
	if readOnly {
		q.Set("_query_only", "1")
	} else {
		q.Set("_journal_mode", "WAL")
		q.Set("_txlock", "immediate")
	}
	return "file:" + (&url.URL{Path: path}).EscapedPath() + "?" + q.Encode()
}

// OpenStore is Open returning the concrete type (for the extra methods).
func OpenStore(ctx context.Context, path string) (*Store, error) {
	w, err := sql.Open("sqlite", dsn(path, false))
	if err != nil {
		return nil, err
	}
	w.SetMaxOpenConns(1)
	w.SetMaxIdleConns(1)
	w.SetConnMaxLifetime(0)
	w.SetConnMaxIdleTime(0)
	s := &Store{w: w, now: time.Now}
	if err := s.migrate(ctx); err != nil {
		w.Close()
		return nil, fmt.Errorf("sqlite: open %s: %w", path, err)
	}
	r, err := sql.Open("sqlite", dsn(path, true))
	if err != nil {
		w.Close()
		return nil, err
	}
	r.SetMaxOpenConns(8)
	r.SetMaxIdleConns(8)
	if err := r.PingContext(ctx); err != nil {
		w.Close()
		r.Close()
		return nil, err
	}
	s.r = r
	return s, nil
}

func (s *Store) schemaVersion(ctx context.Context, q interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}) (int, error) {
	var n int
	if err := q.QueryRowContext(ctx, `SELECT count(*) FROM sqlite_master WHERE type='table' AND name='meta'`).Scan(&n); err != nil {
		return 0, err
	}
	if n == 0 {
		return 0, nil
	}
	var v string
	err := q.QueryRowContext(ctx, `SELECT value FROM meta WHERE key=?`, store.MetaSchemaVersion).Scan(&v)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return strconv.Atoi(v)
}

// SchemaVersion reports the database's migration version.
func (s *Store) SchemaVersion(ctx context.Context) (int, error) {
	if s.closed.Load() {
		return 0, store.ErrClosed
	}
	return s.schemaVersion(ctx, s.r)
}

func (s *Store) migrate(ctx context.Context) error {
	ms, err := migrations()
	if err != nil {
		return err
	}
	return s.migrateTo(ctx, ms)
}

// migrateTo applies ms (a prefix of migrations(); tests stop early to
// build an older database).
func (s *Store) migrateTo(ctx context.Context, ms []migration) error {
	cur, err := s.schemaVersion(ctx, s.w)
	if err != nil {
		return err
	}
	if latest := len(ms); cur > latest {
		return fmt.Errorf("database schema version %d is newer than this server's (%d)", cur, latest)
	}
	for _, m := range ms[cur:] {
		err := s.tx(ctx, func(tx *sql.Tx) error {
			// Re-check under the write lock: another process may have
			// migrated meanwhile.
			v, err := s.schemaVersion(ctx, tx)
			if err != nil || v >= m.version {
				return err
			}
			if _, err := tx.ExecContext(ctx, m.sql); err != nil {
				return fmt.Errorf("migration %s: %w", m.name, err)
			}
			if m.version == 1 {
				if err := seed(ctx, tx); err != nil {
					return fmt.Errorf("seed: %w", err)
				}
			}
			_, err = tx.ExecContext(ctx, `INSERT INTO meta(key, value) VALUES(?, ?)
				ON CONFLICT(key) DO UPDATE SET value=excluded.value`, store.MetaSchemaVersion, strconv.Itoa(m.version))
			return err
		})
		if err != nil {
			return err
		}
	}
	// The server id is generated exactly once.
	return s.tx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)`, store.MetaServerID, store.NewServerID())
		return err
	})
}

// seed fills a freshly created schema: the root channel and murmur's
// default root ACL.
func seed(ctx context.Context, tx *sql.Tx) error {
	if err := putChannel(ctx, tx, store.DefaultRoot()); err != nil {
		return err
	}
	return setACL(ctx, tx, model.RootChannel, store.DefaultRootACL())
}

// Close implements store.Store.
func (s *Store) Close() error {
	if s.closed.Swap(true) {
		return nil
	}
	var errs []error
	if s.r != nil {
		errs = append(errs, s.r.Close())
	}
	// Checkpoint so the main file is self-contained after a clean shutdown.
	_, _ = s.w.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
	errs = append(errs, s.w.Close())
	return errors.Join(errs...)
}

// --- helpers ---

func (s *Store) tx(ctx context.Context, fn func(*sql.Tx) error) error {
	if s.closed.Load() {
		return store.ErrClosed
	}
	tx, err := s.w.BeginTx(ctx, nil)
	if err != nil {
		return s.mapErr(err)
	}
	if err := fn(tx); err != nil {
		_ = tx.Rollback()
		return s.mapErr(err)
	}
	return s.mapErr(tx.Commit())
}

func (s *Store) reader() (*sql.DB, error) {
	if s.closed.Load() {
		return nil, store.ErrClosed
	}
	return s.r, nil
}

func (s *Store) mapErr(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, store.ErrNotFound) || errors.Is(err, store.ErrConflict) || errors.Is(err, store.ErrClosed) {
		return err
	}
	if errors.Is(err, sql.ErrNoRows) {
		return store.ErrNotFound
	}
	var se *sqlite.Error
	if errors.As(err, &se) {
		switch se.Code() {
		case sqlite3.SQLITE_CONSTRAINT_UNIQUE, sqlite3.SQLITE_CONSTRAINT_PRIMARYKEY:
			return fmt.Errorf("%w: %v", store.ErrConflict, err)
		}
	}
	if s.closed.Load() || errors.Is(err, sql.ErrConnDone) {
		return store.ErrClosed
	}
	return err
}

func ns(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.UnixNano()
}

func fromNS(n int64) time.Time {
	if n == 0 {
		return time.Time{}
	}
	return time.Unix(0, n)
}

func hashArg(h model.Hash) any {
	if h.IsZero() {
		return nil
	}
	return h[:]
}

func toHash(b []byte) model.Hash {
	var h model.Hash
	copy(h[:], b)
	return h
}

func b2i(b bool) int {
	if b {
		return 1
	}
	return 0
}

func affected(res sql.Result, err error) error {
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return store.ErrNotFound
	}
	return nil
}

// --- meta & config ---

func (s *Store) getKV(ctx context.Context, table, key string) (string, error) {
	r, err := s.reader()
	if err != nil {
		return "", err
	}
	var v string
	err = r.QueryRowContext(ctx, `SELECT value FROM `+table+` WHERE key=?`, key).Scan(&v)
	return v, s.mapErr(err)
}

func (s *Store) setKV(ctx context.Context, table, key, value string) error {
	return s.tx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO `+table+`(key, value) VALUES(?, ?)
			ON CONFLICT(key) DO UPDATE SET value=excluded.value`, key, value)
		return err
	})
}

func (s *Store) deleteKV(ctx context.Context, table, key string) error {
	return s.tx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `DELETE FROM `+table+` WHERE key=?`, key)
		return err
	})
}

// GetMeta implements store.Store.
func (s *Store) GetMeta(ctx context.Context, key string) (string, error) {
	return s.getKV(ctx, "meta", key)
}

// SetMeta implements store.Store.
func (s *Store) SetMeta(ctx context.Context, key, value string) error {
	return s.setKV(ctx, "meta", key, value)
}

// DeleteMeta implements store.Store.
func (s *Store) DeleteMeta(ctx context.Context, key string) error {
	return s.deleteKV(ctx, "meta", key)
}

// ClassicIdentity implements store.Store.
func (s *Store) ClassicIdentity(ctx context.Context, certHash string, fresh []byte) ([]byte, error) {
	var key []byte
	err := s.tx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `INSERT INTO classic_identities(cert_hash, key) VALUES(?, ?)
			ON CONFLICT(cert_hash) DO NOTHING`, certHash, fresh); err != nil {
			return err
		}
		return tx.QueryRowContext(ctx, `SELECT key FROM classic_identities WHERE cert_hash=?`, certHash).Scan(&key)
	})
	return key, s.mapErr(err)
}

// GuestAvatar implements store.Store.
func (s *Store) GuestAvatar(ctx context.Context, fp model.Fingerprint) (model.Hash, error) {
	r, err := s.reader()
	if err != nil {
		return model.Hash{}, err
	}
	var h []byte
	err = r.QueryRowContext(ctx, `SELECT avatar_hash FROM guest_avatars WHERE fingerprint=?`, string(store.NormFingerprint(fp))).Scan(&h)
	if errors.Is(err, sql.ErrNoRows) {
		return model.Hash{}, nil
	}
	return toHash(h), s.mapErr(err)
}

// SetGuestAvatar implements store.Store.
func (s *Store) SetGuestAvatar(ctx context.Context, fp model.Fingerprint, h model.Hash, now time.Time) error {
	fps := string(store.NormFingerprint(fp))
	return s.tx(ctx, func(tx *sql.Tx) error {
		if h.IsZero() {
			_, err := tx.ExecContext(ctx, `DELETE FROM guest_avatars WHERE fingerprint=?`, fps)
			return err
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO guest_avatars(fingerprint, avatar_hash, updated, last_used) VALUES(?, ?, ?, ?)
			ON CONFLICT(fingerprint) DO UPDATE SET avatar_hash=excluded.avatar_hash, updated=excluded.updated, last_used=excluded.last_used`,
			fps, h[:], now.UnixNano(), now.UnixNano())
		return err
	})
}

// TouchGuestAvatar implements store.Store.
func (s *Store) TouchGuestAvatar(ctx context.Context, fp model.Fingerprint, now time.Time) error {
	fps := string(store.NormFingerprint(fp))
	return s.tx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `UPDATE guest_avatars SET last_used=? WHERE fingerprint=?`, now.UnixNano(), fps)
		return err
	})
}

// PruneGuestAvatars implements store.Store.
func (s *Store) PruneGuestAvatars(ctx context.Context, before time.Time, keep int) (int, error) {
	var n int64
	err := s.tx(ctx, func(tx *sql.Tx) error {
		if !before.IsZero() {
			res, err := tx.ExecContext(ctx, `DELETE FROM guest_avatars WHERE last_used < ?`, before.UnixNano())
			if err != nil {
				return err
			}
			k, _ := res.RowsAffected()
			n += k
		}
		if keep > 0 {
			res, err := tx.ExecContext(ctx, `DELETE FROM guest_avatars WHERE fingerprint NOT IN (
				SELECT fingerprint FROM guest_avatars ORDER BY last_used DESC, fingerprint LIMIT ?)`, keep)
			if err != nil {
				return err
			}
			k, _ := res.RowsAffected()
			n += k
		}
		return nil
	})
	return int(n), s.mapErr(err)
}

// GuestAvatars implements store.Store.
func (s *Store) GuestAvatars(ctx context.Context) ([]model.Hash, error) {
	r, err := s.reader()
	if err != nil {
		return nil, err
	}
	rows, err := r.QueryContext(ctx, `SELECT DISTINCT avatar_hash FROM guest_avatars ORDER BY avatar_hash`)
	if err != nil {
		return nil, s.mapErr(err)
	}
	defer rows.Close()
	var out []model.Hash
	for rows.Next() {
		var h []byte
		if err := rows.Scan(&h); err != nil {
			return nil, err
		}
		out = append(out, toHash(h))
	}
	return out, s.mapErr(rows.Err())
}

// ConfigValues implements store.Store.
func (s *Store) ConfigValues(ctx context.Context) (map[string]string, error) {
	r, err := s.reader()
	if err != nil {
		return nil, err
	}
	rows, err := r.QueryContext(ctx, `SELECT key, value FROM config`)
	if err != nil {
		return nil, s.mapErr(err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		out[k] = v
	}
	return out, s.mapErr(rows.Err())
}

// SetConfigValue implements store.Store.
func (s *Store) SetConfigValue(ctx context.Context, key, value string) error {
	return s.setKV(ctx, "config", key, value)
}

// DeleteConfigValue implements store.Store.
func (s *Store) DeleteConfigValue(ctx context.Context, key string) error {
	return s.deleteKV(ctx, "config", key)
}

// UpdateConfigValues implements store.Store.
func (s *Store) UpdateConfigValues(ctx context.Context, set map[string]string, remove []string) error {
	return s.tx(ctx, func(tx *sql.Tx) error {
		for _, k := range remove {
			if _, err := tx.ExecContext(ctx, `DELETE FROM config WHERE key=?`, k); err != nil {
				return err
			}
		}
		for k, v := range set {
			if _, err := tx.ExecContext(ctx, `INSERT INTO config(key, value) VALUES(?, ?)
				ON CONFLICT(key) DO UPDATE SET value=excluded.value`, k, v); err != nil {
				return err
			}
		}
		return nil
	})
}

// --- channels & links ---

// Channels implements store.Store.
func (s *Store) Channels(ctx context.Context) ([]model.Channel, error) {
	r, err := s.reader()
	if err != nil {
		return nil, err
	}
	rows, err := r.QueryContext(ctx, `SELECT id, parent, name, description, description_hash, position, max_users, inherit_acl
		FROM channels ORDER BY id`)
	if err != nil {
		return nil, s.mapErr(err)
	}
	defer rows.Close()
	var out []model.Channel
	for rows.Next() {
		var c model.Channel
		var h []byte
		if err := rows.Scan(&c.ID, &c.Parent, &c.Name, &c.Description, &h, &c.Position, &c.MaxUsers, &c.InheritACL); err != nil {
			return nil, err
		}
		c.DescriptionHash = toHash(h)
		out = append(out, c)
	}
	return out, s.mapErr(rows.Err())
}

func putChannel(ctx context.Context, tx *sql.Tx, ch model.Channel) error {
	if ch.ID == model.RootChannel {
		ch.Parent = model.RootChannel
	}
	// An upsert, not INSERT OR REPLACE: REPLACE deletes the row first and
	// would cascade away the channel's links and ACL.
	_, err := tx.ExecContext(ctx, `INSERT INTO channels(id, parent, name, description, description_hash, position, max_users, inherit_acl)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET parent=excluded.parent, name=excluded.name, description=excluded.description,
			description_hash=excluded.description_hash, position=excluded.position, max_users=excluded.max_users,
			inherit_acl=excluded.inherit_acl`,
		ch.ID, ch.Parent, ch.Name, ch.Description, hashArg(ch.DescriptionHash), ch.Position, ch.MaxUsers, b2i(ch.InheritACL))
	return err
}

// PutChannel implements store.Store.
func (s *Store) PutChannel(ctx context.Context, ch model.Channel) error {
	if ch.Temporary {
		return store.ErrConflict
	}
	return s.tx(ctx, func(tx *sql.Tx) error { return putChannel(ctx, tx, ch) })
}

// DeleteChannels implements store.Store.
func (s *Store) DeleteChannels(ctx context.Context, ids []model.ChannelID) error {
	if slices.Contains(ids, model.RootChannel) {
		return store.ErrConflict
	}
	return s.tx(ctx, func(tx *sql.Tx) error {
		for _, id := range ids {
			if _, err := tx.ExecContext(ctx, `DELETE FROM channels WHERE id=?`, id); err != nil {
				return err
			}
		}
		return nil
	})
}

// Links implements store.Store.
func (s *Store) Links(ctx context.Context) ([]model.ChannelLink, error) {
	r, err := s.reader()
	if err != nil {
		return nil, err
	}
	rows, err := r.QueryContext(ctx, `SELECT a, b FROM channel_links ORDER BY a, b`)
	if err != nil {
		return nil, s.mapErr(err)
	}
	defer rows.Close()
	var out []model.ChannelLink
	for rows.Next() {
		var l model.ChannelLink
		if err := rows.Scan(&l.A, &l.B); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, s.mapErr(rows.Err())
}

// AddLink implements store.Store. Linking a channel to itself is
// ErrConflict; linking an unknown channel is ErrNotFound.
func (s *Store) AddLink(ctx context.Context, l model.ChannelLink) error {
	l = l.Normalize()
	if l.A == l.B {
		return store.ErrConflict
	}
	return s.tx(ctx, func(tx *sql.Tx) error {
		var n int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM channels WHERE id IN (?, ?)`, l.A, l.B).Scan(&n); err != nil {
			return err
		}
		if n != 2 {
			return store.ErrNotFound
		}
		_, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO channel_links(a, b) VALUES(?, ?)`, l.A, l.B)
		return err
	})
}

// RemoveLink implements store.Store.
func (s *Store) RemoveLink(ctx context.Context, l model.ChannelLink) error {
	l = l.Normalize()
	return s.tx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `DELETE FROM channel_links WHERE a=? AND b=?`, l.A, l.B)
		return err
	})
}

// --- ACLs & groups ---

// ACLs implements store.Store. Channels with neither entries nor groups are
// absent.
func (s *Store) ACLs(ctx context.Context) (map[model.ChannelID]model.ChannelACL, error) {
	r, err := s.reader()
	if err != nil {
		return nil, err
	}
	// One read transaction so the three queries see one snapshot.
	tx, err := r.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, s.mapErr(err)
	}
	defer tx.Rollback()
	out := map[model.ChannelID]model.ChannelACL{}
	inherit := map[model.ChannelID]bool{}
	get := func(id model.ChannelID) model.ChannelACL {
		a, ok := out[id]
		if !ok {
			a.InheritACL = inherit[id]
		}
		return a
	}
	rows, err := tx.QueryContext(ctx, `SELECT id, inherit_acl FROM channels`)
	if err != nil {
		return nil, s.mapErr(err)
	}
	for rows.Next() {
		var id model.ChannelID
		var inh bool
		if err := rows.Scan(&id, &inh); err != nil {
			rows.Close()
			return nil, err
		}
		inherit[id] = inh
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	rows, err = tx.QueryContext(ctx, `SELECT channel_id, apply_here, apply_subs, user_id, group_name, grant_mask, deny_mask
		FROM acls ORDER BY channel_id, priority`)
	if err != nil {
		return nil, s.mapErr(err)
	}
	for rows.Next() {
		var ch model.ChannelID
		var e model.ACLEntry
		var uid sql.NullInt64
		var grp sql.NullString
		var grant, deny int64
		if err := rows.Scan(&ch, &e.ApplyHere, &e.ApplySubs, &uid, &grp, &grant, &deny); err != nil {
			rows.Close()
			return nil, err
		}
		if uid.Valid {
			e.HasUser, e.UserID = true, model.UserID(uid.Int64)
		} else {
			e.Group = grp.String
		}
		e.Grant, e.Deny = model.Perm(grant), model.Perm(deny)
		a := get(ch)
		a.Entries = append(a.Entries, e)
		out[ch] = a
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	type gref struct {
		ch  model.ChannelID
		idx int
	}
	groups := map[int64]gref{}
	rows, err = tx.QueryContext(ctx, `SELECT id, channel_id, name, inherit, inheritable FROM groups ORDER BY channel_id, position`)
	if err != nil {
		return nil, s.mapErr(err)
	}
	for rows.Next() {
		var gid int64
		var ch model.ChannelID
		var g model.Group
		if err := rows.Scan(&gid, &ch, &g.Name, &g.Inherit, &g.Inheritable); err != nil {
			rows.Close()
			return nil, err
		}
		a := get(ch)
		a.Groups = append(a.Groups, g)
		out[ch] = a
		groups[gid] = gref{ch, len(a.Groups) - 1}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	rows, err = tx.QueryContext(ctx, `SELECT group_id, user_id, member FROM group_members ORDER BY group_id, member DESC, position`)
	if err != nil {
		return nil, s.mapErr(err)
	}
	defer rows.Close()
	for rows.Next() {
		var gid int64
		var uid model.UserID
		var add bool
		if err := rows.Scan(&gid, &uid, &add); err != nil {
			return nil, err
		}
		ref, ok := groups[gid]
		if !ok {
			continue
		}
		g := &out[ref.ch].Groups[ref.idx]
		if add {
			g.Add = append(g.Add, uid)
		} else {
			g.Remove = append(g.Remove, uid)
		}
	}
	return out, s.mapErr(rows.Err())
}

func setACL(ctx context.Context, tx *sql.Tx, ch model.ChannelID, acl model.ChannelACL) error {
	res, err := tx.ExecContext(ctx, `UPDATE channels SET inherit_acl=? WHERE id=?`, b2i(acl.InheritACL), ch)
	if err := affected(res, err); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM acls WHERE channel_id=?`, ch); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM groups WHERE channel_id=?`, ch); err != nil {
		return err
	}
	for i, e := range acl.Entries {
		var uid, grp any
		if e.HasUser {
			uid = int64(e.UserID)
		} else {
			grp = e.Group
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO acls(channel_id, priority, apply_here, apply_subs, user_id, group_name, grant_mask, deny_mask)
			VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
			ch, i, b2i(e.ApplyHere), b2i(e.ApplySubs), uid, grp, int64(e.Grant), int64(e.Deny)); err != nil {
			return err
		}
	}
	for i, g := range acl.Groups {
		res, err := tx.ExecContext(ctx, `INSERT INTO groups(channel_id, position, name, inherit, inheritable) VALUES(?, ?, ?, ?, ?)`,
			ch, i, g.Name, b2i(g.Inherit), b2i(g.Inheritable))
		if err != nil {
			return err
		}
		gid, err := res.LastInsertId()
		if err != nil {
			return err
		}
		for member, ids := range [][]model.UserID{g.Remove, g.Add} {
			for j, uid := range ids {
				if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO group_members(group_id, user_id, member, position) VALUES(?, ?, ?, ?)`,
					gid, uid, member, j); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// SetACL implements store.Store. Duplicate group names are ErrConflict;
// duplicate members within one list are collapsed.
func (s *Store) SetACL(ctx context.Context, ch model.ChannelID, acl model.ChannelACL) error {
	return s.tx(ctx, func(tx *sql.Tx) error { return setACL(ctx, tx, ch, acl) })
}

// --- users & keys ---

const userCols = `id, name, comment, comment_hash, avatar_hash, created, last_seen, last_channel, last_used`

type scanner interface{ Scan(...any) error }

func scanUser(sc scanner) (model.RegisteredUser, error) {
	var u model.RegisteredUser
	var ch, ah []byte
	var created, seen, used int64
	if err := sc.Scan(&u.ID, &u.Name, &u.Comment, &ch, &ah, &created, &seen, &u.LastChannel, &used); err != nil {
		return u, err
	}
	u.CommentHash, u.AvatarHash = toHash(ch), toHash(ah)
	u.Created, u.LastSeen, u.LastUsed = fromNS(created), fromNS(seen), fromNS(used)
	return u, nil
}

// CreateUser implements store.Store.
func (s *Store) CreateUser(ctx context.Context, u model.RegisteredUser, key model.UserKey) (model.UserID, error) {
	var id model.UserID
	if u.LastUsed.IsZero() {
		u.LastUsed = u.Created
	}
	err := s.tx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `INSERT INTO users(name, name_fold, comment, comment_hash, avatar_hash, created, last_seen, last_channel, last_used)
			VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			u.Name, store.FoldName(u.Name), u.Comment, hashArg(u.CommentHash), hashArg(u.AvatarHash), ns(u.Created), ns(u.LastSeen), u.LastChannel, ns(u.LastUsed))
		if err != nil {
			return err
		}
		n, err := res.LastInsertId()
		if err != nil {
			return err
		}
		id = model.UserID(n)
		key.UserID = id
		return insertKey(ctx, tx, key)
	})
	if err != nil {
		return 0, err
	}
	return id, nil
}

func insertKey(ctx context.Context, tx *sql.Tx, k model.UserKey) error {
	_, err := tx.ExecContext(ctx, `INSERT INTO user_keys(fingerprint, user_id, spki, added, last_used) VALUES(?, ?, ?, ?, ?)`,
		string(store.NormFingerprint(k.Fingerprint)), k.UserID, k.SPKI, ns(k.Added), ns(k.LastUsed))
	return err
}

// User implements store.Store.
func (s *Store) User(ctx context.Context, id model.UserID) (model.RegisteredUser, error) {
	r, err := s.reader()
	if err != nil {
		return model.RegisteredUser{}, err
	}
	u, err := scanUser(r.QueryRowContext(ctx, `SELECT `+userCols+` FROM users WHERE id=?`, id))
	return u, s.mapErr(err)
}

// UserByName implements store.Store.
func (s *Store) UserByName(ctx context.Context, name string) (model.RegisteredUser, error) {
	r, err := s.reader()
	if err != nil {
		return model.RegisteredUser{}, err
	}
	u, err := scanUser(r.QueryRowContext(ctx, `SELECT `+userCols+` FROM users WHERE name_fold=?`, store.FoldName(name)))
	return u, s.mapErr(err)
}

// Users implements store.Store.
func (s *Store) Users(ctx context.Context) ([]model.RegisteredUser, error) {
	r, err := s.reader()
	if err != nil {
		return nil, err
	}
	rows, err := r.QueryContext(ctx, `SELECT `+userCols+` FROM users ORDER BY id`)
	if err != nil {
		return nil, s.mapErr(err)
	}
	defer rows.Close()
	var out []model.RegisteredUser
	for rows.Next() {
		u, err := scanUser(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, s.mapErr(rows.Err())
}

// UserCount implements store.Store.
func (s *Store) UserCount(ctx context.Context) (int, error) {
	r, err := s.reader()
	if err != nil {
		return 0, err
	}
	var n int
	err = r.QueryRowContext(ctx, `SELECT COUNT(*) FROM users`).Scan(&n)
	return n, s.mapErr(err)
}

// UpdateUser implements store.Store. Created and LastUsed are kept.
func (s *Store) UpdateUser(ctx context.Context, u model.RegisteredUser) error {
	return s.tx(ctx, func(tx *sql.Tx) error {
		return affected(tx.ExecContext(ctx, `UPDATE users SET name=?, name_fold=?, comment=?, comment_hash=?, avatar_hash=?,
			last_seen=?, last_channel=? WHERE id=?`,
			u.Name, store.FoldName(u.Name), u.Comment, hashArg(u.CommentHash), hashArg(u.AvatarHash), ns(u.LastSeen), u.LastChannel, u.ID))
	})
}

// DeleteUser implements store.Store.
func (s *Store) DeleteUser(ctx context.Context, id model.UserID) error {
	return s.tx(ctx, func(tx *sql.Tx) error {
		if err := affected(tx.ExecContext(ctx, `DELETE FROM users WHERE id=?`, id)); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM acls WHERE user_id=?`, id); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `DELETE FROM group_members WHERE user_id=?`, id)
		return err
	})
}

// TouchUsers implements store.Store.
func (s *Store) TouchUsers(ctx context.Context, seen []model.UserSeen) error {
	if len(seen) == 0 {
		return nil
	}
	return s.tx(ctx, func(tx *sql.Tx) error {
		st, err := tx.PrepareContext(ctx, `UPDATE users SET last_seen=?1, last_channel=?2, last_used=MAX(last_used, ?1) WHERE id=?3`)
		if err != nil {
			return err
		}
		defer st.Close()
		for _, t := range seen {
			if _, err := st.ExecContext(ctx, ns(t.LastSeen), t.LastChannel, t.UserID); err != nil {
				return err
			}
		}
		return nil
	})
}

// AddKey implements store.Store.
func (s *Store) AddKey(ctx context.Context, k model.UserKey) error {
	return s.tx(ctx, func(tx *sql.Tx) error {
		var one int
		if err := tx.QueryRowContext(ctx, `SELECT 1 FROM users WHERE id=?`, k.UserID).Scan(&one); err != nil {
			return err
		}
		return insertKey(ctx, tx, k)
	})
}

func scanKey(sc scanner) (model.UserKey, error) {
	var k model.UserKey
	var fp string
	var added, used int64
	if err := sc.Scan(&fp, &k.UserID, &k.SPKI, &added, &used); err != nil {
		return k, err
	}
	k.Fingerprint, k.Added, k.LastUsed = model.Fingerprint(fp), fromNS(added), fromNS(used)
	return k, nil
}

// KeyByFingerprint implements store.Store.
func (s *Store) KeyByFingerprint(ctx context.Context, fp model.Fingerprint) (model.UserKey, error) {
	r, err := s.reader()
	if err != nil {
		return model.UserKey{}, err
	}
	k, err := scanKey(r.QueryRowContext(ctx, `SELECT fingerprint, user_id, spki, added, last_used FROM user_keys WHERE fingerprint=?`,
		string(store.NormFingerprint(fp))))
	return k, s.mapErr(err)
}

// UserKeys implements store.Store.
func (s *Store) UserKeys(ctx context.Context, id model.UserID) ([]model.UserKey, error) {
	r, err := s.reader()
	if err != nil {
		return nil, err
	}
	rows, err := r.QueryContext(ctx, `SELECT fingerprint, user_id, spki, added, last_used FROM user_keys WHERE user_id=? ORDER BY fingerprint`, id)
	if err != nil {
		return nil, s.mapErr(err)
	}
	defer rows.Close()
	var out []model.UserKey
	for rows.Next() {
		k, err := scanKey(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, k)
	}
	return out, s.mapErr(rows.Err())
}

// RemoveKey implements store.Store.
func (s *Store) RemoveKey(ctx context.Context, fp model.Fingerprint) error {
	fp = store.NormFingerprint(fp)
	return s.tx(ctx, func(tx *sql.Tx) error {
		var uid model.UserID
		if err := tx.QueryRowContext(ctx, `SELECT user_id FROM user_keys WHERE fingerprint=?`, string(fp)).Scan(&uid); err != nil {
			return err
		}
		var n int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM user_keys WHERE user_id=?`, uid).Scan(&n); err != nil {
			return err
		}
		if n <= 1 {
			return store.ErrConflict
		}
		_, err := tx.ExecContext(ctx, `DELETE FROM user_keys WHERE fingerprint=?`, string(fp))
		return err
	})
}

// --- bans ---

// Bans implements store.Store.
func (s *Store) Bans(ctx context.Context) ([]model.Ban, error) {
	r, err := s.reader()
	if err != nil {
		return nil, err
	}
	rows, err := r.QueryContext(ctx, `SELECT address, fingerprint, name, reason, start, duration, banned_by FROM bans ORDER BY id`)
	if err != nil {
		return nil, s.mapErr(err)
	}
	defer rows.Close()
	var out []model.Ban
	for rows.Next() {
		var b model.Ban
		var addr, fp string
		var start, dur int64
		if err := rows.Scan(&addr, &fp, &b.Name, &b.Reason, &start, &dur, &b.BannedBy); err != nil {
			return nil, err
		}
		if addr != "" {
			p, err := netip.ParsePrefix(addr)
			if err != nil {
				return nil, fmt.Errorf("sqlite: ban address %q: %w", addr, err)
			}
			b.Address = p
		}
		b.Fingerprint, b.Start, b.Duration = model.Fingerprint(fp), fromNS(start), time.Duration(dur)
		out = append(out, b)
	}
	return out, s.mapErr(rows.Err())
}

// SetBans implements store.Store.
func (s *Store) SetBans(ctx context.Context, bans []model.Ban) error {
	return s.tx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `DELETE FROM bans`); err != nil {
			return err
		}
		for _, b := range bans {
			addr := ""
			if b.Address.IsValid() {
				addr = b.Address.String()
			}
			var expires any
			if b.Duration > 0 {
				expires = b.Start.Add(b.Duration).UnixNano()
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO bans(address, fingerprint, name, reason, start, duration, expires, banned_by)
				VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
				addr, string(b.Fingerprint), b.Name, b.Reason, ns(b.Start), int64(b.Duration), expires, b.BannedBy); err != nil {
				return err
			}
		}
		return nil
	})
}

// PruneExpiredBans implements store.BanPruner.
func (s *Store) PruneExpiredBans(ctx context.Context, now time.Time) (int, error) {
	var n int64
	err := s.tx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `DELETE FROM bans WHERE expires IS NOT NULL AND expires <= ?`, now.UnixNano())
		if err != nil {
			return err
		}
		n, err = res.RowsAffected()
		return err
	})
	return int(n), err
}

// --- blobs ---

// PutBlob implements store.Store.
func (s *Store) PutBlob(ctx context.Context, b model.Blob) error {
	now := s.now()
	created := b.Created
	if created.IsZero() {
		created = now
	}
	if b.Data == nil {
		b.Data = []byte{}
	}
	return s.tx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO blobs(hash, mime, size, data, created, last_used) VALUES(?, ?, ?, ?, ?, ?)
			ON CONFLICT(hash) DO UPDATE SET last_used=max(last_used, ?), pending_until=0`,
			b.Hash[:], b.Mime, len(b.Data), b.Data, ns(created), ns(created), now.UnixNano())
		return err
	})
}

func prunePendingBlobs(ctx context.Context, tx *sql.Tx, now time.Time) (int, error) {
	result, err := tx.ExecContext(ctx, `DELETE FROM blobs WHERE pending_until > 0 AND pending_until <= ?`, ns(now))
	if err != nil {
		return 0, err
	}
	n, err := result.RowsAffected()
	return int(n), err
}

func (s *Store) PrunePendingBlobs(ctx context.Context, now time.Time) (int, error) {
	var n int
	err := s.tx(ctx, func(tx *sql.Tx) error {
		var err error
		n, err = prunePendingBlobs(ctx, tx, now)
		return err
	})
	return n, err
}

func (s *Store) PutBlobUpload(ctx context.Context, b model.Blob, limits store.BlobUploadLimits) (bool, error) {
	var fresh bool
	var refused error
	err := s.tx(ctx, func(tx *sql.Tx) error {
		if _, err := prunePendingBlobs(ctx, tx, limits.Now); err != nil {
			return err
		}
		updated, err := tx.ExecContext(ctx, `UPDATE blobs
			SET last_used=max(last_used, ?), pending_until=CASE WHEN pending_until > 0 THEN max(pending_until, ?) ELSE 0 END
			WHERE hash=?`, ns(limits.Now), ns(limits.Expires), b.Hash[:])
		if err != nil {
			return err
		}
		switch n, err := updated.RowsAffected(); {
		case err != nil:
			return err
		case n > 0:
			return nil
		}
		size := uint64(len(b.Data))
		if limits.MaxBytes > 0 {
			var total uint64
			if err := tx.QueryRowContext(ctx, `SELECT coalesce(sum(size), 0) FROM blobs`).Scan(&total); err != nil {
				return err
			}
			if total+size > limits.MaxBytes {
				refused = store.ErrBlobStoreFull
				return nil
			}
			if limits.ReserveBytes > 0 && total+size > limits.MaxBytes-min(limits.MaxBytes, limits.ReserveBytes) {
				refused = store.ErrPendingBlobsFull
				return nil
			}
		}
		if limits.PendingBytes > 0 || limits.PendingCount > 0 {
			var pending uint64
			var count int
			if err := tx.QueryRowContext(ctx, `SELECT coalesce(sum(size), 0), count(*) FROM blobs WHERE pending_until > 0`).Scan(&pending, &count); err != nil {
				return err
			}
			if limits.PendingBytes > 0 && pending+size > limits.PendingBytes ||
				limits.PendingCount > 0 && count >= limits.PendingCount {
				refused = store.ErrPendingBlobsFull
				return nil // commit the pruning even when capacity is still exhausted
			}
		}
		if b.Created.IsZero() {
			b.Created = limits.Now
		}
		if b.Data == nil {
			b.Data = []byte{}
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO blobs(hash, mime, size, data, created, last_used, pending_until)
			VALUES(?, ?, ?, ?, ?, ?, ?)`, b.Hash[:], b.Mime, size, b.Data, ns(b.Created), ns(b.Created), ns(limits.Expires))
		fresh = err == nil
		return err
	})
	if err != nil {
		return false, err
	}
	return fresh, refused
}

func (s *Store) UseBlobs(ctx context.Context, hashes []model.Hash, now time.Time, publish bool) error {
	unique := make(map[model.Hash]struct{}, len(hashes))
	for _, h := range hashes {
		unique[h] = struct{}{}
	}
	args := make([]any, 0, len(unique))
	for hash := range unique {
		args = append(args, hash[:])
	}
	return s.tx(ctx, func(tx *sql.Tx) error {
		for len(args) > 0 {
			chunk := args[:min(len(args), inChunk)]
			args = args[len(chunk):]
			where := ` WHERE (pending_until = 0 OR pending_until > ?) AND hash IN (` + placeholders(len(chunk)) + `)`
			var n int64
			if publish {
				result, err := tx.ExecContext(ctx, `UPDATE blobs SET pending_until=0, last_used=max(last_used, ?)`+where,
					append([]any{ns(now), ns(now)}, chunk...)...)
				if err != nil {
					return err
				}
				n, err = result.RowsAffected()
				if err != nil {
					return err
				}
			} else if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM blobs`+where,
				append([]any{ns(now)}, chunk...)...).Scan(&n); err != nil {
				return err
			}
			if n != int64(len(chunk)) {
				return store.ErrNotFound
			}
		}
		return nil
	})
}

// GetBlob implements store.Store. Safe to call from any goroutine; it
// refreshes LastUsed when older than store.BlobTouchInterval.
func (s *Store) GetBlob(ctx context.Context, h model.Hash) (model.Blob, error) {
	r, err := s.reader()
	if err != nil {
		return model.Blob{}, err
	}
	b := model.Blob{Hash: h}
	var created, used, pending int64
	now := s.now()
	err = r.QueryRowContext(ctx, `SELECT mime, data, created, last_used, pending_until FROM blobs
		WHERE hash=? AND (pending_until = 0 OR pending_until > ?)`, h[:], ns(now)).
		Scan(&b.Mime, &b.Data, &created, &used, &pending)
	if err != nil {
		return model.Blob{}, s.mapErr(err)
	}
	if b.Data == nil {
		b.Data = []byte{}
	}
	b.Created = fromNS(created)
	if pending == 0 && now.Sub(fromNS(used)) > store.BlobTouchInterval {
		// Best effort: a failed touch must not fail the fetch.
		_ = s.tx(ctx, func(tx *sql.Tx) error {
			_, err := tx.ExecContext(ctx, `UPDATE blobs SET last_used=max(last_used, ?) WHERE hash=?`, now.UnixNano(), h[:])
			return err
		})
	}
	return b, nil
}

// BlobInfo implements store.Store, ordered by hash.
func (s *Store) BlobInfo(ctx context.Context) ([]store.BlobMeta, error) {
	r, err := s.reader()
	if err != nil {
		return nil, err
	}
	rows, err := r.QueryContext(ctx, `SELECT hash, mime, size, created, last_used, pending_until FROM blobs ORDER BY hash`)
	if err != nil {
		return nil, s.mapErr(err)
	}
	defer rows.Close()
	var out []store.BlobMeta
	for rows.Next() {
		var m store.BlobMeta
		var h []byte
		var created, used, pending int64
		if err := rows.Scan(&h, &m.Mime, &m.Size, &created, &used, &pending); err != nil {
			return nil, err
		}
		m.Hash, m.Created, m.LastUsed = toHash(h), fromNS(created), fromNS(used)
		m.PendingUntil = fromNS(pending)
		out = append(out, m)
	}
	return out, s.mapErr(rows.Err())
}

// DeleteBlob implements store.Store (idempotent).
func (s *Store) DeleteBlob(ctx context.Context, h model.Hash) error {
	return s.tx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `DELETE FROM blobs WHERE hash=?`, h[:])
		return err
	})
}

func (s *Store) DeletePendingBlob(ctx context.Context, h model.Hash) error {
	return s.tx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `DELETE FROM blobs WHERE hash=? AND pending_until > 0`, h[:])
		return err
	})
}

func (s *Store) DeleteUnusedBlob(ctx context.Context, h model.Hash, cutoff time.Time) (bool, error) {
	var deleted bool
	err := s.tx(ctx, func(tx *sql.Tx) error {
		result, err := tx.ExecContext(ctx, `DELETE FROM blobs WHERE hash=? AND pending_until=0 AND max(created,last_used) <= ?`, h[:], ns(cutoff))
		if err != nil {
			return err
		}
		n, err := result.RowsAffected()
		deleted = n > 0
		return err
	})
	return deleted, err
}

// --- batched lookups ---

// inChunk bounds the parameters of one IN (...) query.
const inChunk = 500

// placeholders returns "?,?,...,?" with n marks.
func placeholders(n int) string {
	return strings.TrimSuffix(strings.Repeat("?,", n), ",")
}

// queryUsersIn runs SELECT userCols FROM users WHERE col IN (args) in
// chunks and returns the rows ordered by id.
func (s *Store) queryUsersIn(ctx context.Context, col string, args []any) ([]model.RegisteredUser, error) {
	r, err := s.reader()
	if err != nil {
		return nil, err
	}
	seen := map[model.UserID]bool{}
	var out []model.RegisteredUser
	for len(args) > 0 {
		chunk := args[:min(len(args), inChunk)]
		args = args[len(chunk):]
		rows, err := r.QueryContext(ctx, `SELECT `+userCols+` FROM users WHERE `+col+` IN (`+placeholders(len(chunk))+`)`, chunk...)
		if err != nil {
			return nil, s.mapErr(err)
		}
		for rows.Next() {
			u, err := scanUser(rows)
			if err != nil {
				rows.Close()
				return nil, err
			}
			if !seen[u.ID] {
				seen[u.ID] = true
				out = append(out, u)
			}
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, s.mapErr(err)
		}
	}
	slices.SortFunc(out, func(a, b model.RegisteredUser) int { return int(a.ID) - int(b.ID) })
	return out, nil
}

// UsersByIDs implements store.Store.
func (s *Store) UsersByIDs(ctx context.Context, ids []model.UserID) ([]model.RegisteredUser, error) {
	args := make([]any, len(ids))
	for i, id := range ids {
		args[i] = int64(id)
	}
	return s.queryUsersIn(ctx, "id", args)
}

// UsersByNames implements store.Store.
func (s *Store) UsersByNames(ctx context.Context, names []string) ([]model.RegisteredUser, error) {
	args := make([]any, len(names))
	for i, n := range names {
		args[i] = store.FoldName(n)
	}
	return s.queryUsersIn(ctx, "name_fold", args)
}

// KeyCounts implements store.Store.
func (s *Store) KeyCounts(ctx context.Context) (map[model.UserID]int, error) {
	r, err := s.reader()
	if err != nil {
		return nil, err
	}
	rows, err := r.QueryContext(ctx, `SELECT user_id, count(*) FROM user_keys GROUP BY user_id`)
	if err != nil {
		return nil, s.mapErr(err)
	}
	defer rows.Close()
	out := map[model.UserID]int{}
	for rows.Next() {
		var id model.UserID
		var n int
		if err := rows.Scan(&id, &n); err != nil {
			return nil, err
		}
		out[id] = n
	}
	return out, s.mapErr(rows.Err())
}

// HasBlobs implements store.Store.
func (s *Store) HasBlobs(ctx context.Context, hashes []model.Hash) (map[model.Hash]bool, error) {
	r, err := s.reader()
	if err != nil {
		return nil, err
	}
	out := map[model.Hash]bool{}
	for len(hashes) > 0 {
		chunk := hashes[:min(len(hashes), inChunk)]
		hashes = hashes[len(chunk):]
		args := make([]any, len(chunk))
		for i := range chunk {
			args[i] = chunk[i][:]
		}
		rows, err := r.QueryContext(ctx, `SELECT hash FROM blobs WHERE hash IN (`+placeholders(len(chunk))+`)`, args...)
		if err != nil {
			return nil, s.mapErr(err)
		}
		for rows.Next() {
			var h []byte
			if err := rows.Scan(&h); err != nil {
				rows.Close()
				return nil, err
			}
			out[toHash(h)] = true
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, s.mapErr(err)
		}
	}
	return out, nil
}

// BlobBytes implements store.Store.
func (s *Store) BlobBytes(ctx context.Context) (int64, error) {
	r, err := s.reader()
	if err != nil {
		return 0, err
	}
	var n int64
	err = r.QueryRowContext(ctx, `SELECT coalesce(sum(size), 0) FROM blobs`).Scan(&n)
	return n, s.mapErr(err)
}
