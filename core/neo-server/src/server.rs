//! HTTPS on one TCP port (Go: the `http.Server` in `app/run.go`). The
//! certificate comes from the TLS configuration the caller builds (the
//! development pair in `-data-dir`, `-tls-cert` files or ACME; a throwaway
//! one when none is given). ALPN picks the protocol: `h2` is served by the
//! h2 crate, `http/1.1` (or none) by the keep-alive loop here, `acme-tls/1`
//! ends after the handshake. Go's limits hold: the handshake and each
//! request head within 10 s, 2 minutes idle, 1 MiB of headers (431), 250
//! concurrent HTTP/2 streams. The WebSocket relay's upgrade at `/neo/v1/ws`
//! (see `relay.rs`) takes over the connection. `-http-listen`'s plain HTTP
//! and the probe behind `-healthcheck` are here too.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, ring};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::{
    ClientConfig, ClientConnection, DigitallySignedStruct, ServerConfig, SignatureScheme,
    StreamOwned,
};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_rustls::TlsAcceptor;

#[cfg(test)]
use crate::assets::Assets;
use crate::relay::{RELAY_PATH, Relay};
#[cfg(test)]
use crate::web::Options;
use crate::web::{Handler, Request, http_date};

// The classical ring provider is all this needs; the deprecation only points
// at the post-quantum key exchange, which the Go server does not offer either.
#[allow(deprecated)]
fn provider() -> Arc<CryptoProvider> {
    Arc::new(ring::default_provider())
}

/// The port of a listen address that names every interface: an empty host
/// (`:8443`) or the IPv6 wildcard (`[::]:8443`). Go listens on both address
/// families for these.
pub fn wildcard_port(listen: &str) -> Option<u16> {
    let (host, port) = listen.rsplit_once(':')?;
    if host.is_empty() || host == "[::]" {
        port.parse().ok()
    } else {
        None
    }
}

/// A socket on every interface, as Go's `net.Listen` makes one for `:port`:
/// IPv6 with IPV6_V6ONLY off, so IPv4 peers arrive as mapped addresses on
/// the same socket, whatever the host's default; IPv4 alone on a host
/// without IPv6.
pub fn bind_any(port: u16, ty: socket2::Type) -> std::io::Result<socket2::Socket> {
    use socket2::{Domain, Socket};
    let stream = ty == socket2::Type::STREAM;
    let open = |domain: Domain, addr: std::net::SocketAddr, dual: bool| {
        let s = Socket::new(domain, ty, None)?;
        if dual {
            s.set_only_v6(false)?;
        }
        // As std's listeners (and Go's) do on Unix: a restart can bind the
        // port while old connections are in TIME_WAIT.
        #[cfg(unix)]
        if stream {
            s.set_reuse_address(true)?;
        }
        s.bind(&addr.into())?;
        if stream {
            s.listen(1024)?;
        }
        Ok::<_, std::io::Error>(s)
    };
    let v6 = std::net::SocketAddr::from((std::net::Ipv6Addr::UNSPECIFIED, port));
    match open(Domain::IPV6, v6, true) {
        Ok(s) => Ok(s),
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => Err(e),
        Err(_) => open(
            Domain::IPV4,
            std::net::SocketAddr::from((std::net::Ipv4Addr::UNSPECIFIED, port)),
            false,
        ),
    }
}

/// The development certificate's files in `-data-dir` (Go: `certs.Ensure`;
/// the Go server writes the same names, so a data directory carries over).
pub const DEV_CERT_FILE: &str = "dev-cert.pem";
pub const DEV_KEY_FILE: &str = "dev-key.pem";

fn non_empty(path: &std::path::Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() > 0)
}

/// Makes the long-lived self-signed development certificate and key (ECDSA
/// P-256, valid a year, backdated an hour) unless both files already exist:
/// generating once keeps the fingerprint across restarts, so a client that
/// pinned it (a native client's TOFU pin, a browser that accepted it) still
/// trusts the server after one.
pub fn ensure_dev_cert(
    cert_path: &std::path::Path,
    key_path: &std::path::Path,
    hosts: &[String],
) -> Result<(), String> {
    if non_empty(cert_path) && non_empty(key_path) {
        return Ok(());
    }
    let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)
        .map_err(|e| format!("devcert: generate key: {e}"))?;
    let mut params = rcgen::CertificateParams::default();
    for h in hosts {
        params
            .subject_alt_names
            .push(match h.parse::<std::net::IpAddr>() {
                Ok(ip) => rcgen::SanType::IpAddress(ip),
                Err(_) => rcgen::SanType::DnsName(
                    rcgen::string::Ia5String::try_from(h.clone())
                        .map_err(|e| format!("devcert: host {h}: {e}"))?,
                ),
            });
    }
    let mut dn = rcgen::DistinguishedName::new();
    dn.push(rcgen::DnType::OrganizationName, "mumble-neo development");
    dn.push(rcgen::DnType::CommonName, "mumble-neo");
    params.distinguished_name = dn;
    let now = time::OffsetDateTime::now_utc();
    params.not_before = now - time::Duration::hours(1);
    params.not_after = now + time::Duration::days(365);
    // Self-signed, so its own authority too (Go: IsCA with CertSign).
    params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    params.key_usages = vec![
        rcgen::KeyUsagePurpose::DigitalSignature,
        rcgen::KeyUsagePurpose::KeyCertSign,
    ];
    params.extended_key_usages = vec![rcgen::ExtendedKeyUsagePurpose::ServerAuth];
    let mut serial = [0u8; 16];
    getrandom::fill(&mut serial).map_err(|e| format!("devcert: serial number: {e}"))?;
    serial[0] &= 0x7f;
    params.serial_number = Some(rcgen::SerialNumber::from_slice(&serial));
    let cert = params
        .self_signed(&key)
        .map_err(|e| format!("devcert: create certificate: {e}"))?;
    if let Some(dir) = cert_path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("devcert: create directory: {e}"))?;
    }
    std::fs::write(cert_path, cert.pem())
        .map_err(|e| format!("devcert: write certificate: {e}"))?;
    write_private(key_path, key.serialize_pem().as_bytes())
        .map_err(|e| format!("devcert: write key: {e}"))
}

/// The key file is readable by its owner only.
fn write_private(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write as _;
        use std::os::unix::fs::OpenOptionsExt as _;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        f.write_all(bytes)
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, bytes)
    }
}

/// The TCP listener's configuration from the development certificate in
/// `dir` (made when missing), a PEM pair written by this server or by the Go
/// one (an EC or PKCS#8 key).
pub fn dev_tls_config(
    dir: &std::path::Path,
    hosts: &[String],
) -> Result<Arc<ServerConfig>, String> {
    let src = dev_source(dir, hosts)?;
    Ok(Arc::new(crate::certs::tcp_tls_config(
        src,
        &crate::certs::TCP_PROTOCOLS,
    )?))
}

/// The development certificate in `dir` (made when missing) as a reloadable
/// source (Go: `certs.Ensure` then `certs.NewFileSource`).
pub fn dev_source(
    dir: &std::path::Path,
    hosts: &[String],
) -> Result<Arc<crate::certs::FileSource>, String> {
    let (cert_path, key_path) = (dir.join(DEV_CERT_FILE), dir.join(DEV_KEY_FILE));
    ensure_dev_cert(&cert_path, &key_path, hosts)?;
    crate::certs::FileSource::new(&cert_path, &key_path)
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
    let mut cfg = ServerConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_no_client_auth()
        .with_single_cert(vec![cert.der().clone()], key_der)
        .map_err(|e| format!("tls: {e}"))?;
    cfg.alpn_protocols = crate::certs::TCP_PROTOCOLS
        .iter()
        .map(|p| p.as_bytes().to_vec())
        .collect();
    Ok(Arc::new(cfg))
}

/// Whether the answer carries a `Content-Length`, as Go's server decides it:
/// not for 204 and 304, not for the 400 it writes itself, and not for the
/// redirect to a HEAD (`http.Redirect` writes no body there and sets none).
pub(crate) fn sends_length(method: &str, status: u16) -> bool {
    !matches!(status, 204 | 304 | 400) && !(method == "HEAD" && matches!(status, 302 | 307))
}

/// What answers requests on a listener: the web handler, or the ACME HTTP-01
/// responder on `-acme-http-listen`.
pub trait Responder: Send + Sync + 'static {
    fn respond(&self, req: &Request) -> crate::web::Response;
}

impl Responder for Handler {
    fn respond(&self, req: &Request) -> crate::web::Response {
        Handler::respond(self, req)
    }
}

/// The TCP listener of a `-listen` value: `:8443` takes IPv6 and IPv4
/// (Go: `net.Listen("tcp", ":8443")`), a named host only its own address.
pub fn bind(listen: &str) -> Result<TcpListener, String> {
    match wildcard_port(listen) {
        Some(port) => bind_any(port, socket2::Type::STREAM).map(TcpListener::from),
        None => TcpListener::bind(listen),
    }
    .map_err(|e| format!("listen {listen}: {e}"))
}

/// Accept connections forever.
pub fn serve(listener: TcpListener, handler: Arc<Handler>) -> Result<(), String> {
    serve_with(listener, handler, None)
}

/// [`serve`] with the WebSocket relay mounted at `/neo/v1/ws` (without one that
/// path is the web client, like any other route). One async task per
/// connection: TLS, one request, one answer, and for the relay the upgraded
/// WebSocket carried on the same TLS stream.
pub fn serve_with(
    listener: TcpListener,
    handler: Arc<Handler>,
    relay: Option<Arc<Relay>>,
) -> Result<(), String> {
    serve_until(
        listener,
        handler,
        relay,
        Arc::new(tokio::sync::Notify::new()),
    )
}

/// [`serve_with`] that returns `Ok(())` when `stop` is notified: the relay's
/// sessions are closed with the shutdown code first, and the runtime (and so
/// every connection task) is dropped on return.
pub fn serve_until(
    listener: TcpListener,
    handler: Arc<Handler>,
    relay: Option<Arc<Relay>>,
    stop: Arc<tokio::sync::Notify>,
) -> Result<(), String> {
    serve_until_with(listener, handler, relay, stop, tls_config()?)
}

/// [`serve_until`] with the TLS configuration given (the development
/// certificate of [`dev_tls_config`]).
pub fn serve_until_with(
    listener: TcpListener,
    handler: Arc<Handler>,
    relay: Option<Arc<Relay>>,
    stop: Arc<tokio::sync::Notify>,
    cfg: Arc<ServerConfig>,
) -> Result<(), String> {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .thread_name("neo-tcp")
        .build()
        .map_err(|e| format!("tcp runtime: {e}"))?;
    rt.block_on(async move {
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("listener: {e}"))?;
        let listener =
            tokio::net::TcpListener::from_std(listener).map_err(|e| format!("listener: {e}"))?;
        let acceptor = TlsAcceptor::from(cfg);
        loop {
            let accepted = tokio::select! {
                biased;
                () = stop.notified() => {
                    if let Some(r) = &relay {
                        r.shutdown().await;
                    }
                    return Ok(());
                }
                a = listener.accept() => a,
            };
            let (tcp, peer) = match accepted {
                Ok(c) => c,
                Err(_) => {
                    // Out of descriptors, a reset before accept: carry on.
                    tokio::time::sleep(Duration::from_millis(10)).await;
                    continue;
                }
            };
            let (acceptor, handler, relay) = (acceptor.clone(), handler.clone(), relay.clone());
            tokio::spawn(async move {
                let _ = handle(tcp, peer, acceptor, handler, relay).await;
            });
        }
    })
}

/// `-http-listen`: the same handler and relay in plain HTTP/1.1 (no TLS, no
/// HTTP/2), for a TLS-terminating proxy on the same machine; returns when
/// `stop` is notified.
pub fn serve_plain_until<R: Responder + ?Sized>(
    listener: TcpListener,
    handler: Arc<R>,
    relay: Option<Arc<Relay>>,
    stop: Arc<tokio::sync::Notify>,
) -> Result<(), String> {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .thread_name("neo-http")
        .build()
        .map_err(|e| format!("http runtime: {e}"))?;
    rt.block_on(async move {
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("listener: {e}"))?;
        let listener =
            tokio::net::TcpListener::from_std(listener).map_err(|e| format!("listener: {e}"))?;
        loop {
            let accepted = tokio::select! {
                biased;
                () = stop.notified() => return Ok(()),
                a = listener.accept() => a,
            };
            let Ok((tcp, peer)) = accepted else {
                tokio::time::sleep(Duration::from_millis(10)).await;
                continue;
            };
            let _ = tcp.set_nodelay(true);
            let (handler, relay) = (handler.clone(), relay.clone());
            tokio::spawn(async move {
                let _ = serve_h1(tcp, peer, handler, relay).await;
            });
        }
    })
}

/// The TLS handshake and a request's headers must arrive within this (Go
/// `ReadHeaderTimeout`, which also bounds the handshake).
pub const HEADER_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a kept-alive connection may wait for its next request, or an
/// HTTP/2 connection without one (Go `IdleTimeout`).
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(120);
/// The largest request head (Go `http.DefaultMaxHeaderBytes`, 1 MiB, plus
/// the 4 KiB of slack its reader allows); a bigger one gets 431.
pub const MAX_HEADER_BYTES: usize = (1 << 20) + 4096;
/// Concurrent streams on one HTTP/2 connection (Go's h2 default).
pub const MAX_CONCURRENT_STREAMS: u32 = 250;
/// One write may wait this long for a slow reader before the connection is
/// dropped (Go sets no write deadline; this only ends dead peers).
const WRITE_TIMEOUT: Duration = Duration::from_secs(60);
/// A request body up to this size is read and dropped to keep the
/// connection; a bigger one (or a chunked one) closes it after the answer
/// (Go `maxPostHandlerReadBytes`).
const MAX_DISCARD: usize = 256 << 10;

fn timed_out(what: &str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::TimedOut, what.to_string())
}

async fn handle(
    tcp: tokio::net::TcpStream,
    peer: std::net::SocketAddr,
    acceptor: TlsAcceptor,
    handler: Arc<Handler>,
    relay: Option<Arc<Relay>>,
) -> std::io::Result<()> {
    let _ = tcp.set_nodelay(true);
    let tls = tokio::time::timeout(HEADER_TIMEOUT, acceptor.accept(tcp))
        .await
        .map_err(|_| timed_out("tls handshake"))??;
    match tls.get_ref().1.alpn_protocol() {
        // TLS-ALPN-01: the handshake itself was the answer (the ACME
        // source picked the challenge certificate); nothing follows.
        Some(b"acme-tls/1") => Ok(()),
        Some(b"h2") => serve_h2(tls, handler).await,
        _ => serve_h1(tls, peer, handler, relay).await,
    }
}

/// What reading one request head found.
enum Head {
    /// The head ends at this offset of the buffer (after the blank line).
    Complete(usize),
    /// The peer closed (or went idle) between requests.
    Closed,
    TooLarge,
}

/// Reads until `buf` holds a whole request head: the first byte may take
/// `wait_first`, the rest must follow within [`HEADER_TIMEOUT`].
async fn read_head<R: tokio::io::AsyncRead + Unpin>(
    io: &mut R,
    buf: &mut Vec<u8>,
    wait_first: Duration,
) -> std::io::Result<Head> {
    let mut chunk = vec![0u8; 8192];
    if buf.is_empty() {
        match tokio::time::timeout(wait_first, io.read(&mut chunk)).await {
            Err(_) | Ok(Ok(0)) => return Ok(Head::Closed),
            Ok(Ok(n)) => buf.extend_from_slice(&chunk[..n]),
            Ok(Err(e)) => return Err(e),
        }
    }
    let deadline = tokio::time::Instant::now() + HEADER_TIMEOUT;
    let mut scanned: usize = 0;
    loop {
        let from = scanned.saturating_sub(3);
        if let Some(i) = buf[from..].windows(4).position(|w| w == b"\r\n\r\n") {
            let end = from + i + 4;
            return Ok(if end > MAX_HEADER_BYTES {
                Head::TooLarge
            } else {
                Head::Complete(end)
            });
        }
        scanned = buf.len();
        if buf.len() > MAX_HEADER_BYTES {
            return Ok(Head::TooLarge);
        }
        match tokio::time::timeout_at(deadline, io.read(&mut chunk)).await {
            Err(_) => return Err(timed_out("request header")),
            Ok(Ok(0)) => return Ok(Head::Closed),
            Ok(Ok(n)) => buf.extend_from_slice(&chunk[..n]),
            Ok(Err(e)) => return Err(e),
        }
    }
}

/// Method, target, version and header fields of one request head.
type Head1<'a> = (&'a str, &'a str, &'a str, Vec<(String, String)>);

/// A request line and headers, or why they are not one (Go's 400s).
fn parse_head(head: &str) -> Result<Head1<'_>, &'static str> {
    let mut lines = head.split("\r\n");
    let line = lines.next().unwrap_or("");
    let mut parts = line.splitn(3, ' ');
    let (method, target, version) = match (parts.next(), parts.next(), parts.next()) {
        (Some(m), Some(t), Some(v)) if !m.is_empty() && !t.is_empty() => (m, t, v),
        _ => return Err("malformed HTTP request"),
    };
    if !matches!(version, "HTTP/1.1" | "HTTP/1.0") {
        return Err("malformed HTTP version");
    }
    let mut headers = Vec::new();
    for l in lines.take_while(|l| !l.is_empty()) {
        let Some((n, v)) = l.split_once(':') else {
            return Err("malformed MIME header line");
        };
        if n.is_empty() || n.contains([' ', '\t']) {
            return Err("malformed MIME header line");
        }
        headers.push((n.to_string(), v.trim().to_string()));
    }
    if version == "HTTP/1.1" && !headers.iter().any(|(n, _)| n.eq_ignore_ascii_case("host")) {
        return Err("missing required Host header");
    }
    Ok((method, target, version, headers))
}

/// Writes all of `bytes`, each write bounded by [`WRITE_TIMEOUT`].
async fn write_bounded<W: tokio::io::AsyncWrite + Unpin>(
    io: &mut W,
    bytes: &[u8],
) -> std::io::Result<()> {
    for chunk in bytes.chunks(64 << 10) {
        tokio::time::timeout(WRITE_TIMEOUT, io.write_all(chunk))
            .await
            .map_err(|_| timed_out("write"))??;
    }
    Ok(())
}

/// Answers a request that ends the connection (a 400 or 431 written before
/// the head was read in full): the message, close_notify and FIN, then what
/// the peer still sends is read and dropped for a moment, so the kernel does
/// not reset the connection over unread bytes and destroy the answer (Go
/// `closeWriteAndWait`).
async fn refuse_and_close<IO>(io: &mut IO, msg: &[u8]) -> std::io::Result<()>
where
    IO: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    write_bounded(io, msg).await?;
    let _ = tokio::time::timeout(WRITE_TIMEOUT, io.shutdown()).await;
    let deadline = tokio::time::Instant::now() + Duration::from_millis(500);
    let mut sink = vec![0u8; 16 << 10];
    while let Ok(Ok(n)) = tokio::time::timeout_at(deadline, io.read(&mut sink)).await {
        if n == 0 {
            break;
        }
    }
    Ok(())
}

/// HTTP/1.1 with keep-alive (Go `net/http`): requests one after another on
/// the connection until the peer closes it, asks to, idles past
/// [`IDLE_TIMEOUT`] or sends something that ends it (a malformed or too
/// large head, a body it cannot skip).
async fn serve_h1<IO, R>(
    mut tls: IO,
    peer: std::net::SocketAddr,
    handler: Arc<R>,
    relay: Option<Arc<Relay>>,
) -> std::io::Result<()>
where
    IO: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static + AsTcp,
    R: Responder + ?Sized,
{
    let mut buf = Vec::new();
    let mut wait = HEADER_TIMEOUT;
    loop {
        let end = match read_head(&mut tls, &mut buf, wait).await? {
            Head::Complete(end) => end,
            Head::Closed => return Ok(()),
            Head::TooLarge => {
                let msg = "HTTP/1.1 431 Request Header Fields Too Large\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n431 Request Header Fields Too Large";
                return refuse_and_close(&mut tls, msg.as_bytes()).await;
            }
        };
        wait = IDLE_TIMEOUT;
        let head_bytes: Vec<u8> = buf.drain(..end).collect();
        let text = String::from_utf8_lossy(&head_bytes);
        let (method, target, version, headers) = match parse_head(&text) {
            Ok(p) => p,
            Err(why) => {
                let msg = format!(
                    "HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n400 Bad Request: {why}"
                );
                return refuse_and_close(&mut tls, msg.as_bytes()).await;
            }
        };
        let request = Request {
            method,
            target,
            headers,
        };
        if let Some(relay) = &relay
            && target.split(['?', '#']).next() == Some(RELAY_PATH)
        {
            if let Some(tcp) = tls.tcp() {
                limit_unsent_bytes(tcp);
            }
            relay.serve(tls, peer, &request).await;
            return Ok(());
        }

        // The body, if any: skip a small one, close after a big one.
        let connection = request
            .header("Connection")
            .unwrap_or("")
            .to_ascii_lowercase();
        let mut close = version == "HTTP/1.0" && !connection.contains("keep-alive")
            || connection.split(',').any(|t| t.trim() == "close");
        if request.header("Transfer-Encoding").is_some() {
            close = true;
        } else if let Some(len) = request.header("Content-Length") {
            match len.parse::<usize>() {
                Ok(n) if n <= MAX_DISCARD => {
                    let deadline = tokio::time::Instant::now() + HEADER_TIMEOUT;
                    let mut chunk = vec![0u8; 8192];
                    while buf.len() < n {
                        match tokio::time::timeout_at(deadline, tls.read(&mut chunk)).await {
                            Ok(Ok(0)) | Err(_) => return Ok(()),
                            Ok(Ok(k)) => buf.extend_from_slice(&chunk[..k]),
                            Ok(Err(e)) => return Err(e),
                        }
                    }
                    buf.drain(..n);
                }
                Ok(_) => close = true,
                Err(_) => {
                    let msg = "HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n400 Bad Request: bad Content-Length";
                    return refuse_and_close(&mut tls, msg.as_bytes()).await;
                }
            }
        }

        let resp = handler.respond(&request);
        let mut out = format!("HTTP/1.1 {} {}\r\n", resp.status, resp.reason());
        for (n, v) in &resp.headers {
            out.push_str(&format!("{n}: {v}\r\n"));
        }
        out.push_str(&format!("Date: {}\r\n", http_date(SystemTime::now())));
        let length = sends_length(method, resp.status);
        if length {
            out.push_str(&format!("Content-Length: {}\r\n", resp.body.len()));
        } else if !matches!(resp.status, 204 | 304) && method != "HEAD" {
            // No length and a body: only the close can end it.
            close = true;
        }
        if close {
            out.push_str("Connection: close\r\n");
        }
        out.push_str("\r\n");
        write_bounded(&mut tls, out.as_bytes()).await?;
        if method != "HEAD" {
            write_bounded(&mut tls, &resp.body).await?;
        }
        tokio::time::timeout(WRITE_TIMEOUT, tls.flush())
            .await
            .map_err(|_| timed_out("flush"))??;
        if close {
            // close_notify, then the TCP close.
            let _ = tokio::time::timeout(WRITE_TIMEOUT, tls.shutdown()).await;
            return Ok(());
        }
    }
}

/// The TCP socket under a stream, for socket options on relay connections.
pub trait AsTcp {
    fn tcp(&self) -> Option<&tokio::net::TcpStream>;
}

impl AsTcp for tokio_rustls::server::TlsStream<tokio::net::TcpStream> {
    fn tcp(&self) -> Option<&tokio::net::TcpStream> {
        Some(self.get_ref().0)
    }
}

impl AsTcp for tokio::net::TcpStream {
    fn tcp(&self) -> Option<&tokio::net::TcpStream> {
        Some(self)
    }
}

/// HTTP/2 (ALPN `h2`; Go's bundled server): every stream is a request for
/// the web handler, [`MAX_CONCURRENT_STREAMS`] at a time, heads up to
/// [`MAX_HEADER_BYTES`]. A connection idle for [`IDLE_TIMEOUT`] gets a
/// GOAWAY and closes once its streams are done. The WebSocket relay is
/// HTTP/1.1 only, so its path answers 400 here (as Go does without an
/// upgrade).
async fn serve_h2<IO>(io: IO, handler: Arc<Handler>) -> std::io::Result<()>
where
    IO: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let to_io = |e: h2::Error| std::io::Error::other(e.to_string());
    let mut conn = tokio::time::timeout(
        HEADER_TIMEOUT,
        h2::server::Builder::new()
            .max_concurrent_streams(MAX_CONCURRENT_STREAMS)
            .max_header_list_size(MAX_HEADER_BYTES as u32)
            .handshake::<_, bytes::Bytes>(io),
    )
    .await
    .map_err(|_| timed_out("h2 preface"))?
    .map_err(to_io)?;
    let active = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mut closing = false;
    loop {
        let next = if closing {
            // Draining after a GOAWAY: bounded, so a stuck stream cannot
            // hold the connection forever.
            match tokio::time::timeout(IDLE_TIMEOUT, conn.accept()).await {
                Ok(n) => n,
                Err(_) => return Ok(()),
            }
        } else {
            match tokio::time::timeout(IDLE_TIMEOUT, conn.accept()).await {
                Ok(n) => n,
                Err(_) => {
                    if active.load(std::sync::atomic::Ordering::Relaxed) == 0 {
                        conn.graceful_shutdown();
                        closing = true;
                    }
                    continue;
                }
            }
        };
        let Some(next) = next else { return Ok(()) };
        let Ok((req, respond)) = next else {
            return Ok(());
        };
        let (handler, active) = (handler.clone(), active.clone());
        active.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        tokio::spawn(async move {
            answer_h2(req, respond, &handler).await;
            active.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
        });
    }
}

/// One HTTP/2 stream: the web handler's answer, the body sent as the
/// peer's flow control allows.
async fn answer_h2(
    req: http::Request<h2::RecvStream>,
    mut respond: h2::server::SendResponse<bytes::Bytes>,
    handler: &Handler,
) {
    let method = req.method().as_str().to_string();
    let target = req
        .uri()
        .path_and_query()
        .map_or_else(|| "/".to_string(), |p| p.as_str().to_string());
    let mut headers: Vec<(String, String)> = Vec::new();
    if let Some(a) = req.uri().authority() {
        headers.push(("Host".into(), a.as_str().to_string()));
    }
    for (n, v) in req.headers() {
        if let Ok(v) = v.to_str() {
            headers.push((n.as_str().to_string(), v.to_string()));
        }
    }
    let resp = handler.respond(&Request {
        method: &method,
        target: &target,
        headers,
    });
    let mut out = http::Response::builder().status(resp.status);
    for (n, v) in &resp.headers {
        out = out.header(*n, v.as_str());
    }
    out = out.header("date", http_date(SystemTime::now()));
    if sends_length(&method, resp.status) {
        out = out.header("content-length", resp.body.len());
    }
    let Ok(out) = out.body(()) else {
        respond.send_reset(h2::Reason::INTERNAL_ERROR);
        return;
    };
    let body: &[u8] = if method == "HEAD" { &[] } else { &resp.body };
    let Ok(mut stream) = respond.send_response(out, body.is_empty()) else {
        return;
    };
    let mut off = 0;
    while off < body.len() {
        stream.reserve_capacity((body.len() - off).min(64 << 10));
        let cap = tokio::time::timeout(
            WRITE_TIMEOUT,
            std::future::poll_fn(|cx| stream.poll_capacity(cx)),
        )
        .await;
        let n = match cap {
            Ok(Some(Ok(n))) => n.min(body.len() - off),
            Err(_) => {
                stream.send_reset(h2::Reason::CANCEL);
                return;
            }
            _ => return,
        };
        if n == 0 {
            continue;
        }
        let end = off + n == body.len();
        if stream
            .send_data(bytes::Bytes::copy_from_slice(&body[off..off + n]), end)
            .is_err()
        {
            return;
        }
        off += n;
    }
}

/// The most not-yet-sent bytes the kernel holds for a relay connection (Go
/// `relaymux.NotSentLowat`).
const NOT_SENT_LOWAT: i32 = 32 << 10;

/// Sets TCP_NOTSENT_LOWAT on a relay connection (Go
/// `relaymux.SetNotSentLowat`, set on the hijacked WebSocket connection): the
/// kernel then holds at most `NOT_SENT_LOWAT` unsent bytes, so video stream
/// data cannot fill megabytes of socket buffer that voice and share audio
/// would wait behind; what is queued stays in the multiplexer, which sends
/// datagrams first and drops them by age. Best effort; reports whether it
/// was set.
#[cfg(any(target_os = "macos", target_os = "linux", target_os = "android"))]
fn limit_unsent_bytes(tcp: &tokio::net::TcpStream) -> bool {
    use std::os::fd::AsRawFd;
    #[cfg(target_os = "macos")]
    const TCP_NOTSENT_LOWAT: libc::c_int = 0x201;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    const TCP_NOTSENT_LOWAT: libc::c_int = libc::TCP_NOTSENT_LOWAT;
    let v: libc::c_int = NOT_SENT_LOWAT;
    // SAFETY: the socket is open for the duration of the call, and the
    // kernel copies the initialized integer it points to.
    let r = unsafe {
        libc::setsockopt(
            tcp.as_raw_fd(),
            libc::IPPROTO_TCP,
            TCP_NOTSENT_LOWAT,
            std::ptr::from_ref(&v).cast(),
            std::mem::size_of_val(&v) as libc::socklen_t,
        )
    };
    r == 0
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "android")))]
fn limit_unsent_bytes(_: &tokio::net::TcpStream) -> bool {
    false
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

    /// A restart must not change the certificate: a native client that
    /// pinned it on first use would refuse the server (a fatal pin mismatch).
    #[test]
    fn dev_certificate_survives_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let hosts = ["localhost", "127.0.0.1"].map(String::from);
        dev_tls_config(dir.path(), &hosts).unwrap();
        let pem = std::fs::read(dir.path().join(DEV_CERT_FILE)).unwrap();
        let key = std::fs::read(dir.path().join(DEV_KEY_FILE)).unwrap();
        // The second start reads what the first wrote and rewrites nothing.
        dev_tls_config(dir.path(), &hosts).unwrap();
        assert_eq!(pem, std::fs::read(dir.path().join(DEV_CERT_FILE)).unwrap());
        assert_eq!(key, std::fs::read(dir.path().join(DEV_KEY_FILE)).unwrap());
        // A missing key makes a new pair, as Go's Ensure does.
        std::fs::remove_file(dir.path().join(DEV_KEY_FILE)).unwrap();
        dev_tls_config(dir.path(), &hosts).unwrap();
        assert_ne!(pem, std::fs::read(dir.path().join(DEV_CERT_FILE)).unwrap());
    }

    /// Go's `net.Listen("tcp", ":8443")` takes IPv6 and IPv4 on one
    /// dual-stack socket; an explicit IPv4 host stays IPv4 only.
    #[test]
    fn an_empty_host_listens_on_ipv6_and_ipv4_like_go() {
        let l = bind(":0").unwrap();
        let port = l.local_addr().unwrap().port();
        for host in ["127.0.0.1", "::1"] {
            let addr = std::net::SocketAddr::new(host.parse().unwrap(), port);
            TcpStream::connect_timeout(&addr, Duration::from_secs(2))
                .unwrap_or_else(|e| panic!("connect {addr}: {e}"));
        }
        let v4 = bind("127.0.0.1:0").unwrap();
        assert!(v4.local_addr().unwrap().is_ipv4());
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

    /// A relay connection holds at most 32 KiB of unsent data in the kernel
    /// (Go `TestSetNotSentLowat`).
    #[cfg(any(target_os = "macos", target_os = "linux", target_os = "android"))]
    #[test]
    fn a_relay_connection_gets_tcp_notsent_lowat() {
        use std::os::fd::AsRawFd;
        #[cfg(target_os = "macos")]
        const TCP_NOTSENT_LOWAT: libc::c_int = 0x201;
        #[cfg(any(target_os = "linux", target_os = "android"))]
        const TCP_NOTSENT_LOWAT: libc::c_int = libc::TCP_NOTSENT_LOWAT;
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = l.local_addr().unwrap();
            let (_client, accepted) =
                tokio::join!(tokio::net::TcpStream::connect(addr), l.accept());
            let (tcp, _) = accepted.unwrap();
            let read = |fd| {
                let mut v: libc::c_int = 0;
                let mut n = std::mem::size_of_val(&v) as libc::socklen_t;
                // SAFETY: an open socket and buffers of the given size.
                let r = unsafe {
                    libc::getsockopt(
                        fd,
                        libc::IPPROTO_TCP,
                        TCP_NOTSENT_LOWAT,
                        std::ptr::from_mut(&mut v).cast(),
                        &mut n,
                    )
                };
                assert_eq!(r, 0);
                v
            };
            assert_ne!(read(tcp.as_raw_fd()), NOT_SENT_LOWAT, "not set by default");
            assert!(limit_unsent_bytes(&tcp));
            assert_eq!(read(tcp.as_raw_fd()), NOT_SENT_LOWAT);
        });
    }
}
