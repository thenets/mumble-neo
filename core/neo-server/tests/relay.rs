//! The WebSocket relay against real traffic: the Rust client's own transport
//! (`neo_transport::dial`, forced to the relay) talks to the server over TLS,
//! the HTTP upgrade, RFC 6455 framing and the multiplexer, with a handler per
//! test on the server side. Each test starts its own server (a thread with its
//! own runtime, stopped when the test ends, on failure too).

use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use bytes::Bytes;
use neo_server::assets::Assets;
use neo_server::origin::{Admission, OriginPolicy};
use neo_server::relay::{self, Relay};
use neo_server::server;
use neo_server::web::{Handler as WebHandler, Options as WebOptions};
use neo_transport::{
    CONTROL_STREAM, DialMode, DialOptions, Dialed, Error, StreamError, Transport, dial,
    read_message, write_message,
};
use neo_wire::{CLOSE_PROTOCOL_ERROR, CloseCode, RejectReason, StreamKind};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Notify;

struct Fixture {
    port: u16,
    relay: Arc<Relay>,
    stop: Arc<Notify>,
    thread: Option<JoinHandle<()>>,
}

impl Fixture {
    fn start(handler: relay::Handler) -> Fixture {
        let adm = Arc::new(Admission::new(OriginPolicy::default(), 1e6, 1_000_000, 100));
        Fixture::start_with(handler, adm, |_| {})
    }

    fn start_with(
        handler: relay::Handler,
        admission: Arc<Admission>,
        configure: impl FnOnce(&mut relay::Options),
    ) -> Fixture {
        let mut o = relay::Options::new(admission, handler);
        o.stream_kind_timeout = Duration::from_millis(500);
        configure(&mut o);
        let relay = Relay::new(o);
        let mut web = WebOptions::new("vtest", "ctest", Assets::Memory(vec![]));
        web.relay = true;
        let web = Arc::new(WebHandler::new(web));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let stop = Arc::new(Notify::new());
        let (r, s) = (relay.clone(), stop.clone());
        let thread = std::thread::spawn(move || {
            server::serve_until(listener, web, Some(r), s).unwrap();
        });
        wait_up(port);
        Fixture {
            port,
            relay,
            stop,
            thread: Some(thread),
        }
    }

    fn address(&self) -> String {
        format!("127.0.0.1:{}", self.port)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.stop.notify_one();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn wait_up(port: u16) {
    for _ in 0..200 {
        if matches!(
            server::get_healthz("127.0.0.1", &port.to_string()),
            Ok((200, _))
        ) {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("server did not come up");
}

fn rt() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
}

/// The throwaway TCP certificate's hash, the way a client first learns it.
async fn pin_of(address: &str) -> [u8; 32] {
    let probe = DialOptions {
        timeout: DIAL_TIMEOUT,
        ..DialOptions::default()
    };
    match dial(address, &probe).await {
        Err(Error::UntrustedCertificate { sha256, .. }) => sha256,
        other => panic!(
            "expected an untrusted certificate, got {:?}",
            other.map(|_| ())
        ),
    }
}

async fn dial_relay(address: &str) -> Result<Dialed, Error> {
    let options = DialOptions {
        mode: DialMode::Relay,
        pinned_cert_sha256: vec![pin_of(address).await],
        timeout: DIAL_TIMEOUT,
        ..DialOptions::default()
    };
    dial(address, &options).await
}

/// How long a test's dial may take. Generous on purpose: when the machine is
/// busy (the full gate runs browsers beside these tests) a TLS handshake can
/// take seconds, and a dial that gave up early may still be accepted by the
/// server later, which holds an unauthenticated slot and breaks the count
/// the cap tests assert (the intermittent failure of the cap test).
const DIAL_TIMEOUT: Duration = Duration::from_secs(30);

/// Echo: a bidi stream's body comes back; a client uni stream comes back as a
/// datagram `[kind] body`; a datagram `"down"` makes the server open a
/// voice-down stream with `"down"` in it, any other comes back as it is.
fn echo() -> relay::Handler {
    Arc::new(|s: Arc<relay::Session>| {
        Box::pin(async move {
            s.authenticated();
            let s1 = s.clone();
            tokio::spawn(async move {
                while let Some((_, mut send, mut recv)) = s1.accept_stream().await {
                    tokio::spawn(async move {
                        let _ = tokio::io::copy(&mut recv, &mut send).await;
                        let _ = send.shutdown().await;
                    });
                }
            });
            let s2 = s.clone();
            tokio::spawn(async move {
                while let Some((kind, mut recv)) = s2.accept_uni_stream().await {
                    let s3 = s2.clone();
                    tokio::spawn(async move {
                        let mut body = vec![kind as u8];
                        let _ = recv.read_to_end(&mut body).await;
                        let _ = s3.send_datagram(&body);
                    });
                }
            });
            let s4 = s.clone();
            tokio::spawn(async move {
                while let Ok(d) = s4.receive_datagram().await {
                    if d == b"down" {
                        if let Ok(mut out) = s4.open_uni_stream(StreamKind::VoiceDown).await {
                            let _ = out.write_all(b"down").await;
                            let _ = out.shutdown().await;
                        }
                    } else {
                        let _ = s4.send_datagram(&d);
                    }
                }
            });
            s.closed().await;
        })
    })
}

#[test]
fn streams_datagrams_and_server_streams_work_over_the_relay() {
    let f = Fixture::start(echo());
    rt().block_on(async {
        let d = dial_relay(&f.address()).await.expect("relay session");
        assert_eq!(d.session.transport(), Transport::Relay);
        assert_eq!(d.session.authority(), f.address());
        assert!(d.info.relay_url.is_some(), "info advertises the relay");
        let s = &d.session;

        // Control stream: a framed message and its echo.
        let (mut send, mut recv) = s.open_bi(CONTROL_STREAM).await.unwrap();
        write_message(&mut send, b"hello relay").await.unwrap();
        assert_eq!(read_message(&mut recv).await.unwrap(), &b"hello relay"[..]);

        // A voice-up uni stream arrives with its kind (echoed as a datagram).
        let mut up = s.open_uni(StreamKind::VoiceUp as u8).await.unwrap();
        up.write_all(b"opus").await.unwrap();
        up.shutdown().await.unwrap();
        assert_eq!(
            s.receive_datagram().await.unwrap(),
            &[3u8, b'o', b'p', b'u', b's'][..]
        );

        // Datagrams, and a server-opened uni stream with its kind byte.
        s.send_datagram(Bytes::from_static(b"ping")).unwrap();
        assert_eq!(s.receive_datagram().await.unwrap(), &b"ping"[..]);
        s.send_datagram(Bytes::from_static(b"down")).unwrap();
        let (kind, mut down) = s.accept_uni().await.unwrap();
        assert_eq!(kind, StreamKind::VoiceDown as u8);
        let mut body = Vec::new();
        down.read_to_end(&mut body).await.unwrap();
        assert_eq!(body, b"down");

        // More than the 1200-byte datagram limit is refused by the sender.
        assert!(s.send_datagram(Bytes::from(vec![0u8; 1201])).is_err());
        assert!(f.relay.sessions() >= 1);
    });
}

#[test]
fn four_megabytes_cross_the_flow_control_windows_both_ways() {
    let f = Fixture::start(echo());
    rt().block_on(async {
        let d = dial_relay(&f.address()).await.unwrap();
        // Blob streams may carry bodies; the first stream must be control.
        let (mut c_send, mut c_recv) = d.session.open_bi(CONTROL_STREAM).await.unwrap();
        write_message(&mut c_send, b"x").await.unwrap();
        read_message(&mut c_recv).await.unwrap();

        let (mut send, mut recv) = d.session.open_bi(StreamKind::BlobPut as u8).await.unwrap();
        const SIZE: usize = 4 << 20; // 16 times the 256 KiB stream window, past the 4 MiB session window with the echo
        let data: Vec<u8> = (0..SIZE).map(|i| (i % 251) as u8).collect();
        let want = data.clone();
        let writer = tokio::spawn(async move {
            for chunk in data.chunks(64 << 10) {
                send.write_all(chunk).await.unwrap();
            }
            send.shutdown().await.unwrap();
        });
        let mut got = Vec::with_capacity(SIZE);
        tokio::time::timeout(Duration::from_secs(30), recv.read_to_end(&mut got))
            .await
            .expect("echo finished")
            .unwrap();
        writer.await.unwrap();
        assert_eq!(got.len(), SIZE);
        assert!(got == want, "the echoed bytes differ");
    });
}

#[test]
fn bad_stream_kinds_are_reset_and_stream_order_is_enforced() {
    let f = Fixture::start(echo());
    rt().block_on(async {
        // A well-formed session first, then an unknown kind and a kind that
        // is not for a client bidi stream: both are reset with code 1.
        let d = dial_relay(&f.address()).await.unwrap();
        let (mut c, mut cr) = d.session.open_bi(CONTROL_STREAM).await.unwrap();
        write_message(&mut c, b"x").await.unwrap();
        read_message(&mut cr).await.unwrap();
        for bad in [0x7fu8, StreamKind::VoiceUp as u8] {
            let (mut send, mut recv) = d.session.open_bi(bad).await.unwrap();
            send.write_all(b"x").await.unwrap();
            let e = recv.read_u8().await.unwrap_err();
            assert_eq!(stream_error(&e), Some(StreamError::Reset(1)), "kind {bad:#x}");
        }
        // A uni stream with a kind that is not client-uni is stopped (code 1).
        let mut up = d.session.open_uni(StreamKind::Control as u8).await.unwrap();
        let e = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Err(e) = up.write_all(&[0u8; 1024]).await {
                    return e;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the uni stream was stopped");
        assert_eq!(stream_error(&e), Some(StreamError::Stopped(1)));
        // A second control stream is a protocol error: the session closes (1).
        let (mut c2, _) = d.session.open_bi(CONTROL_STREAM).await.unwrap();
        let _ = c2.write_all(b"x").await;
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(3), d.session.closed()).await.unwrap(),
            Error::Closed { code, .. } if code == CLOSE_PROTOCOL_ERROR.0
        ));

        // A session whose first stream is not the control stream is closed.
        let d = dial_relay(&f.address()).await.unwrap();
        let (mut send, _recv) = d.session.open_bi(StreamKind::BlobGet as u8).await.unwrap();
        let _ = send.write_all(b"x").await;
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(3), d.session.closed()).await.unwrap(),
            Error::Closed { code, reason } if code == 1 && reason.contains("first stream must be the control stream")
        ));
    });
}

/// The stream reset or stop a failed read or write carries.
fn stream_error(e: &std::io::Error) -> Option<StreamError> {
    e.get_ref()?.downcast_ref::<StreamError>().copied()
}

fn closing_handler(code: CloseCode, msg: &'static str) -> relay::Handler {
    Arc::new(move |s: Arc<relay::Session>| {
        Box::pin(async move {
            // Wait for the control stream, then close like a rejected hello.
            let _ = s.accept_stream().await;
            s.close_with_error(code, msg);
            // Only the first call sends a code.
            s.close_with_error(CloseCode(2), "ignored");
            s.closed().await;
        })
    })
}

#[test]
fn the_close_code_and_reason_reach_the_client() {
    let f = Fixture::start(closing_handler(
        CloseCode::reject(RejectReason::WrongServerPassword),
        "wrong password",
    ));
    rt().block_on(async {
        let d = dial_relay(&f.address()).await.unwrap();
        let (mut send, _recv) = d.session.open_bi(CONTROL_STREAM).await.unwrap();
        write_message(&mut send, b"hello").await.unwrap();
        let e = tokio::time::timeout(Duration::from_secs(3), d.session.closed())
            .await
            .unwrap();
        assert!(
            matches!(e, Error::Closed { code: 103, ref reason } if reason == "wrong password"),
            "{e:?}"
        );
    });
}

#[test]
fn a_handler_that_returns_closes_normally_and_one_that_panics_internally() {
    let ret: relay::Handler = Arc::new(|_| Box::pin(async {}));
    let f = Fixture::start(ret);
    rt().block_on(async {
        let d = dial_relay(&f.address()).await.unwrap();
        let e = tokio::time::timeout(Duration::from_secs(3), d.session.closed())
            .await
            .unwrap();
        assert!(matches!(e, Error::Closed { code: 0, .. }), "{e:?}");
    });

    let boom: relay::Handler = Arc::new(|_| Box::pin(async { panic!("handler bug") }));
    let f = Fixture::start(boom);
    rt().block_on(async {
        let d = dial_relay(&f.address()).await.unwrap();
        let e = tokio::time::timeout(Duration::from_secs(3), d.session.closed())
            .await
            .unwrap();
        assert!(
            matches!(e, Error::Closed { code: 2, ref reason } if reason == "internal error"),
            "{e:?}"
        );
        // The server still takes sessions.
        assert!(dial_relay(&f.address()).await.is_ok());
    });
}

#[test]
fn session_facts_and_shutdown() {
    let seen: Arc<Mutex<Option<(String, String, bool)>>> = Arc::new(Mutex::new(None));
    let s2 = seen.clone();
    let handler: relay::Handler = Arc::new(move |s: Arc<relay::Session>| {
        let seen = s2.clone();
        Box::pin(async move {
            *seen.lock().unwrap() = Some((
                s.authority().to_string(),
                s.origin().to_string(),
                s.remote_addr().ip().is_loopback(),
            ));
            s.closed().await;
        })
    });
    let f = Fixture::start(handler);
    rt().block_on(async {
        let d = dial_relay(&f.address()).await.unwrap();
        for _ in 0..100 {
            if seen.lock().unwrap().is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let (authority, origin, loopback) = seen.lock().unwrap().clone().unwrap();
        assert_eq!(authority, f.address(), "the signed authority is the Host");
        assert_eq!(origin, "", "a native client sends no Origin");
        assert!(loopback);
        assert_eq!(f.relay.sessions(), 1);

        // Shutting down closes the session with 205, "server shutting down".
        let relay = f.relay.clone();
        let shut = tokio::spawn(async move { relay.shutdown().await });
        let e = tokio::time::timeout(Duration::from_secs(3), d.session.closed()).await.unwrap();
        assert!(matches!(e, Error::Closed { code: 205, ref reason } if reason == "server shutting down"), "{e:?}");
        shut.await.unwrap();
        // New upgrades are refused with 503 while shutting down.
        assert!(matches!(dial_relay(&f.address()).await, Err(Error::HttpStatus(503))));
    });
}

const UPGRADE: &str = "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";

fn raw(port: u16, extra: &str) -> u16 {
    server::get("127.0.0.1", &port.to_string(), "/neo/v1/ws", extra)
        .unwrap()
        .0
}

#[test]
fn bad_requests_and_the_origin_policy_get_the_documented_statuses() {
    let adm = Arc::new(Admission::new(
        OriginPolicy::new(&["https://app.example.org".to_string()], false),
        1e6,
        1_000_000,
        100,
    ));
    let f = Fixture::start_with(echo(), adm, |_| {});
    let sub = "Sec-WebSocket-Protocol: neo.v1\r\n";
    // Not an upgrade, or no neo.v1: 400.
    assert_eq!(raw(f.port, ""), 400);
    assert_eq!(raw(f.port, UPGRADE), 400);
    assert_eq!(
        raw(
            f.port,
            &format!("{UPGRADE}Sec-WebSocket-Protocol: other\r\n")
        ),
        400
    );
    assert_eq!(
        raw(
            f.port,
            &format!("Connection: Upgrade\r\nUpgrade: websocket\r\n{sub}")
        ),
        400
    );
    // Origin: another site 403; the allowed one and the page's own host pass.
    assert_eq!(
        raw(
            f.port,
            &format!("{UPGRADE}{sub}Origin: https://evil.example\r\n")
        ),
        403
    );
    assert_eq!(
        raw(
            f.port,
            &format!("{UPGRADE}{sub}Origin: http://127.0.0.1:{}\r\n", f.port)
        ),
        403
    );
    // (A real upgrade answers 101 and then speaks WebSocket, which the blocking
    // helper would wait on: the dial tests above cover that path.)
    let body = server::get("127.0.0.1", &f.port.to_string(), "/neo/v1/ws", "")
        .unwrap()
        .2;
    assert_eq!(body, "WebSocket only\n");
}

#[test]
fn the_rate_limit_and_the_unauthenticated_cap_answer_429_and_503() {
    // Cap: one session in its handshake at a time.
    let hold: relay::Handler =
        Arc::new(|s: Arc<relay::Session>| Box::pin(async move { s.closed().await }));
    let adm = Arc::new(Admission::new(OriginPolicy::default(), 1e6, 1_000_000, 1));
    let f = Fixture::start_with(hold.clone(), adm.clone(), |_| {});
    rt().block_on(async {
        let first = dial_relay(&f.address()).await.unwrap();
        assert_eq!(adm.unauthenticated(), 1);
        assert!(matches!(
            dial_relay(&f.address()).await,
            Err(Error::HttpStatus(503))
        ));
        drop(first);
        let mut ok = false;
        for _ in 0..100 {
            if dial_relay(&f.address()).await.is_ok() {
                ok = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(ok, "the slot is free again once the session ended");
    });
    drop(f);

    // Rate: a burst of 2 and a very slow refill.
    let adm = Arc::new(Admission::new(OriginPolicy::default(), 0.001, 3, 100));
    let f = Fixture::start_with(hold, adm, |_| {});
    rt().block_on(async {
        // Only an upgrade request takes a token (the certificate probe and the
        // info fetch do not): three sessions spend the burst, the fourth is 429.
        let mut held = Vec::new();
        for _ in 0..3 {
            held.push(dial_relay(&f.address()).await.expect("within the burst"));
        }
        assert!(matches!(
            dial_relay(&f.address()).await,
            Err(Error::HttpStatus(429))
        ));
        assert_eq!(
            raw(
                f.port,
                &format!("{UPGRADE}Sec-WebSocket-Protocol: neo.v1\r\n")
            ),
            429
        );
        drop(held);
    });
}

/// Status and body of one upgrade request, with `extra` as its header lines.
fn answer(port: u16, extra: &str) -> (u16, String) {
    let (code, _, body) = server::get("127.0.0.1", &port.to_string(), "/neo/v1/ws", extra).unwrap();
    (code, body)
}

const SUB: &str = "Sec-WebSocket-Protocol: neo.v1\r\n";
const GOOD_KEY: &str = "dGhlIHNhbXBsZSBub25jZQ==";

/// The upgrade headers with the key line (and optionally the version) chosen
/// by the test.
fn handshake(version: &str, key_lines: &str) -> String {
    format!("Connection: Upgrade\r\nUpgrade: websocket\r\n{SUB}{version}{key_lines}")
}

const V13: &str = "Sec-WebSocket-Version: 13\r\n";

/// The Go reference (`websocket.Accept` behind relay.go) refuses a malformed
/// key with its own message: base64 of exactly 16 bytes, not repeated. The
/// differential script `scripts/rust-port/ws-handshake-parity.sh` compares the
/// two servers' answers byte for byte; these are the same cases, offline.
#[test]
fn malformed_keys_are_refused_with_the_go_messages() {
    let f = Fixture::start(echo());
    let key = |k: &str| format!("Sec-WebSocket-Key: {k}\r\n");
    let violation = |m: &str| (400, format!("WebSocket protocol violation: {m}\n"));
    let invalid = |k: &str| {
        violation(&format!(
            "invalid Sec-WebSocket-Key {k}, must be a 16 byte base64 encoded string"
        ))
    };

    for (what, lines, want) in [
        (
            "absent",
            String::new(),
            violation("missing Sec-WebSocket-Key"),
        ),
        ("empty", key(""), violation("missing Sec-WebSocket-Key")),
        ("short", key("abc"), invalid("\"abc\"")),
        (
            "15 bytes",
            key("dGhlIHNhbXBsZSBub25j"),
            invalid("\"dGhlIHNhbXBsZSBub25j\""),
        ),
        (
            "unpadded 16 bytes",
            key("AAAAAAAAAAAAAAAAAAAAAA"),
            invalid("\"AAAAAAAAAAAAAAAAAAAAAA\""),
        ),
        (
            "17 bytes",
            key("AAAAAAAAAAAAAAAAAAAAAAA="),
            invalid("\"AAAAAAAAAAAAAAAAAAAAAAA=\""),
        ),
        (
            "18 bytes in 24 characters",
            key("AAAAAAAAAAAAAAAAAAAAAAAA"),
            invalid("\"AAAAAAAAAAAAAAAAAAAAAAAA\""),
        ),
        (
            "24 characters outside the alphabet",
            key("!!!!!!!!!!!!!!!!!!!!!!=="),
            invalid("\"!!!!!!!!!!!!!!!!!!!!!!==\""),
        ),
        (
            "url-safe alphabet",
            key("____________________=="),
            invalid("\"____________________==\""),
        ),
        (
            "padding in the middle",
            key("AAAAAAAAAA==AAAAAAAAAA=="),
            invalid("\"AAAAAAAAAA==AAAAAAAAAA==\""),
        ),
        ("quote", key("a\"b"), invalid("\"a\\\"b\"")),
        ("backslash", key("a\\b"), invalid("\"a\\\\b\"")),
        ("non-ASCII, quoted as is", key("ключ"), invalid("\"ключ\"")),
        (
            "twice, the same",
            key(GOOD_KEY) + &key(GOOD_KEY),
            violation("multiple Sec-WebSocket-Key headers"),
        ),
        (
            "twice, empty first",
            key("") + &key(GOOD_KEY),
            violation("multiple Sec-WebSocket-Key headers"),
        ),
        (
            "twice, bad first",
            key("abc") + &key(GOOD_KEY),
            violation("multiple Sec-WebSocket-Key headers"),
        ),
    ] {
        assert_eq!(answer(f.port, &handshake(V13, &lines)), want, "{what}");
    }
}

/// With several faults at once the first check in Go's order answers:
/// method/upgrade headers, subprotocol, Origin (403), rate (429), cap (503),
/// then the WebSocket library's version and key.
#[test]
fn several_faults_at_once_are_answered_in_gos_order() {
    let f = Fixture::start(echo());
    let evil = "Origin: https://evil.example\r\n";
    let bad_key = "Sec-WebSocket-Key: abc\r\n".to_owned();
    let bad_version = "Sec-WebSocket-Version: 8\r\n";
    let status = |extra: String| answer(f.port, &extra).0;

    // The version comes before the key.
    let (code, body) = answer(f.port, &handshake(bad_version, &bad_key));
    assert_eq!(code, 400);
    assert!(
        body.starts_with("unsupported WebSocket protocol version (only 13 is supported): \"8\""),
        "{body}"
    );
    // No version at all is the same refusal, with an empty value.
    let (code, body) = answer(f.port, &handshake("", &bad_key));
    assert_eq!(code, 400);
    assert!(body.ends_with(": \"\"\n"), "{body}");

    // The origin is judged before the version and the key.
    assert_eq!(
        status(handshake(bad_version, &format!("{bad_key}{evil}"))),
        403
    );
    assert_eq!(status(handshake(V13, &format!("{bad_key}{evil}"))), 403);
    assert_eq!(status(handshake(V13, evil)), 403);
    // The subprotocol before the origin.
    assert_eq!(
        status(format!(
            "Connection: Upgrade\r\nUpgrade: websocket\r\n{bad_version}{bad_key}{evil}"
        )),
        400
    );
    // The upgrade headers before the key.
    assert_eq!(
        status(format!("Connection: Upgrade\r\n{SUB}{V13}{bad_key}")),
        400
    );
}

/// A malformed handshake is refused after the rate and the cap are applied:
/// it spends a rate token and, while it is judged, a slot (given back).
#[test]
fn a_refused_key_spends_a_rate_token_and_gives_its_slot_back() {
    let hold: relay::Handler =
        Arc::new(|s: Arc<relay::Session>| Box::pin(async move { s.closed().await }));
    let bad_key = "Sec-WebSocket-Key: abc\r\n";
    let bad_version = "Sec-WebSocket-Version: 8\r\n";
    let evil = "Origin: https://evil.example\r\n";

    // Rate: a burst of 3 and a very slow refill. Three refused keys use it up.
    let adm = Arc::new(Admission::new(OriginPolicy::default(), 0.001, 3, 100));
    let f = Fixture::start_with(hold.clone(), adm.clone(), |_| {});
    for _ in 0..3 {
        assert_eq!(answer(f.port, &handshake(V13, bad_key)).0, 400);
    }
    assert_eq!(
        adm.unauthenticated(),
        0,
        "each refused key gave its slot back"
    );
    for extra in [
        handshake(V13, bad_key),
        handshake(bad_version, bad_key),
        handshake(V13, &format!("Sec-WebSocket-Key: {GOOD_KEY}\r\n")),
    ] {
        assert_eq!(answer(f.port, &extra).0, 429);
    }
    // A foreign Origin is refused before the rate is looked at (and spends nothing).
    assert_eq!(
        answer(f.port, &handshake(V13, &format!("{bad_key}{evil}"))).0,
        403
    );
    drop(f);

    // Cap: with the only slot held, a malformed key is 503, not 400.
    let adm = Arc::new(Admission::new(OriginPolicy::default(), 1e6, 1_000_000, 1));
    let f = Fixture::start_with(hold, adm.clone(), |_| {});
    rt().block_on(async {
        let first = dial_relay(&f.address()).await.unwrap();
        assert_eq!(adm.unauthenticated(), 1);
        assert_eq!(answer(f.port, &handshake(V13, bad_key)).0, 503);
        assert_eq!(answer(f.port, &handshake(bad_version, bad_key)).0, 503);
        // A refused key does not free the held slot, nor take another.
        assert_eq!(adm.unauthenticated(), 1);
        drop(first);
        wait_until(|| adm.unauthenticated() == 0).await;
        // With the slot free the key is judged, and the slot stays free.
        assert_eq!(answer(f.port, &handshake(V13, bad_key)).0, 400);
        assert_eq!(adm.unauthenticated(), 0);
        assert!(dial_relay(&f.address()).await.is_ok());
    });
}

/// Regression for the intermittent cap failure: a dial that gives up (client
/// timeout) must not leave an unauthenticated slot taken, so the next dial
/// gets in, and the cap count is exact on every round. Bounded: 10 rounds,
/// each waiting at most `wait_until`'s limit.
#[test]
fn abandoned_dials_release_their_slot_and_the_cap_holds_round_after_round() {
    let hold: relay::Handler =
        Arc::new(|s: Arc<relay::Session>| Box::pin(async move { s.closed().await }));
    let adm = Arc::new(Admission::new(OriginPolicy::default(), 1e6, 1_000_000, 1));
    let f = Fixture::start_with(hold, adm.clone(), |_| {});
    rt().block_on(async {
        let pin = pin_of(&f.address()).await;
        for round in 0..10 {
            // A dial abandoned almost at once, at a different point of the
            // handshake each round.
            let impatient = DialOptions {
                mode: DialMode::Relay,
                pinned_cert_sha256: vec![pin],
                timeout: Duration::from_millis(round),
                ..DialOptions::default()
            };
            let _ = dial(&f.address(), &impatient).await;
            // Whatever the server accepted of it is released.
            wait_until(|| adm.unauthenticated() == 0 && f.relay.sessions() == 0).await;

            let first = dial_relay(&f.address()).await.expect("a free slot");
            assert_eq!(adm.unauthenticated(), 1, "round {round}");
            assert!(
                matches!(dial_relay(&f.address()).await, Err(Error::HttpStatus(503))),
                "round {round}: the cap holds"
            );
            drop(first);
            wait_until(|| adm.unauthenticated() == 0).await;
        }
    });
}

/// The UDP listener, shut down when the test ends.
struct Quic(Option<neo_server::quic::Server>);

impl Drop for Quic {
    fn drop(&mut self) {
        if let Some(s) = self.0.take() {
            s.shutdown();
        }
    }
}

async fn wt_connect(
    port: u16,
    hashes: Vec<[u8; 32]>,
) -> Result<wtransport::Connection, wtransport::error::ConnectingError> {
    let cfg = wtransport::ClientConfig::builder()
        .with_bind_default()
        .with_server_certificate_hashes(hashes.into_iter().map(wtransport::tls::Sha256Digest::new))
        .build();
    let ep = wtransport::Endpoint::client(cfg).unwrap();
    ep.connect(format!("https://127.0.0.1:{port}/neo/v1")).await
}

#[test]
fn webtransport_and_the_relay_count_against_the_same_cap_and_rate() {
    use neo_server::certs::{Rotating, RotatingOptions};
    use neo_server::quic;

    // Cap: one session in its handshake, whichever transport holds it.
    let adm = Arc::new(Admission::new(OriginPolicy::default(), 1e6, 1_000_000, 1));
    let certs = Rotating::new(RotatingOptions::default()).unwrap();
    let hold_quic: quic::Handler = Arc::new(|s| Box::pin(async move { s.closed().await }));
    let mut qo = quic::Options::new("127.0.0.1:0".parse().unwrap(), certs.clone(), hold_quic);
    qo.admission = Some(adm.clone());
    let q = Quic(Some(quic::Server::start(qo).unwrap()));
    let qport = q.0.as_ref().unwrap().local_addr().port();
    let hold_relay: relay::Handler = Arc::new(|s| Box::pin(async move { s.closed().await }));
    let f = Fixture::start_with(hold_relay, adm.clone(), |_| {});
    rt().block_on(async {
        // A WebTransport session holds the slot: the relay gets 503.
        let wt = wt_connect(qport, certs.hashes())
            .await
            .expect("webtransport session");
        assert_eq!(adm.unauthenticated(), 1);
        assert!(matches!(
            dial_relay(&f.address()).await,
            Err(Error::HttpStatus(503))
        ));
        drop(wt);
        wait_until(|| adm.unauthenticated() == 0).await;

        // A relay session holds it: WebTransport is refused.
        let held = dial_relay(&f.address()).await.expect("relay session");
        assert_eq!(adm.unauthenticated(), 1);
        assert!(wt_connect(qport, certs.hashes()).await.is_err());
        drop(held);
        wait_until(|| adm.unauthenticated() == 0).await;
    });
    drop(f);
    drop(q);

    // Rate: a burst of 3 spent by two relay sessions and one WebTransport one.
    let adm = Arc::new(Admission::new(OriginPolicy::default(), 0.001, 3, 100));
    let hold_quic: quic::Handler = Arc::new(|s| Box::pin(async move { s.closed().await }));
    let mut qo = quic::Options::new("127.0.0.1:0".parse().unwrap(), certs.clone(), hold_quic);
    qo.admission = Some(adm.clone());
    let q = Quic(Some(quic::Server::start(qo).unwrap()));
    let qport = q.0.as_ref().unwrap().local_addr().port();
    let hold_relay: relay::Handler = Arc::new(|s| Box::pin(async move { s.closed().await }));
    let f = Fixture::start_with(hold_relay, adm, |_| {});
    rt().block_on(async {
        let _a = dial_relay(&f.address()).await.unwrap();
        let _b = dial_relay(&f.address()).await.unwrap();
        let _c = wt_connect(qport, certs.hashes()).await.unwrap();
        assert!(matches!(
            dial_relay(&f.address()).await,
            Err(Error::HttpStatus(429))
        ));
        assert!(wt_connect(qport, certs.hashes()).await.is_err());
    });
}

async fn wait_until(mut done: impl FnMut() -> bool) {
    for _ in 0..200 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("condition not reached in time");
}

/// The relay's PING, idle and stream-kind timeouts, end to end: real TCP and
/// TLS, the HTTP upgrade and RFC 6455 framing, with the timings shortened
/// through `relay::Options` (10 s, 30 s and 10 s in production). The silent
/// peers are raw WebSocket clients speaking the relay frames by hand, since
/// the real client always answers.
mod timeouts {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use neo_transport::RelayTiming;
    use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
    use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
    use rustls::{ClientConfig, DigitallySignedStruct, SignatureScheme};
    use tokio::net::TcpStream;
    use tokio::time::Instant;
    use tokio_rustls::TlsConnector;
    use tokio_tungstenite::WebSocketStream;
    use tokio_tungstenite::tungstenite::Message;
    use tokio_tungstenite::tungstenite::protocol::Role;

    const PING_TYPE: u8 = 0x07;
    const PONG_TYPE: u8 = 0x08;
    const RESET_TYPE: u8 = 0x04;
    const STOP_TYPE: u8 = 0x05;
    const CLOSE_TYPE: u8 = 0x06;

    #[derive(Debug)]
    struct AcceptAny(Arc<rustls::crypto::CryptoProvider>);

    impl ServerCertVerifier for AcceptAny {
        fn verify_server_cert(
            &self,
            _: &CertificateDer<'_>,
            _: &[CertificateDer<'_>],
            _: &ServerName<'_>,
            _: &[u8],
            _: UnixTime,
        ) -> Result<ServerCertVerified, rustls::Error> {
            Ok(ServerCertVerified::assertion())
        }
        fn verify_tls12_signature(
            &self,
            m: &[u8],
            c: &CertificateDer<'_>,
            s: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, rustls::Error> {
            rustls::crypto::verify_tls12_signature(
                m,
                c,
                s,
                &self.0.signature_verification_algorithms,
            )
        }
        fn verify_tls13_signature(
            &self,
            m: &[u8],
            c: &CertificateDer<'_>,
            s: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, rustls::Error> {
            rustls::crypto::verify_tls13_signature(
                m,
                c,
                s,
                &self.0.signature_verification_algorithms,
            )
        }
        fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
            self.0.signature_verification_algorithms.supported_schemes()
        }
    }

    type Raw = WebSocketStream<tokio_rustls::client::TlsStream<TcpStream>>;

    /// Upgrades a connection by hand and hands back the WebSocket.
    async fn raw_ws(port: u16) -> Raw {
        raw_ws_over(TcpStream::connect(("127.0.0.1", port)).await.unwrap(), port).await
    }

    #[allow(deprecated)]
    async fn raw_ws_over(tcp: TcpStream, port: u16) -> Raw {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let cfg = ClientConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()
            .unwrap()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(AcceptAny(provider)))
            .with_no_client_auth();
        let mut tls = TlsConnector::from(Arc::new(cfg))
            .connect(ServerName::try_from("localhost").unwrap(), tcp)
            .await
            .unwrap();
        let request = format!(
            "GET /neo/v1/ws HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{UPGRADE}Sec-WebSocket-Protocol: neo.v1\r\n\r\n"
        );
        tls.write_all(request.as_bytes()).await.unwrap();
        // The head, byte by byte: whatever follows is WebSocket traffic.
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            head.push(tls.read_u8().await.unwrap());
        }
        let head = String::from_utf8(head).unwrap();
        assert!(head.starts_with("HTTP/1.1 101"), "{head}");
        WebSocketStream::from_raw_socket(tls, Role::Client, None).await
    }

    async fn send(ws: &mut Raw, frame: &[u8]) {
        ws.send(Message::Binary(Bytes::copy_from_slice(frame)))
            .await
            .unwrap();
    }

    /// The next relay frame, or `None` when the connection ended or `within`
    /// passed first.
    async fn next_frame(ws: &mut Raw, within: Duration) -> Option<Vec<u8>> {
        let deadline = Instant::now() + within;
        loop {
            match tokio::time::timeout_at(deadline, ws.next()).await {
                Err(_) | Ok(None) | Ok(Some(Err(_))) | Ok(Some(Ok(Message::Close(_)))) => {
                    return None;
                }
                Ok(Some(Ok(Message::Binary(b)))) => return Some(b.to_vec()),
                Ok(Some(Ok(_))) => {}
            }
        }
    }

    /// Reads frames until one satisfies `want`; the others (WINDOW, PING)
    /// are skipped.
    async fn frame_where(
        ws: &mut Raw,
        within: Duration,
        want: impl Fn(&[u8]) -> bool,
    ) -> Option<Vec<u8>> {
        let deadline = Instant::now() + within;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let f = next_frame(ws, left).await?;
            if want(&f) {
                return Some(f);
            }
        }
    }

    fn held(sessions: Arc<Mutex<Vec<Arc<relay::Session>>>>) -> relay::Handler {
        Arc::new(move |s: Arc<relay::Session>| {
            let sessions = sessions.clone();
            Box::pin(async move {
                sessions.lock().unwrap().push(s.clone());
                s.closed().await;
            })
        })
    }

    fn timing(ping_ms: u64, idle_ms: u64) -> RelayTiming {
        RelayTiming {
            ping_interval: Duration::from_millis(ping_ms),
            idle_timeout: Duration::from_millis(idle_ms),
            ..RelayTiming::default()
        }
    }

    #[test]
    fn a_quiet_session_is_pinged_and_the_real_client_keeps_it_alive_past_the_idle_timeout() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let f = Fixture::start_with(
            held(seen.clone()),
            Arc::new(Admission::new(OriginPolicy::default(), 1e6, 1_000_000, 100)),
            |o| o.timing = timing(100, 600),
        );
        rt().block_on(async {
            let d = dial_relay(&f.address()).await.unwrap();
            wait_until(|| !seen.lock().unwrap().is_empty()).await;
            let server_side = seen.lock().unwrap()[0].clone();
            assert_eq!(server_side.rtt(), Duration::ZERO, "no PONG yet");
            // 2.5 idle timeouts of silence from the application: only the
            // PING/PONG exchange keeps the session open.
            tokio::time::sleep(Duration::from_millis(1500)).await;
            assert_eq!(f.relay.sessions(), 1, "still open");
            assert!(
                tokio::time::timeout(Duration::from_millis(10), d.session.closed())
                    .await
                    .is_err(),
                "the client's session is open too"
            );
            assert!(server_side.rtt() > Duration::ZERO, "a PONG was measured");
        });
    }

    #[test]
    fn a_peer_that_never_answers_gets_pings_then_the_idle_timeout_ends_its_session() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let adm = Arc::new(Admission::new(OriginPolicy::default(), 1e6, 1_000_000, 100));
        let f = Fixture::start_with(held(seen.clone()), adm.clone(), |o| {
            o.timing = timing(100, 600)
        });
        rt().block_on(async {
            // Taken before the upgrade, so the server's clock (which starts
            // when it accepts) can only be later: a busy machine cannot make
            // the lower bound below fail.
            let t0 = Instant::now();
            let mut ws = raw_ws(f.port).await;
            wait_until(|| f.relay.sessions() == 1).await;
            assert_eq!(adm.unauthenticated(), 1);

            // Silence: the server pings every 100 ms (a token that grows, 8
            // bytes) and then gives up.
            let mut tokens = Vec::new();
            // Ends with a CLOSE frame, or with the connection going away.
            while let Some(f) = next_frame(&mut ws, Duration::from_secs(5)).await {
                if f[0] == PING_TYPE {
                    assert_eq!(f.len(), 9);
                    tokens.push(u64::from_be_bytes(f[1..9].try_into().unwrap()));
                } else if f[0] == CLOSE_TYPE {
                    break;
                }
            }
            let took = t0.elapsed();
            assert!(tokens.len() >= 3, "pings while quiet: {tokens:?}");
            assert!(tokens.windows(2).all(|w| w[0] < w[1]), "{tokens:?}");
            assert!(
                took >= Duration::from_millis(550),
                "not before the idle timeout: {took:?}"
            );
            assert!(took < Duration::from_secs(10), "{took:?}");
            wait_until(|| f.relay.sessions() == 0).await;
            wait_until(|| adm.unauthenticated() == 0).await;
            assert_eq!(
                seen.lock().unwrap()[0].rtt(),
                Duration::ZERO,
                "never answered"
            );
        });
    }

    #[test]
    fn a_peer_that_answers_each_ping_is_never_idle_and_any_frame_resets_the_clock() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let f = Fixture::start_with(
            held(seen.clone()),
            Arc::new(Admission::new(OriginPolicy::default(), 1e6, 1_000_000, 100)),
            |o| o.timing = timing(100, 1000),
        );
        rt().block_on(async {
            let mut ws = raw_ws(f.port).await;
            let t0 = Instant::now();
            let mut answered = 0;
            while t0.elapsed() < Duration::from_millis(2200) {
                if let Some(frame) = next_frame(&mut ws, Duration::from_millis(200)).await
                    && frame[0] == PING_TYPE
                {
                    let mut pong = frame.clone();
                    pong[0] = PONG_TYPE;
                    send(&mut ws, &pong).await;
                    answered += 1;
                }
            }
            assert!(answered >= 8, "answered {answered} pings");
            assert_eq!(f.relay.sessions(), 1, "alive after two idle timeouts");
            assert!(seen.lock().unwrap()[0].rtt() > Duration::ZERO);

            // A datagram (not a PONG) counts as traffic as well.
            let t1 = Instant::now();
            while t1.elapsed() < Duration::from_millis(1200) {
                send(&mut ws, &[0x00, 1]).await;
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
            assert_eq!(f.relay.sessions(), 1, "datagrams keep it open");
        });
    }

    #[test]
    fn a_stream_without_its_kind_byte_is_cut_after_the_timeout_and_the_session_survives() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let f = Fixture::start_with(
            held(seen.clone()),
            Arc::new(Admission::new(OriginPolicy::default(), 1e6, 1_000_000, 100)),
            |o| o.stream_kind_timeout = Duration::from_millis(300),
        );
        rt().block_on(async {
            let mut ws = raw_ws(f.port).await;
            // The control stream, with its kind byte; then a bidi stream (id
            // 2) and a uni stream (id 4) that never send one.
            send(&mut ws, &[0x01, 0, 0]).await;
            send(&mut ws, &[0x02, 0, StreamKind::Control as u8]).await;
            let t0 = Instant::now();
            send(&mut ws, &[0x01, 2, 0]).await;
            send(&mut ws, &[0x01, 4, 1]).await;

            let mut reset = None;
            let mut stop = None;
            while reset.is_none() || stop.is_none() {
                let frame = next_frame(&mut ws, Duration::from_secs(3))
                    .await
                    .expect("the server cut both streams");
                // (The bidi stream is cut both ways: a RESET and a STOP on
                // id 2. Only the ones asked about are kept.)
                match (frame[0], frame.get(1)) {
                    (RESET_TYPE, Some(2)) => reset = Some((frame, t0.elapsed())),
                    (STOP_TYPE, Some(4)) => stop = Some((frame, t0.elapsed())),
                    (CLOSE_TYPE, _) => panic!("the session must survive: {frame:?}"),
                    _ => {}
                }
            }
            let (reset, at) = reset.unwrap();
            assert_eq!(
                &reset[..],
                &[RESET_TYPE, 2, 2],
                "RESET stream 2, kind timeout (2)"
            );
            assert!(
                at >= Duration::from_millis(250),
                "after the timeout, not before: {at:?}"
            );
            let (stop, at) = stop.unwrap();
            assert_eq!(
                &stop[..],
                &[STOP_TYPE, 4, 2],
                "STOP stream 4, kind timeout (2)"
            );
            assert!(at >= Duration::from_millis(250), "{at:?}");
            assert_eq!(f.relay.sessions(), 1);
        });
    }

    #[test]
    fn a_first_stream_without_a_kind_byte_closes_the_session_as_a_protocol_error() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let f = Fixture::start_with(
            held(seen.clone()),
            Arc::new(Admission::new(OriginPolicy::default(), 1e6, 1_000_000, 100)),
            |o| o.stream_kind_timeout = Duration::from_millis(300),
        );
        rt().block_on(async {
            let mut ws = raw_ws(f.port).await;
            let t0 = Instant::now();
            send(&mut ws, &[0x01, 0, 0]).await;
            let close = frame_where(&mut ws, Duration::from_secs(3), |f| f[0] == CLOSE_TYPE)
                .await
                .expect("a CLOSE frame");
            assert!(
                t0.elapsed() >= Duration::from_millis(250),
                "{:?}",
                t0.elapsed()
            );
            assert_eq!(close[1], CLOSE_PROTOCOL_ERROR.0 as u8);
            assert_eq!(&close[2..], b"control stream did not start");
            wait_until(|| f.relay.sessions() == 0).await;
        });
    }

    const DATAGRAM_TYPE: u8 = 0x00;

    /// Keeps every datagram the session receives.
    fn datagram_sink(got: Arc<Mutex<Vec<Vec<u8>>>>) -> relay::Handler {
        Arc::new(move |s: Arc<relay::Session>| {
            let got = got.clone();
            Box::pin(async move {
                while let Ok(d) = s.receive_datagram().await {
                    got.lock().unwrap().push(d);
                }
            })
        })
    }

    /// A PING answered with its PONG: the session is up and reading.
    async fn alive(ws: &mut Raw, token: u8) {
        send(ws, &[PING_TYPE, 0, 0, 0, 0, 0, 0, 0, token]).await;
        let pong = frame_where(ws, Duration::from_secs(5), |f| {
            f[0] == PONG_TYPE || f[0] == CLOSE_TYPE
        })
        .await
        .expect("an answer to the PING");
        assert_eq!(
            pong,
            [PONG_TYPE, 0, 0, 0, 0, 0, 0, 0, token],
            "PONG, not CLOSE"
        );
    }

    /// Go `TestOversizeDatagramDropped` (relaymux `handle`): an inbound
    /// datagram over 1200 bytes is not something a conforming peer sends;
    /// it is dropped and the session goes on. Exactly 1200 bytes is
    /// delivered, as is a later small one; a datagram as large as a whole
    /// relay message (70 000 bytes with its type byte) is dropped too.
    #[test]
    fn a_datagram_over_1200_bytes_is_dropped_and_the_session_goes_on() {
        let got = Arc::new(Mutex::new(Vec::new()));
        let f = Fixture::start(datagram_sink(got.clone()));
        rt().block_on(async {
            let mut ws = raw_ws(f.port).await;
            wait_until(|| f.relay.sessions() == 1).await;
            let datagram = |len: usize, fill: u8| {
                let mut b = vec![fill; 1 + len];
                b[0] = DATAGRAM_TYPE;
                b
            };
            send(&mut ws, &datagram(1201, 1)).await;
            send(&mut ws, &datagram(1200, 2)).await;
            send(&mut ws, &datagram(69_999, 3)).await;
            send(&mut ws, b"\x00ok").await;
            alive(&mut ws, 1).await;
            wait_until(|| got.lock().unwrap().len() >= 2).await;
            let got = got.lock().unwrap().clone();
            assert_eq!(got.len(), 2, "only the two within the limit");
            assert_eq!(got[0], vec![2; 1200]);
            assert_eq!(got[1], b"ok");
            assert_eq!(f.relay.sessions(), 1, "the session is still up");
        });
    }

    /// Go: `ws.SetReadLimit(relaymux.MaxMessage)` in `transport/relay.go`.
    /// coder/websocket reads one byte past the limit, so a 70 000-byte
    /// message passes and a 70 001-byte one is refused: the WebSocket is
    /// closed with 1009 and the reason "read limited at 70001 bytes", before
    /// any relay CLOSE frame, and the session ends.
    #[test]
    fn a_message_over_70000_bytes_closes_the_websocket_with_1009_like_go() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let f = Fixture::start(held(seen.clone()));
        rt().block_on(async {
            let mut ws = raw_ws(f.port).await;
            wait_until(|| f.relay.sessions() == 1).await;
            // The largest message (a datagram, dropped for its size).
            let mut message = vec![0u8; 70_000];
            send(&mut ws, &message).await;
            alive(&mut ws, 1).await;

            message.push(0);
            send(&mut ws, &message).await;
            let close = loop {
                match tokio::time::timeout(Duration::from_secs(5), ws.next()).await {
                    Ok(Some(Ok(Message::Close(frame)))) => break frame,
                    Ok(Some(Ok(Message::Binary(b)))) => {
                        assert_ne!(b[0], CLOSE_TYPE, "a relay CLOSE before the 1009: {b:?}");
                    }
                    Ok(Some(Ok(_))) => {}
                    other => panic!("no WebSocket close: {other:?}"),
                }
            };
            let close = close.expect("a close code");
            assert_eq!(u16::from(close.code), 1009);
            assert_eq!(close.reason.as_str(), "read limited at 70001 bytes");
            assert_eq!(close.reason.as_str(), relay::TOO_BIG_REASON);
            wait_until(|| f.relay.sessions() == 0).await;
        });
    }

    /// Go `TestWriteTimeoutDropsPeer`: a peer that stops reading (its TCP
    /// window shut) is dropped once one message write has waited the write
    /// timeout (15 s in production, 300 ms here through `RelayTiming`),
    /// instead of holding its session and everything queued for it. The
    /// idle timeout stays 30 s, so only the write timeout can end it.
    #[test]
    fn a_peer_that_stops_reading_is_dropped_after_the_write_timeout() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let adm = Arc::new(Admission::new(OriginPolicy::default(), 1e6, 1_000_000, 100));
        let sessions = seen.clone();
        // Sends datagrams until the session ends: they are not flow
        // controlled, so they fill the socket of a peer that does not read.
        let flood: relay::Handler = Arc::new(move |s: Arc<relay::Session>| {
            let sessions = sessions.clone();
            Box::pin(async move {
                sessions.lock().unwrap().push(s.clone());
                let payload = vec![7u8; 1200];
                loop {
                    tokio::select! {
                        _ = s.closed() => return,
                        _ = tokio::time::sleep(Duration::from_millis(1)) => {
                            for _ in 0..8 {
                                if s.send_datagram(&payload).is_err() {
                                    return;
                                }
                            }
                        }
                    }
                }
            })
        });
        let write_timeout = Duration::from_millis(300);
        let f = Fixture::start_with(flood, adm.clone(), |o| {
            o.timing = RelayTiming {
                write_timeout,
                ..RelayTiming::default()
            }
        });
        rt().block_on(async {
            let t0 = Instant::now();
            // A small receive window, so a few hundred KiB fill both ends.
            let socket = tokio::net::TcpSocket::new_v4().unwrap();
            socket.set_recv_buffer_size(8 << 10).unwrap();
            let tcp = socket
                .connect(([127, 0, 0, 1], f.port).into())
                .await
                .unwrap();
            let ws = raw_ws_over(tcp, f.port).await;
            wait_until(|| !seen.lock().unwrap().is_empty()).await;
            // Never read again.
            wait_until(|| f.relay.sessions() == 0).await;
            let took = t0.elapsed();
            assert!(
                took >= write_timeout,
                "not before the write timeout: {took:?}"
            );
            assert!(took < Duration::from_secs(5), "{took:?}");
            wait_until(|| adm.unauthenticated() == 0).await;
            drop(ws);
        });
    }
}
