//! The mumble-neo binary and its relay: `/api/v1/info` advertises
//! `/neo/v1/ws`, the Rust client transport dials it (forced to the relay), and
//! the flags that gate it (`-allowed-origins`, `-trusted-proxies`) act. Each
//! test starts the binary on a free port with a temporary data directory and
//! kills it when the test ends, on failure too.

use std::net::{TcpListener, UdpSocket};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use neo_server::server;
use neo_transport::{CONTROL_STREAM, DialMode, DialOptions, Error, Transport, dial, write_message};

struct Bin {
    child: Child,
    port: u16,
    _dir: tempfile::TempDir,
}

impl Drop for Bin {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A port free for TCP and UDP both (the server uses one number).
fn free_port() -> u16 {
    for _ in 0..100 {
        let t = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = t.local_addr().unwrap().port();
        if UdpSocket::bind(("127.0.0.1", port)).is_ok() {
            return port;
        }
    }
    panic!("no port free for TCP and UDP");
}

fn start(extra: &[&str]) -> Bin {
    start_env(extra, &[])
}

/// Like [`start`], with `envs` added to the environment and the server's
/// stderr kept in `<data dir>/stderr.log`.
fn start_env(extra: &[&str], envs: &[(&str, &str)]) -> Bin {
    let dir = tempfile::tempdir().unwrap();
    let port = free_port();
    let log = std::fs::File::create(dir.path().join("stderr.log")).unwrap();
    let binary = std::env::var_os("NEO_RELAY_SERVER_BIN")
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_mumble-neo").into());
    let child = Command::new(binary)
        .args(["-listen", &format!("127.0.0.1:{port}"), "-data-dir"])
        .arg(dir.path())
        .arg("-mumble-classic=false")
        .args(extra)
        .env_remove("NEO_TEST_KNOBS")
        .env_remove(neo_server::voice::TAP_ENV)
        .envs(envs.iter().copied())
        .stdout(Stdio::null())
        .stderr(log)
        .spawn()
        .unwrap();
    let mut bin = Bin {
        child,
        port,
        _dir: dir,
    };
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(st) = bin.child.try_wait().unwrap() {
            panic!("server exited early: {st}");
        }
        if matches!(
            server::get_healthz("127.0.0.1", &port.to_string()),
            Ok((200, _))
        ) {
            return bin;
        }
        assert!(Instant::now() < deadline, "server did not come up");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn rt() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap()
}

const UPGRADE: &str = "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Protocol: neo.v1\r\n";

#[test]
fn info_advertises_the_relay_and_a_client_reaches_the_server_over_it() {
    let bin = start(&[]);
    let port = bin.port.to_string();
    let (code, head, body) = server::get("127.0.0.1", &port, "/api/v1/info", "").unwrap();
    assert_eq!(code, 200, "{body}");
    // After webtransport, before passwordRequired, as Go's struct order has it.
    assert!(
        body.contains(r#""certHashes":["#)
            && body.contains(r#"},"relay":{"url":"/neo/v1/ws"},"passwordRequired":false"#),
        "{body}"
    );
    assert!(
        head.contains(&format!("Alt-Svc: h3=\":{port}\"; ma=86400\r\n")),
        "{head}"
    );
    // A request for the path that is not an upgrade is answered by the relay,
    // with Alt-Svc like every answer of Go's handler.
    let (code, head, body) = server::get("127.0.0.1", &port, "/neo/v1/ws", "").unwrap();
    assert_eq!((code, body.as_str()), (400, "WebSocket only\n"));
    assert!(
        head.contains(&format!("Alt-Svc: h3=\":{port}\"; ma=86400\r\n")),
        "{head}"
    );
    // An undecodable URL is refused before any handler, without it (net/http).
    let (code, head, _) = server::get("127.0.0.1", &port, "/%zz", "").unwrap();
    assert_eq!(code, 400);
    assert!(!head.contains("Alt-Svc"), "{head}");

    rt().block_on(async {
        let address = format!("127.0.0.1:{port}");
        let pin = match dial(&address, &DialOptions::default()).await {
            Err(Error::UntrustedCertificate { sha256, .. }) => sha256,
            other => panic!("expected an untrusted certificate: {:?}", other.map(|_| ())),
        };
        let d = dial(
            &address,
            &DialOptions {
                mode: DialMode::Relay,
                pinned_cert_sha256: vec![pin],
                timeout: Duration::from_secs(5),
                ..DialOptions::default()
            },
        )
        .await
        .expect("relay session");
        assert_eq!(d.session.transport(), Transport::Relay);
        // The session layer is attached: a Hello of protocol 1 is rejected with
        // WRONG_VERSION, close code 101.
        let (mut send, _recv) = d.session.open_bi(CONTROL_STREAM).await.unwrap();
        let m = neo_proto::neo::v1::ClientMessage {
            req: 0,
            msg: Some(neo_proto::neo::v1::client_message::Msg::Hello(
                neo_proto::neo::v1::Hello {
                    proto_major: 1,
                    ..Default::default()
                },
            )),
        };
        write_message(&mut send, &prost::Message::encode_to_vec(&m))
            .await
            .unwrap();
        let e = tokio::time::timeout(Duration::from_secs(3), d.session.closed()).await.unwrap();
        assert!(
            matches!(e, Error::Closed { code: 101, ref reason } if reason == "protocol 1 is not supported (server speaks 2)"),
            "{e:?}"
        );
    });
}

#[test]
fn the_origin_flags_apply_to_the_relay_too() {
    let bin = start(&["-allowed-origins", "https://app.example.org"]);
    let port = bin.port.to_string();
    let get = |origin: &str| {
        server::get(
            "127.0.0.1",
            &port,
            "/neo/v1/ws",
            &format!("{UPGRADE}Origin: {origin}\r\n"),
        )
        .unwrap()
        .0
    };
    assert_eq!(get("https://evil.example"), 403);
    assert_eq!(get("http://127.0.0.1"), 403);
    // The 101 of an accepted upgrade carries Alt-Svc too.
    let (code, head, _) = server::get(
        "127.0.0.1",
        &port,
        "/neo/v1/ws",
        &format!("{UPGRADE}Origin: https://app.example.org\r\n"),
    )
    .unwrap();
    assert_eq!(code, 101, "{head}");
    assert!(
        head.contains(&format!("Alt-Svc: h3=\":{port}\"; ma=86400\r\n")),
        "{head}"
    );
}

#[test]
fn default_connection_burst_is_shared_by_webtransport_and_relay() {
    let bin = start(&[]);
    let port = bin.port.to_string();
    let address = format!("127.0.0.1:{port}");
    rt().block_on(async {
        let pin = match dial(&address, &DialOptions::default()).await {
            Err(Error::UntrustedCertificate { sha256, .. }) => sha256,
            other => panic!("expected development certificate: {:?}", other.map(|_| ())),
        };
        let started = Instant::now();
        let direct = dial(
            &address,
            &DialOptions {
                mode: DialMode::WebTransport,
                pinned_cert_sha256: vec![pin],
                timeout: Duration::from_secs(3),
                ..DialOptions::default()
            },
        )
        .await
        .expect("WebTransport is admitted on a fresh bucket");
        assert_eq!(direct.session.transport(), Transport::WebTransport);
        let relay = DialOptions {
            mode: DialMode::Relay,
            pinned_cert_sha256: vec![pin],
            timeout: Duration::from_secs(3),
            ..DialOptions::default()
        };
        for attempt in 1..=10 {
            let result = dial(&address, &relay).await;
            if attempt < 10 {
                assert_eq!(result.unwrap().session.transport(), Transport::Relay);
            } else {
                assert!(
                    matches!(result, Err(Error::HttpStatus(429))),
                    "relay attempt {attempt} must share the WebTransport bucket: {result:?}"
                );
            }
        }
        assert!(
            started.elapsed() < Duration::from_millis(500),
            "a default token could refill"
        );
    });
}

#[test]
fn voice_tap_requires_explicit_test_mode() {
    let dir = tempfile::tempdir().unwrap();
    let tap = dir.path().join("voice-tap");
    let config = (neo_server::voice::TAP_ENV, tap.to_str().unwrap());
    let bin = start_env(&[], &[config]);
    assert!(!tap.exists());
    drop(bin);

    let bin = start_env(&[], &[config, ("NEO_TEST_KNOBS", "1")]);
    assert!(tap.is_file());
    drop(bin);
}

/// Stray test knobs leave production admission in force and emit a warning.
#[test]
fn the_test_knobs_act_only_when_enabled() {
    let tight = [
        ("NEO_TEST_CONNECT_RATE", "0.001"),
        ("NEO_TEST_CONNECT_BURST", "1"),
    ];
    let upgrades = |bin: &Bin| -> Vec<u16> {
        let port = bin.port.to_string();
        (0..3)
            .map(|_| {
                server::get(
                    "127.0.0.1",
                    &port,
                    "/neo/v1/ws",
                    &format!("{UPGRADE}Origin: https://127.0.0.1:{port}\r\n"),
                )
                .unwrap()
                .0
            })
            .collect()
    };
    let log = |bin: &Bin| std::fs::read_to_string(bin._dir.path().join("stderr.log")).unwrap();

    let bin = start_env(&[], &tight);
    assert_eq!(upgrades(&bin), [101, 101, 101]);
    let l = log(&bin);
    assert!(
        l.contains(
            "level=WARN msg=\"test knobs ignored: NEO_TEST_KNOBS is not 1\" vars=\"NEO_TEST_CONNECT_RATE NEO_TEST_CONNECT_BURST\""
        ),
        "{l}"
    );
    assert!(!l.contains("test knobs in effect"), "{l}");
    drop(bin);

    let mut on = tight.to_vec();
    on.push(("NEO_TEST_KNOBS", "1"));
    let bin = start_env(&[], &on);
    assert_eq!(upgrades(&bin), [101, 429, 429]);
    let l = log(&bin);
    assert!(
        l.contains("level=WARN msg=\"test knobs in effect:")
            && l.contains("vars=\"NEO_TEST_CONNECT_RATE=0.001 NEO_TEST_CONNECT_BURST=1\""),
        "{l}"
    );

    // A value that does not parse stops the start, like a bad flag.
    let dir = tempfile::tempdir().unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_mumble-neo"))
        .arg("-data-dir")
        .arg(dir.path())
        .envs([("NEO_TEST_KNOBS", "1"), ("NEO_TEST_IDLE_TIMEOUT", "2")])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(
        String::from_utf8_lossy(&out.stderr),
        "mumble-neo: NEO_TEST_IDLE_TIMEOUT=\"2\": invalid duration \"2\"\n"
    );
}

#[test]
fn a_bad_trusted_proxies_value_stops_the_start_with_exit_1() {
    // Go: config.Validate's message, returned from run: exit 1.
    let dir = tempfile::tempdir().unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_mumble-neo"))
        .args(["-trusted-proxies", "10.0.0.0/99", "-data-dir"])
        .arg(dir.path())
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(
        String::from_utf8_lossy(&out.stderr),
        "mumble-neo: -trusted-proxies: \"10.0.0.0/99\" is not an IP address or CIDR\n"
    );
}

#[test]
fn the_screen_share_camera_and_share_audio_limits_are_flags_like_go() {
    // Accepted (the session tests show them advertised and enforced).
    let _bin = start(&[
        "-max-video-bandwidth",
        "100000",
        "-max-video-frame-bytes",
        "16384",
        "-max-video-width",
        "1280",
        "-max-video-height",
        "720",
        "-max-video-fps",
        "15",
        "-max-screen-shares-per-channel",
        "1",
        "-max-share-audio-bandwidth",
        "16000",
        "-max-camera-bandwidth",
        "100000",
        "-max-camera-frame-bytes",
        "16384",
        "-max-camera-width",
        "1920",
        "-max-camera-height",
        "1080",
        "-max-camera-fps",
        "24",
        "-max-cameras-per-channel",
        "3",
    ]);
    // Out of range: Go's message (config.Validate), exit 1.
    let dir = tempfile::tempdir().unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_mumble-neo"))
        .args(["-max-camera-bandwidth", "99999", "-data-dir"])
        .arg(dir.path())
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert!(
        String::from_utf8_lossy(&out.stderr).contains(
            "mumble-neo: -camera needs -max-camera-bandwidth of at least 100000 bit/s (99999)"
        ),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn the_retention_flags_are_read_and_checked_like_go() {
    // Accepted, in Go's duration syntax.
    let _bin = start(&[
        "-account-retention",
        "720h",
        "-blob-gc-age",
        "90m",
        "-guest-avatar-retention",
        "0.5h0m1800s",
    ]);
    // Below the floor: Go's message, exit 1 (the child is killed after 20 s
    // if it starts anyway).
    for (flag, value, why) in [
        (
            "-account-retention",
            "30m",
            "-account-retention must be 0 (never) or at least 1h",
        ),
        ("-blob-gc-age", "59s", "-blob-gc-age must be at least 1m"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let err = dir.path().join("stderr");
        let mut child = Command::new(env!("CARGO_BIN_EXE_mumble-neo"))
            .args([
                "-listen",
                "127.0.0.1:0",
                "-mumble-classic=false",
                flag,
                value,
                "-data-dir",
            ])
            .arg(dir.path())
            .stdout(Stdio::null())
            .stderr(std::fs::File::create(&err).unwrap())
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        let st = loop {
            if let Some(st) = child.try_wait().unwrap() {
                break st;
            }
            if Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("{flag} {value}: the server started");
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        let text = std::fs::read_to_string(&err).unwrap();
        assert_eq!(st.code(), Some(1), "{flag} {value}: {text}");
        assert!(text.contains(why), "{flag} {value}: {text}");
    }
}
