//! The binary and its data directory: `mumble-neo -data-dir D` creates and
//! migrates `D/neo.db` before it listens, keeps what is in it across
//! restarts, and refuses a database from a newer server.

use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use neo_server::store::{FILE_NAME, META_SERVER_ID, Store, latest_schema_version};
use rusqlite::Connection;

const FIXTURE_SERVER_ID: &str = "00112233445566778899aabbccddeeff";

fn fixture(v: i64) -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../server/internal/store/sqlite/testdata/storage")
        .join(format!("v{v}"))
        .join(FILE_NAME)
}

fn start(dir: &Path) -> Child {
    // No classic gateway: its default port (64738) is the same for every
    // run, and tests run side by side.
    Command::new(env!("CARGO_BIN_EXE_mumble-neo"))
        .args([
            "-listen",
            "127.0.0.1:0",
            "-mumble-classic=false",
            "-data-dir",
        ])
        .arg(dir)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap()
}

/// Waits until the running server has migrated the database to the latest version.
fn wait_migrated(dir: &Path, child: &mut Child) {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(st) = child.try_wait().unwrap() {
            panic!("server exited early: {st}");
        }
        if let Ok(c) = Connection::open_with_flags(
            dir.join(FILE_NAME),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        ) {
            let v: rusqlite::Result<String> = c.query_row(
                "SELECT value FROM meta WHERE key='schema_version'",
                [],
                |r| r.get(0),
            );
            if v.as_deref() == Ok(latest_schema_version().to_string().as_str()) {
                return;
            }
        }
        assert!(
            Instant::now() < deadline,
            "database never reached the latest schema"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn the_server_migrates_an_old_data_dir_and_a_restart_keeps_it() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::copy(fixture(1), dir.path().join(FILE_NAME)).unwrap();

    let mut first = start(dir.path());
    wait_migrated(dir.path(), &mut first);
    first.kill().unwrap();
    first.wait().unwrap();

    // Write through the library while the server is down, then start again.
    {
        let s = Store::open_dir(dir.path()).unwrap();
        s.set_meta("restart-marker", "present").unwrap();
    }
    let mut second = start(dir.path());
    wait_migrated(dir.path(), &mut second);
    second.kill().unwrap();
    second.wait().unwrap();

    let s = Store::open_dir(dir.path()).unwrap();
    assert_eq!(s.get_meta(META_SERVER_ID).unwrap(), FIXTURE_SERVER_ID);
    assert_eq!(s.get_meta("restart-marker").unwrap(), "present");
    assert_eq!(s.users().unwrap().len(), 2);
}

#[test]
fn the_server_creates_a_missing_data_dir() {
    let parent = tempfile::tempdir().unwrap();
    let dir = parent.path().join("nested").join("data");
    let mut child = start(&dir);
    wait_migrated(&dir, &mut child);
    child.kill().unwrap();
    child.wait().unwrap();
}

#[test]
fn the_server_refuses_a_database_from_a_newer_server() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::copy(fixture(7), dir.path().join(FILE_NAME)).unwrap();
    Connection::open(dir.path().join(FILE_NAME))
        .unwrap()
        .execute("UPDATE meta SET value='99' WHERE key='schema_version'", [])
        .unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_mumble-neo"))
        .args([
            "-listen",
            "127.0.0.1:0",
            "-mumble-classic=false",
            "-data-dir",
        ])
        .arg(dir.path())
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&out.stderr).contains("newer"));
}
