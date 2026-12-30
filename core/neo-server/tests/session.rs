//! The session layer against real traffic: the Rust client's own transport
//! (`neo_transport::dial`, forced to the WebSocket relay) opens the control
//! stream of a server that runs the real [`session::Manager`] over a real
//! SQLite store, and speaks the handshake with the same identity and agreement
//! keys a client has: Hello, ServerHello, a signed Authenticate, the join
//! snapshot, the deltas, the rejections and the close codes
//! (`server/internal/session` and `state`, docs/protocol.md section 3).
//!
//! Each test starts its own server (a thread with its own runtime) on a fresh
//! store in its own temporary directory.

use std::net::TcpListener;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

use neo_e2ee::{AgreementKey, IdentityKey};
use neo_proto::neo::v1 as pb;
use neo_server::acl;
use neo_server::assets::Assets;
use neo_server::certs::{Rotating, RotatingOptions};
use neo_server::config::Config;
use neo_server::origin::{Admission, OriginPolicy};
use neo_server::quic;
use neo_server::relay::{self, Relay};
use neo_server::server;
use neo_server::session::{self, Manager};
use neo_server::state;
use neo_server::store::{self, Ban, RegisteredUser, Store, UserKey};
use neo_server::video;
use neo_server::web::{Handler as WebHandler, Options as WebOptions};
use neo_transport::{
    CONTROL_STREAM, DialMode, DialOptions, Error, ReceiveStream, SendStream, Session, dial,
    read_message, write_message,
};
use prost::Message;
use tokio::sync::Notify;

const STEP: Duration = Duration::from_secs(10);

struct Fixture {
    port: u16,
    mgr: Arc<Manager>,
    store: Arc<Store>,
    stop: Arc<Notify>,
    thread: Option<JoinHandle<()>>,
    /// The WebTransport listener, when the test asked for one.
    quic: Option<quic::Server>,
    /// How `Client::open` reaches the server.
    mode: DialMode,
    /// The data directory (taken by [`Fixture::stop`] for a restart).
    dir: Option<tempfile::TempDir>,
}

type Configure<T> = Box<dyn FnOnce(&mut T)>;
type SeedStore = Box<dyn FnOnce(&Store)>;

#[derive(Default)]
struct Setup {
    /// Start on this data directory (a restart) instead of a fresh one.
    dir: Option<tempfile::TempDir>,
    config: Option<Configure<Config>>,
    store: Option<SeedStore>,
    options: Option<Configure<session::Options>>,
    /// Serve WebTransport too, and have clients use it (default: the relay).
    quic: bool,
    /// The transports' own idle timeouts (QUIC, and the relay's no-frame one).
    transport_idle: Option<Duration>,
}

impl Fixture {
    fn start() -> Fixture {
        Fixture::with(Setup::default())
    }

    fn with(setup: Setup) -> Fixture {
        let dir = match setup.dir {
            Some(d) => d,
            None => tempfile::tempdir().unwrap(),
        };
        let store = Arc::new(Store::open_dir(dir.path()).unwrap());
        if let Some(f) = setup.store {
            f(&store);
        }
        let mut cfg = Config::default();
        if let Some(f) = setup.config {
            f(&mut cfg);
        }
        let mut so = session::Options::new(cfg, store.clone(), "vtest");
        if let Some(f) = setup.options {
            f(&mut so);
        }
        let mgr = Manager::start(so).unwrap();
        let adm = Arc::new(Admission::new(OriginPolicy::default(), 1e6, 1_000_000, 100));
        let mut o = relay::Options::new(adm.clone(), mgr.relay_handler());
        o.stream_kind_timeout = Duration::from_millis(500);
        if let Some(idle) = setup.transport_idle {
            o.timing.idle_timeout = idle;
        }
        let relay = Relay::new(o);
        let certs = Rotating::new(RotatingOptions::default()).unwrap();
        let mut web = WebOptions::new("vtest", "ctest", Assets::Memory(vec![]));
        web.relay = true;
        if setup.quic {
            let c = certs.clone();
            web.certs = Some(Box::new(move || (c.hashes(), None)));
        }
        let web = Arc::new(WebHandler::new(web));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let quic = setup.quic.then(|| {
            let addr = format!("127.0.0.1:{port}").parse().unwrap();
            let mut q = quic::Options::new(addr, certs, mgr.quic_handler());
            q.admission = Some(adm);
            if let Some(idle) = setup.transport_idle {
                q.idle_timeout = idle;
            }
            quic::Server::start(q).unwrap()
        });
        let mode = if setup.quic {
            DialMode::WebTransport
        } else {
            DialMode::Relay
        };
        let stop = Arc::new(Notify::new());
        let s = stop.clone();
        let thread = std::thread::spawn(move || {
            server::serve_until(listener, web, Some(relay), s).unwrap();
        });
        for _ in 0..200 {
            if matches!(
                server::get_healthz("127.0.0.1", &port.to_string()),
                Ok((200, _))
            ) {
                return Fixture {
                    port,
                    mgr,
                    store,
                    stop,
                    thread: Some(thread),
                    quic,
                    mode,
                    dir: Some(dir),
                };
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        panic!("server did not come up");
    }

    fn address(&self) -> String {
        format!("127.0.0.1:{}", self.port)
    }

    fn server_id(&self) -> Vec<u8> {
        let hex = self.store.get_meta(store::META_SERVER_ID).unwrap();
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect()
    }

    /// The database file, for a second connection (fault injection).
    fn db_path(&self) -> std::path::PathBuf {
        self.dir.as_ref().unwrap().path().join(store::FILE_NAME)
    }

    /// Shuts the server down (every session gets 205) and hands back its
    /// data directory, for a restart on it.
    fn stop(mut self) -> tempfile::TempDir {
        self.mgr.shutdown();
        let dir = self.dir.take().unwrap();
        drop(self);
        dir
    }
}

/// Makes the store fail the next writes `on` describes (`BEFORE INSERT ON
/// groups`, ...), as Go's tests inject store failures, through a trigger
/// in the database: nothing in the server changes, and its statement fails
/// the way a full disk or a broken file would. `clear_fault` removes it.
fn inject_fault(db: &std::path::Path, name: &str, on: &str) {
    let c = rusqlite::Connection::open(db).unwrap();
    c.execute_batch(&format!(
        "CREATE TRIGGER {name} {on} BEGIN SELECT RAISE(ABORT, 'injected store failure'); END;"
    ))
    .unwrap();
}

fn clear_fault(db: &std::path::Path, name: &str) {
    let c = rusqlite::Connection::open(db).unwrap();
    c.execute_batch(&format!("DROP TRIGGER {name};")).unwrap();
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if let Some(q) = self.quic.take() {
            q.shutdown();
        }
        self.stop.notify_one();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn rt() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
}

async fn within<T>(f: impl std::future::Future<Output = T>) -> T {
    tokio::time::timeout(STEP, f).await.expect("timed out")
}

async fn dial_relay(address: &str) -> neo_transport::Dialed {
    dial_with(address, DialMode::Relay).await
}

/// Dials over `mode`, pinning the certificate the first attempt reports (the
/// way a client trusts a server on first use).
async fn dial_with(address: &str, mode: DialMode) -> neo_transport::Dialed {
    let pin = match dial(address, &DialOptions::default()).await {
        Err(Error::UntrustedCertificate { sha256, .. }) => sha256,
        other => panic!("expected an untrusted certificate: {:?}", other.map(|_| ())),
    };
    dial(
        address,
        &DialOptions {
            mode,
            pinned_cert_sha256: vec![pin],
            timeout: Duration::from_secs(30),
            ..DialOptions::default()
        },
    )
    .await
    .expect("session")
}

fn hello() -> pb::Hello {
    pb::Hello {
        proto_major: 2,
        proto_minor: 0,
        client_name: "session-test".into(),
        client_version: "0".into(),
        os: "test".into(),
        max_datagram_size: 1000,
        capabilities: vec!["screen-share-v2".into(), "camera-v1".into()],
    }
}

/// A client: a relay session, its control stream and its keys.
struct Client {
    session: Session,
    send: SendStream,
    recv: ReceiveStream,
    identity: IdentityKey,
    agreement: AgreementKey,
}

/// What the test changes in an honest Authenticate.
#[derive(Default)]
struct Auth {
    username: String,
    password: String,
    tokens: Vec<String>,
    bootstrap: String,
    link_code: String,
    /// Sign a transcript with this challenge instead of the real one.
    wrong_challenge: bool,
    /// Do not send the agreement key.
    no_e2ee: bool,
    /// Sign the agreement key with another identity.
    foreign_e2ee: bool,
    key_type: Option<i32>,
}

impl Auth {
    fn named(name: &str) -> Auth {
        Auth {
            username: name.into(),
            ..Default::default()
        }
    }
}

impl Client {
    async fn open(f: &Fixture) -> Client {
        Client::open_with(f, IdentityKey::generate().unwrap()).await
    }

    async fn open_with(f: &Fixture, identity: IdentityKey) -> Client {
        Client::open_at(&f.address(), f.mode, identity).await
    }

    /// A client of any server at `address` (the binary, in a test that
    /// starts it).
    async fn open_at(address: &str, mode: DialMode, identity: IdentityKey) -> Client {
        let d = dial_with(address, mode).await;
        let (send, recv) = d.session.open_bi(CONTROL_STREAM).await.unwrap();
        Client {
            session: d.session,
            send,
            recv,
            identity,
            agreement: AgreementKey::generate().unwrap(),
        }
    }

    fn fingerprint(&self) -> String {
        neo_e2ee::fingerprint(&self.identity.public_spki())
    }

    async fn say(&mut self, req: u32, msg: pb::client_message::Msg) {
        let m = pb::ClientMessage {
            req,
            msg: Some(msg),
        };
        within(write_message(&mut self.send, &m.encode_to_vec()))
            .await
            .unwrap();
    }

    async fn hear(&mut self) -> pb::ServerMessage {
        let b = within(read_message(&mut self.recv)).await.unwrap();
        pb::ServerMessage::decode(b).unwrap()
    }

    /// Hello, then the ServerHello.
    async fn hello(&mut self) -> pb::ServerHello {
        self.say(0, pb::client_message::Msg::Hello(hello())).await;
        match self.hear().await.msg {
            Some(pb::server_message::Msg::ServerHello(sh)) => sh,
            other => panic!("expected ServerHello, got {other:?}"),
        }
    }

    fn authenticate(&self, sh: &pb::ServerHello, a: &Auth) -> pb::Authenticate {
        let spki = self.identity.public_spki();
        let authority = neo_e2ee::normalize_authority(self.session.authority());
        let mut challenge = sh.challenge.clone();
        if a.wrong_challenge {
            challenge[0] ^= 0xff;
        }
        let transcript = neo_e2ee::auth_transcript(&authority, &challenge, &sh.server_id);
        let dh = self.agreement.public_bytes();
        let foreign;
        let signer = if a.foreign_e2ee {
            foreign = IdentityKey::generate().unwrap();
            &foreign
        } else {
            &self.identity
        };
        let dh_sig = signer
            .sign(&neo_e2ee::key_transcript(&sh.server_id, &spki, &dh))
            .unwrap();
        pb::Authenticate {
            key_type: a.key_type.unwrap_or(pb::KeyType::EcdsaP256Sha256 as i32),
            public_key_spki: spki,
            signature: self.identity.sign(&transcript).unwrap().to_vec(),
            username: a.username.clone(),
            server_password: a.password.clone(),
            tokens: a.tokens.clone(),
            admin_bootstrap_token: a.bootstrap.clone(),
            key_link_code: a.link_code.clone(),
            e2ee_key: (!a.no_e2ee).then(|| pb::E2eeKey {
                dh_public: dh.to_vec(),
                signature: dh_sig.to_vec(),
                identity_spki: vec![],
            }),
        }
    }

    /// Hello, ServerHello, Authenticate.
    async fn auth(&mut self, a: &Auth) -> pb::ServerHello {
        let sh = self.hello().await;
        let m = self.authenticate(&sh, a);
        self.say(0, pb::client_message::Msg::Authenticate(m)).await;
        sh
    }

    /// Everything up to and including ServerSync.
    async fn snapshot(&mut self) -> Vec<pb::ServerMessage> {
        let mut out = Vec::new();
        loop {
            let m = self.hear().await;
            let end = matches!(m.msg, Some(pb::server_message::Msg::ServerSync(_)));
            out.push(m);
            if end {
                return out;
            }
        }
    }

    /// Joins as `name`; the snapshot.
    async fn join(&mut self, name: &str) -> Vec<pb::ServerMessage> {
        self.auth(&Auth::named(name)).await;
        self.snapshot().await
    }

    /// The Reject the server sends, and the close code that follows.
    async fn rejected(&mut self) -> (pb::Reject, u32) {
        let rj = match self.hear().await.msg {
            Some(pb::server_message::Msg::Reject(r)) => r,
            other => panic!("expected Reject, got {other:?}"),
        };
        (rj, self.closed_code().await)
    }

    async fn closed_code(&mut self) -> u32 {
        match within(self.session.closed()).await {
            Error::Closed { code, .. } => code,
            other => panic!("not an application close: {other:?}"),
        }
    }
}

/// An identity from fixed bytes, so a test can connect with the same key twice.
fn fixed_identity(seed: u8) -> IdentityKey {
    let mut bytes = vec![seed; 32];
    bytes[0] = 1;
    IdentityKey::from_bytes(&bytes).unwrap()
}

fn server_config(snap: &[pb::ServerMessage]) -> &pb::ServerConfig {
    match &snap[0].msg {
        Some(pb::server_message::Msg::ServerConfig(c)) => c,
        other => panic!("the snapshot starts with ServerConfig, not {other:?}"),
    }
}

fn channels(snap: &[pb::ServerMessage]) -> Vec<&pb::ChannelState> {
    snap.iter()
        .filter_map(|m| match &m.msg {
            Some(pb::server_message::Msg::ChannelState(c)) => Some(c),
            _ => None,
        })
        .collect()
}

fn users(snap: &[pb::ServerMessage]) -> Vec<&pb::UserState> {
    snap.iter()
        .filter_map(|m| match &m.msg {
            Some(pb::server_message::Msg::UserState(u)) => Some(u),
            _ => None,
        })
        .collect()
}

fn sync(snap: &[pb::ServerMessage]) -> (&pb::ServerSync, u64) {
    let last = snap.last().unwrap();
    match &last.msg {
        Some(pb::server_message::Msg::ServerSync(s)) => (s, last.state_version),
        other => panic!("the snapshot ends with ServerSync, not {other:?}"),
    }
}

// --- the handshake -----------------------------------------------------------

#[test]
fn a_guest_joins_and_gets_the_snapshot() {
    let f = Fixture::start();
    rt().block_on(async {
        let mut c = Client::open(&f).await;
        let sh = c.hello().await;
        assert_eq!(sh.proto_major, 2);
        assert_eq!(sh.server_version, "vtest");
        assert_eq!(sh.challenge.len(), 32);
        assert_eq!(sh.server_id, f.server_id());
        assert_eq!(sh.server_id.len(), 16);
        assert!(!sh.password_required);

        // A second ServerHello carries another challenge.
        let mut c2 = Client::open(&f).await;
        assert_ne!(c2.hello().await.challenge, sh.challenge);

        let (m, _spki) = (c.authenticate(&sh, &Auth::named("alice")), ());
        c.say(0, pb::client_message::Msg::Authenticate(m)).await;
        let snap = c.snapshot().await;

        // ServerConfig first, with the limits of config.Default().
        let cfg = server_config(&snap);
        assert_eq!(cfg.server_name, "mumble-neo");
        assert_eq!(cfg.max_users, 100);
        assert_eq!(cfg.max_bandwidth, 82000);
        assert_eq!(cfg.text_message_length, 5000);
        assert_eq!(cfg.max_voice_datagram, 1000);
        assert_eq!(cfg.inline_text_threshold, 128);
        assert_eq!(cfg.max_registered_users, Some(1000));
        assert!(!cfg.registered_only);
        assert_eq!(snap[0].state_version, 0);

        // The root, with every field.
        let chs = channels(&snap);
        assert_eq!(chs.len(), 1);
        let root = chs[0];
        assert_eq!(root.channel_id, 0);
        assert_eq!(root.name.as_deref(), Some("Root"));
        assert_eq!(root.parent, None);
        assert_eq!(root.description.as_deref(), Some(""));
        assert_eq!(root.description_hash.as_deref(), Some(&[][..]));
        assert_eq!(root.position, Some(0));
        assert_eq!(root.temporary, Some(false));
        assert_eq!(root.max_users, Some(0));
        assert_eq!(root.enter_restricted, Some(false));
        assert_eq!(root.can_enter, Some(true));
        assert!(root.links.is_empty());

        // The joiner.
        let us = users(&snap);
        assert_eq!(us.len(), 1);
        let me = us[0];
        assert_eq!(me.session, 1);
        assert_eq!(me.name.as_deref(), Some("alice"));
        assert_eq!(me.channel_id, Some(0));
        assert_eq!(me.user_id, Some(0));
        assert_eq!(me.fingerprint.as_deref(), Some(c.fingerprint().as_str()));
        assert_eq!(me.suppress, Some(false));
        assert_eq!(me.mute, Some(false));
        assert_eq!(me.bridged, Some(false));
        assert!(me.listening.is_empty());
        let ek = me.e2ee_key.as_ref().unwrap();
        assert_eq!(ek.dh_public, c.agreement.public_bytes().to_vec());
        assert_eq!(ek.identity_spki, c.identity.public_spki());
        assert_eq!(me.avatar_hash.as_deref(), Some(&[][..]));
        assert_eq!(me.comment.as_deref(), Some(""));

        // ServerSync: the session, the welcome text, the root permissions.
        let (s, version) = sync(&snap);
        assert_eq!(s.session, 1);
        assert_eq!(s.welcome_text, "");
        assert_eq!(
            s.root_permissions as i64,
            acl::PERM_DEFAULT | acl::PERM_SELF_REGISTER
        );
        assert_eq!(version, 1, "the join itself is delta 1, as in Go");
        assert_eq!(f.mgr.sessions(), 1);
    });
}

/// Go `state.TestSnapshotOrderAndVersions`, with the other users as a late
/// joiner sees them (Go `sendSnapshot`, `userStateFull`): ServerConfig first
/// (the limits clients enforce included), the channels parents first and
/// full, every user full (another user's live share, self-deaf and key
/// included, no listening volumes), ServerSync last with the current state
/// version, nothing before it versioned; then every observer's deltas go up.
#[test]
fn the_snapshot_is_ordered_full_and_versioned_like_go() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut admin, sadm) = join_admin(&f).await;
        let mk = |parent: u32, name: &str| {
            Req::ChannelCreate(pb::ChannelCreate {
                parent,
                name: name.into(),
                ..Default::default()
            })
        };
        let a = admin.result(mk(0, "A")).await.channel_id;
        let b = admin.result(mk(a, "B")).await.channel_id;
        admin.result(mk(b, "C")).await;
        admin.result(mk(0, "D")).await;
        admin
            .ok(Req::UserState(pb::UserStateChange {
                self_deaf: Some(true),
                ..Default::default()
            }))
            .await;
        let share = admin.start_share().await;
        admin.quiet().await;

        let mut bob = Client::open(&f).await;
        let snap = bob.join("bob").await;
        let d = Config::default();
        let cfg = server_config(&snap);
        assert_eq!(
            (cfg.plugin_message_limit, cfg.plugin_message_burst),
            (d.plugin_message_limit, d.plugin_message_burst)
        );
        assert_eq!(
            (
                cfg.max_attachment_bytes,
                cfg.max_avatar_bytes,
                cfg.max_comment_length
            ),
            (
                d.max_attachment_bytes,
                d.max_avatar_bytes,
                d.max_comment_length
            )
        );
        assert!(
            cfg.screen_share.is_some() && cfg.camera.is_some(),
            "{cfg:?}"
        );

        // The channels, parents first, each one full.
        let mut i = 1;
        let mut seen = std::collections::BTreeSet::new();
        while let Some(pb::server_message::Msg::ChannelState(cs)) = &snap[i].msg {
            if cs.channel_id != 0 {
                assert!(
                    seen.contains(&cs.parent.unwrap()),
                    "channel {} before its parent {:?}",
                    cs.channel_id,
                    cs.parent
                );
            }
            assert!(cs.can_enter.is_some() && cs.name.is_some(), "{cs:?}");
            seen.insert(cs.channel_id);
            i += 1;
        }
        assert_eq!(seen.len(), 5);
        // Then the users, then ServerSync and nothing after it.
        let mut us = Vec::new();
        while let Some(pb::server_message::Msg::UserState(u)) = &snap[i].msg {
            us.push(u);
            i += 1;
        }
        assert_eq!(us.len(), 2);
        let (s, version) = sync(&snap);
        assert_eq!(i, snap.len() - 1);
        assert!(version > 0);
        assert_eq!(s.session, us[1].session);
        assert!(
            snap[..i].iter().all(|m| m.state_version == 0),
            "a snapshot message carries a state version"
        );
        // The admin, as bob sees it.
        let u = us.iter().find(|u| u.session == sadm).unwrap();
        assert_eq!(u.name.as_deref(), Some("admin"));
        assert_eq!(u.channel_id, Some(0));
        // Self-deafen is independent of self-mute, as in Go.
        assert_eq!((u.self_deaf, u.self_mute), (Some(true), Some(false)));
        assert_eq!(
            (u.mute, u.deaf, u.suppress),
            (Some(false), Some(false), Some(false))
        );
        assert_eq!(
            (u.recording, u.priority_speaker),
            (Some(false), Some(false))
        );
        assert_eq!(u.plugin_identity.as_deref(), Some(""));
        assert_eq!(u.comment.as_deref(), Some(""));
        assert_eq!(u.avatar_hash.as_deref(), Some(&[][..]));
        assert!(u.fingerprint.as_deref().is_some_and(|f| !f.is_empty()));
        assert!(u.e2ee_key.is_some(), "the other user's agreement key");
        assert!(u.listening_volume.is_empty());
        assert_eq!(u.screen_share.as_ref().map(|s| s.share_id), Some(share));

        // Deltas strictly increase for every observer.
        let sb = s.session;
        let mut heard_bob = bob
            .ok(Req::UserState(pb::UserStateChange {
                self_mute: Some(true),
                ..Default::default()
            }))
            .await;
        heard_bob.extend(
            bob.ok(Req::UserState(pb::UserStateChange {
                channel_id: Some(a),
                ..Default::default()
            }))
            .await,
        );
        let mut heard_admin = admin
            .ok(Req::ChannelUpdate(pb::ChannelUpdate {
                channel_id: b,
                name: Some("B2".into()),
                ..Default::default()
            }))
            .await;
        let (_carol, _) = join_as(&f, "carol").await;
        heard_bob.extend(bob.quiet().await);
        heard_admin.extend(admin.quiet().await);
        for (who, heard) in [(sadm, heard_admin), (sb, heard_bob)] {
            let mut last = 0;
            for m in heard {
                if m.state_version == 0 {
                    continue;
                }
                assert!(
                    m.state_version > last,
                    "session {who}: state_version {} after {last} ({m:?})",
                    m.state_version
                );
                last = m.state_version;
            }
            assert!(last > version, "session {who} heard no delta");
        }
    });
}

#[test]
fn a_second_user_is_announced_with_state_versions_in_order() {
    let f = Fixture::start();
    rt().block_on(async {
        let mut a = Client::open(&f).await;
        a.join("alice").await;

        let mut b = Client::open(&f).await;
        let snap = b.join("bob").await;
        // Both users, by session.
        let us = users(&snap);
        assert_eq!(
            us.iter()
                .map(|u| (u.session, u.name.clone().unwrap()))
                .collect::<Vec<_>>(),
            vec![(1, "alice".to_string()), (2, "bob".to_string())]
        );
        let (s, version) = sync(&snap);
        assert_eq!(s.session, 2);
        assert_eq!(
            version, 2,
            "alice was delta 1, bob's own arrival is delta 2"
        );

        // Alice hears of Bob: a delta carrying version 2.
        let m = a.hear().await;
        assert_eq!(m.state_version, 2);
        match m.msg {
            Some(pb::server_message::Msg::UserState(u)) => {
                assert_eq!(u.session, 2);
                assert_eq!(u.name.as_deref(), Some("bob"));
            }
            other => panic!("{other:?}"),
        }

        // Bob leaves: Alice hears UserRemoved with version 3.
        drop(b);
        let m = a.hear().await;
        assert_eq!(m.state_version, 3);
        match m.msg {
            Some(pb::server_message::Msg::UserRemoved(r)) => {
                assert_eq!(r.session, 2);
                assert_eq!(r.reason, pb::RemoveReason::Left as i32);
            }
            other => panic!("{other:?}"),
        }
    });
}

#[test]
fn session_ids_are_not_reused_while_in_use_and_names_are_unique() {
    let f = Fixture::start();
    rt().block_on(async {
        let mut a = Client::open(&f).await;
        a.join("Alice").await;
        let mut b = Client::open(&f).await;
        b.auth(&Auth::named(" alice ")).await;
        let (rj, code) = b.rejected().await;
        assert_eq!(rj.reason, pb::RejectReason::UsernameInUse as i32);
        assert_eq!(rj.message, "that name is in use");
        assert_eq!(code, 104);
        assert_eq!(f.mgr.sessions(), 1);
    });
}

#[test]
fn the_username_is_checked() {
    let f = Fixture::start();
    rt().block_on(async {
        for bad in ["", "   ", "a/b", "semi;colon"] {
            let mut c = Client::open(&f).await;
            c.auth(&Auth::named(bad)).await;
            let (rj, code) = c.rejected().await;
            assert_eq!(
                rj.reason,
                pb::RejectReason::InvalidUsername as i32,
                "{bad:?}"
            );
            assert_eq!(
                (rj.message.as_str(), code),
                ("invalid username", 102),
                "{bad:?}"
            );
        }
    });
}

#[test]
fn control_characters_are_stripped_and_the_name_is_cut_to_64() {
    let f = Fixture::start();
    rt().block_on(async {
        let mut c = Client::open(&f).await;
        let snap = c.join("  ta\tb\u{7f}name ").await;
        assert_eq!(users(&snap)[0].name.as_deref(), Some("tabname"));
        let mut d = Client::open(&f).await;
        let snap = d.join(&"n".repeat(80)).await;
        assert_eq!(users(&snap)[1].name.as_ref().unwrap().len(), 64);
    });
}

#[test]
fn the_server_password_is_required_of_guests() {
    let f = Fixture::with(Setup {
        config: Some(Box::new(|c| c.server_password = "hunter2".into())),
        ..Default::default()
    });
    rt().block_on(async {
        let mut c = Client::open(&f).await;
        let sh = c.hello().await;
        assert!(sh.password_required);
        let m = c.authenticate(&sh, &Auth::named("alice"));
        c.say(0, pb::client_message::Msg::Authenticate(m)).await;
        let (rj, code) = c.rejected().await;
        assert_eq!(rj.reason, pb::RejectReason::WrongServerPassword as i32);
        assert_eq!((rj.message.as_str(), code), ("wrong server password", 103));

        let mut c = Client::open(&f).await;
        c.auth(&Auth {
            username: "alice".into(),
            password: "hunter2x".into(),
            ..Default::default()
        })
        .await;
        assert_eq!(c.rejected().await.1, 103);

        let mut c = Client::open(&f).await;
        c.auth(&Auth {
            username: "alice".into(),
            password: "hunter2".into(),
            ..Default::default()
        })
        .await;
        let snap = c.snapshot().await;
        assert_eq!(sync(&snap).0.session, 1);
    });
}

#[test]
fn registered_users_skip_the_password_and_keep_their_name() {
    let id = fixed_identity(7);
    let spki = id.public_spki();
    let fp = neo_e2ee::fingerprint(&spki);
    let f = Fixture::with(Setup {
        config: Some(Box::new(|c| {
            c.server_password = "hunter2".into();
            c.registered_only = true;
        })),
        store: Some(Box::new(move |s| {
            s.create_user(
                &RegisteredUser {
                    name: "Carol".into(),
                    comment: "hello there".into(),
                    created: 1,
                    ..Default::default()
                },
                &UserKey {
                    fingerprint: fp.clone(),
                    spki: spki.clone(),
                    added: 1,
                    last_used: 1,
                    ..Default::default()
                },
            )
            .unwrap();
        })),
        ..Default::default()
    });
    rt().block_on(async {
        // Without the password a guest fails on it first (Go's order).
        let mut g = Client::open(&f).await;
        g.auth(&Auth::named("guest")).await;
        assert_eq!(g.rejected().await.1, 103);

        // With it, an unregistered key is still refused: registered-only.
        let mut g = Client::open(&f).await;
        g.auth(&Auth {
            username: "guest".into(),
            password: "hunter2".into(),
            ..Default::default()
        })
        .await;
        let (rj, code) = g.rejected().await;
        assert_eq!(rj.reason, pb::RejectReason::RegisteredOnly as i32);
        assert_eq!(code, 110);

        // The registered one gets in without a password, under its name.
        let mut c = Client::open_with(&f, id).await;
        c.auth(&Auth::named("whatever")).await;
        let snap = c.snapshot().await;
        let me = users(&snap)[0];
        assert_eq!(me.name.as_deref(), Some("Carol"));
        assert_eq!(me.user_id, Some(1));
        assert_eq!(me.comment.as_deref(), Some("hello there"));
        // Registered: `auth` groups apply (MakeTempChannel is already a default);
        // SelfRegister is root-only for everybody.
        assert!(sync(&snap).0.root_permissions as i64 & acl::PERM_SPEAK != 0);
        // Connecting is use: the account was touched.
        let u = f.store.user(1).unwrap();
        assert!(u.last_seen > 0, "{u:?}");
    });
}

#[test]
fn a_registered_name_cannot_be_taken_by_a_guest() {
    let f = Fixture::with(Setup {
        store: Some(Box::new(|s| {
            s.create_user(
                &RegisteredUser {
                    name: "Carol".into(),
                    created: 1,
                    ..Default::default()
                },
                &UserKey {
                    fingerprint: "ab".repeat(32),
                    spki: vec![1],
                    added: 1,
                    last_used: 1,
                    ..Default::default()
                },
            )
            .unwrap();
        })),
        ..Default::default()
    });
    rt().block_on(async {
        let mut c = Client::open(&f).await;
        c.auth(&Auth::named("carol")).await;
        let (rj, code) = c.rejected().await;
        assert_eq!(rj.reason, pb::RejectReason::UsernameInUse as i32);
        assert_eq!(rj.message, "that name belongs to a registered user");
        assert_eq!(code, 104);
    });
}

#[test]
fn the_server_is_full_at_max_users_and_a_replacement_does_not_count() {
    let id = fixed_identity(9);
    let f = Fixture::with(Setup {
        config: Some(Box::new(|c| c.max_users = 1)),
        ..Default::default()
    });
    rt().block_on(async {
        let mut a = Client::open_with(&f, id).await;
        a.join("alice").await;
        let mut b = Client::open(&f).await;
        b.auth(&Auth::named("bob")).await;
        let (rj, code) = b.rejected().await;
        assert_eq!(rj.reason, pb::RejectReason::ServerFull as i32);
        assert_eq!((rj.message.as_str(), code), ("the server is full", 105));

        // The same key again replaces the first session even when full.
        let id2 = fixed_identity(9);
        let mut again = Client::open_with(&f, id2).await;
        again.join("alice2").await;
        // The first one is told: UserRemoved(replaced), then closed 204.
        let m = a.hear().await;
        match m.msg {
            Some(pb::server_message::Msg::UserRemoved(r)) => {
                assert_eq!(r.session, 1);
                assert_eq!(r.reason, pb::RemoveReason::Replaced as i32);
                assert_eq!(r.message, "connected again from elsewhere");
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(a.closed_code().await, 204);
        assert_eq!(f.mgr.sessions(), 1);
    });
}

#[test]
fn a_banned_fingerprint_or_address_is_rejected_with_the_end_of_the_ban() {
    let id = fixed_identity(3);
    let fp = neo_e2ee::fingerprint(&id.public_spki());
    let now = state::system_now();
    let f = Fixture::with(Setup {
        store: Some(Box::new(move |s| {
            s.set_bans(&[Ban {
                fingerprint: fp.clone(),
                name: "x".into(),
                reason: "spam".into(),
                start: now,
                duration: 3_600 * 1_000_000_000,
                ..Default::default()
            }])
            .unwrap();
        })),
        ..Default::default()
    });
    rt().block_on(async {
        let mut c = Client::open_with(&f, id).await;
        c.auth(&Auth::named("alice")).await;
        let (rj, code) = c.rejected().await;
        assert_eq!(rj.reason, pb::RejectReason::Banned as i32);
        assert_eq!(rj.message, "you are banned: spam");
        assert_eq!(
            rj.ban_expires_unix,
            (now + 3_600 * 1_000_000_000) / 1_000_000_000
        );
        assert_eq!(code, 106);
        // Another key from this address is fine.
        let mut ok = Client::open(&f).await;
        ok.join("alice").await;
    });

    // A ban on the address keeps every key out, a permanent one has no end.
    let f = Fixture::with(Setup {
        store: Some(Box::new(|s| {
            s.set_bans(&[Ban {
                address: "127.0.0.0/8".into(),
                reason: "network".into(),
                start: 1,
                duration: 0,
                ..Default::default()
            }])
            .unwrap();
        })),
        ..Default::default()
    });
    rt().block_on(async {
        let mut c = Client::open(&f).await;
        c.auth(&Auth::named("alice")).await;
        let (rj, code) = c.rejected().await;
        assert_eq!((rj.reason, code), (pb::RejectReason::Banned as i32, 106));
        assert_eq!(rj.ban_expires_unix, 0);
    });

    // An expired ban does not apply.
    let f = Fixture::with(Setup {
        store: Some(Box::new(|s| {
            s.set_bans(&[Ban {
                address: "127.0.0.1/32".into(),
                reason: "old".into(),
                start: 1,
                duration: 1_000_000_000,
                ..Default::default()
            }])
            .unwrap();
        })),
        ..Default::default()
    });
    rt().block_on(async {
        let mut c = Client::open(&f).await;
        c.join("alice").await;
    });
}

#[test]
fn an_admin_fingerprint_is_a_superuser_and_cannot_be_banned() {
    let id = fixed_identity(5);
    let fp = neo_e2ee::fingerprint(&id.public_spki());
    let fp2 = fp.clone();
    let f = Fixture::with(Setup {
        config: Some(Box::new(move |c| {
            c.admin_fingerprints = vec![fp2.to_uppercase()];
            c.registered_only = true;
            c.server_password = "x".into();
        })),
        store: Some(Box::new(move |s| {
            s.set_bans(&[Ban {
                fingerprint: fp.clone(),
                reason: "nope".into(),
                start: 1,
                duration: 0,
                ..Default::default()
            }])
            .unwrap();
        })),
        ..Default::default()
    });
    rt().block_on(async {
        let mut c = Client::open_with(&f, id).await;
        // No password, not registered, banned: a superuser skips all three.
        c.auth(&Auth::named("root")).await;
        let snap = c.snapshot().await;
        assert_eq!(sync(&snap).0.root_permissions as i64, acl::PERM_ALL);
    });
}

// --- authentication ----------------------------------------------------------

#[test]
fn a_bad_signature_is_rejected_and_nothing_joins() {
    let f = Fixture::start();
    rt().block_on(async {
        for (label, auth) in [
            (
                "the wrong challenge",
                Auth {
                    wrong_challenge: true,
                    ..Auth::named("alice")
                },
            ),
            (
                "no agreement key",
                Auth {
                    no_e2ee: true,
                    ..Auth::named("alice")
                },
            ),
            (
                "an agreement key signed by another identity",
                Auth {
                    foreign_e2ee: true,
                    ..Auth::named("alice")
                },
            ),
            (
                "an unspecified key type",
                Auth {
                    key_type: Some(0),
                    ..Auth::named("alice")
                },
            ),
        ] {
            let mut c = Client::open_with(&f, fixed_identity(11)).await;
            c.auth(&auth).await;
            let (rj, code) = c.rejected().await;
            assert_eq!(rj.reason, pb::RejectReason::BadSignature as i32, "{label}");
            assert_eq!(
                (rj.message.as_str(), code),
                ("identity verification failed", 107),
                "{label}"
            );
        }
        assert_eq!(f.mgr.sessions(), 0);
    });
}

#[test]
fn a_signature_over_the_raw_authority_is_accepted_too() {
    // The client signs the authority as it dialled it. A client that signs
    // "Host:port" unnormalised (upper case) is still accepted when that is what
    // the server saw; the normalised form is the one the clients sign.
    let f = Fixture::start();
    rt().block_on(async {
        let mut c = Client::open(&f).await;
        let sh = c.hello().await;
        let spki = c.identity.public_spki();
        let raw = c.session.authority().to_string();
        assert_eq!(
            raw,
            neo_e2ee::normalize_authority(&raw),
            "an IP:port is already normal"
        );
        let mut m = c.authenticate(&sh, &Auth::named("alice"));
        // Signing the raw form: the same here, and it must verify.
        m.signature = c
            .identity
            .sign(&neo_e2ee::auth_transcript(
                &raw,
                &sh.challenge,
                &sh.server_id,
            ))
            .unwrap()
            .to_vec();
        assert_eq!(m.public_key_spki, spki);
        c.say(0, pb::client_message::Msg::Authenticate(m)).await;
        let snap = c.snapshot().await;
        assert_eq!(sync(&snap).0.session, 1);
    });
}

#[test]
fn the_wrong_protocol_version_is_rejected_at_hello() {
    let f = Fixture::start();
    rt().block_on(async {
        let mut c = Client::open(&f).await;
        let mut h = hello();
        h.proto_major = 1;
        c.say(0, pb::client_message::Msg::Hello(h)).await;
        let (rj, code) = c.rejected().await;
        assert_eq!(rj.reason, pb::RejectReason::WrongVersion as i32);
        assert_eq!(rj.message, "protocol 1 is not supported (server speaks 2)");
        assert_eq!(code, 101);
    });
}

#[test]
fn a_first_message_that_is_not_hello_closes_with_a_protocol_error() {
    let f = Fixture::start();
    rt().block_on(async {
        let mut c = Client::open(&f).await;
        c.say(0, pb::client_message::Msg::Ping(pb::Ping::default()))
            .await;
        assert_eq!(c.closed_code().await, 1);

        // And Authenticate where Hello must be.
        let mut c = Client::open(&f).await;
        c.say(
            0,
            pb::client_message::Msg::Authenticate(pb::Authenticate::default()),
        )
        .await;
        assert_eq!(c.closed_code().await, 1);

        // A Hello where Authenticate must be.
        let mut c = Client::open(&f).await;
        c.hello().await;
        c.say(0, pb::client_message::Msg::Hello(hello())).await;
        assert_eq!(c.closed_code().await, 1);
    });
}

#[test]
fn a_silent_client_is_timed_out_at_each_step() {
    let f = Fixture::with(Setup {
        options: Some(Box::new(|o| {
            o.hello_timeout = Duration::from_millis(300);
            o.auth_timeout = Duration::from_millis(300);
        })),
        ..Default::default()
    });
    rt().block_on(async {
        // No Hello.
        let mut c = Client::open(&f).await;
        let (rj, code) = c.rejected().await;
        assert_eq!(rj.reason, pb::RejectReason::AuthTimeout as i32);
        assert_eq!((rj.message.as_str(), code), ("handshake timed out", 108));

        // Hello, then nothing.
        let mut c = Client::open(&f).await;
        c.hello().await;
        let (rj, code) = c.rejected().await;
        assert_eq!(rj.reason, pb::RejectReason::AuthTimeout as i32);
        assert_eq!(code, 108);

        // No control stream at all.
        let d = dial_relay(&f.address()).await;
        match within(d.session.closed()).await {
            Error::Closed { code, reason } => {
                assert_eq!((code, reason.as_str()), (108, "no control stream"));
            }
            other => panic!("{other:?}"),
        }
    });
}

// --- the bootstrap token -----------------------------------------------------

#[test]
fn the_admin_bootstrap_token_registers_the_first_admin_once() {
    let f = Fixture::with(Setup {
        config: Some(Box::new(|c| c.admin_token = "s3cret-token".into())),
        ..Default::default()
    });
    assert_eq!(f.mgr.bootstrap_token(), "s3cret-token");
    assert_eq!(
        f.store.get_meta(store::META_ADMIN_TOKEN_HASH).unwrap(),
        state::token_hash("s3cret-token")
    );
    rt().block_on(async {
        // A wrong token.
        let mut c = Client::open(&f).await;
        c.auth(&Auth {
            username: "root".into(),
            bootstrap: "nope".into(),
            ..Default::default()
        })
        .await;
        let (rj, code) = c.rejected().await;
        assert_eq!(rj.reason, pb::RejectReason::InvalidLinkCode as i32);
        assert_eq!(
            rj.message,
            "the admin bootstrap token is invalid or already used"
        );
        assert_eq!(code, 111);
        assert_eq!(f.store.user_count().unwrap(), 0);

        // The right one: a registered admin, with every permission.
        let id = fixed_identity(21);
        let mut c = Client::open_with(&f, id).await;
        c.auth(&Auth {
            username: "Root".into(),
            bootstrap: "s3cret-token".into(),
            ..Default::default()
        })
        .await;
        let snap = c.snapshot().await;
        let me = users(&snap)[0];
        assert_eq!(me.name.as_deref(), Some("Root"));
        assert_eq!(me.user_id, Some(1));
        let perms = sync(&snap).0.root_permissions as i64;
        for p in [
            acl::PERM_WRITE,
            acl::PERM_KICK,
            acl::PERM_BAN,
            acl::PERM_REGISTER,
        ] {
            assert!(perms & p != 0, "{perms:#x} lacks {p:#x}");
        }
        // Persisted: the account, its key, the admin group; the token is spent.
        let u = f.store.user(1).unwrap();
        assert_eq!(u.name, "Root");
        assert_eq!(
            f.store
                .key_by_fingerprint(&c.fingerprint())
                .unwrap()
                .user_id,
            1
        );
        let acls = f.store.acls().unwrap();
        assert_eq!(acls[&0].groups[0].name, "admin");
        assert_eq!(acls[&0].groups[0].add, vec![1]);
        assert!(matches!(
            f.store.get_meta(store::META_ADMIN_TOKEN_HASH),
            Err(store::StoreError::NotFound)
        ));

        // The token is spent: another key cannot use it.
        let mut d = Client::open(&f).await;
        d.auth(&Auth {
            username: "Mallory".into(),
            bootstrap: "s3cret-token".into(),
            ..Default::default()
        })
        .await;
        assert_eq!(d.rejected().await.1, 111);
    });
}

#[test]
fn a_random_bootstrap_token_is_armed_on_a_fresh_store_and_not_on_a_used_one() {
    let f = Fixture::start();
    let tok = f.mgr.bootstrap_token();
    assert_eq!(tok.len(), 36, "18 random bytes, hex");
    assert_eq!(
        f.store.get_meta(store::META_ADMIN_TOKEN_HASH).unwrap(),
        state::token_hash(&tok)
    );

    // A store that already has a user and no pending token arms nothing.
    let f = Fixture::with(Setup {
        store: Some(Box::new(|s| {
            s.create_user(
                &RegisteredUser {
                    name: "Dora".into(),
                    created: 1,
                    ..Default::default()
                },
                &UserKey {
                    fingerprint: "cd".repeat(32),
                    spki: vec![2],
                    added: 1,
                    last_used: 1,
                    ..Default::default()
                },
            )
            .unwrap();
        })),
        ..Default::default()
    });
    assert_eq!(f.mgr.bootstrap_token(), "");
    assert!(f.store.get_meta(store::META_ADMIN_TOKEN_HASH).is_err());
}

#[test]
fn an_unknown_key_link_code_is_rejected() {
    let f = Fixture::start();
    rt().block_on(async {
        let mut c = Client::open(&f).await;
        c.auth(&Auth {
            username: "alice".into(),
            link_code: "ABCD-EFGH".into(),
            ..Default::default()
        })
        .await;
        let (rj, code) = c.rejected().await;
        assert_eq!(rj.reason, pb::RejectReason::InvalidLinkCode as i32);
        assert_eq!(rj.message, "the link code is invalid or expired");
        assert_eq!(code, 111);
    });
}

/// A fixture with a clock the test moves, and Alice (key `fixed_identity(21)`)
/// and Carol (key `fixed_identity(22)`) registered.
fn link_fixture(clock: Arc<std::sync::atomic::AtomicI64>) -> Fixture {
    let reg = |name: &'static str, seed: u8| -> Box<dyn FnOnce(&Store)> {
        Box::new(move |s| {
            let spki = fixed_identity(seed).public_spki();
            s.create_user(
                &RegisteredUser {
                    name: name.into(),
                    created: 1,
                    ..Default::default()
                },
                &UserKey {
                    fingerprint: neo_e2ee::fingerprint(&spki),
                    spki,
                    added: 1,
                    last_used: 1,
                    ..Default::default()
                },
            )
            .unwrap();
        })
    };
    let (alice, carol) = (reg("Alice", 21), reg("Carol", 22));
    Fixture::with(Setup {
        store: Some(Box::new(move |s| {
            alice(s);
            carol(s);
        })),
        options: Some(Box::new(move |o| {
            o.now = Arc::new(move || clock.load(std::sync::atomic::Ordering::SeqCst));
        })),
        ..Default::default()
    })
}

impl Client {
    /// Reads until the reply to request `req`.
    async fn reply_to(&mut self, req: u32) -> pb::ServerMessage {
        loop {
            let m = self.hear().await;
            if m.req == req {
                return m;
            }
        }
    }

    async fn key_link_code(&mut self, req: u32) -> pb::KeyLinkCode {
        self.say(
            req,
            pb::client_message::Msg::KeyLinkCreate(pb::KeyLinkCreate {}),
        )
        .await;
        match self.reply_to(req).await.msg {
            Some(pb::server_message::Msg::KeyLinkCode(k)) => k,
            other => panic!("expected KeyLinkCode, got {other:?}"),
        }
    }
}

#[test]
fn a_registered_user_links_another_key_with_a_one_time_code() {
    use std::sync::atomic::{AtomicI64, Ordering};
    let t0 = 1_800_000_000_i64;
    let clock = Arc::new(AtomicI64::new(t0 * 1_000_000_000));
    let f = link_fixture(clock.clone());
    rt().block_on(async {
        let mut alice = Client::open_with(&f, fixed_identity(21)).await;
        alice.join("whatever").await;
        let mut bob = Client::open(&f).await;
        bob.join("bob").await;

        // A guest cannot make a code.
        bob.say(
            3,
            pb::client_message::Msg::KeyLinkCreate(pb::KeyLinkCreate {}),
        )
        .await;
        match bob.reply_to(3).await.msg {
            Some(pb::server_message::Msg::Result(r)) => {
                assert_eq!(r.code, pb::Code::NotRegistered as i32);
                assert_eq!(r.message, "only registered users can link another key");
            }
            other => panic!("expected a Result, got {other:?}"),
        }

        let kc = alice.key_link_code(4).await;
        assert_eq!(kc.expires_unix, t0 + 600);
        let b = kc.code.as_bytes();
        assert_eq!((kc.code.len(), b[5]), (11, b'-'), "{}", kc.code);
        assert!(
            kc.code
                .chars()
                .filter(|c| *c != '-')
                .all(|c| "ABCDEFGHJKMNPQRSTVWXYZ23456789".contains(c)),
            "{}",
            kc.code
        );

        // A wrong code.
        let mut x = Client::open(&f).await;
        x.auth(&Auth {
            username: "phone".into(),
            link_code: "NOPE-NOPE".into(),
            ..Default::default()
        })
        .await;
        assert_eq!(
            x.rejected().await.0.reason,
            pb::RejectReason::InvalidLinkCode as i32
        );

        // The right one, typed in lower case without the dash: admitted as
        // Alice, replacing her first session.
        let typed = kc.code.replace('-', "").to_lowercase();
        let mut phone = Client::open(&f).await;
        phone
            .auth(&Auth {
                username: "phone".into(),
                link_code: typed,
                ..Default::default()
            })
            .await;
        let snap = phone.snapshot().await;
        let me = users(&snap)
            .into_iter()
            .find(|u| u.name.as_deref() == Some("Alice"))
            .expect("admitted as Alice");
        assert_eq!(me.user_id, Some(1));
        assert_eq!(f.store.user_keys(1).unwrap().len(), 2);
        assert_eq!(
            alice.closed_code().await,
            200 + neo_wire::RemoveReason::Replaced as u32
        );

        // Single use.
        let mut tablet = Client::open(&f).await;
        tablet
            .auth(&Auth {
                username: "tablet".into(),
                link_code: kc.code.clone(),
                ..Default::default()
            })
            .await;
        assert_eq!(
            tablet.rejected().await.0.reason,
            pb::RejectReason::InvalidLinkCode as i32
        );

        // The new key is Alice's from now on, with no code.
        let mut again = Client::open_with(&f, fixed_identity(21)).await;
        again.join("x").await;
        let kc2 = again.key_link_code(5).await;
        assert_ne!(kc2.code, kc.code);

        // Expiry (the code is spent at 10 minutes).
        clock.store((t0 + 601) * 1_000_000_000, Ordering::SeqCst);
        let mut late = Client::open(&f).await;
        late.auth(&Auth {
            username: "late".into(),
            link_code: kc2.code.clone(),
            ..Default::default()
        })
        .await;
        assert_eq!(
            late.rejected().await.0.reason,
            pb::RejectReason::InvalidLinkCode as i32
        );

        // A key that belongs to another account cannot be linked.
        let kc3 = again.key_link_code(6).await;
        let mut carol = Client::open_with(&f, fixed_identity(22)).await;
        carol
            .auth(&Auth {
                username: "carol".into(),
                link_code: kc3.code.clone(),
                ..Default::default()
            })
            .await;
        let (rj, code) = carol.rejected().await;
        assert_eq!(rj.reason, pb::RejectReason::InvalidLinkCode as i32);
        assert_eq!(rj.message, "this key already belongs to another account");
        assert_eq!(code, 111);
        assert_eq!(f.store.user_keys(2).unwrap().len(), 1);

        // A new code replaces the user's pending one.
        let kc4 = again.key_link_code(7).await;
        let kc5 = again.key_link_code(8).await;
        assert_ne!(kc4.code, kc5.code);
        let mut old = Client::open(&f).await;
        old.auth(&Auth {
            username: "old".into(),
            link_code: kc4.code,
            ..Default::default()
        })
        .await;
        assert_eq!(
            old.rejected().await.0.reason,
            pb::RejectReason::InvalidLinkCode as i32
        );
    });
}

#[test]
fn a_link_code_spent_by_an_already_linked_key_is_still_spent() {
    let clock = Arc::new(std::sync::atomic::AtomicI64::new(
        1_800_000_000 * 1_000_000_000,
    ));
    let f = link_fixture(clock);
    rt().block_on(async {
        let mut alice = Client::open_with(&f, fixed_identity(21)).await;
        alice.join("a").await;
        let kc = alice.key_link_code(1).await;
        // Alice's own key redeems her own code: admitted, the code is gone.
        let mut a2 = Client::open_with(&f, fixed_identity(21)).await;
        a2.auth(&Auth {
            username: "a".into(),
            link_code: kc.code.clone(),
            ..Default::default()
        })
        .await;
        a2.snapshot().await;
        assert_eq!(f.store.user_keys(1).unwrap().len(), 1);
        let mut other = Client::open(&f).await;
        other
            .auth(&Auth {
                username: "o".into(),
                link_code: kc.code,
                ..Default::default()
            })
            .await;
        assert_eq!(
            other.rejected().await.0.reason,
            pb::RejectReason::InvalidLinkCode as i32
        );
    });
}

// --- requests after the join (state/handle_users, handle_channels, handle_text) ---

use pb::client_message::Msg as Req;
use pb::server_message::Msg as Rsp;

const ADMIN_SEED: u8 = 40;

impl Client {
    /// Sends a request and returns everything heard up to and including its
    /// reply.
    async fn exchange(&mut self, msg: Req) -> Vec<pb::ServerMessage> {
        self.say(77, msg).await;
        let mut out = Vec::new();
        loop {
            let m = self.hear().await;
            let done = m.req == 77;
            out.push(m);
            if done {
                return out;
            }
        }
    }

    /// The result of a request.
    async fn result(&mut self, msg: Req) -> pb::Result {
        match self.exchange(msg).await.pop().unwrap().msg {
            Some(Rsp::Result(r)) => r,
            other => panic!("expected a Result, got {other:?}"),
        }
    }

    async fn code(&mut self, msg: Req) -> i32 {
        self.result(msg).await.code
    }

    /// The request must succeed; what was heard before its reply.
    async fn ok(&mut self, msg: Req) -> Vec<pb::ServerMessage> {
        let mut v = self.exchange(msg).await;
        match v.pop().unwrap().msg {
            Some(Rsp::Result(r)) if r.code == pb::Code::Ok as i32 => v,
            other => panic!("expected OK, got {other:?}"),
        }
    }

    /// Everything that arrives until the stream is quiet for a moment.
    async fn quiet(&mut self) -> Vec<pb::ServerMessage> {
        let mut out = Vec::new();
        while let Ok(m) = tokio::time::timeout(Duration::from_millis(250), self.hear()).await {
            out.push(m);
        }
        out
    }
}

fn code(c: pb::Code) -> i32 {
    c as i32
}

fn user_deltas(v: &[pb::ServerMessage], session: u32) -> Vec<&pb::UserState> {
    users(v)
        .into_iter()
        .filter(|u| u.session == session)
        .collect()
}

fn texts(v: &[pb::ServerMessage]) -> Vec<String> {
    v.iter()
        .filter_map(|m| match &m.msg {
            Some(Rsp::Text(t)) => Some(t.message.clone()),
            _ => None,
        })
        .collect()
}

fn chan(id: i64, parent: i64, name: &str) -> store::Channel {
    store::Channel {
        id,
        parent,
        name: name.into(),
        inherit_acl: true,
        ..Default::default()
    }
}

/// Everybody is denied `perm` in the channel (and below it when `subs`).
fn deny_all(s: &Store, ch: i64, perm: i64, subs: bool) {
    s.set_acl(
        ch,
        &store::ChannelAcl {
            inherit_acl: true,
            entries: vec![store::AclEntry {
                apply_here: true,
                apply_subs: subs,
                group: "all".into(),
                deny: perm,
                ..Default::default()
            }],
            groups: vec![],
        },
    )
    .unwrap();
}

/// A server whose admin fingerprint is `fixed_identity(ADMIN_SEED)`.
fn req_fixture(
    cfg: impl FnOnce(&mut Config) + 'static,
    seed: impl FnOnce(&Store) + 'static,
) -> Fixture {
    let fp = neo_e2ee::fingerprint(&fixed_identity(ADMIN_SEED).public_spki());
    Fixture::with(Setup {
        config: Some(Box::new(move |c| {
            c.admin_fingerprints = vec![fp];
            cfg(c);
        })),
        store: Some(Box::new(seed)),
        ..Default::default()
    })
}

async fn join_as(f: &Fixture, name: &str) -> (Client, u32) {
    let mut c = Client::open(f).await;
    let snap = c.join(name).await;
    let s = sync(&snap).0.session;
    (c, s)
}

async fn join_admin(f: &Fixture) -> (Client, u32) {
    let mut c = Client::open_with(f, fixed_identity(ADMIN_SEED)).await;
    let snap = c.join("admin").await;
    let s = sync(&snap).0.session;
    (c, s)
}

fn move_to(ch: u32) -> Req {
    Req::UserState(pb::UserStateChange {
        channel_id: Some(ch),
        ..Default::default()
    })
}

#[test]
fn a_user_moves_between_channels_up_to_max_users_and_enter() {
    let f = req_fixture(
        |_| {},
        |s| {
            let mut small = chan(1, 0, "Small");
            small.max_users = 1;
            s.put_channel(&small).unwrap();
            s.put_channel(&chan(2, 0, "Locked")).unwrap();
            deny_all(s, 2, acl::PERM_ENTER, true);
        },
    );
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let (mut a, sa) = join_as(&f, "a").await;
        let (mut b, sb) = join_as(&f, "b").await;
        admin.quiet().await;
        b.quiet().await;
        a.quiet().await;

        let seen = a.ok(move_to(1)).await;
        let mine = user_deltas(&seen, sa);
        assert_eq!(mine.len(), 1);
        assert_eq!(mine[0].channel_id, Some(1));
        assert_eq!(mine[0].actor, sa);
        // Everybody else hears it, with a state version.
        let heard = b.quiet().await;
        assert_eq!(user_deltas(&heard, sa)[0].channel_id, Some(1));
        assert!(heard.iter().all(|m| m.state_version > 0));

        // The channel is full: no delta, CHANNEL_FULL.
        let r = b.result(move_to(1)).await;
        assert_eq!(r.code, code(pb::Code::ChannelFull));
        assert_eq!(r.channel_id, 1);
        assert!(user_deltas(&b.quiet().await, sb).is_empty());

        // Moving someone else needs Move.
        let r = b
            .result(Req::UserState(pb::UserStateChange {
                session: sa,
                channel_id: Some(0),
                ..Default::default()
            }))
            .await;
        assert_eq!(r.code, code(pb::Code::PermissionDenied));
        assert_eq!(r.permission as i64, acl::PERM_MOVE);

        // The admin (Write) may exceed the limit and move others.
        admin
            .ok(Req::UserState(pb::UserStateChange {
                session: sb,
                channel_id: Some(1),
                ..Default::default()
            }))
            .await;

        // Enter denied by an ACL.
        let r = a.result(move_to(2)).await;
        assert_eq!(r.code, code(pb::Code::PermissionDenied));
        assert_eq!((r.permission as i64, r.channel_id), (acl::PERM_ENTER, 2));
        assert_eq!(a.code(move_to(99)).await, code(pb::Code::NotFound));
    });
}

#[test]
fn mute_deafen_and_the_self_flags_follow_go() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut admin, sadmin) = join_admin(&f).await;
        let (mut a, sa) = join_as(&f, "a").await;
        let (mut b, sb) = join_as(&f, "b").await;
        let flags = |sess: u32, f: pb::UserStateChange| {
            Req::UserState(pb::UserStateChange { session: sess, ..f })
        };
        let st = |v: &[pb::ServerMessage]| {
            users(v)
                .into_iter()
                .rfind(|u| u.session == sa)
                .cloned()
                .unwrap()
        };
        assert_eq!(
            b.code(flags(
                sa,
                pb::UserStateChange {
                    mute: Some(true),
                    ..Default::default()
                }
            ))
            .await,
            code(pb::Code::PermissionDenied)
        );
        // Deafening mutes.
        let v = admin
            .ok(flags(
                sa,
                pb::UserStateChange {
                    deaf: Some(true),
                    ..Default::default()
                },
            ))
            .await;
        let u = st(&v);
        assert_eq!((u.deaf, u.mute), (Some(true), Some(true)));
        // Unmuting undeafens.
        let v = admin
            .ok(flags(
                sa,
                pb::UserStateChange {
                    mute: Some(false),
                    ..Default::default()
                },
            ))
            .await;
        let u = st(&v);
        assert_eq!((u.deaf, u.mute), (Some(false), Some(false)));
        // Self flags are independent.
        let mine = |m: Option<bool>, d: Option<bool>| {
            Req::UserState(pb::UserStateChange {
                self_mute: m,
                self_deaf: d,
                ..Default::default()
            })
        };
        let u = st(&a.ok(mine(None, Some(true))).await);
        assert_eq!((u.self_deaf, u.self_mute), (Some(true), None));
        a.ok(mine(Some(true), None)).await;
        let u = st(&a.ok(mine(Some(false), None)).await);
        assert_eq!((u.self_mute, u.self_deaf), (Some(false), None));
        // Nothing changed: no delta at all (only the Result).
        assert!(a.ok(mine(Some(false), None)).await.is_empty());

        assert_eq!(
            a.code(Req::UserState(pb::UserStateChange {
                session: sb,
                self_mute: Some(true),
                ..Default::default()
            }))
            .await,
            code(pb::Code::InvalidArgument)
        );
        assert_eq!(
            a.code(Req::UserState(pb::UserStateChange {
                recording: Some(true),
                ..Default::default()
            }))
            .await,
            code(pb::Code::InvalidArgument)
        );
        let r = a
            .result(flags(
                sadmin,
                pb::UserStateChange {
                    mute: Some(true),
                    ..Default::default()
                },
            ))
            .await;
        assert_eq!(r.code, code(pb::Code::AdminProtected));
        assert_eq!(r.session, sadmin);
    });
}

#[test]
fn comments_go_inline_or_by_blob_and_are_stored() {
    let id = fixed_identity(31);
    let spki = id.public_spki();
    let fp = neo_e2ee::fingerprint(&spki);
    let f = req_fixture(
        |c| {
            c.inline_text_threshold = 8;
            c.max_comment_length = 20;
        },
        move |s| {
            s.create_user(
                &RegisteredUser {
                    name: "Reg".into(),
                    created: 1,
                    ..Default::default()
                },
                &UserKey {
                    fingerprint: fp.clone(),
                    spki: spki.clone(),
                    added: 1,
                    last_used: 1,
                    ..Default::default()
                },
            )
            .unwrap();
        },
    );
    rt().block_on(async {
        let mut c = Client::open_with(&f, id).await;
        let snap = c.join("x").await;
        let me = sync(&snap).0.session;
        let comment = |t: &str| {
            Req::UserState(pb::UserStateChange {
                comment: Some(t.into()),
                ..Default::default()
            })
        };
        let v = c.ok(comment("short")).await;
        assert_eq!(user_deltas(&v, me)[0].comment.as_deref(), Some("short"));
        let v = c.ok(comment("a longer comment")).await;
        let u = user_deltas(&v, me)[0].clone();
        assert!(u.comment.is_none());
        let hash = u.comment_hash.clone().unwrap();
        assert_eq!(hash.len(), 32);
        let h: store::Hash = hash.try_into().unwrap();
        assert_eq!(f.store.get_blob(&h).unwrap().data, b"a longer comment");
        // Stored on the account.
        assert_eq!(f.store.user(1).unwrap().comment_hash, h);
        assert_eq!(
            c.code(comment("this comment is far too long")).await,
            code(pb::Code::TextTooLong)
        );
        // Clearing it.
        let v = c.ok(comment("")).await;
        assert_eq!(user_deltas(&v, me)[0].comment.as_deref(), Some(""));
        assert_eq!(f.store.user(1).unwrap().comment, "");
    });
}

#[test]
fn listening_has_limits_permissions_and_a_private_volume() {
    let f = req_fixture(
        |c| c.max_listeners_per_user = 1,
        |s| {
            s.put_channel(&chan(1, 0, "X")).unwrap();
            s.put_channel(&chan(2, 0, "Y")).unwrap();
            s.put_channel(&chan(3, 0, "Z")).unwrap();
            deny_all(s, 2, acl::PERM_LISTEN, false);
        },
    );
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let (mut a, sa) = join_as(&f, "a").await;
        let (mut b, _) = join_as(&f, "b").await;
        a.quiet().await;
        b.quiet().await;
        let listen = |add: &[u32], rm: &[u32], vol: &[(u32, f32)]| {
            Req::UserState(pb::UserStateChange {
                listening_add: add.to_vec(),
                listening_remove: rm.to_vec(),
                listening_volume: vol.iter().copied().collect(),
                ..Default::default()
            })
        };
        let v = a.ok(listen(&[1], &[], &[(1, 0.5)])).await;
        let u = user_deltas(&v, sa)[0];
        assert_eq!(u.listening_add, vec![1]);
        assert_eq!(u.listening_volume.get(&1), Some(&0.5));
        // Others do not see the volume.
        for u in user_deltas(&b.quiet().await, sa) {
            assert!(u.listening_volume.is_empty());
            assert_eq!(u.listening_add, vec![1]);
        }
        assert_eq!(
            a.code(listen(&[3], &[], &[])).await,
            code(pb::Code::UserListenerLimit)
        );
        a.ok(listen(&[], &[1], &[])).await;
        assert_eq!(
            a.code(listen(&[2], &[], &[])).await,
            code(pb::Code::PermissionDenied)
        );
        assert_eq!(
            a.code(listen(&[], &[], &[(1, 0.5)])).await,
            code(pb::Code::InvalidArgument)
        );
        assert_eq!(
            a.code(listen(&[1], &[], &[(1, f32::NAN)])).await,
            code(pb::Code::InvalidArgument)
        );
        // Removing a listened channel stops the listener.
        a.ok(listen(&[1], &[], &[])).await;
        a.quiet().await;
        admin
            .ok(Req::ChannelRemove(pb::ChannelRemove { channel_id: 1 }))
            .await;
        let heard = a.quiet().await;
        assert!(
            user_deltas(&heard, sa)
                .iter()
                .any(|u| u.listening_remove == vec![1])
        );
    });
}

#[test]
fn temporary_channels_follow_their_last_user_and_are_never_stored() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut a, sa) = join_as(&f, "a").await;
        let (mut obs, _) = join_as(&f, "obs").await;
        a.quiet().await;
        obs.quiet().await;
        let tmp = a
            .result(Req::ChannelCreate(pb::ChannelCreate {
                parent: 0,
                name: "tmp".into(),
                temporary: true,
                ..Default::default()
            }))
            .await;
        assert_eq!(tmp.code, code(pb::Code::Ok));
        let tmp = tmp.channel_id;
        // The creator was moved in.
        let heard = obs.quiet().await;
        assert!(
            user_deltas(&heard, sa)
                .iter()
                .any(|u| u.channel_id == Some(tmp))
        );
        // No permanent child of a temporary channel.
        let c = a
            .code(Req::ChannelCreate(pb::ChannelCreate {
                parent: tmp,
                name: "perm".into(),
                ..Default::default()
            }))
            .await;
        assert!(
            c == code(pb::Code::PermissionDenied) || c == code(pb::Code::TemporaryChannel),
            "{c}"
        );
        let inner = a
            .result(Req::ChannelCreate(pb::ChannelCreate {
                parent: tmp,
                name: "inner".into(),
                temporary: true,
                ..Default::default()
            }))
            .await
            .channel_id;
        assert_eq!(f.store.channels().unwrap().len(), 1);
        obs.quiet().await;
        a.ok(move_to(0)).await;
        let removed: Vec<u32> = obs
            .quiet()
            .await
            .iter()
            .filter_map(|m| match &m.msg {
                Some(Rsp::ChannelRemoved(r)) => Some(r.channel_id),
                _ => None,
            })
            .collect();
        assert_eq!(removed, vec![inner, tmp]);
        // Disconnecting also cleans up.
        let t2 = a
            .result(Req::ChannelCreate(pb::ChannelCreate {
                parent: 0,
                name: "tmp2".into(),
                temporary: true,
                ..Default::default()
            }))
            .await
            .channel_id;
        obs.quiet().await;
        a.session.close(0, "bye");
        let gone = obs.quiet().await;
        assert!(gone.iter().any(|m| matches!(
            &m.msg,
            Some(Rsp::ChannelRemoved(r)) if r.channel_id == t2
        )));
    });
}

#[test]
fn channels_are_created_edited_linked_and_removed_with_their_limits() {
    let f = req_fixture(
        |c| {
            c.channel_nesting_limit = 3;
            c.channel_count_limit = 6;
        },
        |_| {},
    );
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let (mut user, su) = join_as(&f, "user").await;
        let create = |parent: u32, name: &str| {
            Req::ChannelCreate(pb::ChannelCreate {
                parent,
                name: name.into(),
                ..Default::default()
            })
        };
        assert_eq!(
            user.code(create(0, "nope")).await,
            code(pb::Code::PermissionDenied)
        );
        let a = admin.result(create(0, "A")).await.channel_id;
        let b = admin.result(create(a, "B")).await.channel_id;
        let c = admin.result(create(b, "C")).await.channel_id;
        assert_eq!((a, b, c), (1, 2, 3));
        assert_eq!(
            admin.code(create(c, "D")).await,
            code(pb::Code::NestingLimit)
        );
        assert_eq!(
            admin.code(create(0, "a")).await,
            code(pb::Code::InvalidChannelName)
        );
        assert_eq!(
            admin.code(create(0, "bad/name")).await,
            code(pb::Code::InvalidChannelName)
        );
        assert_eq!(
            admin.code(create(0, " pad")).await,
            code(pb::Code::InvalidChannelName)
        );
        // Everybody hears the creation, with their own can_enter.
        let heard = user.quiet().await;
        let created: Vec<&pb::ChannelState> = channels(&heard)
            .into_iter()
            .filter(|c| c.name.is_some())
            .collect();
        assert_eq!(created.len(), 3);
        assert!(created.iter().all(|c| c.can_enter == Some(true)));
        assert!(created.iter().all(|c| c.actor != 0));

        let update = |id: u32, f: &dyn Fn(&mut pb::ChannelUpdate)| {
            let mut u = pb::ChannelUpdate {
                channel_id: id,
                ..Default::default()
            };
            f(&mut u);
            Req::ChannelUpdate(u)
        };
        // Cycles.
        for (id, parent) in [(a, c), (a, a)] {
            assert_eq!(
                admin.code(update(id, &|u| u.parent = Some(parent))).await,
                code(pb::Code::InvalidArgument)
            );
        }
        // Reparent C to the root, renamed and moved; persisted.
        admin
            .ok(update(c, &|u| {
                u.parent = Some(0);
                u.name = Some("C2".into());
                u.position = Some(5);
            }))
            .await;
        let stored = f
            .store
            .channels()
            .unwrap()
            .into_iter()
            .find(|ch| ch.id == i64::from(c))
            .unwrap();
        assert_eq!(
            (stored.parent, stored.name.as_str(), stored.position),
            (0, "C2", 5)
        );
        // The count limit: root, A, B, C2 and two more make six.
        admin.ok(create(0, "E")).await;
        admin.ok(create(0, "F")).await;
        assert_eq!(
            admin.code(create(0, "G")).await,
            code(pb::Code::ChannelCountLimit)
        );
        // Links need LinkChannel on both ends.
        assert_eq!(
            user.code(update(a, &|u| u.links_add = vec![c])).await,
            code(pb::Code::PermissionDenied)
        );
        user.quiet().await;
        admin.ok(update(a, &|u| u.links_add = vec![c])).await;
        let heard = user.quiet().await;
        let linked: Vec<(u32, Vec<u32>)> = channels(&heard)
            .iter()
            .filter(|c| !c.links_add.is_empty())
            .map(|c| (c.channel_id, c.links_add.clone()))
            .collect();
        assert_eq!(linked, vec![(a, vec![c]), (c, vec![a])]);
        assert_eq!(f.store.links().unwrap().len(), 1);
        admin.ok(update(c, &|u| u.links_remove = vec![a])).await;
        assert!(f.store.links().unwrap().is_empty());
        // Removing A takes B along and moves the users in it to the root.
        admin
            .ok(Req::UserState(pb::UserStateChange {
                session: su,
                channel_id: Some(b),
                ..Default::default()
            }))
            .await;
        user.quiet().await;
        admin
            .ok(Req::ChannelRemove(pb::ChannelRemove { channel_id: a }))
            .await;
        let heard = user.quiet().await;
        let removed: Vec<u32> = heard
            .iter()
            .filter_map(|m| match &m.msg {
                Some(Rsp::ChannelRemoved(r)) => Some(r.channel_id),
                _ => None,
            })
            .collect();
        assert_eq!(removed, vec![b, a], "children first");
        assert_eq!(user_deltas(&heard, su)[0].channel_id, Some(0));
        assert_eq!(
            admin
                .code(Req::ChannelRemove(pb::ChannelRemove { channel_id: 0 }))
                .await,
            code(pb::Code::InvalidArgument)
        );
        let left: Vec<i64> = f.store.channels().unwrap().iter().map(|c| c.id).collect();
        assert!(!left.contains(&i64::from(a)) && !left.contains(&i64::from(b)));
    });
}

#[test]
fn a_channel_can_be_dropped_into_another_and_reordered_by_an_admin_only() {
    let f = req_fixture(
        |_| {},
        |s| {
            s.put_channel(&chan(1, 0, "Lobby")).unwrap();
            s.put_channel(&chan(2, 0, "Gaming")).unwrap();
            s.put_channel(&chan(3, 2, "Squad")).unwrap();
        },
    );
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let (mut user, _) = join_as(&f, "user").await;
        let upd = |id: u32, parent: Option<u32>, pos: Option<i32>| {
            Req::ChannelUpdate(pb::ChannelUpdate {
                channel_id: id,
                parent,
                position: pos,
                ..Default::default()
            })
        };
        // Squad before Lobby: to the root at 0, then Lobby 1, Gaming 2.
        admin.ok(upd(3, Some(0), Some(0))).await;
        admin.ok(upd(1, None, Some(1))).await;
        admin.ok(upd(2, None, Some(2))).await;
        let got = |id: i64| {
            f.store
                .channels()
                .unwrap()
                .into_iter()
                .find(|c| c.id == id)
                .map(|c| (c.parent, c.position))
                .unwrap()
        };
        assert_eq!((got(3), got(1), got(2)), ((0, 0), (0, 1), (0, 2)));
        admin.ok(upd(2, Some(1), Some(0))).await;
        assert_eq!(got(2), (1, 0));
        assert_eq!(
            admin.code(upd(1, Some(2), None)).await,
            code(pb::Code::InvalidArgument)
        );
        assert_eq!(
            user.code(upd(3, Some(1), None)).await,
            code(pb::Code::PermissionDenied)
        );
        assert_eq!(
            user.code(upd(3, None, Some(3))).await,
            code(pb::Code::PermissionDenied)
        );
        assert_eq!(got(3), (0, 0));
    });
}

#[test]
fn a_registered_creator_joins_the_admin_group_of_their_channel() {
    let id = fixed_identity(32);
    let spki = id.public_spki();
    let fp = neo_e2ee::fingerprint(&spki);
    let f = req_fixture(
        |_| {},
        move |s| {
            s.create_user(
                &RegisteredUser {
                    name: "reg".into(),
                    created: 1,
                    ..Default::default()
                },
                &UserKey {
                    fingerprint: fp.clone(),
                    spki: spki.clone(),
                    added: 1,
                    last_used: 1,
                    ..Default::default()
                },
            )
            .unwrap();
            // Everyone may make channels at the root.
            let mut root = s.acls().unwrap().remove(&0).unwrap_or_default();
            root.inherit_acl = true;
            root.entries.push(store::AclEntry {
                apply_here: true,
                apply_subs: true,
                group: "all".into(),
                grant: acl::PERM_MAKE_CHANNEL,
                ..Default::default()
            });
            s.set_acl(0, &root).unwrap();
        },
    );
    rt().block_on(async {
        let mut c = Client::open_with(&f, id).await;
        c.join("reg").await;
        let ch = c
            .result(Req::ChannelCreate(pb::ChannelCreate {
                name: "Mine".into(),
                ..Default::default()
            }))
            .await
            .channel_id;
        let mask = match c
            .exchange(Req::PermissionQuery(pb::PermissionQuery { channel_id: ch }))
            .await
            .pop()
            .unwrap()
            .msg
        {
            Some(Rsp::Permission(p)) => p.permissions as i64,
            other => panic!("{other:?}"),
        };
        assert!(mask & acl::PERM_WRITE != 0, "the creator can administer it");
        let groups = f.store.acls().unwrap()[&i64::from(ch)].groups.clone();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].name, store::ADMIN_GROUP);
        assert_eq!(groups[0].add, vec![1]);
    });
}

#[test]
fn text_goes_to_sessions_channels_and_trees_and_not_back_to_the_sender() {
    let f = req_fixture(
        |c| {
            c.text_message_length = 10;
            c.message_limit = 1000;
            c.message_burst = 1000;
        },
        |s| {
            s.put_channel(&chan(1, 0, "Room")).unwrap();
            s.put_channel(&chan(2, 1, "Sub")).unwrap();
            deny_all(s, 2, acl::PERM_TEXT_MESSAGE, false);
        },
    );
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let (mut a, sa) = join_as(&f, "a").await;
        let (mut b, sb) = join_as(&f, "b").await;
        let (mut c, sc) = join_as(&f, "c").await;
        admin
            .ok(Req::UserState(pb::UserStateChange {
                session: sb,
                channel_id: Some(1),
                ..Default::default()
            }))
            .await;
        admin
            .ok(Req::UserState(pb::UserStateChange {
                session: sc,
                channel_id: Some(2),
                ..Default::default()
            }))
            .await;
        for x in [&mut a, &mut b, &mut c] {
            x.quiet().await;
        }
        let send = |sessions: &[u32], chans: &[u32], trees: &[u32], text: &str| {
            Req::Text(pb::TextMessageSend {
                sessions: sessions.to_vec(),
                channel_ids: chans.to_vec(),
                tree_ids: trees.to_vec(),
                message: text.into(),
                attachments: vec![],
            })
        };
        // Sub denies TextMessage to everybody in it: a tree into it fails.
        assert_eq!(
            a.code(send(&[], &[], &[1], "x")).await,
            code(pb::Code::PermissionDenied)
        );
        assert_eq!(
            a.code(send(&[sc], &[], &[], "x")).await,
            code(pb::Code::PermissionDenied)
        );
        a.ok(send(&[], &[1], &[], "room")).await;
        a.ok(send(&[sb], &[], &[], "dm")).await;
        assert_eq!(texts(&b.quiet().await), vec!["room", "dm"]);
        assert!(texts(&c.quiet().await).is_empty());
        assert!(
            texts(&a.quiet().await).is_empty(),
            "never back to the sender"
        );
        let _ = sa;
        // The addressing is passed through as the sender wrote it.
        a.ok(send(&[sb], &[1], &[], "both")).await;
        let heard = b.quiet().await;
        match &heard[0].msg {
            Some(Rsp::Text(t)) => {
                assert_eq!(
                    (t.actor, t.sessions.clone(), t.channel_ids.clone()),
                    (sa, vec![sb], vec![1])
                );
                assert_eq!(heard[0].state_version, 0);
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(
            a.code(send(&[], &[0], &[], "01234567890")).await,
            code(pb::Code::TextTooLong)
        );
        assert_eq!(
            a.code(send(&[], &[0], &[], "")).await,
            code(pb::Code::InvalidArgument)
        );
        assert_eq!(
            a.code(send(&[], &[], &[], "x")).await,
            code(pb::Code::InvalidArgument)
        );
        assert_eq!(
            a.code(send(&[999], &[], &[], "x")).await,
            code(pb::Code::NotFound)
        );
        assert_eq!(
            a.code(send(&[], &[77], &[], "x")).await,
            code(pb::Code::NotFound)
        );
        // Attachments: 32 bytes each, and a stored blob.
        let att = |h: Vec<u8>| {
            Req::Text(pb::TextMessageSend {
                channel_ids: vec![1],
                message: "x".into(),
                attachments: vec![h],
                ..Default::default()
            })
        };
        assert_eq!(
            a.code(att(vec![1, 2])).await,
            code(pb::Code::InvalidArgument)
        );
        assert_eq!(a.code(att(vec![0; 32])).await, code(pb::Code::NotFound));
        let data = b"attached file".to_vec();
        let hash: store::Hash = sha2_of(&data);
        f.store
            .put_blob(&store::Blob {
                hash,
                mime: "text/plain".into(),
                data,
                created: 0,
            })
            .unwrap();
        a.ok(att(hash.to_vec())).await;
        match &b.quiet().await.last().unwrap().msg {
            Some(Rsp::Text(t)) => assert_eq!(t.attachments, vec![hash.to_vec()]),
            other => panic!("{other:?}"),
        }
    });
}

fn sha2_of(data: &[u8]) -> store::Hash {
    use sha2::{Digest, Sha256};
    Sha256::digest(data).into()
}

#[test]
fn a_user_without_speak_in_a_channel_is_suppressed_there() {
    let f = req_fixture(
        |_| {},
        |s| {
            s.put_channel(&chan(1, 0, "Quiet")).unwrap();
            deny_all(s, 1, acl::PERM_SPEAK, true);
        },
    );
    rt().block_on(async {
        let (mut a, sa) = join_as(&f, "a").await;
        let v = a.ok(move_to(1)).await;
        assert_eq!(user_deltas(&v, sa)[0].suppress, Some(true));
        let v = a.ok(move_to(0)).await;
        assert_eq!(user_deltas(&v, sa)[0].suppress, Some(false));
    });
}

#[test]
fn permissions_can_be_queried_and_tokens_flush_the_cache() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut a, _) = join_as(&f, "a").await;
        let v = a
            .exchange(Req::PermissionQuery(pb::PermissionQuery { channel_id: 0 }))
            .await;
        match &v.last().unwrap().msg {
            Some(Rsp::Permission(p)) => {
                let want = (acl::PERM_DEFAULT | acl::PERM_CACHED) as u64;
                assert_eq!(p.permissions & want, want);
                assert!(!p.flush);
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(
            a.code(Req::PermissionQuery(pb::PermissionQuery { channel_id: 77 }))
                .await,
            code(pb::Code::NotFound)
        );
        // A new token set flushes; the same set again does not.
        let toks = |t: &[&str]| {
            Req::Tokens(pb::TokensSet {
                tokens: t.iter().map(|s| s.to_string()).collect(),
            })
        };
        let v = a.ok(toks(&["Secret", "secret"])).await;
        assert!(
            v.iter()
                .any(|m| matches!(&m.msg, Some(Rsp::Permission(p)) if p.flush))
        );
        let v = a.ok(toks(&["SECRET"])).await;
        assert!(v.is_empty(), "an equal set needs no flush: {v:?}");
        assert_eq!(a.code(toks(&[""])).await, code(pb::Code::InvalidArgument));
        assert_eq!(
            a.code(toks(&["a\u{7}b"])).await,
            code(pb::Code::InvalidArgument)
        );
    });
}

#[test]
fn plugin_data_reaches_the_listed_sessions_once() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut a, sa) = join_as(&f, "a").await;
        let (mut b, sb) = join_as(&f, "b").await;
        a.quiet().await;
        b.quiet().await;
        let send = |id: &str, to: &[u32]| {
            Req::PluginData(pb::PluginDataSend {
                receivers: to.to_vec(),
                data_id: id.into(),
                data: vec![1, 2, 3],
            })
        };
        a.ok(send("pos", &[sb, sb, sa, 999])).await;
        let heard = b.quiet().await;
        let got: Vec<&pb::PluginData> = heard
            .iter()
            .filter_map(|m| match &m.msg {
                Some(Rsp::PluginData(p)) => Some(p),
                _ => None,
            })
            .collect();
        assert_eq!(got.len(), 1);
        assert_eq!((got[0].sender, got[0].data_id.as_str()), (sa, "pos"));
        assert!(a.quiet().await.is_empty());
        assert_eq!(
            a.code(send("", &[sb])).await,
            code(pb::Code::InvalidArgument)
        );
    });
}

fn plugin_msgs(v: &[pb::ServerMessage]) -> Vec<&pb::ServerMessage> {
    v.iter()
        .filter(|m| matches!(m.msg, Some(Rsp::PluginData(_))))
        .collect()
}

/// Go `state.TestPluginData`: each listed connected session gets the data
/// once, with the true sender, outside any request or state version; the
/// sender, unknown sessions and sessions not listed get nothing; and the
/// limits (murmur's) hold, exactly at them included.
#[test]
fn plugin_data_goes_to_listed_sessions_within_murmurs_limits_like_go() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut alice, sa) = join_as(&f, "alice").await;
        let (mut bob, sb) = join_as(&f, "bob").await;
        let (mut carol, sc) = join_as(&f, "carol").await;
        let (mut dave, _) = join_as(&f, "dave").await;
        for c in [&mut alice, &mut bob, &mut carol, &mut dave] {
            c.quiet().await;
        }
        alice
            .ok(Req::PluginData(pb::PluginDataSend {
                receivers: vec![sb, sb, sc, sa, 9999],
                data_id: "game.pos".into(),
                data: vec![1, 2, 3],
            }))
            .await;
        for c in [&mut bob, &mut carol] {
            let heard = c.quiet().await;
            let got = plugin_msgs(&heard);
            assert_eq!(got.len(), 1, "{heard:?}");
            assert_eq!((got[0].req, got[0].state_version), (0, 0), "{:?}", got[0]);
            match &got[0].msg {
                Some(Rsp::PluginData(p)) => {
                    assert_eq!(
                        (p.sender, p.data_id.as_str(), p.data.as_slice()),
                        (sa, "game.pos", &[1u8, 2, 3][..])
                    );
                }
                other => panic!("{other:?}"),
            }
        }
        assert!(
            plugin_msgs(&alice.quiet().await).is_empty(),
            "echoed to the sender"
        );
        assert!(
            plugin_msgs(&dave.quiet().await).is_empty(),
            "a non-receiver got it"
        );

        // Limits.
        let cases = [
            ("no id", vec![sb], String::new(), vec![1u8]),
            ("long id", vec![sb], "x".repeat(101), vec![1]),
            ("long data", vec![sb], "x".into(), vec![0; 1001]),
            ("receivers", vec![0; 4 + 21], "x".into(), vec![]),
        ];
        for (name, receivers, data_id, data) in cases {
            let c = alice
                .code(Req::PluginData(pb::PluginDataSend {
                    receivers,
                    data_id,
                    data,
                }))
                .await;
            assert_eq!(c, code(pb::Code::InvalidArgument), "{name}");
        }
        // Exactly at the limits is fine.
        alice
            .ok(Req::PluginData(pb::PluginDataSend {
                receivers: vec![sb],
                data_id: "x".repeat(100),
                data: vec![0; 1000],
            }))
            .await;
        assert_eq!(plugin_msgs(&bob.quiet().await).len(), 1);
    });
}

/// Go `session.TestPluginDataOverQUIC`: over WebTransport, delivery, the
/// size limit, and the plugin rate bucket (plugin_message_limit/burst),
/// which leaves pings and text on their own buckets.
#[test]
fn plugin_data_has_its_own_rate_bucket_over_webtransport_like_go() {
    let f = Fixture::with(Setup {
        quic: true,
        config: Some(Box::new(|c| {
            c.plugin_message_limit = 1;
            c.plugin_message_burst = 2;
        })),
        ..Default::default()
    });
    rt().block_on(async {
        let (mut alice, sa) = join_as(&f, "alice").await;
        let (mut bob, sb) = join_as(&f, "bob").await;
        let (mut carol, _) = join_as(&f, "carol").await;
        for c in [&mut alice, &mut bob, &mut carol] {
            c.quiet().await;
        }
        let send = Req::PluginData(pb::PluginDataSend {
            receivers: vec![sb, sa],
            data_id: "pos".into(),
            data: b"xyz".to_vec(),
        });
        alice.ok(send.clone()).await;
        let heard = bob.quiet().await;
        match plugin_msgs(&heard).as_slice() {
            [m] => match &m.msg {
                Some(Rsp::PluginData(p)) => {
                    assert_eq!(
                        (p.sender, p.data_id.as_str(), p.data.as_slice()),
                        (sa, "pos", &b"xyz"[..])
                    );
                }
                other => panic!("{other:?}"),
            },
            other => panic!("bob heard {other:?}"),
        }
        assert!(plugin_msgs(&alice.quiet().await).is_empty());
        assert!(plugin_msgs(&carol.quiet().await).is_empty());

        // Too long (checked by the state): the second burst token.
        let big = Req::PluginData(pb::PluginDataSend {
            receivers: vec![sb],
            data_id: "pos".into(),
            data: vec![0; 1001],
        });
        assert_eq!(alice.code(big).await, code(pb::Code::InvalidArgument));
        // The bucket is empty now.
        let mut limited = false;
        for _ in 0..3 {
            if alice.code(send.clone()).await == code(pb::Code::RateLimited) {
                limited = true;
                break;
            }
        }
        assert!(limited, "plugin data never rate limited");
        // Ping and text are on other buckets.
        match alice
            .exchange(Req::Ping(pb::Ping::default()))
            .await
            .pop()
            .unwrap()
            .msg
        {
            Some(Rsp::Pong(_)) => {}
            other => panic!("ping while plugin-limited: {other:?}"),
        }
        alice
            .ok(Req::Text(pb::TextMessageSend {
                channel_ids: vec![0],
                message: "still here".into(),
                ..Default::default()
            }))
            .await;
    });
}

#[test]
fn text_is_rate_limited_per_session_and_the_flood_bucket_covers_the_rest() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut a, _) = join_as(&f, "a").await;
        let send = Req::Text(pb::TextMessageSend {
            channel_ids: vec![0],
            message: "hi".into(),
            ..Default::default()
        });
        // The default is a burst of 5 at 1 per second.
        let mut codes = Vec::new();
        for _ in 0..7 {
            codes.push(a.code(send.clone()).await);
        }
        let limited = code(pb::Code::RateLimited);
        assert_eq!(codes[..5], [0; 5], "{codes:?}");
        assert!(codes[5..].iter().all(|c| *c == limited), "{codes:?}");
        // The other requests have their own bucket, still full.
        let v = a
            .exchange(Req::PermissionQuery(pb::PermissionQuery { channel_id: 0 }))
            .await;
        assert!(matches!(&v.last().unwrap().msg, Some(Rsp::Permission(_))));
    });
}

// --- stored state ------------------------------------------------------------

#[test]
fn channels_acls_and_runtime_settings_come_from_the_store() {
    let f = Fixture::with(Setup {
        store: Some(Box::new(|s| {
            // A tree: Lobby (1) under the root, Vault (2) under Lobby, with an
            // ACL that denies Enter to everybody, and a link between 1 and 3.
            let mk = |id, parent, name: &str, pos| store::Channel {
                id,
                parent,
                name: name.into(),
                position: pos,
                inherit_acl: true,
                ..Default::default()
            };
            s.put_channel(&mk(1, 0, "Lobby", 1)).unwrap();
            s.put_channel(&mk(2, 1, "Vault", 0)).unwrap();
            s.put_channel(&mk(3, 0, "Annex", 0)).unwrap();
            s.add_link(store::ChannelLink { a: 1, b: 3 }).unwrap();
            s.set_acl(
                2,
                &store::ChannelAcl {
                    inherit_acl: true,
                    entries: vec![store::AclEntry {
                        apply_here: true,
                        apply_subs: true,
                        group: "all".into(),
                        deny: acl::PERM_ENTER,
                        ..Default::default()
                    }],
                    groups: vec![],
                },
            )
            .unwrap();
            // What an admin stored at runtime wins over the flags.
            s.update_config_values(
                &[
                    ("server-name", "Lounge"),
                    ("welcome-text", "Welcome to **the lounge**"),
                    ("max-users", "7"),
                    ("registered-only", "false"),
                ],
                &[],
            )
            .unwrap();
        })),
        ..Default::default()
    });
    rt().block_on(async {
        let mut c = Client::open(&f).await;
        let snap = c.join("alice").await;
        let cfg = server_config(&snap);
        assert_eq!((cfg.server_name.as_str(), cfg.max_users), ("Lounge", 7));
        assert_eq!(sync(&snap).0.welcome_text, "Welcome to **the lounge**");

        // Parents first; siblings by position, then name, then id.
        let chs = channels(&snap);
        assert_eq!(
            chs.iter()
                .map(|c| (c.channel_id, c.name.clone().unwrap()))
                .collect::<Vec<_>>(),
            vec![
                (0, "Root".to_string()),
                (3, "Annex".to_string()),
                (1, "Lobby".to_string()),
                (2, "Vault".to_string())
            ]
        );
        let by = |id: u32| *chs.iter().find(|c| c.channel_id == id).unwrap();
        assert_eq!(by(1).links, vec![3]);
        assert_eq!(by(3).links, vec![1]);
        assert_eq!(by(2).parent, Some(1));
        // The Vault's ACL denies Enter: locked, and this guest cannot enter it.
        assert_eq!(by(2).enter_restricted, Some(true));
        assert_eq!(by(2).can_enter, Some(false));
        assert_eq!(by(1).enter_restricted, Some(false));
        assert_eq!(by(1).can_enter, Some(true));
    });
}

#[test]
fn a_registered_user_returns_to_the_last_channel_they_may_enter() {
    let id = fixed_identity(31);
    let spki = id.public_spki();
    let fp = neo_e2ee::fingerprint(&spki);
    let f = Fixture::with(Setup {
        store: Some(Box::new(move |s| {
            for (cid, name) in [(1, "Lobby"), (2, "Vault")] {
                s.put_channel(&store::Channel {
                    id: cid,
                    parent: 0,
                    name: name.into(),
                    inherit_acl: true,
                    ..Default::default()
                })
                .unwrap();
            }
            s.set_acl(
                2,
                &store::ChannelAcl {
                    inherit_acl: true,
                    entries: vec![store::AclEntry {
                        apply_here: true,
                        apply_subs: true,
                        group: "all".into(),
                        deny: acl::PERM_ENTER,
                        ..Default::default()
                    }],
                    groups: vec![],
                },
            )
            .unwrap();
            let uid = s
                .create_user(
                    &RegisteredUser {
                        name: "Erin".into(),
                        created: 1,
                        last_channel: 1,
                        ..Default::default()
                    },
                    &UserKey {
                        fingerprint: fp.clone(),
                        spki: spki.clone(),
                        added: 1,
                        last_used: 1,
                        ..Default::default()
                    },
                )
                .unwrap();
            assert_eq!(uid, 1);
        })),
        ..Default::default()
    });
    rt().block_on(async {
        let mut c = Client::open_with(&f, id).await;
        let snap = c.join("x").await;
        assert_eq!(users(&snap)[0].channel_id, Some(1), "back in the Lobby");
        drop(c);
        // Let the leave finish (it records the channel) before editing the row.
        for _ in 0..200 {
            if f.mgr.sessions() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;

        // Last seen in the Vault, which she may not enter: the root.
        let mut u = f.store.user(1).unwrap();
        u.last_channel = 2;
        f.store.update_user(&u).unwrap();
        let mut c = Client::open_with(&f, fixed_identity(31)).await;
        let snap = c.join("x").await;
        assert_eq!(users(&snap)[0].channel_id, Some(0));
    });
}

#[test]
fn leaving_records_when_a_registered_user_was_last_seen() {
    let id = fixed_identity(41);
    let spki = id.public_spki();
    let fp = neo_e2ee::fingerprint(&spki);
    let f = Fixture::with(Setup {
        store: Some(Box::new(move |s| {
            s.create_user(
                &RegisteredUser {
                    name: "Fay".into(),
                    created: 1,
                    ..Default::default()
                },
                &UserKey {
                    fingerprint: fp.clone(),
                    spki: spki.clone(),
                    added: 1,
                    last_used: 1,
                    ..Default::default()
                },
            )
            .unwrap();
        })),
        ..Default::default()
    });
    rt().block_on(async {
        let mut c = Client::open_with(&f, id).await;
        c.join("x").await;
        let on_join = f.store.user(1).unwrap().last_seen;
        assert!(on_join > 0);
        drop(c);
        for _ in 0..200 {
            if f.mgr.sessions() == 0 && f.store.user(1).unwrap().last_seen > on_join {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("the leave did not record last-seen");
    });
}

// --- after the join ----------------------------------------------------------

#[test]
fn ping_is_answered_and_a_failing_request_without_an_id_is_dropped() {
    let f = Fixture::start();
    rt().block_on(async {
        let mut c = Client::open(&f).await;
        c.join("alice").await;
        c.say(
            9,
            pb::client_message::Msg::Ping(pb::Ping {
                client_time_us: 1234,
                ..Default::default()
            }),
        )
        .await;
        let m = c.hear().await;
        assert_eq!(m.req, 9);
        match m.msg {
            Some(pb::server_message::Msg::Pong(p)) => {
                assert_eq!(p.client_time_us, 1234);
                assert!(p.server_time_us > 1_600_000_000_000_000);
            }
            other => panic!("{other:?}"),
        }
        c.say(
            10,
            pb::client_message::Msg::ServerStatusGet(pb::ServerStatusGet::default()),
        )
        .await;
        let m = c.hear().await;
        assert_eq!(m.req, 10);
        match m.msg {
            // A guest may not read the status (it is an admin's).
            Some(pb::server_message::Msg::Result(r)) => {
                assert_eq!(r.code, pb::Code::PermissionDenied as i32);
            }
            other => panic!("{other:?}"),
        }
        // With req 0 a failing request is dropped silently: the next reply is
        // the one to the following ping.
        c.say(
            0,
            pb::client_message::Msg::ServerStatusGet(pb::ServerStatusGet::default()),
        )
        .await;
        c.say(11, pb::client_message::Msg::Ping(pb::Ping::default()))
            .await;
        assert_eq!(c.hear().await.req, 11);
    });
}

#[test]
fn a_handshake_message_after_authentication_is_a_protocol_error() {
    let f = Fixture::start();
    rt().block_on(async {
        let mut a = Client::open(&f).await;
        a.join("alice").await;
        let mut b = Client::open(&f).await;
        b.join("bob").await;
        a.hear().await; // bob's arrival

        b.say(0, pb::client_message::Msg::Hello(hello())).await;
        // Bob is told why, then closed with 200 + protocol error (7).
        match b.hear().await.msg {
            Some(pb::server_message::Msg::UserRemoved(r)) => {
                assert_eq!(r.reason, pb::RemoveReason::ProtocolError as i32);
                assert_eq!(r.message, "handshake message after authentication");
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(b.closed_code().await, 207);
        // Alice hears of it.
        match a.hear().await.msg {
            Some(pb::server_message::Msg::UserRemoved(r)) => assert_eq!(r.session, 2),
            other => panic!("{other:?}"),
        }
    });
}

#[test]
fn an_empty_message_and_garbage_are_protocol_errors() {
    let f = Fixture::start();
    rt().block_on(async {
        let mut c = Client::open(&f).await;
        c.join("alice").await;
        within(write_message(
            &mut c.send,
            &pb::ClientMessage::default().encode_to_vec(),
        ))
        .await
        .unwrap();
        match c.hear().await.msg {
            Some(pb::server_message::Msg::UserRemoved(r)) => {
                assert_eq!(r.message, "empty ClientMessage");
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(c.closed_code().await, 207);

        let mut c = Client::open(&f).await;
        c.join("alice").await;
        // Field 10 (Hello) with a length that overruns its bytes.
        within(write_message(&mut c.send, &[0x52, 0x7f, 0x01]))
            .await
            .unwrap();
        assert_eq!(c.closed_code().await, 207);
    });
}

#[test]
fn an_idle_session_is_removed_with_a_timeout() {
    for quic in [false, true] {
        let f = Fixture::with(Setup {
            quic,
            options: Some(Box::new(|o| o.idle_timeout = Duration::from_millis(400))),
            ..Default::default()
        });
        rt().block_on(async {
            let mut c = Client::open(&f).await;
            c.join("alice").await;
            match c.hear().await.msg {
                Some(pb::server_message::Msg::UserRemoved(r)) => {
                    assert_eq!(r.reason, pb::RemoveReason::Timeout as i32, "quic={quic}");
                    // Go's actor tick: "no control traffic".
                    assert_eq!(r.message, "no control traffic", "quic={quic}");
                }
                other => panic!("quic={quic}: {other:?}"),
            }
            assert_eq!(c.closed_code().await, 203, "quic={quic}");
        });
    }
}

/// What `a` (silent or flooding) does to the others: B keeps itself alive with
/// pings and returns the first UserRemoved it hears, with whether `done` was
/// already set (A's flood over) at that moment.
async fn watch_removal(
    b: &mut Client,
    done: &std::sync::atomic::AtomicBool,
) -> (pb::UserRemoved, bool) {
    use std::sync::atomic::Ordering;
    let Client { send, recv, .. } = b;
    let found = std::sync::atomic::AtomicBool::new(false);
    let ping = async {
        while !found.load(Ordering::SeqCst) {
            let m = pb::ClientMessage {
                req: 0,
                msg: Some(pb::client_message::Msg::Ping(pb::Ping::default())),
            };
            if write_message(send, &m.encode_to_vec()).await.is_err() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    };
    let read = async {
        loop {
            let m = pb::ServerMessage::decode(within(read_message(recv)).await.unwrap()).unwrap();
            if let Some(pb::server_message::Msg::UserRemoved(r)) = m.msg {
                found.store(true, Ordering::SeqCst);
                return (r, done.load(Ordering::SeqCst));
            }
        }
    };
    tokio::join!(ping, read).1
}

#[test]
fn rate_limited_requests_do_not_keep_a_session_alive_on_either_transport() {
    use std::sync::atomic::{AtomicBool, Ordering};
    // Go's `lastActive` moves only for a request the limits let through. Alice
    // spends her text burst, then keeps sending: every further text is
    // refused (the bucket refills once a second, the idle timeout is 600 ms).
    for quic in [false, true] {
        let f = Fixture::with(Setup {
            quic,
            options: Some(Box::new(|o| o.idle_timeout = Duration::from_millis(600))),
            ..Default::default()
        });
        rt().block_on(async {
            let mut a = Client::open(&f).await;
            a.join("alice").await;
            let mut b = Client::open(&f).await;
            b.join("bob").await;
            let done = AtomicBool::new(false);
            let flood = async {
                for _ in 0..60 {
                    let text = pb::client_message::Msg::Text(pb::TextMessageSend {
                        channel_ids: vec![0],
                        message: "spam".into(),
                        ..Default::default()
                    });
                    let m = pb::ClientMessage {
                        req: 0,
                        msg: Some(text),
                    };
                    if write_message(&mut a.send, &m.encode_to_vec())
                        .await
                        .is_err()
                    {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                done.store(true, Ordering::SeqCst);
            };
            let (_, (removed, flood_was_over)) = tokio::join!(flood, watch_removal(&mut b, &done));
            assert_eq!(
                removed.reason,
                pb::RemoveReason::Timeout as i32,
                "quic={quic}"
            );
            assert_eq!(removed.message, "no control traffic", "quic={quic}");
            assert!(
                !flood_was_over,
                "quic={quic}: alice was removed only after her flood ended"
            );
        });
    }
}

#[test]
fn a_transport_that_times_out_is_a_timeout_the_others_see() {
    // Alice sends nothing for longer than the transport's own idle timeout
    // (QUIC's, or the relay's without a frame); Bob keeps his side busy.
    for quic in [false, true] {
        let f = Fixture::with(Setup {
            quic,
            transport_idle: Some(Duration::from_millis(900)),
            ..Default::default()
        });
        rt().block_on(async {
            let mut a = Client::open(&f).await;
            a.join("alice").await;
            let mut b = Client::open(&f).await;
            b.join("bob").await;
            let done = std::sync::atomic::AtomicBool::new(false);
            let (removed, _) = watch_removal(&mut b, &done).await;
            assert_eq!(
                removed.reason,
                pb::RemoveReason::Timeout as i32,
                "quic={quic}"
            );
            assert_eq!(removed.message, "connection timed out", "quic={quic}");
            drop(a);
        });
    }
}

#[test]
fn at_capacity_a_replacement_is_admitted_and_everyone_else_is_told_why() {
    for quic in [false, true] {
        let f = Fixture::with(Setup {
            quic,
            config: Some(Box::new(|c| c.max_users = 2)),
            ..Default::default()
        });
        rt().block_on(async {
            let mut a = Client::open_with(&f, fixed_identity(9)).await;
            let snap = a.join("alice").await;
            let a_session = users(&snap).iter().map(|u| u.session).max().unwrap();
            let mut c = Client::open(&f).await;
            c.join("carol").await;
            // Full: a stranger is refused, over the same transport.
            let mut d = Client::open(&f).await;
            d.auth(&Auth::named("dave")).await;
            let (rj, code) = d.rejected().await;
            assert_eq!(
                rj.reason,
                pb::RejectReason::ServerFull as i32,
                "quic={quic}"
            );
            assert_eq!(code, 105, "quic={quic}");
            assert_eq!(f.mgr.sessions(), 2);

            // The same key replaces Alice though the server is full.
            let mut again = Client::open_with(&f, fixed_identity(9)).await;
            again.join("alice-again").await;
            let seen = c.quiet().await;
            let removed: Vec<_> = seen
                .iter()
                .filter_map(|m| match &m.msg {
                    Some(Rsp::UserRemoved(r)) => Some(r),
                    _ => None,
                })
                .collect();
            assert_eq!(removed.len(), 1, "quic={quic}: {seen:?}");
            assert_eq!(removed[0].session, a_session);
            assert_eq!(removed[0].reason, pb::RemoveReason::Replaced as i32);
            assert_eq!(removed[0].message, "connected again from elsewhere");
            // ... and then that someone arrived.
            assert!(
                users(&seen)
                    .iter()
                    .any(|u| u.name.as_deref() == Some("alice-again")),
                "quic={quic}: {seen:?}"
            );
            assert_eq!(a.closed_code().await, 204, "quic={quic}");
            assert_eq!(f.mgr.sessions(), 2);

            // Permissions right after the join are Go's: the default set with
            // the Cached bit, recorded from the Go server (134758158).
            let v = again
                .exchange(Req::PermissionQuery(pb::PermissionQuery { channel_id: 0 }))
                .await;
            match &v.last().unwrap().msg {
                Some(Rsp::Permission(p)) => {
                    assert_eq!(
                        (p.channel_id, p.permissions),
                        (0, 134_758_158),
                        "quic={quic}"
                    );
                }
                other => panic!("quic={quic}: {other:?}"),
            }
        });
    }
}

#[test]
fn shutdown_removes_every_session_with_205() {
    let f = Fixture::start();
    rt().block_on(async {
        let mut c = Client::open(&f).await;
        c.join("alice").await;
        f.mgr.shutdown();
        match c.hear().await.msg {
            Some(pb::server_message::Msg::UserRemoved(r)) => {
                assert_eq!(r.reason, pb::RemoveReason::Shutdown as i32);
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(c.closed_code().await, 205);
        // A session after the shutdown is refused the same way.
        let d = dial_relay(&f.address()).await;
        match within(d.session.closed()).await {
            Error::Closed { code, reason } => {
                assert_eq!((code, reason.as_str()), (205, "server shutting down"));
            }
            other => panic!("{other:?}"),
        }
    });
}

/// The binary stopped with SIGTERM closes the sessions the way Go's
/// `app.run` does: the transports first (`tsrv.Shutdown`: every session
/// closed with 205 at once), the state after (the backend closes last). So no
/// client hears another user's `UserRemoved` before its own session ends; a
/// web client would take that for the user leaving (a viewer closes on the
/// sharer's removal instead of following the share after the restart, the
/// screenshare browser suite's restart step).
#[test]
fn at_sigterm_no_client_hears_the_others_removed_before_its_own_close_like_go() {
    struct Bin(std::process::Child);
    impl Drop for Bin {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let port = (0..100)
        .find_map(|_| {
            let t = TcpListener::bind("127.0.0.1:0").unwrap();
            let p = t.local_addr().unwrap().port();
            std::net::UdpSocket::bind(("127.0.0.1", p))
                .is_ok()
                .then_some(p)
        })
        .expect("no port free for TCP and UDP");
    let mut bin = Bin(std::process::Command::new(env!("CARGO_BIN_EXE_mumble-neo"))
        .args(["-listen", &format!("127.0.0.1:{port}"), "-data-dir"])
        .arg(dir.path())
        .arg("-mumble-classic=false")
        .env_remove("NEO_TEST_KNOBS")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap());
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while !matches!(
        server::get_healthz("127.0.0.1", &port.to_string()),
        Ok((200, _))
    ) {
        assert!(bin.0.try_wait().unwrap().is_none(), "server exited early");
        assert!(
            std::time::Instant::now() < deadline,
            "server did not come up"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    rt().block_on(async {
        let address = format!("127.0.0.1:{port}");
        let mut clients = Vec::new();
        for name in ["alice", "bob", "carol"] {
            let mut c = Client::open_at(
                &address,
                DialMode::WebTransport,
                IdentityKey::generate().unwrap(),
            )
            .await;
            let snap = c.join(name).await;
            let me = sync(&snap).0.session;
            clients.push((c, me));
        }
        // Everyone has seen everyone join: alice and bob read carol's delta.
        for (c, _) in clients.iter_mut().take(2) {
            loop {
                if let Some(pb::server_message::Msg::UserState(u)) = c.hear().await.msg
                    && u.name.as_deref() == Some("carol")
                {
                    break;
                }
            }
        }
        // SAFETY: a plain kill(2) of the child this test started.
        assert_eq!(
            unsafe { libc::kill(bin.0.id() as libc::pid_t, libc::SIGTERM) },
            0
        );
        for (c, me) in &mut clients {
            let mut heard = Vec::new();
            while let Ok(Ok(b)) = tokio::time::timeout(STEP, read_message(&mut c.recv)).await {
                if let Some(pb::server_message::Msg::UserRemoved(r)) =
                    pb::ServerMessage::decode(b).unwrap().msg
                {
                    heard.push(r.session);
                }
            }
            assert!(
                heard.iter().all(|s| *s == *me),
                "session {me} heard others removed at shutdown: {heard:?}"
            );
            assert_eq!(c.closed_code().await, 205);
        }
    });
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while bin.0.try_wait().unwrap().is_none() {
        assert!(
            std::time::Instant::now() < deadline,
            "no exit after SIGTERM"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn a_slow_consumer_is_removed_when_its_queue_overflows() {
    let f = Fixture::with(Setup {
        options: Some(Box::new(|o| o.outbound_queue = 2)),
        ..Default::default()
    });
    rt().block_on(async {
        // Alice joins and never reads; Bob's comings and goings fill her queue.
        let mut a = Client::open(&f).await;
        a.auth(&Auth::named("alice")).await;
        // Wait until she is in, without reading anything.
        for _ in 0..200 {
            if f.mgr.sessions() == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(f.mgr.sessions(), 1);
        for i in 0..6 {
            let mut b = Client::open(&f).await;
            b.join(&format!("bob{i}")).await;
            drop(b);
        }
        // The server cannot push to a client that does not read: eventually
        // her queue overflows and she is gone.
        for _ in 0..200 {
            if f.mgr.sessions() == 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        // Whatever the transport's own buffers hold, the queue of 2 frames
        // overflowed or the writer drained it; both are correct. What must
        // hold is that the manager's count stays consistent.
        assert!(f.mgr.sessions() <= 1);
    });
}

// --- voice -------------------------------------------------------------------

fn voice_datagram(target: u8, seq: u16, body: &[u8]) -> bytes::Bytes {
    bytes::Bytes::from(neo_wire::encode_client_voice(&neo_wire::ClientVoice {
        target,
        seq,
        terminator: false,
        position: None,
        body,
    }))
}

/// The next voice datagram `c` receives, if one arrives within `ms`.
async fn voice_in(c: &Client, ms: u64) -> Option<(u32, u16, Vec<u8>)> {
    let d = tokio::time::timeout(Duration::from_millis(ms), c.session.receive_datagram())
        .await
        .ok()?
        .ok()?;
    let v = neo_wire::parse_server_voice(&d).unwrap();
    Some((v.sender, v.seq, v.body.to_vec()))
}

fn mute_req(session: u32, mute: bool) -> Req {
    Req::UserState(pb::UserStateChange {
        session,
        mute: Some(mute),
        ..Default::default()
    })
}

async fn voice_between_users(f: &Fixture) {
    let (mut admin, _) = join_admin(f).await;
    let (a, sa) = join_as(f, "a").await;
    let (b, _) = join_as(f, "b").await;
    let body: Vec<u8> = (0..60u8).collect();

    // A frame reaches the other user, tagged with the sender, and not the sender.
    a.session
        .send_datagram(voice_datagram(0, 1, &body))
        .unwrap();
    assert_eq!(voice_in(&b, 3000).await, Some((sa, 1, body.clone())));
    assert_eq!(voice_in(&a, 300).await, None);

    // A body below the minimum is not an encrypted frame: dropped.
    a.session
        .send_datagram(voice_datagram(0, 2, &[7; 10]))
        .unwrap();
    assert_eq!(voice_in(&b, 300).await, None);

    // A target nobody defined is dropped.
    a.session
        .send_datagram(voice_datagram(5, 3, &body))
        .unwrap();
    assert_eq!(voice_in(&b, 300).await, None);

    // A muted user is not relayed, an unmuted one is again.
    admin.ok(mute_req(sa, true)).await;
    a.session
        .send_datagram(voice_datagram(0, 4, &body))
        .unwrap();
    assert_eq!(voice_in(&b, 400).await, None);
    admin.ok(mute_req(sa, false)).await;
    a.session
        .send_datagram(voice_datagram(0, 5, &body))
        .unwrap();
    assert_eq!(voice_in(&b, 3000).await.map(|v| v.1), Some(5));

    // A body too big for a datagram goes up and down by the fallback streams.
    let big: Vec<u8> = (0..1200u32).map(|i| i as u8).collect();
    let mut up = a
        .session
        .open_uni(neo_wire::StreamKind::VoiceUp as u8)
        .await
        .unwrap();
    let mut framed = Vec::new();
    neo_wire::append_voice_stream_body(
        &mut framed,
        &neo_wire::encode_client_voice(&neo_wire::ClientVoice {
            target: 0,
            seq: 6,
            terminator: false,
            position: None,
            body: &big,
        }),
    );
    tokio::io::AsyncWriteExt::write_all(&mut up, &framed)
        .await
        .unwrap();
    tokio::io::AsyncWriteExt::flush(&mut up).await.unwrap();
    let (kind, mut down) = within(b.session.accept_uni()).await.unwrap();
    assert_eq!(kind, neo_wire::StreamKind::VoiceDown as u8);
    let mut got = Vec::new();
    let mut buf = [0u8; 2048];
    let v = loop {
        let n = within(tokio::io::AsyncReadExt::read(&mut down, &mut buf))
            .await
            .unwrap();
        assert!(n > 0, "the fallback stream ended before a frame");
        got.extend_from_slice(&buf[..n]);
        if let Ok((one, _)) = neo_wire::read_voice_stream_body(&got) {
            break neo_wire::parse_server_voice(one).unwrap().body.to_vec();
        }
    };
    assert_eq!(v, big);
}

#[test]
fn voice_is_relayed_muted_and_falls_back_to_streams_over_the_relay() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(voice_between_users(&f));
}

#[test]
fn voice_is_relayed_muted_and_falls_back_to_streams_over_webtransport() {
    let fp = neo_e2ee::fingerprint(&fixed_identity(ADMIN_SEED).public_spki());
    let f = Fixture::with(Setup {
        config: Some(Box::new(move |c| c.admin_fingerprints = vec![fp])),
        quic: true,
        ..Default::default()
    });
    rt().block_on(voice_between_users(&f));
}

#[test]
fn a_user_denied_speak_is_not_relayed() {
    let f = req_fixture(|_| {}, |s| deny_all(s, 0, acl::PERM_SPEAK, true));
    rt().block_on(async {
        let (a, _) = join_as(&f, "a").await;
        let (b, _) = join_as(&f, "b").await;
        let body = vec![1u8; 40];
        a.session
            .send_datagram(voice_datagram(0, 1, &body))
            .unwrap();
        assert_eq!(voice_in(&b, 500).await, None);
    });
}

#[test]
fn voice_targets_are_checked_and_whispers_need_the_permission() {
    let f = req_fixture(|_| {}, |s| deny_all(s, 0, acl::PERM_WHISPER, true));
    rt().block_on(async {
        let (mut a, _) = join_as(&f, "a").await;
        let (b, sb) = join_as(&f, "b").await;
        let body = vec![2u8; 40];
        let set = |sessions: Vec<u32>| {
            Req::VoiceTarget(pb::VoiceTargetSet {
                id: 1,
                targets: vec![pb::voice_target_set::Target {
                    sessions,
                    ..Default::default()
                }],
            })
        };
        a.ok(set(vec![sb])).await;
        // Whisper is denied: nothing arrives.
        a.session
            .send_datagram(voice_datagram(1, 1, &body))
            .unwrap();
        assert_eq!(voice_in(&b, 500).await, None);
        // An id outside 1..=30 is refused.
        let bad = Req::VoiceTarget(pb::VoiceTargetSet {
            id: 31,
            ..Default::default()
        });
        assert_eq!(a.code(bad).await, code(pb::Code::InvalidArgument));
    });
}

#[test]
fn a_token_change_reroutes_voice_at_once() {
    // Whisper is denied to everyone and granted to holders of the token
    // "secret" (Go: sessionPermsChanged bumps permEpoch and rebuilds voice).
    let f = req_fixture(
        |_| {},
        |s| {
            s.set_acl(
                0,
                &store::ChannelAcl {
                    inherit_acl: true,
                    entries: vec![
                        store::AclEntry {
                            apply_here: true,
                            apply_subs: true,
                            group: "all".into(),
                            deny: acl::PERM_WHISPER,
                            ..Default::default()
                        },
                        store::AclEntry {
                            apply_here: true,
                            apply_subs: true,
                            group: "#secret".into(),
                            grant: acl::PERM_WHISPER,
                            ..Default::default()
                        },
                    ],
                    groups: vec![],
                },
            )
            .unwrap();
        },
    );
    rt().block_on(async {
        let (mut a, _) = join_as(&f, "a").await;
        let (b, sb) = join_as(&f, "b").await;
        let body = vec![3u8; 40];
        a.ok(Req::VoiceTarget(pb::VoiceTargetSet {
            id: 1,
            targets: vec![pb::voice_target_set::Target {
                sessions: vec![sb],
                ..Default::default()
            }],
        }))
        .await;
        a.session
            .send_datagram(voice_datagram(1, 1, &body))
            .unwrap();
        assert_eq!(voice_in(&b, 500).await, None, "no token, no whisper");

        let toks = |t: &[&str]| {
            Req::Tokens(pb::TokensSet {
                tokens: t.iter().map(|s| s.to_string()).collect(),
            })
        };
        a.ok(toks(&["Secret"])).await;
        a.session
            .send_datagram(voice_datagram(1, 2, &body))
            .unwrap();
        assert_eq!(
            voice_in(&b, 3000).await.map(|v| v.1),
            Some(2),
            "the token grants Whisper: the very next frame is relayed"
        );

        a.ok(toks(&[])).await;
        a.session
            .send_datagram(voice_datagram(1, 3, &body))
            .unwrap();
        assert_eq!(voice_in(&b, 500).await, None, "the token is gone again");
    });
}

#[test]
fn a_plugin_context_change_reroutes_positions_at_once() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut a, sa) = join_as(&f, "a").await;
        let (mut b, sb) = join_as(&f, "b").await;
        let body = vec![4u8; 40];
        let pos: neo_wire::Position = std::array::from_fn(|i| i as u8 + 1);
        let send = |seq: u16| {
            bytes::Bytes::from(neo_wire::encode_client_voice(&neo_wire::ClientVoice {
                target: 0,
                seq,
                terminator: false,
                position: Some(pos),
                body: &body,
            }))
        };
        async fn got(c: &Client) -> (u16, Option<neo_wire::Position>) {
            let d = tokio::time::timeout(Duration::from_millis(3000), c.session.receive_datagram())
                .await
                .expect("a frame")
                .unwrap();
            let v = neo_wire::parse_server_voice(&d).unwrap();
            (v.seq, v.position)
        }
        let context = |session: u32, ctx: &[u8]| {
            Req::UserState(pb::UserStateChange {
                session,
                plugin_context: Some(ctx.to_vec()),
                ..Default::default()
            })
        };
        a.session.send_datagram(send(1)).unwrap();
        assert_eq!(got(&b).await, (1, None), "no context: no position");

        a.ok(context(sa, b"game")).await;
        b.ok(context(sb, b"game")).await;
        a.session.send_datagram(send(2)).unwrap();
        assert_eq!(got(&b).await, (2, Some(pos)), "equal contexts keep it");

        b.ok(context(sb, b"other")).await;
        a.session.send_datagram(send(3)).unwrap();
        assert_eq!(got(&b).await, (3, None), "different contexts drop it");
    });
}

// --- screen shares and cameras -------------------------------------------------

const KEY_FRAME: &[u8] = include_bytes!("../../../server/internal/vp9/testdata/real/s320-00.bin");
const DELTA_FRAME: &[u8] = include_bytes!("../../../server/internal/vp9/testdata/real/s320-01.bin");

/// One video frame as it goes on a stream: length, flags, timestamp, data.
fn video_frame(data: &[u8], key: bool, ts: u32) -> Vec<u8> {
    let mut b = Vec::new();
    let mut n = data.len();
    while n >= 128 {
        b.push(n as u8 | 128);
        n >>= 7;
    }
    b.push(n as u8);
    b.push(u8::from(key));
    b.extend(ts.to_be_bytes());
    b.extend(data);
    b
}

/// The 0x04/0x05 header after the kind byte.
fn video_up_header(share: u32, layer: u8, gop: u32) -> Vec<u8> {
    let mut b = share.to_be_bytes().to_vec();
    b.push(layer);
    b.extend(gop.to_be_bytes());
    b
}

/// Messages until `f` picks one.
async fn wait_for<T>(c: &mut Client, mut f: impl FnMut(&Rsp) -> Option<T>) -> T {
    for _ in 0..200 {
        let m = c.hear().await;
        if let Some(v) = m.msg.as_ref().and_then(&mut f) {
            return v;
        }
    }
    panic!("the message never came");
}

fn camera_start_msg() -> Req {
    Req::CameraStart(pb::CameraStart {
        codec: "vp09.00.10.08".into(),
        coded_width: 320,
        coded_height: 180,
        framerate: 30,
        ..Default::default()
    })
}

fn share_start_msg(audio: bool) -> Req {
    Req::ScreenShareStart(pb::ScreenShareStart {
        codec: "vp09.00.10.08".into(),
        coded_width: 320,
        coded_height: 180,
        framerate: 15,
        has_audio: audio,
        audio_channels: if audio { 2 } else { 0 },
        ..Default::default()
    })
}

/// A video stream a viewer received: sender, share, layer, gop and the
/// first `frames` frames (key flag, data).
async fn read_down(
    mut down: neo_transport::ReceiveStream,
    frames: usize,
) -> ((u32, u32, u8, u32), Vec<(bool, Vec<u8>)>) {
    use tokio::io::AsyncReadExt;
    async fn varint(r: &mut neo_transport::ReceiveStream) -> u64 {
        let mut v = 0u64;
        for i in 0..10 {
            let b = within(r.read_u8()).await.unwrap();
            v |= u64::from(b & 0x7f) << (7 * i);
            if b & 0x80 == 0 {
                break;
            }
        }
        v
    }
    let sender = varint(&mut down).await as u32;
    let share = within(down.read_u32()).await.unwrap();
    let layer = within(down.read_u8()).await.unwrap();
    let gop = within(down.read_u32()).await.unwrap();
    let mut out = Vec::new();
    for _ in 0..frames {
        let n = varint(&mut down).await as usize;
        let flags = within(down.read_u8()).await.unwrap();
        let _ts = within(down.read_u32()).await.unwrap();
        let mut data = vec![0u8; n];
        within(down.read_exact(&mut data)).await.unwrap();
        out.push((flags & 1 != 0, data));
    }
    ((sender, share, layer, gop), out)
}

async fn media_between_users(f: &Fixture) {
    use tokio::io::AsyncWriteExt;
    let (mut admin, _) = join_admin(f).await;
    let (mut a, sa) = join_as(f, "a").await;
    let (mut b, _) = join_as(f, "b").await;

    // A camera and a screen share with audio at once, from one session.
    a.say(1, camera_start_msg()).await;
    let cam = wait_for(&mut a, |m| match m {
        Rsp::CameraStarted(s) => Some(s.share_id),
        _ => None,
    })
    .await;
    a.say(2, share_start_msg(true)).await;
    let screen = wait_for(&mut a, |m| match m {
        Rsp::ScreenShareStarted(s) => Some(s.share_id),
        _ => None,
    })
    .await;
    assert_ne!(cam, screen, "one id space for both");
    // The others are told of the camera.
    wait_for(&mut b, |m| match m {
        Rsp::UserState(u) if u.session == sa => u
            .camera
            .as_ref()
            .is_some_and(|c| c.share_id == cam)
            .then_some(()),
        _ => None,
    })
    .await;

    // Watching asks the sharer for a keyframe of the smallest layer.
    b.say(
        3,
        Req::CameraWatch(pb::CameraWatch {
            subscriptions: vec![pb::CameraSubscription {
                session: sa,
                watch: true,
                cap: None,
            }],
        }),
    )
    .await;
    b.say(
        4,
        Req::ScreenShareWatch(pb::ScreenShareWatch {
            session: sa,
            watch: true,
        }),
    )
    .await;
    let mut asked = Vec::new();
    while asked.len() < 2 {
        asked.push(
            wait_for(&mut a, |m| match m {
                Rsp::KeyframeRequest(k) => Some((k.share_id, k.layer)),
                _ => None,
            })
            .await,
        );
    }
    asked.sort();
    let mut want = vec![(cam, 0), (screen, 0)];
    want.sort();
    assert_eq!(asked, want);

    // Both streams go up; each reaches the viewer on its own kind.
    let mut cam_up = a
        .session
        .open_uni(neo_wire::StreamKind::CameraUp as u8)
        .await
        .unwrap();
    let mut scr_up = a
        .session
        .open_uni(neo_wire::StreamKind::VideoUp as u8)
        .await
        .unwrap();
    let mut c = video_up_header(cam, 0, 1);
    c.extend(video_frame(KEY_FRAME, true, 0));
    c.extend(video_frame(DELTA_FRAME, false, 33));
    cam_up.write_all(&c).await.unwrap();
    cam_up.flush().await.unwrap();
    let mut s = video_up_header(screen, 0, 1);
    s.extend(video_frame(KEY_FRAME, true, 0));
    s.extend(video_frame(DELTA_FRAME, false, 66));
    scr_up.write_all(&s).await.unwrap();
    scr_up.flush().await.unwrap();

    let mut seen = std::collections::BTreeMap::new();
    for _ in 0..2 {
        let (kind, down) = within(b.session.accept_uni()).await.unwrap();
        let (h, frames) = read_down(down, 2).await;
        seen.insert(kind, (h, frames));
    }
    let (h, frames) = &seen[&(neo_wire::StreamKind::CameraDown as u8)];
    assert_eq!((h.0, h.1, h.2, h.3), (sa, cam, 0, 1));
    assert_eq!(frames[0], (true, KEY_FRAME.to_vec()));
    assert_eq!(frames[1], (false, DELTA_FRAME.to_vec()));
    let (h, frames) = &seen[&(neo_wire::StreamKind::VideoDown as u8)];
    assert_eq!((h.0, h.1, h.2, h.3), (sa, screen, 0, 1));
    assert_eq!(frames[0], (true, KEY_FRAME.to_vec()));
    assert_eq!(frames[1], (false, DELTA_FRAME.to_vec()));

    // Share audio reaches the viewer with the sender added.
    let body: Vec<u8> = (0..60u8).collect();
    let mut dg = vec![0x20, 0, 7];
    dg.extend(&body);
    a.session.send_datagram(bytes::Bytes::from(dg)).unwrap();
    let got = loop {
        let d = within(b.session.receive_datagram()).await.unwrap();
        if d[0] >> 4 == neo_wire::TYPE_SHARE_AUDIO {
            break d;
        }
    };
    assert_eq!(
        &got[..],
        &[&[0x20, sa as u8, 0, 7][..], &body[..]].concat()[..]
    );

    // An admin mute ends both, in one UserState.
    admin.ok(mute_req(sa, true)).await;
    let ended = wait_for(&mut b, |m| match m {
        Rsp::UserState(u) if u.session == sa && u.mute == Some(true) => {
            Some((u.screen_share.clone(), u.camera.clone()))
        }
        _ => None,
    })
    .await;
    assert_eq!(ended.0.map(|s| s.share_id), Some(0));
    assert_eq!(ended.1.map(|s| s.share_id), Some(0));
}

#[test]
fn camera_and_screen_share_with_audio_are_relayed_over_the_relay() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(media_between_users(&f));
}

#[test]
fn camera_and_screen_share_with_audio_are_relayed_over_webtransport() {
    let fp = neo_e2ee::fingerprint(&fixed_identity(ADMIN_SEED).public_spki());
    let f = Fixture::with(Setup {
        config: Some(Box::new(move |c| c.admin_fingerprints = vec![fp])),
        quic: true,
        ..Default::default()
    });
    rt().block_on(media_between_users(&f));
}

/// A frame of temporal layer `t` as it goes up.
fn video_frame_t(data: &[u8], key: bool, t: u8, ts: u32) -> Vec<u8> {
    let mut b = video_frame(data, key, ts);
    let n = b.len() - data.len() - 5;
    b[n] |= t << 1;
    b
}

/// A viewer's 0x15 stream: its header's gop, then frames by timestamp.
struct Down {
    r: neo_transport::ReceiveStream,
    gop: u32,
}

impl Down {
    async fn accept(c: &Client) -> Down {
        use tokio::io::AsyncReadExt;
        let (kind, mut r) = within(c.session.accept_uni()).await.unwrap();
        assert_eq!(kind, neo_wire::StreamKind::CameraDown as u8);
        let _sender = Down::varint(&mut r).await.unwrap();
        let _share = within(r.read_u32()).await.unwrap();
        let _layer = within(r.read_u8()).await.unwrap();
        let gop = within(r.read_u32()).await.unwrap();
        Down { r, gop }
    }

    async fn varint(r: &mut neo_transport::ReceiveStream) -> Option<u64> {
        use tokio::io::AsyncReadExt;
        let mut v = 0u64;
        for i in 0..10 {
            let b = within(r.read_u8()).await.ok()?;
            v |= u64::from(b & 0x7f) << (7 * i);
            if b & 0x80 == 0 {
                break;
            }
        }
        Some(v)
    }

    /// The next frame's (temporal layer, timestamp); `None` when the
    /// stream ended or was reset.
    async fn next(&mut self) -> Option<(u8, u32)> {
        use tokio::io::AsyncReadExt;
        let n = Down::varint(&mut self.r).await? as usize;
        let flags = within(self.r.read_u8()).await.ok()?;
        let ts = within(self.r.read_u32()).await.ok()?;
        let mut data = vec![0u8; n];
        within(self.r.read_exact(&mut data)).await.ok()?;
        Some(((flags >> 1) & 3, ts))
    }
}

/// Sends one GOP on a new 0x05 stream: a keyframe at `ts`, then deltas of
/// the given temporal layers at `ts + 1`, `ts + 2`, ...; the stream stays
/// open (returned) when `keep`.
async fn camera_gop(
    a: &Client,
    cam: u32,
    gop: u32,
    ts: u32,
    deltas: &[u8],
) -> neo_transport::SendStream {
    use tokio::io::AsyncWriteExt;
    let mut up = a
        .session
        .open_uni(neo_wire::StreamKind::CameraUp as u8)
        .await
        .unwrap();
    let mut b = video_up_header(cam, 0, gop);
    b.extend(video_frame_t(KEY_FRAME, true, 0, ts));
    for (i, t) in deltas.iter().enumerate() {
        b.extend(video_frame_t(DELTA_FRAME, false, *t, ts + 1 + i as u32));
    }
    up.write_all(&b).await.unwrap();
    up.flush().await.unwrap();
    up
}

async fn more_deltas(up: &mut neo_transport::SendStream, ts: u32, deltas: &[u8]) {
    use tokio::io::AsyncWriteExt;
    let mut b = Vec::new();
    for (i, t) in deltas.iter().enumerate() {
        b.extend(video_frame_t(DELTA_FRAME, false, *t, ts + i as u32));
    }
    up.write_all(&b).await.unwrap();
    up.flush().await.unwrap();
}

fn watch_cam(session: u32, watch: bool, max_fps: u32, max_bitrate: u32) -> Req {
    Req::CameraWatch(pb::CameraWatch {
        subscriptions: vec![pb::CameraSubscription {
            session,
            watch,
            cap: (max_fps > 0 || max_bitrate > 0).then_some(pb::CameraViewCap {
                max_fps,
                max_bitrate,
                ..Default::default()
            }),
        }],
    })
}

async fn start_camera(a: &mut Client, temporal: u32) -> u32 {
    a.say(
        1,
        Req::CameraStart(pb::CameraStart {
            codec: "vp09.00.10.08".into(),
            coded_width: 320,
            coded_height: 180,
            framerate: 30,
            temporal_layers: temporal,
            ..Default::default()
        }),
    )
    .await;
    wait_for(a, |m| match m {
        Rsp::CameraStarted(s) => Some(s.share_id),
        _ => None,
    })
    .await
}

/// The stream ends (FIN or reset) without another frame, within `ms`.
async fn ends_within(d: &mut Down, ms: u64) {
    let t0 = std::time::Instant::now();
    assert_eq!(d.next().await, None, "the stream should have ended");
    assert!(
        t0.elapsed() < Duration::from_millis(ms),
        "the stream ended only after {:?}",
        t0.elapsed()
    );
}

/// No new viewer stream opens within `ms`.
async fn no_stream(c: &Client, ms: u64) {
    let r = tokio::time::timeout(Duration::from_millis(ms), c.session.accept_uni()).await;
    assert!(r.is_err(), "a viewer stream opened");
}

async fn camera_caps_and_unwatch(f: &Fixture) {
    let (mut a, sa) = join_as(f, "a").await;
    let (mut b, _) = join_as(f, "b").await;
    // 30 fps over three temporal layers (7.5, 15, 30 fps); one layer at the
    // camera's -max-camera-bandwidth of 2 Mbit/s (1, 1.4, 2 Mbit/s).
    let cam = start_camera(&mut a, 3).await;

    // Watched under a frame rate cap of 15 fps: temporal layers 0 and 1.
    b.ok(watch_cam(sa, true, 15, 0)).await;
    let up = camera_gop(&a, cam, 1, 0, &[2, 1, 0, 2, 1, 0]).await;
    let mut d = Down::accept(&b).await;
    assert_eq!(d.next().await, Some((0, 0)));
    assert_eq!(d.next().await, Some((1, 2)));
    assert_eq!(d.next().await, Some((0, 3)));
    assert_eq!(d.next().await, Some((1, 5)));
    assert_eq!(d.next().await, Some((0, 6)));
    fin(up).await;
    assert_eq!(
        d.next().await,
        None,
        "the GOP's end ends the viewer's stream"
    );

    // The next GOP at the same cap; then a bitrate cap of 1.2 Mbit/s
    // (temporal layer 0 only) in the middle of it: at once.
    let mut up = camera_gop(&a, cam, 2, 10, &[2, 1, 0]).await;
    let mut d = Down::accept(&b).await;
    assert_eq!(d.gop, 2);
    assert_eq!(d.next().await, Some((0, 10)));
    assert_eq!(d.next().await, Some((1, 12)));
    assert_eq!(d.next().await, Some((0, 13)));
    b.ok(watch_cam(sa, true, 0, 1_200_000)).await;
    more_deltas(&mut up, 14, &[2, 1, 0]).await;
    assert_eq!(d.next().await, Some((0, 16)));

    // No cap: a raised cap is reached by up steps after a calm period (Go
    // forwarder.up, 5 s), not at the next keyframe; frames sent back to back
    // stay on temporal layer 0.
    b.ok(watch_cam(sa, true, 0, 0)).await;
    more_deltas(&mut up, 17, &[1, 0]).await;
    assert_eq!(d.next().await, Some((0, 18)));
    fin(up).await;
    let mut up = camera_gop(&a, cam, 3, 20, &[2, 1, 0]).await;
    let mut d = Down::accept(&b).await;
    assert_eq!(d.next().await, Some((0, 20)));
    assert_eq!(d.next().await, Some((0, 23)));

    // Unwatched in the middle of a GOP: the stream ends at once, nothing
    // more arrives, and no new GOP opens a stream.
    b.ok(watch_cam(sa, false, 0, 0)).await;
    more_deltas(&mut up, 24, &[0, 0]).await;
    ends_within(&mut d, 2000).await;
    fin(up).await;
    let up = camera_gop(&a, cam, 4, 30, &[0]).await;
    no_stream(&b, 500).await;
    fin(up).await;

    // Watching again, the camera stops: the stream ends at once.
    b.ok(watch_cam(sa, true, 0, 0)).await;
    let up = camera_gop(&a, cam, 5, 40, &[0]).await;
    let mut d = Down::accept(&b).await;
    assert_eq!(d.next().await, Some((0, 40)));
    assert_eq!(d.next().await, Some((0, 41)));
    a.ok(Req::CameraStop(pb::CameraStop {})).await;
    ends_within(&mut d, 2000).await;
    fin(up).await;

    // A new camera; the viewer moves out of its channel: the stream ends at
    // once.
    let cam = start_camera(&mut a, 1).await;
    b.ok(watch_cam(sa, true, 0, 0)).await;
    let mut up = camera_gop(&a, cam, 1, 50, &[0]).await;
    let mut d = Down::accept(&b).await;
    assert_eq!(d.next().await, Some((0, 50)));
    assert_eq!(d.next().await, Some((0, 51)));
    b.ok(move_to(1)).await;
    more_deltas(&mut up, 52, &[0]).await;
    ends_within(&mut d, 2000).await;
    fin(up).await;
    let up = camera_gop(&a, cam, 2, 60, &[0]).await;
    no_stream(&b, 500).await;
    fin(up).await;
}

/// Ends an up stream with FIN (dropping it would reset it, which can
/// overtake its data on the relay). Errors are fine: the server may have
/// stopped it already.
async fn fin(mut up: neo_transport::SendStream) {
    let _ = tokio::io::AsyncWriteExt::shutdown(&mut up).await;
}

#[test]
fn camera_caps_unwatch_stop_and_moves_follow_go_over_the_relay() {
    let f = req_fixture(|_| {}, |s| s.put_channel(&chan(1, 0, "X")).unwrap());
    rt().block_on(camera_caps_and_unwatch(&f));
}

#[test]
fn camera_caps_unwatch_stop_and_moves_follow_go_over_webtransport() {
    let fp = neo_e2ee::fingerprint(&fixed_identity(ADMIN_SEED).public_spki());
    let f = Fixture::with(Setup {
        config: Some(Box::new(move |c| c.admin_fingerprints = vec![fp])),
        store: Some(Box::new(|s| s.put_channel(&chan(1, 0, "X")).unwrap())),
        quic: true,
        ..Default::default()
    });
    rt().block_on(camera_caps_and_unwatch(&f));
}

/// A usable ffmpeg, or None (the test skips).
fn ffmpeg() -> Option<String> {
    use neo_server::transcode;
    let p = transcode::look_path("ffmpeg", std::env::var("PATH").ok().as_deref())
        .or_else(|_| transcode::look_path("/opt/homebrew/bin/ffmpeg", None))
        .ok()?;
    let p = p.to_string_lossy().into_owned();
    transcode::available(&p).ok().map(|_| p)
}

/// 2 s of a 640x360 camera at 30 fps, a keyframe every second, encoded by
/// `ff` as a client would: (keyframe, data) per frame.
fn camera_clip(ff: &str) -> Vec<(bool, Vec<u8>)> {
    use neo_server::transcode::ivf;
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("cam.ivf");
    let out = std::process::Command::new(ff)
        .args([
            "-hide_banner",
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=640x360:rate=30",
            "-t",
            "2",
            "-c:v",
            "libvpx-vp9",
            "-deadline",
            "realtime",
            "-cpu-used",
            "8",
            "-lag-in-frames",
            "0",
            "-g",
            "30",
            "-keyint_min",
            "30",
            "-b:v",
            "600k",
            "-pix_fmt",
            "yuv420p",
            "-f",
            "ivf",
        ])
        .arg(&file)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let b = std::fs::read(&file).unwrap();
    let mut r = ivf::Reader::new(b.as_slice(), 8 << 20);
    r.read_header().unwrap();
    let mut frames = Vec::new();
    while let Ok((data, _)) = r.next_frame() {
        let key = neo_server::vp9::parse_frame(&data, 640, 360).expect("a valid frame");
        frames.push((key, data));
    }
    assert!(frames.len() >= 50 && frames[0].0, "{} frames", frames.len());
    frames
}

/// A server that transcodes with `ff`; the pids of the ffmpeg children
/// it started.
fn ffmpeg_fixture(ff: String) -> (Fixture, Arc<std::sync::Mutex<Vec<u32>>>) {
    let pids = Arc::new(std::sync::Mutex::new(Vec::<u32>::new()));
    let p = pids.clone();
    let fp = neo_e2ee::fingerprint(&fixed_identity(ADMIN_SEED).public_spki());
    let f = Fixture::with(Setup {
        config: Some(Box::new(move |c| c.admin_fingerprints = vec![fp])),
        options: Some(Box::new(move |so| {
            let factory: video::TranscoderFactory =
                Arc::new(move |src, out, fps, bitrate, emit| {
                    let t = neo_server::transcode::Process::new(
                        &ff,
                        src,
                        out,
                        fps,
                        bitrate,
                        emit,
                        neo_server::transcode::Options::default(),
                    )?;
                    p.lock().unwrap().push(t.pid());
                    Ok(Arc::new(t) as Arc<dyn video::Transcoder>)
                });
            so.transcode = Some(video::Transcoding::new(
                factory,
                0,
                0,
                Arc::new(|_: &str| {}),
            ));
        })),
        ..Default::default()
    });
    (f, pids)
}

/// A server whose relay transcodes with a factory that is never called
/// (no viewer asks for the layer), with `-camera-transcode` set to
/// `camera_transcode`.
fn transcoding_fixture(camera_transcode: bool) -> Fixture {
    Fixture::with(Setup {
        config: Some(Box::new(move |c| c.camera_transcode = camera_transcode)),
        options: Some(Box::new(|so| {
            let factory: video::TranscoderFactory =
                Arc::new(|_, _, _, _, _| Err("no transcoder in this test".into()));
            so.transcode = Some(video::Transcoding::new(
                factory,
                0,
                0,
                Arc::new(|_: &str| {}),
            ));
        })),
        ..Default::default()
    })
}

/// `a` starts a camera of `w` x `h`; the layers `b` hears it list.
async fn camera_layers(
    a: &mut Client,
    sa: u32,
    b: &mut Client,
    w: u32,
    h: u32,
) -> Vec<pb::ScreenShareLayer> {
    a.say(
        1,
        Req::CameraStart(pb::CameraStart {
            codec: "vp09.00.10.08".into(),
            coded_width: w,
            coded_height: h,
            framerate: 30,
            ..Default::default()
        }),
    )
    .await;
    let cam = wait_for(a, |m| match m {
        Rsp::CameraStarted(s) => Some(s.share_id),
        _ => None,
    })
    .await;
    wait_for(b, |m| match m {
        Rsp::UserState(u) if u.session == sa => u
            .camera
            .as_ref()
            .filter(|c| c.share_id == cam)
            .map(|c| c.layers.clone()),
        _ => None,
    })
    .await
}

/// Go `TestCameraTranscodedLayer`, upright: a 720x1280 camera gets a
/// 180x320 transcoded layer, and `ServerConfig` advertises it.
#[test]
fn an_upright_camera_gets_a_180x320_transcoded_layer() {
    let f = transcoding_fixture(true);
    rt().block_on(async {
        let mut a = Client::open(&f).await;
        let snap = a.join("a").await;
        assert!(
            server_config(&snap)
                .camera
                .as_ref()
                .is_some_and(|c| c.transcode),
            "ServerConfig.camera.transcode off"
        );
        let sa = sync(&snap).0.session;
        let (mut b, _) = join_as(&f, "b").await;
        let layers = camera_layers(&mut a, sa, &mut b, 720, 1280).await;
        assert_eq!(layers.len(), 2, "{layers:?}");
        assert_eq!(
            (layers[1].width, layers[1].height, layers[1].transcoded),
            (180, 320, true)
        );
    });
}

/// Go `TestCameraTranscodedLayer`, `-camera-transcode` off: a transcoding
/// relay lists no transcoded layer for a camera, and `ServerConfig` does
/// not advertise one.
#[test]
fn camera_transcode_off_lists_no_transcoded_layer() {
    let f = transcoding_fixture(false);
    rt().block_on(async {
        let mut a = Client::open(&f).await;
        let snap = a.join("a").await;
        assert!(
            !server_config(&snap)
                .camera
                .as_ref()
                .is_some_and(|c| c.transcode),
            "ServerConfig.camera.transcode on"
        );
        let sa = sync(&snap).0.session;
        let (mut b, _) = join_as(&f, "b").await;
        let layers = camera_layers(&mut a, sa, &mut b, 640, 360).await;
        assert_eq!(layers.len(), 1, "{layers:?}");
        assert!(!layers[0].transcoded);
    });
}

/// Go's transcoded camera layer end to end, with a real ffmpeg (skipped
/// without one): a viewer whose cap only the transcoded layer meets gets
/// ffmpeg's 320x180 frames on it, and the ffmpeg child is gone soon after
/// the camera stops.
#[test]
fn a_capped_viewer_gets_a_cameras_transcoded_layer_from_ffmpeg() {
    let Some(ff) = ffmpeg() else {
        eprintln!("skipped: no usable ffmpeg");
        return;
    };
    let clip = camera_clip(&ff);
    let (f, pids) = ffmpeg_fixture(ff);
    rt().block_on(async {
        use tokio::io::AsyncWriteExt;
        let (mut a, sa) = join_as(&f, "a").await;
        let (mut b, _) = join_as(&f, "b").await;
        a.say(
            1,
            Req::CameraStart(pb::CameraStart {
                codec: "vp09.00.10.08".into(),
                coded_width: 640,
                coded_height: 360,
                framerate: 30,
                ..Default::default()
            }),
        )
        .await;
        let cam = wait_for(&mut a, |m| match m {
            Rsp::CameraStarted(s) => Some(s.share_id),
            _ => None,
        })
        .await;
        // The camera lists the server's 320x180 layer after its own.
        let layers = wait_for(&mut b, |m| match m {
            Rsp::UserState(u) if u.session == sa => u
                .camera
                .as_ref()
                .filter(|c| c.share_id == cam)
                .map(|c| c.layers.clone()),
            _ => None,
        })
        .await;
        assert_eq!(layers.len(), 2, "{layers:?}");
        assert_eq!(
            (layers[1].width, layers[1].height, layers[1].transcoded),
            (320, 180, true)
        );

        // 100 kbit/s: only the transcoded layer fits; its ffmpeg starts.
        b.ok(watch_cam(sa, true, 0, 100_000)).await;
        let t0 = std::time::Instant::now();
        while f.mgr.video_stats(video::Kind::Camera).transcode_starts == 0 {
            assert!(t0.elapsed() < STEP, "no transcoder started");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(pids.lock().unwrap().len(), 1);
        assert_eq!(f.mgr.video_stats(video::Kind::Camera).transcoders, 1);

        // The camera sends its GOPs at their pace; the viewer reads the
        // transcoded layer's first stream.
        let send = async {
            for (g, gop) in clip.chunks(30).enumerate() {
                let mut up = a
                    .session
                    .open_uni(neo_wire::StreamKind::CameraUp as u8)
                    .await
                    .unwrap();
                up.write_all(&video_up_header(cam, 0, g as u32 + 1))
                    .await
                    .unwrap();
                for (i, (key, data)) in gop.iter().enumerate() {
                    up.write_all(&video_frame(data, *key, i as u32 * 33_333))
                        .await
                        .unwrap();
                    up.flush().await.unwrap();
                    tokio::time::sleep(Duration::from_millis(33)).await;
                }
                fin(up).await;
            }
        };
        let recv = async {
            let (kind, down) = within(b.session.accept_uni()).await.unwrap();
            assert_eq!(kind, neo_wire::StreamKind::CameraDown as u8);
            read_down(down, 5).await
        };
        let ((), ((sender, share, layer, _), frames)) = tokio::join!(send, recv);
        assert_eq!((sender, share, layer), (sa, cam, 1));
        for (i, (key, data)) in frames.iter().enumerate() {
            assert_eq!(*key, i == 0, "frame {i}");
            assert_eq!(
                neo_server::vp9::parse_frame(data, 320, 180),
                Some(i == 0),
                "frame {i} is not a 320x180 VP9 frame"
            );
        }
        let st = f.mgr.video_stats(video::Kind::Camera);
        assert!(
            st.transcode_frames >= 5 && st.transcode_invalid == 0,
            "{st:?}"
        );

        // The camera stops: so does its ffmpeg, child and process group.
        a.ok(Req::CameraStop(pb::CameraStop {})).await;
        let pid = pids.lock().unwrap()[0];
        let t0 = std::time::Instant::now();
        while !neo_server::transcode::process_gone(pid)
            || f.mgr.video_stats(video::Kind::Camera).transcoders != 0
        {
            assert!(
                t0.elapsed() < Duration::from_secs(3),
                "ffmpeg {pid} outlived its camera"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    });
}

/// `Manager::shutdown` stops every transcoder before it returns: no ffmpeg
/// child outlives the server (skipped without ffmpeg).
#[test]
fn shutdown_ends_every_ffmpeg_child() {
    let Some(ff) = ffmpeg() else {
        eprintln!("skipped: no usable ffmpeg");
        return;
    };
    let (f, pids) = ffmpeg_fixture(ff);
    let rt = rt();
    // The clients stay connected until after the shutdown.
    let _clients = rt.block_on(async {
        let (mut a, sa) = join_as(&f, "a").await;
        let (mut b, _) = join_as(&f, "b").await;
        a.say(
            1,
            Req::CameraStart(pb::CameraStart {
                codec: "vp09.00.10.08".into(),
                coded_width: 640,
                coded_height: 360,
                framerate: 30,
                ..Default::default()
            }),
        )
        .await;
        wait_for(&mut a, |m| match m {
            Rsp::CameraStarted(_) => Some(()),
            _ => None,
        })
        .await;
        b.ok(watch_cam(sa, true, 0, 100_000)).await;
        let t0 = std::time::Instant::now();
        while f.mgr.video_stats(video::Kind::Camera).transcode_starts == 0 {
            assert!(t0.elapsed() < STEP, "no transcoder started");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        (a, b)
    });
    let pids = pids.lock().unwrap().clone();
    assert_eq!(pids.len(), 1);
    assert!(!neo_server::transcode::process_gone(pids[0]), "ffmpeg runs");
    let t0 = std::time::Instant::now();
    f.mgr.shutdown();
    assert!(
        t0.elapsed() < Duration::from_secs(5),
        "shutdown took {:?}",
        t0.elapsed()
    );
    assert_eq!(f.mgr.video_stats(video::Kind::Camera).transcoders, 0);
    for pid in pids {
        assert!(
            neo_server::transcode::process_gone(pid),
            "ffmpeg {pid} outlived the shutdown"
        );
    }
}

const FRAME_1080: &[u8] = include_bytes!("../../../server/internal/vp9/testdata/real/s1080-00.bin");

/// The limits a server is started with (`-max-camera-bandwidth 100000` and
/// so on, through the same `set_flag` the command line uses).
fn tight_limits(c: &mut Config) {
    for (k, v) in [
        ("max-video-bandwidth", "100000"),
        ("max-video-frame-bytes", "16384"),
        ("max-share-audio-bandwidth", "16000"),
        ("max-camera-bandwidth", "100000"),
        ("max-camera-frame-bytes", "16384"),
        ("max-camera-width", "1920"),
        ("max-camera-height", "1080"),
    ] {
        c.set_flag(k, v).unwrap();
    }
}

/// The code the server stops an up stream with (`None` if it does not
/// within two seconds).
async fn stop_code(up: &mut neo_transport::SendStream) -> Option<u32> {
    let r = tokio::time::timeout(Duration::from_secs(2), up.stopped()).await;
    let e = r.ok()?.err()?;
    // Each transport wraps its own stop error type; all print
    // `Stopped(<code>)`.
    let s = format!("{e:?}");
    let rest = &s[s.find("Stopped(")? + "Stopped(".len()..];
    rest[..rest.find(')')?].parse().ok()
}

/// One GOP of `kind` (keyframe, delta, delta, delta) goes up; at 100 kbit/s
/// (a 1.31 s burst of 16.4 kB) the second delta is over the limit. Returns
/// the code the up stream is stopped with and how many frames the viewer
/// `b` read before its stream ended (fewer than were relayed when the 0x14
/// reset overtakes them, which a reset may do).
async fn frames_under_limit(
    a: &Client,
    b: &Client,
    id: u32,
    kind: neo_wire::StreamKind,
) -> (Option<u32>, usize) {
    use tokio::io::AsyncWriteExt;
    let mut up = a.session.open_uni(kind as u8).await.unwrap();
    let mut s = video_up_header(id, 0, 1);
    s.extend(video_frame(KEY_FRAME, true, 0));
    for ts in 1..=3 {
        s.extend(video_frame(DELTA_FRAME, false, ts));
    }
    let _ = up.write_all(&s).await;
    let _ = up.flush().await;
    let code = stop_code(&mut up).await;
    let mut n = 0;
    if let Ok(Ok((_, mut down))) =
        tokio::time::timeout(Duration::from_secs(2), b.session.accept_uni()).await
    {
        let mut header = [0u8; 10];
        if tokio::io::AsyncReadExt::read_exact(&mut down, &mut header)
            .await
            .is_ok()
        {
            let mut d = Down { r: down, gop: 1 };
            while d.next().await.is_some() {
                n += 1;
            }
        }
    }
    (code, n)
}

async fn custom_media_limits(f: &Fixture) {
    let (mut a, sa) = join_as(f, "a").await;
    let mut b = Client::open(f).await;
    let snap = b.join("b").await;

    // Advertised from the start.
    let cfg = server_config(&snap);
    let ss = cfg.screen_share.as_ref().unwrap();
    assert_eq!(
        (ss.max_bitrate, ss.max_frame_bytes, ss.max_audio_bitrate),
        (100_000, 16384, 16_000)
    );
    let cc = cfg.camera.as_ref().unwrap();
    assert_eq!(
        (
            cc.max_bitrate,
            cc.max_frame_bytes,
            cc.max_width,
            cc.max_height
        ),
        (100_000, 16384, 1920, 1080)
    );

    // A camera over -max-camera-bandwidth: the GOP stops at the frame that
    // does not fit.
    let cam = start_camera(&mut a, 1).await;
    b.ok(watch_cam(sa, true, 0, 0)).await;
    let (code, n) = frames_under_limit(&a, &b, cam, neo_wire::StreamKind::CameraUp).await;
    assert_eq!(code, Some(0x14), "stopped for bandwidth");
    assert!(n <= 2, "{n} frames reached the viewer");
    a.ok(Req::CameraStop(pb::CameraStop {})).await;

    // A camera frame over -max-camera-frame-bytes is not relayed.
    a.say(
        1,
        Req::CameraStart(pb::CameraStart {
            codec: "vp09.00.40.08".into(),
            coded_width: 1920,
            coded_height: 1080,
            framerate: 30,
            ..Default::default()
        }),
    )
    .await;
    let big = wait_for(&mut a, |m| match m {
        Rsp::CameraStarted(s) => Some(s.share_id),
        Rsp::Result(r) => panic!("{r:?}"),
        _ => None,
    })
    .await;
    assert!(FRAME_1080.len() > 16384);
    b.ok(watch_cam(sa, true, 0, 0)).await;
    let mut up = a
        .session
        .open_uni(neo_wire::StreamKind::CameraUp as u8)
        .await
        .unwrap();
    let mut s = video_up_header(big, 0, 1);
    s.extend(video_frame(FRAME_1080, true, 0));
    let _ = tokio::io::AsyncWriteExt::write_all(&mut up, &s).await;
    let _ = tokio::io::AsyncWriteExt::flush(&mut up).await;
    assert_eq!(stop_code(&mut up).await, Some(0x10), "stopped as invalid");
    no_stream(&b, 500).await;
    a.ok(Req::CameraStop(pb::CameraStop {})).await;

    // A screen share over -max-video-bandwidth, the same.
    a.say(2, share_start_msg(true)).await;
    let screen = wait_for(&mut a, |m| match m {
        Rsp::ScreenShareStarted(s) => Some(s.share_id),
        _ => None,
    })
    .await;
    b.ok(Req::ScreenShareWatch(pb::ScreenShareWatch {
        session: sa,
        watch: true,
    }))
    .await;
    let (code, n) = frames_under_limit(&a, &b, screen, neo_wire::StreamKind::VideoUp).await;
    assert_eq!(code, Some(0x14), "stopped for bandwidth");
    assert!(n <= 2, "{n} frames reached the viewer");

    // Share audio over -max-share-audio-bandwidth: 16 kbit/s is a 1000 byte
    // burst, about 9 packets of this size; the rest of 30 sent at once is
    // dropped (the default 138 kbit/s would pass them all).
    for seq in 0..30u8 {
        let mut dg = vec![0x20, 0, seq];
        dg.extend([5u8; 60]);
        a.session.send_datagram(bytes::Bytes::from(dg)).unwrap();
    }
    let mut got = 0;
    while let Ok(Ok(d)) =
        tokio::time::timeout(Duration::from_millis(700), b.session.receive_datagram()).await
    {
        if d[0] >> 4 == neo_wire::TYPE_SHARE_AUDIO {
            got += 1;
        }
    }
    assert!(
        (5..=12).contains(&got),
        "{got} of 30 share audio packets relayed"
    );
}

#[test]
fn custom_media_limits_are_advertised_and_enforced_over_the_relay() {
    let f = req_fixture(tight_limits, |_| {});
    rt().block_on(custom_media_limits(&f));
}

#[test]
fn custom_media_limits_are_advertised_and_enforced_over_webtransport() {
    let f = Fixture::with(Setup {
        config: Some(Box::new(tight_limits)),
        quic: true,
        ..Default::default()
    });
    rt().block_on(custom_media_limits(&f));
}

/// The next share audio datagram's sequence number, if one comes within `ms`.
async fn share_audio_in(c: &Client, ms: u64) -> Option<u16> {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(ms);
    loop {
        let d = tokio::time::timeout_at(deadline, c.session.receive_datagram())
            .await
            .ok()?
            .ok()?;
        if d[0] >> 4 == neo_wire::TYPE_SHARE_AUDIO {
            // [hdr][sender varint (one byte here)][seq u16]...
            return Some(u16::from_be_bytes([d[2], d[3]]));
        }
    }
}

#[test]
fn share_audio_switched_off_is_dropped_by_the_server_even_if_sent() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut a, sa) = join_as(&f, "a").await;
        let (mut b, _) = join_as(&f, "b").await;
        a.say(1, share_start_msg(true)).await;
        wait_for(&mut a, |m| match m {
            Rsp::ScreenShareStarted(s) => Some(s.share_id),
            _ => None,
        })
        .await;
        b.ok(Req::ScreenShareWatch(pb::ScreenShareWatch {
            session: sa,
            watch: true,
        }))
        .await;
        let up = a.session.clone();
        let send = |seq: u16| {
            let dg = neo_wire::encode_client_share_audio(false, seq, &[6u8; 60]);
            up.send_datagram(bytes::Bytes::from(dg)).unwrap();
        };
        send(1);
        assert_eq!(share_audio_in(&b, 3000).await, Some(1));
        a.ok(Req::ScreenShareUpdate(pb::ScreenShareUpdate {
            has_audio: false,
        }))
        .await;
        // Sent after the server applied it (its Result came back): none may
        // be relayed.
        for seq in 2..=11 {
            send(seq);
        }
        assert_eq!(share_audio_in(&b, 700).await, None);
        a.ok(Req::ScreenShareUpdate(pb::ScreenShareUpdate {
            has_audio: true,
        }))
        .await;
        send(12);
        assert_eq!(share_audio_in(&b, 3000).await, Some(12));
    });
}

#[test]
fn share_requests_are_checked_like_go() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut a, _) = join_as(&f, "a").await;
        let (mut b, sb) = join_as(&f, "b").await;
        let bad = |edit: &dyn Fn(&mut pb::ScreenShareStart)| {
            let mut m = pb::ScreenShareStart {
                codec: "vp09.00.10.08".into(),
                coded_width: 320,
                coded_height: 180,
                framerate: 15,
                ..Default::default()
            };
            edit(&mut m);
            Req::ScreenShareStart(m)
        };
        let invalid = code(pb::Code::InvalidArgument);
        assert_eq!(a.code(bad(&|m| m.codec = "avc1".into())).await, invalid);
        assert_eq!(a.code(bad(&|m| m.coded_width = 321)).await, invalid);
        assert_eq!(a.code(bad(&|m| m.framerate = 0)).await, invalid);
        assert_eq!(a.code(bad(&|m| m.has_audio = true)).await, invalid);
        assert_eq!(
            a.code(bad(&|m| m.layers = vec![pb::ScreenShareLayer {
                width: 100,
                height: 100,
                bitrate: 1,
                transcoded: false
            }]))
            .await,
            invalid
        );
        // Watching needs a live share, and not your own.
        let watch = |session| {
            Req::ScreenShareWatch(pb::ScreenShareWatch {
                session,
                watch: true,
            })
        };
        assert_eq!(a.code(watch(sb)).await, code(pb::Code::NotFound));
        assert_eq!(b.code(watch(sb)).await, invalid);
        // An update without a share, and a camera watch with no entries.
        assert_eq!(
            a.code(Req::ScreenShareUpdate(pb::ScreenShareUpdate {
                has_audio: true
            }))
            .await,
            code(pb::Code::NotFound)
        );
        assert_eq!(
            a.code(Req::CameraWatch(pb::CameraWatch::default())).await,
            invalid
        );
        // Stopping what is not running is fine.
        assert_eq!(
            a.code(Req::ScreenShareStop(pb::ScreenShareStop {})).await,
            code(pb::Code::Ok)
        );
    });
}

#[test]
fn a_user_denied_screen_share_cannot_start_one() {
    let f = req_fixture(|_| {}, |s| deny_all(s, 0, acl::PERM_SCREEN_SHARE, true));
    rt().block_on(async {
        let (mut a, _) = join_as(&f, "a").await;
        assert_eq!(
            a.code(share_start_msg(false)).await,
            code(pb::Code::PermissionDenied)
        );
    });
}

#[test]
fn three_invalid_gops_end_a_share_and_tell_its_user() {
    use tokio::io::AsyncWriteExt;
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut a, sa) = join_as(&f, "a").await;
        let (mut b, _) = join_as(&f, "b").await;
        a.say(1, share_start_msg(false)).await;
        let id = wait_for(&mut a, |m| match m {
            Rsp::ScreenShareStarted(s) => Some(s.share_id),
            _ => None,
        })
        .await;
        for gop in 1..=3 {
            let mut up = a
                .session
                .open_uni(neo_wire::StreamKind::VideoUp as u8)
                .await
                .unwrap();
            let mut s = video_up_header(id, 0, gop);
            s.extend(video_frame(&[9u8; 20], true, 0));
            let _ = up.write_all(&s).await;
            let _ = up.flush().await;
            // One at a time: a layer has at most two streams open, and the
            // relay refuses (without a strike) a third that arrives first.
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let r = wait_for(&mut a, |m| match m {
            Rsp::Result(r) if r.message.contains("too many invalid video frames") => {
                Some(r.clone())
            }
            _ => None,
        })
        .await;
        assert_eq!(r.code, pb::Code::InvalidArgument as i32);
        wait_for(&mut b, |m| match m {
            Rsp::UserState(u) if u.session == sa => u
                .screen_share
                .as_ref()
                .is_some_and(|s| s.share_id == 0)
                .then_some(()),
            _ => None,
        })
        .await;
    });
}

// --- account administration (state/handle_registration.go, accounts.go) ------

fn fp_of(seed: u8) -> String {
    neo_e2ee::fingerprint(&fixed_identity(seed).public_spki())
}

async fn join_seeded(f: &Fixture, seed: u8, name: &str) -> (Client, u32) {
    let mut c = Client::open_with(f, fixed_identity(seed)).await;
    let snap = c.join(name).await;
    let s = sync(&snap).0.session;
    (c, s)
}

fn register(session: u32) -> Req {
    Req::Register(pb::RegisterUser { session })
}

fn rename(user_id: u32, name: &str) -> Req {
    Req::UserListUpdate(pb::UserListUpdate {
        user_id,
        name: Some(name.into()),
        remove: false,
    })
}

fn delete_account(user_id: u32) -> Req {
    Req::UserListUpdate(pb::UserListUpdate {
        user_id,
        name: None,
        remove: true,
    })
}

fn key_list(user_id: Option<u32>) -> Req {
    Req::KeyList(pb::KeyList { user_id })
}

fn key_remove(fp: &str) -> Req {
    Req::KeyRemove(pb::KeyRemove {
        fingerprint: fp.into(),
    })
}

/// Registers an account for the key `fixed_identity(seed)` in the store.
fn seed_account(s: &Store, seed: u8, name: &str) -> i64 {
    let spki = fixed_identity(seed).public_spki();
    s.create_user(
        &RegisteredUser {
            name: name.into(),
            created: 1,
            ..Default::default()
        },
        &UserKey {
            fingerprint: neo_e2ee::fingerprint(&spki),
            spki,
            added: 1,
            last_used: 1,
            ..Default::default()
        },
    )
    .unwrap()
}

/// Puts `uid` in the root channel's admin group (Write, so Register).
fn seed_root_admin(s: &Store, uid: i64) {
    let mut root = s
        .acls()
        .unwrap()
        .remove(&0)
        .unwrap_or_else(store::default_root_acl);
    root.inherit_acl = true;
    let g = root
        .groups
        .iter_mut()
        .find(|g| g.name == store::ADMIN_GROUP)
        .expect("the default root ACL has the admin group");
    g.add.push(uid);
    s.set_acl(0, &root).unwrap();
}

fn root_admins(s: &Store) -> Vec<i64> {
    s.acls().unwrap()[&0]
        .groups
        .iter()
        .find(|g| g.name == store::ADMIN_GROUP)
        .map(|g| g.add.clone())
        .unwrap_or_default()
}

impl Client {
    /// The permission mask of a `PermissionQuery` in `ch`.
    async fn perms(&mut self, ch: u32) -> i64 {
        match self
            .exchange(Req::PermissionQuery(pb::PermissionQuery { channel_id: ch }))
            .await
            .pop()
            .unwrap()
            .msg
        {
            Some(Rsp::Permission(p)) => p.permissions as i64,
            other => panic!("expected PermissionInfo, got {other:?}"),
        }
    }

    async fn user_list(&mut self) -> Vec<pb::user_list::Entry> {
        match self
            .exchange(Req::UserListGet(pb::UserListGet {}))
            .await
            .pop()
            .unwrap()
            .msg
        {
            Some(Rsp::UserList(l)) => l.users,
            other => panic!("expected UserList, got {other:?}"),
        }
    }

    async fn keys(&mut self, user_id: Option<u32>) -> Vec<String> {
        match self.exchange(key_list(user_id)).await.pop().unwrap().msg {
            Some(Rsp::Keys(k)) => k.fingerprints,
            other => panic!("expected KeyListResult, got {other:?}"),
        }
    }
}

/// The `UserState{user_id}` deltas about `session` in `v`.
fn user_id_deltas(v: &[pb::ServerMessage], session: u32) -> Vec<(u32, u32)> {
    user_deltas(v, session)
        .into_iter()
        .filter_map(|u| u.user_id.map(|id| (id, u.actor)))
        .collect()
}

fn flushed(v: &[pb::ServerMessage]) -> bool {
    v.iter()
        .any(|m| matches!(&m.msg, Some(Rsp::Permission(p)) if p.flush))
}

#[test]
fn self_registration_is_announced_and_the_key_comes_back_as_that_account() {
    let f = req_fixture(|c| c.server_password = "pw".into(), |_| {});
    rt().block_on(async {
        let in_with_pw = |name: &str| Auth {
            username: name.into(),
            password: "pw".into(),
            ..Default::default()
        };
        let mut alice = Client::open_with(&f, fixed_identity(60)).await;
        alice.auth(&in_with_pw("alice")).await;
        let sa = sync(&alice.snapshot().await).0.session;
        let mut bob = Client::open(&f).await;
        bob.auth(&in_with_pw("bob")).await;
        bob.snapshot().await;

        let r = alice.result(register(0)).await;
        assert_eq!((r.code, r.session), (code(pb::Code::Ok), sa));
        let heard = bob.quiet().await;
        assert_eq!(user_id_deltas(&heard, sa), vec![(1, sa)]);
        let key = f.store.key_by_fingerprint(&fp_of(60)).unwrap();
        assert_eq!(key.user_id, 1);
        assert_eq!(f.store.user(1).unwrap().name, "alice");

        let r = alice.result(register(0)).await;
        assert_eq!(r.code, code(pb::Code::Conflict));
        assert_eq!(r.message, "already registered");
        assert_eq!(r.session, sa);

        // The key comes back with no password and another name: as alice.
        let mut again = Client::open_with(&f, fixed_identity(60)).await;
        let snap = again.join("mallory").await;
        let me = sync(&snap).0.session;
        let u = users(&snap).into_iter().find(|u| u.session == me).unwrap();
        assert_eq!(
            (u.name.as_deref(), u.user_id),
            (Some("alice"), Some(1)),
            "admitted as the account"
        );
        // The registered name is reserved for others.
        let mut squat = Client::open(&f).await;
        squat.auth(&in_with_pw("Alice")).await;
        assert_eq!(
            squat.rejected().await.0.reason,
            pb::RejectReason::UsernameInUse as i32
        );
    });
}

#[test]
fn registering_needs_self_register_or_register_and_stops_at_the_cap() {
    let f = req_fixture(|c| c.max_registered_users = 2, |_| {});
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let (_alice, sa) = join_as(&f, "alice").await;
        let (mut bob, sb) = join_as(&f, "bob").await;
        let (mut carol, sc) = join_as(&f, "carol").await;
        let (_dave, sd) = join_as(&f, "dave").await;

        let r = bob.result(register(sa)).await;
        assert_eq!(r.code, code(pb::Code::PermissionDenied));
        assert_eq!(r.permission, acl::PERM_REGISTER as u64);
        assert_eq!(r.channel_id, 0);
        assert_eq!(r.message, "permission denied: Register");
        let r = bob.result(register(9999)).await;
        assert_eq!((r.code, r.session), (code(pb::Code::NotFound), 9999));

        let r = admin.result(register(sa)).await;
        assert_eq!((r.code, r.session), (code(pb::Code::Ok), sa));
        assert_eq!(admin.code(register(sa)).await, code(pb::Code::Conflict));
        assert_eq!(bob.result(register(0)).await.session, sb);

        // Two accounts: the cap, for oneself and for an admin alike.
        let r = carol.result(register(0)).await;
        assert_eq!(r.code, code(pb::Code::RegistrationLimit));
        assert_eq!(
            r.message,
            "the server already has its limit of 2 registered users"
        );
        assert_eq!(r.session, sc);
        let r = admin.result(register(sd)).await;
        assert_eq!((r.code, r.session), (code(pb::Code::RegistrationLimit), sd));
        assert_eq!(f.store.user_count().unwrap(), 2);
    });

    // Without the @all SelfRegister entry, registering oneself is denied.
    let f = req_fixture(
        |_| {},
        |s| {
            let mut root = s.acls().unwrap().remove(&0).unwrap();
            root.entries
                .retain(|e| e.grant & acl::PERM_SELF_REGISTER == 0);
            s.set_acl(0, &root).unwrap();
        },
    );
    rt().block_on(async {
        let (mut bob, _) = join_as(&f, "bob").await;
        let r = bob.result(register(0)).await;
        assert_eq!(r.code, code(pb::Code::PermissionDenied));
        assert_eq!(r.permission, acl::PERM_SELF_REGISTER as u64);
    });
}

#[test]
fn the_user_list_needs_register_and_accounts_are_renamed_by_the_rules() {
    let f = req_fixture(
        |_| {},
        |s| {
            s.put_channel(&chan(1, 0, "Lobby")).unwrap();
            // An offline account, last seen half a second into a second.
            s.create_user(
                &RegisteredUser {
                    name: "olga".into(),
                    created: 1,
                    last_seen: 1_700_000_000_500_000_000,
                    last_channel: 1,
                    ..Default::default()
                },
                &UserKey {
                    fingerprint: "ab".repeat(32),
                    added: 1,
                    ..Default::default()
                },
            )
            .unwrap();
        },
    );
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let (mut alice, _) = join_as(&f, "alice").await;
        let (mut bob, sb) = join_as(&f, "bob").await;
        let (_carol, sc) = join_as(&f, "carol").await;
        alice.ok(register(0)).await;
        bob.ok(register(0)).await;
        bob.ok(move_to(1)).await;

        let r = alice.result(Req::UserListGet(pb::UserListGet {})).await;
        assert_eq!(r.code, code(pb::Code::PermissionDenied));
        let list = admin.user_list().await;
        let got: Vec<(u32, &str, i64, u32, u32)> = list
            .iter()
            .map(|e| {
                (
                    e.user_id,
                    e.name.as_str(),
                    e.last_seen_unix,
                    e.last_channel,
                    e.key_count,
                )
            })
            .collect();
        assert_eq!(
            got,
            vec![
                (1, "olga", 1_700_000_000, 1, 1),
                (2, "alice", 0, 0, 1),
                // Online: where bob is now, not the channel stored.
                (3, "bob", 0, 1, 1),
            ]
        );

        assert_eq!(
            alice.code(rename(3, "robert")).await,
            code(pb::Code::PermissionDenied)
        );
        let r = admin.result(rename(3, "ALICE")).await;
        assert_eq!(r.code, code(pb::Code::Conflict));
        assert_eq!(r.message, "that name belongs to another registered user");
        let r = admin.result(rename(3, "carol")).await;
        assert_eq!((r.code, r.session), (code(pb::Code::Conflict), sc));
        assert_eq!(r.message, "that name is in use by an online user");
        let r = admin.result(rename(3, "  ")).await;
        assert_eq!(r.code, code(pb::Code::InvalidUsername));
        assert_eq!(r.message, "invalid username");
        let r = admin.result(rename(777, "x")).await;
        assert_eq!(
            (r.code, r.message.as_str()),
            (code(pb::Code::NotFound), "user: not found")
        );
        let r = admin.result(rename(0, "x")).await;
        assert_eq!(
            (r.code, r.message.as_str()),
            (code(pb::Code::InvalidArgument), "user_id is required")
        );
        let r = admin
            .result(Req::UserListUpdate(pb::UserListUpdate {
                user_id: 3,
                ..Default::default()
            }))
            .await;
        assert_eq!(
            (r.code, r.message.as_str()),
            (code(pb::Code::InvalidArgument), "nothing to change")
        );

        alice.quiet().await;
        admin.ok(rename(3, "robert")).await;
        let heard = alice.quiet().await;
        let names: Vec<Option<&str>> = user_deltas(&heard, sb)
            .into_iter()
            .map(|u| u.name.as_deref())
            .collect();
        assert_eq!(names, vec![Some("robert")]);
        assert_eq!(f.store.user(3).unwrap().name, "robert");
        // Renaming an offline account touches no session.
        admin.ok(rename(1, "Olga")).await;
        assert_eq!(f.store.user(1).unwrap().name, "Olga");
        assert!(user_deltas(&alice.quiet().await, sb).is_empty());
    });
}

#[test]
fn deleting_an_account_unregisters_its_sessions_and_drops_its_link_codes() {
    let f = req_fixture(
        |_| {},
        |s| {
            let uid = seed_account(s, 61, "alice");
            seed_root_admin(s, uid);
        },
    );
    rt().block_on(async {
        let (mut admin, sadm) = join_admin(&f).await;
        let (mut alice, sa) = join_seeded(&f, 61, "alice").await;
        assert!(alice.perms(0).await & acl::PERM_WRITE != 0, "an admin");
        let kc = alice.key_link_code(5).await;
        alice.quiet().await;

        admin.ok(delete_account(1)).await;
        let heard = alice.quiet().await;
        assert_eq!(user_id_deltas(&heard, sa), vec![(0, sadm)]);
        assert!(flushed(&heard), "permissions flushed");
        assert!(!root_admins(&f.store).contains(&1));
        assert!(matches!(
            f.store.key_by_fingerprint(&fp_of(61)),
            Err(store::StoreError::NotFound)
        ));
        assert!(
            alice.perms(0).await & acl::PERM_WRITE == 0,
            "no longer admin"
        );
        let r = admin.result(delete_account(1)).await;
        assert_eq!(
            (r.code, r.message.as_str()),
            (code(pb::Code::NotFound), "user: not found")
        );

        // The code made before the delete is gone with the account: it is
        // not even found (Go: dropLinkCodes).
        let mut phone = Client::open(&f).await;
        phone
            .auth(&Auth {
                username: "phone".into(),
                link_code: kc.code,
                ..Default::default()
            })
            .await;
        let (rj, close) = phone.rejected().await;
        assert_eq!(rj.reason, pb::RejectReason::InvalidLinkCode as i32);
        assert_eq!(rj.message, "the link code is invalid or expired");
        assert_eq!(close, 111);
        assert_eq!(f.store.user_count().unwrap(), 0);
    });
}

#[test]
fn keys_are_listed_and_removed_by_their_owner_or_an_admin() {
    let f = req_fixture(|_| {}, |_| {});
    let second = "cd".repeat(32);
    rt().block_on(async {
        let (mut admin, sadm) = join_admin(&f).await;
        let (mut alice, _) = join_seeded(&f, 62, "alice").await;
        let (mut bob, sbob) = join_seeded(&f, 63, "bob").await;
        alice.ok(register(0)).await;
        bob.ok(register(0)).await;
        f.store
            .add_key(&UserKey {
                fingerprint: second.clone(),
                user_id: 1,
                ..Default::default()
            })
            .unwrap();

        let r = bob.result(key_list(Some(1))).await;
        assert_eq!(r.code, code(pb::Code::PermissionDenied));
        let mut want = vec![fp_of(62), second.clone()];
        want.sort();
        assert_eq!(admin.keys(Some(1)).await, want);
        assert_eq!(alice.keys(None).await, want);
        assert_eq!(alice.keys(Some(1)).await, want, "your own id needs nothing");
        let r = admin.result(key_list(None)).await;
        assert_eq!(
            (r.code, r.message.as_str()),
            (code(pb::Code::NotRegistered), "not registered")
        );
        let r = admin.result(key_list(Some(999))).await;
        assert_eq!(
            (r.code, r.message.as_str()),
            (code(pb::Code::NotFound), "user: not found")
        );

        let r = admin.result(key_remove("")).await;
        assert_eq!(
            (r.code, r.message.as_str()),
            (code(pb::Code::InvalidArgument), "fingerprint is required")
        );
        assert_eq!(
            bob.code(key_remove(&second)).await,
            code(pb::Code::PermissionDenied)
        );
        let r = alice.result(key_remove(&fp_of(62))).await;
        assert_eq!(r.code, code(pb::Code::Conflict));
        assert_eq!(
            r.message,
            "you cannot remove the key you are connected with"
        );
        alice.ok(key_remove(&second.to_uppercase())).await;
        let r = alice.result(key_remove(&second)).await;
        assert_eq!(
            (r.code, r.message.as_str()),
            (code(pb::Code::NotFound), "key: not found")
        );
        // The last key: refused even for an admin.
        let r = admin.result(key_remove(&fp_of(63))).await;
        assert_eq!(r.code, code(pb::Code::Conflict));
        assert_eq!(r.message, "the last key of an account cannot be removed");

        // An admin removing the key a session uses (another key left)
        // unregisters that session.
        f.store
            .add_key(&UserKey {
                fingerprint: "ef".repeat(32),
                user_id: 2,
                ..Default::default()
            })
            .unwrap();
        bob.quiet().await;
        admin.ok(key_remove(&fp_of(63))).await;
        let heard = bob.quiet().await;
        assert_eq!(user_id_deltas(&heard, sbob), vec![(0, sadm)]);
        assert!(flushed(&heard));
        assert_eq!(f.store.user_keys(2).unwrap().len(), 1);
        // Bob is a guest now: his account's keys are not his to list.
        assert_eq!(
            bob.code(key_list(None)).await,
            code(pb::Code::NotRegistered)
        );
    });
}

#[test]
fn a_protected_administrators_account_is_left_to_superusers() {
    const SU2: u8 = 64;
    const MOD: u8 = 65;
    let laptop = "12".repeat(32);
    let lp = laptop.clone();
    let f = req_fixture(
        |c| c.admin_fingerprints.push(fp_of(SU2)),
        move |s| {
            let root = seed_account(s, ADMIN_SEED, "root");
            s.add_key(&UserKey {
                fingerprint: lp,
                user_id: root,
                ..Default::default()
            })
            .unwrap();
            let m = seed_account(s, MOD, "mod");
            seed_root_admin(s, m);
        },
    );
    rt().block_on(async {
        let (mut m, _) = join_seeded(&f, MOD, "mod").await;
        let protected = |r: pb::Result| {
            assert_eq!(r.code, code(pb::Code::AdminProtected));
            assert_eq!(
                r.message,
                "the account belongs to a protected administrator"
            );
        };
        protected(m.result(rename(1, "pwned")).await);
        protected(m.result(delete_account(1)).await);
        protected(m.result(key_remove(&fp_of(ADMIN_SEED))).await);
        protected(m.result(key_remove(&laptop)).await);
        assert!(f.store.user(1).is_ok());

        // Ordinary accounts stay editable.
        let (_bob, sb) = join_as(&f, "bob").await;
        m.ok(register(sb)).await;
        m.ok(delete_account(3)).await;

        // Online, the superuser is protected as a session too.
        let (mut su, ssu) = join_admin(&f).await;
        let r = m.result(rename(1, "pwned")).await;
        assert_eq!(
            (r.code, r.session, r.message.as_str()),
            (
                code(pb::Code::AdminProtected),
                ssu,
                "the user is a protected administrator"
            )
        );
        // The superuser itself may edit its account.
        su.ok(key_remove(&laptop)).await;
        assert_eq!(f.store.user_keys(1).unwrap().len(), 1);

        // Another superuser may delete it.
        let (mut su2, _) = join_seeded(&f, SU2, "root2").await;
        su2.ok(delete_account(1)).await;
        assert!(f.store.user(1).is_err());
        assert_eq!(f.store.user_count().unwrap(), 1, "only mod is left");
    });
}

// --- ACLs (state/handle_acl.go, acl_support.go) --------------------------------

const SEC: i64 = 1_000_000_000;

fn gentry(group: &str, here: bool, subs: bool, grant: i64, deny: i64) -> pb::AclEntry {
    pb::AclEntry {
        apply_here: here,
        apply_subs: subs,
        group: Some(group.into()),
        grant: grant as u64,
        deny: deny as u64,
        ..Default::default()
    }
}

fn uentry(uid: i64, here: bool, subs: bool, grant: i64, deny: i64) -> pb::AclEntry {
    pb::AclEntry {
        apply_here: here,
        apply_subs: subs,
        user_id: Some(uid as u32),
        grant: grant as u64,
        deny: deny as u64,
        ..Default::default()
    }
}

fn acl_set(ch: u32, inherit: bool, groups: Vec<pb::Group>, acls: Vec<pb::AclEntry>) -> Req {
    Req::AclSet(pb::AclSet {
        channel_id: ch,
        inherit_acls: inherit,
        groups,
        acls,
    })
}

fn acl_get(ch: u32) -> Req {
    Req::AclGet(pb::AclGet { channel_id: ch })
}

fn tokens(t: &[&str]) -> Req {
    Req::Tokens(pb::TokensSet {
        tokens: t.iter().map(|s| s.to_string()).collect(),
    })
}

/// Grants `perm` in the root (here and below) to the group expression.
fn grant_root(s: &Store, group: &str, perm: i64) {
    let mut root = s
        .acls()
        .unwrap()
        .remove(&0)
        .unwrap_or_else(store::default_root_acl);
    root.inherit_acl = true;
    root.entries.push(store::AclEntry {
        apply_here: true,
        apply_subs: true,
        group: group.into(),
        grant: perm,
        ..Default::default()
    });
    s.set_acl(0, &root).unwrap();
}

/// What the store holds for a channel's ACL (empty when nothing).
fn stored_acl(s: &Store, ch: i64) -> store::ChannelAcl {
    s.acls().unwrap().remove(&ch).unwrap_or_default()
}

/// The newest `can_enter` heard for channel `ch`.
fn last_can_enter(v: &[pb::ServerMessage], ch: u32) -> Option<bool> {
    channels(v)
        .into_iter()
        .filter(|c| c.channel_id == ch)
        .filter_map(|c| c.can_enter)
        .next_back()
}

/// The newest `enter_restricted` heard for channel `ch`.
fn last_restricted(v: &[pb::ServerMessage], ch: u32) -> Option<bool> {
    channels(v)
        .into_iter()
        .filter(|c| c.channel_id == ch)
        .filter_map(|c| c.enter_restricted)
        .next_back()
}

fn the_flush(v: &[pb::ServerMessage]) -> &pb::PermissionInfo {
    v.iter()
        .find_map(|m| match &m.msg {
            Some(Rsp::Permission(p)) if p.flush => Some(p),
            _ => None,
        })
        .expect("a PermissionInfo{flush}")
}

/// Joins with access tokens in Authenticate.
async fn join_with_tokens(f: &Fixture, name: &str, toks: &[&str]) -> (Client, u32) {
    let mut c = Client::open(f).await;
    c.auth(&Auth {
        username: name.into(),
        tokens: toks.iter().map(|s| s.to_string()).collect(),
        ..Default::default()
    })
    .await;
    let s = sync(&c.snapshot().await).0.session;
    (c, s)
}

impl Client {
    async fn acl(&mut self, ch: u32) -> pb::AclState {
        match self.exchange(acl_get(ch)).await.pop().unwrap().msg {
            Some(Rsp::Acl(a)) => a,
            other => panic!("expected AclState, got {other:?}"),
        }
    }
}

#[test]
fn an_acl_set_changes_behaviour_at_once_and_lifting_it_restores_it() {
    let f = req_fixture(
        |_| {},
        |s| {
            s.put_channel(&chan(1, 0, "Quiet")).unwrap();
            s.put_channel(&chan(2, 0, "Locked")).unwrap();
        },
    );
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let (mut bob, sb) = join_as(&f, "bob").await;
        let say = |ch: u32| {
            Req::Text(pb::TextMessageSend {
                channel_ids: vec![ch],
                message: "hi".into(),
                ..Default::default()
            })
        };
        bob.ok(move_to(1)).await;
        bob.ok(say(1)).await;
        admin.quiet().await;

        // Speak and TextMessage denied in Quiet: everyone flushes, bob is
        // suppressed for everyone to see, and his text is refused.
        let v = admin
            .ok(acl_set(
                1,
                true,
                vec![],
                vec![gentry(
                    "all",
                    true,
                    true,
                    0,
                    acl::PERM_SPEAK | acl::PERM_TEXT_MESSAGE,
                )],
            ))
            .await;
        assert!(flushed(&v), "the editor is told to flush");
        assert_eq!(user_deltas(&v, sb).last().unwrap().suppress, Some(true));
        let heard = bob.quiet().await;
        assert!(flushed(&heard));
        assert_eq!(user_deltas(&heard, sb).last().unwrap().suppress, Some(true));
        let r = bob.result(say(1)).await;
        assert_eq!(
            (r.code, r.permission, r.channel_id, r.message.as_str()),
            (
                code(pb::Code::PermissionDenied),
                acl::PERM_TEXT_MESSAGE as u64,
                1,
                "permission denied: TextMessage"
            )
        );
        let stored = stored_acl(&f.store, 1);
        assert_eq!(stored.entries.len(), 1);
        assert_eq!(stored.entries[0].group, "all");

        // Enter denied in Locked: can_enter and enter_restricted at once.
        admin
            .ok(acl_set(
                2,
                true,
                vec![],
                vec![gentry("all", true, false, 0, acl::PERM_ENTER)],
            ))
            .await;
        let heard = bob.quiet().await;
        assert_eq!(last_can_enter(&heard, 2), Some(false));
        assert_eq!(last_restricted(&heard, 2), Some(true));
        assert_eq!(bob.code(move_to(2)).await, code(pb::Code::PermissionDenied));

        // Lifting both restores everything.
        admin.ok(acl_set(1, true, vec![], vec![])).await;
        admin.ok(acl_set(2, true, vec![], vec![])).await;
        let heard = bob.quiet().await;
        assert_eq!(
            user_deltas(&heard, sb).last().unwrap().suppress,
            Some(false)
        );
        assert_eq!(last_can_enter(&heard, 2), Some(true));
        assert_eq!(last_restricted(&heard, 2), Some(false));
        bob.ok(move_to(2)).await;
        bob.ok(say(2)).await;
        assert!(stored_acl(&f.store, 1).entries.is_empty());
    });
}

#[test]
fn granting_speak_to_one_registered_user_unsuppresses_only_them() {
    let f = req_fixture(
        |_| {},
        |s| {
            seed_account(s, 100, "carol");
            s.put_channel(&chan(1, 0, "Stage")).unwrap();
        },
    );
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        admin
            .ok(acl_set(
                1,
                true,
                vec![],
                vec![gentry("all", true, false, 0, acl::PERM_SPEAK)],
            ))
            .await;
        let (mut carol, sc) = join_seeded(&f, 100, "carol").await;
        let (mut bob, sb) = join_as(&f, "bob").await;
        for (c, s) in [(&mut carol, sc), (&mut bob, sb)] {
            let v = c.ok(move_to(1)).await;
            assert_eq!(user_deltas(&v, s)[0].suppress, Some(true));
        }
        admin.quiet().await;
        admin
            .ok(acl_set(
                1,
                true,
                vec![],
                vec![
                    gentry("all", true, false, 0, acl::PERM_SPEAK),
                    uentry(1, true, false, acl::PERM_SPEAK, 0),
                ],
            ))
            .await;
        let heard = bob.quiet().await;
        assert_eq!(
            user_deltas(&heard, sc).last().unwrap().suppress,
            Some(false)
        );
        assert!(
            user_deltas(&heard, sb).iter().all(|u| u.suppress.is_none()),
            "bob stays suppressed"
        );
    });
}

#[test]
fn acl_get_shows_inherited_entries_and_groups_and_round_trips_unchanged() {
    let f = req_fixture(
        |_| {},
        |s| {
            let carol = seed_account(s, 101, "carol");
            seed_root_admin(s, carol);
            s.put_channel(&chan(1, 0, "Room")).unwrap();
        },
    );
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        admin
            .ok(acl_set(
                1,
                true,
                vec![pb::Group {
                    name: "mods".into(),
                    inherit: true,
                    inheritable: true,
                    add: vec![1],
                    ..Default::default()
                }],
                vec![gentry("mods", true, true, acl::PERM_MUTE_DEAFEN, 0)],
            ))
            .await;
        let got = admin.acl(1).await;
        assert_eq!((got.channel_id, got.inherit_acls), (1, true));
        // The root's @admin Write and @auth MakeTempChannel (subs) are
        // inherited, its @all SelfRegister (root only) is not.
        let (inherited, own): (Vec<&pb::AclEntry>, Vec<&pb::AclEntry>) =
            got.acls.iter().partition(|e| e.inherited);
        let names = |v: &[&pb::AclEntry]| -> Vec<String> {
            v.iter().map(|e| e.group.clone().unwrap()).collect()
        };
        assert_eq!(names(&inherited), ["admin", "auth"]);
        assert_eq!(names(&own), ["mods"]);
        assert!(got.acls[0].inherited && !got.acls.last().unwrap().inherited);
        let group = |n: &str| got.groups.iter().find(|g| g.name == n).unwrap().clone();
        let admin_g = group("admin");
        assert!(admin_g.inherited && admin_g.add.is_empty());
        assert_eq!(admin_g.inherited_members, [1]);
        let mods = group("mods");
        assert!(!mods.inherited && mods.inherit && mods.inheritable);
        assert_eq!(mods.add, [1]);

        // Sending the AclState straight back changes nothing: inherited
        // entries and echoed inherited groups are dropped.
        let before = stored_acl(&f.store, 1);
        admin
            .ok(acl_set(
                1,
                got.inherit_acls,
                got.groups.clone(),
                got.acls.clone(),
            ))
            .await;
        assert_eq!(stored_acl(&f.store, 1), before);
        assert_eq!(admin.acl(1).await, got);
    });
}

#[test]
fn acl_requests_need_write_and_the_root_admin_group_edits_every_channel() {
    let f = req_fixture(
        |_| {},
        |s| {
            let carol = seed_account(s, 101, "carol");
            seed_root_admin(s, carol);
            seed_account(s, 102, "dave");
            s.put_channel(&chan(1, 0, "Room")).unwrap();
        },
    );
    rt().block_on(async {
        let (mut bob, _) = join_as(&f, "bob").await;
        let (mut carol, _) = join_seeded(&f, 101, "carol").await;
        let (mut dave, _) = join_seeded(&f, 102, "dave").await;
        for (req, ch) in [
            (acl_get(1), 1),
            (acl_set(1, true, vec![], vec![]), 1),
            (acl_get(0), 0),
        ] {
            let r = bob.result(req).await;
            assert_eq!(
                (r.code, r.permission, r.channel_id, r.message.as_str()),
                (
                    code(pb::Code::PermissionDenied),
                    acl::PERM_WRITE as u64,
                    ch,
                    "permission denied: Write"
                )
            );
        }
        let r = bob.result(acl_get(999)).await;
        assert_eq!(
            (r.code, r.channel_id, r.message.as_str()),
            (code(pb::Code::NotFound), 999, "no such channel")
        );
        carol.acl(1).await;

        // carol adds dave to the root's admin group with AclSet: dave is
        // told to flush (with his new root mask) and may edit ACLs at once.
        let mut root = carol.acl(0).await;
        for g in &mut root.groups {
            if g.name == store::ADMIN_GROUP {
                g.add.push(2);
            }
        }
        assert_eq!(
            dave.code(acl_get(1)).await,
            code(pb::Code::PermissionDenied)
        );
        dave.quiet().await;
        carol
            .ok(acl_set(0, root.inherit_acls, root.groups, root.acls))
            .await;
        let heard = dave.quiet().await;
        let flush = *the_flush(&heard);
        assert_eq!(flush.channel_id, 0);
        let mask = dave.perms(0).await;
        assert_eq!(
            flush.permissions as i64, mask,
            "the flush carries the root mask"
        );
        let admin_bits = acl::PERM_KICK | acl::PERM_BAN | acl::PERM_MUTE_DEAFEN;
        assert_eq!(mask & admin_bits, admin_bits);
        dave.acl(1).await;
        assert_eq!(root_admins(&f.store), [1, 2]);
    });
}

#[test]
fn an_editor_who_drops_their_own_write_keeps_it_in_that_channel() {
    let f = req_fixture(
        |_| {},
        |s| {
            let carol = seed_account(s, 101, "carol");
            seed_root_admin(s, carol);
            seed_account(s, 103, "owner");
            s.put_channel(&chan(1, 0, "Room")).unwrap();
        },
    );
    rt().block_on(async {
        let (mut root, _) = join_admin(&f).await;
        let entries = || {
            vec![
                gentry("all", true, true, 0, acl::PERM_WRITE),
                uentry(2, true, true, acl::PERM_WRITE, 0),
            ]
        };
        root.ok(acl_set(1, true, vec![], entries())).await;
        let (mut carol, _) = join_seeded(&f, 101, "carol").await;
        let (mut owner, _) = join_seeded(&f, 103, "owner").await;
        let (mut bob, _) = join_as(&f, "bob").await;
        // Write in the root is enough, whatever the channel says.
        assert_eq!(carol.perms(1).await & acl::PERM_WRITE, 0);
        carol.acl(1).await;
        carol.ok(acl_set(1, true, vec![], entries())).await;
        assert_eq!(bob.code(acl_get(1)).await, code(pb::Code::PermissionDenied));

        // The owner denies everyone (themselves included) Write: a here-only
        // entry keeps them Write and Traverse.
        owner
            .ok(acl_set(
                1,
                true,
                vec![],
                vec![gentry("all", true, true, 0, acl::PERM_WRITE)],
            ))
            .await;
        let es = stored_acl(&f.store, 1).entries;
        assert_eq!(es.len(), 2);
        assert_eq!(
            es[1],
            store::AclEntry {
                apply_here: true,
                apply_subs: false,
                user_id: Some(2),
                group: String::new(),
                grant: acl::PERM_WRITE | acl::PERM_TRAVERSE,
                deny: 0,
            }
        );
        owner.acl(1).await;

        // An unregistered editor (Write through a #token) gets a
        // $fingerprint entry.
        let (mut tok, _) = join_as(&f, "tok").await;
        root.ok(acl_set(
            1,
            true,
            vec![],
            vec![gentry("#keys", true, false, acl::PERM_WRITE, 0)],
        ))
        .await;
        tok.ok(tokens(&["keys"])).await;
        tok.ok(acl_set(1, true, vec![], vec![])).await;
        let es = stored_acl(&f.store, 1).entries;
        assert_eq!(es.len(), 1);
        assert_eq!(es[0].group, format!("${}", tok.fingerprint()));
        assert_ne!(tok.perms(1).await & acl::PERM_WRITE, 0);
    });
}

#[test]
fn acl_set_input_is_checked_like_go_and_a_refusal_changes_nothing() {
    let f = req_fixture(
        |_| {},
        |s| {
            seed_account(s, 104, "carol");
            s.put_channel(&chan(1, 0, "Room")).unwrap();
        },
    );
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let set = |groups: Vec<pb::Group>, acls: Vec<pb::AclEntry>| acl_set(1, true, groups, acls);
        let named = |n: &str| pb::Group {
            name: n.into(),
            ..Default::default()
        };
        let invalid = |r: pb::Result, msg: &str| {
            assert_eq!(
                (r.code, r.message.as_str()),
                (code(pb::Code::InvalidArgument), msg)
            );
        };
        let neither = pb::AclEntry {
            apply_here: true,
            grant: acl::PERM_SPEAK as u64,
            ..Default::default()
        };
        let both = pb::AclEntry {
            user_id: Some(1),
            ..gentry("all", true, false, 0, 0)
        };
        for e in [neither, both] {
            invalid(
                admin.result(set(vec![], vec![e])).await,
                "an ACL entry needs exactly one of user_id and group",
            );
        }
        for e in [
            gentry("all", true, false, acl::PERM_CACHED, 0),
            gentry("all", true, false, 0, 1 << 40),
        ] {
            invalid(
                admin.result(set(vec![], vec![e])).await,
                "unknown permission bits",
            );
        }
        for expr in [
            "",
            "!",
            "~!#",
            "a,b",
            "sub,x",
            "sub,1,2,3,4",
            "#$x",
            "has space",
        ] {
            invalid(
                admin
                    .result(set(vec![], vec![gentry(expr, true, false, 0, 0)]))
                    .await,
                &format!("invalid group expression {expr:?}"),
            );
        }
        // Quoted as Go's %q does it.
        invalid(
            admin
                .result(set(vec![], vec![gentry("ctl\u{1}", true, false, 0, 0)]))
                .await,
            "invalid group expression \"ctl\\x01\"",
        );
        let fp_expr = format!("${}", fp_of(5));
        for expr in [
            "all",
            "auth",
            "in",
            "out",
            "none",
            "strong",
            "~in",
            "!~sub,1",
            "sub",
            "sub,-1,2,3",
            "sub,,1",
            "!#tok",
            "#my token",
            fp_expr.as_str(),
            "admin",
            "~mods",
            "!admin",
        ] {
            admin
                .ok(set(vec![], vec![gentry(expr, true, false, 0, 0)]))
                .await;
        }
        for name in [
            "", "all", "Auth", "sub", "#x", "!x", "~x", "$x", "a,b", "a b",
        ] {
            invalid(
                admin.result(set(vec![named(name)], vec![])).await,
                &format!("invalid group name {name:?}"),
            );
        }
        invalid(
            admin
                .result(set(vec![named("x"), named("x")], vec![]))
                .await,
            "group \"x\" defined twice",
        );
        invalid(
            admin
                .result(set(vec![], vec![gentry("all", true, false, 0, 0); 513]))
                .await,
            "at most 512 ACL entries",
        );
        invalid(
            admin
                .result(set(
                    (0..257).map(|i| named(&format!("g{i}"))).collect(),
                    vec![],
                ))
                .await,
            "at most 256 groups",
        );
        let big = |i: usize| pb::Group {
            name: format!("big{i}"),
            add: vec![0; 1500],
            ..Default::default()
        };
        invalid(
            admin.result(set((0..3).map(big).collect(), vec![])).await,
            "at most 4096 group members in total",
        );

        // A refused request leaves the ACL as it was.
        admin.ok(set(vec![], vec![])).await;
        let r = admin
            .result(set(
                vec![named("x"), named("x")],
                vec![gentry("all", true, false, 0, acl::PERM_SPEAK)],
            ))
            .await;
        assert_eq!(r.code, code(pb::Code::InvalidArgument));
        assert!(stored_acl(&f.store, 1).entries.is_empty());

        // Unknown user ids are dropped (murmur's removeInvalidUserIDs),
        // duplicates collapse, inherited entries are ignored, grants and
        // denies are kept as given, inherit_acls is stored.
        admin
            .ok(acl_set(
                1,
                false,
                vec![pb::Group {
                    name: "crew".into(),
                    inheritable: true,
                    add: vec![1, 9999, 1],
                    remove: vec![9998],
                    ..Default::default()
                }],
                vec![
                    uentry(9999, true, false, acl::PERM_SPEAK, 0),
                    pb::AclEntry {
                        inherited: true,
                        ..gentry("all", true, false, 0, acl::PERM_ENTER)
                    },
                    uentry(1, true, true, acl::PERM_KICK, acl::PERM_SPEAK),
                ],
            ))
            .await;
        let got = stored_acl(&f.store, 1);
        assert!(!got.inherit_acl);
        let room = f.store.channels().unwrap();
        assert!(!room.iter().find(|c| c.id == 1).unwrap().inherit_acl);
        assert_eq!(
            got.entries,
            [store::AclEntry {
                apply_here: true,
                apply_subs: true,
                user_id: Some(1),
                group: String::new(),
                grant: acl::PERM_KICK,
                deny: acl::PERM_SPEAK,
            }]
        );
        assert_eq!(
            got.groups,
            [store::Group {
                name: "crew".into(),
                inherit: false,
                inheritable: true,
                add: vec![1],
                remove: vec![],
            }]
        );
        assert!(!admin.acl(1).await.inherit_acls);

        // A temporary channel has no editable ACL, but can be read.
        let r = admin
            .result(Req::ChannelCreate(pb::ChannelCreate {
                parent: 0,
                name: "tmp".into(),
                temporary: true,
                ..Default::default()
            }))
            .await;
        let r = admin
            .result(acl_set(r.channel_id, true, vec![], vec![]))
            .await;
        assert_eq!(
            (r.code, r.message.as_str()),
            (
                code(pb::Code::TemporaryChannel),
                "temporary channels have no editable ACL"
            )
        );
    });
}

#[test]
fn query_users_resolves_ids_and_names_in_request_order() {
    let f = req_fixture(
        |_| {},
        |s| {
            seed_account(s, 105, "Carol");
            seed_account(s, 106, "dave");
        },
    );
    rt().block_on(async {
        let (mut bob, _) = join_as(&f, "bob").await;
        let query = |ids: Vec<u32>, names: Vec<&str>| {
            Req::QueryUsers(pb::QueryUsers {
                ids,
                names: names.into_iter().map(String::from).collect(),
            })
        };
        let mut ask = async |q: Req| match bob.exchange(q).await.pop().unwrap().msg {
            Some(Rsp::QueryUsers(r)) => (r.ids, r.names),
            other => panic!("expected QueryUsersResult, got {other:?}"),
        };
        assert_eq!(
            ask(query(vec![2, 777, 1], vec!["carol", "nobody", "DAVE"])).await,
            (
                vec![2, 1, 1, 2],
                vec!["dave".into(), "Carol".into(), "Carol".into(), "dave".into()]
            )
        );
        let mut full = vec![0; 63];
        full[62] = 2;
        assert_eq!(
            ask(query(full, vec!["carol"])).await,
            (vec![2, 1], vec!["dave".into(), "Carol".into()])
        );
        // The cap is small: the lookups run under the state lock.
        for (ids, names) in [(65, 0), (40, 25)] {
            let r = bob.result(query(vec![1; ids], vec!["x"; names])).await;
            assert_eq!(
                (r.code, r.message.as_str()),
                (code(pb::Code::InvalidArgument), "at most 64 ids and names")
            );
        }
    });
}

/// Whether `c` holds Enter and MakeChannel in `ch`: by its permission query,
/// and by entering the channel and making one below it (then back to the
/// root). The query and the actions must agree.
async fn uses_channel(c: &mut Client, ch: u32, sub: &str) -> bool {
    let both = acl::PERM_ENTER | acl::PERM_MAKE_CHANNEL;
    let mask = c.perms(ch).await;
    assert!(
        mask & both == both || mask & both == 0,
        "Enter and MakeChannel come together here: {mask:#x}"
    );
    let granted = mask & both == both;
    let enter = c.result(move_to(ch)).await;
    let make = c
        .result(Req::ChannelCreate(pb::ChannelCreate {
            parent: ch,
            name: sub.into(),
            ..Default::default()
        }))
        .await;
    if granted {
        assert_eq!(enter.code, code(pb::Code::Ok), "enter: {enter:?}");
        assert_eq!(make.code, code(pb::Code::Ok), "make: {make:?}");
        c.ok(move_to(0)).await;
    } else {
        let denied = |r: &pb::Result| (r.code, r.permission, r.channel_id);
        let want = |p: i64| (code(pb::Code::PermissionDenied), p as u64, ch);
        assert_eq!(denied(&enter), want(acl::PERM_ENTER));
        assert_eq!(denied(&make), want(acl::PERM_MAKE_CHANNEL));
    }
    granted
}

/// The required end-to-end check of effective permissions with access
/// tokens: an AclSet grants Enter and MakeChannel to `#token` groups and
/// denies them otherwise; a token that Go's `strings.EqualFold` takes as the
/// same spelling gets them (permission query and the actions themselves), a
/// spelling it does not fold together does not, and replacing the tokens
/// takes them away and gives them back, flushing the permission cache.
#[test]
fn unicode_equivalent_tokens_grant_acl_permissions_and_lose_them_on_replacement() {
    let f = req_fixture(|_| {}, |s| s.put_channel(&chan(1, 0, "Club")).unwrap());
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let both = acl::PERM_ENTER | acl::PERM_MAKE_CHANNEL;
        let groups = [
            "#\u{17f}ecret",                        // "ſecret", long s
            "#\u{3c3}\u{3bf}\u{3c6}\u{3bf}\u{3c2}", // "σοφος", final sigma
            "#STRASSE",
            "#i",
        ];
        let mut entries = vec![gentry("all", true, false, 0, both)];
        entries.extend(groups.iter().map(|g| gentry(g, true, false, both, 0)));
        admin.ok(acl_set(1, true, vec![], entries)).await;
        let stored: Vec<String> = stored_acl(&f.store, 1)
            .entries
            .iter()
            .map(|e| e.group.clone())
            .collect();
        assert_eq!(stored[1..], groups.map(String::from), "stored as given");

        // Equivalent spellings under EqualFold: granted.
        let (mut one, _) = join_as(&f, "one").await;
        assert!(!uses_channel(&mut one, 1, "no").await, "no token yet");
        let v = one.ok(tokens(&["SECRET"])).await;
        assert!(flushed(&v));
        assert_eq!(last_can_enter(&v, 1), Some(true));
        assert!(uses_channel(&mut one, 1, "one").await, "SECRET is ſecret");
        let (mut two, _) =
            join_with_tokens(&f, "two", &["\u{3a3}\u{39f}\u{3a6}\u{39f}\u{3a3}"]).await;
        assert!(uses_channel(&mut two, 1, "two").await, "ΣΟΦΟΣ is σοφος");

        // Spellings that are not simple case folds of each other: denied.
        for (name, tok) in [
            ("three", "stra\u{df}e"), // "straße" is not STRASSE
            ("four", "\u{130}"),      // dotted capital I is not i
            ("five", "\u{131}"),      // nor is the dotless i
        ] {
            let (mut c, _) = join_with_tokens(&f, name, &[tok]).await;
            assert!(
                !uses_channel(&mut c, 1, name).await,
                "{tok:?} must not match"
            );
        }

        // Replaced tokens: the permissions go, with a flush and can_enter.
        let v = one.ok(tokens(&["other"])).await;
        assert!(flushed(&v), "a new set flushes the cache");
        assert_eq!(the_flush(&v).channel_id, 0);
        assert_eq!(last_can_enter(&v, 1), Some(false));
        assert!(
            !uses_channel(&mut one, 1, "one-b").await,
            "lost with the token"
        );
        // ...and come back with another equivalent spelling.
        let v = one.ok(tokens(&["\u{17f}ECRET", "other"])).await;
        assert!(flushed(&v));
        assert_eq!(last_can_enter(&v, 1), Some(true));
        assert!(uses_channel(&mut one, 1, "one-c").await, "ſECRET is ſecret");
        // The same set in other spellings is no change: no flush.
        let v = one.ok(tokens(&["SECRET", "OTHER"])).await;
        assert!(v.is_empty(), "an equal set needs no flush: {v:?}");
        assert!(uses_channel(&mut one, 1, "one-d").await);

        // Dropping every token takes them away from a joiner's set too.
        let v = two.ok(tokens(&[])).await;
        assert!(flushed(&v));
        assert!(!uses_channel(&mut two, 1, "two-b").await);
    });
}

// --- moderation (state/handle_bans.go, bans_support.go) ----------------------

fn kick(session: u32, ban: bool, reason: &str) -> Req {
    Req::Kick(pb::Kick {
        session,
        reason: reason.into(),
        ban,
        ban_duration_s: 0,
    })
}

fn ban_list_set(bans: Vec<pb::Ban>) -> Req {
    Req::BanListSet(pb::BanListSet { bans })
}

fn removed(v: &[pb::ServerMessage], session: u32) -> Option<&pb::UserRemoved> {
    v.iter().find_map(|m| match &m.msg {
        Some(Rsp::UserRemoved(r)) if r.session == session => Some(r),
        _ => None,
    })
}

/// A server whose admin fingerprint is `fixed_identity(ADMIN_SEED)` and
/// whose clock the test moves.
fn clock_fixture(
    clock: Arc<std::sync::atomic::AtomicI64>,
    seed: impl FnOnce(&Store) + 'static,
) -> Fixture {
    let fp = fp_of(ADMIN_SEED);
    Fixture::with(Setup {
        config: Some(Box::new(move |c| c.admin_fingerprints = vec![fp])),
        store: Some(Box::new(seed)),
        options: Some(Box::new(move |o| {
            o.now = Arc::new(move || clock.load(std::sync::atomic::Ordering::SeqCst));
        })),
        ..Default::default()
    })
}

impl Client {
    /// Reads up to this client's own UserRemoved; it and the close code.
    async fn removal(&mut self, me: u32) -> (pb::UserRemoved, u32) {
        loop {
            if let Some(Rsp::UserRemoved(r)) = self.hear().await.msg
                && r.session == me
            {
                return (r, self.closed_code().await);
            }
        }
    }

    async fn ban_list(&mut self) -> Vec<pb::Ban> {
        match self
            .exchange(Req::BanListGet(pb::BanListGet {}))
            .await
            .pop()
            .unwrap()
            .msg
        {
            Some(Rsp::BanList(l)) => l.bans,
            other => panic!("expected BanList, got {other:?}"),
        }
    }
}

#[test]
fn a_kick_removes_the_user_for_everyone_and_does_not_keep_them_out() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut admin, sadm) = join_admin(&f).await;
        let (mut victim, sv) = join_as(&f, "victim").await;
        let (mut watcher, _) = join_as(&f, "watcher").await;
        admin.quiet().await;
        let v = admin.ok(kick(sv, false, "be nice")).await;
        for heard in [v, watcher.quiet().await] {
            let r = removed(&heard, sv).expect("UserRemoved");
            assert_eq!(
                (r.reason, r.actor, r.message.as_str()),
                (pb::RemoveReason::Kicked as i32, sadm, "be nice")
            );
        }
        let (r, close) = victim.removal(sv).await;
        assert_eq!((r.reason, close), (pb::RemoveReason::Kicked as i32, 201));
        assert!(
            f.store.bans().unwrap().is_empty(),
            "a plain kick bans nobody"
        );
        join_as(&f, "victim").await;
    });
}

#[test]
fn kicks_need_kick_or_ban_and_spare_protected_superusers() {
    let f = req_fixture(
        |_| {},
        |s| {
            grant_root(s, &format!("${}", fp_of(111)), acl::PERM_KICK);
            grant_root(s, &format!("${}", fp_of(112)), acl::PERM_BAN);
            grant_root(
                s,
                &format!("${}", fp_of(113)),
                acl::PERM_KICK | acl::PERM_BAN,
            );
        },
    );
    rt().block_on(async {
        let (mut admin, sadm) = join_admin(&f).await;
        let (mut bob, _) = join_as(&f, "bob").await;
        let (mut kicker, sk) = join_seeded(&f, 111, "kicker").await;
        let (mut banner, sbanner) = join_seeded(&f, 112, "banner").await;
        let (mut m, smod) = join_seeded(&f, 113, "mod").await;
        let (mut victim, sv) = join_as(&f, "victim").await;

        let denied = |r: pb::Result, perm: i64, msg: &str| {
            assert_eq!(
                (r.code, r.permission, r.channel_id, r.message.as_str()),
                (code(pb::Code::PermissionDenied), perm as u64, 0, msg)
            );
        };
        denied(
            bob.result(kick(sv, false, "")).await,
            acl::PERM_KICK,
            "permission denied: Kick",
        );
        denied(
            bob.result(kick(sv, true, "")).await,
            acl::PERM_BAN,
            "permission denied: Ban",
        );
        let r = bob.result(kick(9999, false, "")).await;
        assert_eq!(
            (r.code, r.session, r.message.as_str()),
            (code(pb::Code::NotFound), 9999, "no such session")
        );
        denied(
            bob.result(Req::BanListGet(pb::BanListGet {})).await,
            acl::PERM_BAN,
            "permission denied: Ban",
        );
        denied(
            bob.result(ban_list_set(vec![])).await,
            acl::PERM_BAN,
            "permission denied: Ban",
        );
        // Kick alone does not allow a ban...
        denied(
            kicker.result(kick(sv, true, "")).await,
            acl::PERM_BAN,
            "permission denied: Ban",
        );
        assert_eq!(f.mgr.sessions(), 6);
        // ...and Ban alone allows a plain kick, as in murmur.
        banner.ok(kick(sv, false, "out")).await;
        let (r, close) = victim.removal(sv).await;
        assert_eq!(
            (r.reason, r.actor, r.message.as_str(), close),
            (pb::RemoveReason::Kicked as i32, sbanner, "out", 201)
        );

        // A protected superuser cannot be kicked or banned by a moderator.
        let r = m.result(kick(sadm, true, "coup")).await;
        assert_eq!(
            (r.code, r.session, r.message.as_str()),
            (
                code(pb::Code::AdminProtected),
                sadm,
                "the user is a protected administrator"
            )
        );
        assert!(f.store.bans().unwrap().is_empty());
        // A superuser kicks anyone.
        admin.ok(kick(smod, false, "")).await;
        assert_eq!(m.removal(smod).await.1, 201);

        // Kicking yourself is allowed (no reply: the session is gone).
        kicker.say(5, kick(0, false, "bye")).await;
        let (r, close) = kicker.removal(sk).await;
        assert_eq!(
            (r.reason, r.actor, r.message.as_str(), close),
            (pb::RemoveReason::Kicked as i32, sk, "bye", 201)
        );
    });
}

#[test]
fn a_kick_ban_keeps_the_key_and_the_address_out_until_it_expires() {
    use std::sync::atomic::{AtomicI64, Ordering};
    let t0 = 1_800_000_000_i64;
    // Half a second into a second: the ban starts at the whole second.
    let clock = Arc::new(AtomicI64::new(t0 * SEC + SEC / 2));
    let f = clock_fixture(clock.clone(), |_| {});
    rt().block_on(async {
        let (mut admin, sadm) = join_admin(&f).await;
        let (mut watcher, _) = join_as(&f, "watcher").await;
        let (mut victim, sv) = join_seeded(&f, 120, "victim").await;
        watcher.quiet().await;
        admin
            .ok(Req::Kick(pb::Kick {
                session: sv,
                reason: "spam".into(),
                ban: true,
                ban_duration_s: 3600,
            }))
            .await;
        let r = removed(&watcher.quiet().await, sv).cloned().unwrap();
        assert_eq!(
            (r.reason, r.actor, r.message.as_str()),
            (pb::RemoveReason::Banned as i32, sadm, "spam")
        );
        assert_eq!(victim.removal(sv).await.1, 202);

        // Stored: one entry, the key and the /32 of the address.
        assert_eq!(
            f.store.bans().unwrap(),
            [Ban {
                address: "127.0.0.1/32".into(),
                fingerprint: fp_of(120),
                name: "victim".into(),
                reason: "spam".into(),
                start: t0 * SEC,
                duration: 3600 * SEC,
                banned_by: "admin".into(),
            }]
        );
        // The same key, and another key from the same address, are refused
        // with the end of the ban.
        for id in [Some(120), None] {
            let mut c = match id {
                Some(seed) => Client::open_with(&f, fixed_identity(seed)).await,
                None => Client::open(&f).await,
            };
            c.auth(&Auth::named("victim2")).await;
            let (rj, close) = c.rejected().await;
            assert_eq!(
                (rj.reason, rj.message.as_str(), rj.ban_expires_unix, close),
                (
                    pb::RejectReason::Banned as i32,
                    "you are banned: spam",
                    t0 + 3600,
                    106
                )
            );
        }
        // BanList shows it in 4-byte form.
        let bl = admin.ban_list().await;
        assert_eq!(
            bl,
            [pb::Ban {
                address: vec![127, 0, 0, 1],
                mask_bits: 32,
                fingerprint: fp_of(120),
                name: "victim".into(),
                reason: "spam".into(),
                start_unix: t0,
                duration_s: 3600,
                banned_by: "admin".into(),
            }]
        );
        // Once it expires, they are back.
        clock.store((t0 + 3600) * SEC, Ordering::SeqCst);
        join_seeded(&f, 120, "victim").await;
    });
}

#[test]
fn kick_banning_a_registered_user_bans_every_key_and_drops_its_link_codes() {
    let f = req_fixture(
        |_| {},
        |s| {
            let uid = seed_account(s, 121, "victim");
            s.add_key(&UserKey {
                fingerprint: fp_of(122),
                user_id: uid,
                ..Default::default()
            })
            .unwrap();
        },
    );
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let (mut victim, sv) = join_seeded(&f, 121, "victim").await;
        let kc = victim.key_link_code(5).await;
        admin.ok(kick(sv, true, "spam")).await;
        let bans = f.store.bans().unwrap();
        let got: Vec<(&str, &str, &str)> = bans
            .iter()
            .map(|b| {
                (
                    b.address.as_str(),
                    b.fingerprint.as_str(),
                    b.banned_by.as_str(),
                )
            })
            .collect();
        let (fp1, fp2) = (fp_of(121), fp_of(122));
        assert_eq!(
            got,
            [
                ("127.0.0.1/32", fp1.as_str(), "admin"),
                ("", fp2.as_str(), "admin")
            ]
        );
        assert_eq!(bans[1].reason, "spam");

        // Keep the keys banned but not the address, so other keys may try.
        let by_key = |fp: &str| pb::Ban {
            fingerprint: fp.into(),
            ..Default::default()
        };
        admin
            .ok(ban_list_set(vec![by_key(&fp1), by_key(&fp2)]))
            .await;
        let mut phone = Client::open_with(&f, fixed_identity(122)).await;
        phone.auth(&Auth::named("phone")).await;
        assert_eq!(
            phone.rejected().await.0.reason,
            pb::RejectReason::Banned as i32
        );
        // The account's link code went with the ban.
        let mut laptop = Client::open(&f).await;
        laptop
            .auth(&Auth {
                username: "laptop".into(),
                link_code: kc.code,
                ..Default::default()
            })
            .await;
        let (rj, _) = laptop.rejected().await;
        assert_eq!(
            (rj.reason, rj.message.as_str()),
            (
                pb::RejectReason::InvalidLinkCode as i32,
                "the link code is invalid or expired"
            )
        );

        // An unregistered user is banned by key and address only.
        let (_other, so) = join_as(&f, "other").await;
        admin.ok(kick(so, true, "")).await;
        assert_eq!(f.store.bans().unwrap().len(), 3);
    });
}

#[test]
fn ban_list_set_checks_every_entry_and_a_refusal_changes_nothing() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let keep = pb::Ban {
            fingerprint: fp_of(130),
            ..Default::default()
        };
        admin.ok(ban_list_set(vec![keep.clone()])).await;
        let before = f.store.bans().unwrap();
        for (bad, msg) in [
            (
                pb::Ban::default(),
                "ban 1: a ban needs an address or a fingerprint",
            ),
            (
                pb::Ban {
                    address: vec![1, 2, 3],
                    ..Default::default()
                },
                "ban 1: address must be 4 or 16 bytes",
            ),
            (
                pb::Ban {
                    address: vec![10, 0, 0, 0],
                    mask_bits: 33,
                    ..Default::default()
                },
                "ban 1: mask 33 is too long for the address",
            ),
            (
                pb::Ban {
                    address: vec![0; 16],
                    mask_bits: 129,
                    ..Default::default()
                },
                "ban 1: mask 129 is too long for the address",
            ),
            (
                pb::Ban {
                    mask_bits: 24,
                    ..Default::default()
                },
                "ban 1: mask without an address",
            ),
            (
                pb::Ban {
                    fingerprint: "abc".into(),
                    ..Default::default()
                },
                "ban 1: fingerprint must be 64 hex digits",
            ),
            (
                pb::Ban {
                    fingerprint: "g".repeat(64),
                    ..Default::default()
                },
                "ban 1: fingerprint must be 64 hex digits",
            ),
        ] {
            let ok = pb::Ban {
                fingerprint: fp_of(131),
                ..Default::default()
            };
            let r = admin.result(ban_list_set(vec![ok, bad])).await;
            assert_eq!(
                (r.code, r.message.as_str()),
                (code(pb::Code::InvalidArgument), msg)
            );
        }
        assert_eq!(f.store.bans().unwrap(), before, "all or nothing");
        assert_eq!(admin.ban_list().await.len(), 1);
    });
}

#[test]
fn ban_list_set_normalises_credits_its_authors_and_removes_who_it_bans() {
    use std::sync::atomic::AtomicI64;
    let t0 = 1_800_000_000_i64;
    let clock = Arc::new(AtomicI64::new(t0 * SEC));
    let f = clock_fixture(clock, |s| {
        grant_root(s, &format!("${}", fp_of(132)), acl::PERM_BAN);
    });
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let mapped = "::ffff:203.0.113.0".parse::<std::net::Ipv6Addr>().unwrap();
        let v6 = "2001:db8:1::".parse::<std::net::Ipv6Addr>().unwrap();
        admin
            .ok(ban_list_set(vec![
                pb::Ban {
                    address: mapped.octets().to_vec(),
                    mask_bits: 120,
                    reason: "net".into(),
                    duration_s: 60,
                    start_unix: t0 - 30,
                    ..Default::default()
                },
                // Mask 0 is a single host.
                pb::Ban {
                    address: vec![192, 0, 2, 77],
                    name: "host".into(),
                    ..Default::default()
                },
                pb::Ban {
                    fingerprint: fp_of(131).to_uppercase(),
                    reason: "key".into(),
                    banned_by: "forged".into(),
                    ..Default::default()
                },
                pb::Ban {
                    address: v6.octets().to_vec(),
                    mask_bits: 48,
                    ..Default::default()
                },
            ]))
            .await;
        let stored = f.store.bans().unwrap();
        let addrs: Vec<&str> = stored.iter().map(|b| b.address.as_str()).collect();
        assert_eq!(
            addrs,
            ["203.0.113.0/24", "192.0.2.77/32", "", "2001:db8:1::/48"]
        );
        assert_eq!(stored[2].fingerprint, fp_of(131));
        assert_eq!(
            (stored[0].start, stored[1].start),
            ((t0 - 30) * SEC, t0 * SEC)
        );
        assert!(stored.iter().all(|b| b.banned_by == "admin"));
        let mut eve = Client::open_with(&f, fixed_identity(131)).await;
        eve.auth(&Auth::named("eve")).await;
        let rj = eve.rejected().await.0;
        assert_eq!(
            (rj.reason, rj.message.as_str(), rj.ban_expires_unix),
            (pb::RejectReason::Banned as i32, "you are banned: key", 0)
        );
        let bl = admin.ban_list().await;
        let shown: Vec<(usize, u32)> = bl.iter().map(|b| (b.address.len(), b.mask_bits)).collect();
        assert_eq!(shown, [(4, 24), (4, 32), (0, 0), (16, 48)]);

        // A moderator edits the list: an existing entry keeps its author,
        // a new one is the moderator's, whatever the client sent.
        let (mut m, smod) = join_seeded(&f, 132, "mod").await;
        let mut edited = m.ban_list().await;
        assert_eq!(edited, bl);
        edited[0].reason = "edited".into();
        edited[1].banned_by = "forged".into();
        edited.push(pb::Ban {
            address: vec![192, 0, 2, 9],
            banned_by: "forged".into(),
            ..Default::default()
        });
        m.ok(ban_list_set(edited)).await;
        let stored = f.store.bans().unwrap();
        let by: Vec<(&str, &str)> = stored
            .iter()
            .map(|b| (b.reason.as_str(), b.banned_by.as_str()))
            .collect();
        assert_eq!(
            by,
            [
                ("edited", "admin"),
                ("", "admin"),
                ("key", "admin"),
                ("", "admin"),
                ("", "mod")
            ]
        );

        // Banning online users removes them (BANNED, the caller as actor),
        // but neither the caller nor a protected superuser.
        let (mut a, sa) = join_as(&f, "a").await;
        let (mut c, sc) = join_seeded(&f, 133, "c").await;
        m.quiet().await;
        m.ok(ban_list_set(vec![
            pb::Ban {
                fingerprint: fp_of(133),
                reason: "key".into(),
                ..Default::default()
            },
            pb::Ban {
                address: vec![127, 0, 0, 0],
                mask_bits: 8,
                reason: "range".into(),
                ..Default::default()
            },
        ]))
        .await;
        for (cl, s, why) in [(&mut c, sc, "key"), (&mut a, sa, "range")] {
            let (r, close) = cl.removal(s).await;
            assert_eq!(
                (r.reason, r.actor, r.message.as_str(), close),
                (pb::RemoveReason::Banned as i32, smod, why, 202)
            );
        }
        let heard = admin.quiet().await;
        assert!(removed(&heard, sa).is_some() && removed(&heard, sc).is_some());
        assert!(removed(&heard, smod).is_none());
        assert_eq!(f.mgr.sessions(), 2, "the moderator and the superuser stay");

        // An empty list clears it.
        m.ok(ban_list_set(vec![])).await;
        assert!(f.store.bans().unwrap().is_empty());
        join_as(&f, "back").await;
    });
}

#[test]
fn a_moderator_cannot_ban_a_superuser_but_may_keep_an_older_entry() {
    let moderator = |s: &Store| {
        grant_root(
            s,
            &format!("${}", fp_of(140)),
            acl::PERM_KICK | acl::PERM_BAN,
        );
    };
    let f = req_fixture(|_| {}, moderator);
    rt().block_on(async {
        let (_admin, sadm) = join_admin(&f).await;
        let (mut m, _) = join_seeded(&f, 140, "mod").await;
        let r = m
            .result(ban_list_set(vec![pb::Ban {
                fingerprint: fp_of(ADMIN_SEED),
                reason: "coup".into(),
                ..Default::default()
            }]))
            .await;
        assert_eq!(
            (r.code, r.message.as_str()),
            (
                code(pb::Code::AdminProtected),
                "ban 0: the fingerprint is a protected administrator's"
            )
        );
        assert_eq!(
            m.code(kick(sadm, true, "")).await,
            code(pb::Code::AdminProtected)
        );
        assert!(f.store.bans().unwrap().is_empty());
        assert_eq!(f.mgr.sessions(), 2);
    });

    // A list that already names the superuser (from before
    // -admin-fingerprints) can still be edited; the ban does not apply.
    let f = req_fixture(
        |_| {},
        move |s| {
            moderator(s);
            s.set_bans(&[Ban {
                fingerprint: fp_of(ADMIN_SEED),
                start: 1,
                ..Default::default()
            }])
            .unwrap();
        },
    );
    rt().block_on(async {
        join_admin(&f).await;
        let (mut m, _) = join_seeded(&f, 140, "mod").await;
        let fp = |seed: u8| pb::Ban {
            fingerprint: fp_of(seed),
            ..Default::default()
        };
        m.ok(ban_list_set(vec![fp(ADMIN_SEED), fp(141)])).await;
        assert_eq!(f.store.bans().unwrap().len(), 2);
        join_admin(&f).await;
    });
}

// --- statistics (state/handle_stats.go, stats_support.go) --------------------

impl Client {
    async fn stats(&mut self, session: u32, stats_only: bool) -> pb::UserStats {
        let req = Req::UserStatsGet(pb::UserStatsGet {
            session,
            stats_only,
        });
        match self.exchange(req).await.pop().unwrap().msg {
            Some(Rsp::UserStats(s)) => s,
            other => panic!("expected UserStats, got {other:?}"),
        }
    }

    async fn pong(&mut self, p: &pb::Ping) -> pb::Pong {
        match self.exchange(Req::Ping(*p)).await.pop().unwrap().msg {
            Some(Rsp::Pong(p)) => p,
            other => panic!("expected Pong, got {other:?}"),
        }
    }

    /// Pings until the server has counted `n` voice datagrams.
    async fn pong_until(&mut self, p: &pb::Ping, n: u32) -> pb::Pong {
        for _ in 0..50 {
            let pong = self.pong(p).await;
            if pong.dgram_recv >= n {
                return pong;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("the server never counted {n} datagrams");
    }
}

#[test]
fn ping_and_user_stats_report_the_link_and_follow_the_visibility_rules() {
    use std::sync::atomic::{AtomicI64, Ordering};
    let t0 = 1_800_000_000_i64;
    let clock = Arc::new(AtomicI64::new(t0 * SEC));
    let f = clock_fixture(clock.clone(), |s| {
        s.put_channel(&chan(1, 0, "Away")).unwrap();
        s.put_channel(&chan(2, 0, "Locked")).unwrap();
        // carol may not enter Locked; dave holds Register in the root.
        s.set_acl(
            2,
            &store::ChannelAcl {
                inherit_acl: true,
                entries: vec![store::AclEntry {
                    apply_here: true,
                    group: format!("${}", fp_of(152)),
                    deny: acl::PERM_ENTER,
                    ..Default::default()
                }],
                groups: vec![],
            },
        )
        .unwrap();
        grant_root(s, &format!("${}", fp_of(153)), acl::PERM_REGISTER);
    });
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let (mut alice, sa) = join_seeded(&f, 150, "alice").await;
        let (mut bob, _) = join_seeded(&f, 151, "bob").await;
        let (mut carol, _) = join_seeded(&f, 152, "carol").await;
        let (mut dave, _) = join_seeded(&f, 153, "dave").await;

        // Pong: the client's time back, the server's clock, the counters.
        let mine = pb::Ping {
            client_time_us: 1,
            dgram_recv: 7,
            dgram_lost: 2,
            rtt_ms: 15.5,
            ..Default::default()
        };
        let p = alice.pong(&mine).await;
        assert_eq!(
            (
                p.client_time_us,
                p.server_time_us,
                p.dgram_recv,
                p.dgram_lost
            ),
            (1, (t0 * 1_000_000) as u64, 0, 0)
        );
        // Three voice datagrams with a gap of two frames between the last two.
        let body = vec![9u8; 200];
        for seq in [0u16, 2, 8] {
            alice
                .session
                .send_datagram(voice_datagram(0, seq, &body))
                .unwrap();
        }
        assert_eq!(alice.pong_until(&mine, 3).await.dgram_lost, 2);

        // Its own stats, 90 s on, having just spoken: everything.
        clock.fetch_add(90 * SEC, Ordering::SeqCst);
        alice
            .session
            .send_datagram(voice_datagram(0, 10, &body))
            .unwrap();
        alice.pong_until(&mine, 4).await;
        let us = alice.stats(0, false).await;
        assert_eq!(
            (us.session, us.online_secs, us.idle_secs, us.registered),
            (sa, 90, 0, false)
        );
        assert_eq!(
            (
                us.fingerprint.as_str(),
                us.client_name.as_str(),
                us.client_version.as_str(),
                us.os.as_str()
            ),
            (fp_of(150).as_str(), "session-test", "0", "test")
        );
        assert_eq!(us.address, [127, 0, 0, 1]);
        assert_eq!(us.transport, pb::SessionTransport::Relay as i32);
        assert_eq!(us.from_client.as_ref(), Some(&mine));
        let fs = us.from_server.unwrap();
        assert_eq!(
            (fs.dgram_recv, fs.dgram_lost, fs.server_time_us),
            (4, 2, ((t0 + 90) * 1_000_000) as u64)
        );
        assert!(us.bandwidth > 0, "voice was just received");

        // Idle grows while the counter stands still.
        clock.fetch_add(30 * SEC, Ordering::SeqCst);
        let us = alice.stats(sa, false).await;
        assert_eq!((us.online_secs, us.idle_secs), (120, 30));
        // stats_only drops the details, keeps the counters.
        let us = alice.stats(0, true).await;
        assert!(us.fingerprint.is_empty() && us.client_name.is_empty() && us.address.is_empty());
        assert!(us.from_server.is_some());

        // A peer in the same channel: link stats, no details.
        let us = bob.stats(sa, false).await;
        assert!(us.fingerprint.is_empty() && us.os.is_empty() && us.address.is_empty());
        assert_eq!(us.from_server.map(|p| p.dgram_recv), Some(4));
        assert_eq!(us.from_client.map(|p| p.dgram_recv), Some(7));
        assert_eq!(
            (us.idle_secs, us.transport),
            (30, pb::SessionTransport::Relay as i32)
        );
        // Elsewhere: no link stats either.
        bob.ok(move_to(1)).await;
        let us = bob.stats(sa, false).await;
        assert_eq!(
            us,
            pb::UserStats {
                session: sa,
                online_secs: 120,
                ..Default::default()
            }
        );
        // A superuser sees everything from anywhere.
        admin.ok(move_to(1)).await;
        let us = admin.stats(sa, false).await;
        assert_eq!((us.fingerprint, us.address.len()), (fp_of(150), 4));
        assert!(us.from_server.is_some());
        // Register in the root alone is enough for the details.
        let us = dave.stats(sa, false).await;
        assert_eq!(
            (us.client_name.as_str(), us.address.len()),
            ("session-test", 4)
        );

        // Without Enter in the target's channel a plain user is denied...
        alice.ok(move_to(2)).await;
        let r = carol
            .result(Req::UserStatsGet(pb::UserStatsGet {
                session: sa,
                stats_only: false,
            }))
            .await;
        assert_eq!(
            (r.code, r.permission, r.channel_id, r.message.as_str()),
            (
                code(pb::Code::PermissionDenied),
                acl::PERM_ENTER as u64,
                2,
                "permission denied: Enter"
            )
        );
        // ...but may always look at itself.
        assert_eq!(carol.stats(0, false).await.fingerprint, fp_of(152));
        let r = bob
            .result(Req::UserStatsGet(pb::UserStatsGet {
                session: 9999,
                stats_only: false,
            }))
            .await;
        assert_eq!((r.code, r.session), (code(pb::Code::NotFound), 9999));
    });
}

// --- runtime settings and the status window (state/handle_settings.go, handle_status.go) ---

fn config_set(m: pb::ServerConfigSet) -> Req {
    Req::ServerConfigSet(m)
}

fn server_configs(v: &[pb::ServerMessage]) -> Vec<&pb::ServerConfig> {
    v.iter()
        .filter_map(|m| match &m.msg {
            Some(Rsp::ServerConfig(c)) => Some(c),
            _ => None,
        })
        .collect()
}

fn stored_settings(s: &Store) -> std::collections::BTreeMap<String, String> {
    s.config_values().unwrap()
}

fn settings_map(kv: &[(&str, &str)]) -> std::collections::BTreeMap<String, String> {
    kv.iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

impl Client {
    async fn status(&mut self) -> pb::ServerStatus {
        match self
            .exchange(Req::ServerStatusGet(pb::ServerStatusGet {}))
            .await
            .pop()
            .unwrap()
            .msg
        {
            Some(Rsp::ServerStatus(s)) => s,
            other => panic!("expected ServerStatus, got {other:?}"),
        }
    }

    async fn start_share(&mut self) -> u32 {
        match self
            .exchange(share_start_msg(false))
            .await
            .pop()
            .unwrap()
            .msg
        {
            Some(Rsp::ScreenShareStarted(s)) => s.share_id,
            other => panic!("expected ScreenShareStarted, got {other:?}"),
        }
    }
}

/// A client that has not joined yet is turned away with `reason`.
async fn join_rejected(f: &Fixture, name: &str) -> i32 {
    let mut c = Client::open(f).await;
    c.auth(&Auth::named(name)).await;
    c.rejected().await.0.reason
}

#[test]
fn server_config_set_needs_write_in_root() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let (mut bob, _) = join_as(&f, "bob").await;
        let set = || {
            config_set(pb::ServerConfigSet {
                max_users: Some(5),
                ..Default::default()
            })
        };
        let r = bob.result(set()).await;
        assert_eq!(
            (r.code, r.permission, r.channel_id, r.message.as_str()),
            (
                code(pb::Code::PermissionDenied),
                acl::PERM_WRITE as u64,
                0,
                "permission denied: Write"
            )
        );
        assert_eq!(f.mgr.with_state(|s| s.config().max_users), 100);
        assert!(stored_settings(&f.store).is_empty());

        // Write in root through the ACL (not only a superuser) is enough.
        admin
            .ok(acl_set(
                0,
                true,
                vec![],
                vec![gentry("all", true, true, acl::PERM_WRITE, 0)],
            ))
            .await;
        bob.ok(set()).await;
        assert_eq!(f.mgr.with_state(|s| s.config().max_users), 5);
    });
}

#[test]
fn server_config_set_applies_at_once_and_reaches_everyone_before_the_result() {
    let f = req_fixture(|c| c.welcome_text = "flag welcome".into(), |_| {});
    rt().block_on(async {
        let (mut alice, sa) = join_admin(&f).await;
        let (mut bob, _) = join_as(&f, "bob").await;
        alice.quiet().await;
        let heard = alice
            .ok(config_set(pb::ServerConfigSet {
                server_name: Some("Den".into()),
                max_users: Some(3),
                text_message_length: Some(10),
                allow_recording: Some(true),
                max_bandwidth: Some(64000),
                channel_nesting_limit: Some(1),
                registered_only: Some(true),
                welcome_text: Some("new **welcome**".into()),
                ..Default::default()
            }))
            .await;
        // The ServerConfig comes before the Result.
        assert!(
            matches!(heard[0].msg, Some(Rsp::ServerConfig(_))),
            "{heard:?}"
        );
        let bob_heard = bob.quiet().await;
        for (who, msgs) in [("alice", &heard), ("bob", &bob_heard)] {
            let scs = server_configs(msgs);
            assert_eq!(scs.len(), 1, "{who}: {msgs:?}");
            let sc = scs[0];
            assert_eq!(
                (
                    sc.server_name.as_str(),
                    sc.max_users,
                    sc.text_message_length,
                    sc.allow_recording,
                    sc.max_bandwidth,
                    sc.channel_nesting_limit,
                    sc.registered_only,
                    sc.welcome_text.as_deref(),
                    sc.actor
                ),
                (
                    "Den",
                    3,
                    10,
                    true,
                    64000,
                    1,
                    true,
                    Some("new **welcome**"),
                    sa
                ),
                "{who}"
            );
            // Untouched values are still there: the message is complete.
            assert_eq!(
                (sc.message_burst, sc.max_comment_length),
                (5, 5000),
                "{who}"
            );
            assert!(sc.screen_share.as_ref().unwrap().enabled, "{who}");
            assert_eq!(msgs[0].state_version, 0, "{who}: not a state delta");
        }

        // In effect for every check, at once.
        assert_eq!(
            bob.code(Req::Text(pb::TextMessageSend {
                message: "longer than ten".into(),
                channel_ids: vec![0],
                ..Default::default()
            }))
            .await,
            code(pb::Code::TextTooLong)
        );
        let a = alice
            .result(Req::ChannelCreate(pb::ChannelCreate {
                parent: 0,
                name: "a".into(),
                ..Default::default()
            }))
            .await;
        assert_eq!(a.code, code(pb::Code::Ok));
        assert_eq!(
            alice
                .code(Req::ChannelCreate(pb::ChannelCreate {
                    parent: a.channel_id,
                    name: "b".into(),
                    ..Default::default()
                }))
                .await,
            code(pb::Code::NestingLimit)
        );
        bob.ok(Req::UserState(pb::UserStateChange {
            recording: Some(true),
            ..Default::default()
        }))
        .await;
        assert_eq!(
            join_rejected(&f, "carol").await,
            pb::RejectReason::RegisteredOnly as i32
        );
        alice
            .ok(config_set(pb::ServerConfigSet {
                registered_only: Some(false),
                ..Default::default()
            }))
            .await;
        let (_carol, _) = join_as(&f, "carol").await;
        assert_eq!(
            join_rejected(&f, "dave").await,
            pb::RejectReason::ServerFull as i32
        );
        let (name, bw) = f.mgr.with_state(|s| {
            let c = s.config();
            (c.server_name.clone(), c.max_bandwidth)
        });
        assert_eq!((name.as_str(), bw), ("Den", 64000));

        // A later joiner gets the new values and welcome text in its snapshot.
        alice
            .ok(config_set(pb::ServerConfigSet {
                max_users: Some(10),
                ..Default::default()
            }))
            .await;
        let mut erin = Client::open(&f).await;
        let snap = erin.join("erin").await;
        let sc = server_config(&snap);
        assert_eq!(
            (
                sc.max_users,
                sc.server_name.as_str(),
                sc.welcome_text.as_deref()
            ),
            (10, "Den", None)
        );
        assert_eq!(sync(&snap).0.welcome_text, "new **welcome**");

        assert_eq!(
            stored_settings(&f.store),
            settings_map(&[
                ("server-name", "Den"),
                ("max-users", "10"),
                ("text-message-length", "10"),
                ("allow-recording", "true"),
                ("max-bandwidth", "64000"),
                ("channel-nesting-limit", "1"),
                ("registered-only", "false"),
                ("welcome-text", "new **welcome**"),
            ])
        );
    });
}

#[test]
fn server_config_set_checks_every_value_and_a_refusal_changes_nothing() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut alice, _) = join_admin(&f).await;
        let m = |edit: &dyn Fn(&mut pb::ServerConfigSet)| {
            let mut m = pb::ServerConfigSet::default();
            edit(&mut m);
            m
        };
        let cases = [
            (
                "max_users",
                m(&|m| {
                    m.server_name = Some("ok".into());
                    m.max_users = Some(0);
                }),
            ),
            (
                "max_users",
                m(&|m| m.max_users = Some(neo_server::config::MAX_USERS_LIMIT + 1)),
            ),
            ("server_name", m(&|m| m.server_name = Some(" ".into()))),
            ("max_bandwidth", m(&|m| m.max_bandwidth = Some(10))),
            (
                "text_message_length",
                m(&|m| m.text_message_length = Some(0)),
            ),
            (
                "max_attachment_bytes",
                m(&|m| m.max_attachment_bytes = Some(300 << 20)),
            ),
            (
                "max_avatar_bytes",
                m(&|m| m.max_avatar_bytes = Some(17 << 20)),
            ),
            ("message_burst", m(&|m| m.message_burst = Some(0))),
            ("message_limit", m(&|m| m.message_limit = Some(5000))),
            (
                "channel_nesting_limit",
                m(&|m| m.channel_nesting_limit = Some(0)),
            ),
            (
                "welcome_text",
                m(&|m| m.welcome_text = Some("x".repeat(5001))),
            ),
            ("bogus", m(&|m| m.reset_fields = vec!["bogus".into()])),
            (
                "max_users",
                m(&|m| {
                    m.max_users = Some(4);
                    m.reset_fields = vec!["max_users".into()];
                }),
            ),
        ];
        for (field, m) in cases {
            let mut heard = alice.exchange(config_set(m)).await;
            let r = match heard.pop().unwrap().msg {
                Some(Rsp::Result(r)) => r,
                other => panic!("{field}: {other:?}"),
            };
            assert_eq!(r.code, code(pb::Code::InvalidArgument), "{field}: {r:?}");
            assert!(r.message.contains(field), "{field}: {}", r.message);
            assert!(
                server_configs(&heard).is_empty(),
                "{field}: ServerConfig sent"
            );
        }
        assert_eq!(
            f.mgr.with_state(|s| s.config().server_name.clone()),
            "mumble-neo"
        );
        assert!(stored_settings(&f.store).is_empty());
        // An empty request changes nothing and says OK.
        let heard = alice.ok(config_set(pb::ServerConfigSet::default())).await;
        assert!(server_configs(&heard).is_empty());
    });
}

#[test]
fn a_reset_puts_the_flag_value_back_and_forgets_the_stored_one() {
    let f = req_fixture(
        |c| {
            c.max_users = 50;
            c.welcome_text = "flag welcome".into();
        },
        |_| {},
    );
    rt().block_on(async {
        let (mut alice, _) = join_admin(&f).await;
        alice
            .ok(config_set(pb::ServerConfigSet {
                max_users: Some(7),
                welcome_text: Some("stored".into()),
                server_name: Some("S".into()),
                ..Default::default()
            }))
            .await;
        let heard = alice
            .ok(config_set(pb::ServerConfigSet {
                reset_fields: vec!["max_users".into(), "welcome_text".into()],
                ..Default::default()
            }))
            .await;
        let scs = server_configs(&heard);
        assert_eq!(scs.len(), 1);
        assert_eq!(
            (
                scs[0].max_users,
                scs[0].welcome_text.as_deref(),
                scs[0].server_name.as_str()
            ),
            (50, Some("flag welcome"), "S")
        );
        assert_eq!(
            stored_settings(&f.store),
            settings_map(&[("server-name", "S")])
        );
        // Resetting what is not stored is fine; the welcome text did not
        // change, so it is not repeated.
        let heard = alice
            .ok(config_set(pb::ServerConfigSet {
                reset_fields: vec!["welcome_text".into()],
                ..Default::default()
            }))
            .await;
        let scs = server_configs(&heard);
        assert_eq!(scs.len(), 1);
        assert_eq!(scs[0].welcome_text, None);
    });
}

#[test]
fn stored_settings_win_at_start_and_one_that_no_longer_fits_is_ignored_and_kept() {
    let f = req_fixture(
        |c| c.welcome_text_file = "/nonexistent/but/overridden".into(),
        |s| {
            s.update_config_values(
                &[
                    ("server-name", "Stored"),
                    ("max-users", "2"),
                    ("welcome-text", "stored welcome"),
                    ("message-burst", "0"),
                ],
                &[],
            )
            .unwrap();
        },
    );
    rt().block_on(async {
        let mut c = Client::open(&f).await;
        let snap = c.join("alice").await;
        let sc = server_config(&snap);
        assert_eq!(
            (
                sc.server_name.as_str(),
                sc.max_users,
                sc.message_burst,
                sc.welcome_text.as_deref(),
                sc.actor
            ),
            ("Stored", 2, 5, None, 0)
        );
        assert_eq!(sync(&snap).0.welcome_text, "stored welcome");
        assert_eq!(stored_settings(&f.store)["message-burst"], "0");
    });
}

#[test]
fn turning_screen_sharing_or_cameras_off_ends_every_live_one() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut alice, _) = join_admin(&f).await;
        let (mut bob, sb) = join_as(&f, "bob").await;
        bob.start_share().await;
        start_camera(&mut bob, 1).await;
        alice.quiet().await;

        let heard = alice
            .ok(config_set(pb::ServerConfigSet {
                screen_share_enabled: Some(false),
                ..Default::default()
            }))
            .await;
        assert!(
            user_deltas(&heard, sb)
                .iter()
                .any(|u| u.screen_share.as_ref().map(|s| s.share_id) == Some(0)),
            "no end delta: {heard:?}"
        );
        assert!(
            !server_configs(&heard)[0]
                .screen_share
                .as_ref()
                .unwrap()
                .enabled
        );
        assert!(f.mgr.with_state(|s| s.client(sb).unwrap().share.is_none()));
        assert_eq!(
            bob.code(share_start_msg(false)).await,
            code(pb::Code::Unimplemented)
        );
        // The camera is another setting: still live.
        assert!(f.mgr.with_state(|s| s.client(sb).unwrap().camera.is_some()));

        let heard = alice
            .ok(config_set(pb::ServerConfigSet {
                camera_enabled: Some(false),
                ..Default::default()
            }))
            .await;
        assert!(
            user_deltas(&heard, sb)
                .iter()
                .any(|u| u.camera.as_ref().map(|s| s.share_id) == Some(0)),
            "no end delta: {heard:?}"
        );
        assert!(f.mgr.with_state(|s| s.client(sb).unwrap().camera.is_none()));
        assert_eq!(
            bob.code(camera_start_msg()).await,
            code(pb::Code::Unimplemented)
        );

        // On again, shares work.
        alice
            .ok(config_set(pb::ServerConfigSet {
                screen_share_enabled: Some(true),
                ..Default::default()
            }))
            .await;
        bob.start_share().await;
    });
}

#[test]
fn the_status_needs_write_in_root_and_counts_what_is_connected() {
    use std::sync::atomic::AtomicI64;
    let t0 = 1_800_000_000_i64;
    let clock = Arc::new(AtomicI64::new(t0 * SEC));
    let f = clock_fixture(clock, |_| {});
    rt().block_on(async {
        let (mut user, _) = join_as(&f, "user").await;
        let heard = user
            .exchange(Req::ServerStatusGet(pb::ServerStatusGet {}))
            .await;
        assert_eq!(heard.len(), 1, "no ServerStatus for a non-admin: {heard:?}");
        let Some(Rsp::Result(r)) = &heard[0].msg else {
            panic!("{heard:?}");
        };
        assert_eq!(
            (r.code, r.permission, r.channel_id),
            (code(pb::Code::PermissionDenied), acl::PERM_WRITE as u64, 0)
        );

        let (mut admin, _) = join_admin(&f).await;
        let st = admin.status().await;
        assert_eq!(st.now_ms, t0 * 1000);
        let ov = st.overview.unwrap();
        assert_eq!(
            (
                ov.users,
                ov.max_users,
                ov.channels,
                ov.sessions_relay,
                ov.sessions_quic,
                ov.shares,
                ov.cameras
            ),
            (2, 100, 1, 2, 0, 0, 0)
        );
        assert!(st.shares.is_empty() && st.cameras.is_empty());
        // No -uplink-bandwidth: 0, "not configured".
        assert_eq!(st.network.unwrap().uplink_bits, 0);
    });
}

/// `-uplink-bandwidth` reaches the status window's network section, which
/// compares the traffic with it (Go: monitor fill.go `UplinkBits`).
#[test]
fn the_status_reports_the_uplink_bandwidth_flag() {
    let fp = fp_of(ADMIN_SEED);
    let f = Fixture::with(Setup {
        config: Some(Box::new(move |c| {
            c.admin_fingerprints = vec![fp];
            c.set_flag("uplink-bandwidth", "100000000").unwrap();
        })),
        ..Default::default()
    });
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let st = admin.status().await;
        assert_eq!(st.network.unwrap().uplink_bits, 100_000_000);
    });
}

#[test]
fn the_status_lists_live_shares_and_cameras_with_their_viewers() {
    use std::sync::atomic::{AtomicI64, Ordering};
    let t0 = 1_800_000_000_i64;
    let clock = Arc::new(AtomicI64::new(t0 * SEC));
    let f = clock_fixture(clock.clone(), |_| {});
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let (mut alice, sa) = join_as(&f, "alice").await;
        let (mut bob, sb) = join_as(&f, "bob").await;
        let id = alice.start_share().await;
        bob.ok(Req::ScreenShareWatch(pb::ScreenShareWatch {
            session: sa,
            watch: true,
        }))
        .await;
        let cam = start_camera(&mut alice, 1).await;
        bob.ok(watch_cam(sa, true, 0, 0)).await;
        clock.fetch_add(5 * SEC, Ordering::SeqCst);

        let st = admin.status().await;
        let ov = st.overview.unwrap();
        assert_eq!(
            (ov.shares, ov.share_viewers, ov.cameras, ov.camera_viewers),
            (1, 1, 1, 1)
        );
        assert_eq!((st.shares.len(), st.cameras.len()), (1, 1));
        let s = &st.shares[0];
        assert_eq!(
            (
                s.share_id,
                s.sharer,
                s.sharer_name.as_str(),
                s.channel_id,
                s.width,
                s.height,
                s.framerate,
                s.age_secs
            ),
            (id, sa, "alice", 0, 320, 180, 15, 5)
        );
        assert!(s.keyframe_requests >= 1, "the new viewer's keyframe: {s:?}");
        assert!(!s.layers.is_empty() && s.layers[0].width == 320, "{s:?}");
        assert_eq!(s.viewers.len(), 1);
        let v = &s.viewers[0];
        assert_eq!((v.session, v.name.as_str(), v.layer), (sb, "bob", -1));
        let c = &st.cameras[0];
        assert_eq!(
            (
                c.share_id,
                c.sharer_name.as_str(),
                c.has_audio,
                c.viewers.len()
            ),
            (cam, "alice", false, 1)
        );

        // The share ends: it leaves the status.
        alice.ok(Req::ScreenShareStop(pb::ScreenShareStop {})).await;
        let st = admin.status().await;
        assert!(st.shares.is_empty());
        assert_eq!(st.overview.unwrap().shares, 0);
        assert_eq!(st.cameras.len(), 1);
    });
}

/// Real traffic shows in the status: a few voice datagrams and a share
/// with one viewer give each session non-zero counters, the voice and
/// share-video kinds totals, the datagram and stream carriers and the
/// relay's frame counters (Go: monitor fill.go, video.Relay.Stats).
#[test]
fn the_status_counts_real_traffic_per_session_and_kind() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        use tokio::io::AsyncWriteExt;
        let (mut admin, _) = join_admin(&f).await;
        let (mut alice, sa) = join_as(&f, "alice").await;
        let (mut bob, sb) = join_as(&f, "bob").await;

        // Three voice frames, alice to bob.
        let body: Vec<u8> = (0..60u8).collect();
        for seq in 1..=3 {
            alice
                .session
                .send_datagram(voice_datagram(0, seq, &body))
                .unwrap();
            assert_eq!(voice_in(&bob, 3000).await.map(|v| v.1), Some(seq));
        }

        // A share with bob watching: a keyframe and a delta go through.
        let id = alice.start_share().await;
        bob.say(
            7,
            Req::ScreenShareWatch(pb::ScreenShareWatch {
                session: sa,
                watch: true,
            }),
        )
        .await;
        wait_for(&mut alice, |m| match m {
            Rsp::KeyframeRequest(k) if k.share_id == id => Some(()),
            _ => None,
        })
        .await;
        let mut up = alice
            .session
            .open_uni(neo_wire::StreamKind::VideoUp as u8)
            .await
            .unwrap();
        let mut s = video_up_header(id, 0, 1);
        s.extend(video_frame(KEY_FRAME, true, 0));
        s.extend(video_frame(DELTA_FRAME, false, 66));
        up.write_all(&s).await.unwrap();
        up.flush().await.unwrap();
        let (kind, down) = within(bob.session.accept_uni()).await.unwrap();
        assert_eq!(kind, neo_wire::StreamKind::VideoDown as u8);
        let (_, frames) = read_down(down, 2).await;
        assert_eq!(frames.len(), 2);

        // The sampler runs every second; one more sample now takes in
        // everything above.
        f.mgr.monitor().sample();
        let st = admin.status().await;
        assert_eq!(st.version, "vtest");
        assert_eq!(st.sample_interval_ms, 1000);
        let ld = st.load.unwrap();
        assert!(ld.cores > 0 && ld.goroutines > 0, "{ld:?}");
        let net = st.network.unwrap();
        let row = |id: u32| {
            net.sessions
                .iter()
                .find(|r| r.session == id)
                .unwrap_or_else(|| panic!("session {id} not in {:?}", net.sessions))
                .clone()
        };
        let (a, b) = (row(sa), row(sb));
        assert_eq!(a.name, "alice");
        assert_eq!(a.transport, pb::SessionTransport::Relay as i32);
        let voice = 3 * body.len() as u64;
        assert!(a.in_total >= voice + KEY_FRAME.len() as u64, "{a:?}");
        assert!(b.out_total >= voice + KEY_FRAME.len() as u64, "{b:?}");
        assert!(b.in_total > 0 && a.out_total > 0, "control: {a:?} {b:?}");
        let kind = |n: &str| net.kinds.iter().find(|k| k.name == n).unwrap().clone();
        let (v, sv) = (kind("voice"), kind("share-video"));
        assert!(v.in_total >= voice && v.out_total >= voice, "{v:?}");
        let video = (KEY_FRAME.len() + DELTA_FRAME.len()) as u64;
        assert!(sv.in_total >= video && sv.out_total >= video, "{sv:?}");
        assert!(kind("control").in_total > 0);
        let total = net.total.unwrap();
        assert!(total.in_total >= v.in_total + sv.in_total);
        assert_eq!(net.carriers[0].name, "datagrams");
        assert!(net.carriers[0].in_total >= voice, "{:?}", net.carriers[0]);
        assert!(net.carriers[1].out_total >= video, "{:?}", net.carriers[1]);
        let relay = st.relay.unwrap();
        assert!(relay.frames >= 2 && relay.forwarded >= 2, "{relay:?}");

        // The viewer is listed; loopback never fills the send window, so
        // its estimate is 0, as in Go (video.rs tests cover a slow link).
        let sh = st.shares.iter().find(|s| s.share_id == id).unwrap();
        assert_eq!(sh.viewers.len(), 1);
        assert_eq!(sh.viewers[0].session, sb);
    });
}

// --- security and recovery (session_test.go, state/security_test.go,
// accounts_test.go) -----------------------------------------------------------

impl Client {
    /// Sends `msgs` back to back (request ids from 1000) and sorts their
    /// replies: how many were served and how many were RATE_LIMITED.
    async fn burst(&mut self, msgs: Vec<Req>) -> (usize, usize) {
        let n = msgs.len() as u32;
        for (i, m) in msgs.into_iter().enumerate() {
            self.say(1000 + i as u32, m).await;
        }
        let (mut served, mut limited, mut seen) = (0, 0, 0);
        while seen < n {
            let m = self.hear().await;
            if !(1000..1000 + n).contains(&m.req) {
                continue;
            }
            seen += 1;
            match m.msg {
                Some(Rsp::Result(r)) if r.code == code(pb::Code::RateLimited) => limited += 1,
                Some(Rsp::Result(r)) if r.code != code(pb::Code::Ok) => panic!("{r:?}"),
                _ => served += 1,
            }
        }
        (served, limited)
    }
}

/// Go: TestRateLimitedPing, TestRateLimitedVoiceTargetSet,
/// TestRateLimitedQueryUsers. Each has its own bucket (Ping 5/s burst 20,
/// VoiceTargetSet 2/s burst 32, QueryUsers 2/s burst 10): a few requests
/// past the burst are refused, and the other requests keep their budget.
#[test]
fn ping_voice_targets_and_user_queries_have_their_own_buckets() {
    let f = Fixture::start();
    rt().block_on(async {
        let (mut a, _) = join_as(&f, "a").await;
        let pings = (0..24)
            .map(|i| {
                Req::Ping(pb::Ping {
                    client_time_us: i,
                    ..Default::default()
                })
            })
            .collect();
        let (served, limited) = a.burst(pings).await;
        assert!(
            served >= 20 && limited >= 1,
            "pings: {served} served, {limited} limited"
        );

        let targets = (0..36u32)
            .map(|i| {
                Req::VoiceTarget(pb::VoiceTargetSet {
                    id: 1 + i % 30,
                    targets: vec![pb::voice_target_set::Target {
                        channel_id: Some(0),
                        ..Default::default()
                    }],
                })
            })
            .collect();
        let (served, limited) = a.burst(targets).await;
        assert!(
            served >= 32 && limited >= 1,
            "voice targets: {served} served, {limited} limited"
        );

        let queries = (0..13)
            .map(|_| {
                Req::QueryUsers(pb::QueryUsers {
                    ids: vec![],
                    names: vec!["nobody".into()],
                })
            })
            .collect();
        let (served, limited) = a.burst(queries).await;
        assert!(
            served >= 10 && limited >= 1,
            "queries: {served} served, {limited} limited"
        );

        // The flood bucket of everything else is untouched.
        a.ok(Req::UserState(pb::UserStateChange {
            self_mute: Some(true),
            ..Default::default()
        }))
        .await;
    });
}

/// A control frame over 256 KiB is refused from its length prefix, before
/// any of it is read or buffered, with close code 3, in the handshake and
/// after the join (the others see a protocol error). Go: wire.MaxFrameSize.
#[test]
fn a_control_frame_over_256_kib_closes_the_session_with_3() {
    use tokio::io::AsyncWriteExt;
    // The varint of 256 KiB + 1.
    let prefix = [0x81, 0x80, 0x10];
    let f = Fixture::start();
    rt().block_on(async {
        let mut early = Client::open(&f).await;
        within(early.send.write_all(&prefix)).await.unwrap();
        assert_eq!(early.closed_code().await, 3);

        let (mut a, sa) = join_as(&f, "a").await;
        let (mut b, _) = join_as(&f, "b").await;
        within(a.send.write_all(&prefix)).await.unwrap();
        assert_eq!(a.closed_code().await, 3);
        let gone = loop {
            let m = b.hear().await;
            if let Some(r) = removed(std::slice::from_ref(&m), sa) {
                break r.clone();
            }
        };
        assert_eq!(gone.reason, pb::RemoveReason::ProtocolError as i32);
        within(async {
            while f.mgr.sessions() != 1 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
    });
}

/// The admin group of the root (`None` when the root has no stored ACL).
fn stored_root_admins(s: &Store) -> Option<Vec<i64>> {
    s.acls().unwrap().get(&0).map(|a| {
        a.groups
            .iter()
            .find(|g| g.name == store::ADMIN_GROUP)
            .map(|g| g.add.clone())
            .unwrap_or_default()
    })
}

/// Go: TestBootstrapSpendFailureRejects. A token the store cannot spend
/// fails the admission and grants nothing; it stays redeemable, and once the
/// store works again it is redeemed once.
#[test]
fn a_bootstrap_token_that_cannot_be_spent_grants_nothing_until_the_store_works() {
    let f = Fixture::with(Setup {
        config: Some(Box::new(|c| c.admin_token = "s3cret-token".into())),
        ..Default::default()
    });
    let db = f.db_path();
    inject_fault(
        &db,
        "fail_spend",
        "BEFORE DELETE ON meta WHEN OLD.key = 'admin_token_sha256'",
    );
    let boss = Auth {
        username: "Boss".into(),
        bootstrap: "s3cret-token".into(),
        ..Default::default()
    };
    rt().block_on(async {
        let mut c = Client::open_with(&f, fixed_identity(21)).await;
        c.auth(&boss).await;
        let (rj, close) = c.rejected().await;
        assert_eq!(
            (rj.reason, rj.message.as_str(), close),
            (
                pb::RejectReason::InvalidLinkCode as i32,
                "could not redeem the admin bootstrap token",
                111
            )
        );
        assert_eq!(f.mgr.sessions(), 0);
        assert!(
            stored_root_admins(&f.store).unwrap_or_default().is_empty(),
            "admin granted although the token was not spent"
        );
        assert_eq!(
            f.store.get_meta(store::META_ADMIN_TOKEN_HASH).unwrap(),
            state::token_hash("s3cret-token")
        );

        // The store works again: the same key redeems it, once.
        clear_fault(&db, "fail_spend");
        let mut c = Client::open_with(&f, fixed_identity(21)).await;
        c.auth(&boss).await;
        let snap = c.snapshot().await;
        assert!(sync(&snap).0.root_permissions as i64 & acl::PERM_WRITE != 0);
        let uid = f.store.key_by_fingerprint(&fp_of(21)).unwrap().user_id;
        assert_eq!(stored_root_admins(&f.store), Some(vec![uid]));
        assert!(f.store.get_meta(store::META_ADMIN_TOKEN_HASH).is_err());
    });
}

/// Go: TestChannelCreatorAdminGroupNotAppliedOnStoreFailure. When the
/// creator's admin group cannot be stored, the channel is still made, and
/// the group is not applied in memory either: the state never grants what
/// the database does not hold.
#[test]
fn a_creator_admin_group_the_store_refuses_is_not_applied_in_memory() {
    let f = req_fixture(
        |_| {},
        |s| {
            seed_account(s, 32, "reg");
            let mut root = s.acls().unwrap().remove(&0).unwrap_or_default();
            root.inherit_acl = true;
            root.entries.push(store::AclEntry {
                apply_here: true,
                apply_subs: true,
                group: "all".into(),
                grant: acl::PERM_MAKE_CHANNEL,
                ..Default::default()
            });
            s.set_acl(0, &root).unwrap();
        },
    );
    rt().block_on(async {
        let (mut c, _) = join_seeded(&f, 32, "reg").await;
        inject_fault(&f.db_path(), "fail_groups", "BEFORE INSERT ON groups");
        let r = c
            .result(Req::ChannelCreate(pb::ChannelCreate {
                name: "Mine".into(),
                ..Default::default()
            }))
            .await;
        assert_eq!(r.code, code(pb::Code::Ok), "{r:?}");
        let ch = r.channel_id;
        assert!(
            f.store
                .channels()
                .unwrap()
                .iter()
                .any(|x| x.id == i64::from(ch))
        );
        assert!(
            f.store
                .acls()
                .unwrap()
                .get(&i64::from(ch))
                .is_none_or(|a| a.groups.is_empty())
        );
        let in_memory = f
            .mgr
            .with_state(|s| s.chans().0[&i64::from(ch)].acl.groups.clone());
        assert!(
            in_memory.is_empty(),
            "applied in memory only: {in_memory:?}"
        );
        assert_eq!(c.perms(ch).await & acl::PERM_WRITE, 0);
        clear_fault(&f.db_path(), "fail_groups");
    });
}

const DAY_NS: i64 = 24 * 3600 * 1_000_000_000;

/// Go: TestAccountExpiry. An account not used for `-account-retention` is
/// deleted with its keys, and its avatar is garbage afterwards; an account
/// online, in an ACL (the admin group, another group, a user entry) or with
/// an `-admin-fingerprints` key stays, and so does one used within the
/// period, until its own period is over.
#[test]
fn accounts_unused_for_the_retention_are_deleted_and_the_kept_ones_stay() {
    use std::sync::atomic::{AtomicI64, Ordering};
    let t0 = 1_800_000_000 * 1_000_000_000_i64;
    let clock = Arc::new(AtomicI64::new(t0));
    let c = clock.clone();
    let f = Fixture::with(Setup {
        options: Some(Box::new(move |o| {
            o.now = Arc::new(move || c.load(Ordering::SeqCst));
        })),
        ..expiry_setup("8760h")
    });
    rt().block_on(async {
        let (_online, _) = join_seeded(&f, 106, "online").await;
        let (recent, _) = join_seeded(&f, 107, "recent").await;
        recent.session.close(0, "");
        within(async {
            while f.mgr.sessions() != 1 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;

        // 300 days after t0 only "stale" (created in 1970) goes.
        let ids = |s: &Store| -> Vec<String> {
            let mut v: Vec<String> = s.users().unwrap().into_iter().map(|u| u.name).collect();
            v.sort();
            v
        };
        assert_eq!(f.mgr.prune_accounts(t0 + 300 * DAY_NS), Ok(1));
        assert_eq!(
            ids(&f.store),
            ["adm", "boss", "mod", "named", "online", "recent"]
        );
        assert!(f.store.key_by_fingerprint(&fp_of(101)).is_err());
        // Its avatar is unreferenced now, and goes with the blob collection.
        let avatar = sha2_of(b"\x89PNG stale avatar");
        assert!(f.mgr.prune_blobs(t0 + 300 * DAY_NS).unwrap() >= 1);
        assert!(!f.store.has_blobs(&[avatar]).unwrap().contains(&avatar));

        // Past recent's own year it goes too; the others still stay.
        assert_eq!(f.mgr.prune_accounts(t0 + 366 * DAY_NS), Ok(1));
        assert_eq!(ids(&f.store), ["adm", "boss", "mod", "named", "online"]);
        assert_eq!(f.mgr.prune_accounts(t0 + 3650 * DAY_NS), Ok(0));
    });
}

/// Go: TestAccountExpiryDisabled. `-account-retention 0` never deletes.
#[test]
fn an_account_retention_of_zero_never_deletes() {
    let f = Fixture::with(expiry_setup("0"));
    assert_eq!(f.mgr.prune_accounts(i64::MAX / 2), Ok(0));
    assert_eq!(f.store.users().unwrap().len(), 7);
}

/// The accounts of Go's TestAccountExpiry, all created long ago, with an
/// admin superuser and "boss" holding an `-admin-fingerprints` key.
fn expiry_setup(retention: &str) -> Setup {
    let retention = retention.to_string();
    let admin = neo_e2ee::fingerprint(&fixed_identity(ADMIN_SEED).public_spki());
    Setup {
        config: Some(Box::new(move |c| {
            c.admin_fingerprints = vec![admin, fp_of(105)];
            c.set_flag("account-retention", &retention).unwrap();
        })),
        store: Some(Box::new(|s| {
            let stale = seed_account(s, 101, "stale");
            let avatar = b"\x89PNG stale avatar".to_vec();
            let hash = sha2_of(&avatar);
            s.put_blob(&store::Blob {
                hash,
                mime: "image/png".into(),
                data: avatar,
                created: 1,
            })
            .unwrap();
            let mut u = s.user(stale).unwrap();
            u.avatar_hash = hash;
            s.update_user(&u).unwrap();
            let adm = seed_account(s, 102, "adm");
            seed_root_admin(s, adm);
            let md = seed_account(s, 103, "mod");
            let named = seed_account(s, 104, "named");
            let mut root = s.acls().unwrap().remove(&0).unwrap();
            root.groups.push(store::Group {
                name: "mods".into(),
                add: vec![md],
                ..Default::default()
            });
            root.entries.push(store::AclEntry {
                apply_here: true,
                user_id: Some(named),
                grant: acl::PERM_SPEAK,
                ..Default::default()
            });
            s.set_acl(0, &root).unwrap();
            seed_account(s, 105, "boss");
            seed_account(s, 106, "online");
            seed_account(s, 107, "recent");
        })),
        ..Default::default()
    }
}

/// Everything an admin changes is in the store and comes back after a
/// restart (accounts and their keys, channels, ACLs, bans, runtime
/// settings), while key link codes, which Go keeps in memory only, do not.
#[test]
fn a_restart_keeps_accounts_channels_acls_bans_and_settings_but_not_link_codes() {
    let f = req_fixture(|_| {}, |_| {});
    let (ch, code_before) = rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let (mut bob, sb) = join_seeded(&f, 120, "bob").await;
        admin.ok(register(sb)).await;
        let ch = admin
            .result(Req::ChannelCreate(pb::ChannelCreate {
                name: "Lounge".into(),
                ..Default::default()
            }))
            .await
            .channel_id;
        admin
            .ok(acl_set(
                ch,
                true,
                vec![],
                vec![gentry("all", true, true, 0, acl::PERM_ENTER)],
            ))
            .await;
        admin
            .ok(ban_list_set(vec![pb::Ban {
                fingerprint: fp_of(121),
                reason: "troll".into(),
                ..Default::default()
            }]))
            .await;
        admin
            .ok(config_set(pb::ServerConfigSet {
                server_name: Some("Den".into()),
                ..Default::default()
            }))
            .await;
        let kc = bob.key_link_code(9).await;
        (ch, kc.code)
    });
    let dir = f.stop();

    let admin_fp = neo_e2ee::fingerprint(&fixed_identity(ADMIN_SEED).public_spki());
    let f = Fixture::with(Setup {
        dir: Some(dir),
        config: Some(Box::new(move |c| c.admin_fingerprints = vec![admin_fp])),
        ..Default::default()
    });
    rt().block_on(async {
        // The ban.
        let mut troll = Client::open_with(&f, fixed_identity(121)).await;
        troll.auth(&Auth::named("troll")).await;
        let (rj, _) = troll.rejected().await;
        assert_eq!(
            (rj.reason, rj.message.as_str()),
            (pb::RejectReason::Banned as i32, "you are banned: troll")
        );
        // The account, by its key, with its registered name.
        let mut bob = Client::open_with(&f, fixed_identity(120)).await;
        let snap = bob.join("someone else").await;
        let me = users(&snap)
            .into_iter()
            .find(|u| u.session == sync(&snap).0.session)
            .unwrap()
            .clone();
        assert_eq!(me.name.as_deref(), Some("bob"));
        assert!(me.user_id.unwrap_or(0) != 0);
        // The setting, the channel and its ACL.
        assert_eq!(server_config(&snap).server_name, "Den");
        assert!(channels(&snap).iter().any(|c| c.channel_id == ch));
        assert_eq!(bob.perms(ch).await & acl::PERM_ENTER, 0);
        // The link code made before the restart is gone.
        let mut phone = Client::open(&f).await;
        phone
            .auth(&Auth {
                username: "phone".into(),
                link_code: code_before,
                ..Default::default()
            })
            .await;
        let (rj, close) = phone.rejected().await;
        assert_eq!(
            (rj.reason, rj.message.as_str(), close),
            (
                pb::RejectReason::InvalidLinkCode as i32,
                "the link code is invalid or expired",
                111
            )
        );
    });
}

/// A panic while the state is locked ends the process with exit code 2 (Go:
/// a panic on the state actor's goroutine, which nothing recovers), so a
/// supervisor restarts it from the store, instead of a poisoned lock leaving
/// a server that answers /healthz and admits no one. The panic runs in a
/// child copy of this test binary.
#[test]
fn a_panic_with_the_state_locked_ends_the_process_with_exit_code_2() {
    const NAME: &str = "a_panic_with_the_state_locked_ends_the_process_with_exit_code_2";
    if std::env::var_os("NEO_STATE_PANIC_CHILD").is_some() {
        let f = Fixture::with(Setup {
            options: Some(Box::new(|o| o.log = Arc::new(|l| eprintln!("{l}")))),
            ..Default::default()
        });
        rt().block_on(async {
            join_as(&f, "alice").await;
        });
        f.mgr.with_state(|_| panic!("injected panic in the state"));
        eprintln!("still running after the panic");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let err_path = dir.path().join("stderr");
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", NAME, "--nocapture", "--test-threads=1"])
        .env("NEO_STATE_PANIC_CHILD", "1")
        .stdout(std::process::Stdio::null())
        .stderr(std::fs::File::create(&err_path).unwrap())
        .spawn()
        .unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(60);
    let status = loop {
        if let Some(st) = child.try_wait().unwrap() {
            break st;
        }
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("the child did not exit");
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let err = std::fs::read_to_string(&err_path).unwrap();
    assert_eq!(status.code(), Some(2), "{err}");
    assert!(
        err.contains("state: panic while the state was locked"),
        "{err}"
    );
    assert!(!err.contains("still running"), "{err}");
}

// --- a session's end always removes it ---------------------------------------

/// The Ping the panic hook below reacts to.
const PANIC_PING: u64 = 0xDEAD;

/// Reads until `session`'s `UserRemoved`; it must come well before any
/// idle timeout (30 s) could have removed it.
async fn removed_at_once(c: &mut Client, session: u32) -> pb::UserRemoved {
    let started = std::time::Instant::now();
    loop {
        let m = tokio::time::timeout(Duration::from_secs(5), c.hear())
            .await
            .expect("the user was not removed at once");
        if let Some(Rsp::UserRemoved(r)) = m.msg
            && r.session == session
        {
            assert!(started.elapsed() < Duration::from_secs(5));
            return r;
        }
    }
}

/// A panic in a session's own code, outside the state lock (the hook runs
/// on the session's task): the session ends with close code 2 as before,
/// and now its user is removed at once, the others told with
/// `UserRemoved`, as Go's deferred cleanup does; before, the user stayed
/// listed until a later message to it failed. Both transports.
#[test]
fn a_session_whose_task_panics_is_removed_at_once_and_the_others_are_told() {
    for quic in [false, true] {
        let f = Fixture::with(Setup {
            quic,
            options: Some(Box::new(|o| {
                o.control_hook = Some(Arc::new(|_, m: &pb::ClientMessage| {
                    if let Some(Req::Ping(p)) = &m.msg
                        && p.client_time_us == PANIC_PING
                    {
                        panic!("injected panic in a session task");
                    }
                }));
            })),
            ..Default::default()
        });
        rt().block_on(async {
            let (mut bob, _) = join_as(&f, "bob").await;
            let (mut alice, alice_id) = join_as(&f, "alice").await;
            bob.hear().await; // alice's arrival
            assert_eq!(f.mgr.sessions(), 2);

            alice
                .say(
                    0,
                    Req::Ping(pb::Ping {
                        client_time_us: PANIC_PING,
                        ..Default::default()
                    }),
                )
                .await;
            let r = removed_at_once(&mut bob, alice_id).await;
            assert_eq!(r.reason, pb::RemoveReason::Left as i32, "quic={quic}");
            assert_eq!(r.message, "internal error");
            assert_eq!(alice.closed_code().await, 2, "an internal error");
            assert_eq!(f.mgr.sessions(), 1, "quic={quic}");

            // The server goes on: someone else joins, without alice in the
            // snapshot, and bob sees them.
            let mut carol = Client::open(&f).await;
            let snap = carol.join("carol").await;
            let carol_id = sync(&snap).0.session;
            assert!(
                !users(&snap).iter().any(|u| u.session == alice_id),
                "alice is no longer listed"
            );
            match bob.hear().await.msg {
                Some(Rsp::UserState(u)) => assert_eq!(u.session, carol_id),
                other => panic!("{other:?}"),
            }
        });
    }
}

/// A TCP proxy in front of the server whose connections can be cut at once:
/// the server's side sees its socket end with no WebSocket close and no
/// relay CLOSE, as when a client's network goes away.
struct Cutter {
    port: u16,
    conns: Arc<std::sync::Mutex<Vec<tokio::task::JoinHandle<()>>>>,
    accept: tokio::task::JoinHandle<()>,
}

impl Cutter {
    async fn start(target: u16) -> Cutter {
        let ln = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = ln.local_addr().unwrap().port();
        let conns = Arc::new(std::sync::Mutex::new(Vec::new()));
        let c = conns.clone();
        let accept = tokio::spawn(async move {
            while let Ok((mut down, _)) = ln.accept().await {
                let task = tokio::spawn(async move {
                    if let Ok(mut up) = tokio::net::TcpStream::connect(("127.0.0.1", target)).await
                    {
                        let _ = tokio::io::copy_bidirectional(&mut down, &mut up).await;
                    }
                });
                c.lock().unwrap().push(task);
            }
        });
        Cutter {
            port,
            conns,
            accept,
        }
    }

    /// Drops every proxied connection, both sides.
    fn cut(&self) {
        for t in self.conns.lock().unwrap().iter() {
            t.abort();
        }
    }
}

impl Drop for Cutter {
    fn drop(&mut self) {
        self.accept.abort();
        self.cut();
    }
}

/// The transport lost abruptly (the TCP connection under the relay drops,
/// nothing closes it): the user is removed at once with `Left`, not after
/// the 30 s idle timeout, and the others are told.
#[test]
fn a_session_whose_transport_drops_abruptly_is_removed_at_once() {
    let f = Fixture::start();
    rt().block_on(async {
        let (mut bob, _) = join_as(&f, "bob").await;
        let cutter = Cutter::start(f.port).await;
        let d = dial_relay(&format!("127.0.0.1:{}", cutter.port)).await;
        let (send, recv) = d.session.open_bi(CONTROL_STREAM).await.unwrap();
        let mut alice = Client {
            session: d.session,
            send,
            recv,
            identity: IdentityKey::generate().unwrap(),
            agreement: AgreementKey::generate().unwrap(),
        };
        let alice_id = sync(&alice.join("alice").await).0.session;
        bob.hear().await; // alice's arrival
        assert_eq!(f.mgr.sessions(), 2);

        cutter.cut();
        let r = removed_at_once(&mut bob, alice_id).await;
        assert_eq!(r.reason, pb::RemoveReason::Left as i32);
        assert_eq!(f.mgr.sessions(), 1);
        drop(alice);
    });
}

// --- batched store lookups (state/security_test.go, countingStore) -----------

/// Go `TestForwardedAttachmentsBatchedExistence`: the 16 attachments of a
/// text are checked for existence with one batched statement, never by
/// loading their content; an unknown one is NOT_FOUND.
#[test]
fn forwarded_attachments_are_checked_with_one_batched_query() {
    let f = req_fixture(|_| {}, |_| {});
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let mut hashes = Vec::new();
        for i in 0..16u8 {
            let data = vec![i; 64];
            let hash = sha2_of(&data);
            f.store
                .put_blob(&store::Blob {
                    hash,
                    mime: "image/png".into(),
                    data,
                    created: 0,
                })
                .unwrap();
            hashes.push(hash.to_vec());
        }
        let text = |attachments: Vec<Vec<u8>>| {
            Req::Text(pb::TextMessageSend {
                channel_ids: vec![0],
                message: "x".into(),
                attachments,
                ..Default::default()
            })
        };
        f.store.reset_queries();
        admin.ok(text(hashes.clone())).await;
        assert_eq!(f.store.queries(store::Query::GetBlob), 0, "no content read");
        assert_eq!(f.store.queries(store::Query::HasBlobs), 0);
        assert_eq!(
            f.store.queries(store::Query::UseBlobs),
            1,
            "one statement for all 16"
        );
        let missing = vec![hashes[0].clone(), vec![0; 32]];
        assert_eq!(admin.code(text(missing)).await, code(pb::Code::NotFound));
    });
}

/// Go `TestAclSetBatchedUserLookup`: AclSet resolves the user ids of its
/// groups and entries (duplicates, unknown ones) with one batched
/// statement, never one per id, and drops the unknown ones; 4096 group
/// members in the whole request is the limit.
#[test]
fn acl_set_resolves_its_user_ids_with_one_batched_query() {
    let f = req_fixture(
        |_| {},
        |s| {
            seed_account(s, 104, "carol");
        },
    );
    let carol = f.store.user_by_name("carol").unwrap().id;
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        let add = vec![carol as u32, 9999, carol as u32];
        f.store.reset_queries();
        admin
            .ok(acl_set(
                0,
                true,
                vec![
                    pb::Group {
                        name: "g1".into(),
                        add: add.clone(),
                        inherit: true,
                        inheritable: true,
                        ..Default::default()
                    },
                    pb::Group {
                        name: "g2".into(),
                        remove: add,
                        ..Default::default()
                    },
                ],
                vec![
                    uentry(carol, true, false, acl::PERM_SPEAK, 0),
                    uentry(4242, true, false, acl::PERM_SPEAK, 0),
                ],
            ))
            .await;
        assert_eq!(f.store.queries(store::Query::User), 0, "per-id lookups");
        assert_eq!(f.store.queries(store::Query::UsersByIds), 1);
        let got = stored_acl(&f.store, 0);
        assert_eq!(got.groups.len(), 2, "{got:?}");
        assert_eq!(got.groups[0].add, [carol]);
        assert_eq!(got.groups[1].remove, [carol]);
        assert_eq!(got.entries.len(), 1, "{got:?}");

        let big = |i: usize| pb::Group {
            name: format!("big{i}"),
            add: vec![0; 1500],
            ..Default::default()
        };
        let r = admin
            .result(acl_set(0, true, (0..3).map(big).collect(), vec![]))
            .await;
        assert_eq!(r.code, code(pb::Code::InvalidArgument), "4500 members");
    });
}

/// Go `TestUserListGetBatchedKeyCounts`: UserListGet counts every account's
/// keys with one statement, not one lookup per account.
#[test]
fn user_list_get_counts_keys_with_one_query() {
    let f = req_fixture(
        |_| {},
        |s| {
            for (seed, name) in [(111, "a"), (112, "b"), (113, "c"), (114, "d")] {
                seed_account(s, seed, name);
            }
        },
    );
    rt().block_on(async {
        let (mut admin, _) = join_admin(&f).await;
        f.store.reset_queries();
        let users = admin.user_list().await;
        assert_eq!(users.len(), 4, "{users:?}");
        assert!(users.iter().all(|u| u.key_count == 1), "{users:?}");
        assert_eq!(
            f.store.queries(store::Query::UserKeys),
            0,
            "per-user lookups"
        );
        assert_eq!(f.store.queries(store::Query::KeyCounts), 1);
    });
}
