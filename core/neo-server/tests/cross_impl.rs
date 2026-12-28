//! The cross-implementation round trip with the Go store
//! (`server/internal/store/sqlite/crossimpl_test.go`): the same `seed`,
//! `mutate` and `dump` operations on one database file, chained by
//! `scripts/rust-port/store-roundtrip.sh` so each implementation reopens
//! what the other wrote. The dump is byte for byte the text the Go side
//! writes. Skipped without `NEO_XIMPL_OP`; `NEO_XIMPL_DB` is the database,
//! `NEO_XIMPL_OUT` the dump file.

use std::fmt::Write as _;
use std::path::Path;

use neo_server::store::*;

const T0: i64 = 1_700_000_000 * 1_000_000_000;
const T1: i64 = T0 + 1000 * 1_000_000_000;
const MAX_U32: i64 = u32::MAX as i64;
const HOUR: i64 = 3600 * 1_000_000_000;

fn h(n: u8) -> Hash {
    [n; 32]
}

fn hx(b: &[u8]) -> String {
    b.iter().map(|b| format!("{b:02x}")).collect()
}

fn sx(s: &str) -> String {
    hx(s.as_bytes())
}

fn ids(v: &[i64]) -> String {
    let parts: Vec<String> = v.iter().map(|i| i.to_string()).collect();
    format!("[{}]", parts.join(" "))
}

#[test]
fn cross_impl() {
    let Ok(op) = std::env::var("NEO_XIMPL_OP") else {
        eprintln!("NEO_XIMPL_OP not set (scripts/rust-port/store-roundtrip.sh): skipped");
        return;
    };
    let path = std::env::var("NEO_XIMPL_DB").expect("NEO_XIMPL_DB");
    if op == "open-fails" {
        // Opening must fail with an error containing NEO_XIMPL_WANT (a newer
        // schema, a migration that fails).
        let want = std::env::var("NEO_XIMPL_WANT").unwrap_or_default();
        match Store::open(Path::new(&path)) {
            Ok(_) => panic!("opened {path}; want an error containing {want:?}"),
            Err(e) => assert!(
                !want.is_empty() && e.to_string().contains(&want),
                "error {e:?} does not contain {want:?}"
            ),
        }
        return;
    }
    let s = Store::open(Path::new(&path)).unwrap();
    match op.as_str() {
        "seed" => seed(&s),
        "mutate" => mutate(&s),
        "dump" => {
            let out = std::env::var("NEO_XIMPL_OUT").expect("NEO_XIMPL_OUT");
            std::fs::write(out, dump(&s)).unwrap();
        }
        _ => panic!("unknown NEO_XIMPL_OP {op:?}"),
    }
    s.close().unwrap();
}

fn conflict<T: std::fmt::Debug>(r: Result<T>, what: &str) {
    assert!(matches!(r, Err(StoreError::Conflict)), "{what}: {r:?}");
}

fn not_found<T: std::fmt::Debug>(r: Result<T>, what: &str) {
    assert!(matches!(r, Err(StoreError::NotFound)), "{what}: {r:?}");
}

fn ch(id: i64, parent: i64, name: &str) -> Channel {
    Channel {
        id,
        parent,
        name: name.into(),
        inherit_acl: true,
        ..Channel::default()
    }
}

fn key(fp: &str, user_id: i64, spki: &[u8], added: i64, last_used: i64) -> UserKey {
    UserKey {
        fingerprint: fp.into(),
        user_id,
        spki: spki.to_vec(),
        added,
        last_used,
    }
}

fn blob(n: u8, mime: &str, data: &[u8], created: i64) -> Blob {
    Blob {
        hash: h(n),
        mime: mime.into(),
        data: data.to_vec(),
        created,
    }
}

fn seed(s: &Store) {
    s.set_meta(META_ADMIN_TOKEN_HASH, &"ab".repeat(32)).unwrap();
    s.set_meta("x.note", "héllo ☃ 'q\" \t end").unwrap();
    s.set_config_value("max-users", "50").unwrap();
    s.set_config_value("welcome-text", "<b>hi</b> ünïcödé")
        .unwrap();
    s.set_config_value("empty", "").unwrap();

    for c in [
        Channel {
            description: "d1".into(),
            description_hash: h(1),
            position: i32::MIN.into(),
            max_users: MAX_U32,
            ..ch(1, 0, "Lobby")
        },
        Channel {
            position: i32::MAX.into(),
            inherit_acl: false,
            ..ch(2, 1, "Sub ☃")
        },
        ch(3, 2, "Deep"),
        Channel {
            position: -1,
            max_users: 1,
            ..ch(MAX_U32, 0, "Max")
        },
        ch(5, 0, "Other"),
    ] {
        s.put_channel(&c).unwrap();
    }
    for (a, b) in [(5, 1), (3, MAX_U32), (2, 5), (1, 5)] {
        s.add_link(ChannelLink { a, b }).unwrap();
    }

    let users = [
        (
            RegisteredUser {
                name: "Alice".into(),
                comment: "c".into(),
                comment_hash: h(2),
                created: T0,
                last_channel: 1,
                ..RegisteredUser::default()
            },
            key("AA11", 0, &[1, 2, 3], T0, T0),
        ),
        (
            RegisteredUser {
                name: "Bøb Straße".into(),
                avatar_hash: h(3),
                created: T0 + 1,
                last_seen: T0 + 2,
                last_channel: MAX_U32,
                last_used: T0 + 5,
                ..RegisteredUser::default()
            },
            key("bb22", 0, &[4], T0 + 1, 0),
        ),
        (
            RegisteredUser {
                name: "Σίσυφος".into(),
                created: i64::MAX,
                last_seen: i64::MAX,
                ..RegisteredUser::default()
            },
            key("cc33", 0, &[], i64::MAX, i64::MAX),
        ),
    ];
    for (i, (u, k)) in users.iter().enumerate() {
        assert_eq!(s.create_user(u, k).unwrap(), i as i64 + 1);
    }
    s.add_key(&key("DD44", 1, &[5, 6], T0 + 3, T0 + 4)).unwrap();

    s.set_acl(
        1,
        &ChannelAcl {
            inherit_acl: false,
            entries: vec![
                AclEntry {
                    apply_here: true,
                    apply_subs: true,
                    group: "admin".into(),
                    grant: u64::MAX as i64,
                    ..AclEntry::default()
                },
                AclEntry {
                    apply_here: true,
                    user_id: Some(2),
                    grant: 0x8,
                    deny: 0x4,
                    ..AclEntry::default()
                },
                AclEntry {
                    apply_subs: true,
                    user_id: Some(MAX_U32),
                    deny: (1u64 << 63) as i64,
                    ..AclEntry::default()
                },
            ],
            groups: vec![
                Group {
                    name: "mods".into(),
                    inherit: true,
                    inheritable: true,
                    add: vec![1, MAX_U32, 2],
                    remove: vec![3],
                },
                Group {
                    name: "empty".into(),
                    ..Group::default()
                },
            ],
        },
    )
    .unwrap();
    s.set_acl(
        3,
        &ChannelAcl {
            inherit_acl: true,
            entries: vec![AclEntry {
                apply_here: true,
                group: "all".into(),
                grant: 0x8,
                deny: 0x4,
                ..AclEntry::default()
            }],
            groups: vec![Group {
                name: "g3".into(),
                inheritable: true,
                add: vec![2],
                remove: vec![1],
                ..Group::default()
            }],
        },
    )
    .unwrap();

    s.set_bans(&[
        Ban {
            address: "2001:DB8::1/64".into(),
            fingerprint: "FF".into(),
            name: "n".into(),
            reason: "r ☃".into(),
            start: T0,
            duration: HOUR,
            banned_by: "Alice".into(),
        },
        Ban {
            name: "x".into(),
            start: T0,
            ..Ban::default()
        },
        Ban {
            address: "10.0.0.1/8".into(),
            start: 1,
            duration: i64::MAX - 1,
            ..Ban::default()
        },
        Ban {
            address: "::ffff:1.2.3.4/128".into(),
            start: T0,
            duration: 1,
            ..Ban::default()
        },
    ])
    .unwrap();

    s.set_guest_avatar("GG55", &h(4), T0 + 10).unwrap();
    s.set_guest_avatar("gg66", &h(5), T0 + 20).unwrap();
    assert_eq!(
        s.classic_identity("0123abcd", &[9, 9, 9]).unwrap(),
        [9, 9, 9]
    );

    s.put_blob(&blob(10, "image/png", b"pub", T0)).unwrap();
    s.put_blob(&blob(13, "", b"", T0)).unwrap();
    for (n, data, expires) in [
        (11, &b"pending-long"[..], T0 + 1_000_000_000_000_000),
        (12, &b"pending-short"[..], T0 + 100),
    ] {
        let fresh = s
            .put_blob_upload(
                &blob(n, "text/plain", data, 0),
                &BlobUploadLimits {
                    now: T0,
                    expires,
                    pending_count: 2,
                    ..BlobUploadLimits::default()
                },
            )
            .unwrap();
        assert!(fresh, "upload {n}");
    }
    // The pending budget is full (two pending): refused, nothing stored.
    let r = s.put_blob_upload(
        &blob(15, "x", b"x", 0),
        &BlobUploadLimits {
            now: T0,
            expires: T0 + 1000,
            pending_count: 2,
            ..BlobUploadLimits::default()
        },
    );
    assert!(matches!(r, Err(StoreError::PendingBlobsFull)), "{r:?}");
}

fn mutate(s: &Store) {
    s.update_user(&RegisteredUser {
        id: 1,
        name: "ALICE renamed".into(),
        last_seen: T1,
        last_channel: 2,
        ..RegisteredUser::default()
    })
    .unwrap();
    s.touch_users(&[
        UserSeen {
            user_id: 2,
            last_seen: T1,
            last_channel: 3,
        },
        UserSeen {
            user_id: 999,
            last_seen: T1,
            last_channel: 0,
        },
    ])
    .unwrap();

    // Writes that fail leave nothing behind (no user, no key, no id used).
    let new = |name: &str| RegisteredUser {
        name: name.into(),
        created: T1,
        ..RegisteredUser::default()
    };
    conflict(
        s.create_user(&new("alice RENAMED"), &key("ee77", 0, &[], 0, 0)),
        "duplicate name",
    );
    conflict(
        s.create_user(&new("Dave"), &key("dd44", 0, &[], 0, 0)),
        "duplicate key",
    );
    not_found(s.key_by_fingerprint("ee77"), "a failed create left its key");
    let id = s
        .create_user(&new("Dave"), &key("EE88", 0, &[], T1, 0))
        .unwrap();
    assert_eq!(id, 4, "failed creates must not use ids");
    conflict(
        s.update_user(&RegisteredUser {
            id: 4,
            name: "bøb straße".into(),
            ..RegisteredUser::default()
        }),
        "rename onto a taken name",
    );
    not_found(
        s.update_user(&RegisteredUser {
            id: 999,
            name: "nobody".into(),
            ..RegisteredUser::default()
        }),
        "update of an unknown user",
    );
    not_found(
        s.add_key(&key("ff99", 999, &[], 0, 0)),
        "key for an unknown user",
    );
    conflict(s.remove_key("CC33"), "removing a last key");
    s.remove_key("aa11").unwrap();

    // Cascades: the user's keys, group memberships and user ACL entries.
    s.delete_user(2).unwrap();
    not_found(s.delete_user(2), "deleting a deleted user");
    // Cascades: links, ACL entries and groups of the subtree.
    s.delete_channels(&[2, 3, 12345]).unwrap();
    conflict(s.delete_channels(&[0]), "deleting the root");
    s.remove_link(ChannelLink { a: 5, b: 1 }).unwrap();
    s.remove_link(ChannelLink { a: 5, b: 1 }).unwrap();
    s.put_channel(&Channel {
        position: 7,
        inherit_acl: false,
        ..ch(5, MAX_U32, "Other moved")
    })
    .unwrap();

    s.update_config_values(&[("max-users", "60"), ("new", "v")], &["empty", "absent"])
        .unwrap();
    s.delete_meta("x.note").unwrap();

    assert_eq!(s.prune_expired_bans(T1).unwrap(), 1);

    s.use_blobs(&[h(11), h(11), h(10)], T1, true).unwrap();
    not_found(
        s.use_blobs(&[h(12)], T1, false),
        "an expired pending blob is usable",
    );
    assert_eq!(s.prune_pending_blobs(T1).unwrap(), 1);
    let fresh = s
        .put_blob_upload(
            &blob(14, "a/b", b"p14", T1 - 5),
            &BlobUploadLimits {
                now: T1,
                expires: T1 + 50,
                max_bytes: 1000,
                pending_bytes: 100,
                ..BlobUploadLimits::default()
            },
        )
        .unwrap();
    assert!(fresh, "upload 14");
    // Uploading published content again keeps it published, and is not new.
    let fresh = s
        .put_blob_upload(
            &blob(10, "", b"pub", 0),
            &BlobUploadLimits {
                now: T1 + 1,
                expires: T1 + 99,
                ..BlobUploadLimits::default()
            },
        )
        .unwrap();
    assert!(!fresh, "re-upload 10");
    let r = s.put_blob_upload(
        &blob(16, "", &[0; 2000], 0),
        &BlobUploadLimits {
            now: T1,
            expires: T1 + 50,
            max_bytes: 1000,
            ..BlobUploadLimits::default()
        },
    );
    assert!(matches!(r, Err(StoreError::BlobStoreFull)), "{r:?}");
    s.delete_pending_blob(&h(11)).unwrap(); // published: kept
    assert!(s.delete_unused_blob(&h(13), T0 + 1).unwrap());
    assert!(!s.delete_unused_blob(&h(10), T0 + 1).unwrap());

    s.touch_guest_avatar("gg55", T1).unwrap();
    assert_eq!(s.prune_guest_avatars(T0 + 30, 0).unwrap(), 1);
    assert_eq!(s.classic_identity("0123abcd", &[1]).unwrap(), [9, 9, 9]);
    s.set_acl(
        1,
        &ChannelAcl {
            inherit_acl: true,
            entries: vec![AclEntry {
                apply_here: true,
                group: "~sub_0".into(),
                grant: 0x400,
                ..AclEntry::default()
            }],
            groups: vec![Group {
                name: "mods".into(),
                add: vec![4],
                ..Group::default()
            }],
        },
    )
    .unwrap();
}

fn dump(s: &Store) -> String {
    let mut b = String::new();
    macro_rules! p {
        ($($a:tt)*) => {{ writeln!(b, $($a)*).unwrap(); }};
    }

    p!("schema {}", s.schema_version().unwrap());
    for k in [
        META_SERVER_ID,
        META_ADMIN_TOKEN_HASH,
        META_SCHEMA_VERSION,
        "x.note",
    ] {
        match s.get_meta(k) {
            Ok(v) => p!("meta {} {}", sx(k), sx(&v)),
            Err(StoreError::NotFound) => p!("meta {} -", sx(k)),
            Err(e) => panic!("{e}"),
        }
    }
    for (k, v) in s.config_values().unwrap() {
        p!("config {} {}", sx(&k), sx(&v));
    }

    for c in s.channels().unwrap() {
        p!(
            "channel {} {} {} {} {} {} {} {}",
            c.id,
            c.parent,
            sx(&c.name),
            sx(&c.description),
            hx(&c.description_hash),
            c.position,
            c.max_users,
            c.inherit_acl
        );
    }
    for l in s.links().unwrap() {
        p!("link {} {}", l.a, l.b);
    }
    for (id, a) in s.acls().unwrap() {
        p!("acl {} {}", id, a.inherit_acl);
        for (i, e) in a.entries.iter().enumerate() {
            let user = e.user_id.map_or("-".to_string(), |u| u.to_string());
            p!(
                "  entry {} {} {} {} {} {} {}",
                i,
                e.apply_here,
                e.apply_subs,
                user,
                sx(&e.group),
                e.grant as u64,
                e.deny as u64
            );
        }
        for (i, g) in a.groups.iter().enumerate() {
            p!(
                "  group {} {} {} {} add={} remove={}",
                i,
                sx(&g.name),
                g.inherit,
                g.inheritable,
                ids(&g.add),
                ids(&g.remove)
            );
        }
    }

    let us = s.users().unwrap();
    p!("users {}", s.user_count().unwrap());
    for u in &us {
        p!(
            "user {} {} {} {} {} {} {} {} {}",
            u.id,
            sx(&u.name),
            sx(&u.comment),
            hx(&u.comment_hash),
            hx(&u.avatar_hash),
            u.created,
            u.last_seen,
            u.last_channel,
            u.last_used
        );
        for k in s.user_keys(u.id).unwrap() {
            p!(
                "  key {} {} {} {} {}",
                sx(&k.fingerprint),
                k.user_id,
                hx(&k.spki),
                k.added,
                k.last_used
            );
        }
    }
    for name in [
        "alice renamed",
        "BØB STRASSE",
        "bøb straße",
        "ΣΊΣΥΦΟΣ",
        "σίσυφοσ",
        "dave",
        "nobody",
    ] {
        match s.user_by_name(name) {
            Ok(u) => p!("byname {} {}", sx(name), u.id),
            Err(StoreError::NotFound) => p!("byname {} -", sx(name)),
            Err(e) => panic!("{e}"),
        }
    }
    for fp in ["AA11", "bb22", "CC33", "dd44", "ee88", "ee77"] {
        match s.key_by_fingerprint(fp) {
            Ok(k) => p!("bykey {} {}", fp, k.user_id),
            Err(StoreError::NotFound) => p!("bykey {} -", fp),
            Err(e) => panic!("{e}"),
        }
    }
    for (id, n) in s.key_counts().unwrap() {
        p!("keycount {} {}", id, n);
    }
    let by_ids: Vec<i64> = s
        .users_by_ids(&[4, 1, 999, 3])
        .unwrap()
        .iter()
        .map(|u| u.id)
        .collect();
    let by_names: Vec<i64> = s
        .users_by_names(&["DAVE", "σίσυφοσ", "nobody"])
        .unwrap()
        .iter()
        .map(|u| u.id)
        .collect();
    p!("byids {} byname {}", ids(&by_ids), ids(&by_names));

    for bn in s.bans().unwrap() {
        p!(
            "ban {} {} {} {} {} {} {}",
            sx(&bn.address),
            sx(&bn.fingerprint),
            sx(&bn.name),
            sx(&bn.reason),
            bn.start,
            bn.duration,
            sx(&bn.banned_by)
        );
    }

    for fp in ["gg55", "GG66"] {
        p!("guest {} {}", fp, hx(&s.guest_avatar(fp).unwrap()));
    }
    for g in s.guest_avatars().unwrap() {
        p!("guestavatar {}", hx(&g));
    }

    for m in s.blob_info().unwrap() {
        p!(
            "blob {} {} {} {} {} {}",
            hx(&m.hash),
            sx(&m.mime),
            m.size,
            m.created,
            m.last_used,
            m.pending_until
        );
    }
    p!("blobbytes {}", s.blob_bytes().unwrap());
    let all: Vec<Hash> = (10..=16).map(h).collect();
    let has = s.has_blobs(&all).unwrap();
    let present: Vec<String> = all
        .iter()
        .filter(|x| has.contains(*x))
        .map(|x| format!("{:02x}", x[0]))
        .collect();
    p!("hasblobs {}", present.join(","));
    b
}
