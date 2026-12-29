//! The offline admin subcommands, which work straight on `<data-dir>/neo.db`
//! (Go: `server/cmd/mumble-neo/admin.go`):
//!
//! ```text
//! mumble-neo admin grant <fingerprint> [-name NAME] [-data-dir DIR]
//! mumble-neo admin users [-data-dir DIR]
//! mumble-neo admin channel <name> [-parent ID] [-data-dir DIR]
//! mumble-neo admin settings [-reset NAME,...|all] [-data-dir DIR]
//! ```
//!
//! They change the database only; a running server keeps what it loaded, so
//! they are run while it is stopped (or it is restarted afterwards). The
//! flags are read as Go's `flag` package reads them, before or after the
//! positional argument; `-data-dir` falls back to `MUMBLE_NEO_DATA_DIR`, then
//! `data`. The output and the error messages are Go's; the binary prints an
//! error as `mumble-neo: <error>` and exits with 1.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::Path;

use crate::config;
use crate::relay::go_quote;
use crate::state;
use crate::store::{self, Store};

pub const USAGE: &str = "usage:
  mumble-neo admin grant <fingerprint> [-name NAME] [-data-dir DIR]
      register the identity (as NAME, when it is not registered yet) and add
      it to the root channel's admin group
  mumble-neo admin users [-data-dir DIR]
      list registered users
  mumble-neo admin channel <name> [-parent ID] [-data-dir DIR]
      create a permanent channel (under root unless -parent), e.g. to carry
      over a murmur's channels; prints its id. Stop the server first.
  mumble-neo admin settings [-reset NAME,...|all] [-data-dir DIR]
      list the server settings an admin changed at runtime (they win over
      the flags); -reset forgets the named ones (flag or field names, e.g.
      max-users or max_users), or all, so they follow their flags again.
      Restart a running server to apply a reset.";

/// The flags of every admin subcommand.
struct Flags {
    data_dir: String,
    name: String,
    parent: u64,
    reset: String,
}

/// Go's `strconv.ParseUint(s, 0, 64)` with its error texts.
pub(crate) fn parse_uint(s0: &str) -> Result<u64, &'static str> {
    const SYNTAX: &str = "parse error";
    if s0.is_empty() {
        return Err(SYNTAX);
    }
    let b = s0.as_bytes();
    let (mut s, radix) = (b, 10u64);
    let radix = if b[0] == b'0' {
        match b.get(1).map(u8::to_ascii_lowercase) {
            Some(b'b') if b.len() >= 3 => {
                s = &b[2..];
                2
            }
            Some(b'o') if b.len() >= 3 => {
                s = &b[2..];
                8
            }
            Some(b'x') if b.len() >= 3 => {
                s = &b[2..];
                16
            }
            _ => {
                s = &b[1..];
                8
            }
        }
    } else {
        radix
    };
    let (mut n, mut underscores) = (0u64, false);
    for &c in s {
        let d = match c {
            b'_' => {
                underscores = true;
                continue;
            }
            b'0'..=b'9' => u64::from(c - b'0'),
            b'a'..=b'z' | b'A'..=b'Z' => u64::from(c.to_ascii_lowercase() - b'a') + 10,
            _ => return Err(SYNTAX),
        };
        if d >= radix {
            return Err(SYNTAX);
        }
        n = n
            .checked_mul(radix)
            .and_then(|n| n.checked_add(d))
            .ok_or("value out of range")?;
    }
    if underscores && !underscore_ok(s0) {
        return Err(SYNTAX);
    }
    Ok(n)
}

/// Go's `underscoreOK`: underscores only separate digits (a base prefix
/// counts as one).
fn underscore_ok(s: &str) -> bool {
    let s = s.as_bytes();
    let (mut saw, mut i, mut hex) = (b'^', 0, false);
    if s.len() >= 2 && s[0] == b'0' && matches!(s[1].to_ascii_lowercase(), b'b' | b'o' | b'x') {
        (i, saw, hex) = (2, b'0', s[1].to_ascii_lowercase() == b'x');
    }
    while i < s.len() {
        let c = s[i];
        i += 1;
        if c.is_ascii_digit() || hex && c.to_ascii_lowercase().is_ascii_hexdigit() {
            saw = b'0';
            continue;
        }
        if c == b'_' {
            if saw != b'0' {
                return false;
            }
            saw = b'_';
            continue;
        }
        if saw == b'_' {
            return false;
        }
        saw = b'!';
    }
    saw != b'_'
}

impl Flags {
    /// Parses flags up to the first argument that is not one (or after
    /// `--`), as Go's `FlagSet.Parse`; returns how many arguments it used.
    fn parse(&mut self, args: &[String]) -> Result<usize, String> {
        let mut i = 0;
        while i < args.len() {
            let s = &args[i];
            if s.len() < 2 || !s.starts_with('-') {
                break;
            }
            let mut minuses = 1;
            if s.as_bytes()[1] == b'-' {
                minuses = 2;
                if s.len() == 2 {
                    return Ok(i + 1);
                }
            }
            let name = &s[minuses..];
            if name.is_empty() || name.starts_with('-') || name.starts_with('=') {
                return Err(format!("bad flag syntax: {s}"));
            }
            i += 1;
            let (name, inline) = match name.split_once('=') {
                Some((n, v)) => (n, Some(v.to_string())),
                None => (name, None),
            };
            if !matches!(name, "data-dir" | "name" | "parent" | "reset") {
                if name == "help" || name == "h" {
                    return Err("flag: help requested".into());
                }
                return Err(format!("flag provided but not defined: -{name}"));
            }
            let value = match inline {
                Some(v) => v,
                None if i < args.len() => {
                    i += 1;
                    args[i - 1].clone()
                }
                None => return Err(format!("flag needs an argument: -{name}")),
            };
            match name {
                "data-dir" => self.data_dir = value,
                "name" => self.name = value,
                "reset" => self.reset = value,
                _ => {
                    self.parent = parse_uint(&value).map_err(|e| {
                        format!("invalid value {} for flag -{name}: {e}", go_quote(&value))
                    })?
                }
            }
        }
        Ok(i)
    }

    /// Flags that may come before or after positional arguments
    /// (`grant <fp> -name x`; Go: `parseInterspersed`); the positional ones.
    fn parse_interspersed(&mut self, mut args: &[String]) -> Result<Vec<String>, String> {
        let mut pos = Vec::new();
        loop {
            let used = self.parse(args)?;
            args = &args[used..];
            match args.split_first() {
                None => return Ok(pos),
                Some((first, rest)) => {
                    pos.push(first.clone());
                    args = rest;
                }
            }
        }
    }
}

use crate::gopath::path_error;

/// Opens `<dir>/neo.db`, which must exist; `hint` follows the directory in
/// the error, and the file is named as Go's `filepath.Join` writes it
/// (`./data` gives `data/neo.db`).
fn open_existing(dir: &str, hint: &str) -> Result<Store, String> {
    let db = crate::gopath::join_path(Path::new(dir), store::FILE_NAME);
    if let Err(e) = std::fs::metadata(&db) {
        return Err(format!(
            "no database in {dir}{hint}: {}",
            path_error("stat", &db, &e)
        ));
    }
    Store::open_dir(Path::new(dir)).map_err(|e| e.to_string())
}

/// Runs `mumble-neo admin <args>`, writing what it reports to `out`. `env`
/// reads the environment and `now` is the time (ns since the Unix epoch)
/// recorded on a new account.
pub fn run(
    args: &[String],
    out: &mut dyn Write,
    env: &dyn Fn(&str) -> Option<String>,
    now: i64,
) -> Result<(), String> {
    let Some((cmd, rest)) = args.split_first() else {
        return Err(USAGE.into());
    };
    let mut f = Flags {
        data_dir: env("MUMBLE_NEO_DATA_DIR")
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "data".into()),
        name: String::new(),
        parent: store::ROOT_CHANNEL as u64,
        reset: String::new(),
    };
    let pos = f
        .parse_interspersed(rest)
        .map_err(|e| format!("{e}\n{USAGE}"))?;
    let w = |out: &mut dyn Write, s: String| out.write_all(s.as_bytes()).map_err(|e| e.to_string());
    match cmd.as_str() {
        "grant" => {
            let [fp] = pos.as_slice() else {
                return Err(USAGE.into());
            };
            let fp = fp.trim().replace(':', "").to_lowercase();
            let dir = Path::new(&f.data_dir);
            make_dir(dir)?;
            let st = Store::open_dir(dir).map_err(|e| e.to_string())?;
            let (uid, created) = state::grant_admin_in_store(&st, &fp, &f.name, now)?;
            let u = st.user(uid).map_err(|e| e.to_string())?;
            let verb = if created { "new" } else { "existing" };
            let line = format!(
                "{fp} is now an admin ({verb} user {uid} {}); restart a running server to apply it\n",
                go_quote(&u.name)
            );
            let _ = st.close();
            w(out, line)
        }
        "channel" => {
            let name = match pos.as_slice() {
                [n] if !n.trim().is_empty() => n.trim(),
                _ => return Err(USAGE.into()),
            };
            let st = open_existing(&f.data_dir, " (start the server once first)")?;
            let id = add_channel(&st, name, f.parent as i64)?;
            let _ = st.close();
            w(out, format!("channel {id} {} created\n", go_quote(name)))
        }
        "users" => {
            if !pos.is_empty() {
                return Err(USAGE.into());
            }
            let st = open_existing(&f.data_dir, "")?;
            let text = list_users(&st)?;
            let _ = st.close();
            w(out, text)
        }
        "settings" => {
            if !pos.is_empty() {
                return Err(USAGE.into());
            }
            let st = open_existing(&f.data_dir, "")?;
            let text = if f.reset.is_empty() {
                list_settings(&st)
            } else {
                reset_settings(&st, &f.reset)
            };
            let _ = st.close();
            w(out, text?)
        }
        _ => Err(format!(
            "unknown admin subcommand {}\n{USAGE}",
            go_quote(cmd)
        )),
    }
}

/// Go's `os.MkdirAll(dir, 0o700)`.
fn make_dir(dir: &Path) -> Result<(), String> {
    let mut b = std::fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
    b.create(dir).map_err(|e| path_error("mkdir", dir, &e))
}

/// Go's `strings.EqualFold`.
fn equal_fold(a: &str, b: &str) -> bool {
    a.chars().count() == b.chars().count()
        && a.chars()
            .zip(b.chars())
            .all(|(x, y)| state::fold_key(x) == state::fold_key(y))
}

/// Stores a permanent channel under `parent` with the next free id; a
/// sibling of the same name is refused, as the server would (Go:
/// `addChannel`).
fn add_channel(
    st: &Store,
    name: &str,
    parent: store::ChannelId,
) -> Result<store::ChannelId, String> {
    let chans = st.channels().map_err(|e| e.to_string())?;
    let mut next = 0;
    let mut found = false;
    for c in &chans {
        next = next.max(c.id + 1);
        if c.id == parent {
            found = true;
        }
        if c.id != store::ROOT_CHANNEL && c.parent == parent && equal_fold(&c.name, name) {
            return Err(format!(
                "channel {parent} already has a channel named {}",
                go_quote(name)
            ));
        }
    }
    if !found {
        return Err(format!("no channel {parent}"));
    }
    st.put_channel(&store::Channel {
        id: next,
        parent,
        name: name.into(),
        inherit_acl: true,
        ..Default::default()
    })
    .map_err(|e| e.to_string())?;
    Ok(next)
}

/// Every registered user with its key count, whether it is in root's admin
/// group and when it was last seen (Go: `listUsers`).
fn list_users(st: &Store) -> Result<String, String> {
    let mut users = st.users().map_err(|e| e.to_string())?;
    let acls = st.acls().map_err(|e| e.to_string())?;
    let mut admins: &[store::UserId] = &[];
    if let Some(root) = acls.get(&store::ROOT_CHANNEL) {
        for g in &root.groups {
            if g.name == store::ADMIN_GROUP {
                admins = &g.add;
            }
        }
    }
    users.sort_by_key(|u| u.id);
    let mut lines = vec!["ID\tNAME\tKEYS\tADMIN\tLAST SEEN".to_string()];
    for u in &users {
        let keys = st.user_keys(u.id).map_err(|e| e.to_string())?;
        let seen = if u.last_seen == 0 {
            "never".to_string()
        } else {
            crate::certs::rfc3339_secs(u.last_seen.div_euclid(1_000_000_000))
        };
        let admin = if admins.contains(&u.id) { "yes" } else { "" };
        lines.push(format!(
            "{}\t{}\t{}\t{admin}\t{seen}",
            u.id,
            u.name,
            keys.len()
        ));
    }
    Ok(tabwrite(&lines))
}

/// The runtime settings `ServerConfigSet` stored, in `config::SETTINGS`
/// order, anything else in the table last (Go: `listSettings`).
fn list_settings(st: &Store) -> Result<String, String> {
    let mut stored = st.config_values().map_err(|e| e.to_string())?;
    if stored.is_empty() {
        return Ok("no stored settings: every setting follows its flag\n".into());
    }
    let mut lines = vec!["FLAG\tFIELD\tVALUE".to_string()];
    for (flag, field) in config::SETTING_FIELDS {
        if let Some(v) = stored.remove(*flag) {
            lines.push(format!("-{flag}\t{field}\t{}", go_quote(&v)));
        }
    }
    for (k, v) in &stored {
        lines.push(format!(
            "-{k}\t(not a runtime setting: ignored)\t{}",
            go_quote(v)
        ));
    }
    Ok(tabwrite(&lines))
}

/// Forgets stored settings by flag or field name, or all (Go:
/// `resetSettings`).
fn reset_settings(st: &Store, names: &str) -> Result<String, String> {
    let stored: BTreeMap<String, String> = st.config_values().map_err(|e| e.to_string())?;
    let mut keys: Vec<String> = Vec::new();
    for n in names.split(',') {
        let n = n.trim();
        let n = n.strip_prefix('-').unwrap_or(n);
        match n {
            "" => {}
            "all" => keys.extend(stored.keys().cloned()),
            _ => {
                let flag = if config::SETTINGS.contains(&n) {
                    n
                } else {
                    config::setting_by_field(n).ok_or_else(|| {
                        format!("-reset: {} is not a runtime setting", go_quote(n))
                    })?
                };
                keys.push(flag.to_string());
            }
        }
    }
    keys.sort();
    keys.dedup();
    let remove: Vec<&str> = keys.iter().map(String::as_str).collect();
    st.update_config_values(&[], &remove)
        .map_err(|e| e.to_string())?;
    let mut out = String::new();
    for k in &keys {
        if stored.contains_key(k) {
            out.push_str(&format!("-{k} reset: it follows its flag again\n"));
        }
    }
    out.push_str("restart a running server to apply it\n");
    Ok(out)
}

/// The lines (cells separated by tabs) aligned as Go's
/// `tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)` aligns them: each column of
/// tab-terminated cells as wide as its widest cell plus two spaces, over
/// each block of consecutive lines that have that column; the last cell of
/// a line is not aligned.
pub fn tabwrite(lines: &[String]) -> String {
    let cells: Vec<Vec<&str>> = lines.iter().map(|l| l.split('\t').collect()).collect();
    let mut out = String::new();
    let mut widths = Vec::new();
    format_block(&cells, 0, cells.len(), &mut widths, &mut out);
    out
}

/// Go's `Writer.format`: lays out lines `line0..line1` given the widths of
/// the columns to the left.
fn format_block(
    cells: &[Vec<&str>],
    mut line0: usize,
    line1: usize,
    widths: &mut Vec<usize>,
    out: &mut String,
) {
    let column = widths.len();
    let mut this = line0;
    while this < line1 {
        if column + 1 >= cells[this].len() {
            this += 1;
            continue;
        }
        write_lines(cells, line0, this, widths, out);
        line0 = this;
        let mut width = 0;
        while this < line1 && column + 1 < cells[this].len() {
            width = width.max(cells[this][column].chars().count() + 2);
            this += 1;
        }
        widths.push(width);
        format_block(cells, line0, this, widths, out);
        widths.pop();
        line0 = this;
    }
    write_lines(cells, line0, line1, widths, out);
}

/// Go's `Writer.writeLines`.
fn write_lines(
    cells: &[Vec<&str>],
    line0: usize,
    line1: usize,
    widths: &[usize],
    out: &mut String,
) {
    for line in &cells[line0..line1] {
        for (j, c) in line.iter().enumerate() {
            out.push_str(c);
            if let Some(w) = widths.get(j) {
                for _ in c.chars().count()..*w {
                    out.push(' ');
                }
            }
        }
        out.push('\n');
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    fn no_env(_: &str) -> Option<String> {
        None
    }

    fn admin(a: &[&str], env: &dyn Fn(&str) -> Option<String>) -> Result<String, String> {
        let mut out = Vec::new();
        run(&args(a), &mut out, env, 1_700_000_000_000_000_000)?;
        Ok(String::from_utf8(out).unwrap())
    }

    fn sha256_hex(b: &[u8]) -> String {
        use sha2::Digest;
        sha2::Sha256::digest(b)
            .iter()
            .map(|x| format!("{x:02x}"))
            .collect()
    }

    #[test]
    fn grant_registers_and_makes_an_admin_on_the_data_dir() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path().to_str().unwrap().to_string();
        let fp = sha256_hex(b"ops key");
        // Flags after the positional argument, upper-case fingerprint.
        let out = admin(
            &["grant", &fp.to_uppercase(), "-name", "ops", "-data-dir", &d],
            &no_env,
        )
        .unwrap();
        assert_eq!(
            out,
            format!(
                "{fp} is now an admin (new user 1 \"ops\"); restart a running server to apply it\n"
            )
        );
        // Idempotent; the data dir may come from the environment.
        let env = |k: &str| (k == "MUMBLE_NEO_DATA_DIR").then(|| d.clone());
        let out = admin(&["grant", &fp], &env).unwrap();
        assert!(out.contains("existing user 1"), "{out}");

        let st = Store::open_dir(dir.path()).unwrap();
        let key = st.key_by_fingerprint(&fp).unwrap();
        let acls = st.acls().unwrap();
        let root = &acls[&store::ROOT_CHANNEL];
        assert!(
            root.groups
                .iter()
                .any(|g| g.name == store::ADMIN_GROUP && g.add.contains(&key.user_id))
        );
        assert_eq!(root.entries.len(), store::default_root_acl().entries.len());
        st.close().unwrap();

        let out = admin(&["users", "-data-dir", &d], &no_env).unwrap();
        assert_eq!(
            out,
            "ID  NAME  KEYS  ADMIN  LAST SEEN\n1   ops   1     yes    never\n"
        );
    }

    #[test]
    fn channel_creates_permanent_channels_offline() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path().to_str().unwrap().to_string();
        let e = admin(&["channel", "Early", "-data-dir", &d], &no_env).unwrap_err();
        assert!(
            e.starts_with(&format!(
                "no database in {d} (start the server once first): stat "
            )),
            "{e}"
        );
        Store::open_dir(dir.path()).unwrap().close().unwrap(); // as the server's first start does
        let out = admin(&["channel", "Jogos #1", "-data-dir", &d], &no_env).unwrap();
        assert_eq!(out, "channel 1 \"Jogos #1\" created\n");
        admin(
            &["channel", "Sub", "-parent", "1", "-data-dir", &d],
            &no_env,
        )
        .unwrap();
        assert_eq!(
            admin(&["channel", "jogos #1", "-data-dir", &d], &no_env).unwrap_err(),
            "channel 0 already has a channel named \"jogos #1\""
        );
        assert_eq!(
            admin(&["channel", "X", "-parent", "9", "-data-dir", &d], &no_env).unwrap_err(),
            "no channel 9"
        );
        let st = Store::open_dir(dir.path()).unwrap();
        let chans = st.channels().unwrap();
        assert_eq!(chans.len(), 3);
        assert_eq!((chans[2].name.as_str(), chans[2].parent), ("Sub", 1));
        st.close().unwrap();
    }

    #[test]
    fn settings_lists_and_resets_what_server_config_set_stored() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path().to_str().unwrap().to_string();
        let st = Store::open_dir(dir.path()).unwrap();
        st.update_config_values(
            &[
                ("max-users", "7"),
                ("server-name", "Den"),
                ("welcome-text", "hi\nthere"),
                ("registered-only", "true"),
                ("listen", ":1"),
            ],
            &[],
        )
        .unwrap();
        st.close().unwrap();

        let out = admin(&["settings", "-data-dir", &d], &no_env).unwrap();
        assert_eq!(
            out,
            "FLAG              FIELD                             VALUE\n\
             -server-name      server_name                       \"Den\"\n\
             -max-users        max_users                         \"7\"\n\
             -registered-only  registered_only                   \"true\"\n\
             -welcome-text     welcome_text                      \"hi\\nthere\"\n\
             -listen           (not a runtime setting: ignored)  \":1\"\n"
        );
        let out = admin(
            &[
                "settings",
                "-reset",
                "max_users,-server-name,listen-not",
                "-data-dir",
                &d,
            ],
            &no_env,
        )
        .unwrap_err();
        assert!(out.starts_with("-reset: \"listen-not\" is not a runtime setting"));
        let out = admin(
            &[
                "settings",
                "-reset",
                "max_users,-server-name",
                "-data-dir",
                &d,
            ],
            &no_env,
        )
        .unwrap();
        assert_eq!(
            out,
            "-max-users reset: it follows its flag again\n\
             -server-name reset: it follows its flag again\n\
             restart a running server to apply it\n"
        );
        assert!(admin(&["settings", "-reset", "listen", "-data-dir", &d], &no_env).is_err());
        let st = Store::open_dir(dir.path()).unwrap();
        let m = st.config_values().unwrap();
        assert_eq!(
            m.keys().map(String::as_str).collect::<Vec<_>>(),
            ["listen", "registered-only", "welcome-text"]
        );
        st.close().unwrap();
        admin(&["settings", "-reset", "all", "-data-dir", &d], &no_env).unwrap();
        let out = admin(&["settings", "-data-dir", &d], &no_env).unwrap();
        assert_eq!(out, "no stored settings: every setting follows its flag\n");
    }

    #[test]
    fn errors_are_gos() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path().to_str().unwrap().to_string();
        let missing = format!("{d}/missing");
        for a in [
            vec![],
            vec!["bogus"],
            vec!["grant"],
            vec!["grant", "nothex", "-name", "x", "-data-dir", &d],
            vec!["grant", &"a".repeat(64), "-data-dir", &d], // a new key without -name
            vec!["users", "-data-dir", &missing],
        ] {
            assert!(admin(&a, &no_env).is_err(), "admin {a:?}: no error");
        }
        assert_eq!(admin(&[], &no_env).unwrap_err(), USAGE);
        assert_eq!(
            admin(&["bogus"], &no_env).unwrap_err(),
            format!("unknown admin subcommand \"bogus\"\n{USAGE}")
        );
        assert_eq!(
            admin(&["grant", "nothex", "-name", "x", "-data-dir", &d], &no_env).unwrap_err(),
            "\"nothex\" is not a fingerprint (64 hex characters)"
        );
        assert_eq!(
            admin(&["grant", &"a".repeat(64), "-data-dir", &d], &no_env).unwrap_err(),
            "the key is not registered: give a -name for the new account"
        );
        assert_eq!(
            admin(&["users", "-data-dir", &missing], &no_env).unwrap_err(),
            format!("no database in {missing}: stat {missing}/neo.db: no such file or directory")
        );
        // The file is named as Go's filepath.Join cleans it; the directory
        // as given.
        let unclean = format!("{d}/./x/../missing//");
        for cmd in ["users", "settings"] {
            assert_eq!(
                admin(&[cmd, "-data-dir", &unclean], &no_env).unwrap_err(),
                format!(
                    "no database in {unclean}: stat {missing}/neo.db: no such file or directory"
                )
            );
        }
        assert_eq!(
            admin(&["channel", "c", "-data-dir", &unclean], &no_env).unwrap_err(),
            format!(
                "no database in {unclean} (start the server once first): stat {missing}/neo.db: no such file or directory"
            )
        );
        // Go's flag package messages, then the usage.
        for (a, want) in [
            (
                vec!["users", "-bogus"],
                "flag provided but not defined: -bogus",
            ),
            (vec!["users", "-h"], "flag: help requested"),
            (vec!["grant", "x", "-name"], "flag needs an argument: -name"),
            (
                vec!["channel", "x", "-parent", "-1"],
                "invalid value \"-1\" for flag -parent: parse error",
            ),
            (vec!["users", "---x"], "bad flag syntax: ---x"),
        ] {
            assert_eq!(
                admin(&a, &no_env).unwrap_err(),
                format!("{want}\n{USAGE}"),
                "{a:?}"
            );
        }
        // `--data-dir=DIR` and `--` work as in Go.
        Store::open_dir(dir.path()).unwrap().close().unwrap();
        let out = admin(&["users", &format!("--data-dir={d}")], &no_env).unwrap();
        assert_eq!(out, "ID  NAME  KEYS  ADMIN  LAST SEEN\n");
        let out = admin(&["channel", "-data-dir", &d, "--", "-x"], &no_env).unwrap();
        assert_eq!(out, "channel 1 \"-x\" created\n");
    }

    #[test]
    fn uints_parse_as_go_does() {
        assert_eq!(parse_uint("10"), Ok(10));
        assert_eq!(parse_uint("0x1f"), Ok(31));
        assert_eq!(parse_uint("010"), Ok(8));
        assert_eq!(parse_uint("0"), Ok(0));
        assert_eq!(parse_uint("0b1_0"), Ok(2));
        assert_eq!(parse_uint("0x_1f"), Ok(31));
        assert_eq!(parse_uint("1_000"), Ok(1000));
        assert_eq!(parse_uint("1__0"), Err("parse error"));
        assert_eq!(parse_uint("10_"), Err("parse error"));
        assert_eq!(parse_uint("0x"), Err("parse error"));
        assert_eq!(parse_uint("09"), Err("parse error"));
        assert_eq!(parse_uint("-1"), Err("parse error"));
        assert_eq!(parse_uint(""), Err("parse error"));
        assert_eq!(
            parse_uint("18446744073709551616"),
            Err("value out of range")
        );
    }

    #[test]
    fn tabwrite_aligns_like_go() {
        let lines = ["a\tbb\tc", "ccc\td\te", "x"].map(String::from);
        assert_eq!(tabwrite(&lines), "a    bb  c\nccc  d   e\nx\n");
        // A column only spans the lines that have it.
        let lines = ["a\tb", "long\tc", "", "zz\ty"].map(String::from);
        assert_eq!(tabwrite(&lines), "a     b\nlong  c\n\nzz  y\n");
    }
}
