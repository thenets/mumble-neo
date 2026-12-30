//! HTTP/3 + WebTransport on the UDP port (Go: `server/internal/transport`).
//!
//! A QUIC endpoint on the same host:port as the TCP listener takes the HTTP/3
//! `CONNECT` of a WebTransport session at `/neo/v1` (the vendored `wtransport`
//! does the HTTP/3 and WebTransport framing). In Go's order (`serveHTTP`):
//!
//!   1. a request for another path goes to the web handler ([`Options::http`],
//!      else 404): plain HTTP/3 `GET`s (`/api/v1/info`, the web client) are
//!      answered there too, which is what the `Alt-Svc` the TCP listener
//!      advertises promises;
//!   2. while the server shuts down, HTTP 503 "server shutting down";
//!   3. the `Origin` must pass the [`OriginPolicy`], else HTTP 403;
//!   4. the client address must have a token in the per-IP bucket (2 a second,
//!      burst 10), else HTTP 429;
//!   5. fewer than `max_unauthenticated` sessions may still be in their
//!      handshake, else HTTP 503 "server busy".
//!
//! Refusals carry Go's `http.Error` body (the message and a newline, plain
//! text, `nosniff`).
//!
//! An accepted session becomes a [`Session`]: the kind byte of every client
//! stream is read (10 s at most) and the stream handed out by kind, so the
//! layer above sees only valid kinds; datagrams, the close code and the
//! `:authority`/`Origin` of the CONNECT are exposed. The handler is called once
//! per session, on its own task; the session is closed with code 0 when it
//! returns. QUIC idle timeout 30 s, keepalive 10 s, datagrams on.

use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use neo_wire::{CLOSE_INTERNAL, CLOSE_NORMAL, CloseCode, RemoveReason, StreamKind};
use tokio::sync::{Mutex as AsyncMutex, Notify, mpsc};
use wtransport::endpoint::SessionRequest;
use wtransport::{Connection, Endpoint, RecvStream, SendStream, ServerConfig, VarInt};

use wtransport::http::{HttpHandler, HttpRequest, HttpResponse};

use crate::certs::Source;
use crate::origin::{Admission, OriginPolicy};

/// The WebTransport endpoint (Go: `SessionPath`).
pub const SESSION_PATH: &str = "/neo/v1";

pub const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
pub const DEFAULT_KEEP_ALIVE: Duration = Duration::from_secs(10);
pub const DEFAULT_STREAM_KIND_TIMEOUT: Duration = Duration::from_secs(10);
pub const DEFAULT_CONNECT_RATE: f64 = 2.0;
pub const DEFAULT_CONNECT_BURST: u32 = 10;
pub const DEFAULT_MAX_UNAUTH: i64 = 100;
/// How long close capsules get to leave before the connections are torn down.
const SHUTDOWN_FLUSH: Duration = Duration::from_millis(150);
/// Close messages are at most this long.
const MAX_CLOSE_MESSAGE: usize = 1024;
/// Streams waiting for the layer above to accept them.
const ACCEPT_QUEUE: usize = 16;

/// How often a session's send window follows its congestion window.
const SEND_WINDOW_TICK: Duration = Duration::from_millis(10);
/// What a session may hold past its congestion window: one packet, under the
/// video estimator's `INSTANT_BYTES`, so a write that finds room is rare.
const SEND_WINDOW_SLACK: u64 = 1200;
/// The least send window (quinn's smallest congestion window is two packets).
const SEND_WINDOW_FLOOR: u64 = 4 * 1200;

/// The send window for a congestion window of `cwnd` bytes.
///
/// quic-go (the Go server) returns from a stream write once the data is in
/// packets, which the congestion window paces: on a full link writes wait
/// for acknowledgements, and the video relay times them to measure the link
/// (video.rs, `Estimator`) and adapts. quinn returns once the data is in
/// its connection buffer, bounded only by the send window (megabytes by
/// default): writes never waited, the relay saw no slow link and kept a
/// viewer on a layer its link could not carry, frames piling up unsent. A
/// send window that follows the congestion window makes writes wait the way
/// quic-go's do. Datagrams have a buffer of their own and are not held.
fn send_window(cwnd: u64) -> u64 {
    cwnd.saturating_add(SEND_WINDOW_SLACK)
        .max(SEND_WINDOW_FLOOR)
}

/// Keeps `conn`'s send window at its congestion window until it closes.
async fn follow_congestion_window(conn: wtransport::quinn::Connection) {
    let mut tick = tokio::time::interval(SEND_WINDOW_TICK);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = conn.closed() => return,
            _ = tick.tick() => conn.set_send_window(send_window(conn.stats().path.cwnd)),
        }
    }
}

/// Stream reset codes the transport uses (Go: `StreamCode*`).
pub const STREAM_CODE_BAD_KIND: u32 = 1;
pub const STREAM_CODE_KIND_TIMEOUT: u32 = 2;
pub const STREAM_CODE_REFUSED: u32 = 3;

/// The first HTTP/3 error code of WebTransport's application stream codes
/// (draft-ietf-webtrans-http3, "WT_APPLICATION_ERROR").
const FIRST_STREAM_ERROR: u64 = 0x52e4_a40f_a8db;

/// The QUIC RESET_STREAM / STOP_SENDING code that carries the WebTransport
/// stream code `code`: as webtransport-go (Go's server) and browsers map it,
/// into HTTP/3's range with every 31st (grease) value skipped. A raw code
/// is outside that range: webtransport-go fails to convert it and a browser
/// reports no `streamErrorCode`.
pub fn stream_error_code(code: u32) -> VarInt {
    let code = u64::from(code);
    VarInt::try_from_u64(FIRST_STREAM_ERROR + code + code / 30)
        .expect("a 32-bit stream code maps into the varint range")
}

pub type HandlerFuture = Pin<Box<dyn Future<Output = ()> + Send>>;
/// Called once per accepted session, on its own task.
pub type Handler = Arc<dyn Fn(Arc<Session>) -> HandlerFuture + Send + Sync>;

pub struct Options {
    /// The UDP address to bind (the TCP listener's host:port).
    pub listen: SocketAddr,
    pub certs: Arc<dyn Source>,
    /// Plain HTTP/3 requests, and CONNECTs to another path (Go
    /// `Options.HTTP`); `None` answers those 404.
    pub http: Option<Arc<dyn HttpHandler>>,
    pub origin: OriginPolicy,
    pub handler: Handler,
    pub connect_rate: f64,
    pub connect_burst: u32,
    pub max_unauthenticated: i64,
    /// The admission state to use instead of one built from `origin`,
    /// `connect_rate`, `connect_burst` and `max_unauthenticated`: how the
    /// WebSocket relay shares its counters with this listener.
    pub admission: Option<Arc<Admission>>,
    pub idle_timeout: Duration,
    pub keep_alive: Duration,
    pub stream_kind_timeout: Duration,
    /// One line per notable event (a refused CONNECT, a failed session).
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
}

impl Options {
    pub fn new(listen: SocketAddr, certs: Arc<dyn Source>, handler: Handler) -> Options {
        Options {
            listen,
            certs,
            http: None,
            origin: OriginPolicy::default(),
            handler,
            connect_rate: DEFAULT_CONNECT_RATE,
            connect_burst: DEFAULT_CONNECT_BURST,
            max_unauthenticated: DEFAULT_MAX_UNAUTH,
            admission: None,
            idle_timeout: DEFAULT_IDLE_TIMEOUT,
            keep_alive: DEFAULT_KEEP_ALIVE,
            stream_kind_timeout: DEFAULT_STREAM_KIND_TIMEOUT,
            log: Arc::new(|_| {}),
        }
    }
}

struct Shared {
    admission: Arc<Admission>,
    handler: Handler,
    http: Option<Arc<dyn HttpHandler>>,
    kind_timeout: Duration,
    log: Arc<dyn Fn(&str) + Send + Sync>,
    closed: AtomicBool,
    next_id: AtomicU64,
    sessions: Mutex<HashMap<u64, Arc<Session>>>,
    shutdown: Notify,
}

/// The running UDP listener.
pub struct Server {
    shared: Arc<Shared>,
    addr: SocketAddr,
    endpoint: Arc<Endpoint<wtransport::endpoint::endpoint_side::Server>>,
    rt: Option<tokio::runtime::Runtime>,
    accept: Option<tokio::task::JoinHandle<()>>,
}

impl Server {
    /// Binds the UDP socket and starts accepting on a runtime of its own.
    pub fn start(opts: Options) -> Result<Server, String> {
        let tls = crate::certs::quic_tls_config(opts.certs.clone())?;
        let builder = ServerConfig::builder();
        // The IPv6 wildcard (what `-listen :8443` binds when the host has
        // IPv6) takes IPv4 too, whatever the host's IPV6_V6ONLY default, as
        // Go's listener does.
        let builder = match opts.listen {
            SocketAddr::V6(a) if a.ip().is_unspecified() => {
                builder.with_bind_address_v6(a, wtransport::config::Ipv6DualStackConfig::Allow)
            }
            a => builder.with_bind_address(a),
        };
        let cfg = builder
            .with_custom_tls(tls)
            .max_idle_timeout(Some(opts.idle_timeout))
            .map_err(|e| e.to_string())?
            .keep_alive_interval(Some(opts.keep_alive))
            .build();
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .thread_name("neo-quic")
            .build()
            .map_err(|e| format!("quic runtime: {e}"))?;
        // The endpoint registers its socket with the runtime it is made in.
        let endpoint = {
            let _g = rt.enter();
            Endpoint::server(cfg).map_err(|e| format!("listen udp {}: {e}", opts.listen))?
        };
        let addr = endpoint.local_addr().map_err(|e| e.to_string())?;
        if let Some(h) = &opts.http {
            endpoint.set_http_handler(h.clone());
        }
        let admission = opts.admission.unwrap_or_else(|| {
            Arc::new(Admission::new(
                opts.origin,
                opts.connect_rate,
                opts.connect_burst,
                opts.max_unauthenticated,
            ))
        });
        let shared = Arc::new(Shared {
            admission,
            handler: opts.handler,
            http: opts.http,
            kind_timeout: opts.stream_kind_timeout,
            log: opts.log,
            closed: AtomicBool::new(false),
            next_id: AtomicU64::new(1),
            sessions: Mutex::new(HashMap::new()),
            shutdown: Notify::new(),
        });
        let endpoint = Arc::new(endpoint);
        let accept = rt.spawn(accept_loop(endpoint.clone(), shared.clone()));
        Ok(Server {
            shared,
            addr,
            endpoint,
            rt: Some(rt),
            accept: Some(accept),
        })
    }

    /// The bound UDP address.
    pub fn local_addr(&self) -> SocketAddr {
        self.addr
    }

    /// Live sessions.
    pub fn sessions(&self) -> usize {
        self.shared.sessions.lock().unwrap().len()
    }

    /// Sessions still in their handshake.
    pub fn unauthenticated(&self) -> usize {
        self.shared.admission.unauthenticated()
    }

    /// Stops accepting, closes every session with `200 + REMOVE_REASON_SHUTDOWN`
    /// ("server shutting down"), lets the close capsules leave and closes the
    /// endpoint.
    pub fn shutdown(mut self) {
        let Some(rt) = self.rt.take() else { return };
        if self.shared.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        // One waiter (the accept loop); notify_one keeps a permit if it is not
        // waiting yet.
        self.shared.shutdown.notify_one();
        let live: Vec<Arc<Session>> = self
            .shared
            .sessions
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect();
        let endpoint = self.endpoint.clone();
        let accept = self.accept.take();
        rt.block_on(async move {
            // The accept loop must be gone before the endpoint closes: accept()
            // on a closed endpoint panics.
            if let Some(a) = accept {
                let _ = tokio::time::timeout(Duration::from_secs(2), a).await;
            }
            for s in &live {
                s.close_with_error(
                    CloseCode::remove(RemoveReason::Shutdown),
                    "server shutting down",
                );
            }
            if !live.is_empty() {
                tokio::time::sleep(SHUTDOWN_FLUSH).await;
            }
            endpoint.close(VarInt::from_u32(0), b"");
            let _ = tokio::time::timeout(Duration::from_secs(2), endpoint.wait_idle()).await;
        });
        rt.shutdown_timeout(Duration::from_secs(2));
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        // A server dropped without shutdown() still stops its tasks.
        if let Some(rt) = self.rt.take() {
            self.shared.closed.store(true, Ordering::SeqCst);
            rt.shutdown_background();
        }
    }
}

async fn accept_loop(
    endpoint: Arc<Endpoint<wtransport::endpoint::endpoint_side::Server>>,
    shared: Arc<Shared>,
) {
    loop {
        // Checked first: once the endpoint is closed, accept() panics.
        if shared.closed.load(Ordering::SeqCst) {
            return;
        }
        let incoming = tokio::select! {
            biased;
            () = shared.shutdown.notified() => return,
            i = endpoint.accept() => i,
        };
        if shared.closed.load(Ordering::SeqCst) {
            incoming.refuse();
            continue;
        }
        let shared = shared.clone();
        tokio::spawn(async move {
            // The QUIC handshake and the CONNECT; a client that fails either is
            // not worth a log line.
            if let Ok(req) = incoming.await {
                serve_request(req, shared).await;
            }
        });
    }
}

/// `::ffff:a.b.c.d` is a client at a.b.c.d.
fn unmap(a: SocketAddr) -> SocketAddr {
    SocketAddr::new(a.ip().to_canonical(), a.port())
}

async fn serve_request(req: SessionRequest, shared: Arc<Shared>) {
    let remote = unmap(req.remote_address());
    let origin = req.origin().unwrap_or("").to_string();
    let authority = req.authority().to_string();
    if req.path() != SESSION_PATH {
        let Some(http) = &shared.http else {
            return req.not_found().await;
        };
        let resp = http.handle(&HttpRequest {
            method: "CONNECT".into(),
            path: req.path().to_string(),
            authority: authority.clone(),
            headers: req.headers().clone(),
            remote,
        });
        let headers: Vec<(&str, &str)> = resp
            .headers
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        return req.respond(resp.status, &headers, &resp.body).await;
    }
    if shared.closed.load(Ordering::SeqCst) {
        return http_error(req, 503, "server shutting down").await;
    }
    if !shared.admission.check_origin(&origin, &authority) {
        (shared.log)(&format!(
            "webtransport CONNECT refused: origin not allowed component=transport remote={remote} origin={origin:?} authority={authority:?}"
        ));
        return http_error(req, 403, "origin not allowed").await;
    }
    if !shared.admission.allow(remote.ip()) {
        (shared.log)(&format!(
            "webtransport CONNECT refused: rate limited component=transport remote={remote} origin={origin:?}"
        ));
        return http_error(req, 429, "too many connection attempts").await;
    }
    if !shared.admission.reserve() {
        (shared.log)(&format!(
            "{}webtransport CONNECT refused: too many unauthenticated sessions component=transport remote={remote} origin={origin:?} max={}",
            crate::slog::WARN,
            shared.admission.max_unauthenticated()
        ));
        return http_error(req, 503, "server busy").await;
    }
    let conn = match req.accept().await {
        Ok(c) => c,
        Err(_) => {
            shared.admission.release();
            return;
        }
    };
    tokio::spawn(follow_congestion_window(conn.quic_connection().clone()));
    let id = shared.next_id.fetch_add(1, Ordering::SeqCst);
    let (session, tasks) = Session::new(conn, remote, authority, origin, shared.clone(), id);
    {
        let mut live = shared.sessions.lock().unwrap();
        if shared.closed.load(Ordering::SeqCst) {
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

    // The handler runs as its own task so that a panic in it ends this one
    // session (closed as an internal error), not the server.
    (shared.log)(&format!(
        "{}webtransport session opened component=transport remote={remote}",
        crate::slog::DEBUG
    ));
    let h = tokio::spawn((shared.handler)(session.clone()));
    let code = match h.await {
        Ok(()) => CLOSE_NORMAL,
        Err(e) => {
            (shared.log)(&format!(
                "{}session handler panicked component=transport remote={remote} panic={:?}",
                crate::slog::ERROR,
                e.to_string()
            ));
            CLOSE_INTERNAL
        }
    };
    (shared.log)(&format!(
        "{}webtransport session ended component=transport remote={remote}",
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
    shared.sessions.lock().unwrap().remove(&id);
}

/// Refuses a CONNECT the way Go's `http.Error` does.
async fn http_error(req: SessionRequest, status: u16, msg: &str) {
    let body = format!("{msg}\n");
    req.respond(
        status,
        &[
            ("content-type", "text/plain; charset=utf-8"),
            ("x-content-type-options", "nosniff"),
        ],
        body.as_bytes(),
    )
    .await;
}

/// The web handler on the HTTP/3 listener (Go passes the same
/// `http.Handler` to both): the request's `:authority` is its `Host`, the
/// answer gets `Date` and, as on TCP, a `Content-Length`; a HEAD gets no
/// body.
pub struct WebH3(pub Arc<crate::web::Handler>);

impl HttpHandler for WebH3 {
    fn handle(&self, req: &HttpRequest) -> HttpResponse {
        let mut headers: Vec<(String, String)> = vec![("Host".into(), req.authority.clone())];
        headers.extend(req.headers.iter().map(|(k, v)| (k.clone(), v.clone())));
        let resp = self.0.respond(&crate::web::Request {
            method: &req.method,
            target: &req.path,
            headers,
        });
        let mut out: Vec<(String, String)> = resp
            .headers
            .iter()
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect();
        out.push((
            "Date".into(),
            crate::web::http_date(std::time::SystemTime::now()),
        ));
        if crate::server::sends_length(&req.method, resp.status) {
            out.push(("Content-Length".into(), resp.body.len().to_string()));
        }
        HttpResponse {
            status: resp.status,
            headers: out,
            body: if req.method == "HEAD" {
                Vec::new()
            } else {
                resp.body.to_vec()
            },
        }
    }
}

type BidiItem = (StreamKind, SendStream, RecvStream);
type UniItem = (StreamKind, RecvStream);

struct DemuxTasks {
    bidi_tx: mpsc::Sender<BidiItem>,
    uni_tx: mpsc::Sender<UniItem>,
}

impl DemuxTasks {
    fn spawn(self, s: Arc<Session>) {
        let kind_timeout = s.shared.kind_timeout;
        let (c, tx) = (s.conn.clone(), self.bidi_tx);
        tokio::spawn(async move {
            // accept_bi fails once the session is over; dropping tx then ends
            // accept_stream with None.
            while let Ok((send, recv)) = c.accept_bi().await {
                tokio::spawn(classify_bidi(send, recv, tx.clone(), kind_timeout));
            }
        });
        let (c, tx) = (s.conn.clone(), self.uni_tx);
        tokio::spawn(async move {
            while let Ok(recv) = c.accept_uni().await {
                tokio::spawn(classify_uni(recv, tx.clone(), kind_timeout));
            }
        });
    }
}

/// Reads a stream's kind byte: `Ok(kind byte)` or the reset code to use.
async fn read_kind(recv: &mut RecvStream, timeout: Duration) -> Result<u8, u32> {
    let mut b = [0u8; 1];
    match tokio::time::timeout(timeout, recv.read_exact(&mut b)).await {
        Err(_) => Err(STREAM_CODE_KIND_TIMEOUT),
        Ok(Err(_)) => Err(STREAM_CODE_BAD_KIND),
        Ok(Ok(())) => Ok(b[0]),
    }
}

async fn classify_bidi(
    mut send: SendStream,
    mut recv: RecvStream,
    tx: mpsc::Sender<BidiItem>,
    timeout: Duration,
) {
    let code = match read_kind(&mut recv, timeout).await {
        Err(code) => code,
        Ok(b) => match StreamKind::from_byte(b).filter(|k| k.client_bidi()) {
            None => STREAM_CODE_BAD_KIND,
            Some(kind) => match tx.try_send((kind, send, recv)) {
                Ok(()) => return,
                Err(e) => {
                    // Nobody is accepting: refuse the stream instead of
                    // letting an unbounded number queue up.
                    let (_, s, r) = match e {
                        mpsc::error::TrySendError::Full(i)
                        | mpsc::error::TrySendError::Closed(i) => i,
                    };
                    send = s;
                    recv = r;
                    STREAM_CODE_REFUSED
                }
            },
        },
    };
    let v = stream_error_code(code);
    let _ = send.reset(v);
    recv.stop(v);
}

async fn classify_uni(mut recv: RecvStream, tx: mpsc::Sender<UniItem>, timeout: Duration) {
    let code = match read_kind(&mut recv, timeout).await {
        Err(code) => code,
        Ok(b) => match StreamKind::from_byte(b).filter(|k| k.client_uni()) {
            None => STREAM_CODE_BAD_KIND,
            Some(kind) => match tx.try_send((kind, recv)) {
                Ok(()) => return,
                Err(e) => {
                    recv = match e {
                        mpsc::error::TrySendError::Full((_, r))
                        | mpsc::error::TrySendError::Closed((_, r)) => r,
                    };
                    STREAM_CODE_REFUSED
                }
            },
        },
    };
    recv.stop(stream_error_code(code));
}

/// One WebTransport session after the CONNECT was accepted.
pub struct Session {
    conn: Connection,
    remote: SocketAddr,
    authority: String,
    origin: String,
    shared: Arc<Shared>,
    id: u64,
    bidi_rx: AsyncMutex<mpsc::Receiver<BidiItem>>,
    uni_rx: AsyncMutex<mpsc::Receiver<UniItem>>,
    unauth_released: AtomicBool,
    close_sent: AtomicBool,
    /// Woken when this side closes the session (`close_with_error`).
    closed_locally: Notify,
}

impl Session {
    fn new(
        conn: Connection,
        remote: SocketAddr,
        authority: String,
        origin: String,
        shared: Arc<Shared>,
        id: u64,
    ) -> (Arc<Session>, DemuxTasks) {
        let (bidi_tx, bidi_rx) = mpsc::channel(ACCEPT_QUEUE);
        let (uni_tx, uni_rx) = mpsc::channel(ACCEPT_QUEUE);
        let s = Arc::new(Session {
            conn,
            remote,
            authority,
            origin,
            shared,
            id,
            bidi_rx: AsyncMutex::new(bidi_rx),
            uni_rx: AsyncMutex::new(uni_rx),
            unauth_released: AtomicBool::new(false),
            close_sent: AtomicBool::new(false),
            closed_locally: Notify::new(),
        });
        (s, DemuxTasks { bidi_tx, uni_tx })
    }

    /// The client's address (IPv4 unmapped).
    pub fn remote_addr(&self) -> SocketAddr {
        self.remote
    }

    /// The CONNECT's `:authority`, the host[:port] the client dialled.
    pub fn authority(&self) -> &str {
        &self.authority
    }

    /// The CONNECT's `Origin` header ("" if none); already checked.
    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub fn id(&self) -> u64 {
        self.id
    }

    /// QUIC's smoothed round-trip time.
    pub fn rtt(&self) -> Duration {
        self.conn.rtt()
    }

    /// The next client-opened bidirectional stream and its kind (control,
    /// blob-get, blob-put; the others are reset by the transport). `None` when
    /// the session is over.
    pub async fn accept_stream(&self) -> Option<BidiItem> {
        self.bidi_rx.lock().await.recv().await
    }

    /// The next client-opened unidirectional stream and its kind (voice-up,
    /// video-up, camera-up). `None` when the session is over.
    pub async fn accept_uni_stream(&self) -> Option<UniItem> {
        self.uni_rx.lock().await.recv().await
    }

    /// Opens a server-to-client unidirectional stream, kind byte written.
    pub async fn open_uni_stream(&self, kind: StreamKind) -> Result<SendStream, String> {
        let mut s = self
            .conn
            .open_uni()
            .await
            .map_err(|e| e.to_string())?
            .await
            .map_err(|e| e.to_string())?;
        s.write_all(&[kind as u8])
            .await
            .map_err(|e| e.to_string())?;
        Ok(s)
    }

    /// One QUIC datagram; never waits.
    pub fn send_datagram(&self, b: &[u8]) -> Result<(), String> {
        self.conn.send_datagram(b).map_err(|e| e.to_string())
    }

    pub async fn receive_datagram(&self) -> Result<Vec<u8>, String> {
        self.conn
            .receive_datagram()
            .await
            .map(|d| d.payload().to_vec())
            .map_err(|e| e.to_string())
    }

    /// Largest datagram the path allows now, if datagrams work.
    pub fn max_datagram_size(&self) -> Option<usize> {
        self.conn.max_datagram_size()
    }

    /// Tells the server the handshake finished: the session no longer counts
    /// against `max_unauthenticated`. Harmless to call twice.
    pub fn authenticated(&self) {
        self.release_unauth();
    }

    fn release_unauth(&self) {
        if !self.unauth_released.swap(true, Ordering::SeqCst) {
            self.shared.admission.release();
        }
    }

    /// Closes the session with an application code and a message (cut to 1024
    /// bytes). Only the first call sends a code.
    pub fn close_with_error(&self, code: CloseCode, msg: &str) {
        if self.close_sent.swap(true, Ordering::SeqCst) {
            return;
        }
        let mut end = msg.len().min(MAX_CLOSE_MESSAGE);
        while !msg.is_char_boundary(end) {
            end -= 1;
        }
        // A CLOSE_WEBTRANSPORT_SESSION capsule, as Go's webtransport-go sends
        // (the client sees a session error with this code and message, not a
        // QUIC connection error).
        self.conn
            .close_session(VarInt::from_u32(code.0), &msg.as_bytes()[..end]);
        self.closed_locally.notify_waiters();
    }

    /// Resolves when the session ends: the connection is gone, or this side
    /// closed the session (at once, as Go's session context ends with
    /// `CloseWithError`, while the capsule still waits for the peer).
    pub async fn closed(&self) {
        let local = self.closed_locally.notified();
        tokio::pin!(local);
        local.as_mut().enable();
        if self.close_sent.load(Ordering::SeqCst) {
            return;
        }
        tokio::select! {
            _ = self.conn.closed() => {}
            () = local => {}
        }
    }

    /// Whether the connection was lost to the QUIC idle timeout. Meant for
    /// after a failed read, when the connection's end is already known.
    pub async fn timed_out(&self) -> bool {
        matches!(
            tokio::time::timeout(Duration::from_millis(200), self.conn.closed()).await,
            Ok(wtransport::error::ConnectionError::TimedOut)
        )
    }
}

/// Where the clients dial: the unmapped IP of an address, for logs and tests.
pub fn ip_of(a: SocketAddr) -> IpAddr {
    unmap(a).ip()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn send_window_follows_the_congestion_window() {
        // One packet of slack, never enough for the video estimator to take
        // a write as "the window had room" (video.rs INSTANT_BYTES).
        const { assert!(SEND_WINDOW_SLACK < 2400) };
        assert_eq!(send_window(100_000), 100_000 + SEND_WINDOW_SLACK);
        assert_eq!(send_window(14_720), 14_720 + SEND_WINDOW_SLACK);
        // quinn's least congestion window still leaves room to send.
        assert_eq!(send_window(2_400), SEND_WINDOW_FLOOR);
        assert_eq!(send_window(0), SEND_WINDOW_FLOOR);
        assert_eq!(send_window(u64::MAX), u64::MAX);
    }

    /// webtransport-go's `webtransportCodeToHTTPCode`: 0 is the first code,
    /// and every value whose offset is 30 mod 31 (grease) is skipped.
    #[test]
    fn stream_codes_map_into_the_http3_range_like_webtransport_go() {
        for (code, want) in [
            (0u32, 0x52e4_a40f_a8db_u64),
            (1, 0x52e4_a40f_a8dc),
            (0x13, 0x52e4_a40f_a8db + 0x13),
            (29, 0x52e4_a40f_a8db + 29),
            (30, 0x52e4_a40f_a8db + 31),
            (60, 0x52e4_a40f_a8db + 62),
            (u32::MAX, 0x52e5_ac98_3162),
        ] {
            assert_eq!(stream_error_code(code).into_inner(), want, "code {code}");
        }
        // No code lands on a grease value.
        for code in 0..1000u32 {
            let off = stream_error_code(code).into_inner() - FIRST_STREAM_ERROR;
            assert_ne!(off % 31, 30, "code {code}");
        }
    }
}
