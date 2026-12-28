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
    match dial(address, &DialOptions::default()).await {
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
        timeout: Duration::from_secs(5),
        ..DialOptions::default()
    };
    dial(address, &options).await
}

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
