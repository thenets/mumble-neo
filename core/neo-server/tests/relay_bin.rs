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

/// Accepts the development certificate (the test pins nothing).
#[derive(Debug)]
struct AcceptAny(std::sync::Arc<rustls::crypto::CryptoProvider>);

impl rustls::client::danger::ServerCertVerifier for AcceptAny {
    fn verify_server_cert(
        &self,
        _: &rustls::pki_types::CertificateDer<'_>,
        _: &[rustls::pki_types::CertificateDer<'_>],
        _: &rustls::pki_types::ServerName<'_>,
        _: &[u8],
        _: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        m: &[u8],
        c: &rustls::pki_types::CertificateDer<'_>,
        s: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(m, c, s, &self.0.signature_verification_algorithms)
    }
    fn verify_tls13_signature(
        &self,
        m: &[u8],
        c: &rustls::pki_types::CertificateDer<'_>,
        s: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(m, c, s, &self.0.signature_verification_algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

// The classical ring provider, as the server's own (src/server.rs).
#[allow(deprecated)]
fn client_tls(alpn: &[u8]) -> rustls::ClientConfig {
    let p = std::sync::Arc::new(rustls::crypto::ring::default_provider());
    let mut cfg = rustls::ClientConfig::builder_with_provider(p.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .unwrap()
        .dangerous()
        .with_custom_certificate_verifier(std::sync::Arc::new(AcceptAny(p)))
        .with_no_client_auth();
    cfg.alpn_protocols = vec![alpn.to_vec()];
    cfg
}

type RelayConn = tokio_rustls::client::TlsStream<tokio::net::TcpStream>;

/// A TCP connection to the relay with its TLS handshake done and no request
/// sent yet: no rate token is taken until [`relay_upgrade`].
async fn relay_conn(address: &str) -> RelayConn {
    let tcp = tokio::net::TcpStream::connect(address).await.unwrap();
    let name = rustls::pki_types::ServerName::try_from("localhost").unwrap();
    tokio_rustls::TlsConnector::from(std::sync::Arc::new(client_tls(b"http/1.1")))
        .connect(name, tcp)
        .await
        .unwrap()
}

/// Sends the WebSocket upgrade on a ready connection; the answer's status.
async fn relay_upgrade(conn: &mut RelayConn, address: &str) -> u16 {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let req = format!(
        "GET /neo/v1/ws HTTP/1.1\r\nHost: {address}\r\n{UPGRADE}Origin: https://{address}\r\n\r\n"
    );
    conn.write_all(req.as_bytes()).await.unwrap();
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        let n = tokio::time::timeout(Duration::from_secs(5), conn.read(&mut byte))
            .await
            .expect("an answer to the upgrade in time")
            .unwrap();
        assert_eq!(n, 1, "the relay closed before its answer: {head:?}");
        head.push(byte[0]);
    }
    let head = String::from_utf8_lossy(&head);
    head.split_whitespace()
        .nth(1)
        .and_then(|c| c.parse().ok())
        .unwrap_or_else(|| panic!("bad status line: {head}"))
}

/// An HTTP/3 connection with its QUIC handshake done and the client's
/// SETTINGS sent, and no request yet: no rate token is taken until
/// [`webtransport_connect`].
struct H3 {
    conn: wtransport::quinn::Connection,
    _control: wtransport::quinn::SendStream,
    _ep: wtransport::quinn::Endpoint,
}

async fn h3_conn(port: u16) -> H3 {
    use wtransport::proto::settings::Settings;
    use wtransport::proto::stream_header::StreamHeader;
    use wtransport::quinn;
    let qc = quinn::crypto::rustls::QuicClientConfig::try_from(client_tls(b"h3")).unwrap();
    let mut ep = quinn::Endpoint::client("127.0.0.1:0".parse().unwrap()).unwrap();
    ep.set_default_client_config(quinn::ClientConfig::new(std::sync::Arc::new(qc)));
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let conn = ep.connect(addr, "localhost").unwrap().await.unwrap();
    let mut control = conn.open_uni().await.unwrap();
    let mut b = Vec::new();
    StreamHeader::new_control().write(&mut b).unwrap();
    Settings::builder()
        .enable_webtransport()
        .enable_connect_protocol()
        .enable_h3_datagrams()
        .build()
        .generate_frame()
        .write(&mut b)
        .unwrap();
    control.write_all(&b).await.unwrap();
    H3 {
        conn,
        _control: control,
        _ep: ep,
    }
}

/// Sends the WebTransport CONNECT on a ready connection; the answer's
/// `:status` and the request stream, left open (closing it would end an
/// accepted session).
async fn webtransport_connect(
    h3: &H3,
    address: &str,
) -> (
    String,
    wtransport::quinn::SendStream,
    wtransport::quinn::RecvStream,
) {
    use wtransport::proto::frame::{Frame, FrameKind};
    use wtransport::proto::headers::Headers;
    let (mut send, mut recv) = h3.conn.open_bi().await.unwrap();
    let origin = format!("https://{address}");
    let h: Headers = [
        (":method", "CONNECT"),
        (":scheme", "https"),
        (":protocol", "webtransport"),
        (":authority", address),
        (":path", "/neo/v1"),
        ("origin", origin.as_str()),
    ]
    .iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    let mut b = Vec::new();
    h.generate_frame().write(&mut b).unwrap();
    send.write_all(&b).await.unwrap();
    let mut data = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let mut rest = &data[..];
        if let Ok(Some(f)) = Frame::read(&mut rest) {
            assert!(
                matches!(f.kind(), FrameKind::Headers),
                "the answer starts with HEADERS, not {:?}",
                f.kind()
            );
            let headers = Headers::with_frame(&f).unwrap();
            let status = headers.as_ref().get(":status").cloned().unwrap_or_default();
            return (status, send, recv);
        }
        let n = tokio::time::timeout(Duration::from_secs(5), recv.read(&mut chunk))
            .await
            .expect("an answer to the CONNECT in time")
            .unwrap()
            .expect("the stream ended before the answer's HEADERS");
        data.extend_from_slice(&chunk[..n]);
    }
}

/// Production admission (no test knobs): one per-IP bucket of
/// `DEFAULT_CONNECT_BURST` tokens refilled at `DEFAULT_CONNECT_RATE` per
/// second, shared by WebTransport CONNECTs and relay upgrades.
///
/// The test does not race the clock. Every TLS and QUIC handshake is done
/// before the first token is spent (they take none). The window from just
/// before the first request to the last answer is measured, and the refill
/// it allows is counted instead of hoped away: the bucket admits at least
/// the burst, and at most the burst plus the whole tokens refilled in the
/// window. `EXTRA` more requests than the burst go out, so a refusal is
/// certain unless that window reaches `EXTRA / rate` (5 s).
///
/// The last requests are sent at once from their own tasks, released by one
/// barrier, so admission checks really do run concurrently (the limiter must
/// not refill an interval twice when their instants arrive out of order).
/// The client's mapping of a refusal to `HttpStatus(429)` is covered with the
/// test knobs in `tests/relay.rs`.
#[test]
fn default_connection_burst_is_shared_by_webtransport_and_relay() {
    use neo_server::quic::{DEFAULT_CONNECT_BURST, DEFAULT_CONNECT_RATE};
    const EXTRA: usize = 10;
    let bin = start(&[]);
    let address = format!("127.0.0.1:{}", bin.port);
    let burst = DEFAULT_CONNECT_BURST as usize;
    assert_eq!(
        (DEFAULT_CONNECT_RATE, burst),
        (2.0, 10),
        "the production defaults"
    );
    rt().block_on(async {
        // Every handshake first; none of them takes a token (a dial that
        // stops at the unknown certificate never sends its request).
        let pin = match dial(&address, &DialOptions::default()).await {
            Err(Error::UntrustedCertificate { sha256, .. }) => sha256,
            other => panic!("expected development certificate: {:?}", other.map(|_| ())),
        };
        let h3 = h3_conn(bin.port).await;
        let relays =
            futures_util::future::join_all((0..burst - 2 + EXTRA).map(|_| relay_conn(&address)))
                .await;

        let started = Instant::now();
        // WebTransport spends the first token of the fresh bucket.
        let (status, _wt_send, _wt_recv) = webtransport_connect(&h3, &address).await;
        assert_eq!(status, "200", "WebTransport is admitted on a fresh bucket");
        // The Rust client's relay dial spends the second.
        let client = dial(
            &address,
            &DialOptions {
                mode: DialMode::Relay,
                pinned_cert_sha256: vec![pin],
                timeout: Duration::from_secs(3),
                ..DialOptions::default()
            },
        )
        .await
        .expect("the client's relay dial is admitted inside the burst");
        assert_eq!(client.session.transport(), Transport::Relay);
        // The rest at once.
        let go = std::sync::Arc::new(tokio::sync::Barrier::new(relays.len()));
        let tasks: Vec<_> = relays
            .into_iter()
            .map(|mut conn| {
                let (go, address) = (go.clone(), address.clone());
                tokio::spawn(async move {
                    go.wait().await;
                    let status = relay_upgrade(&mut conn, &address).await;
                    (status, conn)
                })
            })
            .collect();
        let mut statuses = Vec::new();
        let mut _open = Vec::new();
        for t in tasks {
            let (status, conn) = t.await.unwrap();
            statuses.push(status);
            _open.push(conn);
        }
        let window = started.elapsed();

        assert!(
            statuses.iter().all(|s| *s == 101 || *s == 429),
            "every relay upgrade is admitted or refused for its rate: {statuses:?}"
        );
        let refused = statuses.iter().filter(|s| **s == 429).count();
        // WebTransport and the client, then the raw upgrades.
        let admitted = 2 + statuses.len() - refused;
        let refilled = (window.as_secs_f64() * DEFAULT_CONNECT_RATE).floor() as usize;
        assert!(
            admitted >= burst,
            "the whole burst is admitted: {admitted} of {} ({statuses:?})",
            burst + EXTRA
        );
        assert!(
            admitted <= burst + refilled,
            "WebTransport and the relay share one bucket: {admitted} admitted, more than the \
             burst of {burst} and the {refilled} token(s) refilled in {window:?} ({statuses:?})"
        );
        assert!(
            refused >= 1,
            "the requests past the burst are refused: none was in {window:?} ({statuses:?})"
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
