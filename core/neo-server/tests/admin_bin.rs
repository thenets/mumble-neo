//! `mumble-neo admin ...` as an operator runs it (Go:
//! `server/cmd/mumble-neo/admin_test.go`): the subcommands work offline on
//! `<data-dir>/neo.db`, print to stdout, and an error is `mumble-neo:
//! <error>` on stderr with exit code 1. The cases of each subcommand are in
//! the unit tests of `neo_server::admin`.

use std::process::{Command, Output};

use neo_server::store::{self, Store};

fn admin(args: &[&str], data_dir_env: Option<&str>) -> Output {
    let mut c = Command::new(env!("CARGO_BIN_EXE_mumble-neo"));
    c.arg("admin").args(args).env_remove("MUMBLE_NEO_DATA_DIR");
    if let Some(d) = data_dir_env {
        c.env("MUMBLE_NEO_DATA_DIR", d);
    }
    c.output().unwrap()
}

fn text(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}

#[test]
fn grant_users_channel_and_settings_run_offline_on_the_data_dir() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path().to_str().unwrap();
    let fp = "ab".repeat(32);

    let out = admin(
        &["grant", &fp.to_uppercase(), "-name", "ops", "-data-dir", d],
        None,
    );
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    assert_eq!(
        text(&out.stdout),
        format!(
            "{fp} is now an admin (new user 1 \"ops\"); restart a running server to apply it\n"
        )
    );

    // The data directory from the environment.
    let out = admin(&["users"], Some(d));
    assert_eq!(out.status.code(), Some(0), "{}", text(&out.stderr));
    assert_eq!(
        text(&out.stdout),
        "ID  NAME  KEYS  ADMIN  LAST SEEN\n1   ops   1     yes    never\n"
    );

    let out = admin(&["channel", "Lobby", "-data-dir", d], None);
    assert_eq!(text(&out.stdout), "channel 1 \"Lobby\" created\n");

    let st = Store::open_dir(dir.path()).unwrap();
    st.update_config_values(&[("max-users", "7")], &[]).unwrap();
    st.close().unwrap();
    let out = admin(&["settings", "-reset", "max_users", "-data-dir", d], None);
    assert_eq!(
        text(&out.stdout),
        "-max-users reset: it follows its flag again\nrestart a running server to apply it\n"
    );
    let st = Store::open_dir(dir.path()).unwrap();
    assert!(st.config_values().unwrap().is_empty());
    assert_eq!(st.channels().unwrap().len(), 2);
    assert!(st.user_by_name("ops").is_ok());
    assert!(
        st.acls().unwrap()[&store::ROOT_CHANNEL]
            .groups
            .iter()
            .any(|g| g.name == store::ADMIN_GROUP && g.add == [1])
    );
    st.close().unwrap();
}

#[test]
fn an_admin_error_is_printed_to_stderr_with_exit_1() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("missing");
    let missing = missing.to_str().unwrap();
    for (args, want) in [
        (vec![], "mumble-neo: usage:\n  mumble-neo admin grant"),
        (
            vec!["bogus"],
            "mumble-neo: unknown admin subcommand \"bogus\"\nusage:",
        ),
        (
            vec!["users", "-data-dir", missing],
            "mumble-neo: no database in ",
        ),
        (
            vec!["users", "-nope"],
            "mumble-neo: flag provided but not defined: -nope\nusage:",
        ),
    ] {
        let out = admin(&args, None);
        assert_eq!(out.status.code(), Some(1), "{args:?}");
        assert!(
            text(&out.stderr).starts_with(want),
            "{args:?}: {}",
            text(&out.stderr)
        );
        assert!(out.stdout.is_empty(), "{args:?}");
    }
    // Nothing was created by the failed commands.
    assert!(!dir.path().join("missing").exists());
}

/// A relative `-data-dir` (`./data/`, the way an operator types it): the
/// message names the directory as given and the file as Go's
/// `filepath.Join` cleans it, `data/neo.db`, exactly as the Go binary does.
#[test]
fn admin_paths_are_cleaned_like_go() {
    let dir = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_mumble-neo"))
            .arg("admin")
            .args(args)
            .env_remove("MUMBLE_NEO_DATA_DIR")
            .current_dir(dir.path())
            .output()
            .unwrap()
    };
    for (args, want) in [
        (
            &["users", "-data-dir", "./data/"][..],
            "mumble-neo: no database in ./data/: stat data/neo.db: no such file or directory\n",
        ),
        (
            &["settings", "-data-dir", "./a/../data"],
            "mumble-neo: no database in ./a/../data: stat data/neo.db: no such file or directory\n",
        ),
        (
            &["channel", "x", "-data-dir", ".//data/."],
            "mumble-neo: no database in .//data/. (start the server once first): stat data/neo.db: no such file or directory\n",
        ),
    ] {
        let out = run(args);
        assert_eq!(out.status.code(), Some(1), "{args:?}");
        assert_eq!(text(&out.stderr), want, "{args:?}");
    }
    // The default directory, relative too.
    let out = run(&["users"]);
    assert_eq!(
        text(&out.stderr),
        "mumble-neo: no database in data: stat data/neo.db: no such file or directory\n"
    );
}
