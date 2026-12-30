//! Parity of the Rust name rules with Go's: `SanitiseName`, the username
//! regular expression (RE2: `.` and classes over runes, `\w \d \s \b` ASCII
//! only, `\Q..\E`, `\pL`), `sameName` and the link code normaliser. The
//! expectations are data the Go package writes
//! (`server/internal/state/parity_fixtures_test.go`), hex of UTF-8 per field.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use neo_server::config::compile_full;
use neo_server::state::{norm_link_code, same_name, sanitise_name};

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../server/internal/state/testdata/names")
}

fn unhex(s: &str) -> String {
    let b: Vec<u8> = (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect();
    String::from_utf8(b).unwrap()
}

fn rows(name: &str) -> Vec<Vec<String>> {
    std::fs::read_to_string(root().join(name))
        .unwrap()
        .lines()
        .map(|l| l.split('\t').map(str::to_string).collect())
        .collect()
}

#[test]
fn sanitise_name_equals_go() {
    let rows = rows("sanitise.tsv");
    assert!(rows.len() > 100);
    for r in rows {
        let (input, want) = (unhex(&r[0]), unhex(&r[1]));
        assert_eq!(sanitise_name(&input), want, "input {input:?}");
    }
}

#[test]
fn same_name_equals_go() {
    let rows = rows("same_name.tsv");
    assert!(rows.len() > 10_000);
    let mut bad = Vec::new();
    for r in rows {
        let (a, b) = (unhex(&r[0]), unhex(&r[1]));
        if same_name(&a, &b) != (r[2] == "1") {
            bad.push(format!("{a:?} vs {b:?}: Go says {}", r[2]));
        }
    }
    assert!(bad.is_empty(), "{} differ:\n{}", bad.len(), bad.join("\n"));
}

#[test]
fn username_regex_equals_go() {
    let mut accepted: BTreeMap<String, Option<regex::bytes::Regex>> = BTreeMap::new();
    let mut bad = Vec::new();
    let mut matched = 0;
    for r in rows("username_regex.tsv") {
        let pat = unhex(&r[1]);
        match r[0].as_str() {
            "P" => {
                let got = compile_full(&pat);
                if got.is_ok() != (r[2] == "ok") {
                    bad.push(format!(
                        "pattern {pat:?}: Go {}, Rust {:?}",
                        r[2],
                        got.as_ref().err()
                    ));
                }
                accepted.insert(pat, got.ok());
            }
            _ => {
                let name = unhex(&r[2]);
                let Some(Some(re)) = accepted.get(&pat) else {
                    continue;
                };
                matched += 1;
                if re.is_match(name.as_bytes()) != (r[3] == "1") {
                    bad.push(format!("pattern {pat:?} on {name:?}: Go says {}", r[3]));
                }
            }
        }
    }
    assert!(matched > 10_000);
    assert!(bad.is_empty(), "{} differ:\n{}", bad.len(), bad.join("\n"));
}

#[test]
fn link_codes_are_normalised_like_go() {
    for r in rows("link_code.tsv") {
        let (input, want) = (unhex(&r[0]), unhex(&r[1]));
        assert_eq!(norm_link_code(&input), want, "input {input:?}");
    }
}

#[test]
fn fold_key_groups_are_gos_simple_fold_orbits() {
    use std::collections::BTreeSet;
    let mut orbits: BTreeMap<char, BTreeSet<char>> = BTreeMap::new();
    for r in rows("simple_fold.tsv") {
        let cp = |h: &str| char::from_u32(u32::from_str_radix(h, 16).unwrap()).unwrap();
        orbits.insert(cp(&r[0]), r[1].split(',').map(cp).collect());
    }
    assert!(orbits.len() > 2000);
    let mut groups: BTreeMap<char, BTreeSet<char>> = BTreeMap::new();
    for c in (0..=0x10ffff).filter_map(char::from_u32) {
        groups
            .entry(neo_server::state::fold_key(c))
            .or_default()
            .insert(c);
    }
    let mut bad = Vec::new();
    for c in (0..=0x10ffff).filter_map(char::from_u32) {
        let got = &groups[&neo_server::state::fold_key(c)];
        let want = orbits
            .get(&c)
            .cloned()
            .unwrap_or_else(|| BTreeSet::from([c]));
        if *got != want {
            bad.push(format!(
                "{c:?} (U+{:04X}): Go {want:?}, Rust {got:?}",
                c as u32
            ));
        }
    }
    assert!(
        bad.is_empty(),
        "{} differ:\n{}",
        bad.len(),
        bad[..bad.len().min(20)].join("\n")
    );
}
