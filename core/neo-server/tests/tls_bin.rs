//! The mumble-neo binary's TLS modes, as an operator runs it: `-tls-cert` /
//! `-tls-key` on both listeners with SIGHUP reloading them, SIGTERM ending
//! it cleanly, `-http-listen` on loopback only, the flag checks Go makes, and
//! the development certificate kept in `<data-dir>/tls` as Go keeps it. Each
//! test starts the binary on free ports and kills it when it ends, on failure
//! too. Unix only: it sends signals.
#![cfg(unix)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use neo_server::{assets::Assets, certs, server};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::pem::PemObject as _;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, RootCertStore, SignatureScheme};
use wtransport::proto::frame::{Frame, FrameKind};
use wtransport::proto::headers::Headers;
use wtransport::proto::settings::Settings;
use wtransport::proto::stream_header::StreamHeader;
use wtransport::quinn;

#[allow(deprecated)]
fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

/// Accepts any certificate and records the leaf.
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

fn client_config(alpn: &[u8], seen: Arc<Mutex<Vec<u8>>>) -> rustls::ClientConfig {
    let p = provider();
    let mut cfg = rustls::ClientConfig::builder_with_provider(p.clone())
        .with_safe_default_protocol_versions()
        .unwrap()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Record(p, seen)))
        .with_no_client_auth();
    cfg.alpn_protocols = vec![alpn.to_vec()];
    cfg
}

/// The leaf the TCP listener serves now.
fn tcp_leaf(port: u16) -> Vec<u8> {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let mut tcp = TcpStream::connect(("127.0.0.1", port)).unwrap();
    tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut conn = rustls::ClientConnection::new(
        Arc::new(client_config(b"http/1.1", seen.clone())),
        ServerName::try_from("localhost").unwrap(),
    )
    .unwrap();
    while conn.is_handshaking() {
        conn.complete_io(&mut tcp).unwrap();
    }
    seen.lock().unwrap().clone()
}

/// The leaf the QUIC listener serves now (ALPN h3).
fn quic_leaf(port: u16) -> Vec<u8> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let mut cfg = client_config(b"h3", seen.clone());
        cfg.alpn_protocols = vec![b"h3".to_vec()];
        let qc = quinn::crypto::rustls::QuicClientConfig::try_from(cfg).unwrap();
        let mut ep = quinn::Endpoint::client("127.0.0.1:0".parse().unwrap()).unwrap();
        ep.set_default_client_config(quinn::ClientConfig::new(Arc::new(qc)));
        let conn = ep
            .connect(format!("127.0.0.1:{port}").parse().unwrap(), "localhost")
            .unwrap()
            .await
            .unwrap();
        conn.close(0u32.into(), b"");
        ep.wait_idle().await;
        seen.lock().unwrap().clone()
    })
}

struct Bin {
    child: Child,
    port: u16,
    stderr: Arc<Mutex<String>>,
    stderr_changed: Arc<Condvar>,
}

impl Drop for Bin {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Bin {
    fn logged(&self, needle: &str) -> bool {
        self.stderr.lock().unwrap().contains(needle)
    }

    fn wait_log(&self, needle: &str, timeout: Duration) {
        let (log, _) = self
            .stderr_changed
            .wait_timeout_while(self.stderr.lock().unwrap(), timeout, |s| {
                !s.contains(needle)
            })
            .unwrap();
        assert!(log.contains(needle), "missing {needle:?} in {log}");
    }

    fn signal(&self, sig: libc::c_int) {
        // SAFETY: a plain kill(2) of the child this test started.
        let r = unsafe { libc::kill(self.child.id() as libc::pid_t, sig) };
        assert_eq!(r, 0);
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

fn command(data: &Path, port: u16, extra: &[&str]) -> Command {
    let binary = std::env::var_os("NEO_TLS_SERVER_BIN")
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_mumble-neo").into());
    let mut c = Command::new(binary);
    // No classic gateway: its default port (64738) is the same for every
    // run, and tests run side by side.
    c.args([
        "-listen",
        &format!("127.0.0.1:{port}"),
        "-mumble-classic=false",
        "-data-dir",
    ])
    .arg(data)
    .args(extra);
    c
}

fn start(data: &Path, extra: &[&str]) -> Bin {
    let mut bin = spawn(data, extra);
    let port = bin.port;
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(st) = bin.child.try_wait().unwrap() {
            panic!("server exited early: {st}: {}", bin.stderr.lock().unwrap());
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

/// Starts the binary with its stderr collected, without waiting for it.
fn spawn(data: &Path, extra: &[&str]) -> Bin {
    let port = free_port();
    let mut child = command(data, port, extra)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let stderr = Arc::new(Mutex::new(String::new()));
    let pipe = child.stderr.take().unwrap();
    let s = stderr.clone();
    let stderr_changed = Arc::new(Condvar::new());
    let changed = stderr_changed.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(pipe).lines() {
            let Ok(line) = line else { return };
            let mut s = s.lock().unwrap();
            s.push_str(&line);
            s.push('\n');
            changed.notify_all();
        }
    });
    Bin {
        child,
        port,
        stderr,
        stderr_changed,
    }
}

fn wait_for(what: &str, secs: u64, mut ok: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(secs);
    while !ok() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

struct Pair {
    cert: String,
    key: String,
    der: Vec<u8>,
}

fn pair() -> Pair {
    let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256).unwrap();
    let params =
        rcgen::CertificateParams::new(vec!["localhost".to_string(), "127.0.0.1".to_string()])
            .unwrap();
    let cert = params.self_signed(&key).unwrap();
    Pair {
        cert: cert.pem(),
        key: key.serialize_pem(),
        der: cert.der().to_vec(),
    }
}

#[test]
fn certificate_files_serve_both_listeners_and_sighup_reloads_them() {
    let dir = tempfile::tempdir().unwrap();
    let (cert, key) = (dir.path().join("cert.pem"), dir.path().join("key.pem"));
    let (one, two) = (pair(), pair());
    std::fs::write(&cert, &one.cert).unwrap();
    std::fs::write(&key, &one.key).unwrap();
    let bin = start(
        &dir.path().join("data"),
        &[
            "-tls-cert",
            cert.to_str().unwrap(),
            "-tls-key",
            key.to_str().unwrap(),
        ],
    );
    assert!(bin.logged(" tls=files "), "{}", bin.stderr.lock().unwrap());
    assert_eq!(tcp_leaf(bin.port), one.der);
    assert_eq!(quic_leaf(bin.port), one.der);

    // /api/v1/info: nothing to pin, the file certificate's expiry.
    let (code, _, body) =
        server::get("127.0.0.1", &bin.port.to_string(), "/api/v1/info", "").unwrap();
    assert_eq!(code, 200);
    let want = certs::rfc3339(certs::leaf_not_after(&one.der).unwrap());
    assert!(
        body.contains(&format!("\"certHashes\":[],\"certNotAfter\":\"{want}\"")),
        "{body}"
    );

    // New files and a SIGHUP: both listeners serve the new pair at once.
    std::fs::write(&cert, &two.cert).unwrap();
    std::fs::write(&key, &two.key).unwrap();
    bin.signal(libc::SIGHUP);
    wait_for("the reload", 5, || tcp_leaf(bin.port) == two.der);
    assert_eq!(quic_leaf(bin.port), two.der);
    wait_for("the SIGHUP log line", 5, || {
        bin.logged("SIGHUP: tls certificate reloaded")
    });

    // A broken file and a SIGHUP: logged, the pair in use stays.
    std::fs::write(&cert, "garbage").unwrap();
    bin.signal(libc::SIGHUP);
    wait_for("the failed reload", 5, || {
        bin.logged("SIGHUP: tls certificate reload failed; keeping the previous one")
    });
    assert_eq!(tcp_leaf(bin.port), two.der);
    assert_eq!(quic_leaf(bin.port), two.der);

    // SIGTERM: the listeners stop, the store closes, exit status 0.
    let mut bin = bin;
    bin.signal(libc::SIGTERM);
    let deadline = Instant::now() + Duration::from_secs(15);
    let status = loop {
        if let Some(st) = bin.child.try_wait().unwrap() {
            break st;
        }
        assert!(Instant::now() < deadline, "no exit after SIGTERM");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(status.success(), "{status}");
    wait_for("the shutdown log line", 5, || bin.logged("shutting down"));
}

#[test]
fn file_watcher_reloads_and_retains_the_pair_on_both_listeners() {
    let dir = tempfile::tempdir().unwrap();
    let (cert, key) = (dir.path().join("cert.pem"), dir.path().join("key.pem"));
    let (one, two) = (pair(), pair());
    std::fs::write(&cert, &one.cert).unwrap();
    std::fs::write(&key, &one.key).unwrap();
    let bin = start(
        &dir.path().join("data"),
        &[
            "-tls-cert",
            cert.to_str().unwrap(),
            "-tls-key",
            key.to_str().unwrap(),
        ],
    );
    assert_eq!(tcp_leaf(bin.port), one.der);
    assert_eq!(quic_leaf(bin.port), one.der);

    std::fs::write(&cert, &two.cert).unwrap();
    std::fs::write(&key, &two.key).unwrap();
    let deadline = certs::FILE_POLL + Duration::from_secs(5);
    bin.wait_log("msg=\"tls certificate reloaded\"", deadline);
    assert_eq!(tcp_leaf(bin.port), two.der);
    assert_eq!(quic_leaf(bin.port), two.der);

    std::fs::write(&cert, "invalid PEM").unwrap();
    bin.wait_log(
        "tls certificate reload failed; keeping the previous one",
        deadline,
    );
    assert_eq!(tcp_leaf(bin.port), two.der);
    assert_eq!(quic_leaf(bin.port), two.der);
}

fn trusted_config(der: Vec<u8>, alpn: &[u8]) -> rustls::ClientConfig {
    let mut roots = RootCertStore::empty();
    roots.add(CertificateDer::from(der)).unwrap();
    let mut cfg = rustls::ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    cfg.alpn_protocols = vec![alpn.to_vec()];
    cfg
}

async fn h3_index(port: u16, cfg: rustls::ClientConfig) -> (Headers, Vec<u8>) {
    let qc = quinn::crypto::rustls::QuicClientConfig::try_from(cfg).unwrap();
    let mut endpoint = quinn::Endpoint::client("127.0.0.1:0".parse().unwrap()).unwrap();
    endpoint.set_default_client_config(quinn::ClientConfig::new(Arc::new(qc)));
    let conn = endpoint
        .connect(format!("127.0.0.1:{port}").parse().unwrap(), "localhost")
        .unwrap()
        .await
        .unwrap();
    let mut control = conn.open_uni().await.unwrap();
    let mut bytes = Vec::new();
    StreamHeader::new_control().write(&mut bytes).unwrap();
    Settings::builder()
        .build()
        .generate_frame()
        .write(&mut bytes)
        .unwrap();
    control.write_all(&bytes).await.unwrap();
    let authority = format!("localhost:{port}");
    let request: Headers = [
        (":method", "GET"),
        (":scheme", "https"),
        (":authority", &authority),
        (":path", "/"),
    ]
    .into_iter()
    .map(|(name, value)| (name.to_string(), value.to_string()))
    .collect();
    let (mut sender, mut receiver) = conn.open_bi().await.unwrap();
    bytes.clear();
    request.generate_frame().write(&mut bytes).unwrap();
    sender.write_all(&bytes).await.unwrap();
    sender.finish().unwrap();
    let response = receiver.read_to_end(1024 * 1024).await.unwrap();
    let mut response = response.as_slice();
    let first = Frame::read(&mut response).unwrap().unwrap();
    let headers = Headers::with_frame(&first).unwrap();
    let mut body = Vec::new();
    while let Some(frame) = Frame::read(&mut response).unwrap() {
        assert!(matches!(frame.kind(), FrameKind::Data));
        body.extend_from_slice(frame.payload());
    }
    (headers, body)
}

async fn h2_index(port: u16, cfg: rustls::ClientConfig) -> Vec<u8> {
    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let tls = tokio_rustls::TlsConnector::from(Arc::new(cfg))
        .connect(ServerName::try_from("localhost").unwrap(), tcp)
        .await
        .unwrap();
    assert_eq!(tls.get_ref().1.alpn_protocol(), Some(&b"h2"[..]));
    let (mut client, conn) = h2::client::handshake(tls).await.unwrap();
    tokio::spawn(conn);
    let request = http::Request::get(format!("https://localhost:{port}/"))
        .body(())
        .unwrap();
    let (response, _) = client.send_request(request, true).unwrap();
    let response = response.await.unwrap();
    assert_eq!(response.status(), 200);
    let mut recv = response.into_body();
    let mut body = Vec::new();
    while let Some(frame) = recv.data().await {
        let frame = frame.unwrap();
        recv.flow_control().release_capacity(frame.len()).unwrap();
        body.extend_from_slice(&frame);
    }
    body
}

#[test]
#[ignore = "requires make server and the embedded production web build"]
fn trusted_http3_serves_the_release_index_on_the_advertised_port() {
    let dir = tempfile::tempdir().unwrap();
    let (cert, key) = (dir.path().join("cert.pem"), dir.path().join("key.pem"));
    let local = pair();
    std::fs::write(&cert, &local.cert).unwrap();
    std::fs::write(&key, &local.key).unwrap();
    let bin = start(
        &dir.path().join("data"),
        &[
            "-tls-cert",
            cert.to_str().unwrap(),
            "-tls-key",
            key.to_str().unwrap(),
        ],
    );
    let port = bin.port;
    let tcp = TcpStream::connect(("127.0.0.1", port)).unwrap();
    tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    tcp.set_write_timeout(Some(Duration::from_secs(5))).unwrap();
    let conn = rustls::ClientConnection::new(
        Arc::new(trusted_config(local.der.clone(), b"http/1.1")),
        ServerName::try_from("localhost").unwrap(),
    )
    .unwrap();
    let mut tls = rustls::StreamOwned::new(conn, tcp);
    write!(
        tls,
        "GET / HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    tls.flush().unwrap();
    let mut response = Vec::new();
    tls.read_to_end(&mut response).unwrap();
    let split = response.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let headers = std::str::from_utf8(&response[..split])
        .unwrap()
        .to_ascii_lowercase();
    assert!(headers.starts_with("http/1.1 200 "), "{headers}");
    let alt_svc = format!("alt-svc: h3=\":{port}\"; ma=86400");
    assert!(headers.lines().any(|line| line == alt_svc), "{headers}");
    let index = Assets::Embedded
        .file("index.html")
        .expect("missing built web index");
    assert_eq!(&response[split + 4..], &*index.data);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let h2_body = rt.block_on(async {
        tokio::time::timeout(
            Duration::from_secs(5),
            h2_index(port, trusted_config(local.der.clone(), b"h2")),
        )
        .await
        .expect("HTTP/2 request timed out")
    });
    assert_eq!(h2_body, &*index.data);
    let (headers, body) = rt.block_on(async {
        tokio::time::timeout(
            Duration::from_secs(5),
            h3_index(port, trusted_config(local.der, b"h3")),
        )
        .await
        .expect("HTTP/3 request timed out")
    });
    assert_eq!(headers.as_ref()[":status"], "200");
    assert_eq!(
        headers.as_ref()["content-length"],
        index.data.len().to_string()
    );
    assert_eq!(body, &*index.data);
}

#[test]
fn plain_http_listens_on_loopback_only() {
    let dir = tempfile::tempdir().unwrap();
    let plain = free_port();
    let bin = start(
        &dir.path().join("data"),
        &["-http-listen", &format!("127.0.0.1:{plain}")],
    );
    let mut tcp = TcpStream::connect(("127.0.0.1", plain)).unwrap();
    tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    tcp.write_all(
        b"GET /healthz HTTP/1.1\r\nHost: x\r\n\r\nGET /api/v1/info HTTP/1.1\r\nHost: voice.example.com\r\nConnection: close\r\n\r\n",
    )
    .unwrap();
    let mut got = String::new();
    tcp.read_to_string(&mut got).unwrap();
    assert_eq!(got.matches("HTTP/1.1 200 OK\r\n").count(), 2, "{got}");
    assert!(got.contains("https://voice.example.com/neo/v1"), "{got}");
    drop(bin);

    let data = dir.path().join("data");
    for (args, want) in [
        (
            vec!["-http-listen", "0.0.0.0:1"],
            "want a loopback address and port",
        ),
        (
            vec!["-tls-cert", "a.pem"],
            "-tls-cert and -tls-key must be given together",
        ),
        (
            vec![
                "-acme-domains",
                "voice.example.com",
                "-tls-cert",
                "a.pem",
                "-tls-key",
                "b.pem",
            ],
            "-acme-domains and -tls-cert are mutually exclusive",
        ),
    ] {
        // config.Validate's messages: exit 1, as Go's run returns them.
        let out = command(&data, free_port(), &args).output().unwrap();
        assert_eq!(out.status.code(), Some(1), "{args:?}");
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(err.contains(want), "{args:?}: {err}");
    }
    // A key that is not the certificate's stops the start.
    let p = pair();
    let (cert, key) = (dir.path().join("c.pem"), dir.path().join("k.pem"));
    std::fs::write(&cert, &p.cert).unwrap();
    std::fs::write(&key, pair().key).unwrap();
    let out = command(
        &data,
        free_port(),
        &[
            "-tls-cert",
            cert.to_str().unwrap(),
            "-tls-key",
            key.to_str().unwrap(),
        ],
    )
    .output()
    .unwrap();
    assert!(!out.status.success());
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("private key does not match"),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

/// Go keeps the development pair in `<data-dir>/tls`; a data directory moved
/// between the servers keeps its certificate (and a client's pin on it).
#[test]
fn the_development_certificate_lives_in_data_tls_like_go() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let bin = start(&data, &[]);
    assert!(bin.logged(" tls=dev "), "{}", bin.stderr.lock().unwrap());
    // Go's line: the certificate's path as filepath.Join writes it.
    assert!(
        bin.logged("msg=\"tls: development certificates (self-signed HTTPS, rotating QUIC certificate pinned via /api/v1/info)\""),
        "{}",
        bin.stderr.lock().unwrap()
    );
    let pem = data.join("tls").join("dev-cert.pem");
    let on_disk = CertificateDer::pem_file_iter(&pem)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .to_vec();
    assert!(data.join("tls").join("dev-key.pem").exists());
    assert_eq!(tcp_leaf(bin.port), on_disk);
    drop(bin);
    let bin = start(&data, &[]);
    assert_eq!(tcp_leaf(bin.port), on_disk, "the same pair after a restart");
}

/// Go `TestShutdownWhileServeStarts`, for the whole binary: Go watches
/// SIGINT and SIGTERM (`signal.NotifyContext`) from right after the command
/// line, so a signal while the server is still starting lets the start
/// finish and then shuts down as usual (the "shutting down" line, every
/// listener stopped, the store closed), exit status 0, with no hang. The
/// start is held at a known point by an `-ffmpeg` that does not answer its
/// probe until the test lets it (the probe is a start step in both
/// servers); the signal arrives there, before anything listens.
#[test]
fn a_sigterm_while_the_server_is_starting_ends_it_cleanly_like_go() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let ffmpeg = dir.path().join("ffmpeg-stalls");
    let (started, release) = (
        dir.path().join("ffmpeg-stalls.started"),
        dir.path().join("ffmpeg-stalls.release"),
    );
    // Gives up on its own after 10 s, so a failed test leaves nothing behind.
    std::fs::write(
        &ffmpeg,
        "#!/bin/sh\n: > \"$0.started\"\ni=0\nwhile [ ! -e \"$0.release\" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done\nexit 1\n",
    )
    .unwrap();
    std::fs::set_permissions(&ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut bin = spawn(
        &dir.path().join("data"),
        &[
            "-video-transcode",
            "auto",
            "-ffmpeg",
            ffmpeg.to_str().unwrap(),
        ],
    );
    wait_for("the ffmpeg probe", 20, || started.exists());
    assert!(!bin.logged("mumble-neo listening"), "still starting");
    bin.signal(libc::SIGTERM);
    // Let the signal land while the start is held, then let it go on.
    std::thread::sleep(Duration::from_millis(200));
    assert!(
        bin.child.try_wait().unwrap().is_none(),
        "killed by the signal"
    );
    std::fs::write(&release, "").unwrap();
    let deadline = Instant::now() + Duration::from_secs(15);
    let status = loop {
        if let Some(st) = bin.child.try_wait().unwrap() {
            break st;
        }
        assert!(
            Instant::now() < deadline,
            "no exit after a SIGTERM during the start"
        );
        std::thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(
        status.code(),
        Some(0),
        "{status}: {}",
        bin.stderr.lock().unwrap()
    );
    wait_for("the shutdown log line", 5, || bin.logged("shutting down"));
    let log = bin.stderr.lock().unwrap().clone();
    let (up, down) = (
        log.find("mumble-neo listening")
            .expect("the start finished"),
        log.find("shutting down").unwrap(),
    );
    assert!(up < down, "{log}");
    assert!(log.contains("screen share transcoding off"), "{log}");
}
