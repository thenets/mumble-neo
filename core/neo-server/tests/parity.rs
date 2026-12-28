//! Parity of the Rust store with the Go store where text and addresses are
//! involved: Unicode names and ban addresses. The expectations are data the Go
//! package writes (`server/internal/store/sqlite/parity_fixtures_test.go`):
//!
//! * `fold.tsv`: every code point `store.FoldName` changes;
//! * `ban_addresses.tsv`: what `netip.ParsePrefix(...).String()` gives, or `!`;
//! * `unicode/neo.db`: a database the Go store wrote with such names and bans.

use std::path::{Path, PathBuf};

use neo_server::store::*;
use rusqlite::Connection;

const T0: i64 = 1_700_000_000 * 1_000_000_000;

fn fixture_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../server/internal/store/sqlite/testdata/storage")
}

fn read_table(name: &str) -> Vec<(String, String)> {
    let raw = std::fs::read_to_string(fixture_root().join(name)).unwrap();
    raw.strip_suffix('\n')
        .unwrap()
        .split('\n')
        .map(|l| {
            let (a, b) = l.split_once('\t').unwrap();
            (a.to_string(), b.to_string())
        })
        .collect()
}

fn copy_unicode() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    std::fs::copy(
        fixture_root().join("unicode").join(FILE_NAME),
        dir.path().join(FILE_NAME),
    )
    .unwrap();
    dir
}

fn key(fp: &str) -> UserKey {
    UserKey {
        fingerprint: fp.into(),
        added: T0,
        ..Default::default()
    }
}

fn user(name: &str) -> RegisteredUser {
    RegisteredUser {
        name: name.into(),
        created: T0,
        ..Default::default()
    }
}

#[test]
fn fold_name_equals_gos_for_every_code_point() {
    let table: std::collections::BTreeMap<u32, String> = read_table("fold.tsv")
        .into_iter()
        .map(|(cp, to)| {
            (
                u32::from_str_radix(&cp, 16).unwrap(),
                to.split(' ')
                    .map(|h| char::from_u32(u32::from_str_radix(h, 16).unwrap()).unwrap())
                    .collect(),
            )
        })
        .collect();
    assert!(table.len() > 1000, "the table is the whole Unicode range");
    let mut bad = Vec::new();
    for cp in 0..=0x10FFFFu32 {
        let Some(c) = char::from_u32(cp) else {
            continue;
        };
        let s = c.to_string();
        let want = table.get(&cp).cloned().unwrap_or_else(|| s.clone());
        if fold_name(&s) != want {
            bad.push(format!("U+{cp:04X}: {:?} want {:?}", fold_name(&s), want));
        }
    }
    assert!(
        bad.is_empty(),
        "{} code points fold differently:\n{}",
        bad.len(),
        bad[..bad.len().min(20)].join("\n")
    );
    // Folding is per character, so strings follow.
    assert_eq!(fold_name("ΟΔΥΣΣΕΥΣ"), fold_name("οδυσσευς"));
}

#[test]
fn ban_addresses_canonicalise_like_netip() {
    for (input, want) in read_table("ban_addresses.tsv") {
        let got = canonical_ban_address(&input);
        if want == "!" {
            assert!(got.is_none(), "{input:?} is not a prefix, got {got:?}");
        } else {
            assert_eq!(got.as_deref(), Some(want.as_str()), "{input:?}");
        }
    }
    assert_eq!(canonical_ban_address(""), None, "empty means no address");
}

#[test]
fn a_go_written_unicode_database_is_read_and_looked_up() {
    let dir = copy_unicode();
    let s = Store::open_dir(dir.path()).unwrap();
    let users = s.users().unwrap();
    assert_eq!(users.len(), 14);
    // The fold Go stored is the fold Rust computes, for every name.
    let c = Connection::open(dir.path().join(FILE_NAME)).unwrap();
    for u in &users {
        let stored: String = c
            .query_row("SELECT name_fold FROM users WHERE id=?", [u.id], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(stored, fold_name(&u.name), "{:?}", u.name);
        assert_eq!(s.user_by_name(&u.name).unwrap().id, u.id);
    }
    for (query, id) in [
        ("STRAßE", 1),
        ("οδυσσευς", 2),
        ("ISTANBUL", 3),
        ("ǄEMAL", 4),
        ("ǆemal", 4),
        ("kelvin", 5),
        ("ᾀδης", 6),
        ("ÜNÏCODE", 8),
        ("გამარჯობა", 12),
        ("ꭰ", 13),
    ] {
        match s.user_by_name(query) {
            Ok(u) => assert_eq!(u.id, id, "{query}"),
            Err(e) => panic!("{query}: {e}"),
        }
    }
    // No full case mapping: "ß" is not "ss".
    assert!(matches!(
        s.user_by_name("STRASSE"),
        Err(StoreError::NotFound)
    ));
    let by_names = s.users_by_names(&["ǄEMAL", "日本語", "nobody"]).unwrap();
    assert_eq!(
        by_names.iter().map(|u| u.id).collect::<Vec<_>>(),
        vec![4, 7]
    );
    // Registering a name that folds to a Go-written one is a conflict.
    for (n, fp) in [("straßE", "02"), ("İSTANBUL", "03"), ("ǄEMAL", "05")] {
        let r = s.create_user(&user(n), &key(&fp.repeat(32)));
        assert!(matches!(r, Err(StoreError::Conflict)), "{n}: {r:?}");
    }
    s.create_user(&user("STRASSE"), &key(&"04".repeat(32)))
        .unwrap();
}

#[test]
fn a_go_written_ban_list_reads_back_and_round_trips() {
    let dir = copy_unicode();
    let s = Store::open_dir(dir.path()).unwrap();
    let bans = s.bans().unwrap();
    let addrs: Vec<&str> = bans.iter().map(|b| b.address.as_str()).collect();
    assert_eq!(
        addrs,
        vec![
            "2001:db8::1/64",
            "::ffff:1.2.3.4/128",
            "10.0.0.1/8",
            "1::2:0:0:3/64",
            ""
        ]
    );
    assert_eq!(
        (
            bans[0].name.as_str(),
            bans[0].reason.as_str(),
            bans[0].banned_by.as_str()
        ),
        ("Ünï", "ß", "Ålice")
    );
    s.set_bans(&bans).unwrap();
    assert_eq!(s.bans().unwrap(), bans);
}

#[test]
fn set_bans_stores_the_canonical_text_and_refuses_what_go_could_not_hold() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open_dir(dir.path()).unwrap();
    let ban = |a: &str| Ban {
        address: a.into(),
        start: T0,
        ..Default::default()
    };
    s.set_bans(&[ban("2001:DB8::1/64"), ban("0:0:0:0:0:0:0:1/128"), ban("")])
        .unwrap();
    let raw = Connection::open(dir.path().join(FILE_NAME)).unwrap();
    let stored: Vec<String> = raw
        .prepare("SELECT address FROM bans ORDER BY id")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(|r| r.unwrap())
        .collect();
    assert_eq!(stored, vec!["2001:db8::1/64", "::1/128", ""]);
    for bad in ["1.2.3.4", "1.2.3.4/33", "fe80::1%eth0/64", " 1.2.3.4/8"] {
        let r = s.set_bans(&[ban("10.0.0.0/8"), ban(bad)]);
        assert!(
            matches!(r, Err(StoreError::InvalidAddress(_))),
            "{bad:?}: {r:?}"
        );
    }
    // A refused list changes nothing.
    assert_eq!(s.bans().unwrap().len(), 3);
}

#[test]
fn a_stored_address_that_is_not_a_prefix_fails_the_read_as_in_go() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open_dir(dir.path()).unwrap();
    let raw = Connection::open(dir.path().join(FILE_NAME)).unwrap();
    raw.execute(
        "INSERT INTO bans(address, fingerprint, name, reason, start, duration) VALUES('2001:DB8:0:0:0:0:0:1/64','','','',0,0)",
        [],
    )
    .unwrap();
    // Not canonical on disk: read back in Go's text form.
    assert_eq!(s.bans().unwrap()[0].address, "2001:db8::1/64");
    raw.execute(
        "INSERT INTO bans(address, fingerprint, name, reason, start, duration) VALUES('not-an-address','','','',0,0)",
        [],
    )
    .unwrap();
    let e = s.bans().unwrap_err();
    assert!(
        e.to_string().contains("ban address \"not-an-address\""),
        "{e}"
    );
}

#[test]
fn text_that_is_not_utf8_is_read_not_refused() {
    // Go reads any bytes; its fold sees U+FFFD for them.
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open_dir(dir.path()).unwrap();
    let raw = Connection::open(dir.path().join(FILE_NAME)).unwrap();
    raw.execute(
        "INSERT INTO users(id, name, name_fold, comment, created) VALUES(5, CAST(x'41ff42' AS TEXT), 'a\u{fffd}b', CAST(x'c3' AS TEXT), 1)",
        [],
    )
    .unwrap();
    raw.execute(
        "INSERT INTO channels(id, parent, name) VALUES(9, 0, CAST(x'e9' AS TEXT))",
        [],
    )
    .unwrap();
    let u = s.user(5).unwrap();
    assert_eq!(
        (u.name.as_str(), u.comment.as_str()),
        ("A\u{fffd}B", "\u{fffd}")
    );
    assert_eq!(s.users().unwrap().len(), 1);
    assert_eq!(s.user_by_name("A\u{fffd}b").unwrap().id, 5);
    assert_eq!(s.channels().unwrap().last().unwrap().name, "\u{fffd}");
}

#[test]
fn values_go_could_not_read_back_are_refused_on_write() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open_dir(dir.path()).unwrap();
    let ch = |f: fn(&mut Channel)| {
        let mut c = Channel {
            id: 3,
            parent: 0,
            name: "x".into(),
            inherit_acl: true,
            ..Default::default()
        };
        f(&mut c);
        c
    };
    s.put_channel(&ch(|_| {})).unwrap();
    s.put_channel(&ch(|c| {
        c.id = u32::MAX as i64;
        c.max_users = u32::MAX as i64;
        c.position = i32::MIN as i64;
    }))
    .unwrap();
    for bad in [
        ch(|c| c.id = -1),
        ch(|c| c.id = 1 << 32),
        ch(|c| c.parent = -1),
        ch(|c| c.max_users = -1),
        ch(|c| c.max_users = 1 << 32),
        ch(|c| c.position = i32::MAX as i64 + 1),
    ] {
        assert!(
            matches!(s.put_channel(&bad), Err(StoreError::OutOfRange(_))),
            "{bad:?}"
        );
    }
    let acl = ChannelAcl {
        inherit_acl: true,
        entries: vec![AclEntry {
            apply_here: true,
            user_id: Some(-5),
            ..Default::default()
        }],
        groups: vec![],
    };
    assert!(matches!(s.set_acl(3, &acl), Err(StoreError::OutOfRange(_))));
    let mut u = user("Eve");
    u.last_channel = -1;
    assert!(matches!(
        s.create_user(&u, &key(&"05".repeat(32))),
        Err(StoreError::OutOfRange(_))
    ));
    assert_eq!(s.user_count().unwrap(), 0);
}

#[test]
fn fingerprints_are_lowercased_per_character_like_go() {
    assert_eq!(norm_fp("ABCdef09"), "abcdef09");
    // Go: strings.ToLower maps "İ" to "i" and "Σ" to "σ" (never "ς"), with no context.
    assert_eq!(norm_fp("\u{130}"), "i");
    assert_eq!(norm_fp("ΑΣ"), "ασ");
}
