//! HTTP/3 + WebTransport against a real UDP listener, with a real WebTransport
//! client (wtransport) pinning the certificate by hash, as a browser does:
//! the session path, the Origin policy, the per-IP rate and the unauthenticated
//! cap, the kind byte of every stream, datagrams, close codes, shutdown, and
//! the certificate source behind them. Each test starts its own server on a
//! free UDP port and shuts it down at the end, even when an assertion fails
//! (the `Fixture` drops it).

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use neo_server::certs::{Clock, Rotating, RotatingOptions};
use neo_server::origin::OriginPolicy;
use neo_server::quic::{
    Handler, Options, STREAM_CODE_BAD_KIND, STREAM_CODE_KIND_TIMEOUT, Server, Session,
    stream_error_code,
};
use neo_wire::{CLOSE_INTERNAL, CloseCode, RemoveReason, StreamKind};
use tokio::runtime::Runtime;
use wtransport::endpoint::ConnectOptions;
use wtransport::error::{ConnectingError, ConnectionError, StreamReadError, StreamWriteError};
use wtransport::tls::Sha256Digest;
use wtransport::{ClientConfig, Connection, Endpoint, RecvStream, SendStream};

fn rt() -> Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
}

/// Echoes: a client bidi stream is read to its end and written back; a client
/// uni stream's bytes come back as a datagram prefixed by its kind byte; a
/// datagram comes back as it is. Marks the session authenticated.
fn echo() -> Handler {
    Arc::new(|s: Arc<Session>| {
        Box::pin(async move {
            s.authenticated();
            let s1 = s.clone();
            tokio::spawn(async move {
                while let Some((_, mut send, mut recv)) = s1.accept_stream().await {
                    tokio::spawn(async move {
                        let data = read_all(&mut recv).await;
                        let _ = send.write_all(&data).await;
                        let _ = send.finish().await;
                    });
                }
            });
            let s2 = s.clone();
            tokio::spawn(async move {
                while let Some((kind, mut recv)) = s2.accept_uni_stream().await {
                    let s3 = s2.clone();
                    tokio::spawn(async move {
                        let mut out = vec![kind as u8];
                        out.extend(read_all(&mut recv).await);
                        let _ = s3.send_datagram(&out);
                    });
                }
            });
            let s4 = s.clone();
            tokio::spawn(async move {
                while let Ok(d) = s4.receive_datagram().await {
                    let _ = s4.send_datagram(&d);
                }
            });
            s.closed().await;
        })
    })
}

async fn read_all(r: &mut RecvStream) -> Vec<u8> {
    let (mut out, mut buf) = (Vec::new(), [0u8; 4096]);
    while let Ok(Some(n)) = r.read(&mut buf).await {
        out.extend_from_slice(&buf[..n]);
    }
    out
}

struct Fixture {
    server: Option<Server>,
    certs: Arc<Rotating>,
    addr: SocketAddr,
    log: Arc<Mutex<Vec<String>>>,
}

impl Fixture {
    fn start(configure: impl FnOnce(&mut Options)) -> Fixture {
        let certs = Rotating::new(RotatingOptions::default()).unwrap();
        let log = Arc::new(Mutex::new(Vec::new()));
        let mut o = Options::new("127.0.0.1:0".parse().unwrap(), certs.clone(), echo());
        // Tests all dial from 127.0.0.1: the rate limit is out of the way
        // unless a test is about it.
        o.connect_rate = 1e6;
        o.connect_burst = 1_000_000;
        let l = log.clone();
        o.log = Arc::new(move |line| l.lock().unwrap().push(line.to_string()));
        configure(&mut o);
        let server = Server::start(o).unwrap();
        let addr = server.local_addr();
        Fixture {
            server: Some(server),
            certs,
            addr,
            log,
        }
    }

    fn url(&self, path: &str) -> String {
        format!("https://127.0.0.1:{}{path}", self.addr.port())
    }

    fn logged(&self, needle: &str) -> bool {
        self.log.lock().unwrap().iter().any(|l| l.contains(needle))
    }

    async fn connect(
        &self,
        path: &str,
        origin: Option<&str>,
    ) -> Result<Connection, ConnectingError> {
        self.connect_pinned(path, origin, self.certs.hashes()).await
    }

    async fn connect_pinned(
        &self,
        path: &str,
        origin: Option<&str>,
        hashes: Vec<[u8; 32]>,
    ) -> Result<Connection, ConnectingError> {
        let cfg = ClientConfig::builder()
            .with_bind_default()
            .with_server_certificate_hashes(hashes.into_iter().map(Sha256Digest::new))
            .build();
        let ep = Endpoint::client(cfg).unwrap();
        let mut b = ConnectOptions::builder(self.url(path));
        if let Some(o) = origin {
            b = b.add_header("origin", o);
        }
        ep.connect(b.build()).await
    }

    fn same_origin(&self) -> String {
        format!("https://127.0.0.1:{}", self.addr.port())
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if let Some(s) = self.server.take() {
            s.shutdown();
        }
    }
}

fn app_close(e: &ConnectionError) -> Option<(u32, String)> {
    match e {
        ConnectionError::ApplicationClosed(c) => Some((
            c.code().into_inner() as u32,
            String::from_utf8_lossy(c.reason()).into_owned(),
        )),
        _ => None,
    }
}

/// How a session that the server closes at once ends for the client: the
/// close may arrive before the client's connect returns, or after.
async fn close_of(r: Result<Connection, ConnectingError>) -> ConnectionError {
    match r {
        Ok(c) => c.closed().await,
        Err(ConnectingError::ConnectionError(e)) => e,
        Err(e) => panic!("not a close: {e:?}"),
    }
}

async fn open_bi(c: &Connection) -> (SendStream, RecvStream) {
    c.open_bi().await.unwrap().await.unwrap()
}

#[test]
fn the_published_hash_is_the_clients_certificate_hash() {
    let certs = Rotating::new(RotatingOptions::default()).unwrap();
    let cert =
        wtransport::tls::Certificate::from_der(certs.current_der()).expect("valid certificate");
    assert_eq!(cert.hash(), Sha256Digest::new(certs.hashes()[0]));
}

#[test]
fn a_pinned_client_opens_a_session_and_streams_and_datagrams_work() {
    let f = Fixture::start(|_| {});
    rt().block_on(async {
        let c = f.connect("/neo/v1", None).await.expect("session");

        // A control stream: the kind byte, a body, an echo of the body.
        let (mut send, mut recv) = open_bi(&c).await;
        send.write_all(&[StreamKind::Control as u8]).await.unwrap();
        send.write_all(b"hello neo").await.unwrap();
        send.finish().await.unwrap();
        assert_eq!(read_all(&mut recv).await, b"hello neo");

        // A voice-up uni stream arrives with its kind.
        let mut up = c.open_uni().await.unwrap().await.unwrap();
        up.write_all(&[StreamKind::VoiceUp as u8]).await.unwrap();
        up.write_all(b"opus").await.unwrap();
        up.finish().await.unwrap();
        let d = c.receive_datagram().await.unwrap().payload();
        assert_eq!(&d[..], &[StreamKind::VoiceUp as u8, b'o', b'p', b'u', b's']);

        // Datagrams both ways.
        assert!(c.max_datagram_size().is_some());
        c.send_datagram(b"ping").unwrap();
        assert_eq!(&c.receive_datagram().await.unwrap().payload()[..], b"ping");
    });
    assert_eq!(f.server.as_ref().unwrap().unauthenticated(), 0);
}

/// The IPv6 wildcard, what `-listen :8443` binds, takes IPv4 sessions too
/// (Go listens on both families), whatever the host's IPV6_V6ONLY default.
#[test]
fn the_ipv6_wildcard_accepts_ipv4_and_ipv6_sessions() {
    let f = Fixture::start(|o| o.listen = "[::]:0".parse().unwrap());
    rt().block_on(async {
        for host in ["127.0.0.1", "[::1]"] {
            let cfg = ClientConfig::builder()
                .with_bind_default()
                .with_server_certificate_hashes(f.certs.hashes().into_iter().map(Sha256Digest::new))
                .build();
            let ep = Endpoint::client(cfg).unwrap();
            let url = format!("https://{host}:{}/neo/v1", f.addr.port());
            tokio::time::timeout(Duration::from_secs(5), ep.connect(url.as_str()))
                .await
                .unwrap_or_else(|_| panic!("{url}: timed out"))
                .unwrap_or_else(|e| panic!("{url}: {e}"));
        }
    });
}

#[test]
fn the_server_opens_a_uni_stream_with_its_kind_byte() {
    let handler: Handler = Arc::new(|s: Arc<Session>| {
        Box::pin(async move {
            let mut out = s.open_uni_stream(StreamKind::VoiceDown).await.unwrap();
            out.write_all(b"down").await.unwrap();
            out.finish().await.unwrap();
            s.closed().await;
        })
    });
    let f = Fixture::start(move |o| o.handler = handler);
    rt().block_on(async {
        let c = f.connect("/neo/v1", None).await.unwrap();
        let mut r = c.accept_uni().await.unwrap();
        assert_eq!(
            read_all(&mut r).await,
            [&[StreamKind::VoiceDown as u8][..], b"down"].concat()
        );
    });
}

#[test]
fn the_certificate_must_match_a_pinned_hash() {
    let f = Fixture::start(|_| {});
    rt().block_on(async {
        // The current certificate's hash alone is enough; the next one's too
        // once it is current. A hash of something else is refused.
        assert!(
            f.connect_pinned("/neo/v1", None, vec![f.certs.hashes()[0]])
                .await
                .is_ok()
        );
        assert!(
            f.connect_pinned("/neo/v1", None, vec![[7u8; 32]])
                .await
                .is_err()
        );
        // After a rotation the page's hash list (taken before) still contains
        // the certificate now served.
        let before = f.certs.hashes();
        f.certs.rotate().unwrap();
        assert!(f.connect_pinned("/neo/v1", None, before).await.is_ok());
    });
}

#[test]
fn only_the_session_path_is_a_webtransport_endpoint() {
    let f = Fixture::start(|_| {});
    rt().block_on(async {
        for path in ["/", "/neo/v2", "/neo/v1/ws", "/api/v1/info"] {
            let e = f.connect(path, None).await.err();
            assert!(
                matches!(e, Some(ConnectingError::SessionRejected)),
                "{path}: {e:?}"
            );
        }
        assert!(f.connect("/neo/v1", None).await.is_ok());
    });
}

#[test]
fn origin_policy_is_enforced_before_the_upgrade() {
    let f = Fixture::start(|o| {
        o.origin = OriginPolicy::new(&["https://app.example.org".to_string()], false);
    });
    rt().block_on(async {
        let same = f.same_origin();
        assert!(
            f.connect("/neo/v1", None).await.is_ok(),
            "no Origin: not a browser"
        );
        assert!(
            f.connect("/neo/v1", Some(&same)).await.is_ok(),
            "the page's own host"
        );
        assert!(
            f.connect("/neo/v1", Some("https://app.example.org"))
                .await
                .is_ok(),
            "listed"
        );
        let e = f
            .connect("/neo/v1", Some("https://evil.example"))
            .await
            .err();
        assert!(matches!(e, Some(ConnectingError::SessionRejected)), "{e:?}");
        assert!(
            f.logged(
                "webtransport CONNECT refused: origin not allowed component=transport remote="
            ) && f.logged(" origin=\"https://evil.example\""),
            "{:?}",
            f.log
        );
        let e = f.connect("/neo/v1", Some("http://127.0.0.1")).await.err();
        assert!(matches!(e, Some(ConnectingError::SessionRejected)), "{e:?}");
    });

    let any = Fixture::start(|o| o.origin = OriginPolicy::new(&[], true));
    rt().block_on(async {
        assert!(
            any.connect("/neo/v1", Some("https://evil.example"))
                .await
                .is_ok()
        );
    });
}

#[test]
fn per_ip_rate_limit_answers_429() {
    let f = Fixture::start(|o| {
        o.connect_rate = 0.001;
        o.connect_burst = 2;
    });
    rt().block_on(async {
        let a = f.connect("/neo/v1", None).await;
        let b = f.connect("/neo/v1", None).await;
        assert!(a.is_ok() && b.is_ok());
        let e = f.connect("/neo/v1", None).await.err();
        assert!(matches!(e, Some(ConnectingError::SessionRejected)), "{e:?}");
        assert!(f.logged("rate limited"), "{:?}", f.log);
    });
}

#[test]
fn unauthenticated_sessions_are_capped_until_they_authenticate() {
    cap_scenario();
}

/// The cap scenario on many servers at once, as a busy machine runs it: it
/// must hold on every one of them, and end in bounded time.
#[test]
fn the_unauthenticated_cap_holds_with_many_servers_at_once() {
    let runs: Vec<_> = (0..16).map(|_| std::thread::spawn(cap_scenario)).collect();
    for r in runs {
        r.join().expect("a cap scenario failed");
    }
}

fn cap_scenario() {
    // The handler authenticates a session only when the client asks (a
    // control stream with "auth"), so the cap can be held and then released.
    // A stream, not a datagram: QUIC never retransmits a lost datagram, and
    // this test waits for the answer.
    let handler: Handler = Arc::new(|s: Arc<Session>| {
        Box::pin(async move {
            while let Some((_, mut send, mut recv)) = s.accept_stream().await {
                if read_all(&mut recv).await == b"auth" {
                    s.authenticated();
                    let _ = send.write_all(b"ok").await;
                    let _ = send.finish().await;
                }
            }
        })
    });
    let f = Fixture::start(move |o| {
        o.max_unauthenticated = 2;
        o.handler = handler;
    });
    // Bounded: a hang is a failure, not a stuck suite.
    rt().block_on(async {
        tokio::time::timeout(Duration::from_secs(30), cap_checks(&f))
            .await
            .expect("the cap scenario timed out");
    });
}

async fn cap_checks(f: &Fixture) {
    {
        let a = f.connect("/neo/v1", None).await.unwrap();
        let _b = f.connect("/neo/v1", None).await.unwrap();
        assert_eq!(f.server.as_ref().unwrap().unauthenticated(), 2);
        assert!(matches!(
            f.connect("/neo/v1", None).await.err(),
            Some(ConnectingError::SessionRejected)
        ));
        assert!(f.logged("too many unauthenticated sessions"), "{:?}", f.log);

        let (mut send, mut recv) = open_bi(&a).await;
        send.write_all(&[StreamKind::Control as u8]).await.unwrap();
        send.write_all(b"auth").await.unwrap();
        send.finish().await.unwrap();
        assert_eq!(read_all(&mut recv).await, b"ok");
        assert_eq!(f.server.as_ref().unwrap().unauthenticated(), 1);
        assert!(f.connect("/neo/v1", None).await.is_ok(), "room again");
    }
}

#[test]
fn streams_with_a_wrong_kind_are_reset_and_never_reach_the_handler() {
    let f = Fixture::start(|o| o.stream_kind_timeout = Duration::from_millis(300));
    rt().block_on(async {
        let c = f.connect("/neo/v1", None).await.unwrap();

        // Unknown, and a kind that is not for a client-opened bidi stream.
        // The codes are on the wire as webtransport-go and browsers expect
        // them: in HTTP/3's WebTransport range (this raw client does not
        // map them back).
        for bad in [
            0x7fu8,
            StreamKind::VoiceUp as u8,
            StreamKind::VoiceDown as u8,
        ] {
            let (mut send, mut recv) = open_bi(&c).await;
            send.write_all(&[bad]).await.unwrap();
            let e = recv.read(&mut [0u8; 8]).await.unwrap_err();
            assert_eq!(
                e,
                StreamReadError::Reset(stream_error_code(STREAM_CODE_BAD_KIND)),
                "bidi kind {bad:#x}"
            );
        }
        // A client uni stream with a kind that is not client-uni (a control
        // kind) is stopped.
        let mut up = c.open_uni().await.unwrap().await.unwrap();
        up.write_all(&[StreamKind::Control as u8]).await.unwrap();
        let e = up.stopped().await;
        assert_eq!(
            e,
            StreamWriteError::Stopped(stream_error_code(STREAM_CODE_BAD_KIND))
        );

        // A stream whose kind byte never comes is reset by the timeout.
        let (mut send, mut recv) = open_bi(&c).await;
        send.write_all(&[]).await.unwrap();
        let e = recv.read(&mut [0u8; 8]).await.unwrap_err();
        assert_eq!(
            e,
            StreamReadError::Reset(stream_error_code(STREAM_CODE_KIND_TIMEOUT))
        );

        // The session still works afterwards.
        let (mut send, mut recv) = open_bi(&c).await;
        send.write_all(&[StreamKind::BlobGet as u8, b'x'])
            .await
            .unwrap();
        send.finish().await.unwrap();
        assert_eq!(read_all(&mut recv).await, b"x");
    });
}

#[test]
fn the_handlers_close_code_and_message_reach_the_client() {
    let handler: Handler = Arc::new(|s: Arc<Session>| {
        Box::pin(async move {
            s.close_with_error(
                CloseCode::reject(neo_wire::RejectReason::WrongServerPassword),
                "wrong password",
            );
            // Only the first call sends a code.
            s.close_with_error(CloseCode::remove(RemoveReason::Kicked), "ignored");
            s.closed().await;
        })
    });
    let f = Fixture::start(move |o| o.handler = handler);
    rt().block_on(async {
        let e = close_of(f.connect("/neo/v1", None).await).await;
        assert_eq!(app_close(&e), Some((103, "wrong password".into())), "{e:?}");
    });
}

#[test]
fn a_handler_that_returns_ends_the_session_normally_and_a_panic_is_internal() {
    let ret: Handler = Arc::new(|_s| Box::pin(async {}));
    let f = Fixture::start(move |o| o.handler = ret);
    rt().block_on(async {
        let e = close_of(f.connect("/neo/v1", None).await).await;
        assert_eq!(app_close(&e), Some((0, String::new())), "{e:?}");
    });

    let boom: Handler = Arc::new(|_s| Box::pin(async { panic!("handler bug") }));
    let f = Fixture::start(move |o| o.handler = boom);
    rt().block_on(async {
        let e = close_of(f.connect("/neo/v1", None).await).await;
        assert_eq!(
            app_close(&e),
            Some((CLOSE_INTERNAL.0, "internal error".into())),
            "{e:?}"
        );
        // The server is still up: the next session is accepted (and ends the
        // same way).
        let e = close_of(f.connect("/neo/v1", None).await).await;
        assert_eq!(app_close(&e).map(|c| c.0), Some(CLOSE_INTERNAL.0), "{e:?}");
    });
}

#[test]
fn session_facts_authority_origin_remote() {
    let seen: Arc<Mutex<Option<(String, String, SocketAddr)>>> = Arc::new(Mutex::new(None));
    let s2 = seen.clone();
    let handler: Handler = Arc::new(move |s: Arc<Session>| {
        let seen = s2.clone();
        Box::pin(async move {
            *seen.lock().unwrap() = Some((
                s.authority().to_string(),
                s.origin().to_string(),
                s.remote_addr(),
            ));
            s.closed().await;
        })
    });
    let f = Fixture::start(move |o| o.handler = handler);
    rt().block_on(async {
        let origin = f.same_origin();
        let c = f.connect("/neo/v1", Some(&origin)).await.unwrap();
        for _ in 0..50 {
            if seen.lock().unwrap().is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let (authority, got_origin, remote) = seen.lock().unwrap().clone().unwrap();
        assert_eq!(authority, format!("127.0.0.1:{}", f.addr.port()));
        assert_eq!(got_origin, origin);
        assert!(remote.ip().is_loopback());
        drop(c);
    });
}

#[test]
fn shutdown_closes_sessions_with_the_shutdown_code() {
    let mut f = Fixture::start(|_| {});
    rt().block_on(async {
        let c = f.connect("/neo/v1", None).await.unwrap();
        // Let the server register the session.
        for _ in 0..50 {
            if f.server.as_ref().unwrap().sessions() == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(f.server.as_ref().unwrap().sessions(), 1);
        // shutdown() blocks on its own runtime: run it off this one.
        let server = f.server.take().unwrap();
        let t = std::thread::spawn(move || server.shutdown());
        let e = tokio::time::timeout(Duration::from_secs(5), c.closed())
            .await
            .unwrap();
        assert_eq!(
            app_close(&e),
            Some((
                200 + RemoveReason::Shutdown as u32,
                "server shutting down".into()
            )),
            "{e:?}"
        );
        t.join().unwrap();
        // The port no longer answers.
        let again = tokio::time::timeout(Duration::from_secs(3), f.connect("/neo/v1", None)).await;
        assert!(!matches!(again, Ok(Ok(_))));
    });
}

#[test]
fn the_rotating_certificate_keeps_serving_after_the_clock_passes_a_rotation() {
    // A manual clock: after a day the next certificate is the one served, and
    // its hash was already published (the second one) before.
    let now = Arc::new(Mutex::new(std::time::SystemTime::now()));
    let n2 = now.clone();
    let clock: Clock = Arc::new(move || *n2.lock().unwrap());
    let certs = Rotating::new(RotatingOptions {
        now: clock,
        ..Default::default()
    })
    .unwrap();
    let mut o = Options::new("127.0.0.1:0".parse().unwrap(), certs.clone(), echo());
    o.connect_rate = 1e6;
    o.connect_burst = 1_000_000;
    let server = Server::start(o).unwrap();
    let port = server.local_addr().port();
    let published = certs.hashes();
    *now.lock().unwrap() += Duration::from_secs(25 * 3600);
    rt().block_on(async {
        // A page holding the hashes from before the rotation still connects.
        let cfg = ClientConfig::builder()
            .with_bind_default()
            .with_server_certificate_hashes(published.iter().copied().map(Sha256Digest::new))
            .build();
        let ep = Endpoint::client(cfg).unwrap();
        let c = ep.connect(format!("https://127.0.0.1:{port}/neo/v1")).await;
        assert!(c.is_ok(), "{:?}", c.err());
    });
    assert_eq!(certs.hashes()[0], published[1]);
    server.shutdown();
}
