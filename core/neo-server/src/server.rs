//! HTTPS on one TCP port with a throwaway self-signed certificate (the Go
//! server's development certificate, which it keeps in `-data-dir`; this one
//! is made at every start until the port has a certificate store), HTTP/1.1,
//! one request per connection. The probe behind `-healthcheck` is here too.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, ring};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::{
    ClientConfig, ClientConnection, DigitallySignedStruct, ServerConfig, ServerConnection,
    SignatureScheme, StreamOwned,
};

#[cfg(test)]
use crate::assets::Assets;
#[cfg(test)]
use crate::web::Options;
use crate::web::{Handler, Request, http_date};

const IO_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_HEAD: usize = 16 * 1024;

// The classical ring provider is all this needs; the deprecation only points
// at the post-quantum key exchange, which the Go server does not offer either.
#[allow(deprecated)]
fn provider() -> Arc<CryptoProvider> {
    Arc::new(ring::default_provider())
}

/// `host:port` of a `-listen` value; Go's `:8443` means every interface.
pub fn bind_addr(listen: &str) -> String {
    if listen.starts_with(':') {
        format!("0.0.0.0{listen}")
    } else {
        listen.to_string()
    }
}

fn tls_config() -> Result<Arc<ServerConfig>, String> {
    let key = rcgen::KeyPair::generate().map_err(|e| format!("certificate key: {e}"))?;
    let params =
        rcgen::CertificateParams::new(vec!["localhost".into(), "127.0.0.1".into(), "::1".into()])
            .map_err(|e| format!("certificate: {e}"))?;
    let cert = params
        .self_signed(&key)
        .map_err(|e| format!("certificate: {e}"))?;
    let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key.serialize_der()));
    let cfg = ServerConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_no_client_auth()
        .with_single_cert(vec![cert.der().clone()], key_der)
        .map_err(|e| format!("tls: {e}"))?;
    Ok(Arc::new(cfg))
}

/// Whether the answer carries a `Content-Length`, as Go's server decides it:
/// not for 204 and 304, not for the 400 it writes itself, and not for the
/// redirect to a HEAD (`http.Redirect` writes no body there and sets none).
fn sends_length(method: &str, status: u16) -> bool {
    !matches!(status, 204 | 304 | 400) && !(method == "HEAD" && status == 307)
}

pub fn bind(listen: &str) -> Result<TcpListener, String> {
    let addr = bind_addr(listen);
    TcpListener::bind(&addr).map_err(|e| format!("listen {addr}: {e}"))
}

/// Accept connections forever, one thread each.
pub fn serve(listener: TcpListener, handler: Arc<Handler>) -> Result<(), String> {
    let cfg = tls_config()?;
    for conn in listener.incoming() {
        let Ok(tcp) = conn else { continue };
        let cfg = cfg.clone();
        let handler = handler.clone();
        std::thread::spawn(move || {
            let _ = handle(tcp, cfg, &handler);
        });
    }
    Ok(())
}

fn handle(tcp: TcpStream, cfg: Arc<ServerConfig>, handler: &Handler) -> std::io::Result<()> {
    tcp.set_read_timeout(Some(IO_TIMEOUT))?;
    tcp.set_write_timeout(Some(IO_TIMEOUT))?;
    let conn = ServerConnection::new(cfg).map_err(std::io::Error::other)?;
    let mut tls = StreamOwned::new(conn, tcp);

    let mut head = Vec::new();
    let mut buf = [0u8; 1024];
    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
        if head.len() > MAX_HEAD {
            return Ok(());
        }
        match tls.read(&mut buf) {
            Ok(0) => return Ok(()),
            Ok(n) => head.extend_from_slice(&buf[..n]),
            Err(e) => return Err(e),
        }
    }
    let text = String::from_utf8_lossy(&head);
    let mut lines = text.split("\r\n");
    let mut line = lines.next().unwrap_or("").split_whitespace();
    let (method, target) = (line.next().unwrap_or(""), line.next().unwrap_or(""));
    let headers = lines
        .take_while(|l| !l.is_empty())
        .filter_map(|l| l.split_once(':'))
        .map(|(n, v)| (n.trim().to_string(), v.trim().to_string()))
        .collect();
    let resp = handler.respond(&Request {
        method,
        target,
        headers,
    });

    let mut out = format!("HTTP/1.1 {} {}\r\n", resp.status, resp.reason());
    for (n, v) in &resp.headers {
        out.push_str(&format!("{n}: {v}\r\n"));
    }
    out.push_str(&format!("Date: {}\r\n", http_date(SystemTime::now())));
    if sends_length(method, resp.status) {
        out.push_str(&format!("Content-Length: {}\r\n", resp.body.len()));
    }
    out.push_str("Connection: close\r\n\r\n");
    tls.write_all(out.as_bytes())?;
    if method != "HEAD" {
        tls.write_all(&resp.body)?;
    }
    tls.conn.send_close_notify();
    let _ = tls.flush();
    Ok(())
}

/// Accepts any certificate: the probe runs beside the server, whose
/// certificate is often self-signed (the Go probe does the same).
#[derive(Debug)]
struct AcceptAny(Arc<CryptoProvider>);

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

/// `GET https://host:port/healthz`; Ok(status line's code and body).
pub fn get_healthz(host: &str, port: &str) -> Result<(u16, String), String> {
    get(host, port, "/healthz", "").map(|(code, _, body)| (code, body))
}

/// `GET https://host:port<path>` with `extra_headers` (each ending in
/// `\r\n`); Ok(status code, the head, the body as text).
pub fn get(
    host: &str,
    port: &str,
    path: &str,
    extra_headers: &str,
) -> Result<(u16, String, String), String> {
    let p = provider();
    let cfg = ClientConfig::builder_with_provider(p.clone())
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AcceptAny(p)))
        .with_no_client_auth();
    let name = ServerName::try_from("localhost").map_err(|e| e.to_string())?;
    let addr = format!(
        "{}:{port}",
        if host.contains(':') {
            format!("[{host}]")
        } else {
            host.to_string()
        }
    );
    let sock = addr
        .to_socket_addrs()
        .map_err(|e| e.to_string())?
        .next()
        .ok_or("no address")?;
    let tcp =
        TcpStream::connect_timeout(&sock, Duration::from_secs(3)).map_err(|e| e.to_string())?;
    tcp.set_read_timeout(Some(Duration::from_secs(3)))
        .map_err(|e| e.to_string())?;
    tcp.set_write_timeout(Some(Duration::from_secs(3)))
        .map_err(|e| e.to_string())?;
    let conn = ClientConnection::new(Arc::new(cfg), name).map_err(|e| e.to_string())?;
    let mut tls = StreamOwned::new(conn, tcp);
    tls.write_all(
        format!("GET {path} HTTP/1.1\r\nHost: {addr}\r\n{extra_headers}Connection: close\r\n\r\n")
            .as_bytes(),
    )
    .map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    // A close without close_notify after the body is still a full answer.
    let _ = tls.read_to_end(&mut raw);
    let text = String::from_utf8_lossy(&raw).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").ok_or("no HTTP answer")?;
    let code = head
        .split_whitespace()
        .nth(1)
        .and_then(|c| c.parse().ok())
        .ok_or("bad status line")?;
    Ok((code, head.to_string(), body.to_string()))
}

/// `-healthcheck`: Ok(()) when `/healthz` answers 200.
pub fn probe(host: &str, port: &str) -> Result<(), String> {
    let url = format!("https://{host}:{port}/healthz");
    match get_healthz(host, port) {
        Ok((200, _)) => Ok(()),
        Ok((code, _)) => Err(format!("healthcheck: {url} returned {code}")),
        Err(e) => Err(format!("healthcheck: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_handler() -> Arc<Handler> {
        let mut o = Options::new("vtest", "ctest", Assets::Memory(vec![]));
        o.max_users = 7;
        Arc::new(Handler::new(o))
    }

    #[test]
    fn bind_addr_like_go() {
        assert_eq!(bind_addr(":8443"), "0.0.0.0:8443");
        assert_eq!(bind_addr("127.0.0.1:9"), "127.0.0.1:9");
    }

    #[test]
    fn serves_healthz_over_tls_and_the_probe_reaches_it() {
        let l = bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port().to_string();
        let h = test_handler();
        std::thread::spawn(move || serve(l, h));
        let (code, body) = get_healthz("127.0.0.1", &port).unwrap();
        assert_eq!(code, 200);
        assert!(
            body.starts_with(
                r#"{"status":"ok","version":"vtest","commit":"ctest","sessions":0,"uptime_s":"#
            ),
            "{body}"
        );
        assert!(body.ends_with(",\"store_ok\":true}\n"), "{body}");
        probe("127.0.0.1", &port).unwrap();
    }

    #[test]
    fn serves_info_and_the_app_over_tls() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("index.html"), "<!doctype html>app").unwrap();
        let mut o = Options::new(
            "vtest",
            "ctest",
            Assets::dir(d.path().to_str().unwrap()).unwrap(),
        );
        o.max_users = 7;
        let h = Arc::new(Handler::new(o));
        let l = bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port().to_string();
        std::thread::spawn(move || serve(l, h));

        let (code, head, body) = get("127.0.0.1", &port, "/api/v1/info", "").unwrap();
        assert_eq!(code, 200);
        assert!(head.contains("Access-Control-Allow-Origin: *"), "{head}");
        assert!(
            body.contains(&format!("\"url\":\"https://127.0.0.1:{port}/neo/v1\"")),
            "the URL comes from the Host header: {body}"
        );
        assert!(body.ends_with("\"maxUsers\":7}\n"), "{body}");

        let (code, head, body) = get("127.0.0.1", &port, "/some/route", "").unwrap();
        assert_eq!((code, body.as_str()), (200, "<!doctype html>app"));
        assert!(
            head.contains("Content-Security-Policy: default-src 'self'"),
            "{head}"
        );
        assert!(
            head.contains("Content-Type: text/html; charset=utf-8"),
            "{head}"
        );
        assert!(head.contains("Last-Modified: "), "{head}");

        let (code, _, body) = get("127.0.0.1", &port, "/a/../healthz", "").unwrap();
        assert_eq!(code, 307);
        assert!(body.contains("Temporary Redirect"));
        let (code, head, body) =
            get("127.0.0.1", &port, "/index.html", "Range: bytes=0-3\r\n").unwrap();
        assert_eq!((code, body.as_str()), (206, "<!do"));
        assert!(head.contains("Content-Range: bytes 0-3/18"), "{head}");
    }

    #[test]
    fn probe_fails_when_nothing_listens() {
        let l = bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port().to_string();
        drop(l);
        assert!(probe("127.0.0.1", &port).is_err());
    }
}
