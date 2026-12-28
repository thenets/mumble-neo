//! The Rust store against the Go server's data: every versioned fixture
//! (`server/internal/store/sqlite/testdata/storage/vN/neo.db`, made by the Go
//! migrations) is copied, opened, upgraded to the latest schema, and must
//! hold what `manifest.json` and the Go test (`TestStorageFixtures`) expect.
//! The committed fixtures are never written to.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use neo_server::store::*;
use rusqlite::{Connection, OpenFlags};
use sha2::{Digest, Sha256};

const FIXTURE_SERVER_ID: &str = "00112233445566778899aabbccddeeff";
const T0: i64 = 1_700_000_000 * 1_000_000_000;
const LATEST: i64 = 7;

fn fixture_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../server/internal/store/sqlite/testdata/storage")
}

fn sum(b: &[u8]) -> Hash {
    Sha256::digest(b).into()
}

/// Copies vN/neo.db into a fresh directory; returns it (kept alive by the caller).
fn copy_fixture(v: i64) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    std::fs::copy(
        fixture_root().join(format!("v{v}")).join(FILE_NAME),
        dir.path().join(FILE_NAME),
    )
    .unwrap();
    dir
}

fn manifest() -> serde_json::Value {
    let raw = std::fs::read_to_string(fixture_root().join("manifest.json")).unwrap();
    serde_json::from_str(&raw).unwrap()
}

fn table_exists(c: &Connection, name: &str) -> bool {
    c.query_row(
        "SELECT count(*) FROM sqlite_master WHERE type='table' AND name=?",
        [name],
        |r| r.get::<_, i64>(0),
    )
    .unwrap()
        > 0
}

fn has_column(c: &Connection, table: &str, col: &str) -> bool {
    let mut st = c.prepare("SELECT name FROM pragma_table_info(?)").unwrap();
    let names: Vec<String> = st
        .query_map([table], |r| r.get(0))
        .unwrap()
        .map(|r| r.unwrap())
        .collect();
    names.iter().any(|n| n == col)
}

const TABLES: [&str; 13] = [
    "meta",
    "config",
    "channels",
    "channel_links",
    "groups",
    "group_members",
    "acls",
    "users",
    "user_keys",
    "bans",
    "blobs",
    "classic_identities",
    "guest_avatars",
];

fn row_counts(c: &Connection) -> BTreeMap<String, i64> {
    let mut out = BTreeMap::new();
    for t in TABLES {
        if table_exists(c, t) {
            let n: i64 = c
                .query_row(&format!("SELECT count(*) FROM {t}"), [], |r| r.get(0))
                .unwrap();
            out.insert(t.to_string(), n);
        }
    }
    out
}

#[test]
fn committed_fixtures_match_the_manifest() {
    let man = manifest();
    for v in 1..=LATEST {
        let me = &man[format!("v{v}")];
        assert_eq!(me["schema_version"], v, "manifest v{v}");
        assert_eq!(me["upgrades_to"], LATEST, "manifest v{v}");
        let c = Connection::open_with_flags(
            format!(
                "file:{}?mode=ro&immutable=1",
                fixture_root()
                    .join(format!("v{v}"))
                    .join(FILE_NAME)
                    .display()
            ),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
        )
        .unwrap();
        let ver: String = c
            .query_row(
                "SELECT value FROM meta WHERE key='schema_version'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ver, v.to_string());
        let want: BTreeMap<String, i64> = me["rows"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, n)| (k.clone(), n.as_i64().unwrap()))
            .collect();
        assert_eq!(row_counts(&c), want, "rows of v{v}");
        // Schema shape of that version.
        for (tb, col, since) in [
            ("bans", "banned_by", 3),
            ("guest_avatars", "last_used", 5),
            ("users", "last_used", 6),
            ("blobs", "pending_until", 7),
        ] {
            if tb == "guest_avatars" && !table_exists(&c, tb) {
                continue;
            }
            assert_eq!(has_column(&c, tb, col), v >= since, "v{v}: {tb}.{col}");
        }
    }
}

#[test]
fn every_fixture_upgrades_to_the_latest_schema() {
    for v in 1..=LATEST {
        let dir = copy_fixture(v);
        let s = Store::open_dir(dir.path()).unwrap_or_else(|e| panic!("v{v}: {e}"));
        assert_upgraded(&s, v);
    }
}

fn assert_upgraded(s: &Store, v: i64) {
    // Ids and the schema.
    assert_eq!(s.schema_version().unwrap(), LATEST, "v{v} schema_version");
    assert_eq!(
        s.get_meta(META_SERVER_ID).unwrap(),
        FIXTURE_SERVER_ID,
        "v{v}"
    );
    assert_eq!(
        s.get_meta(META_ADMIN_TOKEN_HASH).unwrap(),
        "0123abcd",
        "v{v}"
    );

    // Settings.
    let cv = s.config_values().unwrap();
    assert_eq!(cv["max_users"], "50", "v{v}");
    assert_eq!(cv["welcome_text"], format!("hello from v{v}"), "v{v}");
    assert_eq!(cv.len(), 2);

    // Channels, links.
    let chs = s.channels().unwrap();
    let names: BTreeMap<i64, &str> = chs.iter().map(|c| (c.id, c.name.as_str())).collect();
    assert_eq!(
        names,
        BTreeMap::from([(0, "Root"), (1, "Lobby"), (2, "Sub")]),
        "v{v}"
    );
    assert_eq!(s.links().unwrap(), vec![ChannelLink { a: 1, b: 2 }], "v{v}");
    let sub = chs.iter().find(|c| c.id == 2).unwrap();
    assert_eq!(
        (sub.parent, sub.max_users, sub.inherit_acl),
        (1, 5, false),
        "v{v}"
    );

    // ACLs and groups: the seeded root ACL survives; channel 1 as inserted.
    let acls = s.acls().unwrap();
    let root = &acls[&ROOT_CHANNEL];
    assert_eq!(*root, default_root_acl(), "v{v} root acl");
    let a1 = &acls[&1];
    assert_eq!(a1.entries.len(), 2, "v{v}");
    assert_eq!(
        a1.entries[0],
        AclEntry {
            apply_here: true,
            apply_subs: true,
            user_id: Some(1),
            group: String::new(),
            grant: PERM_WRITE,
            deny: 0
        },
        "v{v}"
    );
    assert_eq!(
        a1.entries[1],
        AclEntry {
            apply_here: true,
            apply_subs: false,
            user_id: None,
            group: "all".into(),
            grant: 0,
            deny: PERM_SELF_REGISTER
        },
        "v{v}"
    );
    assert_eq!(
        a1.groups,
        vec![Group {
            name: "mods".into(),
            inherit: true,
            inheritable: true,
            add: vec![1],
            remove: vec![7]
        }],
        "v{v}"
    );
    // Channel 2 has no entries or groups, so it may be absent; its flag lives on the channel row.
    assert!(
        !acls.get(&2).is_some_and(|a| a.inherit_acl),
        "v{v} channel 2 inherit_acl"
    );

    // Registrations and their key pins.
    assert_eq!(s.users().unwrap().len(), 2, "v{v}");
    assert_eq!(s.user_count().unwrap(), 2);
    let alice = s.user_by_name("ALICE").unwrap();
    assert_eq!(
        (
            alice.id,
            alice.name.as_str(),
            alice.comment.as_str(),
            alice.last_channel
        ),
        (1, "Alice", "alice comment", 1),
        "v{v}"
    );
    assert_eq!(alice.created, T0, "v{v}");
    assert_eq!(alice.last_seen, T0 + 5_000_000_000, "v{v}");
    assert_eq!(alice.avatar_hash, sum(b"avatar-bytes"), "v{v}");
    assert_eq!(alice.comment_hash, sum(b"alice comment"), "v{v}");
    let bob = s.user(7).unwrap();
    assert_eq!(bob.name, "bob");
    assert_eq!(bob.avatar_hash, [0u8; 32]);
    if v >= 6 {
        assert_eq!(alice.last_used, T0 + 6_000_000_000, "v{v} last_used kept");
    } else {
        assert!(alice.last_used > 0, "v{v} last_used set by migration 6");
        assert!(bob.last_used > 0);
    }
    let ak = s.user_keys(1).unwrap();
    assert_eq!(
        ak,
        vec![UserKey {
            fingerprint: "a1".repeat(32),
            user_id: 1,
            spki: b"spki-alice".to_vec(),
            added: T0,
            last_used: T0 + 3_000_000_000
        }],
        "v{v}"
    );
    let k = s.key_by_fingerprint(&"B2".repeat(32)).unwrap();
    assert_eq!(k.user_id, 7, "v{v}");
    assert_eq!(s.key_counts().unwrap(), BTreeMap::from([(1, 1), (7, 1)]));

    // Classic certificate pins (from schema 2).
    if v >= 2 {
        let key = s
            .classic_identity(&"e5".repeat(20), b"must-not-replace")
            .unwrap();
        assert_eq!(key, b"classic-identity-pkcs8", "v{v}");
    }

    // Bans.
    let bans = s.bans().unwrap();
    assert_eq!(bans.len(), 2, "v{v}");
    let want_by = if v >= 3 { "Alice" } else { "" };
    assert_eq!(
        bans[0],
        Ban {
            address: "203.0.113.0/24".into(),
            fingerprint: String::new(),
            name: "spammer".into(),
            reason: "spam".into(),
            start: T0,
            duration: 0,
            banned_by: want_by.into()
        },
        "v{v}"
    );
    assert_eq!(
        bans[1],
        Ban {
            address: String::new(),
            fingerprint: "c3".repeat(32),
            name: String::new(),
            reason: "temp".into(),
            start: T0,
            duration: 3_600_000_000_000,
            banned_by: String::new()
        },
        "v{v}"
    );

    // Blobs: kept byte for byte, none pruned, the v7 pending one still there.
    for d in [&b"avatar-bytes"[..], &b"alice comment"[..]] {
        assert_eq!(s.get_blob(&sum(d)).unwrap().data, d, "v{v}");
    }
    assert_eq!(s.prune_pending_blobs(now()).unwrap(), 0, "v{v}");
    if v >= 7 {
        assert_eq!(
            s.get_blob(&sum(b"pending-upload")).unwrap().data,
            b"pending-upload"
        );
    }
    let info = s.blob_info().unwrap();
    assert_eq!(info.len(), if v >= 7 { 3 } else { 2 }, "v{v}");

    // Guest avatars (from schema 4).
    if v >= 4 {
        assert_eq!(
            s.guest_avatar(&"D4".repeat(32)).unwrap(),
            sum(b"avatar-bytes"),
            "v{v}"
        );
        assert_eq!(s.guest_avatars().unwrap(), vec![sum(b"avatar-bytes")]);
    }
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos() as i64
}

#[test]
fn an_upgraded_database_has_the_schema_of_a_fresh_go_one() {
    // The v7 fixture was made by the Go migrations; a database the Rust store
    // creates, or upgrades from v1, must have the very same objects.
    fn schema(path: &Path) -> Vec<(String, String, String)> {
        let c = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let mut st = c
            .prepare(
                "SELECT type, name, coalesce(sql, '') FROM sqlite_master
                 WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
            )
            .unwrap();
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
    }
    let go = schema(&fixture_root().join("v7").join(FILE_NAME));

    let fresh = tempfile::tempdir().unwrap();
    drop(Store::open_dir(fresh.path()).unwrap());
    assert_eq!(schema(&fresh.path().join(FILE_NAME)), go, "fresh database");

    let up = copy_fixture(1);
    drop(Store::open_dir(up.path()).unwrap());
    assert_eq!(schema(&up.path().join(FILE_NAME)), go, "v1 upgraded");
}

#[test]
fn restart_keeps_everything_and_the_server_id() {
    let dir = copy_fixture(3);
    {
        let s = Store::open_dir(dir.path()).unwrap();
        assert_eq!(s.get_meta(META_SERVER_ID).unwrap(), FIXTURE_SERVER_ID);
        s.put_channel(&Channel {
            id: 9,
            parent: 1,
            name: "Added".into(),
            ..Default::default()
        })
        .unwrap();
        let id = s
            .create_user(
                &RegisteredUser {
                    name: "Carol".into(),
                    created: T0,
                    ..Default::default()
                },
                &UserKey {
                    fingerprint: "ff".repeat(32),
                    added: T0,
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(id, 8, "ids continue after the highest existing one");
        s.set_meta("note", "kept").unwrap();
        s.close().unwrap();
        assert!(matches!(s.get_meta("note"), Err(StoreError::Closed)));
    }
    // A clean shutdown leaves one self-contained file.
    assert!(
        !dir.path().join("neo.db-wal").exists()
            || std::fs::metadata(dir.path().join("neo.db-wal"))
                .unwrap()
                .len()
                == 0
    );
    for _ in 0..2 {
        let s = Store::open_dir(dir.path()).unwrap();
        assert_eq!(s.schema_version().unwrap(), LATEST);
        assert_eq!(s.get_meta(META_SERVER_ID).unwrap(), FIXTURE_SERVER_ID);
        assert_eq!(s.get_meta("note").unwrap(), "kept");
        assert_eq!(s.channels().unwrap().len(), 4);
        assert_eq!(s.user_by_name("carol").unwrap().id, 8);
        assert_eq!(s.users().unwrap().len(), 3);
        // Dropped without close: the next open still works.
    }
}

#[test]
fn a_fresh_store_has_the_default_root_and_one_stable_server_id() {
    let dir = tempfile::tempdir().unwrap();
    let id1 = {
        let s = Store::open_dir(dir.path()).unwrap();
        let chs = s.channels().unwrap();
        assert_eq!(chs, vec![default_root()]);
        assert_eq!(s.acls().unwrap()[&ROOT_CHANNEL], default_root_acl());
        assert_eq!(s.schema_version().unwrap(), LATEST);
        assert_eq!(s.user_count().unwrap(), 0);
        s.get_meta(META_SERVER_ID).unwrap()
    };
    assert_eq!(id1.len(), 32);
    assert!(id1.bytes().all(|b| b.is_ascii_hexdigit()));
    let s = Store::open_dir(dir.path()).unwrap();
    assert_eq!(s.get_meta(META_SERVER_ID).unwrap(), id1);
}

#[test]
fn a_database_newer_than_this_server_is_refused() {
    let dir = copy_fixture(7);
    {
        let c = Connection::open(dir.path().join(FILE_NAME)).unwrap();
        c.execute("UPDATE meta SET value='99' WHERE key='schema_version'", [])
            .unwrap();
    }
    match Store::open_dir(dir.path()) {
        Err(e) => assert!(e.to_string().contains("newer"), "{e}"),
        Ok(_) => panic!("opened a newer database"),
    }
}

#[test]
fn a_failed_migration_leaves_the_old_version_in_place() {
    // Stopping early builds an older database; opening it later finishes the job.
    let dir = tempfile::tempdir().unwrap();
    drop(Store::open_with(&dir.path().join(FILE_NAME), 4).unwrap());
    let c = Connection::open(dir.path().join(FILE_NAME)).unwrap();
    let v: String = c
        .query_row(
            "SELECT value FROM meta WHERE key='schema_version'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(v, "4");
    drop(c);
    let s = Store::open_dir(dir.path()).unwrap();
    assert_eq!(s.schema_version().unwrap(), LATEST);
}

fn raw_schema_version(path: &Path) -> String {
    Connection::open(path)
        .unwrap()
        .query_row(
            "SELECT value FROM meta WHERE key='schema_version'",
            [],
            |r| r.get(0),
        )
        .unwrap()
}

#[test]
fn a_migration_that_fails_rolls_back_and_the_next_open_retries_it() {
    // An index named like the one 0007 creates is in its way: the
    // migration's ALTER TABLE runs, its CREATE INDEX fails, and the whole
    // migration rolls back (Go: one transaction per migration).
    let dir = copy_fixture(6);
    let path = dir.path().join(FILE_NAME);
    let c = Connection::open(&path).unwrap();
    c.execute_batch("CREATE INDEX blobs_pending ON blobs(created)")
        .unwrap();
    let before = row_counts(&c);
    drop(c);
    match Store::open_dir(dir.path()) {
        Err(e) => assert!(
            e.to_string().contains("migration 0007_blob_pending.sql"),
            "{e}"
        ),
        Ok(_) => panic!("the migration did not fail"),
    }
    let c = Connection::open(&path).unwrap();
    assert_eq!(raw_schema_version(&path), "6");
    assert!(
        !has_column(&c, "blobs", "pending_until"),
        "the ALTER TABLE was rolled back"
    );
    assert_eq!(row_counts(&c), before);
    // The obstacle gone, the next open runs the migration again.
    c.execute_batch("DROP INDEX blobs_pending").unwrap();
    drop(c);
    let s = Store::open_dir(dir.path()).unwrap();
    assert_eq!(s.schema_version().unwrap(), LATEST);
    assert_upgraded(&s, 6);
}

#[test]
fn a_failed_upgrade_keeps_the_migrations_before_the_one_that_failed() {
    // From schema 4, 0005 commits, 0006 fails (an index in the way of its
    // users_last_used): the database stays at 5, as Go leaves it.
    let dir = copy_fixture(4);
    let path = dir.path().join(FILE_NAME);
    Connection::open(&path)
        .unwrap()
        .execute_batch("CREATE INDEX users_last_used ON blobs(created)")
        .unwrap();
    let e = Store::open_dir(dir.path()).err().expect("0006 must fail");
    assert!(
        e.to_string().contains("migration 0006_user_last_used.sql"),
        "{e}"
    );
    assert_eq!(raw_schema_version(&path), "5");
    let c = Connection::open(&path).unwrap();
    assert!(has_column(&c, "guest_avatars", "last_used"), "0005 stays");
    assert!(!has_column(&c, "users", "last_used"), "0006 rolled back");
    c.execute_batch("DROP INDEX users_last_used").unwrap();
    drop(c);
    let s = Store::open_dir(dir.path()).unwrap();
    assert_upgraded(&s, 4);
}

#[test]
fn a_key_without_spki_bytes_is_stored_as_null_like_go() {
    // Go writes a nil SPKI as NULL; scripts/rust-port/store-roundtrip.sh
    // compares the rows each side writes.
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open_dir(dir.path()).unwrap();
    let id = s
        .create_user(
            &RegisteredUser {
                name: "nokey".into(),
                ..RegisteredUser::default()
            },
            &UserKey {
                fingerprint: "aa".into(),
                ..UserKey::default()
            },
        )
        .unwrap();
    s.add_key(&UserKey {
        fingerprint: "bb".into(),
        user_id: id,
        spki: vec![1],
        ..UserKey::default()
    })
    .unwrap();
    drop(s);
    let c = Connection::open(dir.path().join(FILE_NAME)).unwrap();
    let kinds: Vec<String> = c
        .prepare("SELECT typeof(spki) FROM user_keys ORDER BY fingerprint")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(|r| r.unwrap())
        .collect();
    assert_eq!(kinds, ["null", "blob"]);
    let s = Store::open_dir(dir.path()).unwrap();
    assert!(s.key_by_fingerprint("aa").unwrap().spki.is_empty());
}

#[test]
fn users_keys_and_names_follow_the_go_contract() {
    let dir = copy_fixture(7);
    let s = Store::open_dir(dir.path()).unwrap();
    let key = |fp: &str| UserKey {
        fingerprint: fp.into(),
        added: T0,
        ..Default::default()
    };
    // Names are unique case-insensitively; fingerprints too.
    let dup = RegisteredUser {
        name: "ALICE".into(),
        created: T0,
        ..Default::default()
    };
    assert!(matches!(
        s.create_user(&dup, &key(&"99".repeat(32))),
        Err(StoreError::Conflict)
    ));
    let other = RegisteredUser {
        name: "Dave".into(),
        created: T0,
        ..Default::default()
    };
    assert!(matches!(
        s.create_user(&other, &key(&"A1".repeat(32))),
        Err(StoreError::Conflict)
    ));
    // A refused registration leaves nothing behind.
    assert_eq!(s.user_count().unwrap(), 2);
    let id = s.create_user(&other, &key(&"99".repeat(32))).unwrap();
    assert_eq!(
        s.user(id).unwrap().last_used,
        T0,
        "zero last_used is stored as created"
    );
    // Keys: add, conflict, remove, never the last.
    s.add_key(&UserKey {
        user_id: id,
        ..key(&"98".repeat(32))
    })
    .unwrap();
    assert!(matches!(
        s.add_key(&UserKey {
            user_id: id,
            ..key(&"98".repeat(32))
        }),
        Err(StoreError::Conflict)
    ));
    assert!(matches!(
        s.add_key(&UserKey {
            user_id: 4242,
            ..key(&"97".repeat(32))
        }),
        Err(StoreError::NotFound)
    ));
    s.remove_key(&"98".repeat(32)).unwrap();
    assert!(matches!(
        s.remove_key(&"99".repeat(32)),
        Err(StoreError::Conflict)
    ));
    assert!(matches!(
        s.remove_key(&"00".repeat(32)),
        Err(StoreError::NotFound)
    ));
    // Batched lookups skip unknowns and sort by id.
    let by_ids = s.users_by_ids(&[id, 7, 1, 1, 555]).unwrap();
    assert_eq!(
        by_ids.iter().map(|u| u.id).collect::<Vec<_>>(),
        vec![1, 7, id]
    );
    let by_names = s.users_by_names(&["DAVE", "alice", "nobody"]).unwrap();
    assert_eq!(
        by_names.iter().map(|u| u.id).collect::<Vec<_>>(),
        vec![1, id]
    );
    // Touch raises last_used, never lowers it; unknown ids are ignored.
    s.touch_users(&[
        UserSeen {
            user_id: 1,
            last_seen: T0 + 1,
            last_channel: 2,
        },
        UserSeen {
            user_id: 777,
            last_seen: 5,
            last_channel: 0,
        },
    ])
    .unwrap();
    let a = s.user(1).unwrap();
    assert_eq!(
        (a.last_seen, a.last_channel, a.last_used),
        (T0 + 1, 2, T0 + 6_000_000_000)
    );
    // Update keeps created and last_used.
    let mut b = s.user(7).unwrap();
    b.name = "Bobby".into();
    b.comment = "hi".into();
    s.update_user(&b).unwrap();
    let b2 = s.user_by_name("bobby").unwrap();
    assert_eq!(
        (b2.created, b2.last_used, b2.comment.as_str()),
        (b.created, b.last_used, "hi")
    );
    assert!(matches!(s.user_by_name("bob"), Err(StoreError::NotFound)));
    // Deleting a user removes keys, memberships and user ACL entries.
    s.delete_user(1).unwrap();
    assert!(matches!(s.user(1), Err(StoreError::NotFound)));
    assert!(matches!(s.delete_user(1), Err(StoreError::NotFound)));
    assert!(s.user_keys(1).unwrap().is_empty());
    let acls = s.acls().unwrap();
    assert_eq!(acls[&1].entries.len(), 1, "the entry naming user 1 is gone");
    assert!(acls[&1].groups[0].add.is_empty());
    assert_eq!(acls[&1].groups[0].remove, vec![7]);
}

#[test]
fn channels_links_and_acls_follow_the_go_contract() {
    let dir = copy_fixture(7);
    let s = Store::open_dir(dir.path()).unwrap();
    assert!(matches!(
        s.delete_channels(&[0, 1]),
        Err(StoreError::Conflict)
    ));
    assert!(matches!(
        s.put_channel(&Channel {
            id: 5,
            temporary: true,
            ..Default::default()
        }),
        Err(StoreError::Conflict)
    ));
    // Upsert keeps links and ACLs.
    let mut lobby = s
        .channels()
        .unwrap()
        .into_iter()
        .find(|c| c.id == 1)
        .unwrap();
    lobby.name = "Lobby2".into();
    s.put_channel(&lobby).unwrap();
    assert_eq!(s.links().unwrap().len(), 1);
    assert_eq!(s.acls().unwrap()[&1].entries.len(), 2);
    // Links: normalised, idempotent, validated.
    s.add_link(ChannelLink { a: 2, b: 0 }).unwrap();
    s.add_link(ChannelLink { a: 0, b: 2 }).unwrap();
    assert_eq!(
        s.links().unwrap(),
        vec![ChannelLink { a: 0, b: 2 }, ChannelLink { a: 1, b: 2 }]
    );
    assert!(matches!(
        s.add_link(ChannelLink { a: 1, b: 1 }),
        Err(StoreError::Conflict)
    ));
    assert!(matches!(
        s.add_link(ChannelLink { a: 1, b: 99 }),
        Err(StoreError::NotFound)
    ));
    s.remove_link(ChannelLink { a: 2, b: 0 }).unwrap();
    s.remove_link(ChannelLink { a: 2, b: 0 }).unwrap();
    // SetACL replaces entries and groups; duplicates in a list collapse,
    // duplicate group names conflict, an unknown channel is not found.
    let acl = ChannelAcl {
        inherit_acl: false,
        entries: vec![AclEntry {
            apply_here: true,
            group: "x".into(),
            grant: 4,
            ..Default::default()
        }],
        groups: vec![Group {
            name: "g".into(),
            add: vec![3, 3, 4],
            remove: vec![9],
            ..Default::default()
        }],
    };
    s.set_acl(2, &acl).unwrap();
    let got = s.acls().unwrap()[&2].clone();
    assert_eq!(got.groups[0].add, vec![3, 4]);
    assert!(!got.inherit_acl);
    assert_eq!(got.entries, acl.entries);
    let twice = ChannelAcl {
        groups: vec![
            Group {
                name: "g".into(),
                ..Default::default()
            },
            Group {
                name: "g".into(),
                ..Default::default()
            },
        ],
        ..acl.clone()
    };
    assert!(matches!(s.set_acl(2, &twice), Err(StoreError::Conflict)));
    assert_eq!(
        s.acls().unwrap()[&2].groups.len(),
        1,
        "a refused SetACL changes nothing"
    );
    assert!(matches!(s.set_acl(77, &acl), Err(StoreError::NotFound)));
    // Deleting a subtree takes links, ACLs and groups with it.
    s.delete_channels(&[1, 2]).unwrap();
    assert_eq!(s.channels().unwrap().len(), 1);
    assert!(s.links().unwrap().is_empty());
    assert_eq!(s.acls().unwrap().len(), 1);
    // The group members of the deleted channels are gone too.
    let c = Connection::open(dir.path().join(FILE_NAME)).unwrap();
    let n: i64 = c
        .query_row("SELECT count(*) FROM group_members", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 0);
}

#[test]
fn bans_config_and_guest_avatars_follow_the_go_contract() {
    let dir = copy_fixture(7);
    let s = Store::open_dir(dir.path()).unwrap();
    // Config: atomic update.
    s.update_config_values(
        &[("a", "1"), ("max_users", "60")],
        &["welcome_text", "absent"],
    )
    .unwrap();
    let cv = s.config_values().unwrap();
    assert_eq!(
        cv.keys().cloned().collect::<Vec<_>>(),
        vec!["a", "max_users"]
    );
    assert_eq!(cv["max_users"], "60");
    s.set_config_value("b", "2").unwrap();
    s.delete_config_value("b").unwrap();
    assert!(matches!(s.get_meta("nope"), Err(StoreError::NotFound)));
    // Bans: replace, expire.
    let mut bans = s.bans().unwrap();
    assert_eq!(s.prune_expired_bans(T0 + 3_600_000_000_000 - 1).unwrap(), 0);
    bans.push(Ban {
        address: "10.0.0.0/8".into(),
        start: T0,
        duration: 10,
        ..Default::default()
    });
    s.set_bans(&bans).unwrap();
    assert_eq!(s.bans().unwrap(), bans);
    assert_eq!(s.prune_expired_bans(T0 + 3_600_000_000_000).unwrap(), 2);
    assert_eq!(s.bans().unwrap().len(), 1, "permanent bans stay");
    // Guest avatars: set, touch, prune by age and by count, forget.
    let h = |n: u8| -> Hash { [n; 32] };
    s.set_guest_avatar("AA", &h(1), 100).unwrap();
    s.set_guest_avatar("bb", &h(2), 200).unwrap();
    s.set_guest_avatar("cc", &h(3), 300).unwrap();
    s.touch_guest_avatar("AA", 400).unwrap();
    assert_eq!(s.guest_avatar("aa").unwrap(), h(1));
    assert_eq!(
        s.prune_guest_avatars(250, 0).unwrap(),
        1,
        "bb is the only one older than 250 apart from the fixture's"
    );
}

#[test]
fn blob_uploads_respect_the_limits_and_publish() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open_dir(dir.path()).unwrap();
    let blob = |n: u8, len: usize| Blob {
        hash: [n; 32],
        mime: "image/png".into(),
        data: vec![n; len],
        created: 0,
    };
    let lim = |now: i64| BlobUploadLimits {
        now,
        expires: now + 1000,
        max_bytes: 100,
        pending_bytes: 60,
        pending_count: 2,
        ..Default::default()
    };
    assert!(s.put_blob_upload(&blob(1, 50), &lim(10)).unwrap());
    // The same content again is not new and extends nothing beyond the limit.
    assert!(!s.put_blob_upload(&blob(1, 50), &lim(11)).unwrap());
    // Over the pending budget.
    assert!(matches!(
        s.put_blob_upload(&blob(2, 20), &lim(12)),
        Err(StoreError::PendingBlobsFull)
    ));
    // Over the total.
    let big = BlobUploadLimits {
        pending_bytes: 0,
        pending_count: 0,
        ..lim(12)
    };
    assert!(matches!(
        s.put_blob_upload(&blob(3, 60), &big),
        Err(StoreError::BlobStoreFull)
    ));
    // A pending blob is invisible when expired and cannot be used.
    assert!(matches!(
        s.use_blobs(&[[9; 32]], 20, false),
        Err(StoreError::NotFound)
    ));
    s.use_blobs(&[[1; 32], [1; 32]], 20, false).unwrap();
    assert!(matches!(
        s.use_blobs(&[[1; 32]], 5000, false),
        Err(StoreError::NotFound)
    ));
    // Publishing makes it permanent; expiry no longer touches it.
    s.use_blobs(&[[1; 32]], 30, true).unwrap();
    assert_eq!(s.prune_pending_blobs(1_000_000).unwrap(), 0);
    assert_eq!(s.get_blob(&[1; 32]).unwrap().data, vec![1; 50]);
    assert_eq!(s.blob_bytes().unwrap(), 50);
    assert_eq!(s.has_blobs(&[[1; 32], [2; 32]]).unwrap().len(), 1);
    // A pending blob that expires is reclaimed by the next upload, and pruning counts it.
    assert!(s.put_blob_upload(&blob(4, 10), &lim(40)).unwrap());
    assert_eq!(s.prune_pending_blobs(2000).unwrap(), 1);
    // Unused blobs go only past the cutoff.
    assert!(!s.delete_unused_blob(&[1; 32], 5).unwrap());
    // The fetch above refreshed last_used to the real clock, so only a later cutoff deletes it.
    assert!(s.delete_unused_blob(&[1; 32], now() + 1).unwrap());
    s.delete_blob(&[1; 32]).unwrap();
    assert_eq!(s.blob_bytes().unwrap(), 0);
}

#[test]
fn fold_name_matches_go() {
    assert_eq!(fold_name("Alice"), "alice");
    assert_eq!(fold_name("ALICE"), fold_name("alice"));
    // Simple case mapping, as Go's ToLower(ToUpper(s)): "ß" has no single-char upper case.
    assert_eq!(fold_name("Straße"), "straße");
    assert_eq!(fold_name("ǅ"), "ǆ");
    assert_eq!(fold_name("\u{130}x"), "ix");
}
