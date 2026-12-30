//! The command line against Go's: `server/cmd/mumble-neo/env_test.go`
//! (each `Test*` there has a test here named after it) and the flag cases of
//! `server/internal/config/config_test.go`.

use super::*;

fn v(a: &[&str]) -> Vec<String> {
    a.iter().map(|s| s.to_string()).collect()
}
fn no_env(_: &str) -> Option<String> {
    None
}
fn env_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
    let m: std::collections::BTreeMap<String, String> = pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    move |k: &str| m.get(k).cloned()
}
fn environ(pairs: &[(&str, &str)]) -> Vec<String> {
    pairs.iter().map(|(k, v)| format!("{k}={v}")).collect()
}
/// Parses and validates like the binary; Ok(Args) or the first failure.
fn checked(args: &[&str]) -> Result<Args, String> {
    let a = parse(&v(args), &no_env)?;
    let cfg = session_config(&a)?;
    validate(&a, &cfg)?;
    Ok(a)
}

#[test]
fn defaults() {
    let a = parse(&[], &no_env).unwrap();
    assert_eq!((a.listen.as_str(), a.data_dir.as_str()), (":8443", "data"));
    assert!(!a.version && !a.healthcheck && !a.help);
    assert_eq!(
        (a.log_level.as_str(), a.log_format.as_str()),
        ("info", "text")
    );
    assert_eq!(
        (a.video_transcode.as_str(), a.ffmpeg.as_str()),
        ("auto", "ffmpeg")
    );
    assert!(a.classic && a.session.is_empty());
}

/// TestEnvName.
#[test]
fn env_name_like_go() {
    for (flag, want) in [
        ("allow-any-origin", "MUMBLE_NEO_ALLOW_ANY_ORIGIN"),
        ("listen", "MUMBLE_NEO_LISTEN"),
        ("admin-fingerprints", "MUMBLE_NEO_ADMIN_FINGERPRINTS"),
    ] {
        assert_eq!(env_name(flag), want);
    }
}

/// TestEnvFillsUnsetFlags.
#[test]
fn env_fills_unset_flags() {
    let pairs = [
        ("MUMBLE_NEO_LISTEN", "0.0.0.0:9000"),
        ("MUMBLE_NEO_ALLOW_ANY_ORIGIN", "true"),
        ("MUMBLE_NEO_MAX_USERS", "20000"),
    ];
    let a = parse_full(&[], &env_of(&pairs), &environ(&pairs)).unwrap();
    assert_eq!(a.listen, "0.0.0.0:9000");
    assert!(a.allow_any_origin);
    assert_eq!(a.max_users, 20000);
    assert!(a.unknown_env.is_empty(), "{:?}", a.unknown_env);
}

/// TestCommandLineBeatsEnv: an explicit false wins too.
#[test]
fn command_line_beats_env() {
    let pairs = [
        ("MUMBLE_NEO_LISTEN", "0.0.0.0:9000"),
        ("MUMBLE_NEO_ALLOW_ANY_ORIGIN", "true"),
        ("MUMBLE_NEO_REGISTERED_ONLY", "true"),
    ];
    let a = parse(
        &v(&[
            "-listen",
            "127.0.0.1:7000",
            "-allow-any-origin=false",
            "-registered-only=false",
        ]),
        &env_of(&pairs),
    )
    .unwrap();
    assert_eq!(a.listen, "127.0.0.1:7000");
    assert!(!a.allow_any_origin);
    assert_eq!(
        a.session,
        vec![("registered-only".to_string(), "false".to_string())]
    );
}

/// TestEmptyEnvKeepsDefault.
#[test]
fn empty_env_keeps_default() {
    let pairs = [("MUMBLE_NEO_LISTEN", ""), ("MUMBLE_NEO_MAX_USERS", "")];
    let a = parse_full(&[], &env_of(&pairs), &environ(&pairs)).unwrap();
    assert_eq!((a.listen.as_str(), a.max_users), (":8443", 100));
    assert!(a.unknown_env.is_empty());
}

/// TestInvalidEnvNamesTheVariable: the error names the variable and the
/// flag, and is not the flag package's (exit 1, not 2).
#[test]
fn invalid_env_names_the_variable() {
    let pairs = [("MUMBLE_NEO_MAX_USERS", "lots")];
    assert_eq!(
        parse_full(&[], &env_of(&pairs), &[]).unwrap_err(),
        Error::Env(
            "invalid value \"lots\" for MUMBLE_NEO_MAX_USERS (flag -max-users): want an unsigned 32-bit integer"
                .into()
        )
    );
    for (var, val, want) in [
        (
            "MUMBLE_NEO_CAMERA",
            "yes",
            "invalid value \"yes\" for MUMBLE_NEO_CAMERA (flag -camera): parse error",
        ),
        (
            "MUMBLE_NEO_BLOB_GC_AGE",
            "6 hours",
            "invalid value \"6 hours\" for MUMBLE_NEO_BLOB_GC_AGE (flag -blob-gc-age): parse error",
        ),
        (
            "MUMBLE_NEO_UPLINK_BANDWIDTH",
            "-1",
            "invalid value \"-1\" for MUMBLE_NEO_UPLINK_BANDWIDTH (flag -uplink-bandwidth): parse error",
        ),
    ] {
        assert_eq!(
            parse_full(&[], &env_of(&[(var, val)]), &[]).unwrap_err(),
            Error::Env(want.into())
        );
    }
    // In flag name order, the first bad one is reported.
    let pairs = [("MUMBLE_NEO_MAX_USERS", "x"), ("MUMBLE_NEO_CAMERA", "x")];
    assert!(matches!(
        parse_full(&[], &env_of(&pairs), &[]).unwrap_err(),
        Error::Env(e) if e.contains("MUMBLE_NEO_CAMERA")
    ));
}

/// TestActionFlagsIgnoreEnv.
#[test]
fn action_flags_ignore_env() {
    let pairs = [
        ("MUMBLE_NEO_HEALTHCHECK", "true"),
        ("MUMBLE_NEO_VERSION", "true"),
    ];
    let a = parse_full(&[], &env_of(&pairs), &environ(&pairs)).unwrap();
    assert!(!a.healthcheck && !a.version);
    assert_eq!(
        a.unknown_env,
        vec!["MUMBLE_NEO_HEALTHCHECK", "MUMBLE_NEO_VERSION"]
    );
}

/// TestUnknownEnvIsReported.
#[test]
fn unknown_env_is_reported() {
    let pairs = [
        ("MUMBLE_NEO_LISTN", "x"),
        ("OTHER", "y"),
        ("MUMBLE_NEO_CLASSIC_LISTEN", ":1"),
        ("MUMBLE_NEO_NAME", "x"),
    ];
    let a = parse_full(&[], &env_of(&pairs), &environ(&pairs)).unwrap();
    assert_eq!(
        a.unknown_env,
        vec![
            "MUMBLE_NEO_CLASSIC_LISTEN",
            "MUMBLE_NEO_LISTN",
            "MUMBLE_NEO_NAME"
        ]
    );
}

/// TestLaterFlagsGetEnvForFree, over the real flag set: every flag but the
/// actions is read from its variable, and reaches the value in effect.
#[test]
fn every_flag_gets_env_for_free() {
    for fl in FLAGS {
        let val = match fl.kind {
            Kind::Str => "x.example:1",
            Kind::Bool => {
                if fl.default == "true" {
                    "false"
                } else {
                    "true"
                }
            }
            Kind::U32 | Kind::U64 => "12345",
            Kind::Duration => "90m",
            Kind::List => "a,b",
        };
        let name = env_name(fl.name);
        let a = parse(&[], &env_of(&[(&name, val)])).unwrap();
        let exempt = ENV_EXEMPT.contains(&fl.name);
        assert_eq!(
            a.values[fl.name] == val,
            !exempt,
            "-{} from {name}",
            fl.name
        );
        if !exempt && config::flag_kind(fl.name).is_some() {
            assert_eq!(
                a.session,
                vec![(fl.name.to_string(), val.to_string())],
                "-{}",
                fl.name
            );
        }
    }
}

/// TestUsageMentionsEnv: `-h` asks for the usage, which ends with the note.
#[test]
fn usage_mentions_env() {
    assert!(parse(&v(&["-h"]), &no_env).unwrap().help);
    assert!(parse(&v(&["--help"]), &no_env).unwrap().help);
    // Parsing stops at -h: what follows is not looked at.
    assert!(
        parse(&v(&["-listen", ":1", "-h", "-nope"]), &no_env)
            .unwrap()
            .help
    );
    let u = usage("mumble-neo");
    assert!(u.starts_with("Usage of mumble-neo:\n  -account-retention duration\n"));
    assert!(u.contains("MUMBLE_NEO_ALLOW_ANY_ORIGIN"));
    assert!(u.ends_with(ENV_USAGE));
}

/// TestHealthURL.
#[test]
fn health_target_like_go() {
    let t = |s| health_target(s);
    assert_eq!(t("0.0.0.0:8443"), ("127.0.0.1".into(), "8443".into()));
    assert_eq!(t(":9000"), ("127.0.0.1".into(), "9000".into()));
    assert_eq!(t("[::]:8443"), ("127.0.0.1".into(), "8443".into()));
    assert_eq!(t("10.0.0.5:8443"), ("10.0.0.5".into(), "8443".into()));
    assert_eq!(t("garbage"), ("127.0.0.1".into(), "8443".into()));
}

/// TestEveryConfigFlagHasEnv, and the session layer's flags all exist here
/// with the same kind.
#[test]
fn every_config_flag_has_env() {
    assert!(FLAGS.len() >= 30);
    assert!(flag("version").is_some() && flag("healthcheck").is_some());
    for fl in FLAGS {
        assert!(env_name(fl.name).starts_with("MUMBLE_NEO_"));
    }
    for (name, is_bool) in config::FLAGS {
        let fl = flag(name).unwrap_or_else(|| panic!("-{name} missing"));
        assert_eq!(fl.kind == Kind::Bool, *is_bool, "-{name}");
    }
    let mut names: Vec<&str> = FLAGS.iter().map(|f| f.name).collect();
    names.sort();
    names.dedup();
    assert_eq!(names.len(), FLAGS.len(), "a flag is listed twice");
}

/// The flag package's rules: `-x v`, `-x=v`, `--x`, booleans only with `=`,
/// parsing ends at the first non-flag or `--`, and its error texts.
#[test]
fn the_command_line_parses_as_gos_flag_package() {
    let a = parse(
        &v(&[
            "--listen=127.0.0.1:9",
            "-mumble-classic=false",
            "-log-level",
            "debug",
            "-registered-only",
        ]),
        &no_env,
    )
    .unwrap();
    assert_eq!(a.listen, "127.0.0.1:9");
    assert!(!a.classic);
    assert_eq!(a.log_level, "debug");
    assert_eq!(
        a.session,
        vec![("registered-only".to_string(), "true".to_string())]
    );
    // The first non-flag argument, or "--", ends the flags; the rest is not
    // looked at (Go's server ignores it).
    for args in [
        &["-listen", ":2", "serve", "-nope"][..],
        &["-listen", ":2", "--", "-nope"],
        &["-listen", ":2", "-", "-nope"],
    ] {
        assert_eq!(parse(&v(args), &no_env).unwrap().listen, ":2", "{args:?}");
    }
    // The last of a repeated flag wins; a list is replaced, not appended to.
    let a = parse(
        &v(&[
            "-allowed-origins=https://a.example",
            "-allowed-origins",
            "https://b.example",
        ]),
        &no_env,
    )
    .unwrap();
    assert_eq!(a.allowed_origins, vec!["https://b.example"]);
    for (args, want) in [
        (&["-nope"][..], "flag provided but not defined: -nope"),
        (&["-name", "x"], "flag provided but not defined: -name"),
        (
            &["-classic-listen", ":1"],
            "flag provided but not defined: -classic-listen",
        ),
        (&["-listen"], "flag needs an argument: -listen"),
        (&["---x"], "bad flag syntax: ---x"),
        (&["-=x"], "bad flag syntax: -=x"),
        (
            &["-camera=yes"],
            "invalid boolean value \"yes\" for -camera: parse error",
        ),
        (
            &["-max-users", "-1"],
            "invalid value \"-1\" for flag -max-users: want an unsigned 32-bit integer",
        ),
        (
            &["-max-users=0x10"],
            "invalid value \"0x10\" for flag -max-users: want an unsigned 32-bit integer",
        ),
        (
            &["-blob-store-max-bytes", "lots"],
            "invalid value \"lots\" for flag -blob-store-max-bytes: parse error",
        ),
        (
            &["-uplink-bandwidth", "99999999999999999999"],
            "invalid value \"99999999999999999999\" for flag -uplink-bandwidth: value out of range",
        ),
        (
            &["-blob-gc-age", "1d"],
            "invalid value \"1d\" for flag -blob-gc-age: parse error",
        ),
    ] {
        assert_eq!(
            parse_full(&v(args), &no_env, &[]).unwrap_err(),
            Error::Flag(want.into()),
            "{args:?}"
        );
    }
    // Go's flag.Uint64Var takes a base prefix; uint32Value does not.
    let a = parse(
        &v(&["-uplink-bandwidth", "0x10", "-max-users", " 7 "]),
        &no_env,
    )
    .unwrap();
    assert_eq!(a.values["uplink-bandwidth"], "16");
    assert_eq!(a.max_users, 7);
}

/// TestDefaultsValidate and TestFlags (config_test.go).
#[test]
fn defaults_validate_and_flags_apply() {
    let a = checked(&[]).unwrap();
    let cfg = session_config(&a).unwrap();
    assert_eq!(cfg, config::Config::default());
    let fp = "ab".repeat(32);
    let a = checked(&[
        "-listen",
        "0.0.0.0:9443",
        "-max-users",
        "7",
        "-allowed-origins",
        "https://a.example, https://b.example",
        "-admin-fingerprints",
        &fp,
        "-registered-only",
    ])
    .unwrap();
    let cfg = session_config(&a).unwrap();
    assert_eq!(a.listen, "0.0.0.0:9443");
    assert_eq!(cfg.max_users, 7);
    assert_eq!(a.allowed_origins.len(), 2);
    assert!(cfg.registered_only && cfg.admin_fingerprints == [fp]);
    // Account limits off (TestDefaultsValidate).
    assert!(checked(&["-account-retention", "0", "-max-registered-users", "0"]).is_ok());
}

/// TestValidateRejects, with Go's messages.
#[test]
fn validate_rejects_like_go() {
    for (args, want) in [
        (
            &["-listen", "nope"][..],
            "-listen \"nope\": address nope: missing port in address",
        ),
        (
            &["-listen", "a:b:c"],
            "-listen \"a:b:c\": address a:b:c: too many colons in address",
        ),
        (
            &["-tls-cert", "a.pem"],
            "-tls-cert and -tls-key must be given together",
        ),
        (
            &["-acme-domains", "x", "-tls-cert", "a", "-tls-key", "b"],
            "-acme-domains and -tls-cert are mutually exclusive",
        ),
        (
            &["-admin-fingerprints", "ABC"],
            "-admin-fingerprints: \"ABC\" is not a 64-character lowercase hex SHA-256",
        ),
        (&["-username-regex", "("], "-username-regex: "),
        (
            &["-allowed-origins", "example.com"],
            "-allowed-origins: \"example.com\" is not an origin (scheme://host[:port])",
        ),
        (
            &["-allowed-origins", "https://a.example/path"],
            "-allowed-origins: \"https://a.example/path\" is not an origin (scheme://host[:port])",
        ),
        (
            &["-public-url", "http://x"],
            "-public-url \"http://x\": must be an https:// URL",
        ),
        (
            &["-public-url", "https://"],
            "-public-url \"https://\": must be an https:// URL",
        ),
        (
            &["-log-level", "loud"],
            "-log-level \"loud\": want debug, info, warn or error",
        ),
        (
            &["-log-level", "DEBUG"],
            "-log-level \"DEBUG\": want debug, info, warn or error",
        ),
        (
            &["-log-format", "xml"],
            "-log-format \"xml\": want text or json",
        ),
        (
            &["-max-bandwidth", "100"],
            "-max-bandwidth must be between 8000 and 1000000",
        ),
        (
            &["-max-users", "0"],
            "-max-users must be between 1 and 100000",
        ),
        (&["-server-name", " "], "-server-name must not be empty"),
        (
            &["-http-listen", "0.0.0.0:8080"],
            "-http-listen \"0.0.0.0:8080\": want a loopback address and port (e.g. 127.0.0.1:8080): plain HTTP must never leave the machine",
        ),
        (
            &["-http-listen", "localhost:8080"],
            "want a loopback address",
        ),
        (
            &["-mumble-classic-tls-cert", "a.pem"],
            "-mumble-classic-tls-cert and -mumble-classic-tls-key go together",
        ),
        (
            &["-mumble-classic-listen", "nope"],
            "-mumble-classic-listen \"nope\": address nope: missing port in address",
        ),
        (
            &["-video-transcode", "maybe"],
            "-video-transcode \"maybe\": want auto, on or off",
        ),
        (
            &["-video-transcode-max", "0"],
            "-video-transcode auto needs -ffmpeg and a -video-transcode-max of at least 1",
        ),
        (
            &["-video-transcode", "on", "-ffmpeg", ""],
            "-video-transcode on needs -ffmpeg and a -video-transcode-max of at least 1",
        ),
        (
            &["-camera-transcode-max", "0"],
            "-camera-transcode needs a -camera-transcode-max of at least 1",
        ),
        (
            &["-account-retention", "1m"],
            "-account-retention must be 0 (never) or at least 1h",
        ),
        (
            &["-account-retention", "-1h"],
            "-account-retention must be 0 (never) or at least 1h",
        ),
        (&["-blob-gc-age", "-1h"], "-blob-gc-age must be at least 1m"),
        (
            &["-guest-avatar-retention", "59m"],
            "-guest-avatar-retention must be at least 1h",
        ),
        (
            &["-max-comment-length", "0"],
            "-max-comment-length must be between 1 and 200000",
        ),
        (
            &["-plugin-message-burst", "0"],
            "-plugin-message-burst must be at least 1",
        ),
        (
            &["-channel-count-limit", "0"],
            "-channel-count-limit must be at least 1",
        ),
        (
            &["-blob-uploads-in-flight-bytes", "1000"],
            "-blob-uploads-in-flight-bytes must be 0 or at least the largest blob limit (4194304)",
        ),
        (
            &["-trusted-proxies", "10.0.0.0/99"],
            "-trusted-proxies: \"10.0.0.0/99\" is not an IP address or CIDR",
        ),
        (
            &["-max-camera-bandwidth", "99999"],
            "-camera needs -max-camera-bandwidth of at least 100000 bit/s (99999)",
        ),
        (
            &["-max-video-fps", "61"],
            "-screen-share needs -max-video-fps between 1 and 60",
        ),
        (&["-data-dir", ""], "-data-dir must not be empty"),
    ] {
        let e = checked(args).unwrap_err();
        assert!(e.contains(want), "{args:?}: {e}");
    }
    // Off, the classic gateway's address and pair are not checked; the
    // camera transcoders only matter with -camera-transcode.
    assert!(checked(&["-mumble-classic=false", "-mumble-classic-listen=nope"]).is_ok());
    assert!(checked(&["-camera-transcode=false", "-camera-transcode-max", "0"]).is_ok());
    assert!(checked(&["-video-transcode", "off", "-video-transcode-max", "0"]).is_ok());
    // Every problem is reported, one per line, in Go's order.
    assert_eq!(
        checked(&["-listen", "x", "-log-format", "y", "-max-users", "0"]).unwrap_err(),
        "-listen \"x\": address x: missing port in address\n-max-users must be between 1 and 100000\n-log-format \"y\": want text or json"
    );
}

#[test]
fn addresses_and_urls_read_like_go() {
    for (s, want) in [
        (":8443", Ok(("", "8443"))),
        ("[::1]:80", Ok(("::1", "80"))),
        ("host:", Ok(("host", ""))),
        ("[::1]", Err("address [::1]: missing port in address")),
        ("[::1", Err("address [::1: missing ']' in address")),
        ("[::1]x:1", Err("address [::1]x:1: missing port in address")),
        (
            "[a]:1:2",
            Err("address [a]:1:2: too many colons in address"),
        ),
        ("a[b]:1", Err("address a[b]:1: unexpected '[' in address")),
        ("a]:1", Err("address a]:1: unexpected ']' in address")),
    ] {
        let got = split_host_port_go(s);
        match want {
            Ok((h, p)) => assert_eq!(got, Ok((h.to_string(), p.to_string())), "{s}"),
            Err(e) => assert_eq!(got, Err(e.to_string()), "{s}"),
        }
    }
    for ok in [
        "10.0.0.0/8",
        "192.0.2.1",
        "::1",
        "2001:db8::/32",
        "fe80::1%eth0",
        "0.0.0.0/0",
    ] {
        assert!(is_addr_or_prefix(ok), "{ok}");
    }
    for bad in [
        "10.0.0.0/33",
        "10.0.0.0/08",
        "nope",
        "fe80::1%eth0/64",
        "10.0.0.0/",
        "1.2.3.4%x",
    ] {
        assert!(!is_addr_or_prefix(bad), "{bad}");
    }
    assert_eq!(
        parse_url("HTTPS://voice.example.com:8443/x?y#z"),
        Ok(("https".into(), "voice.example.com:8443".into(), "/x".into()))
    );
    assert!(parse_url("https://bad host").is_err());
    assert!(parse_url("https://h:port").is_err());
    assert!(parse_url("://x").is_err());
    assert_eq!(
        parse_url("https:opaque"),
        Ok(("https".into(), "".into(), "".into()))
    );
}

/// `-max-attachment-bytes` (and every limit flag) reaches the configuration
/// the blob uploads are checked against (`session::blobs::check_put`).
#[test]
fn limit_flags_reach_the_session_config() {
    let pairs = [("MUMBLE_NEO_UPLINK_BANDWIDTH", "100000000")];
    let a = parse(
        &v(&[
            "-max-attachment-bytes",
            "65536",
            "-camera-transcode=false",
            "-video-transcode-max",
            "2",
        ]),
        &env_of(&pairs),
    )
    .unwrap();
    let cfg = session_config(&a).unwrap();
    validate(&a, &cfg).unwrap();
    assert_eq!(cfg.max_attachment_bytes, 65536);
    assert_eq!(cfg.uplink_bandwidth, 100_000_000);
    assert!(!cfg.camera_transcode);
    assert_eq!(cfg.video_transcode_max, 2);
    // Over Go's MaxAttachBytesLimit, and so over the default in-flight
    // budget too (the Go binary prints the same two lines).
    assert_eq!(
        checked(&["-max-attachment-bytes", "268435457"]).unwrap_err(),
        "-max-attachment-bytes must be between 0 and 268435456\n-blob-uploads-in-flight-bytes must be 0 or at least the largest blob limit (268435457)"
    );
    // Both welcome flags: the file wins, as in Go.
    let a = parse(
        &v(&["-welcome-text-file", "/w.md", "-welcome-text", "hi"]),
        &no_env,
    )
    .unwrap();
    let cfg = session_config(&a).unwrap();
    assert_eq!(
        (cfg.welcome_text.as_str(), cfg.welcome_text_file.as_str()),
        ("hi", "/w.md")
    );
}
