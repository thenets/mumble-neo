//! Plain HTTP/3 and the WebTransport CONNECT's refusals, over a real UDP
//! listener with a raw HTTP/3 client (quinn and wtransport-proto's frames),
//! so the status line and body are visible as a browser gets them: Go
//! answers `GET /api/v1/info` over h3 (what its `Alt-Svc` promises), and
//! refuses a CONNECT with `http.Error` (403 origin, 429 rate, 503 cap).
//! Each test starts its own server and shuts it down, on failure too.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use neo_server::assets::Assets;
use neo_server::certs::{Rotating, RotatingOptions};
use neo_server::origin::OriginPolicy;
use neo_server::quic::{Handler, Options, Server, Session, WebH3};
use neo_server::web::{Handler as Web, Options as WebOptions};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use wtransport::proto::frame::{Frame, FrameKind};
use wtransport::proto::headers::Headers;
use wtransport::proto::settings::Settings;
use wtransport::proto::stream_header::StreamHeader;
use wtransport::quinn;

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

/// A session handler that holds the session open without authenticating,
/// so it keeps counting against the cap.
fn hold() -> Handler {
    Arc::new(|s: Arc<Session>| Box::pin(async move { s.closed().await }))
}

struct Fixture {
    server: Option<Server>,
    addr: SocketAddr,
    rt: tokio::runtime::Runtime,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if let Some(s) = self.server.take() {
            s.shutdown();
        }
    }
}

fn start(configure: impl FnOnce(&mut Options)) -> Fixture {
    let certs = Rotating::new(RotatingOptions::default()).unwrap();
    let mut web = WebOptions::new("vtest", "ctest", Assets::Memory(vec![]));
    web.alt_svc = Some("h3=\":4433\"; ma=86400".into());
    web.max_users = 9;
    let mut o = Options::new("127.0.0.1:0".parse().unwrap(), certs, hold());
    o.http = Some(Arc::new(WebH3(Arc::new(Web::new(web)))));
    o.connect_rate = 1e6;
    o.connect_burst = 1_000_000;
    configure(&mut o);
    let server = Server::start(o).unwrap();
    let addr = server.local_addr();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    Fixture {
        server: Some(server),
        addr,
        rt,
    }
}

/// An HTTP/3 connection: QUIC with ALPN h3 and the client's control stream.
struct H3 {
    conn: quinn::Connection,
    _control: quinn::SendStream,
    _ep: quinn::Endpoint,
}

#[allow(deprecated)]
fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

async fn h3(addr: SocketAddr) -> H3 {
    let p = provider();
    let mut cfg = rustls::ClientConfig::builder_with_provider(p.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .unwrap()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AcceptAny(p)))
        .with_no_client_auth();
    cfg.alpn_protocols = vec![b"h3".to_vec()];
    let qc = quinn::crypto::rustls::QuicClientConfig::try_from(cfg).unwrap();
    let mut ep = quinn::Endpoint::client("127.0.0.1:0".parse().unwrap()).unwrap();
    ep.set_default_client_config(quinn::ClientConfig::new(Arc::new(qc)));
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

struct Answer {
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

impl Answer {
    fn status(&self) -> &str {
        self.headers.get(":status").map_or("", String::as_str)
    }
}

impl H3 {
    /// One request: its header fields, the stream left open for a CONNECT
    /// (finishing it would end the session request) and finished otherwise.
    async fn request(&self, fields: &[(&str, &str)]) -> Answer {
        let (mut send, mut recv) = self.conn.open_bi().await.unwrap();
        let h: Headers = fields
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        let mut b = Vec::new();
        h.generate_frame().write(&mut b).unwrap();
        send.write_all(&b).await.unwrap();
        if !fields.contains(&(":method", "CONNECT")) {
            send.finish().unwrap();
        }
        let mut data = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match tokio::time::timeout(Duration::from_secs(5), recv.read(&mut chunk)).await {
                Err(_) => panic!("no end of answer in time; got {} bytes", data.len()),
                Ok(Ok(Some(n))) => data.extend_from_slice(&chunk[..n]),
                Ok(Ok(None)) => break,
                Ok(Err(e)) => panic!("read after {} bytes: {e}", data.len()),
            }
        }
        let (mut headers, mut body) = (HashMap::new(), Vec::new());
        let mut rest = &data[..];
        while let Some(f) = Frame::read(&mut rest).unwrap() {
            match f.kind() {
                FrameKind::Headers => {
                    headers = Headers::with_frame(&f).unwrap().as_ref().clone();
                }
                FrameKind::Data => body.extend_from_slice(f.payload()),
                _ => {}
            }
        }
        Answer { headers, body }
    }

    async fn get(&self, method: &str, path: &str, authority: &str) -> Answer {
        self.request(&[
            (":method", method),
            (":scheme", "https"),
            (":authority", authority),
            (":path", path),
        ])
        .await
    }

    async fn connect(&self, authority: &str, origin: &str) -> Answer {
        self.request(&[
            (":method", "CONNECT"),
            (":scheme", "https"),
            (":protocol", "webtransport"),
            (":authority", authority),
            (":path", "/neo/v1"),
            ("origin", origin),
        ])
        .await
    }
}

#[test]
fn plain_http3_requests_reach_the_web_handler() {
    let f = start(|_| {});
    let authority = format!("127.0.0.1:{}", f.addr.port());
    f.rt.block_on(async {
        let c = h3(f.addr).await;
        let a = c.get("GET", "/api/v1/info", &authority).await;
        assert_eq!(a.status(), "200", "{:?}", a.headers);
        let body = String::from_utf8(a.body.clone()).unwrap();
        assert!(
            body.contains(&format!("\"url\":\"https://{authority}/neo/v1\"")),
            "the URL comes from :authority: {body}"
        );
        assert!(body.ends_with("\"maxUsers\":9}\n"), "{body}");
        // As on TCP: Alt-Svc on every answer, Date, the length, the CORS header.
        assert_eq!(a.headers["alt-svc"], "h3=\":4433\"; ma=86400");
        assert_eq!(a.headers["content-length"], a.body.len().to_string());
        assert!(a.headers["date"].ends_with(" GMT"), "{:?}", a.headers);
        assert_eq!(a.headers["access-control-allow-origin"], "*");

        // HEAD: the same head, no body.
        let h = c.get("HEAD", "/api/v1/info", &authority).await;
        assert_eq!(h.status(), "200");
        assert!(h.body.is_empty());
        assert_eq!(h.headers["content-length"], a.body.len().to_string());

        // Several requests on one connection, at once.
        let many =
            futures_util::future::join_all((0..20).map(|_| c.get("GET", "/healthz", &authority)))
                .await;
        for a in many {
            assert_eq!(a.status(), "200");
            assert!(String::from_utf8_lossy(&a.body).starts_with("{\"status\":\"ok\""));
        }
    });
}

#[test]
fn without_a_web_handler_other_paths_are_404() {
    let f = start(|o| o.http = None);
    let authority = format!("127.0.0.1:{}", f.addr.port());
    f.rt.block_on(async {
        let c = h3(f.addr).await;
        let a = c
            .request(&[
                (":method", "CONNECT"),
                (":scheme", "https"),
                (":protocol", "webtransport"),
                (":authority", &authority),
                (":path", "/elsewhere"),
            ])
            .await;
        assert_eq!(a.status(), "404");
    });
}

fn http_error(a: &Answer, status: &str, msg: &str) {
    assert_eq!(a.status(), status, "{:?}", a.headers);
    assert_eq!(String::from_utf8_lossy(&a.body), format!("{msg}\n"));
    assert_eq!(a.headers["content-type"], "text/plain; charset=utf-8");
    assert_eq!(a.headers["x-content-type-options"], "nosniff");
}

#[test]
fn a_connect_is_refused_like_go_403_429_and_503_at_the_cap() {
    // Origin.
    let f = start(|o| o.origin = OriginPolicy::new(&[], false));
    let authority = format!("127.0.0.1:{}", f.addr.port());
    f.rt.block_on(async {
        let c = h3(f.addr).await;
        let a = c.connect(&authority, "https://evil.example").await;
        http_error(&a, "403", "origin not allowed");
    });
    drop(f);

    // Rate: a burst of one, the second CONNECT is refused.
    let f = start(|o| {
        o.connect_rate = 0.001;
        o.connect_burst = 1;
        o.max_unauthenticated = 0;
    });
    let authority = format!("127.0.0.1:{}", f.addr.port());
    let origin = format!("https://{authority}");
    f.rt.block_on(async {
        // One session request per connection (wtransport takes one), as a
        // browser opens them.
        let c = h3(f.addr).await;
        // The first one spends the token and meets the cap of zero.
        let a = c.connect(&authority, &origin).await;
        http_error(&a, "503", "server busy");
        let c = h3(f.addr).await;
        let a = c.connect(&authority, &origin).await;
        http_error(&a, "429", "too many connection attempts");
    });
    drop(f);

    // The cap: one session still in its handshake holds the only place.
    let f = start(|o| o.max_unauthenticated = 1);
    let authority = format!("127.0.0.1:{}", f.addr.port());
    let origin = format!("https://{authority}");
    f.rt.block_on(async {
        let first = h3(f.addr).await;
        let (mut send, mut recv) = first.conn.open_bi().await.unwrap();
        let h: Headers = [
            (":method", "CONNECT"),
            (":scheme", "https"),
            (":protocol", "webtransport"),
            (":authority", authority.as_str()),
            (":path", "/neo/v1"),
            ("origin", origin.as_str()),
        ]
        .into_iter()
        .collect();
        let mut b = Vec::new();
        h.generate_frame().write(&mut b).unwrap();
        send.write_all(&b).await.unwrap();
        // Read one complete HEADERS frame. QUIC may deliver the frame in
        // pieces, and the session stream stays open after this response.
        let headers = tokio::time::timeout(Duration::from_secs(5), async {
            let mut bytes = Vec::new();
            loop {
                let chunk = recv.read_chunk(256, true).await.unwrap().unwrap();
                bytes.extend_from_slice(&chunk.bytes);
                if let Some(frame) = Frame::read(&mut bytes.as_slice()).unwrap() {
                    break Headers::with_frame(&frame).unwrap();
                }
                assert!(bytes.len() < 1024, "oversized CONNECT response");
            }
        })
        .await
        .unwrap();
        assert_eq!(headers.get(":status"), Some("200"));

        let second = h3(f.addr).await;
        let a = second.connect(&authority, &origin).await;
        http_error(&a, "503", "server busy");
        drop(send);
    });
}
