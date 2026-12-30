//! The persistence layer: `<data-dir>/neo.db`, the same SQLite file the Go
//! server writes (reference: `server/internal/store` and
//! `server/internal/store/sqlite`).
//!
//! The schema is the Go server's, byte for byte: the numbered migrations in
//! `migrations/` are copies of `server/internal/store/sqlite/migrations/`,
//! applied in order and tracked by `meta.schema_version`, so a data directory
//! written by any Go release opens here, is upgraded in place, and stays
//! readable by the rest of the port. Times are Unix nanoseconds (0 = unset),
//! hashes are 32-byte BLOBs (NULL = none), permission masks are plain
//! integers.
//!
//! Where Rust differs from Go on purpose (names, ban addresses, value ranges,
//! non-UTF-8 text) is listed in `docs/rust-port/storage.md`.
//!
//! Concurrency, as in Go: writes go through one connection that takes the
//! write lock up front (`BEGIN IMMEDIATE`), reads use a separate read-only
//! connection, so readers do not wait for the writer (WAL).

use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::types::Value;
use rusqlite::{
    Connection, ErrorCode, OpenFlags, OptionalExtension, Transaction, TransactionBehavior, params,
    params_from_iter,
};

/// The database file inside `-data-dir`.
pub const FILE_NAME: &str = "neo.db";

/// Well-known meta keys.
pub const META_SERVER_ID: &str = "server_id";
pub const META_ADMIN_TOKEN_HASH: &str = "admin_token_sha256";
pub const META_SCHEMA_VERSION: &str = "schema_version";

/// The root channel's id and name in a fresh store.
pub const ROOT_CHANNEL: i64 = 0;
pub const ROOT_NAME: &str = "Root";
pub const ADMIN_GROUP: &str = "admin";

/// Permission bits the default root ACL uses (murmur's values).
pub const PERM_WRITE: i64 = 0x1;
pub const PERM_MAKE_TEMP_CHANNEL: i64 = 0x400;
pub const PERM_SELF_REGISTER: i64 = 0x8_0000;

/// How stale a blob's last use must be before a read refreshes it.
pub const BLOB_TOUCH_INTERVAL_NS: i64 = 60 * 1_000_000_000;

/// Parameters of one IN (...) query, as in Go.
const IN_CHUNK: usize = 500;

pub type ChannelId = i64;
pub type UserId = i64;
/// A SHA-256 content hash; all zero means none.
pub type Hash = [u8; 32];

const MIGRATIONS: [(&str, &str); 7] = [
    ("0001_init.sql", include_str!("../migrations/0001_init.sql")),
    (
        "0002_classic_identities.sql",
        include_str!("../migrations/0002_classic_identities.sql"),
    ),
    (
        "0003_ban_banned_by.sql",
        include_str!("../migrations/0003_ban_banned_by.sql"),
    ),
    (
        "0004_guest_avatars.sql",
        include_str!("../migrations/0004_guest_avatars.sql"),
    ),
    (
        "0005_guest_avatar_last_used.sql",
        include_str!("../migrations/0005_guest_avatar_last_used.sql"),
    ),
    (
        "0006_user_last_used.sql",
        include_str!("../migrations/0006_user_last_used.sql"),
    ),
    (
        "0007_blob_pending.sql",
        include_str!("../migrations/0007_blob_pending.sql"),
    ),
];

/// The schema version this build migrates to.
pub fn latest_schema_version() -> i64 {
    MIGRATIONS.len() as i64
}

/// Store errors; the first five are the Go contract's sentinels.
#[derive(Debug)]
pub enum StoreError {
    NotFound,
    Conflict,
    Closed,
    BlobStoreFull,
    PendingBlobsFull,
    /// The database is newer than this server (a downgrade is refused).
    NewerSchema {
        found: i64,
        supported: i64,
    },
    /// A ban address that is not a prefix in `netip.ParsePrefix`'s syntax
    /// ("203.0.113.0/24", "2001:db8::/32"); Go has no way to hold one.
    InvalidAddress(String),
    /// A value outside what the Go types hold (ids and `max_users` are
    /// uint32, `position` is int32): Go could not read the row back.
    OutOfRange(String),
    Sqlite(rusqlite::Error),
    Other(String),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoreError::NotFound => write!(f, "store: not found"),
            StoreError::Conflict => write!(f, "store: conflict"),
            StoreError::Closed => write!(f, "store: closed"),
            StoreError::BlobStoreFull => write!(f, "store: blob storage full"),
            StoreError::PendingBlobsFull => write!(f, "store: pending blob storage full"),
            StoreError::NewerSchema { found, supported } => write!(
                f,
                "database schema version {found} is newer than this server's ({supported})"
            ),
            StoreError::InvalidAddress(a) => write!(f, "store: ban address {a:?} is not a prefix"),
            StoreError::OutOfRange(what) => write!(f, "store: {what} out of range"),
            StoreError::Sqlite(e) => write!(f, "sqlite: {e}"),
            StoreError::Other(s) => write!(f, "{s}"),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        match &e {
            rusqlite::Error::QueryReturnedNoRows => StoreError::NotFound,
            rusqlite::Error::SqliteFailure(f, _)
                if f.code == ErrorCode::ConstraintViolation
                    && matches!(
                        f.extended_code,
                        rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
                            | rusqlite::ffi::SQLITE_CONSTRAINT_PRIMARYKEY
                    ) =>
            {
                StoreError::Conflict
            }
            _ => StoreError::Sqlite(e),
        }
    }
}

pub type Result<T> = std::result::Result<T, StoreError>;

// --- domain types (plain data, as in server/internal/model) ---

#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Channel {
    pub id: ChannelId,
    pub parent: ChannelId,
    pub name: String,
    pub description: String,
    pub description_hash: Hash,
    pub position: i64,
    pub max_users: i64,
    pub inherit_acl: bool,
    /// Temporary channels are never stored.
    pub temporary: bool,
}

/// A link, normalised so that `a < b`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ChannelLink {
    pub a: ChannelId,
    pub b: ChannelId,
}

impl ChannelLink {
    pub fn normalize(self) -> Self {
        if self.a > self.b {
            ChannelLink {
                a: self.b,
                b: self.a,
            }
        } else {
            self
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct AclEntry {
    pub apply_here: bool,
    pub apply_subs: bool,
    /// Set when the entry names a user; otherwise `group` applies.
    pub user_id: Option<UserId>,
    pub group: String,
    pub grant: i64,
    pub deny: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Group {
    pub name: String,
    pub inherit: bool,
    pub inheritable: bool,
    pub add: Vec<UserId>,
    pub remove: Vec<UserId>,
}

#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct ChannelAcl {
    pub inherit_acl: bool,
    pub entries: Vec<AclEntry>,
    pub groups: Vec<Group>,
}

#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct RegisteredUser {
    pub id: UserId,
    pub name: String,
    pub comment: String,
    pub comment_hash: Hash,
    pub avatar_hash: Hash,
    pub created: i64,
    pub last_seen: i64,
    pub last_channel: ChannelId,
    pub last_used: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct UserKey {
    pub fingerprint: String,
    pub user_id: UserId,
    pub spki: Vec<u8>,
    pub added: i64,
    pub last_used: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UserSeen {
    pub user_id: UserId,
    pub last_seen: i64,
    pub last_channel: ChannelId,
}

/// A ban. `address` is the prefix in `netip.Prefix` text form
/// ("203.0.113.0/24"; see `canonical_ban_address`), empty for none;
/// `duration` is nanoseconds, 0 = permanent.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Ban {
    pub address: String,
    pub fingerprint: String,
    pub name: String,
    pub reason: String,
    pub start: i64,
    pub duration: i64,
    pub banned_by: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Blob {
    pub hash: Hash,
    pub mime: String,
    pub data: Vec<u8>,
    pub created: i64,
}

/// A stored blob without its content.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BlobMeta {
    pub hash: Hash,
    pub mime: String,
    pub size: i64,
    pub created: i64,
    pub last_used: i64,
    pub pending_until: i64,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct BlobUploadLimits {
    pub now: i64,
    pub expires: i64,
    /// Total stored bytes, zero for unlimited.
    pub max_bytes: u64,
    /// Space reserved for immediately applied uploads.
    pub reserve_bytes: u64,
    /// Pending subset, zero for unlimited.
    pub pending_bytes: u64,
    pub pending_count: i64,
}

// --- helpers shared with the Go store ---

/// The case-insensitive uniqueness key of a registered name (Go: `FoldName`).
///
/// Go folds rune by rune with the simple case mappings (`ToLower(ToUpper(s))`),
/// so "ß" stays "ß". Rust's string methods use the full mappings ("ß" becomes
/// "SS"), which would fold names to keys the Go server never stored; so this
/// maps one char at a time and keeps a char whose mapping is not a single char.
pub fn fold_name(name: &str) -> String {
    fn single(mut it: impl Iterator<Item = char>, orig: char) -> char {
        match (it.next(), it.next()) {
            (Some(c), None) => c,
            _ => orig,
        }
    }
    name.chars()
        .map(|c| single(c.to_uppercase(), c))
        .map(|c| {
            if c == '\u{130}' {
                // Go's simple lower-case mapping of "İ" is a plain "i".
                'i'
            } else {
                single(c.to_lowercase(), c)
            }
        })
        .collect()
}

/// Lower case of one char with Go's simple mapping (`unicode.ToLower`): a
/// char whose full mapping is longer ("İ" gives "i̇") maps to its simple one.
fn simple_lower(c: char) -> char {
    if c == '\u{130}' {
        return 'i';
    }
    let mut it = c.to_lowercase();
    match (it.next(), it.next()) {
        (Some(l), None) => l,
        _ => c,
    }
}

/// A fingerprint's stored form (Go: `NormFingerprint`, `strings.ToLower`):
/// per char, with no context rules, unlike `str::to_lowercase` (final sigma).
pub fn norm_fp(fp: &str) -> String {
    fp.chars().map(simple_lower).collect()
}

/// A ban address as Go stores and returns it: what `netip.ParsePrefix`
/// accepts, in `Prefix.String()` form (lower-case, compressed IPv6, host bits
/// kept). `None` when `s` is not a prefix, and for the empty string, which
/// means "no address". There is no zone, no bare address, no bits with a sign
/// or a leading zero, and no more bits than the address has.
pub fn canonical_ban_address(s: &str) -> Option<String> {
    use std::net::IpAddr;
    let (ip, bits) = s.rsplit_once('/')?;
    let ok = !bits.is_empty()
        && bits.bytes().all(|b| b.is_ascii_digit())
        && (bits.len() == 1 || !bits.starts_with('0'));
    if !ok {
        return None;
    }
    let bits: u32 = bits.parse().ok()?;
    let ip: IpAddr = ip.parse().ok()?;
    let max = if ip.is_ipv4() { 32 } else { 128 };
    (bits <= max).then(|| format!("{ip}/{bits}"))
}

/// Text as Go reads it from a TEXT column: any bytes are accepted. Rust's
/// `String` must be UTF-8, so invalid bytes read as U+FFFD, which is also
/// what Go's `FoldName` sees in them.
fn text(r: &rusqlite::Row, i: usize) -> rusqlite::Result<String> {
    Ok(String::from_utf8_lossy(r.get_ref(i)?.as_bytes()?).into_owned())
}

fn u32_range(v: i64, what: &str) -> Result<()> {
    u32::try_from(v)
        .map(|_| ())
        .map_err(|_| StoreError::OutOfRange(format!("{what} {v}")))
}

/// A fresh random 16-byte server id, hex encoded.
pub fn new_server_id() -> String {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).expect("system randomness");
    hex(&b)
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// What a fresh store holds for the root channel: murmur's ServerDB defaults.
pub fn default_root_acl() -> ChannelAcl {
    ChannelAcl {
        inherit_acl: true,
        entries: vec![
            AclEntry {
                apply_here: true,
                apply_subs: true,
                group: ADMIN_GROUP.into(),
                grant: PERM_WRITE,
                ..Default::default()
            },
            AclEntry {
                apply_here: true,
                apply_subs: true,
                group: "auth".into(),
                grant: PERM_MAKE_TEMP_CHANNEL,
                ..Default::default()
            },
            AclEntry {
                apply_here: true,
                apply_subs: false,
                group: "all".into(),
                grant: PERM_SELF_REGISTER,
                ..Default::default()
            },
        ],
        groups: vec![Group {
            name: ADMIN_GROUP.into(),
            inherit: true,
            inheritable: true,
            ..Default::default()
        }],
    }
}

pub fn default_root() -> Channel {
    Channel {
        id: ROOT_CHANNEL,
        name: ROOT_NAME.into(),
        inherit_acl: true,
        ..Default::default()
    }
}

fn now_ns() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as i64)
        .unwrap_or(0)
}

fn hash_arg(h: &Hash) -> Option<Vec<u8>> {
    if h.iter().all(|b| *b == 0) {
        None
    } else {
        Some(h.to_vec())
    }
}

fn to_hash(b: Option<Vec<u8>>) -> Hash {
    let mut h = [0u8; 32];
    if let Some(b) = b {
        let n = b.len().min(32);
        h[..n].copy_from_slice(&b[..n]);
    }
    h
}

fn placeholders(n: usize) -> String {
    vec!["?"; n].join(",")
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn schema_version_of(c: &Connection) -> Result<i64> {
    let n: i64 = c.query_row(
        "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='meta'",
        [],
        |r| r.get(0),
    )?;
    if n == 0 {
        return Ok(0);
    }
    let v: Option<String> = c
        .query_row(
            "SELECT value FROM meta WHERE key=?",
            [META_SCHEMA_VERSION],
            |r| r.get(0),
        )
        .optional()?;
    match v {
        None => Ok(0),
        Some(v) => v
            .parse()
            .map_err(|_| StoreError::Other(format!("bad schema_version {v:?}"))),
    }
}

/// The SQLite store.
pub struct Store {
    w: Mutex<Option<Connection>>,
    r: Mutex<Option<Connection>>,
    queries: [std::sync::atomic::AtomicU64; Query::COUNT],
}

/// SQL statements of the store that tests count (Go's `countingStore` in
/// `state/security_test.go`): the per-item lookups a request must not make
/// once per item, and the batched ones it makes instead. A batched lookup
/// runs one statement per 500 items ([`Store::queries`] counts each).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Query {
    /// `get_blob`: one blob's content.
    GetBlob,
    /// `use_blobs`: whether blobs exist (and their publication), batched.
    UseBlobs,
    /// `has_blobs`: which blobs exist, batched.
    HasBlobs,
    /// `user`: one account by id.
    User,
    /// `users_by_ids`, batched.
    UsersByIds,
    /// `user_keys`: one account's keys.
    UserKeys,
    /// `key_counts`: every account's number of keys, in one statement.
    KeyCounts,
}

impl Query {
    const COUNT: usize = Query::KeyCounts as usize + 1;
}

impl Store {
    /// Opens `<dir>/neo.db`, creating and migrating it as needed. The path
    /// is joined as Go's `filepath.Join` does, so errors name it the same.
    pub fn open_dir(dir: &Path) -> Result<Store> {
        Store::open(&crate::gopath::join_path(dir, FILE_NAME))
    }

    /// Opens (creating and migrating if needed) the database at `path`.
    pub fn open(path: &Path) -> Result<Store> {
        Store::open_with(path, MIGRATIONS.len())
    }

    /// Like `open`, applying only the first `upto` migrations (tests build an
    /// older database with it).
    pub fn open_with(path: &Path, upto: usize) -> Result<Store> {
        let mut w = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_CREATE
                | OpenFlags::SQLITE_OPEN_URI
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        w.busy_timeout(std::time::Duration::from_millis(10_000))?;
        w.pragma_update(None, "foreign_keys", 1)?;
        w.pragma_update(None, "synchronous", "NORMAL")?;
        // journal_mode returns a row.
        w.query_row("PRAGMA journal_mode=WAL", [], |r| r.get::<_, String>(0))?;
        migrate(&mut w, upto)
            .map_err(|e| StoreError::Other(format!("sqlite: open {}: {e}", path.display())))?;

        let r = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY
                | OpenFlags::SQLITE_OPEN_URI
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        r.busy_timeout(std::time::Duration::from_millis(10_000))?;
        r.pragma_update(None, "foreign_keys", 1)?;
        r.pragma_update(None, "query_only", 1)?;
        Ok(Store {
            w: Mutex::new(Some(w)),
            r: Mutex::new(Some(r)),
            queries: Default::default(),
        })
    }

    /// How many statements of kind `q` this store ran since it was opened
    /// (or since [`Store::reset_queries`]). For tests: a relaxed counter.
    pub fn queries(&self, q: Query) -> u64 {
        self.queries[q as usize].load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Sets every [`Store::queries`] counter back to 0.
    pub fn reset_queries(&self) {
        for c in &self.queries {
            c.store(0, std::sync::atomic::Ordering::Relaxed);
        }
    }

    fn count(&self, q: Query) {
        self.queries[q as usize].fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }

    /// Releases the store; further calls return `Closed`. The WAL is
    /// checkpointed so the main file is self-contained after a clean shutdown.
    pub fn close(&self) -> Result<()> {
        if let Some(r) = lock(&self.r).take() {
            drop(r);
        }
        if let Some(w) = lock(&self.w).take() {
            let _ = w.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
            w.close().map_err(|(_, e)| StoreError::from(e))?;
        }
        Ok(())
    }

    fn read<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let g = lock(&self.r);
        f(g.as_ref().ok_or(StoreError::Closed)?)
    }

    /// One write transaction (BEGIN IMMEDIATE), rolled back on error.
    fn write<T>(&self, f: impl FnOnce(&Transaction) -> Result<T>) -> Result<T> {
        let mut g = lock(&self.w);
        let c = g.as_mut().ok_or(StoreError::Closed)?;
        let tx = Transaction::new(c, TransactionBehavior::Immediate)?;
        let out = f(&tx)?;
        tx.commit()?;
        Ok(out)
    }

    /// The database's migration version.
    pub fn schema_version(&self) -> Result<i64> {
        self.read(schema_version_of)
    }

    // --- meta & config ---

    fn get_kv(&self, table: &str, key: &str) -> Result<String> {
        self.read(|c| {
            Ok(c.query_row(
                &format!("SELECT value FROM {table} WHERE key=?"),
                [key],
                |r| r.get(0),
            )?)
        })
    }

    fn set_kv(&self, table: &str, key: &str, value: &str) -> Result<()> {
        self.write(|tx| {
            tx.execute(
                &format!(
                    "INSERT INTO {table}(key, value) VALUES(?, ?)
                     ON CONFLICT(key) DO UPDATE SET value=excluded.value"
                ),
                params![key, value],
            )?;
            Ok(())
        })
    }

    fn delete_kv(&self, table: &str, key: &str) -> Result<()> {
        self.write(|tx| {
            tx.execute(&format!("DELETE FROM {table} WHERE key=?"), [key])?;
            Ok(())
        })
    }

    pub fn get_meta(&self, key: &str) -> Result<String> {
        self.get_kv("meta", key)
    }
    pub fn set_meta(&self, key: &str, value: &str) -> Result<()> {
        self.set_kv("meta", key, value)
    }
    pub fn delete_meta(&self, key: &str) -> Result<()> {
        self.delete_kv("meta", key)
    }

    pub fn config_values(&self) -> Result<std::collections::BTreeMap<String, String>> {
        self.read(|c| {
            let mut st = c.prepare("SELECT key, value FROM config")?;
            let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
            Ok(rows.collect::<std::result::Result<_, _>>()?)
        })
    }
    pub fn set_config_value(&self, key: &str, value: &str) -> Result<()> {
        self.set_kv("config", key, value)
    }
    pub fn delete_config_value(&self, key: &str) -> Result<()> {
        self.delete_kv("config", key)
    }
    /// Sets every key of `set` and deletes every key of `remove`, atomically.
    pub fn update_config_values(&self, set: &[(&str, &str)], remove: &[&str]) -> Result<()> {
        self.write(|tx| {
            for k in remove {
                tx.execute("DELETE FROM config WHERE key=?", [k])?;
            }
            for (k, v) in set {
                tx.execute(
                    "INSERT INTO config(key, value) VALUES(?, ?)
                     ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    params![k, v],
                )?;
            }
            Ok(())
        })
    }

    // --- classic identities & guest avatars ---

    /// The key kept for a classic certificate hash; stores `fresh` when there
    /// is none yet, atomically.
    pub fn classic_identity(&self, cert_hash: &str, fresh: &[u8]) -> Result<Vec<u8>> {
        self.write(|tx| {
            tx.execute(
                "INSERT INTO classic_identities(cert_hash, key) VALUES(?, ?)
                 ON CONFLICT(cert_hash) DO NOTHING",
                params![cert_hash, fresh],
            )?;
            Ok(tx.query_row(
                "SELECT key FROM classic_identities WHERE cert_hash=?",
                [cert_hash],
                |r| r.get(0),
            )?)
        })
    }

    /// The avatar remembered for a guest's key; all zero when none.
    pub fn guest_avatar(&self, fp: &str) -> Result<Hash> {
        self.read(|c| {
            let h: Option<Vec<u8>> = c
                .query_row(
                    "SELECT avatar_hash FROM guest_avatars WHERE fingerprint=?",
                    [norm_fp(fp)],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(to_hash(h))
        })
    }

    /// Remembers an avatar used at `now`; an all-zero hash forgets it.
    pub fn set_guest_avatar(&self, fp: &str, h: &Hash, now: i64) -> Result<()> {
        let fp = norm_fp(fp);
        self.write(|tx| {
            if hash_arg(h).is_none() {
                tx.execute("DELETE FROM guest_avatars WHERE fingerprint=?", [&fp])?;
            } else {
                tx.execute(
                    "INSERT INTO guest_avatars(fingerprint, avatar_hash, updated, last_used) VALUES(?, ?, ?, ?)
                     ON CONFLICT(fingerprint) DO UPDATE SET avatar_hash=excluded.avatar_hash,
                       updated=excluded.updated, last_used=excluded.last_used",
                    params![fp, h.as_slice(), now, now],
                )?;
            }
            Ok(())
        })
    }

    pub fn touch_guest_avatar(&self, fp: &str, now: i64) -> Result<()> {
        self.write(|tx| {
            tx.execute(
                "UPDATE guest_avatars SET last_used=? WHERE fingerprint=?",
                params![now, norm_fp(fp)],
            )?;
            Ok(())
        })
    }

    pub fn guest_avatars(&self) -> Result<Vec<Hash>> {
        self.read(|c| {
            let mut st =
                c.prepare("SELECT DISTINCT avatar_hash FROM guest_avatars ORDER BY avatar_hash")?;
            let rows = st.query_map([], |r| r.get::<_, Option<Vec<u8>>>(0))?;
            let mut out = Vec::new();
            for h in rows {
                out.push(to_hash(h?));
            }
            Ok(out)
        })
    }

    /// Forgets avatars last used before `before` (0: none), then all but the
    /// `keep` most recently used (0: no count limit); returns how many.
    pub fn prune_guest_avatars(&self, before: i64, keep: i64) -> Result<usize> {
        self.write(|tx| {
            let mut n = 0;
            if before != 0 {
                n += tx.execute("DELETE FROM guest_avatars WHERE last_used < ?", [before])?;
            }
            if keep > 0 {
                n += tx.execute(
                    "DELETE FROM guest_avatars WHERE fingerprint NOT IN (
                       SELECT fingerprint FROM guest_avatars ORDER BY last_used DESC, fingerprint LIMIT ?)",
                    [keep],
                )?;
            }
            Ok(n)
        })
    }

    // --- channels & links ---

    pub fn channels(&self) -> Result<Vec<Channel>> {
        self.read(|c| {
            let mut st = c.prepare(
                "SELECT id, parent, name, description, description_hash, position, max_users, inherit_acl
                 FROM channels ORDER BY id",
            )?;
            let rows = st.query_map([], |r| {
                Ok(Channel {
                    id: r.get(0)?,
                    parent: r.get(1)?,
                    name: text(r, 2)?,
                    description: text(r, 3)?,
                    description_hash: to_hash(r.get(4)?),
                    position: r.get(5)?,
                    max_users: r.get(6)?,
                    inherit_acl: r.get(7)?,
                    temporary: false,
                })
            })?;
            Ok(rows.collect::<std::result::Result<_, _>>()?)
        })
    }

    /// Inserts or replaces a channel. An upsert, not INSERT OR REPLACE, which
    /// would cascade away the channel's links and ACL.
    pub fn put_channel(&self, ch: &Channel) -> Result<()> {
        if ch.temporary {
            return Err(StoreError::Conflict);
        }
        self.write(|tx| put_channel(tx, ch))
    }

    /// Deletes channels (the caller passes the whole subtree) with their
    /// links, ACL entries and groups. The root cannot be deleted.
    pub fn delete_channels(&self, ids: &[ChannelId]) -> Result<()> {
        if ids.contains(&ROOT_CHANNEL) {
            return Err(StoreError::Conflict);
        }
        self.write(|tx| {
            for id in ids {
                tx.execute("DELETE FROM channels WHERE id=?", [id])?;
            }
            Ok(())
        })
    }

    pub fn links(&self) -> Result<Vec<ChannelLink>> {
        self.read(|c| {
            let mut st = c.prepare("SELECT a, b FROM channel_links ORDER BY a, b")?;
            let rows = st.query_map([], |r| {
                Ok(ChannelLink {
                    a: r.get(0)?,
                    b: r.get(1)?,
                })
            })?;
            Ok(rows.collect::<std::result::Result<_, _>>()?)
        })
    }

    /// Idempotent. Linking a channel to itself is `Conflict`; an unknown
    /// channel is `NotFound`.
    pub fn add_link(&self, l: ChannelLink) -> Result<()> {
        let l = l.normalize();
        if l.a == l.b {
            return Err(StoreError::Conflict);
        }
        self.write(|tx| {
            let n: i64 = tx.query_row(
                "SELECT count(*) FROM channels WHERE id IN (?, ?)",
                params![l.a, l.b],
                |r| r.get(0),
            )?;
            if n != 2 {
                return Err(StoreError::NotFound);
            }
            tx.execute(
                "INSERT OR IGNORE INTO channel_links(a, b) VALUES(?, ?)",
                params![l.a, l.b],
            )?;
            Ok(())
        })
    }

    pub fn remove_link(&self, l: ChannelLink) -> Result<()> {
        let l = l.normalize();
        self.write(|tx| {
            tx.execute(
                "DELETE FROM channel_links WHERE a=? AND b=?",
                params![l.a, l.b],
            )?;
            Ok(())
        })
    }

    // --- ACLs & groups ---

    /// Every channel's own ACL entries and groups; channels with neither are
    /// absent.
    pub fn acls(&self) -> Result<std::collections::BTreeMap<ChannelId, ChannelAcl>> {
        use std::collections::BTreeMap;
        self.read(|c| {
            // One read transaction so the queries see one snapshot.
            let tx = c.unchecked_transaction()?;
            let mut inherit: BTreeMap<ChannelId, bool> = BTreeMap::new();
            {
                let mut st = tx.prepare("SELECT id, inherit_acl FROM channels")?;
                for row in st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))? {
                    let (id, inh) = row?;
                    inherit.insert(id, inh);
                }
            }
            let mut out: BTreeMap<ChannelId, ChannelAcl> = BTreeMap::new();
            {
                let mut st = tx.prepare(
                    "SELECT channel_id, apply_here, apply_subs, user_id, group_name, grant_mask, deny_mask
                     FROM acls ORDER BY channel_id, priority",
                )?;
                let rows = st.query_map([], |r| {
                    let ch: ChannelId = r.get(0)?;
                    let uid: Option<i64> = r.get(3)?;
                    let grp: Option<String> = r.get(4)?;
                    Ok((
                        ch,
                        AclEntry {
                            apply_here: r.get(1)?,
                            apply_subs: r.get(2)?,
                            user_id: uid,
                            group: if uid.is_some() {
                                String::new()
                            } else {
                                grp.unwrap_or_default()
                            },
                            grant: r.get(5)?,
                            deny: r.get(6)?,
                        },
                    ))
                })?;
                for row in rows {
                    let (ch, e) = row?;
                    out.entry(ch)
                        .or_insert_with(|| ChannelAcl {
                            inherit_acl: inherit.get(&ch).copied().unwrap_or(false),
                            ..Default::default()
                        })
                        .entries
                        .push(e);
                }
            }
            let mut groups: BTreeMap<i64, (ChannelId, usize)> = BTreeMap::new();
            {
                let mut st = tx.prepare(
                    "SELECT id, channel_id, name, inherit, inheritable FROM groups ORDER BY channel_id, position",
                )?;
                let rows = st.query_map([], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, ChannelId>(1)?,
                        Group {
                            name: r.get(2)?,
                            inherit: r.get(3)?,
                            inheritable: r.get(4)?,
                            ..Default::default()
                        },
                    ))
                })?;
                for row in rows {
                    let (gid, ch, g) = row?;
                    let a = out.entry(ch).or_insert_with(|| ChannelAcl {
                        inherit_acl: inherit.get(&ch).copied().unwrap_or(false),
                        ..Default::default()
                    });
                    a.groups.push(g);
                    groups.insert(gid, (ch, a.groups.len() - 1));
                }
            }
            {
                let mut st = tx.prepare(
                    "SELECT group_id, user_id, member FROM group_members ORDER BY group_id, member DESC, position",
                )?;
                let rows = st.query_map([], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, UserId>(1)?,
                        r.get::<_, bool>(2)?,
                    ))
                })?;
                for row in rows {
                    let (gid, uid, add) = row?;
                    let Some((ch, idx)) = groups.get(&gid).copied() else {
                        continue;
                    };
                    let g = &mut out.get_mut(&ch).expect("group's channel").groups[idx];
                    if add {
                        g.add.push(uid);
                    } else {
                        g.remove.push(uid);
                    }
                }
            }
            Ok(out)
        })
    }

    /// Atomically replaces a channel's entries and groups (and its
    /// `inherit_acl` flag). Duplicate group names are `Conflict`; duplicate
    /// members within one list are collapsed.
    pub fn set_acl(&self, ch: ChannelId, acl: &ChannelAcl) -> Result<()> {
        self.write(|tx| set_acl(tx, ch, acl))
    }

    // --- users & keys ---

    /// Registers a user (id ignored, allocated) with its first key. Name
    /// uniqueness is case-insensitive, so is the key fingerprint: both are
    /// `Conflict`. A zero `last_used` is stored as `created`.
    pub fn create_user(&self, u: &RegisteredUser, key: &UserKey) -> Result<UserId> {
        let last_used = if u.last_used == 0 {
            u.created
        } else {
            u.last_used
        };
        self.write(|tx| {
            u32_range(u.last_channel, "user last_channel")?;
            tx.execute(
                "INSERT INTO users(name, name_fold, comment, comment_hash, avatar_hash, created, last_seen, last_channel, last_used)
                 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    u.name,
                    fold_name(&u.name),
                    u.comment,
                    hash_arg(&u.comment_hash),
                    hash_arg(&u.avatar_hash),
                    u.created,
                    u.last_seen,
                    u.last_channel,
                    last_used
                ],
            )?;
            let id = tx.last_insert_rowid();
            let mut k = key.clone();
            k.user_id = id;
            insert_key(tx, &k)?;
            Ok(id)
        })
    }

    pub fn user(&self, id: UserId) -> Result<RegisteredUser> {
        self.count(Query::User);
        self.read(|c| {
            Ok(c.query_row(
                &format!("SELECT {USER_COLS} FROM users WHERE id=?"),
                [id],
                scan_user,
            )?)
        })
    }

    /// Case-insensitive.
    pub fn user_by_name(&self, name: &str) -> Result<RegisteredUser> {
        self.read(|c| {
            Ok(c.query_row(
                &format!("SELECT {USER_COLS} FROM users WHERE name_fold=?"),
                [fold_name(name)],
                scan_user,
            )?)
        })
    }

    pub fn users(&self) -> Result<Vec<RegisteredUser>> {
        self.read(|c| {
            let mut st = c.prepare(&format!("SELECT {USER_COLS} FROM users ORDER BY id"))?;
            let rows = st.query_map([], scan_user)?;
            Ok(rows.collect::<std::result::Result<_, _>>()?)
        })
    }

    pub fn user_count(&self) -> Result<i64> {
        self.read(|c| Ok(c.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?))
    }

    /// The users among `ids`, ordered by id; unknown ids are skipped.
    pub fn users_by_ids(&self, ids: &[UserId]) -> Result<Vec<RegisteredUser>> {
        self.query_users_in(
            "id",
            ids.iter().map(|i| Value::Integer(*i)).collect(),
            Some(Query::UsersByIds),
        )
    }

    /// The users whose names match one of `names` (case-insensitive).
    pub fn users_by_names(&self, names: &[&str]) -> Result<Vec<RegisteredUser>> {
        self.query_users_in(
            "name_fold",
            names.iter().map(|n| Value::Text(fold_name(n))).collect(),
            None,
        )
    }

    fn query_users_in(
        &self,
        col: &str,
        args: Vec<Value>,
        counted: Option<Query>,
    ) -> Result<Vec<RegisteredUser>> {
        self.read(|c| {
            let mut seen = std::collections::BTreeSet::new();
            let mut out = Vec::new();
            for chunk in args.chunks(IN_CHUNK) {
                if let Some(q) = counted {
                    self.count(q);
                }
                let mut st = c.prepare(&format!(
                    "SELECT {USER_COLS} FROM users WHERE {col} IN ({})",
                    placeholders(chunk.len())
                ))?;
                let rows = st.query_map(params_from_iter(chunk.iter()), scan_user)?;
                for u in rows {
                    let u = u?;
                    if seen.insert(u.id) {
                        out.push(u);
                    }
                }
            }
            out.sort_by_key(|u| u.id);
            Ok(out)
        })
    }

    /// Replaces name, comment, hashes and last-seen fields (`created` and
    /// `last_used` are kept).
    pub fn update_user(&self, u: &RegisteredUser) -> Result<()> {
        self.write(|tx| {
            u32_range(u.last_channel, "user last_channel")?;
            let n = tx.execute(
                "UPDATE users SET name=?, name_fold=?, comment=?, comment_hash=?, avatar_hash=?,
                   last_seen=?, last_channel=? WHERE id=?",
                params![
                    u.name,
                    fold_name(&u.name),
                    u.comment,
                    hash_arg(&u.comment_hash),
                    hash_arg(&u.avatar_hash),
                    u.last_seen,
                    u.last_channel,
                    u.id
                ],
            )?;
            if n == 0 {
                return Err(StoreError::NotFound);
            }
            Ok(())
        })
    }

    /// Removes the user, their keys, group memberships and user ACL entries.
    pub fn delete_user(&self, id: UserId) -> Result<()> {
        self.write(|tx| {
            if tx.execute("DELETE FROM users WHERE id=?", [id])? == 0 {
                return Err(StoreError::NotFound);
            }
            tx.execute("DELETE FROM acls WHERE user_id=?", [id])?;
            tx.execute("DELETE FROM group_members WHERE user_id=?", [id])?;
            Ok(())
        })
    }

    /// Batched last-seen / last-channel updates; raises `last_used` to
    /// `last_seen`, never lowers it; unknown ids are ignored.
    pub fn touch_users(&self, seen: &[UserSeen]) -> Result<()> {
        if seen.is_empty() {
            return Ok(());
        }
        self.write(|tx| {
            let mut st = tx.prepare(
                "UPDATE users SET last_seen=?1, last_channel=?2, last_used=MAX(last_used, ?1) WHERE id=?3",
            )?;
            for t in seen {
                st.execute(params![t.last_seen, t.last_channel, t.user_id])?;
            }
            Ok(())
        })
    }

    /// Links another key to an existing user (`Conflict` if the fingerprint
    /// is already linked anywhere).
    pub fn add_key(&self, k: &UserKey) -> Result<()> {
        self.write(|tx| {
            tx.query_row("SELECT 1 FROM users WHERE id=?", [k.user_id], |r| {
                r.get::<_, i64>(0)
            })?;
            insert_key(tx, k)
        })
    }

    pub fn key_by_fingerprint(&self, fp: &str) -> Result<UserKey> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT fingerprint, user_id, spki, added, last_used FROM user_keys WHERE fingerprint=?",
                [norm_fp(fp)],
                scan_key,
            )?)
        })
    }

    pub fn user_keys(&self, id: UserId) -> Result<Vec<UserKey>> {
        self.count(Query::UserKeys);
        self.read(|c| {
            let mut st = c.prepare(
                "SELECT fingerprint, user_id, spki, added, last_used FROM user_keys
                 WHERE user_id=? ORDER BY fingerprint",
            )?;
            let rows = st.query_map([id], scan_key)?;
            Ok(rows.collect::<std::result::Result<_, _>>()?)
        })
    }

    /// The number of keys of every user that has any.
    pub fn key_counts(&self) -> Result<std::collections::BTreeMap<UserId, i64>> {
        self.count(Query::KeyCounts);
        self.read(|c| {
            let mut st = c.prepare("SELECT user_id, count(*) FROM user_keys GROUP BY user_id")?;
            let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
            Ok(rows.collect::<std::result::Result<_, _>>()?)
        })
    }

    /// Unlinks a key. Removing a user's last key is `Conflict`.
    pub fn remove_key(&self, fp: &str) -> Result<()> {
        let fp = norm_fp(fp);
        self.write(|tx| {
            let uid: UserId = tx.query_row(
                "SELECT user_id FROM user_keys WHERE fingerprint=?",
                [&fp],
                |r| r.get(0),
            )?;
            let n: i64 = tx.query_row(
                "SELECT count(*) FROM user_keys WHERE user_id=?",
                [uid],
                |r| r.get(0),
            )?;
            if n <= 1 {
                return Err(StoreError::Conflict);
            }
            tx.execute("DELETE FROM user_keys WHERE fingerprint=?", [&fp])?;
            Ok(())
        })
    }

    // --- bans ---

    pub fn bans(&self) -> Result<Vec<Ban>> {
        self.read(|c| {
            let mut st = c.prepare(
                "SELECT address, fingerprint, name, reason, start, duration, banned_by FROM bans ORDER BY id",
            )?;
            let rows = st.query_map([], |r| {
                Ok(Ban {
                    address: text(r, 0)?,
                    fingerprint: text(r, 1)?,
                    name: text(r, 2)?,
                    reason: text(r, 3)?,
                    start: r.get(4)?,
                    duration: r.get(5)?,
                    banned_by: text(r, 6)?,
                })
            })?;
            let mut out: Vec<Ban> = rows.collect::<std::result::Result<_, _>>()?;
            // As Go: a stored address must parse, or the whole read fails; it
            // is returned in `Prefix.String()` form, not as it is on disk.
            for b in &mut out {
                if !b.address.is_empty() {
                    b.address = canonical_ban_address(&b.address).ok_or_else(|| {
                        StoreError::Other(format!(
                            "sqlite: ban address {:?}: not a prefix",
                            b.address
                        ))
                    })?;
                }
            }
            Ok(out)
        })
    }

    /// Replaces the ban list atomically. An address is stored in its
    /// canonical text (Go stores `Prefix.String()`); one that is not a prefix
    /// is `InvalidAddress` and nothing changes (Go's type cannot hold it).
    pub fn set_bans(&self, bans: &[Ban]) -> Result<()> {
        let mut addrs = Vec::with_capacity(bans.len());
        for b in bans {
            addrs.push(if b.address.is_empty() {
                String::new()
            } else {
                canonical_ban_address(&b.address)
                    .ok_or_else(|| StoreError::InvalidAddress(b.address.clone()))?
            });
        }
        self.write(|tx| {
            tx.execute("DELETE FROM bans", [])?;
            for (b, addr) in bans.iter().zip(&addrs) {
                // Go: Start.Add(Duration).UnixNano() in int64, which wraps; a
                // ban that cannot expire inside int64 never does here.
                let expires: Option<i64> =
                    (b.duration > 0).then(|| b.start.saturating_add(b.duration));
                tx.execute(
                    "INSERT INTO bans(address, fingerprint, name, reason, start, duration, expires, banned_by)
                     VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
                    params![
                        addr,
                        b.fingerprint,
                        b.name,
                        b.reason,
                        b.start,
                        b.duration,
                        expires,
                        b.banned_by
                    ],
                )?;
            }
            Ok(())
        })
    }

    /// Drops the bans that expired at or before `now`; returns how many.
    pub fn prune_expired_bans(&self, now: i64) -> Result<usize> {
        self.write(|tx| {
            Ok(tx.execute(
                "DELETE FROM bans WHERE expires IS NOT NULL AND expires <= ?",
                [now],
            )?)
        })
    }

    // --- blobs ---

    /// Stores content under `b.hash` (the caller has verified it). Storing an
    /// existing hash refreshes `last_used` and makes it permanent.
    pub fn put_blob(&self, b: &Blob) -> Result<()> {
        let now = now_ns();
        let created = if b.created == 0 { now } else { b.created };
        self.write(|tx| {
            tx.execute(
                "INSERT INTO blobs(hash, mime, size, data, created, last_used) VALUES(?, ?, ?, ?, ?, ?)
                 ON CONFLICT(hash) DO UPDATE SET last_used=max(last_used, ?), pending_until=0",
                params![
                    b.hash.as_slice(),
                    b.mime,
                    b.data.len() as i64,
                    b.data,
                    created,
                    created,
                    now
                ],
            )?;
            Ok(())
        })
    }

    /// Stores a pending upload, returning whether it is new. Only new content
    /// counts against the limits; published blobs stay published. Expired
    /// pending blobs are reclaimed first, and that is committed even when the
    /// upload is refused.
    pub fn put_blob_upload(&self, b: &Blob, limits: &BlobUploadLimits) -> Result<bool> {
        let (fresh, refused) = self.write(|tx| {
            prune_pending_blobs(tx, limits.now)?;
            let updated = tx.execute(
                "UPDATE blobs SET last_used=max(last_used, ?),
                   pending_until=CASE WHEN pending_until > 0 THEN max(pending_until, ?) ELSE 0 END
                 WHERE hash=?",
                params![limits.now, limits.expires, b.hash.as_slice()],
            )?;
            if updated > 0 {
                return Ok((false, None));
            }
            let size = b.data.len() as u64;
            if limits.max_bytes > 0 {
                let total: i64 =
                    tx.query_row("SELECT coalesce(sum(size), 0) FROM blobs", [], |r| r.get(0))?;
                let total = total as u64;
                if total + size > limits.max_bytes {
                    return Ok((false, Some(StoreError::BlobStoreFull)));
                }
                if limits.reserve_bytes > 0
                    && total + size > limits.max_bytes - limits.max_bytes.min(limits.reserve_bytes)
                {
                    return Ok((false, Some(StoreError::PendingBlobsFull)));
                }
            }
            if limits.pending_bytes > 0 || limits.pending_count > 0 {
                let (pending, count): (i64, i64) = tx.query_row(
                    "SELECT coalesce(sum(size), 0), count(*) FROM blobs WHERE pending_until > 0",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                if (limits.pending_bytes > 0 && pending as u64 + size > limits.pending_bytes)
                    || (limits.pending_count > 0 && count >= limits.pending_count)
                {
                    return Ok((false, Some(StoreError::PendingBlobsFull)));
                }
            }
            let created = if b.created == 0 {
                limits.now
            } else {
                b.created
            };
            tx.execute(
                "INSERT INTO blobs(hash, mime, size, data, created, last_used, pending_until)
                 VALUES(?, ?, ?, ?, ?, ?, ?)",
                params![
                    b.hash.as_slice(),
                    b.mime,
                    size as i64,
                    b.data,
                    created,
                    created,
                    limits.expires
                ],
            )?;
            Ok((true, None))
        })?;
        match refused {
            Some(e) => Err(e),
            None => Ok(fresh),
        }
    }

    /// Checks that all hashes exist and have not expired. With `publish` it
    /// also releases their pending budget and refreshes `last_used`.
    pub fn use_blobs(&self, hashes: &[Hash], now: i64, publish: bool) -> Result<()> {
        let mut unique: Vec<&Hash> = hashes.iter().collect();
        unique.sort();
        unique.dedup();
        self.write(|tx| {
            for chunk in unique.chunks(IN_CHUNK) {
                self.count(Query::UseBlobs);
                let wh = format!(
                    " WHERE (pending_until = 0 OR pending_until > ?) AND hash IN ({})",
                    placeholders(chunk.len())
                );
                let mut args: Vec<Value> = Vec::new();
                let n: i64 = if publish {
                    args.push(Value::Integer(now));
                    args.push(Value::Integer(now));
                    args.extend(chunk.iter().map(|h| Value::Blob(h.to_vec())));
                    tx.execute(
                        &format!(
                            "UPDATE blobs SET pending_until=0, last_used=max(last_used, ?){wh}"
                        ),
                        params_from_iter(args.iter()),
                    )? as i64
                } else {
                    args.push(Value::Integer(now));
                    args.extend(chunk.iter().map(|h| Value::Blob(h.to_vec())));
                    tx.query_row(
                        &format!("SELECT count(*) FROM blobs{wh}"),
                        params_from_iter(args.iter()),
                        |r| r.get(0),
                    )?
                };
                if n != chunk.len() as i64 {
                    return Err(StoreError::NotFound);
                }
            }
            Ok(())
        })
    }

    /// Deletes the pending blobs whose time is up; returns how many.
    pub fn prune_pending_blobs(&self, now: i64) -> Result<usize> {
        self.write(|tx| prune_pending_blobs(tx, now))
    }

    pub fn delete_pending_blob(&self, h: &Hash) -> Result<()> {
        self.write(|tx| {
            tx.execute(
                "DELETE FROM blobs WHERE hash=? AND pending_until > 0",
                [h.as_slice()],
            )?;
            Ok(())
        })
    }

    /// A stored, unexpired blob; refreshes `last_used` when older than
    /// `BLOB_TOUCH_INTERVAL_NS`.
    pub fn get_blob(&self, h: &Hash) -> Result<Blob> {
        self.count(Query::GetBlob);
        let now = now_ns();
        let (blob, used, pending) = self.read(|c| {
            Ok(c.query_row(
                "SELECT mime, data, created, last_used, pending_until FROM blobs
                 WHERE hash=? AND (pending_until = 0 OR pending_until > ?)",
                params![h.as_slice(), now],
                |r| {
                    Ok((
                        Blob {
                            hash: *h,
                            mime: r.get(0)?,
                            data: r.get(1)?,
                            created: r.get(2)?,
                        },
                        r.get::<_, i64>(3)?,
                        r.get::<_, i64>(4)?,
                    ))
                },
            )?)
        })?;
        if pending == 0 && now - used > BLOB_TOUCH_INTERVAL_NS {
            // Best effort: a failed touch must not fail the fetch.
            let _ = self.write(|tx| {
                tx.execute(
                    "UPDATE blobs SET last_used=max(last_used, ?) WHERE hash=?",
                    params![now, h.as_slice()],
                )?;
                Ok(())
            });
        }
        Ok(blob)
    }

    /// Which of `hashes` are stored, reading neither the content nor
    /// refreshing `last_used`.
    pub fn has_blobs(&self, hashes: &[Hash]) -> Result<std::collections::BTreeSet<Hash>> {
        self.read(|c| {
            let mut out = std::collections::BTreeSet::new();
            for chunk in hashes.chunks(IN_CHUNK) {
                self.count(Query::HasBlobs);
                let mut st = c.prepare(&format!(
                    "SELECT hash FROM blobs WHERE hash IN ({})",
                    placeholders(chunk.len())
                ))?;
                let args: Vec<Value> = chunk.iter().map(|h| Value::Blob(h.to_vec())).collect();
                let rows = st.query_map(params_from_iter(args.iter()), |r| {
                    r.get::<_, Option<Vec<u8>>>(0)
                })?;
                for h in rows {
                    out.insert(to_hash(h?));
                }
            }
            Ok(out)
        })
    }

    /// The total size of every stored blob's content.
    pub fn blob_bytes(&self) -> Result<i64> {
        self.read(
            |c| Ok(c.query_row("SELECT coalesce(sum(size), 0) FROM blobs", [], |r| r.get(0))?),
        )
    }

    /// Stored blobs without their data, ordered by hash.
    pub fn blob_info(&self) -> Result<Vec<BlobMeta>> {
        self.read(|c| {
            let mut st = c.prepare(
                "SELECT hash, mime, size, created, last_used, pending_until FROM blobs ORDER BY hash",
            )?;
            let rows = st.query_map([], |r| {
                Ok(BlobMeta {
                    hash: to_hash(r.get(0)?),
                    mime: r.get(1)?,
                    size: r.get(2)?,
                    created: r.get(3)?,
                    last_used: r.get(4)?,
                    pending_until: r.get(5)?,
                })
            })?;
            Ok(rows.collect::<std::result::Result<_, _>>()?)
        })
    }

    /// Idempotent.
    pub fn delete_blob(&self, h: &Hash) -> Result<()> {
        self.write(|tx| {
            tx.execute("DELETE FROM blobs WHERE hash=?", [h.as_slice()])?;
            Ok(())
        })
    }

    /// Removes a published blob only if it is still unused since `cutoff`.
    pub fn delete_unused_blob(&self, h: &Hash, cutoff: i64) -> Result<bool> {
        self.write(|tx| {
            Ok(tx.execute(
                "DELETE FROM blobs WHERE hash=? AND pending_until=0 AND max(created,last_used) <= ?",
                params![h.as_slice(), cutoff],
            )? > 0)
        })
    }
}

impl Drop for Store {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

// --- migrations ---

fn migrate(w: &mut Connection, upto: usize) -> Result<()> {
    let cur = schema_version_of(w)?;
    if cur > upto as i64 {
        return Err(StoreError::NewerSchema {
            found: cur,
            supported: upto as i64,
        });
    }
    for (i, (name, sql)) in MIGRATIONS.iter().enumerate().take(upto).skip(cur as usize) {
        let version = i as i64 + 1;
        let tx = Transaction::new(w, TransactionBehavior::Immediate)?;
        // Re-check under the write lock: another process may have migrated
        // meanwhile.
        if schema_version_of(&tx)? >= version {
            continue;
        }
        tx.execute_batch(sql)
            .map_err(|e| StoreError::Other(format!("migration {name}: {e}")))?;
        if version == 1 {
            put_channel(&tx, &default_root())
                .and_then(|_| set_acl(&tx, ROOT_CHANNEL, &default_root_acl()))
                .map_err(|e| StoreError::Other(format!("seed: {e}")))?;
        }
        tx.execute(
            "INSERT INTO meta(key, value) VALUES(?, ?)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![META_SCHEMA_VERSION, version.to_string()],
        )?;
        tx.commit()?;
    }
    // The server id is generated exactly once.
    let tx = Transaction::new(w, TransactionBehavior::Immediate)?;
    tx.execute(
        "INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)",
        params![META_SERVER_ID, new_server_id()],
    )?;
    tx.commit()?;
    Ok(())
}

// --- shared statement helpers ---

fn put_channel(tx: &Transaction, ch: &Channel) -> Result<()> {
    let parent = if ch.id == ROOT_CHANNEL {
        ROOT_CHANNEL
    } else {
        ch.parent
    };
    u32_range(ch.id, "channel id")?;
    u32_range(parent, "channel parent")?;
    u32_range(ch.max_users, "channel max_users")?;
    i32::try_from(ch.position)
        .map_err(|_| StoreError::OutOfRange(format!("channel position {}", ch.position)))?;
    tx.execute(
        "INSERT INTO channels(id, parent, name, description, description_hash, position, max_users, inherit_acl)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET parent=excluded.parent, name=excluded.name,
           description=excluded.description, description_hash=excluded.description_hash,
           position=excluded.position, max_users=excluded.max_users, inherit_acl=excluded.inherit_acl",
        params![
            ch.id,
            parent,
            ch.name,
            ch.description,
            hash_arg(&ch.description_hash),
            ch.position,
            ch.max_users,
            ch.inherit_acl
        ],
    )?;
    Ok(())
}

fn set_acl(tx: &Transaction, ch: ChannelId, acl: &ChannelAcl) -> Result<()> {
    u32_range(ch, "channel id")?;
    for e in &acl.entries {
        if let Some(u) = e.user_id {
            u32_range(u, "ACL user id")?;
        }
    }
    for g in &acl.groups {
        for u in g.add.iter().chain(&g.remove) {
            u32_range(*u, "group member id")?;
        }
    }
    let n = tx.execute(
        "UPDATE channels SET inherit_acl=? WHERE id=?",
        params![acl.inherit_acl, ch],
    )?;
    if n == 0 {
        return Err(StoreError::NotFound);
    }
    tx.execute("DELETE FROM acls WHERE channel_id=?", [ch])?;
    tx.execute("DELETE FROM groups WHERE channel_id=?", [ch])?;
    for (i, e) in acl.entries.iter().enumerate() {
        let group: Option<&str> = if e.user_id.is_some() {
            None
        } else {
            Some(e.group.as_str())
        };
        tx.execute(
            "INSERT INTO acls(channel_id, priority, apply_here, apply_subs, user_id, group_name, grant_mask, deny_mask)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                ch,
                i as i64,
                e.apply_here,
                e.apply_subs,
                e.user_id,
                group,
                e.grant,
                e.deny
            ],
        )?;
    }
    for (i, g) in acl.groups.iter().enumerate() {
        tx.execute(
            "INSERT INTO groups(channel_id, position, name, inherit, inheritable) VALUES(?, ?, ?, ?, ?)",
            params![ch, i as i64, g.name, g.inherit, g.inheritable],
        )?;
        let gid = tx.last_insert_rowid();
        for (member, ids) in [(0i64, &g.remove), (1i64, &g.add)] {
            for (j, uid) in ids.iter().enumerate() {
                tx.execute(
                    "INSERT OR IGNORE INTO group_members(group_id, user_id, member, position) VALUES(?, ?, ?, ?)",
                    params![gid, uid, member, j as i64],
                )?;
            }
        }
    }
    Ok(())
}

const USER_COLS: &str =
    "id, name, comment, comment_hash, avatar_hash, created, last_seen, last_channel, last_used";

fn scan_user(r: &rusqlite::Row) -> rusqlite::Result<RegisteredUser> {
    Ok(RegisteredUser {
        id: r.get(0)?,
        name: text(r, 1)?,
        comment: text(r, 2)?,
        comment_hash: to_hash(r.get(3)?),
        avatar_hash: to_hash(r.get(4)?),
        created: r.get(5)?,
        last_seen: r.get(6)?,
        last_channel: r.get(7)?,
        last_used: r.get(8)?,
    })
}

fn insert_key(tx: &Transaction, k: &UserKey) -> Result<()> {
    tx.execute(
        "INSERT INTO user_keys(fingerprint, user_id, spki, added, last_used) VALUES(?, ?, ?, ?, ?)",
        params![
            norm_fp(&k.fingerprint),
            k.user_id,
            // No key bytes are NULL, as Go writes a nil SPKI (read back as
            // empty either way).
            (!k.spki.is_empty()).then_some(&k.spki),
            k.added,
            k.last_used
        ],
    )?;
    Ok(())
}

fn scan_key(r: &rusqlite::Row) -> rusqlite::Result<UserKey> {
    Ok(UserKey {
        fingerprint: r.get(0)?,
        user_id: r.get(1)?,
        spki: r.get::<_, Option<Vec<u8>>>(2)?.unwrap_or_default(),
        added: r.get(3)?,
        last_used: r.get(4)?,
    })
}

fn prune_pending_blobs(tx: &Transaction, now: i64) -> Result<usize> {
    Ok(tx.execute(
        "DELETE FROM blobs WHERE pending_until > 0 AND pending_until <= ?",
        [now],
    )?)
}
