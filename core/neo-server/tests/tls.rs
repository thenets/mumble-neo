//! The TCP listener over real TLS connections: HTTP/1.1 keep-alive and Go's
//! limits (431 over 1 MiB of headers, 400 for a malformed request, the 10 s
//! header timeout), HTTP/2 after ALPN (the web handler, HEAD, 250 concurrent
//! streams, the relay path's 400), and `-tls-cert` files: served, reloaded
//! when they change, kept when a reload fails. Each test runs its own server
//! on a free port and stops it when it ends, on failure too.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use neo_server::assets::Assets;
use neo_server::certs::{self, FileSource};
use neo_server::server;
use neo_server::web::{Handler, Options};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;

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

#[allow(deprecated)]
fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

/// A server on a free port, stopped (and its thread joined) on drop.
struct Srv {
    addr: SocketAddr,
    stop: Arc<tokio::sync::Notify>,
    thread: Option<std::thread::JoinHandle<Result<(), String>>>,
}

impl Drop for Srv {
    fn drop(&mut self) {
        self.stop.notify_one();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn web() -> Arc<Handler> {
    let mut o = Options::new("vtest", "ctest", Assets::Memory(vec![]));
    o.alt_svc = Some("h3=\":4433\"; ma=86400".into());
    o.relay = true;
    o.max_users = 5;
    Arc::new(Handler::new(o))
}

fn serve(src: Arc<dyn certs::Source>) -> Srv {
    let cfg = Arc::new(certs::tcp_tls_config(src, &certs::TCP_PROTOCOLS).unwrap());
    let l = server::bind("127.0.0.1:0").unwrap();
    let addr = l.local_addr().unwrap();
    let stop = Arc::new(tokio::sync::Notify::new());
    let s = stop.clone();
    let thread = std::thread::spawn(move || server::serve_until_with(l, web(), None, s, cfg));
    Srv {
        addr,
        stop,
        thread: Some(thread),
    }
}

fn dev_serve(dir: &std::path::Path) -> Srv {
    let src = server::dev_source(dir, &["localhost".into(), "127.0.0.1".into()]).unwrap();
    serve(src)
}

async fn connect(addr: SocketAddr, alpn: &[&[u8]]) -> TlsStream<TcpStream> {
    let p = provider();
    let mut cfg = rustls::ClientConfig::builder_with_provider(p.clone())
        .with_safe_default_protocol_versions()
        .unwrap()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AcceptAny(p)))
        .with_no_client_auth();
    cfg.alpn_protocols = alpn.iter().map(|a| a.to_vec()).collect();
    let tcp = TcpStream::connect(addr).await.unwrap();
    TlsConnector::from(Arc::new(cfg))
        .connect(ServerName::try_from("localhost").unwrap(), tcp)
        .await
        .unwrap()
}

fn rt() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
}

/// One HTTP/1.1 answer: the head, and the body its Content-Length gives.
/// `buf` keeps what was read beyond it.
async fn read_answer(s: &mut TlsStream<TcpStream>, buf: &mut Vec<u8>) -> (String, Vec<u8>) {
    let mut chunk = [0u8; 8192];
    let end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        let n = tokio::time::timeout(Duration::from_secs(5), s.read(&mut chunk))
            .await
            .expect("an answer in time")
            .unwrap();
        assert!(
            n > 0,
            "closed before a whole head: {:?}",
            String::from_utf8_lossy(buf)
        );
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..end]).into_owned();
    buf.drain(..end);
    let len = head
        .lines()
        .find_map(|l| l.strip_prefix("Content-Length: "))
        .map_or(0, |v| v.trim().parse().unwrap());
    while buf.len() < len {
        let n = s.read(&mut chunk).await.unwrap();
        assert!(n > 0, "closed in the body");
        buf.extend_from_slice(&chunk[..n]);
    }
    let body = buf.drain(..len).collect();
    (head, body)
}

/// Whether the server closed the connection (EOF or a reset) within `wait`.
async fn closed_within(s: &mut TlsStream<TcpStream>, wait: Duration) -> bool {
    let mut b = [0u8; 64];
    matches!(
        tokio::time::timeout(wait, s.read(&mut b)).await,
        Ok(Ok(0) | Err(_))
    )
}

#[test]
fn http1_keeps_the_connection_until_the_client_closes_it() {
    let dir = tempfile::tempdir().unwrap();
    let srv = dev_serve(dir.path());
    rt().block_on(async {
        let mut s = connect(srv.addr, &[b"http/1.1"]).await;
        assert_eq!(s.get_ref().1.alpn_protocol(), Some(&b"http/1.1"[..]));
        let mut buf = Vec::new();
        s.write_all(b"GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n")
            .await
            .unwrap();
        let (head, body) = read_answer(&mut s, &mut buf).await;
        assert!(head.starts_with("HTTP/1.1 200 OK\r\n"), "{head}");
        assert!(!head.contains("Connection: close"), "{head}");
        assert!(head.contains("Alt-Svc: h3=\":4433\"; ma=86400\r\n"), "{head}");
        assert!(body.starts_with(b"{\"status\":\"ok\""));

        // Two pipelined requests; the second asks to close.
        s.write_all(
            b"GET /api/v1/info HTTP/1.1\r\nHost: 127.0.0.1:9\r\n\r\nHEAD /healthz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
        )
        .await
        .unwrap();
        let (head, body) = read_answer(&mut s, &mut buf).await;
        assert!(head.starts_with("HTTP/1.1 200 OK\r\n"), "{head}");
        let body = String::from_utf8(body).unwrap();
        assert!(body.contains("\"url\":\"https://127.0.0.1:9/neo/v1\""), "{body}");
        // HEAD: the length of the body it would have, and no body.
        let mut chunk = [0u8; 4096];
        while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = s.read(&mut chunk).await.unwrap();
            assert!(n > 0);
            buf.extend_from_slice(&chunk[..n]);
        }
        let text = String::from_utf8_lossy(&buf).into_owned();
        let (head, rest) = text.split_once("\r\n\r\n").unwrap();
        assert!(head.contains("Connection: close"), "{head}");
        assert!(head.contains("Content-Length: "), "{head}");
        assert_eq!(rest, "", "HEAD has no body");
        assert!(closed_within(&mut s, Duration::from_secs(2)).await);

        // An HTTP/1.0 request is answered and closed.
        let mut s = connect(srv.addr, &[]).await;
        s.write_all(b"GET /healthz HTTP/1.0\r\n\r\n").await.unwrap();
        let mut buf = Vec::new();
        let (head, _) = read_answer(&mut s, &mut buf).await;
        assert!(head.contains("Connection: close"), "{head}");
        assert!(closed_within(&mut s, Duration::from_secs(2)).await);

        // A small request body is skipped, and the connection lives on.
        let mut s = connect(srv.addr, &[b"http/1.1"]).await;
        s.write_all(
            b"POST /healthz HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n\r\nhelloGET /healthz HTTP/1.1\r\nHost: x\r\n\r\n",
        )
        .await
        .unwrap();
        let mut buf = Vec::new();
        let (first, _) = read_answer(&mut s, &mut buf).await;
        assert!(!first.contains("Connection: close"), "{first}");
        let (second, _) = read_answer(&mut s, &mut buf).await;
        assert!(second.starts_with("HTTP/1.1 200 OK\r\n"), "{second}");
    });
}

#[test]
fn http1_refuses_huge_and_malformed_heads_like_go() {
    let dir = tempfile::tempdir().unwrap();
    let srv = dev_serve(dir.path());
    rt().block_on(async {
        // Flush the last TLS record before waiting for 431. Otherwise the
        // limit-crossing bytes can stay in rustls until the header timer ends.
        for ending in [&b"aaaa"[..], &b"\r\n\r\n"[..]] {
            let mut s = connect(srv.addr, &[b"http/1.1"]).await;
            let mut req = b"GET / HTTP/1.1\r\nHost: x\r\nX-Big: ".to_vec();
            req.resize(server::MAX_HEADER_BYTES - 3, b'a');
            req.extend_from_slice(ending);
            s.write_all(&req).await.unwrap();
            s.flush().await.unwrap();
            let mut got = Vec::new();
            tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut got))
                .await
                .expect("oversized head must receive 431 and close promptly")
                .unwrap();
            let text = String::from_utf8_lossy(&got);
            assert!(
                text.starts_with("HTTP/1.1 431 Request Header Fields Too Large\r\n"),
                "{text}"
            );
            assert!(
                text.ends_with("\r\n\r\n431 Request Header Fields Too Large"),
                "{text}"
            );
        }

        // Just under the limit is a request like any other.
        let mut s = connect(srv.addr, &[b"http/1.1"]).await;
        let mut req = b"GET /healthz HTTP/1.1\r\nHost: x\r\nX-Big: ".to_vec();
        req.resize(1 << 20, b'a');
        req.extend_from_slice(b"\r\n\r\n");
        s.write_all(&req).await.unwrap();
        s.flush().await.unwrap();
        let mut buf = Vec::new();
        let (head, _) = read_answer(&mut s, &mut buf).await;
        assert!(head.starts_with("HTTP/1.1 200 OK\r\n"), "{head}");

        for (req, why) in [
            (&b"NONSENSE\r\n\r\n"[..], "malformed HTTP request"),
            (
                b"GET / HTTP/2.0\r\nHost: x\r\n\r\n",
                "malformed HTTP version",
            ),
            (b"GET / HTTP/1.1\r\n\r\n", "missing required Host header"),
            (
                b"GET / HTTP/1.1\r\nHost: x\r\nno colon\r\n\r\n",
                "malformed MIME header line",
            ),
        ] {
            let mut s = connect(srv.addr, &[b"http/1.1"]).await;
            s.write_all(req).await.unwrap();
            s.flush().await.unwrap();
            let mut got = Vec::new();
            tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut got))
                .await
                .expect("malformed head must receive 400 and close promptly")
                .unwrap();
            let text = String::from_utf8_lossy(&got);
            assert!(text.starts_with("HTTP/1.1 400 Bad Request\r\n"), "{text}");
            assert!(text.ends_with(&format!("400 Bad Request: {why}")), "{text}");
        }
    });
}

/// A client that starts a request and never finishes its head is cut off
/// after Go's `ReadHeaderTimeout` (10 s).
#[test]
fn http1_drops_a_head_that_takes_longer_than_ten_seconds() {
    let dir = tempfile::tempdir().unwrap();
    let srv = dev_serve(dir.path());
    rt().block_on(async {
        let mut s = connect(srv.addr, &[b"http/1.1"]).await;
        s.write_all(b"GET /healthz HTTP/1.1\r\nHost: x\r\n")
            .await
            .unwrap();
        let start = Instant::now();
        assert!(closed_within(&mut s, Duration::from_secs(14)).await);
        let took = start.elapsed();
        assert!(
            took >= Duration::from_secs(9) && took < Duration::from_secs(13),
            "{took:?}"
        );
    });
}

/// Drives an HTTP/2 client connection, publishing the peer's stream limit.
fn spawn_h2(conn: h2::client::Connection<TlsStream<TcpStream>, bytes::Bytes>) -> Arc<AtomicUsize> {
    let max = Arc::new(AtomicUsize::new(0));
    let m = max.clone();
    tokio::spawn(async move {
        let mut conn = conn;
        let _ = std::future::poll_fn(|cx| {
            m.store(conn.max_concurrent_send_streams(), Ordering::SeqCst);
            std::future::Future::poll(std::pin::Pin::new(&mut conn), cx)
        })
        .await;
    });
    max
}

async fn h2_get(
    client: &h2::client::SendRequest<bytes::Bytes>,
    method: &str,
    uri: &str,
) -> (http::response::Parts, Vec<u8>) {
    let mut c = client.clone().ready().await.unwrap();
    let req = http::Request::builder()
        .method(method)
        .uri(uri)
        .body(())
        .unwrap();
    let (resp, _) = c.send_request(req, true).unwrap();
    let (parts, mut body) = resp.await.unwrap().into_parts();
    let mut out = Vec::new();
    while let Some(chunk) = body.data().await {
        let chunk = chunk.unwrap();
        let _ = body.flow_control().release_capacity(chunk.len());
        out.extend_from_slice(&chunk);
    }
    (parts, out)
}

#[test]
fn http2_serves_the_web_handler_with_250_streams_at_once() {
    let dir = tempfile::tempdir().unwrap();
    let srv = dev_serve(dir.path());
    rt().block_on(async {
        let tls = connect(srv.addr, &[b"h2", b"http/1.1"]).await;
        assert_eq!(tls.get_ref().1.alpn_protocol(), Some(&b"h2"[..]));
        let (client, conn) = h2::client::handshake(tls).await.unwrap();
        let max = spawn_h2(conn);
        let base = format!("https://127.0.0.1:{}", srv.addr.port());

        let (p, body) = h2_get(&client, "GET", &format!("{base}/api/v1/info")).await;
        assert_eq!(p.status, 200);
        let body = String::from_utf8(body).unwrap();
        assert!(
            body.contains(&format!("\"url\":\"{base}/neo/v1\"")),
            "the URL comes from :authority: {body}"
        );
        assert_eq!(p.headers["alt-svc"], "h3=\":4433\"; ma=86400");
        assert_eq!(p.headers["content-length"], body.len().to_string());
        assert!(p.headers.contains_key("date"));
        assert_eq!(max.load(Ordering::SeqCst), 250);

        let (p, body) = h2_get(&client, "HEAD", &format!("{base}/api/v1/info")).await;
        assert_eq!(p.status, 200);
        assert!(body.is_empty());

        // The relay is HTTP/1.1 only: its path without an upgrade is a 400.
        let (p, body) = h2_get(&client, "GET", &format!("{base}/neo/v1/ws")).await;
        assert_eq!(
            (p.status.as_u16(), body.as_slice()),
            (400, &b"WebSocket only\n"[..])
        );

        // More requests at once than the limit: the client queues the rest,
        // and every one is answered.
        let health = format!("{base}/healthz");
        let all =
            futures_util::future::join_all((0..400).map(|_| h2_get(&client, "GET", &health))).await;
        for (p, body) in all {
            assert_eq!(p.status, 200);
            assert!(body.starts_with(b"{\"status\":\"ok\""));
        }
    });
}

struct Pair {
    cert: String,
    key: String,
    der: Vec<u8>,
}

fn pair(name: &str) -> Pair {
    let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256).unwrap();
    let params = rcgen::CertificateParams::new(vec![name.to_string()]).unwrap();
    let cert = params.self_signed(&key).unwrap();
    Pair {
        cert: cert.pem(),
        key: key.serialize_pem(),
        der: cert.der().to_vec(),
    }
}

async fn served_cert(addr: SocketAddr) -> Vec<u8> {
    let s = connect(addr, &[b"http/1.1"]).await;
    s.get_ref().1.peer_certificates().unwrap()[0].to_vec()
}

#[test]
fn file_certificates_reload_on_change_and_a_bad_reload_keeps_the_old_one() {
    let dir = tempfile::tempdir().unwrap();
    let (cert_path, key_path) = (dir.path().join("cert.pem"), dir.path().join("key.pem"));
    let (one, two) = (pair("localhost"), pair("localhost"));
    std::fs::write(&cert_path, &one.cert).unwrap();
    std::fs::write(&key_path, &one.key).unwrap();

    // A key that is not the certificate's is refused, as Go's X509KeyPair
    // refuses it.
    let other = dir.path().join("other-key.pem");
    std::fs::write(&other, &two.key).unwrap();
    let e = FileSource::new(&cert_path, &other).unwrap_err();
    assert!(e.contains("private key does not match"), "{e}");
    let e = FileSource::new(&cert_path, &dir.path().join("missing.pem")).unwrap_err();
    assert!(e.contains("missing.pem"), "{e}");

    let src = FileSource::new(&cert_path, &key_path).unwrap();
    let log = Arc::new(Mutex::new(Vec::<String>::new()));
    let l = log.clone();
    src.watch(
        Duration::from_millis(100),
        Arc::new(move |line| l.lock().unwrap().push(line.to_string())),
    );
    let srv = serve(src.clone());
    let rt = rt();
    assert_eq!(rt.block_on(served_cert(srv.addr)), one.der);

    // New files: the next handshake gets the new certificate.
    std::fs::write(&cert_path, &two.cert).unwrap();
    std::fs::write(&key_path, &two.key).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while rt.block_on(served_cert(srv.addr)) != two.der {
        assert!(
            Instant::now() < deadline,
            "not reloaded: {:?}",
            log.lock().unwrap()
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        log.lock()
            .unwrap()
            .iter()
            .any(|l| l.contains("tls certificate reloaded")),
        "{:?}",
        log.lock().unwrap()
    );

    // A broken certificate file: the reload fails, the old pair stays.
    std::fs::write(&cert_path, "not a certificate").unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !log
        .lock()
        .unwrap()
        .iter()
        .any(|l| l.contains("reload failed"))
    {
        assert!(Instant::now() < deadline, "no failed reload logged");
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(src.reload().is_err());
    assert_eq!(rt.block_on(served_cert(srv.addr)), two.der);
    assert_eq!(certs::Source::hashes(&*src), Vec::<[u8; 32]>::new());
    assert!(certs::Source::not_after(&*src).is_some());
}
