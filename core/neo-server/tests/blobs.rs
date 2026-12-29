//! Blob streams against real traffic (Go: `session/blobs_test.go`,
//! `blob_limits_test.go`, and the session-level cases of
//! `state/blobs_test.go`): the Rust client transport, over the WebSocket
//! relay and over WebTransport, joins a server that runs the real
//! [`session::Manager`] on a real SQLite store, uploads on 0x02 streams and
//! fetches on 0x01 streams.
//!
//! Each test starts its own server (a thread with its own runtime) on a fresh
//! store in its own temporary directory.

use std::net::TcpListener;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

use neo_e2ee::{AgreementKey, IdentityKey};
use neo_proto::neo::v1 as pb;
use neo_server::assets::Assets;
use neo_server::certs::{Rotating, RotatingOptions};
use neo_server::config::Config;
use neo_server::origin::{Admission, OriginPolicy};
use neo_server::quic;
use neo_server::relay::{self, Relay};
use neo_server::server;
use neo_server::session::{self, Manager, UploadPacing};
use neo_server::store::{self, Store};
use neo_server::web::{Handler as WebHandler, Options as WebOptions};
use neo_transport::{
    CONTROL_STREAM, DialMode, DialOptions, Error, ReceiveStream, SendStream, Session, dial,
    read_message, write_message,
};
use pb::client_message::Msg as Req;
use pb::server_message::Msg as Rsp;
use prost::Message;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Notify;

const STEP: Duration = Duration::from_secs(10);
const BLOB_GET: u8 = 0x01;
const BLOB_PUT: u8 = 0x02;
const ADMIN_SEED: u8 = 40;

struct Fixture {
    port: u16,
    mgr: Arc<Manager>,
    store: Arc<Store>,
    stop: Arc<Notify>,
    thread: Option<JoinHandle<()>>,
    quic: Option<quic::Server>,
    mode: DialMode,
    _dir: tempfile::TempDir,
}

impl Fixture {
    /// A server over `mode` (the relay or WebTransport) whose admin is
    /// `fixed_identity(ADMIN_SEED)`.
    fn start(
        mode: DialMode,
        cfg: impl FnOnce(&mut Config),
        opts: impl FnOnce(&mut session::Options),
    ) -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open_dir(dir.path()).unwrap());
        let mut c = Config {
            admin_fingerprints: vec![neo_e2ee::fingerprint(
                &fixed_identity(ADMIN_SEED).public_spki(),
            )],
            ..Config::default()
        };
        cfg(&mut c);
        let mut so = session::Options::new(c, store.clone(), "vtest");
        opts(&mut so);
        let mgr = Manager::start(so).unwrap();
        let adm = Arc::new(Admission::new(OriginPolicy::default(), 1e6, 1_000_000, 100));
        let mut o = relay::Options::new(adm.clone(), mgr.relay_handler());
        o.stream_kind_timeout = Duration::from_millis(500);
        let relay = Relay::new(o);
        let certs = Rotating::new(RotatingOptions::default()).unwrap();
        let quic_on = mode == DialMode::WebTransport;
        let mut web = WebOptions::new("vtest", "ctest", Assets::Memory(vec![]));
        web.relay = true;
        if quic_on {
            let c = certs.clone();
            web.certs = Some(Box::new(move || (c.hashes(), None)));
        }
        let web = Arc::new(WebHandler::new(web));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let quic = quic_on.then(|| {
            let addr = format!("127.0.0.1:{port}").parse().unwrap();
            let mut q = quic::Options::new(addr, certs, mgr.quic_handler());
            q.admission = Some(adm);
            quic::Server::start(q).unwrap()
        });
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
                    _dir: dir,
                };
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        panic!("server did not come up");
    }

    fn relay(cfg: impl FnOnce(&mut Config)) -> Fixture {
        Fixture::start(DialMode::Relay, cfg, |_| {})
    }

    fn address(&self) -> String {
        format!("127.0.0.1:{}", self.port)
    }

    fn has_blob(&self, data: &[u8]) -> bool {
        let h = sha(data);
        self.store.has_blobs(&[h]).unwrap().contains(&h)
    }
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

fn fixed_identity(seed: u8) -> IdentityKey {
    let mut bytes = vec![seed; 32];
    bytes[0] = 1;
    IdentityKey::from_bytes(&bytes).unwrap()
}

fn sha(data: &[u8]) -> store::Hash {
    Sha256::digest(data).into()
}

/// `n` bytes that sniff as image/png, different for each `seed`.
fn fake_png(n: usize, seed: u8) -> Vec<u8> {
    let mut out = Vec::with_capacity(n + 32);
    let mut block: [u8; 32] = Sha256::digest([seed]).into();
    while out.len() < n {
        out.extend_from_slice(&block);
        block = Sha256::digest(block).into();
    }
    out.truncate(n);
    out[..8.min(n)].copy_from_slice(&b"\x89PNG\r\n\x1a\n"[..8.min(n)]);
    out
}

fn code(c: pb::Code) -> i32 {
    c as i32
}

fn put_header(purpose: pb::BlobPurpose, target: u32, mime: &str, data: &[u8]) -> pb::BlobPut {
    pb::BlobPut {
        purpose: purpose as i32,
        target_id: target,
        size: data.len() as u64,
        mime: mime.into(),
        sha256: sha(data).to_vec(),
    }
}

/// A joined client: its session and control stream.
struct Client {
    session: Session,
    send: SendStream,
    recv: ReceiveStream,
    id: u32,
}

impl Client {
    async fn join(f: &Fixture, name: &str) -> Client {
        Client::join_with(f, name, IdentityKey::generate().unwrap()).await
    }

    async fn join_with(f: &Fixture, name: &str, identity: IdentityKey) -> Client {
        Client::join_snapshot(f, name, identity).await.0
    }

    /// Joins; the client and its snapshot.
    async fn join_snapshot(
        f: &Fixture,
        name: &str,
        identity: IdentityKey,
    ) -> (Client, Vec<pb::ServerMessage>) {
        let address = f.address();
        let pin = match dial(&address, &DialOptions::default()).await {
            Err(Error::UntrustedCertificate { sha256, .. }) => sha256,
            other => panic!("expected an untrusted certificate: {:?}", other.map(|_| ())),
        };
        let d = dial(
            &address,
            &DialOptions {
                mode: f.mode,
                pinned_cert_sha256: vec![pin],
                timeout: Duration::from_secs(30),
                ..DialOptions::default()
            },
        )
        .await
        .expect("session");
        let (send, recv) = d.session.open_bi(CONTROL_STREAM).await.unwrap();
        let mut c = Client {
            session: d.session,
            send,
            recv,
            id: 0,
        };
        c.say(
            0,
            Req::Hello(pb::Hello {
                proto_major: 2,
                client_name: "blob-test".into(),
                client_version: "0".into(),
                os: "test".into(),
                max_datagram_size: 1000,
                ..Default::default()
            }),
        )
        .await;
        let sh = match c.hear().await.msg {
            Some(Rsp::ServerHello(sh)) => sh,
            other => panic!("expected ServerHello, got {other:?}"),
        };
        let spki = identity.public_spki();
        let authority = neo_e2ee::normalize_authority(c.session.authority());
        let transcript = neo_e2ee::auth_transcript(&authority, &sh.challenge, &sh.server_id);
        let agreement = AgreementKey::generate().unwrap();
        let dh = agreement.public_bytes();
        let dh_sig = identity
            .sign(&neo_e2ee::key_transcript(&sh.server_id, &spki, &dh))
            .unwrap();
        let auth = pb::Authenticate {
            key_type: pb::KeyType::EcdsaP256Sha256 as i32,
            public_key_spki: spki,
            signature: identity.sign(&transcript).unwrap().to_vec(),
            username: name.into(),
            e2ee_key: Some(pb::E2eeKey {
                dh_public: dh.to_vec(),
                signature: dh_sig.to_vec(),
                identity_spki: vec![],
            }),
            ..Default::default()
        };
        c.say(0, Req::Authenticate(auth)).await;
        let mut snap = Vec::new();
        loop {
            let m = c.hear().await;
            if let Some(Rsp::ServerSync(s)) = &m.msg {
                c.id = s.session;
                snap.push(m);
                return (c, snap);
            }
            snap.push(m);
        }
    }

    async fn say(&mut self, req: u32, msg: Req) {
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

    /// Sends a request and returns its Result.
    async fn request(&mut self, msg: Req) -> pb::Result {
        self.say(77, msg).await;
        loop {
            let m = self.hear().await;
            if m.req == 77 {
                match m.msg {
                    Some(Rsp::Result(r)) => return r,
                    other => panic!("expected a Result, got {other:?}"),
                }
            }
        }
    }

    /// Reads control messages until one satisfies `want`.
    async fn wait_for<T>(&mut self, mut want: impl FnMut(&pb::ServerMessage) -> Option<T>) -> T {
        loop {
            let m = self.hear().await;
            if let Some(t) = want(&m) {
                return t;
            }
        }
    }

    /// Waits for a UserState delta about `session`.
    async fn user_delta(
        &mut self,
        session: u32,
        mut want: impl FnMut(&pb::UserState) -> bool,
    ) -> pb::UserState {
        self.wait_for(|m| match &m.msg {
            Some(Rsp::UserState(u)) if u.session == session && want(u) => Some(u.clone()),
            _ => None,
        })
        .await
    }

    /// Opens an upload stream and sends the header only.
    async fn put_open(&self, put: &pb::BlobPut) -> (SendStream, ReceiveStream) {
        let (mut s, r) = within(self.session.open_bi(BLOB_PUT)).await.unwrap();
        within(write_message(&mut s, &put.encode_to_vec()))
            .await
            .unwrap();
        (s, r)
    }

    /// Uploads `data` under the header `put` (the body is written while the
    /// answer is read, so a refusal from the header does not block); the
    /// server's Result.
    async fn put_raw(&self, put: &pb::BlobPut, data: &[u8]) -> pb::Result {
        let (mut s, mut r) = self.put_open(put).await;
        let write = async {
            if s.write_all(data).await.is_ok() {
                let _ = s.shutdown().await;
            }
        };
        let read = async {
            let b = within(read_message(&mut r)).await.expect("upload result");
            pb::Result::decode(b).unwrap()
        };
        let ((), res) = tokio::join!(write, read);
        res
    }

    async fn put(
        &self,
        purpose: pb::BlobPurpose,
        target: u32,
        mime: &str,
        data: &[u8],
    ) -> pb::Result {
        self.put_raw(&put_header(purpose, target, mime, data), data)
            .await
    }

    /// Fetches a blob: the header and, when it is OK, the content (the
    /// server closes the stream after it).
    async fn get(&self, hash: &[u8]) -> Result<(pb::BlobHeader, Vec<u8>), String> {
        let (mut s, mut r) = within(self.session.open_bi(BLOB_GET))
            .await
            .map_err(|e| e.to_string())?;
        let req = pb::BlobGet {
            hash: hash.to_vec(),
        };
        within(write_message(&mut s, &req.encode_to_vec()))
            .await
            .map_err(|e| e.to_string())?;
        let _ = s.shutdown().await;
        let b = within(read_message(&mut r))
            .await
            .map_err(|e| e.to_string())?;
        let hdr = pb::BlobHeader::decode(b).map_err(|e| e.to_string())?;
        let mut data = Vec::new();
        if hdr.code == code(pb::Code::Ok) {
            within(r.read_to_end(&mut data))
                .await
                .map_err(|e| e.to_string())?;
        }
        Ok((hdr, data))
    }
}

fn avatar_round_trip(mode: DialMode) {
    let f = Fixture::start(mode, |_| {}, |_| {});
    rt().block_on(async {
        let alice = Client::join(&f, "alice").await;
        // Bob has alice in his snapshot.
        let mut bob = Client::join(&f, "bob").await;

        let avatar = fake_png(128 << 10, 1); // exactly the default max_avatar_bytes
        let want = sha(&avatar);
        let res = alice
            .put(pb::BlobPurpose::Avatar, 0, "image/png", &avatar)
            .await;
        assert_eq!(res.code, code(pb::Code::Ok), "{res:?}");
        assert_eq!(res.hash, want);

        // Bob gets the avatar_hash delta, from alice, and can fetch the blob.
        let u = bob.user_delta(alice.id, |u| u.avatar_hash.is_some()).await;
        assert_eq!(u.avatar_hash.as_deref(), Some(want.as_slice()));
        assert_eq!(u.actor, alice.id);
        let (hdr, data) = bob.get(&want).await.unwrap();
        assert_eq!(hdr.code, code(pb::Code::Ok));
        assert_eq!(hdr.mime, "image/png");
        assert_eq!(hdr.size, avatar.len() as u64);
        assert_eq!(hdr.hash, want);
        assert!(data == avatar, "the fetched avatar differs");

        // reset_avatar clears it for everyone.
        let mut alice = alice;
        let r = alice
            .request(Req::UserState(pb::UserStateChange {
                reset_avatar: Some(true),
                ..Default::default()
            }))
            .await;
        assert_eq!(r.code, code(pb::Code::Ok));
        let u = bob.user_delta(alice.id, |u| u.avatar_hash.is_some()).await;
        assert_eq!(u.avatar_hash.as_deref(), Some(&[][..]));
    });
}

#[test]
fn an_avatar_is_uploaded_seen_and_fetched_over_the_relay() {
    avatar_round_trip(DialMode::Relay);
}

#[test]
fn an_avatar_is_uploaded_seen_and_fetched_over_webtransport() {
    avatar_round_trip(DialMode::WebTransport);
}

/// A fetch leaves its read side to the client, as Go's `serveBlobGet` does
/// (it never cancels it): the answer goes out with its FIN, and the client's
/// own FIN may come after it without its send side being stopped. A
/// browser's `writer.close()` fails on a STOP_SENDING, and the web client
/// then shows "Attachment unavailable" (the quick browser e2e's pasted
/// picture, about one fetch in two before the fix).
fn a_fetch_leaves_the_clients_send_side_open(mode: DialMode) {
    let f = Fixture::start(mode, |_| {}, |_| {});
    rt().block_on(async {
        let alice = Client::join(&f, "alice").await;
        let avatar = fake_png(1 << 10, 2);
        let want = sha(&avatar);
        let res = alice
            .put(pb::BlobPurpose::Avatar, 0, "image/png", &avatar)
            .await;
        assert_eq!(res.code, code(pb::Code::Ok), "{res:?}");
        let (mut s, mut r) = within(alice.session.open_bi(BLOB_GET)).await.unwrap();
        let req = pb::BlobGet {
            hash: want.to_vec(),
        };
        within(write_message(&mut s, &req.encode_to_vec()))
            .await
            .unwrap();
        let hdr = pb::BlobHeader::decode(within(read_message(&mut r)).await.unwrap()).unwrap();
        assert_eq!(hdr.code, code(pb::Code::Ok), "{hdr:?}");
        let mut data = Vec::new();
        within(r.read_to_end(&mut data)).await.unwrap();
        assert!(data == avatar, "the fetched blob differs");
        // The client's FIN comes after the whole answer, as a browser's can.
        tokio::time::sleep(Duration::from_millis(300)).await;
        within(s.write_all(&[0]))
            .await
            .expect("the server stopped the fetch's send side");
        within(s.shutdown())
            .await
            .expect("the server stopped the fetch's send side");
    });
}

#[test]
fn a_fetch_leaves_the_clients_send_side_open_over_webtransport() {
    a_fetch_leaves_the_clients_send_side_open(DialMode::WebTransport);
}

#[test]
fn a_fetch_leaves_the_clients_send_side_open_over_the_relay() {
    a_fetch_leaves_the_clients_send_side_open(DialMode::Relay);
}

fn rejects(mode: DialMode) {
    let f = Fixture::start(
        mode,
        |c| {
            c.max_avatar_bytes = 1000;
            c.max_comment_length = 100;
        },
        |_| {},
    );
    rt().block_on(async {
        let mut a = Client::join(&f, "a").await;
        let img = fake_png(200, 2);
        let sum = sha(&img);
        let bad = sha(b"other");
        let avatar = |mime: &str, size: u64, hash: &[u8]| pb::BlobPut {
            purpose: pb::BlobPurpose::Avatar as i32,
            size,
            mime: mime.into(),
            sha256: hash.to_vec(),
            ..Default::default()
        };
        let cases: Vec<(&str, pb::BlobPut, &[u8], pb::Code)> = vec![
            (
                "hash mismatch",
                avatar("image/png", 200, &bad),
                &img,
                pb::Code::InvalidArgument,
            ),
            (
                "short hash",
                avatar("image/png", 200, &sum[..5]),
                &img,
                pb::Code::InvalidArgument,
            ),
            (
                "declared too large",
                avatar("image/png", 1001, &sum),
                &img,
                pb::Code::BlobTooLarge,
            ),
            (
                "more bytes than declared",
                avatar("image/png", 100, &sum),
                &img,
                pb::Code::BlobTooLarge,
            ),
            (
                "fewer bytes than declared",
                avatar("image/png", 300, &sum),
                &img,
                pb::Code::InvalidArgument,
            ),
            (
                "svg avatar",
                avatar("image/svg+xml", 200, &sum),
                &img,
                pb::Code::InvalidArgument,
            ),
            (
                "gif avatar",
                avatar("image/gif", 200, &sum),
                &img,
                pb::Code::InvalidArgument,
            ),
            (
                "mime lies about content",
                avatar("image/jpeg", 200, &sum),
                &img,
                pb::Code::InvalidArgument,
            ),
            (
                "empty",
                avatar("image/png", 0, &sum),
                &[],
                pb::Code::InvalidArgument,
            ),
            (
                "no purpose",
                pb::BlobPut {
                    size: 200,
                    mime: "image/png".into(),
                    sha256: sum.to_vec(),
                    ..Default::default()
                },
                &img,
                pb::Code::InvalidArgument,
            ),
        ];
        for (name, put, data, want) in cases {
            let res = a.put_raw(&put, data).await;
            assert_eq!(res.code, code(want), "{name}: {res:?}");
        }
        let res = a.put_raw(&avatar("image/jpeg", 200, &sum), &img).await;
        assert_eq!(res.message, "content is image/png, not image/jpeg");
        let res = a.put_raw(&avatar("image/png", 1001, &sum), &img).await;
        assert_eq!(res.message, "blob larger than 1000 bytes");

        let text = |mime: &str, data: &[u8], purpose: pb::BlobPurpose| {
            (put_header(purpose, 0, mime, data), data.to_vec())
        };
        for (name, (put, data), want) in [
            (
                "html comment",
                text("text/html", b"<b>hi</b>", pb::BlobPurpose::Comment),
                pb::Code::InvalidArgument,
            ),
            (
                "non-UTF-8 comment",
                text("text/plain", &[0xff, 0xfe, b'x'], pb::BlobPurpose::Comment),
                pb::Code::InvalidArgument,
            ),
            (
                "latin1 comment",
                text("text/plain; charset=latin1", b"x", pb::BlobPurpose::Comment),
                pb::Code::InvalidArgument,
            ),
            (
                "comment over max_comment_length",
                text("text/plain", &[b'x'; 101], pb::BlobPurpose::Comment),
                pb::Code::BlobTooLarge,
            ),
            (
                "text attachment",
                text("text/plain", b"notes", pb::BlobPurpose::Attachment),
                pb::Code::InvalidArgument,
            ),
        ] {
            let res = a.put_raw(&put, &data).await;
            assert_eq!(res.code, code(want), "{name}: {res:?}");
        }

        // Nothing rejected was applied, the session is healthy.
        assert_eq!(
            f.mgr.with_state(|s| s.client(a.id).unwrap().avatar_hash),
            [0; 32]
        );
        let r = a
            .request(Req::UserState(pb::UserStateChange {
                self_mute: Some(true),
                ..Default::default()
            }))
            .await;
        assert_eq!(r.code, code(pb::Code::Ok));
        let (hdr, _) = a.get(&bad).await.unwrap();
        assert_eq!(hdr.code, code(pb::Code::NotFound));
        assert_eq!(hdr.hash, bad);
        let (hdr, _) = a.get(&[1, 2, 3]).await.unwrap();
        assert_eq!(hdr.code, code(pb::Code::InvalidArgument));
    });
}

#[test]
fn bad_uploads_are_refused_with_gos_codes_over_the_relay() {
    rejects(DialMode::Relay);
}

#[test]
fn bad_uploads_are_refused_with_gos_codes_over_webtransport() {
    rejects(DialMode::WebTransport);
}

#[test]
fn an_upload_the_state_refuses_is_answered_from_its_header_and_not_stored() {
    let f = Fixture::relay(|_| {});
    rt().block_on(async {
        let alice = Client::join(&f, "alice").await;
        let bob = Client::join(&f, "bob").await;

        // A channel description without Write: refused from the header alone.
        let desc = b"a description long enough to need its own blob, really";
        let (_s, mut r) = bob
            .put_open(&put_header(
                pb::BlobPurpose::ChannelDescription,
                0,
                "text/plain",
                desc,
            ))
            .await;
        let res = pb::Result::decode(within(read_message(&mut r)).await.unwrap()).unwrap();
        assert_eq!(res.code, code(pb::Code::PermissionDenied), "{res:?}");
        assert_eq!(res.message, "permission denied: Write");

        // Someone else's avatar, body sent: refused and not stored.
        let img = fake_png(1000, 3);
        let res = bob
            .put(pb::BlobPurpose::Avatar, alice.id, "image/png", &img)
            .await;
        assert_eq!(res.code, code(pb::Code::PermissionDenied), "{res:?}");
        assert!(!f.has_blob(&img), "a refused upload was stored");

        // An unknown session.
        let res = bob
            .put(pb::BlobPurpose::Avatar, 999, "image/png", &img)
            .await;
        assert_eq!(res.code, code(pb::Code::NotFound), "{res:?}");
        assert_eq!(res.session, 999);
    });
}

#[test]
fn another_users_avatar_can_only_be_cleared_even_by_an_admin() {
    let f = Fixture::relay(|_| {});
    rt().block_on(async {
        let bob = Client::join(&f, "bob").await;
        let adm = Client::join_with(&f, "adm", fixed_identity(ADMIN_SEED)).await;
        let img = fake_png(500, 4);
        let res = adm
            .put(pb::BlobPurpose::Avatar, bob.id, "image/png", &img)
            .await;
        assert_eq!(res.code, code(pb::Code::InvalidArgument), "{res:?}");
        assert_eq!(res.message, "another user's avatar can only be cleared");
        let res = adm
            .put(
                pb::BlobPurpose::Comment,
                bob.id,
                "text/markdown",
                b"hijacked",
            )
            .await;
        assert_eq!(res.message, "another user's comment can only be cleared");
        assert!(!f.has_blob(&img));
    });
}

#[test]
fn comments_descriptions_and_attachments_are_uploaded_and_applied() {
    let f = Fixture::relay(|c| c.inline_text_threshold = 16);
    rt().block_on(async {
        let mut alice = Client::join(&f, "alice").await;
        // Bob has alice in his snapshot.
        let mut bob = Client::join(&f, "bob").await;

        let comment = b"A **long** markdown comment, well past the inline threshold.";
        let res = alice
            .put(
                pb::BlobPurpose::Comment,
                0,
                "text/markdown; charset=utf-8",
                comment,
            )
            .await;
        assert_eq!(res.code, code(pb::Code::Ok), "{res:?}");
        let u = bob.user_delta(alice.id, |u| u.comment_hash.is_some()).await;
        assert_eq!(u.comment_hash.as_deref(), Some(res.hash.as_slice()));
        let (hdr, data) = bob.get(&res.hash).await.unwrap();
        assert_eq!(
            (hdr.mime.as_str(), data.as_slice()),
            ("text/markdown", &comment[..])
        );

        // A short text blob goes inline, like a UserStateChange comment.
        let res = alice
            .put(pb::BlobPurpose::Comment, 0, "text/plain", b"hi")
            .await;
        assert_eq!(res.code, code(pb::Code::Ok));
        let u = bob.user_delta(alice.id, |u| u.comment.is_some()).await;
        assert_eq!(u.comment.as_deref(), Some("hi"));

        // The admin writes the root's description as a blob.
        let adm = Client::join_with(&f, "adm", fixed_identity(ADMIN_SEED)).await;
        let desc = b"# Root\n\nA long description of the root channel.";
        let res = adm
            .put(
                pb::BlobPurpose::ChannelDescription,
                0,
                "text/markdown",
                desc,
            )
            .await;
        assert_eq!(res.code, code(pb::Code::Ok), "{res:?}");
        let cs = bob
            .wait_for(|m| match &m.msg {
                Some(Rsp::ChannelState(c)) if c.channel_id == 0 => Some(c.clone()),
                _ => None,
            })
            .await;
        assert_eq!(cs.description_hash.as_deref(), Some(res.hash.as_slice()));
        let root = f
            .store
            .channels()
            .unwrap()
            .into_iter()
            .find(|c| c.id == 0)
            .unwrap();
        assert_eq!(root.description.as_bytes(), desc);

        // An attachment: fetched back intact and usable in a text message.
        let img = fake_png(128 << 10, 5);
        let res = alice
            .put(pb::BlobPurpose::Attachment, 0, "image/png", &img)
            .await;
        assert_eq!(res.code, code(pb::Code::Ok), "{res:?}");
        let (_, data) = bob.get(&res.hash).await.unwrap();
        assert!(data == img);
        let r = alice
            .request(Req::Text(pb::TextMessageSend {
                channel_ids: vec![0],
                message: "look".into(),
                attachments: vec![res.hash.clone()],
                ..Default::default()
            }))
            .await;
        assert_eq!(r.code, code(pb::Code::Ok), "{r:?}");
        let tm = bob
            .wait_for(|m| match &m.msg {
                Some(Rsp::Text(t)) if t.message == "look" => Some(t.clone()),
                _ => None,
            })
            .await;
        assert_eq!(tm.attachments, vec![res.hash.clone()]);
    });
}

#[test]
fn each_session_has_an_upload_quota() {
    let f = Fixture::relay(|c| {
        c.max_attachment_bytes = 256 << 10;
        c.blob_upload_bytes_per_minute = 512 << 10;
    });
    rt().block_on(async {
        let a = Client::join(&f, "a").await;
        for i in 0..2u8 {
            let res = a
                .put(
                    pb::BlobPurpose::Attachment,
                    0,
                    "image/png",
                    &fake_png(200 << 10, 10 + i),
                )
                .await;
            assert_eq!(res.code, code(pb::Code::Ok), "upload {i}: {res:?}");
        }
        let img = fake_png(200 << 10, 20);
        let res = a
            .put(pb::BlobPurpose::Attachment, 0, "image/png", &img)
            .await;
        assert_eq!(res.code, code(pb::Code::RateLimited), "{res:?}");
        assert_eq!(res.message, "blob upload quota exceeded, try again later");
        assert!(!f.has_blob(&img));
        // Another session has its own quota.
        let b = Client::join(&f, "b").await;
        let res = b
            .put(pb::BlobPurpose::Attachment, 0, "image/png", &img)
            .await;
        assert_eq!(res.code, code(pb::Code::Ok), "{res:?}");
    });
}

#[test]
fn the_store_is_capped_and_stored_content_can_be_uploaded_again() {
    let f = Fixture::relay(|c| c.blob_store_max_bytes = 300 << 10);
    rt().block_on(async {
        let a = Client::join(&f, "a").await;
        let first = fake_png(200 << 10, 30);
        let res = a
            .put(pb::BlobPurpose::Attachment, 0, "image/png", &first)
            .await;
        assert_eq!(res.code, code(pb::Code::Ok), "{res:?}");
        let second = fake_png(200 << 10, 31);
        let res = a
            .put(pb::BlobPurpose::Attachment, 0, "image/png", &second)
            .await;
        assert_eq!(res.code, code(pb::Code::BlobTooLarge), "{res:?}");
        assert_eq!(res.message, "the server's blob storage is full");
        assert!(!f.has_blob(&second));
        let res = a
            .put(pb::BlobPurpose::Attachment, 0, "image/png", &first)
            .await;
        assert_eq!(res.code, code(pb::Code::Ok), "re-upload: {res:?}");
    });
}

#[test]
fn pending_attachments_have_their_own_cap_and_expire() {
    let f = Fixture::relay(|c| {
        c.blob_store_max_bytes = 512 << 10;
        c.max_attachment_bytes = 128 << 10;
    });
    rt().block_on(async {
        let mut alice = Client::join(&f, "alice").await;
        let mut bob = Client::join(&f, "bob").await;
        let (first, second, avatar) = (
            fake_png(100 << 10, 40),
            fake_png(100 << 10, 41),
            fake_png(100 << 10, 42),
        );
        async fn attach(c: &Client, img: &[u8]) -> pb::Result {
            c.put(pb::BlobPurpose::Attachment, 0, "image/png", img)
                .await
        }
        let one = attach(&alice, &first).await;
        assert_eq!(one.code, code(pb::Code::Ok));
        let res = attach(&bob, &second).await;
        assert_eq!(res.code, code(pb::Code::RateLimited), "{res:?}");
        assert_eq!(res.message, "too many unpublished blobs, try again later");
        let res = attach(&bob, &first).await;
        assert_eq!(res.code, code(pb::Code::Ok), "deduplicated: {res:?}");
        let res = bob
            .put(pb::BlobPurpose::Avatar, 0, "image/png", &avatar)
            .await;
        assert_eq!(res.code, code(pb::Code::Ok), "avatar: {res:?}");
        let send = |h: Vec<u8>| {
            Req::Text(pb::TextMessageSend {
                channel_ids: vec![0],
                attachments: vec![h],
                ..Default::default()
            })
        };
        let r = alice.request(send(one.hash.clone())).await;
        assert_eq!(r.code, code(pb::Code::Ok), "{r:?}");
        let two = attach(&bob, &second).await;
        assert_eq!(two.code, code(pb::Code::Ok), "after publishing: {two:?}");

        let later = neo_server::state::system_now() + 6 * 60 * 1_000_000_000;
        assert_eq!(f.store.prune_pending_blobs(later).unwrap(), 1);
        let r = bob.request(send(two.hash.clone())).await;
        assert_eq!(r.code, code(pb::Code::NotFound), "{r:?}");
        assert!(!f.has_blob(&second) && f.has_blob(&first) && f.has_blob(&avatar));
    });
}

#[test]
fn a_stalled_upload_is_aborted_and_frees_its_slot() {
    let f = Fixture::start(
        DialMode::Relay,
        |_| {},
        |o| {
            o.upload_pacing = UploadPacing {
                grace: Duration::from_millis(500),
                every: Duration::from_millis(200),
                ..UploadPacing::default()
            };
        },
    );
    rt().block_on(async {
        let a = Client::join(&f, "a").await;
        let img = fake_png(100 << 10, 50);
        let (mut s, mut r) = a
            .put_open(&put_header(
                pb::BlobPurpose::Attachment,
                0,
                "image/png",
                &img,
            ))
            .await;
        s.write_all(&img[..1024]).await.unwrap();
        let res = pb::Result::decode(within(read_message(&mut r)).await.unwrap()).unwrap();
        assert_eq!(res.code, code(pb::Code::InvalidArgument), "{res:?}");
        assert_eq!(res.message, "upload slower than 8192 bytes/s");
        assert_eq!(f.mgr.blobs_in_flight(), 0);
        let res = a
            .put(
                pb::BlobPurpose::Attachment,
                0,
                "image/png",
                &fake_png(1000, 51),
            )
            .await;
        assert_eq!(res.code, code(pb::Code::Ok), "{res:?}");
    });
}

fn in_flight_cap(mode: DialMode) {
    let f = Fixture::start(
        mode,
        |c| {
            c.max_attachment_bytes = 256 << 10;
            c.blob_uploads_in_flight_bytes = 300 << 10;
        },
        |_| {},
    );
    rt().block_on(async {
        let a = Client::join(&f, "a").await;
        let b = Client::join(&f, "b").await;
        let held = fake_png(200 << 10, 60);
        let (mut s, mut r) = a
            .put_open(&put_header(
                pb::BlobPurpose::Attachment,
                0,
                "image/png",
                &held,
            ))
            .await;
        s.write_all(&held[..1024]).await.unwrap();
        within(async {
            while f.mgr.blobs_in_flight() != held.len() as u64 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await;
        let res = b
            .put(
                pb::BlobPurpose::Attachment,
                0,
                "image/png",
                &fake_png(200 << 10, 61),
            )
            .await;
        assert_eq!(res.code, code(pb::Code::RateLimited), "{res:?}");
        assert_eq!(res.message, "too many uploads in progress, try again later");
        s.write_all(&held[1024..]).await.unwrap();
        s.shutdown().await.unwrap();
        let res = pb::Result::decode(within(read_message(&mut r)).await.unwrap()).unwrap();
        assert_eq!(res.code, code(pb::Code::Ok), "held upload: {res:?}");
        let res = b
            .put(
                pb::BlobPurpose::Attachment,
                0,
                "image/png",
                &fake_png(200 << 10, 62),
            )
            .await;
        assert_eq!(
            res.code,
            code(pb::Code::Ok),
            "after the held upload: {res:?}"
        );
    });
}

#[test]
fn uploads_in_flight_are_capped_over_the_relay() {
    in_flight_cap(DialMode::Relay);
}

#[test]
fn uploads_in_flight_are_capped_over_webtransport() {
    in_flight_cap(DialMode::WebTransport);
}

#[test]
fn a_session_serves_at_most_four_blob_streams_at_once() {
    let f = Fixture::relay(|_| {});
    rt().block_on(async {
        let a = Client::join(&f, "a").await;
        let img = fake_png(4096, 70);
        let res = a
            .put(pb::BlobPurpose::Attachment, 0, "image/png", &img)
            .await;
        assert_eq!(res.code, code(pb::Code::Ok));
        // Four uploads held mid-body take every slot.
        let mut held = Vec::new();
        for i in 0..4u8 {
            let data = fake_png(4096, 71 + i);
            let (mut s, r) = a
                .put_open(&put_header(
                    pb::BlobPurpose::Attachment,
                    0,
                    "image/png",
                    &data,
                ))
                .await;
            s.write_all(&data[..100]).await.unwrap();
            held.push((s, r, data));
        }
        within(async {
            while f.mgr.blobs_in_flight() != 4 * 4096 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await;
        // A fifth stream is refused.
        assert!(
            a.get(&res.hash).await.is_err(),
            "a fifth blob stream was served"
        );
        // The held ones finish, and the slots are free again.
        for (mut s, mut r, data) in held {
            s.write_all(&data[100..]).await.unwrap();
            s.shutdown().await.unwrap();
            let res = pb::Result::decode(within(read_message(&mut r)).await.unwrap()).unwrap();
            assert_eq!(res.code, code(pb::Code::Ok), "{res:?}");
        }
        let mut served = false;
        for _ in 0..50 {
            if let Ok((hdr, data)) = a.get(&res.hash).await {
                assert_eq!(hdr.code, code(pb::Code::Ok));
                assert!(data == img);
                served = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(served, "the slots were not freed");
    });
}

/// Go: TestPruneBlobsDefaultAge. With the default `-blob-gc-age` (6 h) an
/// unreferenced blob stored 7 hours ago goes, one stored 5 hours ago stays.
#[test]
fn unreferenced_blobs_go_after_the_default_gc_age() {
    let f = Fixture::relay(|_| {});
    let now = neo_server::state::system_now();
    let hour = 3600 * 1_000_000_000_i64;
    let (old, young) = (b"seven hours".to_vec(), b"five hours".to_vec());
    for (data, age) in [(&old, 7 * hour), (&young, 5 * hour)] {
        f.store
            .put_blob(&store::Blob {
                hash: sha(data),
                mime: "text/plain".into(),
                data: data.clone(),
                created: now - age,
            })
            .unwrap();
    }
    assert_eq!(f.mgr.prune_blobs(now).unwrap(), 1);
    assert!(!f.has_blob(&old) && f.has_blob(&young));
}

#[test]
fn a_guest_keeps_its_avatar_across_sessions_and_gc_keeps_the_blob() {
    let f = Fixture::relay(|_| {});
    rt().block_on(async {
        let img = fake_png(2000, 80);
        let want = sha(&img);
        {
            let g = Client::join_with(&f, "guest", fixed_identity(7)).await;
            let res = g.put(pb::BlobPurpose::Avatar, 0, "image/png", &img).await;
            assert_eq!(res.code, code(pb::Code::Ok), "{res:?}");
            g.session.close(0, "");
        }
        // The session is gone once the server has seen it leave.
        within(async {
            while f.mgr.sessions() != 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;

        // Garbage collection long after: the remembered avatar is kept, an
        // old orphan is deleted.
        let orphan = b"orphan".to_vec();
        f.store
            .put_blob(&store::Blob {
                hash: sha(&orphan),
                mime: "text/plain".into(),
                data: orphan.clone(),
                created: 1,
            })
            .unwrap();
        let later = neo_server::state::system_now() + 24 * 3600 * 1_000_000_000;
        assert_eq!(f.mgr.prune_blobs(later).unwrap(), 1);
        assert!(f.has_blob(&img) && !f.has_blob(&orphan));

        let (g, snap) = Client::join_snapshot(&f, "guest", fixed_identity(7)).await;
        let me = snap
            .iter()
            .find_map(|m| match &m.msg {
                Some(Rsp::UserState(u)) if u.session == g.id => Some(u.clone()),
                _ => None,
            })
            .unwrap();
        assert_eq!(me.avatar_hash.as_deref(), Some(want.as_slice()));
        // Another key does not get it.
        let (o, snap) = Client::join_snapshot(&f, "other", fixed_identity(8)).await;
        let other = snap
            .iter()
            .find_map(|m| match &m.msg {
                Some(Rsp::UserState(u)) if u.session == o.id => Some(u.clone()),
                _ => None,
            })
            .unwrap();
        assert!(other.avatar_hash.as_deref().unwrap_or_default().is_empty());
    });
}
