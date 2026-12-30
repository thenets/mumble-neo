//! The WebSocket relay fallback (Go: `server/internal/transport/relay.go`,
//! docs/protocol.md section 10): the session protocol over one WebSocket on
//! the TCP (HTTPS) listener, for clients that cannot reach UDP.
//!
//! `GET /neo/v1/ws` with an RFC 6455 upgrade and the subprotocol `neo.v1`.
//! The request must pass the checks of the WebTransport CONNECT, in the same
//! order and with the same counters ([`Admission`]): Origin 403, per-IP rate
//! 429, unauthenticated cap 503. The multiplexer (streams, datagrams, flow
//! control, PING, CLOSE) is the client transport crate's (`neo-transport`)
//! with its server role, so both ends speak one implementation.
//!
//! The client address (bans, rate limits) is the TCP peer, or, behind one of
//! `-trusted-proxies`, the right-most `X-Forwarded-For` hop that is not
//! itself trusted; the authority signed into the handshake is `Host`, or a
//! trusted proxy's right-most `X-Forwarded-Host`.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use bytes::Bytes;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use neo_transport::{Error as TransportError, ReceiveStream, RelayServer, RelaySocket, SendStream};
use neo_wire::{
    CLOSE_INTERNAL, CLOSE_NORMAL, CLOSE_PROTOCOL_ERROR, CloseCode, RemoveReason, StreamKind,
};
use sha1::{Digest, Sha1};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Mutex as AsyncMutex, mpsc};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode as WsCloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Role, WebSocketConfig};

use crate::certs::base64;
use crate::origin::Admission;
use crate::quic::{
    HandlerFuture, STREAM_CODE_BAD_KIND, STREAM_CODE_KIND_TIMEOUT, STREAM_CODE_REFUSED,
};
use crate::web::Request;

/// The relay endpoint (`GET` with a WebSocket upgrade).
pub const RELAY_PATH: &str = "/neo/v1/ws";
/// The WebSocket subprotocol the client must offer.
pub const RELAY_SUBPROTOCOL: &str = "neo.v1";
/// A relay message is at most this many bytes (larger: WebSocket status 1009).
pub const MAX_MESSAGE: usize = 70_000;
/// The 1009 close reason, word for word Go's (coder/websocket's read limit).
pub const TOO_BIG_REASON: &str = "read limited at 70001 bytes";
const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const SHUTDOWN_FLUSH: Duration = Duration::from_millis(150);
const MAX_CLOSE_MESSAGE: usize = 1024;
const ACCEPT_QUEUE: usize = 16;

/// Called once per accepted relay session, on its own task.
pub type Handler = Arc<dyn Fn(Arc<Session>) -> HandlerFuture + Send + Sync>;

/// An address or a CIDR range of `-trusted-proxies`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cidr {
    addr: IpAddr,
    bits: u8,
}

impl Cidr {
    pub fn contains(&self, ip: IpAddr) -> bool {
        let ip = ip.to_canonical();
        match (self.addr, ip) {
            (IpAddr::V4(net), IpAddr::V4(ip)) => prefix_eq(&net.octets(), &ip.octets(), self.bits),
            (IpAddr::V6(net), IpAddr::V6(ip)) => prefix_eq(&net.octets(), &ip.octets(), self.bits),
            _ => false,
        }
    }
}

fn prefix_eq(a: &[u8], b: &[u8], bits: u8) -> bool {
    let (full, rest) = (usize::from(bits / 8), bits % 8);
    a[..full] == b[..full] && (rest == 0 || (a[full] ^ b[full]) >> (8 - rest) == 0)
}

/// `-trusted-proxies`: CIDRs or single addresses (empty entries are skipped).
pub fn parse_trusted_proxies(list: &[String]) -> Result<Vec<Cidr>, String> {
    let mut out = Vec::new();
    for v in list {
        let v = v.trim();
        if v.is_empty() {
            continue;
        }
        let bad = || format!("not an IP address or CIDR: {v}");
        let (addr, bits) = match v.split_once('/') {
            Some((a, b)) => {
                let addr: IpAddr = a.parse().map_err(|_| bad())?;
                let bits: u8 = b.parse().map_err(|_| bad())?;
                if bits > if addr.is_ipv4() { 32 } else { 128 } {
                    return Err(bad());
                }
                (addr.to_canonical(), bits)
            }
            None => {
                let addr: IpAddr = v.parse().map_err(|_| bad())?;
                let addr = addr.to_canonical();
                (addr, if addr.is_ipv4() { 32 } else { 128 })
            }
        };
        out.push(Cidr { addr, bits });
    }
    Ok(out)
}

pub struct Options {
    pub admission: Arc<Admission>,
    pub handler: Handler,
    pub trusted_proxies: Vec<Cidr>,
    /// The `Alt-Svc` value every answer carries (the web handler's), if any.
    pub alt_svc: Option<String>,
    pub stream_kind_timeout: Duration,
    /// The relay's PING interval and idle timeout (10 s and 30 s; tests
    /// shorten them).
    pub timing: neo_transport::RelayTiming,
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
}

impl Options {
    pub fn new(admission: Arc<Admission>, handler: Handler) -> Options {
        Options {
            admission,
            handler,
            trusted_proxies: Vec::new(),
            alt_svc: None,
            stream_kind_timeout: crate::quic::DEFAULT_STREAM_KIND_TIMEOUT,
            timing: neo_transport::RelayTiming::default(),
            log: Arc::new(|_| {}),
        }
    }
}

/// The relay endpoint: admission, upgrade and the live sessions.
pub struct Relay {
    opts: Options,
    closed: AtomicBool,
    next_id: AtomicU64,
    sessions: Mutex<HashMap<u64, Arc<Session>>>,
}

/// Why the WebSocket library's own checks refuse an upgrade (always 400).
struct UpgradeError {
    message: String,
    /// Extra header lines, each ending in CRLF.
    extra: &'static str,
}

/// The checks the Go reference's WebSocket library (`websocket.Accept`) makes
/// on the headers, in its order: the version (the first header, trimmed, must
/// be exactly `13`), then the key (not repeated, not empty, and base64 for
/// exactly 16 bytes). Returns the key.
fn check_upgrade_headers<'a>(req: &'a Request<'_>) -> Result<&'a str, UpgradeError> {
    let version = req.header("Sec-WebSocket-Version").map(str::trim);
    if version != Some("13") {
        return Err(UpgradeError {
            message: format!(
                "unsupported WebSocket protocol version (only 13 is supported): {}",
                go_quote(version.unwrap_or(""))
            ),
            extra: "Sec-WebSocket-Version: 13\r\n",
        });
    }
    let violation = |m: String| UpgradeError {
        message: format!("WebSocket protocol violation: {m}"),
        extra: "",
    };
    // Repeated headers are refused before an empty one is noticed.
    let count = req
        .headers
        .iter()
        .filter(|(n, _)| n.eq_ignore_ascii_case("Sec-WebSocket-Key"))
        .count();
    if count > 1 {
        return Err(violation("multiple Sec-WebSocket-Key headers".into()));
    }
    let key = req.header("Sec-WebSocket-Key").unwrap_or("").trim();
    if key.is_empty() {
        return Err(violation("missing Sec-WebSocket-Key".into()));
    }
    if !is_16_byte_base64(key) {
        return Err(violation(format!(
            "invalid Sec-WebSocket-Key {}, must be a 16 byte base64 encoded string",
            go_quote(key)
        )));
    }
    Ok(key)
}

/// Whether `s` is standard base64 (with padding) of exactly 16 bytes: 22
/// alphabet characters and `==`. As Go's `base64.StdEncoding` it does not
/// insist that the unused bits of the last character are zero.
fn is_16_byte_base64(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 24
        && b[..22]
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || *c == b'+' || *c == b'/')
        && &b[22..] == b"=="
}

/// `s` as Go's `%q` writes it: double quoted, `\"` and `\\`, the usual control
/// escapes, `\xNN` for other ASCII controls, `\u` for other non-printing
/// characters, everything else as is.
pub(crate) fn go_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{7}' => out.push_str("\\a"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{b}' => out.push_str("\\v"),
            c if (c as u32) < 0x20 || c as u32 == 0x7f => {
                out.push_str(&format!("\\x{:02x}", c as u32));
            }
            c if c.is_control() => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn header_has_token(req: &Request, name: &str, token: &str) -> bool {
    req.headers
        .iter()
        .filter(|(n, _)| n.eq_ignore_ascii_case(name))
        .flat_map(|(_, v)| v.split(','))
        .any(|t| t.trim().eq_ignore_ascii_case(token))
}

/// One `X-Forwarded-For` entry: an IP, tolerating a port (`1.2.3.4:5`,
/// `[::1]:5`) and an IPv6 zone (`fe80::1%eth0`, `[fe80::1%eth0]:5`), which
/// Go's `netip` parses and its ban check ignores (`TestBanForZonedAddress`).
/// The zone is dropped, so a ban on the prefix applies.
fn parse_hop(h: &str) -> Option<IpAddr> {
    let h = h.trim();
    let unzoned;
    let h = match h.split_once('%') {
        Some((addr, rest)) => {
            // The zone runs to the closing bracket (with a port) or the end.
            let (zone, tail) = rest.split_once(']').unwrap_or((rest, ""));
            if zone.is_empty() || !addr.contains(':') {
                return None;
            }
            unzoned = if tail.is_empty() && !addr.starts_with('[') {
                addr.to_string()
            } else {
                format!("{addr}]{tail}")
            };
            unzoned.as_str()
        }
        None => h,
    };
    if let Ok(ip) = h.parse::<IpAddr>() {
        return Some(ip.to_canonical());
    }
    h.parse::<SocketAddr>().ok().map(|a| a.ip().to_canonical())
}

impl Relay {
    pub fn new(opts: Options) -> Arc<Relay> {
        Arc::new(Relay {
            opts,
            closed: AtomicBool::new(false),
            next_id: AtomicU64::new(1),
            sessions: Mutex::new(HashMap::new()),
        })
    }

    /// Live relay sessions.
    pub fn sessions(&self) -> usize {
        self.sessions.lock().unwrap().len()
    }

    fn trusted(&self, ip: IpAddr) -> bool {
        self.opts.trusted_proxies.iter().any(|c| c.contains(ip))
    }

    /// The address a relay request comes from: the TCP peer, or, when the peer
    /// is a trusted proxy, the right-most `X-Forwarded-For` hop that is not a
    /// trusted proxy (the left-most if all are). A malformed hop stops the walk
    /// at the last good one.
    pub fn client_addr(&self, peer: SocketAddr, req: &Request) -> SocketAddr {
        let peer = SocketAddr::new(peer.ip().to_canonical(), peer.port());
        if !self.trusted(peer.ip()) {
            return peer;
        }
        let hops: Vec<&str> = req
            .headers
            .iter()
            .filter(|(n, _)| n.eq_ignore_ascii_case("x-forwarded-for"))
            .flat_map(|(_, v)| v.split(','))
            .collect();
        let mut client = peer;
        for hop in hops.iter().rev() {
            let Some(ip) = parse_hop(hop) else { break };
            client = SocketAddr::new(ip, 0);
            if !self.trusted(ip) {
                break;
            }
        }
        client
    }

    /// The host the client dialled as a trusted proxy reports it (the
    /// right-most `X-Forwarded-Host` entry), or "" when the peer is not a
    /// trusted proxy or sent none.
    pub fn forwarded_host(&self, peer: SocketAddr, req: &Request) -> String {
        if !self.trusted(peer.ip()) {
            return String::new();
        }
        req.headers
            .iter()
            .rfind(|(n, _)| n.eq_ignore_ascii_case("x-forwarded-host"))
            .and_then(|(_, v)| v.split(',').next_back())
            .map(|h| h.trim().to_string())
            .unwrap_or_default()
    }

    /// Answers one request for [`RELAY_PATH`] on `io`: an HTTP error, or the
    /// upgrade and then the session until it ends.
    pub async fn serve<IO>(self: &Arc<Self>, mut io: IO, peer: SocketAddr, req: &Request<'_>)
    where
        IO: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        // Every answer, the 101 too, carries Alt-Svc as Go's handler wrapper
        // sets it before the relay runs.
        let alt = self
            .opts
            .alt_svc
            .as_ref()
            .map(|a| format!("Alt-Svc: {a}\r\n"))
            .unwrap_or_default();
        if req.method != "GET"
            || !header_has_token(req, "Connection", "upgrade")
            || !header_has_token(req, "Upgrade", "websocket")
        {
            return http_error(&mut io, 400, "WebSocket only", &alt).await;
        }
        if !header_has_token(req, "Sec-WebSocket-Protocol", RELAY_SUBPROTOCOL) {
            return http_error(&mut io, 400, "subprotocol neo.v1 required", &alt).await;
        }
        if self.closed.load(Ordering::SeqCst) {
            return http_error(&mut io, 503, "server shutting down", &alt).await;
        }
        let remote = self.client_addr(peer, req);
        let host = self.forwarded_host(peer, req);
        let authority = if host.is_empty() {
            req.header("Host").unwrap_or("").to_string()
        } else {
            host
        };
        let origin = req.header("Origin").unwrap_or("").to_string();
        let log = &self.opts.log;
        let adm = &self.opts.admission;
        if !adm.check_origin(&origin, &authority) {
            log(&format!(
                "relay upgrade refused: origin not allowed component=transport remote={remote} origin={origin:?} transport=relay authority={authority:?}"
            ));
            return http_error(&mut io, 403, "origin not allowed", &alt).await;
        }
        if !adm.allow(remote.ip()) {
            log(&format!(
                "relay upgrade refused: rate limited component=transport remote={remote} origin={origin:?} transport=relay"
            ));
            return http_error(&mut io, 429, "too many connection attempts", &alt).await;
        }
        if !adm.reserve() {
            log(&format!(
                "{}relay upgrade refused: too many unauthenticated sessions component=transport remote={remote} origin={origin:?} transport=relay max={}",
                crate::slog::WARN,
                adm.max_unauthenticated()
            ));
            return http_error(&mut io, 503, "server busy", &alt).await;
        }
        // The WebSocket library's own checks come last in Go, after the
        // origin, the rate and the unauthenticated slot: a request they refuse
        // has spent a rate token and held a slot (which is given back).
        let key = match check_upgrade_headers(req) {
            Ok(k) => k,
            Err(e) => {
                adm.release();
                log(&format!(
                    "relay upgrade failed component=transport remote={remote} origin={origin:?} transport=relay err={:?}",
                    e.message
                ));
                return http_error(&mut io, 400, &e.message, &format!("{alt}{}", e.extra)).await;
            }
        };
        let accept = base64(&Sha1::digest(format!("{key}{WS_GUID}").as_bytes()));
        let head = format!(
            "HTTP/1.1 101 Switching Protocols\r\n{alt}Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\nSec-WebSocket-Protocol: {RELAY_SUBPROTOCOL}\r\n\r\n"
        );
        if io.write_all(head.as_bytes()).await.is_err() || io.flush().await.is_err() {
            adm.release();
            return;
        }
        let config = WebSocketConfig::default()
            .write_buffer_size(0)
            .max_write_buffer_size(MAX_MESSAGE * 2)
            .max_message_size(Some(MAX_MESSAGE))
            .max_frame_size(Some(MAX_MESSAGE));
        let ws = WebSocketStream::from_raw_socket(io, Role::Server, Some(config)).await;
        let (writer, reader) = ws.split();
        let server = RelayServer::with_timing(
            WsSocket {
                writer: AsyncMutex::new(writer),
                reader: AsyncMutex::new(reader),
            },
            self.opts.timing,
        );

        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (session, tasks) = Session::new(
            server,
            remote,
            authority,
            origin,
            adm.clone(),
            id,
            self.opts.stream_kind_timeout,
        );
        {
            let mut live = self.sessions.lock().unwrap();
            if self.closed.load(Ordering::SeqCst) {
                drop(live);
                session.release_unauth();
                session.close_with_error(
                    CloseCode::remove(RemoveReason::Shutdown),
                    "server shutting down",
                );
                return;
            }
            live.insert(id, session.clone());
        }
        tasks.spawn(session.clone());

        // The handler is its own task: a panic ends this session as an
        // internal error, not the server.
        log(&format!(
            "{}relay session opened component=transport remote={remote} transport=relay",
            crate::slog::DEBUG
        ));
        let h = tokio::spawn((self.opts.handler)(session.clone()));
        let code = match h.await {
            Ok(()) => CLOSE_NORMAL,
            Err(e) => {
                log(&format!(
                    "{}session handler panicked component=transport remote={remote} transport=relay panic={:?}",
                    crate::slog::ERROR,
                    e.to_string()
                ));
                CLOSE_INTERNAL
            }
        };
        log(&format!(
            "{}relay session ended component=transport remote={remote} transport=relay",
            crate::slog::DEBUG
        ));
        session.close_with_error(
            code,
            if code == CLOSE_NORMAL {
                ""
            } else {
                "internal error"
            },
        );
        session.release_unauth();
        self.sessions.lock().unwrap().remove(&id);
    }

    /// Refuses new upgrades and closes every session with
    /// `200 + REMOVE_REASON_SHUTDOWN`, leaving the close frames time to leave.
    pub async fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let live: Vec<Arc<Session>> = self.sessions.lock().unwrap().values().cloned().collect();
        for s in &live {
            s.close_with_error(
                CloseCode::remove(RemoveReason::Shutdown),
                "server shutting down",
            );
        }
        if !live.is_empty() {
            tokio::time::sleep(SHUTDOWN_FLUSH).await;
        }
    }
}

/// `http.Error`: a plain-text status answer with extra header lines (each
/// ending in CRLF), then the connection closes.
async fn http_error<IO: AsyncWrite + Unpin>(io: &mut IO, status: u16, msg: &str, extra: &str) {
    let reason = match status {
        400 => "Bad Request",
        403 => "Forbidden",
        429 => "Too Many Requests",
        503 => "Service Unavailable",
        _ => "Error",
    };
    let body = format!("{msg}\n");
    let out = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/plain; charset=utf-8\r\nX-Content-Type-Options: nosniff\r\n{extra}Date: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        crate::web::http_date(std::time::SystemTime::now()),
        body.len()
    );
    let _ = io.write_all(out.as_bytes()).await;
    let _ = io.flush().await;
    let _ = io.shutdown().await;
}

type Ws<IO> = WebSocketStream<IO>;

/// The upgraded WebSocket as the multiplexer's socket: one binary message is
/// one frame, a text message is a protocol error.
struct WsSocket<IO> {
    writer: AsyncMutex<SplitSink<Ws<IO>, Message>>,
    reader: AsyncMutex<SplitStream<Ws<IO>>>,
}

fn conn_err(e: impl std::fmt::Display) -> TransportError {
    TransportError::Connection(e.to_string())
}

#[async_trait]
impl<IO: AsyncRead + AsyncWrite + Unpin + Send + 'static> RelaySocket for WsSocket<IO> {
    async fn send(&self, message: Bytes) -> Result<(), TransportError> {
        self.writer
            .lock()
            .await
            .send(Message::Binary(message))
            .await
            .map_err(conn_err)
    }

    async fn receive(&self) -> Result<Bytes, TransportError> {
        let mut reader = self.reader.lock().await;
        while let Some(message) = reader.next().await {
            match message {
                Ok(Message::Binary(payload)) => return Ok(payload),
                Ok(Message::Text(_)) => {
                    return Err(TransportError::Protocol("relay sent a text message".into()));
                }
                Ok(Message::Close(_)) => break,
                Ok(_) => {}
                Err(tokio_tungstenite::tungstenite::Error::Capacity(_)) => {
                    // Larger than 70 000 bytes: status 1009 with the reason
                    // Go's WebSocket library gives (`SetReadLimit` reads one
                    // byte past the limit, hence 70001).
                    let _ = self
                        .writer
                        .lock()
                        .await
                        .send(Message::Close(Some(CloseFrame {
                            code: WsCloseCode::Size,
                            reason: TOO_BIG_REASON.into(),
                        })))
                        .await;
                    return Err(TransportError::Protocol("relay message too big".into()));
                }
                Err(e) => return Err(conn_err(e)),
            }
        }
        Err(TransportError::Connection("WebSocket closed".into()))
    }

    async fn close(&self) {
        let mut w = self.writer.lock().await;
        let _ = w
            .send(Message::Close(Some(CloseFrame {
                code: WsCloseCode::Normal,
                reason: "".into(),
            })))
            .await;
        let _ = w.close().await;
    }
}

type BidiItem = (StreamKind, SendStream, ReceiveStream);
type UniItem = (StreamKind, ReceiveStream);

pub struct DemuxTasks {
    bidi_tx: mpsc::Sender<BidiItem>,
    uni_tx: mpsc::Sender<UniItem>,
}

impl DemuxTasks {
    fn spawn(self, s: Arc<Session>) {
        let (s1, tx) = (s.clone(), self.bidi_tx);
        tokio::spawn(async move { s1.demux_bidi(tx).await });
        let (s2, tx) = (s, self.uni_tx);
        tokio::spawn(async move { s2.demux_uni(tx).await });
    }
}

/// A relay session after the upgrade: the same shape as `quic::Session`.
pub struct Session {
    server: RelayServer,
    remote: SocketAddr,
    authority: String,
    origin: String,
    admission: Arc<Admission>,
    id: u64,
    kind_timeout: Duration,
    bidi_rx: AsyncMutex<mpsc::Receiver<BidiItem>>,
    uni_rx: AsyncMutex<mpsc::Receiver<UniItem>>,
    unauth_released: AtomicBool,
    close_sent: AtomicBool,
}

impl Session {
    fn new(
        server: RelayServer,
        remote: SocketAddr,
        authority: String,
        origin: String,
        admission: Arc<Admission>,
        id: u64,
        kind_timeout: Duration,
    ) -> (Arc<Session>, DemuxTasks) {
        let (bidi_tx, bidi_rx) = mpsc::channel(ACCEPT_QUEUE);
        let (uni_tx, uni_rx) = mpsc::channel(ACCEPT_QUEUE);
        let s = Arc::new(Session {
            server,
            remote,
            authority,
            origin,
            admission,
            id,
            kind_timeout,
            bidi_rx: AsyncMutex::new(bidi_rx),
            uni_rx: AsyncMutex::new(uni_rx),
            unauth_released: AtomicBool::new(false),
            close_sent: AtomicBool::new(false),
        });
        (s, DemuxTasks { bidi_tx, uni_tx })
    }

    /// A stream's kind byte, within the timeout.
    async fn read_kind(&self, recv: &mut ReceiveStream) -> Option<u8> {
        tokio::time::timeout(self.kind_timeout, recv.read_u8())
            .await
            .ok()?
            .ok()
    }

    /// The first bidirectional stream must be the control stream (a second
    /// one is a protocol error); the others are delivered by kind or reset.
    async fn demux_bidi(self: Arc<Self>, tx: mpsc::Sender<BidiItem>) {
        let mut first = true;
        while let Ok((send, recv)) = self.server.accept_bi().await {
            if first {
                first = false;
                let (send, mut recv) = (send, recv);
                let Some(b) = self.read_kind(&mut recv).await else {
                    reset_bidi(send, recv, STREAM_CODE_KIND_TIMEOUT);
                    self.close_with_error(CLOSE_PROTOCOL_ERROR, "control stream did not start");
                    return;
                };
                if StreamKind::from_byte(b) != Some(StreamKind::Control) {
                    self.close_with_error(
                        CLOSE_PROTOCOL_ERROR,
                        "first stream must be the control stream",
                    );
                    return;
                }
                deliver_bidi(&tx, StreamKind::Control, send, recv);
                continue;
            }
            let (s, tx) = (self.clone(), tx.clone());
            tokio::spawn(async move {
                let (send, mut recv) = (send, recv);
                let Some(b) = s.read_kind(&mut recv).await else {
                    return reset_bidi(send, recv, STREAM_CODE_KIND_TIMEOUT);
                };
                match StreamKind::from_byte(b) {
                    Some(StreamKind::Control) => {
                        s.close_with_error(CLOSE_PROTOCOL_ERROR, "second control stream");
                    }
                    Some(k) if k.client_bidi() => deliver_bidi(&tx, k, send, recv),
                    _ => reset_bidi(send, recv, STREAM_CODE_BAD_KIND),
                }
            });
        }
    }

    async fn demux_uni(self: Arc<Self>, tx: mpsc::Sender<UniItem>) {
        while let Ok(recv) = self.server.accept_uni().await {
            let (s, tx) = (self.clone(), tx.clone());
            tokio::spawn(async move {
                let mut recv = recv;
                let Some(b) = s.read_kind(&mut recv).await else {
                    return recv.stop(STREAM_CODE_KIND_TIMEOUT);
                };
                match StreamKind::from_byte(b) {
                    Some(k) if k.client_uni() => {
                        if let Err(e) = tx.try_send((k, recv)) {
                            let (mpsc::error::TrySendError::Full((_, r))
                            | mpsc::error::TrySendError::Closed((_, r))) = e;
                            r.stop(STREAM_CODE_REFUSED);
                        }
                    }
                    _ => recv.stop(STREAM_CODE_BAD_KIND),
                }
            });
        }
    }

    pub fn remote_addr(&self) -> SocketAddr {
        self.remote
    }

    /// The upgrade request's `Host` (or a trusted proxy's `X-Forwarded-Host`).
    pub fn authority(&self) -> &str {
        &self.authority
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub fn id(&self) -> u64 {
        self.id
    }

    /// The smoothed PING to PONG time.
    pub fn rtt(&self) -> Duration {
        self.server.rtt()
    }

    /// The next client-opened bidirectional stream and its kind (the first is
    /// the control stream). `None` when the session is over.
    pub async fn accept_stream(&self) -> Option<BidiItem> {
        self.bidi_rx.lock().await.recv().await
    }

    /// The next client-opened unidirectional stream and its kind.
    pub async fn accept_uni_stream(&self) -> Option<UniItem> {
        self.uni_rx.lock().await.recv().await
    }

    /// Opens a server-to-client unidirectional stream, kind byte written.
    pub async fn open_uni_stream(&self, kind: StreamKind) -> Result<SendStream, String> {
        let mut s = self.server.open_uni().await.map_err(|e| e.to_string())?;
        s.write_u8(kind as u8).await.map_err(|e| e.to_string())?;
        Ok(s)
    }

    /// One datagram (at most 1200 bytes); queues, never waits, and a backed-up
    /// relay drops the oldest.
    pub fn send_datagram(&self, b: &[u8]) -> Result<(), String> {
        self.server
            .send_datagram(Bytes::copy_from_slice(b))
            .map_err(|e| e.to_string())
    }

    pub async fn receive_datagram(&self) -> Result<Vec<u8>, String> {
        self.server
            .receive_datagram()
            .await
            .map(|b| b.to_vec())
            .map_err(|e| e.to_string())
    }

    /// Tells the server the handshake finished (see `quic::Session`).
    pub fn authenticated(&self) {
        self.release_unauth();
    }

    fn release_unauth(&self) {
        if !self.unauth_released.swap(true, Ordering::SeqCst) {
            self.admission.release();
        }
    }

    /// Closes the session with a code and a message (cut to 1024 bytes). Only
    /// the first call sends a code.
    pub fn close_with_error(&self, code: CloseCode, msg: &str) {
        if self.close_sent.swap(true, Ordering::SeqCst) {
            return;
        }
        let mut end = msg.len().min(MAX_CLOSE_MESSAGE);
        while !msg.is_char_boundary(end) {
            end -= 1;
        }
        self.server.close(code.0, &msg[..end]);
    }

    /// Resolves when the session ends.
    pub async fn closed(&self) {
        let _ = self.server.closed().await;
    }
}

fn deliver_bidi(
    tx: &mpsc::Sender<BidiItem>,
    kind: StreamKind,
    send: SendStream,
    recv: ReceiveStream,
) {
    if let Err(e) = tx.try_send((kind, send, recv)) {
        let (mpsc::error::TrySendError::Full((_, s, r))
        | mpsc::error::TrySendError::Closed((_, s, r))) = e;
        reset_bidi(s, r, STREAM_CODE_REFUSED);
    }
}

fn reset_bidi(mut send: SendStream, recv: ReceiveStream, code: u32) {
    send.reset(code);
    recv.stop(code);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_is_base64_of_sixteen_bytes() {
        assert!(is_16_byte_base64("dGhlIHNhbXBsZSBub25jZQ=="));
        assert!(is_16_byte_base64("AAAAAAAAAAAAAAAAAAAAAA=="));
        // The unused bits of the last character need not be zero (as in Go).
        assert!(is_16_byte_base64("AAAAAAAAAAAAAAAAAAAAAB=="));
        assert!(is_16_byte_base64("+/+/+/+/+/+/+/+/+/+/+/=="));
        for bad in [
            "",
            "abc",
            "AAAAAAAAAAAAAAAAAAAAAA",
            "AAAAAAAAAAAAAAAAAAAAAAA=",
            "AAAAAAAAAAAAAAAAAAAAAAAA",
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "!!!!!!!!!!!!!!!!!!!!!!==",
            "____________________==",
            "AAAAAAAAAA==AAAAAAAAAA==",
            "AAAAAAAAAAAA AAAAAAAAAA==",
            "ключключключключ==",
        ] {
            assert!(!is_16_byte_base64(bad), "{bad:?}");
        }
    }

    #[test]
    fn go_quote_matches_percent_q() {
        assert_eq!(go_quote("abc"), "\"abc\"");
        assert_eq!(go_quote("a\"b\\c"), "\"a\\\"b\\\\c\"");
        assert_eq!(go_quote("a\tb\n"), "\"a\\tb\\n\"");
        assert_eq!(go_quote("\u{1}\u{7f}"), "\"\\x01\\x7f\"");
        assert_eq!(go_quote("\u{85}"), "\"\\u0085\"");
        assert_eq!(go_quote("ключ"), "\"ключ\"");
    }

    #[test]
    fn the_version_is_judged_before_the_key_and_a_repeated_key_before_an_empty_one() {
        let h = |v: &[(&str, &str)]| {
            check_upgrade_headers(&req(v))
                .map(str::to_string)
                .map_err(|e| e.message)
        };
        assert_eq!(
            h(&[
                ("Sec-WebSocket-Version", "13"),
                ("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
            ]),
            Ok("dGhlIHNhbXBsZSBub25jZQ==".to_string())
        );
        assert!(
            h(&[("Sec-WebSocket-Version", "8"), ("Sec-WebSocket-Key", "abc")])
                .unwrap_err()
                .starts_with("unsupported WebSocket protocol version")
        );
        assert_eq!(
            h(&[
                ("Sec-WebSocket-Version", "13"),
                ("Sec-WebSocket-Key", ""),
                ("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
            ])
            .unwrap_err(),
            "WebSocket protocol violation: multiple Sec-WebSocket-Key headers"
        );
    }

    fn req<'a>(headers: &[(&str, &str)]) -> Request<'a> {
        Request {
            method: "GET",
            target: RELAY_PATH,
            headers: headers
                .iter()
                .map(|(n, v)| (n.to_string(), v.to_string()))
                .collect(),
        }
    }

    fn relay(proxies: &[&str]) -> Arc<Relay> {
        let adm = Arc::new(Admission::new(
            crate::origin::OriginPolicy::default(),
            1e6,
            1_000_000,
            100,
        ));
        let mut o = Options::new(adm, Arc::new(|_| Box::pin(async {})));
        o.trusted_proxies =
            parse_trusted_proxies(&proxies.iter().map(|s| s.to_string()).collect::<Vec<_>>())
                .unwrap();
        Relay::new(o)
    }

    #[test]
    fn trusted_proxy_lists_parse_and_match() {
        let l = parse_trusted_proxies(&[
            "10.0.0.0/8".into(),
            " 192.0.2.7 ".into(),
            "".into(),
            "2001:db8::/32".into(),
        ])
        .unwrap();
        assert_eq!(l.len(), 3);
        let has = |s: &str| l.iter().any(|c| c.contains(s.parse().unwrap()));
        assert!(has("10.200.1.1") && has("192.0.2.7") && has("2001:db8:1::1"));
        assert!(!has("11.0.0.1") && !has("192.0.2.8") && !has("2001:db9::1"));
        // An IPv4 peer arriving mapped into IPv6 still matches.
        assert!(has("::ffff:10.1.2.3"));
        for bad in ["10.0.0.0/33", "nope", "1.2.3.4/x", "::1/129"] {
            assert!(parse_trusted_proxies(&[bad.into()]).is_err(), "{bad}");
        }
        assert!(
            parse_trusted_proxies(&["0.0.0.0/0".into()]).unwrap()[0]
                .contains("8.8.8.8".parse().unwrap())
        );
    }

    #[test]
    fn the_peer_is_the_client_unless_it_is_a_trusted_proxy() {
        let peer: SocketAddr = "192.0.2.50:5000".parse().unwrap();
        let r = req(&[("X-Forwarded-For", "203.0.113.9")]);
        // Not trusted: the header is ignored, so it cannot be spoofed.
        assert_eq!(relay(&[]).client_addr(peer, &r), peer);
        assert_eq!(relay(&["10.0.0.0/8"]).client_addr(peer, &r), peer);
        let trusted = relay(&["192.0.2.0/24"]);
        assert_eq!(
            trusted.client_addr(peer, &r).ip().to_string(),
            "203.0.113.9"
        );
        // Right-most hop that is not itself trusted; the spoofed left entry loses.
        let r = req(&[
            ("X-Forwarded-For", "1.1.1.1, 203.0.113.9"),
            ("x-forwarded-for", "192.0.2.51"),
        ]);
        assert_eq!(
            trusted.client_addr(peer, &r).ip().to_string(),
            "203.0.113.9"
        );
        // All trusted: the left-most.
        let r = req(&[("X-Forwarded-For", "192.0.2.60, 192.0.2.61")]);
        assert_eq!(trusted.client_addr(peer, &r).ip().to_string(), "192.0.2.60");
        // A malformed hop stops the walk at the last good one; a port is tolerated.
        let r = req(&[("X-Forwarded-For", "garbage, 192.0.2.61, 198.51.100.4:99")]);
        assert_eq!(
            trusted.client_addr(peer, &r).ip().to_string(),
            "198.51.100.4"
        );
        let r = req(&[("X-Forwarded-For", "garbage, 192.0.2.61")]);
        assert_eq!(trusted.client_addr(peer, &r).ip().to_string(), "192.0.2.61");
        // No header: the peer.
        assert_eq!(trusted.client_addr(peer, &req(&[])), peer);
    }

    #[test]
    fn a_zoned_hop_is_its_address_so_a_prefix_ban_still_applies() {
        // Go: parseHop takes "fe80::1%eth0" (netip keeps the zone) and banFor
        // matches it against "fe80::/64" (TestBanForZonedAddress). Without
        // the zone dropped here the walk would stop at the proxy, and the
        // client would get the proxy's address and escape the ban.
        let peer: SocketAddr = "192.0.2.50:5000".parse().unwrap();
        let trusted = relay(&["192.0.2.0/24"]);
        for (hop, want) in [
            ("fe80::1%eth0", "fe80::1"),
            ("[fe80::1%eth0]:5", "fe80::1"),
            ("FE80::2%25", "fe80::2"),
        ] {
            let r = req(&[("X-Forwarded-For", hop)]);
            let ip = trusted.client_addr(peer, &r).ip();
            assert_eq!(ip.to_string(), want, "{hop}");
            assert!(crate::state::prefix_contains("fe80::/64", ip), "{hop}");
        }
        // What netip refuses stops the walk, as before: an IPv4 zone, an
        // empty zone, brackets without a port.
        for hop in ["192.0.2.9%eth0", "fe80::1%", "[fe80::1%eth0]"] {
            assert_eq!(parse_hop(hop), None, "{hop}");
            let r = req(&[("X-Forwarded-For", hop)]);
            assert_eq!(trusted.client_addr(peer, &r), peer, "{hop}");
        }
    }

    #[test]
    fn forwarded_host_only_from_a_trusted_proxy_and_right_most() {
        let peer: SocketAddr = "192.0.2.50:5000".parse().unwrap();
        let r = req(&[("X-Forwarded-Host", "evil.example, voice.example.com")]);
        assert_eq!(relay(&[]).forwarded_host(peer, &r), "");
        assert_eq!(
            relay(&["192.0.2.50"]).forwarded_host(peer, &r),
            "voice.example.com"
        );
        assert_eq!(relay(&["192.0.2.50"]).forwarded_host(peer, &req(&[])), "");
    }
}
