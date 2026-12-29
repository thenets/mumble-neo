//! The classic Mumble gateway as the mumble-neo binary runs it (Go:
//! `app.TestRunServesClassicMumble`, `TestRunClassicCertificate`): on by
//! default, on its own port, serving the HTTPS listener's long-lived
//! certificate (or `-mumble-classic-tls-cert` on the classic port alone),
//! and admitting a classic client through to the session layer, with the
//! same neo identity for the same client certificate every time. Each test
//! starts the binary on free ports and kills it when it ends, on failure
//! too.

use std::net::{TcpListener, TcpStream, UdpSocket};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use neo_server::classic::{pb, wire};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::pem::PemObject as _;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};

#[allow(deprecated)]
fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

/// Accepts any server certificate and records the leaf.
#[derive(Debug)]
struct Record(Arc<rustls::crypto::CryptoProvider>, Arc<Mutex<Vec<u8>>>);

impl ServerCertVerifier for Record {
    fn verify_server_cert(
        &self,
        end: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        *self.1.lock().unwrap() = end.to_vec();
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        m: &[u8],
        c: &CertificateDer<'_>,
        s: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(m, c, s, &self.0.signature_verification_algorithms)
    }
    fn verify_tls13_signature(
        &self,
        m: &[u8],
        c: &CertificateDer<'_>,
        s: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(m, c, s, &self.0.signature_verification_algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

/// A self-signed certificate and its key.
struct Pair {
    cert: String,
    key: String,
    der: Vec<u8>,
    key_der: Vec<u8>,
}

fn pair(name: &str) -> Pair {
    let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256).unwrap();
    let cert = rcgen::CertificateParams::new(vec![name.to_string()])
        .unwrap()
        .self_signed(&key)
        .unwrap();
    Pair {
        cert: cert.pem(),
        key: key.serialize_pem(),
        der: cert.der().to_vec(),
        key_der: key.serialize_der(),
    }
}

fn client_config(seen: Arc<Mutex<Vec<u8>>>, me: Option<&Pair>) -> rustls::ClientConfig {
    let p = provider();
    let b = rustls::ClientConfig::builder_with_provider(p.clone())
        .with_safe_default_protocol_versions()
        .unwrap()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Record(p, seen)));
    match me {
        None => b.with_no_client_auth(),
        Some(me) => b
            .with_client_auth_cert(
                vec![CertificateDer::from(me.der.clone())],
                PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(me.key_der.clone())),
            )
            .unwrap(),
    }
}

struct Bin {
    child: Child,
    https: u16,
    classic: u16,
}

impl Drop for Bin {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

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

fn start(data: &Path, extra: &[&str]) -> Bin {
    let (https, classic) = (free_port(), free_port());
    let child = Command::new(env!("CARGO_BIN_EXE_mumble-neo"))
        .args([
            "-listen",
            &format!("127.0.0.1:{https}"),
            "-mumble-classic-listen",
            &format!("127.0.0.1:{classic}"),
            "-data-dir",
        ])
        .arg(data)
        .args(extra)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut bin = Bin {
        child,
        https,
        classic,
    };
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(st) = bin.child.try_wait().unwrap() {
            panic!("server exited early: {st}");
        }
        let up = |p: u16| TcpStream::connect(("127.0.0.1", p)).is_ok();
        if up(https) && up(classic) {
            return bin;
        }
        assert!(Instant::now() < deadline, "server did not come up");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn rt() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}

/// What a classic client saw of its join.
struct Joined {
    /// The leaf certificate the classic port served.
    leaf: Vec<u8>,
    server_version: Option<pb::Version>,
    session: u32,
    /// The hash (neo fingerprint) the server published for this user.
    hash: String,
    crypt_setup: bool,
}

/// A classic client's join, as Mumble 1.5 makes it: TLS (with `me` as the
/// client certificate), Version and Authenticate, then the snapshot up to
/// ServerSync.
async fn join(port: u16, name: &str, me: Option<&Pair>) -> Joined {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let tls = tokio_rustls::TlsConnector::from(Arc::new(client_config(seen.clone(), me)))
        .connect(ServerName::try_from("localhost").unwrap(), tcp)
        .await
        .unwrap();
    let (r, w) = tokio::io::split(tls);
    let mut r = wire::Reader::new(r);
    let w = wire::Writer::new(w);
    w.write_message(
        &wire::version_message(wire::Version::new(1, 5, 735), "classic-bin", "test", "").into(),
    )
    .await
    .unwrap();
    w.write_message(
        &pb::Authenticate {
            username: Some(name.into()),
            opus: Some(true),
            ..Default::default()
        }
        .into(),
    )
    .await
    .unwrap();
    let mut out = Joined {
        leaf: Vec::new(),
        server_version: None,
        session: 0,
        hash: String::new(),
        crypt_setup: false,
    };
    let mut users = Vec::new();
    loop {
        let (_, m) = tokio::time::timeout(Duration::from_secs(10), r.read_message())
            .await
            .expect("timed out")
            .unwrap();
        match m {
            Some(wire::Message::Version(v)) => out.server_version = Some(v),
            Some(wire::Message::CryptSetup(c)) => {
                out.crypt_setup = c.key.is_some_and(|k| k.len() == 16)
            }
            Some(wire::Message::UserState(u)) => users.push(u),
            Some(wire::Message::Reject(rj)) => panic!("rejected: {rj:?}"),
            Some(wire::Message::ServerSync(s)) => {
                out.session = s.session.unwrap_or(0);
                break;
            }
            _ => {}
        }
    }
    out.hash = users
        .iter()
        .find(|u| u.session == Some(out.session))
        .and_then(|u| u.hash.clone())
        .unwrap_or_default();
    out.leaf = seen.lock().unwrap().clone();
    out
}

fn first_cert(pem_file: &Path) -> Vec<u8> {
    CertificateDer::pem_file_iter(pem_file)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .to_vec()
}

/// The gateway runs with the server by default: it serves the HTTPS
/// listener's certificate (the long-lived development one, not the
/// rotating QUIC one) and admits classic clients through to the session
/// layer; the same client certificate is the same neo user every time, a
/// guest is a new one each time.
#[test]
fn the_server_serves_classic_mumble() {
    let dir = tempfile::tempdir().unwrap();
    let bin = start(dir.path(), &[]);
    let https = first_cert(&dir.path().join("tls").join("dev-cert.pem"));
    let me = pair("classic-user");
    rt().block_on(async {
        let a = join(bin.classic, "classic", Some(&me)).await;
        assert_eq!(
            a.leaf, https,
            "the classic gateway does not serve the HTTPS certificate"
        );
        assert!(a.session != 0, "no session");
        assert!(a.crypt_setup, "no CryptSetup key");
        let v = a.server_version.expect("no Version from the server");
        assert_eq!(
            v.version_v2,
            Some(wire::Version::new(1, 5, 735).0),
            "server version"
        );
        assert!(
            v.release.unwrap_or_default().starts_with("mumble-neo"),
            "release"
        );
        assert_eq!(a.hash.len(), 64, "fingerprint {:?}", a.hash);
        let guest = join(bin.classic, "guest", None).await;
        assert!(guest.session != 0 && guest.session != a.session);
        assert_ne!(guest.hash, a.hash);
    });
    // The same certificate after a reconnect: the same neo identity.
    rt().block_on(async {
        let a = join(bin.classic, "classic2", Some(&me)).await;
        let b = join(bin.classic, "classic3", Some(&pair("other"))).await;
        assert_ne!(a.hash, b.hash);
        let again = join(bin.classic, "classic4", Some(&me)).await;
        assert_eq!(again.hash, a.hash, "the certificate's identity changed");
    });
    let _ = bin.https;
}

/// -mumble-classic-tls-cert puts a certificate of its own (a migrated
/// murmur's) on the classic port, and leaves HTTPS alone.
#[test]
fn the_classic_certificate_flag_serves_the_classic_port_only() {
    let dir = tempfile::tempdir().unwrap();
    let murmur = pair("murmur.example.com");
    let (cert, key) = (dir.path().join("murmur.pem"), dir.path().join("murmur.key"));
    std::fs::write(&cert, &murmur.cert).unwrap();
    std::fs::write(&key, &murmur.key).unwrap();
    let data = dir.path().join("data");
    let bin = start(
        &data,
        &[
            "-mumble-classic-tls-cert",
            cert.to_str().unwrap(),
            "-mumble-classic-tls-key",
            key.to_str().unwrap(),
        ],
    );
    rt().block_on(async {
        let a = join(bin.classic, "classic", None).await;
        assert_eq!(
            a.leaf, murmur.der,
            "the classic port does not serve -mumble-classic-tls-cert"
        );
    });
    let https = first_cert(&data.join("tls").join("dev-cert.pem"));
    assert_ne!(https, murmur.der, "HTTPS took the classic certificate too");
}

/// -mumble-classic=false: no classic port.
#[test]
fn the_gateway_can_be_turned_off() {
    let dir = tempfile::tempdir().unwrap();
    let https = free_port();
    let classic = free_port();
    let child = Command::new(env!("CARGO_BIN_EXE_mumble-neo"))
        .args([
            "-listen",
            &format!("127.0.0.1:{https}"),
            "-mumble-classic=false",
            "-mumble-classic-listen",
            &format!("127.0.0.1:{classic}"),
            "-data-dir",
        ])
        .arg(dir.path())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let bin = Bin {
        child,
        https,
        classic,
    };
    let deadline = Instant::now() + Duration::from_secs(20);
    while TcpStream::connect(("127.0.0.1", bin.https)).is_err() {
        assert!(Instant::now() < deadline, "server did not come up");
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(TcpStream::connect(("127.0.0.1", bin.classic)).is_err());
}

/// `-h` prints the usage with the classic flags to stderr and exits 0, as
/// Go's flag package does (the integration harness checks for
/// `-mumble-classic-listen` in it).
#[test]
fn help_lists_the_classic_flags() {
    let out = Command::new(env!("CARGO_BIN_EXE_mumble-neo"))
        .arg("-h")
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(0));
    let text = String::from_utf8_lossy(&out.stderr);
    for f in [
        "-mumble-classic-listen",
        "-mumble-classic-tls-cert",
        "-mumble-classic\n",
    ] {
        assert!(text.contains(f), "{f:?} missing from:\n{text}");
    }
}
