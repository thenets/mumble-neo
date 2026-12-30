//! The gateway's pieces against the real session layer (Go:
//! `bridge/neo_test.go`, `bridge/udp_test.go` and the session package's
//! `TestBridgedSessionIsMarked`).

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use neo_e2ee::IdentityKey;
use neo_proto::neo::v1 as npb;
use npb::server_message::Msg as Sm;
use tokio::io::{BufReader, DuplexStream};

use super::conn::Conn;
use super::crypt::CryptState;
use super::gateway::SERVER_VERSION;
use super::neo::{DialError, NeoOptions, dial_neo, write_client};
use super::pipe::{PipeClient, PipeOptions, new_pipe};
use super::translate::classic_bandwidth;
use super::udp::{PingInfo, UdpServer};
use super::wire::{self, Audio, Direction, Format, Payload, Ping};
use crate::config::Config;
use crate::session::{self, Manager, read_frame};
use crate::store::Store;

const STEP: Duration = Duration::from_secs(10);

fn rt() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
}

fn manager(configure: impl FnOnce(&mut Config)) -> (Arc<Manager>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(Store::open_dir(dir.path()).unwrap());
    let mut cfg = Config::default();
    configure(&mut cfg);
    let m = Manager::start(session::Options::new(cfg, store, "vtest")).unwrap();
    (m, dir)
}

/// A neo session through a pipe, joined with a fresh identity.
struct Joined {
    _pipe: PipeClient,
    w: DuplexStream,
    r: BufReader<DuplexStream>,
    hello: npb::ServerHello,
    sync: Vec<npb::ServerMessage>,
}

async fn test_neo(m: &Arc<Manager>, name: &str, bridged: bool) -> Result<Joined, DialError> {
    const AUTHORITY: &str = "classic.invalid:64738";
    let key = IdentityKey::generate().unwrap();
    let mut e2 = neo_e2ee::Client::new(neo_e2ee::Options::default());
    let (srv, mut cli) = new_pipe(PipeOptions {
        remote: "192.0.2.1:40000".parse().unwrap(),
        authority: AUTHORITY.into(),
        bridged,
    });
    let mgr = m.clone();
    tokio::spawn(async move { mgr.serve(srv).await });
    let (mut w, r) = cli.take_control();
    let mut r = BufReader::new(r);
    let (hello, sync) = tokio::time::timeout(
        STEP,
        dial_neo(
            &mut w,
            &mut r,
            NeoOptions {
                key: &key,
                authority: AUTHORITY,
                name,
                password: "",
                tokens: vec![],
                client_name: "Mumble",
                client_version: "1.5.735",
                os: "",
            },
            |sid| {
                e2.announce(&key, sid)
                    .map(|a| a.authenticate_key())
                    .map_err(|e| format!("{e:?}"))
            },
        ),
    )
    .await
    .expect("timed out")?;
    Ok(Joined {
        _pipe: cli,
        w,
        r,
        hello,
        sync,
    })
}

async fn next(j: &mut Joined) -> npb::ServerMessage {
    tokio::time::timeout(STEP, read_frame::<npb::ServerMessage, _>(&mut j.r))
        .await
        .expect("timed out")
        .expect("read")
}

/// Reads until the UserState naming `name`.
async fn wait_user(j: &mut Joined, name: &str) -> npb::UserState {
    loop {
        if let Some(Sm::UserState(u)) = next(j).await.msg
            && u.name.as_deref() == Some(name)
        {
            return u;
        }
    }
}

fn user_named<'a>(sync: &'a [npb::ServerMessage], name: &str) -> Option<&'a npb::UserState> {
    sync.iter().find_map(|m| match &m.msg {
        Some(Sm::UserState(u)) if u.name.as_deref() == Some(name) => Some(u),
        _ => None,
    })
}

/// A pipe session is admitted like any other: it gets the snapshot, and a
/// peer sees it join.
#[test]
fn dial_neo_through_pipe() {
    rt().block_on(async {
        let (m, _dir) = manager(|_| {});
        let mut peer = test_neo(&m, "alice", false).await.unwrap();
        let mut c = test_neo(&m, "zed", true).await.unwrap();
        assert_eq!(c.hello.server_id.len(), 16);
        assert!(matches!(
            c.sync.last().and_then(|m| m.msg.as_ref()),
            Some(Sm::ServerSync(_))
        ));
        wait_user(&mut peer, "zed").await;
        write_client(
            &mut c.w,
            &npb::ClientMessage {
                req: 1,
                msg: Some(npb::client_message::Msg::Ping(npb::Ping::default())),
            },
        )
        .await
        .unwrap();
        loop {
            if let Some(Sm::Pong(_)) = next(&mut c).await.msg {
                break;
            }
        }
    });
}

/// A refused join surfaces as a Reject.
#[test]
fn dial_neo_rejected() {
    rt().block_on(async {
        let (m, _dir) = manager(|c| c.server_password = "secret".into());
        match test_neo(&m, "zed", true).await {
            Err(DialError::Reject(rj)) => {
                assert_eq!(rj.reason, npb::RejectReason::WrongServerPassword as i32)
            }
            Err(e) => panic!("err = {e}, want a Reject"),
            Ok(_) => panic!("joined, want a Reject"),
        }
    });
}

/// A session the transport marks bridged is published as such to everyone,
/// itself included; the others are published as not bridged (Go:
/// `session.TestBridgedSessionIsMarked`).
#[test]
fn bridged_session_is_marked() {
    rt().block_on(async {
        let (m, _dir) = manager(|_| {});
        let mut alice = test_neo(&m, "alice", false).await.unwrap();
        let bob = test_neo(&m, "bob", true).await.unwrap();
        let us = wait_user(&mut alice, "bob").await;
        assert_eq!(us.bridged, Some(true), "alice does not see bob as bridged");
        assert_eq!(
            user_named(&bob.sync, "bob").and_then(|u| u.bridged),
            Some(true),
            "bob's own state is not bridged"
        );
        assert_eq!(
            user_named(&bob.sync, "alice").map(|u| u.bridged),
            Some(Some(false)),
            "bob's snapshot of alice"
        );
    });
}

// ─── UDP ────────────────────────────────────────────────────────────────

/// A gateway UDP socket with one admitted connection, and the client side
/// of that connection's crypto on a socket of its own.
struct UdpFixture {
    _u: Arc<UdpServer>,
    c: Arc<Conn>,
    client: CryptState,
    sock: tokio::net::UdpSocket,
    _out: tokio::sync::mpsc::Receiver<Vec<u8>>,
}

async fn udp_fixture() -> UdpFixture {
    let pc = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let addr = pc.local_addr().unwrap();
    let u = UdpServer::new(
        pc,
        PingInfo {
            users: Some(Arc::new(|| 3)),
            max_users: 7,
            max_bandwidth: 82000,
            limits: None,
        },
    );
    tokio::spawn(u.clone().serve());
    let mut srv = CryptState::generate().unwrap();
    // Start the IVs where the client's first packet has IV byte 0x01: the
    // first byte of a 1.5 server-browser ping too.
    let mut iv = srv.decrypt_iv();
    iv[0] = 0;
    srv.set_decrypt_iv(&iv).unwrap();
    let mut client = CryptState::default();
    client
        .set_key(&srv.key(), &srv.decrypt_iv(), &srv.encrypt_iv())
        .unwrap();
    let sock = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    sock.connect(addr).await.unwrap();
    // The TCP peer: same IP.
    let remote: SocketAddr = "127.0.0.1:1".parse().unwrap();
    let (c, out) = Conn::new(1, remote, Some(u.clone()), Arc::new(|_| {}));
    *c.format.lock().unwrap() = Format::Protobuf;
    c.crypt.lock().unwrap().state = Some(srv);
    u.add(&c);
    UdpFixture {
        _u: u,
        c,
        client,
        sock,
        _out: out,
    }
}

impl UdpFixture {
    async fn read(&self) -> Vec<u8> {
        let mut buf = vec![0u8; 2048];
        let n = tokio::time::timeout(Duration::from_secs(2), self.sock.recv(&mut buf))
            .await
            .expect("no reply")
            .unwrap();
        buf.truncate(n);
        buf
    }
}

/// An encrypted ping from an unknown address is matched to its connection
/// by trial decryption, echoed encrypted, and the address learnt; a packet
/// whose IV byte is 0x01 (the protobuf ping type byte) is still the
/// connection's, never a server-browser ping.
#[test]
fn udp_learns_and_echoes() {
    rt().block_on(async {
        let mut f = udp_fixture().await;
        for i in 0..3u64 {
            let mut plain = Vec::new();
            wire::append_ping(
                &mut plain,
                Format::Protobuf,
                Direction::ToServer,
                &Ping {
                    timestamp: 100 + i,
                    ..Default::default()
                },
            );
            let mut pkt = Vec::new();
            f.client.encrypt(&mut pkt, &plain);
            if i == 0 {
                assert_eq!(pkt[0], 0x01, "IV byte");
            }
            f.sock.send(&pkt).await.unwrap();
            let reply = f.read().await;
            let mut echo = Vec::new();
            f.client
                .decrypt(&mut echo, &reply)
                .unwrap_or_else(|e| panic!("ping {i}: reply does not decrypt: {e:?}"));
            let p = wire::decode_packet(&echo, Format::Protobuf, Direction::ToClient).unwrap();
            match p.payload {
                Payload::Ping(p) => assert_eq!(p.timestamp, 100 + i),
                other => panic!("ping {i}: echo {other:?}"),
            }
        }
        let learnt = f.c.udp_state.lock().unwrap().addr;
        assert_eq!(learnt, Some(f.sock.local_addr().unwrap()));
        assert_eq!(f.c.crypt.lock().unwrap().state.as_ref().unwrap().good, 3);
    });
}

/// Voice over UDP reaches the connection's voice queue and turns the
/// tunnel off.
#[test]
fn udp_voice() {
    rt().block_on(async {
        let mut f = udp_fixture().await;
        f.c.set_tunnel(true);
        let mut plain = Vec::new();
        wire::append_audio(
            &mut plain,
            Format::Protobuf,
            Direction::ToServer,
            &Audio {
                frame_number: 4,
                opus: vec![0xf8, 1, 2],
                ..Default::default()
            },
        )
        .unwrap();
        let mut pkt = Vec::new();
        f.client.encrypt(&mut pkt, &plain);
        f.sock.send(&pkt).await.unwrap();
        let mut rx = f.c.voice_rx.lock().unwrap().take().unwrap();
        let a = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("no voice")
            .unwrap();
        assert_eq!(a.frame_number, 4);
        assert_eq!(a.opus.len(), 3);
        assert!(
            !f.c.udp_state.lock().unwrap().tunnel,
            "voice over UDP left the tunnel on"
        );
    });
}

/// A server browser's query, from an address no connection can decrypt
/// for, gets the server's details in its own format.
#[test]
fn udp_server_browser_ping() {
    rt().block_on(async {
        let f = udp_fixture().await;
        let mut q = [0u8; 12];
        q[4..].copy_from_slice(&42u64.to_le_bytes());
        f.sock.send(&q).await.unwrap();
        let (p, format) =
            wire::decode_unconnected_ping(&f.read().await, Direction::ToClient).unwrap();
        assert_eq!(format, Format::Legacy);
        assert_eq!(p.timestamp, 42);
        assert_eq!(p.user_count, 3);
        assert_eq!(p.max_user_count, 7);
        assert_eq!(p.max_bandwidth_per_user, classic_bandwidth(82000));
        assert_eq!(p.server_version.v1(), SERVER_VERSION.v1());

        let mut b = Vec::new();
        wire::append_ping(
            &mut b,
            Format::Protobuf,
            Direction::ToServer,
            &Ping {
                timestamp: 43,
                request_extended: true,
                ..Default::default()
            },
        );
        f.sock.send(&b).await.unwrap();
        let (p, format) =
            wire::decode_unconnected_ping(&f.read().await, Direction::ToClient).unwrap();
        assert_eq!(format, Format::Protobuf);
        assert_eq!(p.timestamp, 43);
        assert_eq!(p.server_version, SERVER_VERSION);
        assert_eq!(p.user_count, 3);
    });
}

/// `-mumble-classic-listen :64738` takes IPv6 and IPv4 on both sockets, as
/// Go's `listenBoth` does, and a server browser on either family gets its
/// answer: an IPv4 sender on the dual-stack UDP socket included.
#[test]
fn classic_listen_with_an_empty_host_answers_ipv6_and_ipv4() {
    rt().block_on(async {
        let (tcp, udp) = super::gateway::listen_both("-mumble-classic-listen", ":0").unwrap();
        let port = tcp.local_addr().unwrap().port();
        udp.set_nonblocking(true).unwrap();
        let u = UdpServer::new(
            tokio::net::UdpSocket::from_std(udp).unwrap(),
            PingInfo {
                users: Some(Arc::new(|| 2)),
                max_users: 5,
                max_bandwidth: 82000,
                limits: None,
            },
        );
        tokio::spawn(u.clone().serve());
        for (i, host) in ["127.0.0.1", "::1"].into_iter().enumerate() {
            let ip: std::net::IpAddr = host.parse().unwrap();
            let to = SocketAddr::new(ip, port);
            std::net::TcpStream::connect_timeout(&to, Duration::from_secs(2))
                .unwrap_or_else(|e| panic!("tcp {to}: {e}"));
            let sock = tokio::net::UdpSocket::bind(SocketAddr::new(ip, 0))
                .await
                .unwrap();
            sock.connect(to).await.unwrap();
            let stamp = 70 + i as u64;
            let mut q = [0u8; 12];
            q[4..].copy_from_slice(&stamp.to_le_bytes());
            sock.send(&q).await.unwrap();
            let mut buf = vec![0u8; 2048];
            let n = tokio::time::timeout(Duration::from_secs(2), sock.recv(&mut buf))
                .await
                .unwrap_or_else(|_| panic!("udp {to}: no answer"))
                .unwrap();
            let (p, _) = wire::decode_unconnected_ping(&buf[..n], Direction::ToClient).unwrap();
            assert_eq!(p.timestamp, stamp);
            assert_eq!(p.user_count, 2);
        }
        u.close();
    });
}

/// Mumble frame numbers never go backwards for a speaker, whatever the neo
/// sequence numbers do (Go: `rxSender.advance`).
#[test]
fn rx_sender_frame_numbers_only_increase() {
    let mut s = super::conn::RxSender::default();
    assert_eq!(s.advance(100), 0);
    assert_eq!(s.advance(102), 2);
    assert_eq!(s.advance(102), 2);
    // A new spurt restarting lower: +2.
    assert_eq!(s.advance(10), 4);
    // Backwards again: +2; then forwards across the 16-bit wrap: +2.
    assert_eq!(s.advance(65534), 6);
    assert_eq!(s.advance(0), 8);
    // A jump over 1000 units: +2.
    assert_eq!(s.advance(5000), 10);
}

// ─── a connection's end always removes its user ─────────────────────────

/// Accepts the gateway's development certificate.
#[derive(Debug)]
struct AcceptAny(Arc<rustls::crypto::CryptoProvider>);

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

/// A gateway on loopback in front of `m`, on the test's runtime; it stops
/// when the returned `Notify` is notified.
async fn gateway(
    m: &Arc<Manager>,
    hook: Option<super::gateway::MessageHook>,
) -> (Arc<super::gateway::Gateway>, u16, Arc<tokio::sync::Notify>) {
    let certs = crate::certs::Rotating::new(crate::certs::RotatingOptions::default()).unwrap();
    let mut o = super::gateway::Options::new(m.clone(), certs);
    o.message_hook = hook;
    let g = super::gateway::Gateway::new(o).unwrap();
    let ln = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = ln.local_addr().unwrap().port();
    let udp = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let stop = Arc::new(tokio::sync::Notify::new());
    let (g2, s) = (g.clone(), stop.clone());
    tokio::spawn(async move {
        let _ = g2.serve(ln, udp, s).await;
    });
    (g, port, stop)
}

type ClassicTls = tokio_rustls::client::TlsStream<tokio::net::TcpStream>;

/// A classic client (Mumble 1.5, no certificate) joined as `name`: its
/// reader and writer, up to and including ServerSync.
async fn classic_join(
    port: u16,
    name: &str,
) -> (
    wire::Reader<tokio::io::ReadHalf<ClassicTls>>,
    wire::Writer<tokio::io::WriteHalf<ClassicTls>>,
) {
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let cfg = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .unwrap()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AcceptAny(provider)))
        .with_no_client_auth();
    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let tls = tokio_rustls::TlsConnector::from(Arc::new(cfg))
        .connect(
            rustls::pki_types::ServerName::try_from("localhost").unwrap(),
            tcp,
        )
        .await
        .unwrap();
    let (r, w) = tokio::io::split(tls);
    let mut r = wire::Reader::new(r);
    let w = wire::Writer::new(w);
    w.write_message(
        &wire::version_message(wire::Version::new(1, 5, 735), "tests", "test", "").into(),
    )
    .await
    .unwrap();
    w.write_message(
        &super::pb::Authenticate {
            username: Some(name.into()),
            opus: Some(true),
            ..Default::default()
        }
        .into(),
    )
    .await
    .unwrap();
    loop {
        let (_, m) = tokio::time::timeout(STEP, r.read_message())
            .await
            .expect("timed out")
            .unwrap();
        match m {
            Some(wire::Message::Reject(rj)) => panic!("rejected: {rj:?}"),
            Some(wire::Message::ServerSync(_)) => return (r, w),
            _ => {}
        }
    }
}

/// Reads until `session`'s `UserRemoved`, which must come at once (well
/// before any idle timeout).
async fn removed_at_once(j: &mut Joined, session: u32) -> npb::UserRemoved {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let m = tokio::time::timeout_at(deadline, read_frame::<npb::ServerMessage, _>(&mut j.r))
            .await
            .expect("the classic user was not removed at once")
            .expect("read");
        if let Some(Sm::UserRemoved(r)) = m.msg
            && r.session == session
        {
            return r;
        }
    }
}

/// The ping timestamp the panic hook reacts to.
const PANIC_PING: u64 = 0xDEAD;

/// A panic in a classic connection's own task (after its join): the
/// connection is closed and untracked, and its neo session ends with it, so
/// its user is removed at once and the others are told (Go: the deferred
/// `c.close` and `g.untrack` of `serveConn`).
#[test]
fn a_classic_connection_whose_task_panics_is_removed_at_once() {
    rt().block_on(async {
        let (m, _dir) = manager(|_| {});
        let hook: super::gateway::MessageHook = Arc::new(|msg: &wire::Message| {
            if let wire::Message::Ping(p) = msg
                && p.timestamp == Some(PANIC_PING)
            {
                panic!("injected panic in a classic connection");
            }
        });
        let (g, port, stop) = gateway(&m, Some(hook)).await;
        let mut watcher = test_neo(&m, "watcher", false).await.unwrap();
        let (_r, w) = classic_join(port, "classic-alice").await;
        let alice = wait_user(&mut watcher, "classic-alice").await.session;
        assert_eq!(m.sessions(), 2);

        w.write_message(
            &super::pb::Ping {
                timestamp: Some(PANIC_PING),
                ..Default::default()
            }
            .into(),
        )
        .await
        .unwrap();
        let r = removed_at_once(&mut watcher, alice).await;
        assert_eq!(r.reason, npb::RemoveReason::Left as i32);
        for _ in 0..200 {
            if g.connections() == 0 && m.sessions() == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(g.connections(), 0, "untracked");
        assert_eq!(m.sessions(), 1);
        stop.notify_one();
    });
}

/// A classic client whose TCP connection simply goes away (no TLS close,
/// no Mumble message): its user is removed at once and the others are told.
#[test]
fn a_classic_connection_dropped_abruptly_is_removed_at_once() {
    rt().block_on(async {
        let (m, _dir) = manager(|_| {});
        let (g, port, stop) = gateway(&m, None).await;
        let mut watcher = test_neo(&m, "watcher", false).await.unwrap();
        let (r, w) = classic_join(port, "classic-bob").await;
        let bob = wait_user(&mut watcher, "classic-bob").await.session;

        drop((r, w));
        let removed = removed_at_once(&mut watcher, bob).await;
        assert_eq!(removed.reason, npb::RemoveReason::Left as i32);
        for _ in 0..200 {
            if g.connections() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(g.connections(), 0);
        stop.notify_one();
    });
}
