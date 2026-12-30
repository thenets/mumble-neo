//! The binary's command line against the Go server's (`server/cmd/mumble-neo`):
//! the `-h` text is compared with `fixtures/go-usage.txt`, the Go binary's
//! own `-h` output (which `server/cmd/mumble-neo/usage_fixture_test.go`
//! keeps current), so every Go flag is here with its type, usage, default
//! and environment note; and the failures exit as Go's do (the flag
//! package's 2 with the usage, 1 for the environment and `Validate`).
//! The servers started here are killed when their handle drops (pass,
//! failure or timeout alike).

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const FIXTURE: &str = include_str!("fixtures/go-usage.txt");

fn bin() -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_mumble-neo"));
    // Only the variables a test sets.
    c.env_clear();
    c
}

fn text(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}

/// Every flag Go's `-h` lists is in this binary's `-h`, with the same
/// type, usage text and default, in the same order, followed by the same
/// note about `MUMBLE_NEO_<NAME>`: the two texts are identical after the
/// first line, which names the binary as it was run.
#[test]
fn usage_matches_the_go_fixture() {
    let out = bin().arg("-h").output().unwrap();
    assert_eq!(out.status.code(), Some(0));
    assert!(out.stdout.is_empty());
    let err = text(&out.stderr);
    let (first, rest) = err.split_once('\n').unwrap();
    assert_eq!(
        first,
        format!("Usage of {}:", env!("CARGO_BIN_EXE_mumble-neo"))
    );
    if rest != FIXTURE {
        let want: Vec<&str> = FIXTURE.lines().collect();
        let got: Vec<&str> = rest.lines().collect();
        for (i, (w, g)) in want.iter().zip(&got).enumerate() {
            assert_eq!(g, w, "line {} of the usage differs", i + 2);
        }
        panic!(
            "the usage has {} lines, the fixture {}",
            got.len(),
            want.len()
        );
    }
    // `-help` and `--help` too.
    for h in ["-help", "--help"] {
        let out = bin().arg(h).output().unwrap();
        assert_eq!(out.status.code(), Some(0));
        assert!(text(&out.stderr).ends_with(FIXTURE));
    }
}

/// The fixture's flag names, defaults and env names, flag by flag, against
/// the Rust flag table (a mismatch names the flag).
#[test]
fn every_go_flag_has_the_same_default_and_env_name() {
    let mut names = Vec::new();
    for line in FIXTURE.lines() {
        let Some(rest) = line.strip_prefix("  -") else {
            continue;
        };
        let name = rest.split(' ').next().unwrap();
        names.push(name.to_string());
        let fl = neo_server::cli::flag(name).unwrap_or_else(|| panic!("-{name} missing"));
        assert_eq!(fl.name, name);
        let env = neo_server::cli::env_name(name);
        assert_eq!(
            env,
            format!("MUMBLE_NEO_{}", name.to_uppercase().replace('-', "_"))
        );
    }
    assert_eq!(names.len(), neo_server::cli::FLAGS.len());
    // Defaults: the "(default X)" of each usage entry.
    let mut lines = FIXTURE.lines().peekable();
    while let Some(line) = lines.next() {
        let Some(rest) = line.strip_prefix("  -") else {
            continue;
        };
        let name = rest.split(' ').next().unwrap();
        let usage = lines.next().unwrap();
        let fl = neo_server::cli::flag(name).unwrap();
        let shown = usage
            .rsplit_once(" (default ")
            .map(|(_, d)| d.trim_end_matches(')'));
        match shown {
            // A default made of Go's %q: unquote the simple ones.
            Some(d) if d.starts_with('"') => {
                let unq = d.trim_matches('"').replace("\\\\", "\\");
                assert_eq!(unq, fl.default, "-{name}");
            }
            Some(d) if !d.starts_with("default:") && !d.contains(' ') => {
                assert_eq!(d, fl.default, "-{name}")
            }
            _ => assert!(
                ["", "0", "false"].contains(&fl.default),
                "-{name} has default {:?} but the usage shows none",
                fl.default
            ),
        }
    }
}

/// The flag package's errors: the message, the usage, exit 2.
#[test]
fn a_flag_error_prints_the_usage_and_exits_2() {
    for (args, want) in [
        (
            &["-camera=yes"][..],
            "invalid boolean value \"yes\" for -camera: parse error",
        ),
        (&["-nope"], "flag provided but not defined: -nope"),
        (
            &["-classic-listen", ":1"],
            "flag provided but not defined: -classic-listen",
        ),
        (&["-name", "x"], "flag provided but not defined: -name"),
        (&["-listen"], "flag needs an argument: -listen"),
        (
            &["-max-attachment-bytes", "4MB"],
            "invalid value \"4MB\" for flag -max-attachment-bytes: want an unsigned 32-bit integer",
        ),
    ] {
        let out = bin().args(args).output().unwrap();
        assert_eq!(out.status.code(), Some(2), "{args:?}");
        let err = text(&out.stderr);
        assert!(
            err.starts_with(&format!("{want}\nUsage of ")),
            "{args:?}: {err}"
        );
        assert!(err.ends_with(FIXTURE), "{args:?}");
    }
}

/// env.go: a bad variable is reported by name with exit 1; one that matches
/// no flag (or an action's) is warned about and ignored; the command line
/// wins.
#[test]
fn the_environment_is_read_like_go() {
    let out = bin()
        .env("MUMBLE_NEO_MAX_USERS", "lots")
        .arg("-version")
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(
        text(&out.stderr),
        "mumble-neo: invalid value \"lots\" for MUMBLE_NEO_MAX_USERS (flag -max-users): want an unsigned 32-bit integer\n"
    );
    // The command line wins, so the bad variable is not even read.
    let out = bin()
        .env("MUMBLE_NEO_MAX_USERS", "lots")
        .args(["-max-users", "5", "-version"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    let out = bin()
        .env("MUMBLE_NEO_FOO", "1")
        .env("MUMBLE_NEO_HEALTHCHECK", "true")
        .env("MUMBLE_NEO_NAME", "x")
        .arg("-version")
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(
        text(&out.stderr),
        "mumble-neo: warning: MUMBLE_NEO_FOO matches no flag and is ignored\n\
         mumble-neo: warning: MUMBLE_NEO_HEALTHCHECK matches no flag and is ignored\n\
         mumble-neo: warning: MUMBLE_NEO_NAME matches no flag and is ignored\n"
    );
    assert!(text(&out.stdout).starts_with("mumble-neo "));
}

/// `config.Validate`: every problem, one per line after `mumble-neo: `,
/// exit 1; `-version` runs before it, as in Go.
#[test]
fn validation_reports_every_problem_with_exit_1() {
    let dir = tempfile::tempdir().unwrap();
    let out = bin()
        .args([
            "-listen",
            "x",
            "-log-format",
            "y",
            "-max-users",
            "0",
            "-data-dir",
        ])
        .arg(dir.path())
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(
        text(&out.stderr),
        "mumble-neo: -listen \"x\": address x: missing port in address\n\
         -max-users must be between 1 and 100000\n\
         -log-format \"y\": want text or json\n"
    );
    let out = bin()
        .args(["-log-level", "loud", "-version"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(0));
    // Nothing was created for a configuration that does not validate.
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
}

/// A running server, killed when dropped.
struct Server {
    child: Child,
    stderr: Arc<Mutex<String>>,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Server {
    fn start(dir: &std::path::Path, args: &[&str]) -> Server {
        let mut child = bin()
            .args([
                "-listen",
                "127.0.0.1:0",
                "-mumble-classic-listen",
                "127.0.0.1:0",
            ])
            .args(args)
            .arg("-data-dir")
            .arg(dir)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stderr = Arc::new(Mutex::new(String::new()));
        let pipe = child.stderr.take().unwrap();
        let s = stderr.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(pipe).lines().map_while(Result::ok) {
                let mut s = s.lock().unwrap();
                s.push_str(&line);
                s.push('\n');
            }
        });
        let srv = Server { child, stderr };
        srv.wait_for("mumble-neo listening");
        srv
    }

    fn log(&self) -> String {
        self.stderr.lock().unwrap().clone()
    }

    fn wait_for(&self, needle: &str) {
        let deadline = Instant::now() + Duration::from_secs(30);
        while !self.log().contains(needle) {
            assert!(
                Instant::now() < deadline,
                "no {needle:?} in the log:\n{}",
                self.log()
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// The value of `key=` on the first line containing `needle`.
    fn attr(&self, needle: &str, key: &str) -> String {
        let log = self.log();
        let line = log.lines().find(|l| l.contains(needle)).unwrap();
        let at = line.find(&format!(" {key}=")).unwrap() + key.len() + 2;
        line[at..].split(' ').next().unwrap().to_string()
    }
}

/// `-log-level` and `-log-format`: slog's text records, the levels below
/// the chosen one dropped, and the JSON handler.
#[test]
fn the_log_level_and_format_are_gos() {
    // Text at info: every line is a slog record.
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path(), &[]);
    let log = s.log();
    for line in log.lines() {
        assert!(line.starts_with("time="), "{line}");
        assert!(line.contains(" level="), "{line}");
    }
    assert!(log.contains(" level=INFO msg=\"mumble-neo listening (HTTPS on tcp, HTTP/3 + WebTransport on udp)\" listen=127.0.0.1:0 port="));
    assert!(log.contains(" level=WARN msg=\"admin bootstrap token generated: present it once from the web client to become admin\" admin_bootstrap_token="));
    assert!(log.contains(" level=WARN msg=\"classic Mumble clients accepted: "));
    assert!(!log.contains("level=DEBUG"));
    drop(s);

    // warn: no INFO lines, the WARN ones stay.
    let dir = tempfile::tempdir().unwrap();
    let mut child = bin()
        .args([
            "-listen",
            "127.0.0.1:0",
            "-mumble-classic-listen",
            "127.0.0.1:0",
            "-log-level",
            "warn",
            "-data-dir",
        ])
        .arg(dir.path())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let stderr = Arc::new(Mutex::new(String::new()));
    let pipe = child.stderr.take().unwrap();
    let st = stderr.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(pipe).lines().map_while(Result::ok) {
            let mut s = st.lock().unwrap();
            s.push_str(&line);
            s.push('\n');
        }
    });
    let s = Server { child, stderr };
    s.wait_for("classic Mumble clients accepted");
    // The listening line (INFO) comes after the classic one: give it time.
    std::thread::sleep(Duration::from_millis(500));
    let log = s.log();
    assert!(!log.contains("level=INFO"), "{log}");
    assert!(log.contains("level=WARN"), "{log}");
    drop(s);

    // JSON.
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path(), &["-log-format", "json"]);
    for line in s.log().lines() {
        let v: serde_json::Value =
            serde_json::from_str(line).unwrap_or_else(|e| panic!("{line}: {e}"));
        assert!(
            v["time"].is_string() && v["level"].is_string() && v["msg"].is_string(),
            "{line}"
        );
    }
    assert!(
        s.log().contains(
            "\"msg\":\"mumble-neo listening (HTTPS on tcp, HTTP/3 + WebTransport on udp)\""
        )
    );
}

/// `-log-level debug` shows Go's debug lines, here the classic gateway's
/// failed handshake (a TCP connection that never speaks TLS).
#[test]
fn debug_shows_the_classic_gateways_debug_lines() {
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path(), &["-log-level", "debug"]);
    let port: u16 = s
        .attr("classic Mumble clients accepted", "port")
        .parse()
        .unwrap();
    {
        let mut c = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        std::io::Write::write_all(&mut c, b"not a TLS hello\r\n\r\n").unwrap();
    }
    s.wait_for(
        "level=DEBUG msg=\"classic handshake failed\" component=mumble-classic remote=127.0.0.1:",
    );
    // At info the same connection logs nothing.
    let dir = tempfile::tempdir().unwrap();
    let s = Server::start(dir.path(), &[]);
    let port: u16 = s
        .attr("classic Mumble clients accepted", "port")
        .parse()
        .unwrap();
    {
        let mut c = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        std::io::Write::write_all(&mut c, b"not a TLS hello\r\n\r\n").unwrap();
    }
    std::thread::sleep(Duration::from_millis(500));
    assert!(!s.log().contains("classic handshake failed"));
}
