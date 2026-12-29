//! One session end to end (Go: `server/internal/session`): accepts the control
//! stream, performs Hello -> ServerHello (32-byte challenge, server id) ->
//! Authenticate within the 5 s / 10 s deadlines, verifies the signatures,
//! submits the join to the state owner ([`crate::state`]), then reads the
//! control stream.
//!
//! The same code serves a WebTransport session and a relay session: both are
//! given as a [`Transport`], which only has to hand out the control stream and
//! close the session.
//!
//! **Ported:** the handshake and its deadlines, the signature checks
//! (`identity.Verify` over the transcript, the end-to-end agreement key), the
//! admission and the snapshot, one outbound queue per session drained by one
//! writer that batches frames, the reject and close codes, the idle timeout,
//! and the replies a client needs to stay connected: `KeyLinkCreate` is
//! answered with a `KeyLinkCode`, and the requests [`State::request`] serves
//! (`Ping`, user and channel changes, text, permission queries, tokens,
//! plugin data, voice targets, end-to-end keys, screen shares and cameras,
//! account administration: `RegisterUser`, `UserListGet`, `UserListUpdate`,
//! `KeyList`, `KeyRemove`; ACLs: `AclGet`, `AclSet`, `QueryUsers`;
//! moderation: `Kick`, `BanListGet`, `BanListSet`; `UserStatsGet`; runtime
//! settings: `ServerConfigSet`; the status window: `ServerStatusGet`), under
//! Go's per-session rate limits (text, plugin data, Ping, the status window,
//! `QueryUsers`, and a flood bucket for the rest). The voice counters `Pong` and
//! `UserStats` report (datagrams received and lost, the byte rate) are kept
//! per session (`link_stats.rs`).
//!
//! Blob streams (fetch 0x01, upload 0x02, at most `MAX_BLOB_STREAMS` at once
//! per session) are served by [`blobs`]; a second control stream closes the
//! session with a protocol error.
//!
//! Each session counts its traffic for the status window (Go `conn.ctr`,
//! [`crate::monitor`]): control bytes both ways, datagrams and fallback
//! bodies in, voice and share audio handed to the transport (or dropped),
//! video streams both ways and blob streams; the manager's monitor
//! registers the counters once the session is admitted. Refused joins, rate
//! limited requests, slow consumers and voice over the bandwidth limit are
//! counted as server-wide events. A request the state does not know is
//! answered with `CODE_UNIMPLEMENTED`, as Go answers one.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use neo_proto::neo::v1 as pb;
use neo_wire::{
    CLOSE_FRAME_TOO_LARGE, CLOSE_INTERNAL, CLOSE_NORMAL, CLOSE_PROTOCOL_ERROR, CloseCode,
    RejectReason, RemoveReason,
};
use prost::Message;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Notify, mpsc};
use tokio::time::Instant;

use crate::config::Config;
use crate::monitor::{self, Counters, Events, Monitor};
use crate::ratelimit::Bucket;
use crate::video::{self, BoxUniRead, BoxUniWrite, UniRead, UniWrite};

mod blobs;
mod count;
mod link_stats;
pub use blobs::UploadPacing;
use count::{CountRead, CountWrite, video_kind};
use link_stats::LinkStats;

/// The control flood limit for requests other than Ping, text and plugin data.
const CONTROL_RATE: f64 = 20.0;
const CONTROL_BURST: u32 = 100;
/// Ping has its own generous bucket (clients ping every few seconds).
const PING_RATE: f64 = 5.0;
const PING_BURST: u32 = 20;

/// One session's request limits.
struct Limits {
    text: Bucket,
    plugin: Bucket,
    flood: Bucket,
    ping: Bucket,
    /// `VoiceTargetSet` forces a voice snapshot rebuild; the burst lets a
    /// reconnecting client re-apply all 30 targets at once.
    targets: Bucket,
    /// ScreenShareStart / Update / Stop / Watch share one bucket; CameraStart
    /// and CameraStop another; CameraWatch has its own.
    shares: Bucket,
    cameras: Bucket,
    camera_watch: Bucket,
    /// E2eeSenderKeys by message and by wrapped key, and E2eeKeyRequest.
    sender_keys: Bucket,
    sender_key_entries: Bucket,
    key_requests: Bucket,
    /// ServerStatusGet: the status window asks every 1-2 s.
    status: Bucket,
    /// QueryUsers (the ACL editor resolving ids and names).
    queries: Bucket,
}

/// Entries one `E2eeSenderKeys` may carry before the handler refuses it
/// (and the bucket does not charge it).
const SENDER_KEY_ENTRIES_BURST: u32 = 8192;
use crate::state::{self, Conn, Join, JoinResult, MAX_FRAME_SIZE, State};
use crate::store::Store;

/// The session protocol's major version (`Hello.proto_major`).
pub const PROTO_MAJOR: u32 = 2;
/// The size of `ServerHello.challenge`.
pub const CHALLENGE_SIZE: usize = 32;
/// The size of `ServerHello.server_id`.
pub const SERVER_ID_SIZE: usize = 16;

pub const DEFAULT_HELLO_TIMEOUT: Duration = Duration::from_secs(5);
pub const DEFAULT_AUTH_TIMEOUT: Duration = Duration::from_secs(10);
/// A session that sent no control message for this long is removed.
pub const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
/// How long a rejected or removed session waits for the client to close after
/// the last frame before the server closes it.
pub const REJECT_LINGER: Duration = Duration::from_millis(250);
/// The per-session control frame queue length. A full queue removes the
/// session as `SlowConsumer`.
pub const DEFAULT_OUTBOUND_QUEUE: usize = 1024;
/// Bounds how many queued bytes the writer joins into one write.
const MAX_BATCH: usize = 256 << 10;

pub type BoxRead = Box<dyn AsyncRead + Send + Unpin>;
pub type BoxWrite = Box<dyn AsyncWrite + Send + Unpin>;

/// What a session needs from its transport.
#[async_trait]
pub trait Transport: Send + Sync + 'static {
    /// The first client stream, which must be the control stream; `None` when
    /// the session ended first, `Some(None)` when it was another kind.
    async fn accept_control(&self) -> Option<Option<(BoxWrite, BoxRead)>>;
    /// The host[:port] the client dialled.
    fn authority(&self) -> String;
    fn remote_addr(&self) -> std::net::SocketAddr;
    /// The handshake finished: the session no longer counts against the
    /// unauthenticated cap.
    fn authenticated(&self);
    /// Closes with an application code (only the first call counts).
    fn close_with_error(&self, code: CloseCode, msg: &str);
    /// Resolves when the session ends.
    async fn closed(&self);
    fn rtt(&self) -> Duration;
    fn kind(&self) -> pb::SessionTransport;
    /// The transport ended because its own idle timeout ran out (Go:
    /// `isTimeout(context.Cause)`), as opposed to the peer leaving.
    async fn timed_out(&self) -> bool {
        false
    }
    /// The session is a classic Mumble client served by the server's
    /// gateway (Go: `transport.IsBridged`), published as `UserState.bridged`.
    fn bridged(&self) -> bool {
        false
    }
    /// One datagram; never waits.
    fn send_datagram(&self, b: &[u8]) -> Result<(), String>;
    async fn receive_datagram(&self) -> Result<Vec<u8>, String>;
    /// The largest datagram the path allows now (0: no datagram support).
    fn max_datagram_size(&self) -> usize;
    /// The next client-opened unidirectional stream and its kind.
    async fn accept_uni(&self) -> Option<(neo_wire::StreamKind, BoxUniRead)>;
    /// Opens a server-to-client unidirectional stream, kind byte written.
    async fn open_uni(&self, kind: neo_wire::StreamKind) -> Result<BoxUniWrite, String>;
    /// The next client-opened bidirectional stream after the control stream
    /// (blob streams), its kind byte read.
    async fn accept_bidi(&self) -> Option<(neo_wire::StreamKind, BoxUniWrite, BoxUniRead)>;
}

/// Wraps a transport's receive stream as a [`video::UniRead`].
trait WrapRead {
    fn wrap(self) -> BoxUniRead;
}
/// Wraps a transport's send stream as a [`video::UniWrite`].
trait WrapWrite {
    fn wrap(self) -> BoxUniWrite;
}

struct QuicUniRead(Option<wtransport::RecvStream>);
impl AsyncRead for QuicUniRead {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.0.as_mut() {
            Some(s) => std::pin::Pin::new(s).poll_read(cx, buf),
            None => std::task::Poll::Ready(Err(std::io::ErrorKind::ConnectionReset.into())),
        }
    }
}
impl UniRead for QuicUniRead {
    fn stop(&mut self, code: u32) {
        if let Some(s) = self.0.take() {
            s.stop(crate::quic::stream_error_code(code));
        }
    }
}
impl WrapRead for wtransport::RecvStream {
    fn wrap(self) -> BoxUniRead {
        Box::new(QuicUniRead(Some(self)))
    }
}

struct RelayUniRead(Option<neo_transport::ReceiveStream>);
impl AsyncRead for RelayUniRead {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.0.as_mut() {
            Some(s) => std::pin::Pin::new(s).poll_read(cx, buf),
            None => std::task::Poll::Ready(Err(std::io::ErrorKind::ConnectionReset.into())),
        }
    }
}
impl UniRead for RelayUniRead {
    fn stop(&mut self, code: u32) {
        if let Some(s) = self.0.take() {
            s.stop(code);
        }
    }
}
impl WrapRead for neo_transport::ReceiveStream {
    fn wrap(self) -> BoxUniRead {
        Box::new(RelayUniRead(Some(self)))
    }
}

struct QuicUniWrite(wtransport::SendStream);
impl AsyncWrite for QuicUniWrite {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.0).poll_write(cx, buf)
    }
    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_flush(cx)
    }
    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_shutdown(cx)
    }
}
impl UniWrite for QuicUniWrite {
    fn reset(&mut self, code: u32) {
        let _ = self.0.reset(crate::quic::stream_error_code(code));
    }
}
impl WrapWrite for wtransport::SendStream {
    fn wrap(self) -> BoxUniWrite {
        Box::new(QuicUniWrite(self))
    }
}

struct RelayUniWrite(neo_transport::SendStream);
impl AsyncWrite for RelayUniWrite {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.0).poll_write(cx, buf)
    }
    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_flush(cx)
    }
    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_shutdown(cx)
    }
}
impl UniWrite for RelayUniWrite {
    fn reset(&mut self, code: u32) {
        neo_transport::SendStreamIo::reset(&mut *self.0, code);
    }
}
impl WrapWrite for neo_transport::SendStream {
    fn wrap(self) -> BoxUniWrite {
        Box::new(RelayUniWrite(self))
    }
}

/// A WebTransport session.
pub struct QuicTransport(pub Arc<crate::quic::Session>);
/// A WebSocket relay session.
pub struct RelayTransport(pub Arc<crate::relay::Session>);

#[async_trait]
impl Transport for QuicTransport {
    async fn accept_control(&self) -> Option<Option<(BoxWrite, BoxRead)>> {
        let (kind, send, recv) = self.0.accept_stream().await?;
        if kind != neo_wire::StreamKind::Control {
            return Some(None);
        }
        Some(Some((Box::new(send), Box::new(recv))))
    }
    fn authority(&self) -> String {
        self.0.authority().to_string()
    }
    fn remote_addr(&self) -> std::net::SocketAddr {
        self.0.remote_addr()
    }
    fn authenticated(&self) {
        self.0.authenticated()
    }
    fn close_with_error(&self, code: CloseCode, msg: &str) {
        self.0.close_with_error(code, msg)
    }
    async fn closed(&self) {
        self.0.closed().await
    }
    fn rtt(&self) -> Duration {
        self.0.rtt()
    }
    fn kind(&self) -> pb::SessionTransport {
        pb::SessionTransport::Quic
    }
    async fn timed_out(&self) -> bool {
        self.0.timed_out().await
    }
    fn send_datagram(&self, b: &[u8]) -> Result<(), String> {
        self.0.send_datagram(b)
    }
    async fn receive_datagram(&self) -> Result<Vec<u8>, String> {
        self.0.receive_datagram().await
    }
    fn max_datagram_size(&self) -> usize {
        self.0.max_datagram_size().unwrap_or(0)
    }
    async fn accept_uni(&self) -> Option<(neo_wire::StreamKind, BoxUniRead)> {
        let (kind, recv) = self.0.accept_uni_stream().await?;
        Some((kind, recv.wrap()))
    }
    async fn open_uni(&self, kind: neo_wire::StreamKind) -> Result<BoxUniWrite, String> {
        Ok(self.0.open_uni_stream(kind).await?.wrap())
    }
    async fn accept_bidi(&self) -> Option<(neo_wire::StreamKind, BoxUniWrite, BoxUniRead)> {
        let (kind, send, recv) = self.0.accept_stream().await?;
        Some((kind, send.wrap(), recv.wrap()))
    }
}

#[async_trait]
impl Transport for RelayTransport {
    async fn accept_control(&self) -> Option<Option<(BoxWrite, BoxRead)>> {
        let (kind, send, recv) = self.0.accept_stream().await?;
        if kind != neo_wire::StreamKind::Control {
            return Some(None);
        }
        Some(Some((Box::new(send), Box::new(recv))))
    }
    fn authority(&self) -> String {
        self.0.authority().to_string()
    }
    fn remote_addr(&self) -> std::net::SocketAddr {
        self.0.remote_addr()
    }
    fn authenticated(&self) {
        self.0.authenticated()
    }
    fn close_with_error(&self, code: CloseCode, msg: &str) {
        self.0.close_with_error(code, msg)
    }
    async fn closed(&self) {
        self.0.closed().await
    }
    fn rtt(&self) -> Duration {
        self.0.rtt()
    }
    fn kind(&self) -> pb::SessionTransport {
        pb::SessionTransport::Relay
    }
    fn send_datagram(&self, b: &[u8]) -> Result<(), String> {
        self.0.send_datagram(b)
    }
    async fn receive_datagram(&self) -> Result<Vec<u8>, String> {
        self.0.receive_datagram().await
    }
    fn max_datagram_size(&self) -> usize {
        RELAY_MAX_DATAGRAM
    }
    async fn accept_uni(&self) -> Option<(neo_wire::StreamKind, BoxUniRead)> {
        let (kind, recv) = self.0.accept_uni_stream().await?;
        Some((kind, recv.wrap()))
    }
    async fn open_uni(&self, kind: neo_wire::StreamKind) -> Result<BoxUniWrite, String> {
        Ok(self.0.open_uni_stream(kind).await?.wrap())
    }
    async fn accept_bidi(&self) -> Option<(neo_wire::StreamKind, BoxUniWrite, BoxUniRead)> {
        let (kind, send, recv) = self.0.accept_stream().await?;
        Some((kind, send.wrap(), recv.wrap()))
    }
}

/// The relay carries datagrams of at most this many bytes.
const RELAY_MAX_DATAGRAM: usize = 1200;

// --- voice -----------------------------------------------------------------

/// What `write_voice_stream_body` frames and the fallback queue holds.
const FALLBACK_QUEUE: usize = 256;
const FALLBACK_WRITE_TIMEOUT: Duration = Duration::from_secs(2);
const FALLBACK_RETRY_MIN: Duration = Duration::from_millis(250);
const FALLBACK_RETRY_MAX: Duration = Duration::from_secs(5);
const FALLBACK_HEALTHY: Duration = Duration::from_secs(10);

/// Delivers voice to one session (Go: `session.sink`): a datagram when it
/// fits, otherwise the lazily opened 0x13 fallback stream.
struct SessionSink<T: Transport> {
    t: Arc<T>,
    /// The client's `Hello.max_datagram_size`, capped at the voice limit.
    max: Arc<AtomicUsize>,
    fb: mpsc::Sender<Vec<u8>>,
    fb_down: Arc<AtomicBool>,
    /// The session's traffic counters: what is handed to the transport, and
    /// what it refused (Go `sink`).
    ctr: Arc<Counters>,
}

impl<T: Transport> crate::voice::Sink for SessionSink<T> {
    fn send_datagram(&self, b: &[u8]) -> Result<(), crate::voice::SinkError> {
        use crate::voice::SinkError;
        let r = if b.len() > self.t.max_datagram_size() {
            Err(SinkError::TooLarge)
        } else {
            self.t.send_datagram(b).map_err(|_| SinkError::Failed)
        };
        match r {
            Ok(()) => self.ctr.datagram_out(monitor::Kind::of_frame(b), b.len()),
            Err(_) => self.ctr.dropped(),
        }
        r
    }

    fn send_fallback(&self, b: &[u8]) -> Result<(), crate::voice::SinkError> {
        use crate::voice::SinkError;
        if self.fb_down.load(Ordering::SeqCst) {
            self.ctr.dropped();
            return Err(SinkError::Failed);
        }
        let mut framed = Vec::with_capacity(b.len() + 3);
        neo_wire::append_voice_stream_body(&mut framed, b);
        match self.fb.try_send(framed) {
            Ok(()) => {
                self.ctr.frame_out(monitor::Kind::of_frame(b), b.len());
                Ok(())
            }
            Err(_) => {
                self.ctr.dropped();
                Err(SinkError::Failed)
            }
        }
    }

    fn max_datagram_size(&self) -> usize {
        self.max.load(Ordering::SeqCst)
    }
}

/// Owns the server's 0x13 stream for the whole session. It opens one when a
/// frame is queued; when opening or writing fails it drops what is queued,
/// waits a backoff (doubling) and opens a fresh stream for the next frame.
async fn fallback_writer<T: Transport>(
    t: Arc<T>,
    mut rx: mpsc::Receiver<Vec<u8>>,
    down: Arc<AtomicBool>,
) {
    fn drain(rx: &mut mpsc::Receiver<Vec<u8>>) {
        while rx.try_recv().is_ok() {}
    }
    let mut backoff = FALLBACK_RETRY_MIN;
    loop {
        let Some(first) = rx.recv().await else { return };
        let opened = Instant::now();
        let failed = async {
            let mut w = t
                .open_uni(neo_wire::StreamKind::VoiceDown)
                .await
                .map_err(|_| ())?;
            let mut batch = first;
            loop {
                while batch.len() < 64 << 10 {
                    match rx.try_recv() {
                        Ok(f) => batch.extend_from_slice(&f),
                        Err(_) => break,
                    }
                }
                let wrote = tokio::time::timeout(FALLBACK_WRITE_TIMEOUT, async {
                    w.write_all(&batch).await?;
                    w.flush().await
                })
                .await;
                if !matches!(wrote, Ok(Ok(()))) {
                    return Err(());
                }
                batch = match rx.recv().await {
                    Some(f) => f,
                    None => return Ok(()),
                };
            }
        }
        .await;
        if failed.is_ok() {
            return;
        }
        if opened.elapsed() >= FALLBACK_HEALTHY {
            backoff = FALLBACK_RETRY_MIN;
        }
        down.store(true, Ordering::SeqCst);
        drain(&mut rx);
        tokio::time::sleep(backoff).await;
        drain(&mut rx);
        down.store(false, Ordering::SeqCst);
        backoff = (backoff * 2).min(FALLBACK_RETRY_MAX);
    }
}

/// Reads one length-delimited voice body off a 0x03 fallback stream.
async fn read_voice_body<R: AsyncRead + Unpin>(r: &mut R) -> Result<Vec<u8>, ()> {
    let mut len: u64 = 0;
    for i in 0..10 {
        let mut b = [0u8; 1];
        r.read_exact(&mut b).await.map_err(|_| ())?;
        len |= u64::from(b[0] & 0x7f) << (7 * i);
        if b[0] & 0x80 == 0 {
            if len == 0 || len > neo_wire::MAX_VOICE_BODY as u64 {
                return Err(());
            }
            let mut body = vec![0u8; len as usize];
            r.read_exact(&mut body).await.map_err(|_| ())?;
            return Ok(body);
        }
    }
    Err(())
}

// --- frames --------------------------------------------------------------

#[derive(Debug)]
pub enum FrameError {
    /// A clean end of stream before any byte of a frame.
    Eof,
    /// The stream ended inside a frame.
    Truncated,
    /// The declared size exceeds 256 KiB.
    TooLarge,
    Decode(String),
    Io(String),
}

/// Reads one uvarint-length-delimited protobuf frame.
pub async fn read_frame<M: Message + Default, R: AsyncRead + Unpin>(
    r: &mut R,
) -> Result<M, FrameError> {
    let mut len: u64 = 0;
    for i in 0..10 {
        let mut b = [0u8; 1];
        match r.read_exact(&mut b).await {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                return Err(if i == 0 {
                    FrameError::Eof
                } else {
                    FrameError::Truncated
                });
            }
            Err(e) => return Err(FrameError::Io(e.to_string())),
        }
        len |= u64::from(b[0] & 0x7f) << (7 * i);
        if b[0] & 0x80 == 0 {
            if len > MAX_FRAME_SIZE as u64 {
                return Err(FrameError::TooLarge);
            }
            let mut buf = vec![0u8; len as usize];
            return match r.read_exact(&mut buf).await {
                Ok(_) => M::decode(buf.as_slice()).map_err(|e| FrameError::Decode(e.to_string())),
                Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                    Err(FrameError::Truncated)
                }
                Err(e) => Err(FrameError::Io(e.to_string())),
            };
        }
    }
    Err(FrameError::Decode("varint overflows 64 bits".into()))
}

// --- one session's outbound side --------------------------------------------

/// The state owner's handle on a session: a bounded queue and a close request.
struct Handle {
    tx: mpsc::Sender<Vec<u8>>,
    close: Mutex<Option<(CloseCode, String)>>,
    close_req: AtomicBool,
    wake: Notify,
    /// Where voice for this session goes.
    voice: Arc<dyn crate::voice::Sink>,
    /// Where this session's 0x14/0x15 streams are opened.
    video: Arc<dyn video::Out>,
    /// `Hello.max_datagram_size`, capped; shared with `voice`.
    max_dgram: Arc<AtomicUsize>,
    /// The client's inbound voice counters, kept by the readers.
    link: Arc<LinkStats>,
    /// The transport's smoothed round trip time.
    rtt: Box<dyn Fn() -> Duration + Send + Sync>,
    /// The server's monitor, and whether this session's queue overflowed
    /// already (counted once, Go `slowOnce`).
    mon: Arc<Monitor>,
    slow: AtomicBool,
}

/// Opens a session's video streams on its transport, counting what is
/// written to them.
struct SessionOut<T: Transport>(Arc<T>, Arc<Counters>);

#[async_trait]
impl<T: Transport> video::Out for SessionOut<T> {
    async fn open(&self, kind: video::Kind) -> Result<BoxUniWrite, String> {
        let w = self.0.open_uni(kind.down()).await?;
        Ok(Box::new(CountWrite {
            w,
            ctr: self.1.clone(),
            kind: video_kind(kind),
        }))
    }

    fn rtt(&self) -> Duration {
        self.0.rtt()
    }
}

impl Handle {
    fn closing(&self) -> bool {
        self.close_req.load(Ordering::SeqCst)
    }
}

impl Conn for Handle {
    fn send(&self, frame: Vec<u8>) -> bool {
        if self.closing() {
            return true; // closing: drop silently
        }
        match self.tx.try_send(frame) {
            Ok(()) => true,
            Err(mpsc::error::TrySendError::Full(_)) => {
                if !self.slow.swap(true, Ordering::Relaxed) {
                    Events::bump(&self.mon.events.slow_consumer);
                }
                false
            }
            // The writer is gone: the session is over.
            Err(mpsc::error::TrySendError::Closed(_)) => true,
        }
    }

    fn close(&self, code: CloseCode, msg: &str) {
        if self.close_req.swap(true, Ordering::SeqCst) {
            return;
        }
        *self.close.lock().unwrap() = Some((code, msg.to_string()));
        self.wake.notify_one();
    }

    fn voice(&self) -> Option<Arc<dyn crate::voice::Sink>> {
        Some(self.voice.clone())
    }

    fn video(&self) -> Option<Arc<dyn video::Out>> {
        Some(self.video.clone())
    }

    fn stats(&self) -> state::ConnStats {
        let (datagrams_recv, datagrams_lost, bytes_per_sec) =
            self.link.snapshot(std::time::Instant::now());
        state::ConnStats {
            datagrams_recv,
            datagrams_lost,
            rtt: (self.rtt)(),
            bytes_per_sec,
        }
    }
}

/// Drains the queue to the control stream, batching what is waiting. When a
/// close is requested it flushes what is queued, lingers briefly so the client
/// reads it, then closes the session with the requested code.
async fn writer<T: Transport>(
    t: Arc<T>,
    h: Arc<Handle>,
    mut rx: mpsc::Receiver<Vec<u8>>,
    mut w: BoxWrite,
) {
    async fn write(w: &mut BoxWrite, batch: &mut Vec<u8>, deadline: Duration) -> bool {
        if batch.is_empty() {
            return true;
        }
        let r = tokio::time::timeout(deadline, async {
            w.write_all(batch).await?;
            w.flush().await
        })
        .await;
        batch.clear();
        matches!(r, Ok(Ok(())))
    }
    fn collect(rx: &mut mpsc::Receiver<Vec<u8>>, batch: &mut Vec<u8>) {
        while batch.len() < MAX_BATCH {
            match rx.try_recv() {
                Ok(f) => batch.extend_from_slice(&f),
                Err(_) => return,
            }
        }
    }
    async fn finish<T: Transport>(t: &Arc<T>, h: &Handle, linger: bool) {
        if linger {
            tokio::select! {
                _ = tokio::time::sleep(REJECT_LINGER) => {}
                _ = t.closed() => {}
            }
        }
        let (code, msg) = h
            .close
            .lock()
            .unwrap()
            .clone()
            .unwrap_or((CLOSE_NORMAL, String::new()));
        t.close_with_error(code, &msg);
    }

    let mut batch: Vec<u8> = Vec::new();
    loop {
        tokio::select! {
            biased;
            _ = h.wake.notified() => {
                loop {
                    collect(&mut rx, &mut batch);
                    if batch.is_empty() || !write(&mut w, &mut batch, Duration::from_secs(1)).await {
                        break;
                    }
                }
                finish(&t, &h, true).await;
                return;
            }
            f = rx.recv() => {
                let Some(f) = f else { return };
                batch.clear();
                batch.extend_from_slice(&f);
                collect(&mut rx, &mut batch);
                if !write(&mut w, &mut batch, Duration::from_secs(10)).await {
                    h.close(CLOSE_INTERNAL, "control stream write failed");
                    finish(&t, &h, false).await;
                    return;
                }
            }
            _ = t.closed() => return,
        }
    }
}

// --- the manager -----------------------------------------------------------

pub struct Options {
    pub config: Config,
    pub store: Arc<Store>,
    /// The server version sent in `ServerHello`.
    pub version: String,
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub hello_timeout: Duration,
    pub auth_timeout: Duration,
    pub idle_timeout: Duration,
    pub outbound_queue: usize,
    /// A test hook that sees every voice body the server accepted (see
    /// [`crate::voice::Router::set_tap`]).
    pub voice_tap: Option<Arc<dyn Fn(u32, &[u8]) + Send + Sync>>,
    /// The blob upload throughput floor (Go: `Options.UploadGrace`,
    /// `UploadCheckEvery`, `UploadMinRate`).
    pub upload_pacing: UploadPacing,
    /// Called after a panic while the state was locked (see
    /// [`Manager::lock`]). The default ends the process with exit code 2.
    pub state_panic: Arc<dyn Fn() + Send + Sync>,
    /// A test hook that sees each control message an admitted session sent
    /// (its session id and the message), before it is served and outside
    /// the state lock. `None` (no cost) except in tests, which use it to
    /// make a session's own task panic.
    pub control_hook: Option<ControlHook>,
    /// Collects the server status (`ServerStatusGet`). `None`: `start` makes
    /// one (version from `version`, data directory from the configuration,
    /// the clock `now`). `start` runs its sampler either way.
    pub monitor: Option<Arc<Monitor>>,
    /// `-video-transcode auto` found no usable ffmpeg: the `-ffmpeg` value,
    /// for the status window's "transcoding off" note.
    pub transcode_off: Option<String>,
    /// The transcoded layer (`-video-transcode` with a usable ffmpeg, Go
    /// `videoTranscoder`): `None`, shares get none.
    pub transcode: Option<video::Transcoding>,
}

/// The type of [`Options::control_hook`].
pub type ControlHook = Arc<dyn Fn(u32, &pb::ClientMessage) + Send + Sync>;

/// The default of [`Options::state_panic`]: exit 2, as Go's runtime does
/// for a panic nothing recovers.
fn exit_on_state_panic() {
    std::process::exit(2);
}

impl Options {
    pub fn new(config: Config, store: Arc<Store>, version: &str) -> Options {
        Options {
            config,
            store,
            version: version.to_string(),
            log: Arc::new(|_| {}),
            now: Arc::new(state::system_now),
            hello_timeout: DEFAULT_HELLO_TIMEOUT,
            auth_timeout: DEFAULT_AUTH_TIMEOUT,
            idle_timeout: DEFAULT_IDLE_TIMEOUT,
            outbound_queue: DEFAULT_OUTBOUND_QUEUE,
            voice_tap: None,
            upload_pacing: UploadPacing::default(),
            state_panic: Arc::new(exit_on_state_panic),
            control_hook: None,
            monitor: None,
            transcode_off: None,
            transcode: None,
        }
    }
}

/// The state, locked by [`Manager::lock`].
pub struct StateGuard<'a> {
    guard: std::sync::MutexGuard<'a, State>,
    m: &'a Manager,
    /// The thread was already unwinding when it took the lock (a destructor
    /// that runs during another panic): not a panic of the state's.
    was_panicking: bool,
}

impl std::ops::Deref for StateGuard<'_> {
    type Target = State;
    fn deref(&self) -> &State {
        &self.guard
    }
}

impl std::ops::DerefMut for StateGuard<'_> {
    fn deref_mut(&mut self) -> &mut State {
        &mut self.guard
    }
}

impl Drop for StateGuard<'_> {
    fn drop(&mut self) {
        if !self.was_panicking && std::thread::panicking() {
            self.m.state_panicked();
        }
    }
}

/// How the video relay reaches the state owner.
struct StateHooks(std::sync::Weak<Manager>);

impl video::Hooks for StateHooks {
    fn keyframe(&self, share: u32, layer: usize) {
        if let Some(m) = self.0.upgrade() {
            m.lock().video_keyframe(share, layer);
        }
    }
    fn struck_out(&self, share: u32) {
        if let Some(m) = self.0.upgrade() {
            m.lock().video_struck_out(share);
        }
    }
}

/// Owns the state and serves sessions (Go: `session.Manager`).
pub struct Manager {
    router: Arc<crate::voice::Router>,
    video: Arc<video::Relay>,
    state: Mutex<State>,
    server_id: Vec<u8>,
    version: String,
    log: Arc<dyn Fn(&str) + Send + Sync>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    hello_timeout: Duration,
    auth_timeout: Duration,
    idle_timeout: Duration,
    outbound_queue: usize,
    admitted: AtomicUsize,
    closed: AtomicBool,
    store: Arc<Store>,
    /// Server-wide blob upload state.
    blobs: blobs::BlobLimits,
    pacing: UploadPacing,
    state_panic: Arc<dyn Fn() + Send + Sync>,
    control_hook: Option<ControlHook>,
    /// The status window's measurements.
    mon: Arc<Monitor>,
}

/// An admitted session, from the join to its end: the tasks that serve its
/// media, its place in the admitted count, and its user in the state. A
/// normal end calls [`Admitted::leave`]; any other (a panic in the
/// session's own code, or the future dropped) still removes the user at
/// once when this is dropped, so the others are told (`UserRemoved`) and
/// nothing is left listed until a later message to it fails. (Go's
/// `conn.serve` defers only the connection's close; its `leave` runs on a
/// normal return.)
struct Admitted<'a> {
    m: &'a Manager,
    h: Arc<Handle>,
    session: u32,
    media: Vec<tokio::task::JoinHandle<()>>,
    left: bool,
}

impl Admitted<'_> {
    fn leave(mut self, reason: RemoveReason, msg: &str) {
        self.m.lock().leave(self.session, reason, msg);
        self.left = true;
    }
}

impl Drop for Admitted<'_> {
    fn drop(&mut self) {
        if !self.left {
            self.m.log(&format!(
                "{}session ended without leaving; removing it session={} panicking={}",
                crate::slog::ERROR,
                self.session,
                std::thread::panicking()
            ));
            // The close code the client gets: an internal error, as the
            // transports close a session whose handler panicked.
            self.h.close(CLOSE_INTERNAL, "internal error");
            self.m
                .lock()
                .leave(self.session, RemoveReason::Left, "internal error");
        }
        for t in &self.media {
            t.abort();
        }
        self.m.admitted.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Manager {
    /// Locks the state. A panic while it is locked (a bug in a request
    /// handler, say) may have left it half changed, in memory or against
    /// the store, so the process ends (exit 2, through
    /// [`Options::state_panic`]) and restarts from the store, as Go's server
    /// does when its state actor panics. Without that, every later lock
    /// would find the mutex poisoned: the server would stay up, answer
    /// `/healthz`, and admit no one. A panic elsewhere in a session (not
    /// holding the lock) only ends that session, with close code 2.
    pub fn lock(&self) -> StateGuard<'_> {
        let was_panicking = std::thread::panicking();
        let guard = match self.state.lock() {
            Ok(g) => g,
            Err(poisoned) => {
                // Only reached when the hook returned (tests).
                self.state_panicked();
                poisoned.into_inner()
            }
        };
        StateGuard {
            guard,
            m: self,
            was_panicking,
        }
    }

    fn state_panicked(&self) {
        self.log("state: panic while the state was locked; exiting so the server restarts from the store");
        (self.state_panic)();
    }

    /// Loads the state (channels, ACLs, bans, the bootstrap token) from the
    /// store and reads the installation id.
    pub fn start(opts: Options) -> Result<Arc<Manager>, String> {
        let id_hex = opts
            .store
            .get_meta(crate::store::META_SERVER_ID)
            .map_err(|e| format!("read server id: {e}"))?;
        let server_id = unhex(&id_hex)
            .filter(|b| b.len() == SERVER_ID_SIZE)
            .ok_or_else(|| format!("server id {id_hex:?} is not 16 hex bytes"))?;
        let router = Arc::new(crate::voice::Router::new());
        router.set_tap(opts.voice_tap);
        // The monitor's transcoder limits (Go: session.Start's Backend).
        let tc_limits = opts
            .transcode
            .as_ref()
            .map(|t| (t.max_screen, t.max_camera));
        let video = Arc::new(match opts.transcode {
            Some(t) => video::Relay::with_transcoding(t),
            None => video::Relay::new(),
        });
        let mon = opts.monitor.clone().unwrap_or_else(|| {
            Arc::new(Monitor::new(monitor::Options {
                version: opts.version.clone(),
                now: Some(opts.now.clone()),
                ..Default::default()
            }))
        });
        // The state owner's wake-ups and the relay's hooks reach the manager
        // through this cell, filled once the manager exists.
        let me: Arc<std::sync::OnceLock<std::sync::Weak<Manager>>> = Arc::default();
        let wake_me = me.clone();
        let store = opts.store.clone();
        let state = State::new(state::Options {
            config: opts.config,
            store: opts.store,
            server_id: server_id.clone(),
            now: opts.now.clone(),
            log: opts.log.clone(),
            router: router.clone(),
            video: video.clone(),
            monitor: Some(mon.clone()),
            wake: Arc::new(move |d| {
                let Ok(rt) = tokio::runtime::Handle::try_current() else {
                    return;
                };
                let me = wake_me.clone();
                rt.spawn(async move {
                    tokio::time::sleep(d).await;
                    if let Some(m) = me.get().and_then(std::sync::Weak::upgrade) {
                        m.lock().keyframe_tick();
                    }
                });
            }),
        })?;
        let m = Arc::new(Manager {
            router,
            video,
            state: Mutex::new(state),
            server_id,
            version: opts.version,
            log: opts.log,
            now: opts.now,
            hello_timeout: opts.hello_timeout,
            auth_timeout: opts.auth_timeout,
            idle_timeout: opts.idle_timeout,
            outbound_queue: opts.outbound_queue.max(1),
            admitted: AtomicUsize::new(0),
            closed: AtomicBool::new(false),
            store,
            blobs: blobs::BlobLimits::default(),
            pacing: opts.upload_pacing,
            state_panic: opts.state_panic,
            control_hook: opts.control_hook,
            mon,
        });
        let _ = me.set(Arc::downgrade(&m));
        m.video.set_hooks(Arc::new(StateHooks(Arc::downgrade(&m))));
        // What the sampler reads (Go: `session.Start`'s `SetBackend`). The
        // state has no request queue (it is a mutex), so there is no queue
        // to report.
        let (cfg_of, rv, rc) = (Arc::downgrade(&m), m.video.clone(), m.video.clone());
        let store = m.store.clone();
        m.mon.set_backend(monitor::Backend {
            config: Some(Arc::new(move || {
                cfg_of.upgrade().map(|m| m.lock().config().clone())
            })),
            video: Some(Arc::new(move || rv.stats(video::Kind::Screen).snapshot())),
            camera: Some(Arc::new(move || rc.stats(video::Kind::Camera).snapshot())),
            transcoding: tc_limits.is_some(),
            max_transcoders: tc_limits.map_or(video::DEFAULT_MAX_TRANSCODERS, |l| l.0),
            max_camera_transcoders: tc_limits.map_or(video::DEFAULT_MAX_TRANSCODERS, |l| l.1),
            transcode_off: opts.transcode_off,
            store_check: Some(Arc::new(move || {
                store
                    .get_meta(crate::store::META_SERVER_ID)
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            })),
            ..Default::default()
        });
        m.mon.run();
        Ok(m)
    }

    /// The status window's measurements.
    pub fn monitor(&self) -> &Arc<Monitor> {
        &self.mon
    }

    /// Admitted sessions (for `/healthz`).
    pub fn sessions(&self) -> usize {
        self.admitted.load(Ordering::SeqCst)
    }

    /// The admin bootstrap token armed at this start ("" if none).
    pub fn bootstrap_token(&self) -> String {
        self.lock().bootstrap_token().to_string()
    }

    /// Runs `f` on the state (tests, status).
    pub fn with_state<R>(&self, f: impl FnOnce(&mut State) -> R) -> R {
        f(&mut self.lock())
    }

    /// The first step of the binary's shutdown, at the stop signal: every
    /// session's connection is closed with `Shutdown` at once and later
    /// sessions are refused, but nobody is removed yet (that is
    /// [`Manager::shutdown`]). Go's `app.run` closes its transports (every
    /// QUIC and relay session with 205, together) before the actor removes
    /// anyone, so no client hears the others leave before its own session
    /// ends; a web viewer would take that for the sharer leaving.
    pub fn close_connections(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.lock().close_connections();
    }

    /// Ends every session with `Shutdown`; later sessions are refused the
    /// same way.
    pub fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.lock().shutdown();
        // Every share ends with its sessions; no transcoder (ffmpeg child)
        // outlives the server.
        self.video.shutdown();
    }

    /// The video relay's counters of one kind (tests, status).
    pub fn video_stats(&self, kind: video::Kind) -> video::StatsSnapshot {
        self.video.stats(kind).snapshot()
    }

    fn log(&self, line: &str) {
        (self.log)(line);
    }

    /// The handler of a WebTransport session.
    pub fn quic_handler(self: &Arc<Self>) -> crate::quic::Handler {
        let m = self.clone();
        Arc::new(move |s| {
            let m = m.clone();
            Box::pin(async move { m.serve(Arc::new(QuicTransport(s))).await })
        })
    }

    /// The handler of a relay session.
    pub fn relay_handler(self: &Arc<Self>) -> crate::relay::Handler {
        let m = self.clone();
        Arc::new(move |s| {
            let m = m.clone();
            Box::pin(async move { m.serve(Arc::new(RelayTransport(s))).await })
        })
    }

    /// Serves one session until it ends.
    pub async fn serve<T: Transport>(self: &Arc<Self>, t: Arc<T>) {
        if self.closed.load(Ordering::SeqCst) {
            t.close_with_error(
                CloseCode::remove(RemoveReason::Shutdown),
                "server shutting down",
            );
            return;
        }
        let start = Instant::now();
        let control = tokio::time::timeout(self.hello_timeout, async {
            tokio::select! {
                c = t.accept_control() => c,
                _ = t.closed() => None,
            }
        })
        .await;
        let (w, r) = match control {
            Ok(Some(Some(streams))) => streams,
            Ok(Some(None)) => {
                t.close_with_error(
                    CLOSE_PROTOCOL_ERROR,
                    "the first stream must be the control stream",
                );
                return;
            }
            Ok(None) => return,
            Err(_) => {
                t.close_with_error(
                    CloseCode::reject(RejectReason::AuthTimeout),
                    "no control stream",
                );
                return;
            }
        };
        // The session's traffic, from its first control byte.
        let ctr = Arc::new(Counters::default());
        let mut r: BoxRead = Box::new(CountRead {
            r,
            ctr: ctr.clone(),
            kind: monitor::Kind::Control,
        });
        let w: BoxWrite = Box::new(CountWrite {
            w,
            ctr: ctr.clone(),
            kind: monitor::Kind::Control,
        });
        let (tx, rx) = mpsc::channel(self.outbound_queue);
        let (fb_tx, fb_rx) = mpsc::channel(FALLBACK_QUEUE);
        let fb_down = Arc::new(AtomicBool::new(false));
        let max_dgram = Arc::new(AtomicUsize::new(0));
        let link = Arc::new(LinkStats::default());
        let rtt_of = t.clone();
        let h = Arc::new(Handle {
            tx,
            close: Mutex::new(None),
            close_req: AtomicBool::new(false),
            wake: Notify::new(),
            voice: Arc::new(SessionSink {
                t: t.clone(),
                max: max_dgram.clone(),
                fb: fb_tx,
                fb_down: fb_down.clone(),
                ctr: ctr.clone(),
            }),
            video: Arc::new(SessionOut(t.clone(), ctr.clone())),
            max_dgram,
            link: link.clone(),
            rtt: Box::new(move || rtt_of.rtt()),
            mon: self.mon.clone(),
            slow: AtomicBool::new(false),
        });
        let wtask = tokio::spawn(writer(t.clone(), h.clone(), rx, w));

        let admitted = self.handshake(&t, &h, &mut r, start).await;
        if let Some(session) = admitted {
            let registered = self.mon.register(session, ctr.clone(), t.kind());
            self.admitted.fetch_add(1, Ordering::SeqCst);
            let mut admitted = Admitted {
                m: self,
                h: h.clone(),
                session,
                media: Vec::new(),
                left: false,
            };
            t.authenticated();
            admitted.media = vec![
                tokio::spawn(self.clone().read_datagrams(
                    t.clone(),
                    link.clone(),
                    ctr.clone(),
                    session,
                )),
                tokio::spawn(self.clone().accept_uni(
                    t.clone(),
                    link.clone(),
                    ctr.clone(),
                    session,
                )),
                tokio::spawn(fallback_writer(t.clone(), fb_rx, fb_down)),
                tokio::spawn(
                    self.clone()
                        .accept_bidi(t.clone(), h.clone(), ctr.clone(), session),
                ),
            ];
            let (reason, msg) = self.read_control(&t, &h, &mut r, session).await;
            admitted.leave(reason, &msg);
            drop(registered);
        }
        // Whatever happened, the session ends here.
        h.close(CLOSE_NORMAL, "");
        let _ = wtask.await;
        let (code, msg) = h
            .close
            .lock()
            .unwrap()
            .clone()
            .unwrap_or((CLOSE_NORMAL, String::new()));
        t.close_with_error(code, &msg);
    }

    fn reject_with(&self, h: &Handle, rj: pb::Reject) {
        // Refused joins, for the status window's probes (Go `countReject`).
        use pb::RejectReason as R;
        match R::try_from(rj.reason) {
            Ok(R::Banned) => Events::bump(&self.mon.events.banned),
            Ok(
                R::WrongServerPassword | R::BadSignature | R::InvalidLinkCode | R::RegisteredOnly,
            ) => Events::bump(&self.mon.events.auth_failed),
            _ => {}
        }
        let msg = pb::ServerMessage {
            msg: Some(pb::server_message::Msg::Reject(rj.clone())),
            ..Default::default()
        };
        if let Ok(f) = state::encode_frame(&msg) {
            h.send(f);
        }
        h.close(
            CloseCode(neo_wire::CLOSE_REJECT_BASE + rj.reason as u32),
            &rj.message,
        );
    }

    /// Hello -> ServerHello -> Authenticate -> Join. Returns the session id
    /// once admitted; otherwise the session is already being closed.
    async fn handshake<T: Transport>(
        &self,
        t: &Arc<T>,
        h: &Arc<Handle>,
        r: &mut BoxRead,
        start: Instant,
    ) -> Option<u32> {
        let timeout = |this: &Self| {
            this.reject_with(
                h,
                pb::Reject {
                    reason: pb::RejectReason::AuthTimeout as i32,
                    message: "handshake timed out".into(),
                    ban_expires_unix: 0,
                },
            )
        };
        macro_rules! next_msg {
            ($deadline:expr) => {
                match tokio::time::timeout_at(
                    $deadline,
                    read_frame::<pb::ClientMessage, _>(&mut *r),
                )
                .await
                {
                    Err(_) => {
                        timeout(self);
                        return None;
                    }
                    Ok(Err(FrameError::TooLarge)) => {
                        h.close(CLOSE_FRAME_TOO_LARGE, "control frame too large");
                        return None;
                    }
                    Ok(Err(_)) => {
                        h.close(CLOSE_NORMAL, "");
                        return None;
                    }
                    Ok(Ok(m)) => m,
                }
            };
        }

        let m = next_msg!(start + self.hello_timeout);
        let Some(pb::client_message::Msg::Hello(hello)) = m.msg else {
            h.close(CLOSE_PROTOCOL_ERROR, "expected Hello");
            return None;
        };
        if hello.proto_major != PROTO_MAJOR {
            self.reject_with(
                h,
                pb::Reject {
                    reason: pb::RejectReason::WrongVersion as i32,
                    message: format!(
                        "protocol {} is not supported (server speaks {PROTO_MAJOR})",
                        hello.proto_major
                    ),
                    ban_expires_unix: 0,
                },
            );
            return None;
        }

        h.max_dgram.store(
            (hello.max_datagram_size as usize).min(neo_wire::MAX_VOICE_DATAGRAM),
            Ordering::SeqCst,
        );

        let mut challenge = vec![0u8; CHALLENGE_SIZE];
        let _ = getrandom::fill(&mut challenge);
        let password_required = !self.lock().config().server_password.is_empty();
        let sh = pb::ServerMessage {
            msg: Some(pb::server_message::Msg::ServerHello(pb::ServerHello {
                proto_major: PROTO_MAJOR,
                proto_minor: 0,
                server_version: self.version.clone(),
                challenge: challenge.clone(),
                server_id: self.server_id.clone(),
                password_required,
            })),
            ..Default::default()
        };
        let sent = state::encode_frame(&sh).is_ok_and(|f| h.send(f));
        if !sent {
            h.close(CLOSE_INTERNAL, "could not send ServerHello");
            return None;
        }

        let m = next_msg!(Instant::now() + self.auth_timeout);
        let Some(pb::client_message::Msg::Authenticate(auth)) = m.msg else {
            h.close(CLOSE_PROTOCOL_ERROR, "expected Authenticate");
            return None;
        };
        let bad_sig = |why: &str| -> Option<u32> {
            self.log(&format!(
                "{}session: bad signature why={why:?}",
                crate::slog::DEBUG
            ));
            self.reject_with(
                h,
                pb::Reject {
                    reason: pb::RejectReason::BadSignature as i32,
                    message: "identity verification failed".into(),
                    ban_expires_unix: 0,
                },
            );
            None
        };
        if auth.key_type != pb::KeyType::EcdsaP256Sha256 as i32 {
            return bad_sig("key type");
        }
        let raw = t.authority();
        let norm = neo_e2ee::normalize_authority(&raw);
        let spki = &auth.public_key_spki;
        let signed = |authority: &str| {
            neo_e2ee::verify_signature(
                spki,
                &neo_e2ee::auth_transcript(authority, &challenge, &self.server_id),
                &auth.signature,
            )
        };
        if let Err(e) = signed(&norm)
            && (raw == norm || signed(&raw).is_err())
        {
            return bad_sig(&format!("{e:?}"));
        }
        // The end-to-end encryption agreement key (docs/e2ee.md section 2.1):
        // required, there is no unencrypted client.
        let Some(ek) = auth.e2ee_key.clone() else {
            return bad_sig("no e2ee key");
        };
        if let Err(e) =
            neo_e2ee::verify_agreement_key(spki, &self.server_id, &ek.dh_public, &ek.signature)
        {
            return bad_sig(&format!("e2ee key: {e:?}"));
        }

        let fingerprint = neo_e2ee::fingerprint(spki);
        let public_key = spki.clone();
        let e2ee_key = pb::E2eeKey {
            dh_public: ek.dh_public.clone(),
            signature: ek.signature.clone(),
            identity_spki: public_key.clone(),
        };
        let join = Join {
            conn: h.clone(),
            hello,
            public_key,
            e2ee_key,
            auth,
            fingerprint,
            addr: state::unmap(t.remote_addr().ip()),
            bridged: t.bridged(),
            transport: t.kind(),
        };
        let result = self.lock().join(join);
        match result {
            JoinResult::Joined(session) => Some(session),
            JoinResult::Reject(rj) => {
                self.reject_with(h, rj);
                None
            }
            JoinResult::Err(e) => {
                self.log(&format!("session: join failed: {e}"));
                h.close(CLOSE_INTERNAL, "internal error");
                None
            }
        }
    }

    /// Reads requests until the stream ends; returns why.
    async fn read_control<T: Transport>(
        &self,
        t: &Arc<T>,
        h: &Arc<Handle>,
        r: &mut BoxRead,
        session: u32,
    ) -> (RemoveReason, String) {
        let cfg = self.lock().config().clone();
        let mut limits = Limits {
            text: Bucket::new(f64::from(cfg.message_limit), cfg.message_burst),
            plugin: Bucket::new(
                f64::from(cfg.plugin_message_limit),
                cfg.plugin_message_burst,
            ),
            flood: Bucket::new(CONTROL_RATE, CONTROL_BURST),
            ping: Bucket::new(PING_RATE, PING_BURST),
            targets: Bucket::new(2.0, 32),
            shares: Bucket::new(2.0, 10),
            cameras: Bucket::new(2.0, 10),
            camera_watch: Bucket::new(5.0, 20),
            sender_keys: Bucket::new(20.0, 64),
            sender_key_entries: Bucket::new(2048.0, SENDER_KEY_ENTRIES_BURST),
            key_requests: Bucket::new(5.0, 20),
            status: Bucket::new(2.0, 5),
            queries: Bucket::new(2.0, 10),
        };
        // Go's `lastActive`: only a request the limits let through counts as
        // activity, so a client that does nothing but send rate-limited
        // requests is still removed after the idle timeout.
        let mut last_active = tokio::time::Instant::now();
        loop {
            let read = tokio::time::timeout_at(
                last_active + self.idle_timeout,
                read_frame::<pb::ClientMessage, _>(r),
            );
            // A session this side closed ends at once, as Go's streams do
            // at CloseWithError, though its connection waits for the peer to
            // read the close capsule. A read error that is ready wins (an
            // idle timeout keeps its reason).
            let read = tokio::select! {
                biased;
                res = read => res,
                _ = t.closed() => return (RemoveReason::Left, String::new()),
            };
            let m = match read {
                Err(_) => return (RemoveReason::Timeout, "no control traffic".into()),
                Ok(Ok(m)) => m,
                // The transport's own idle timeout (QUIC 30 s, relay 30 s
                // without a frame) is a timeout too, not a clean leave.
                Ok(Err(FrameError::Io(e)))
                    if e.contains("timed out") || e.contains("idle timeout") =>
                {
                    return (RemoveReason::Timeout, "connection timed out".into());
                }
                Ok(Err(FrameError::TooLarge)) => {
                    h.close(CLOSE_FRAME_TOO_LARGE, "control frame too large");
                    return (
                        RemoveReason::ProtocolError,
                        "control frame too large".into(),
                    );
                }
                Ok(Err(FrameError::Decode(_))) => {
                    h.close(
                        CloseCode::remove(RemoveReason::ProtocolError),
                        "malformed control message",
                    );
                    return (
                        RemoveReason::ProtocolError,
                        "malformed control message".into(),
                    );
                }
                Ok(Err(_)) => {
                    // QUIC reports its own idle timeout only on the
                    // connection, not in the stream's error.
                    if t.timed_out().await {
                        return (RemoveReason::Timeout, "connection timed out".into());
                    }
                    return (RemoveReason::Left, String::new());
                }
            };
            if let Some(hook) = &self.control_hook {
                hook(session, &m);
            }
            use pb::client_message::Msg;
            // The per-session limits (Go: `readControl`): Ping, text and plugin
            // data have their own buckets, everything else shares the flood one.
            let now = std::time::Instant::now();
            let allowed = match &m.msg {
                Some(Msg::Ping(_)) => limits.ping.allow(now),
                Some(Msg::Text(_)) => {
                    let (rate, burst) = {
                        let st = self.lock();
                        (st.config().message_limit, st.config().message_burst)
                    };
                    if limits.text.limit() != (f64::from(rate), burst) {
                        limits.text.set_limit(now, f64::from(rate), burst);
                    }
                    limits.text.allow(now)
                }
                Some(Msg::PluginData(_)) => limits.plugin.allow(now),
                Some(Msg::VoiceTarget(_)) => limits.targets.allow(now),
                Some(
                    Msg::ScreenShareStart(_)
                    | Msg::ScreenShareUpdate(_)
                    | Msg::ScreenShareStop(_)
                    | Msg::ScreenShareWatch(_),
                ) => limits.shares.allow(now),
                Some(Msg::CameraStart(_) | Msg::CameraStop(_)) => limits.cameras.allow(now),
                Some(Msg::CameraWatch(_)) => limits.camera_watch.allow(now),
                Some(Msg::KeyRequest(_)) => limits.key_requests.allow(now),
                Some(Msg::ServerStatusGet(_)) => limits.status.allow(now),
                Some(Msg::QueryUsers(_)) => limits.queries.allow(now),
                Some(Msg::SenderKeys(k)) => {
                    // More entries than a message may carry is refused by the
                    // handler, not charged here; the entries are charged only
                    // for a message its own bucket let through.
                    let n = u32::try_from(k.entries.len()).unwrap_or(u32::MAX);
                    limits.sender_keys.allow(now)
                        && (n > SENDER_KEY_ENTRIES_BURST
                            || n == 0
                            || limits.sender_key_entries.allow_n(now, n))
                }
                _ => limits.flood.allow(now),
            };
            if !allowed {
                Events::bump(&self.mon.events.rate_limited);
                if m.req != 0 {
                    self.reply(
                        h,
                        session,
                        m.req,
                        pb::server_message::Msg::Result(pb::Result {
                            code: pb::Code::RateLimited as i32,
                            message: "rate limited".into(),
                            ..Default::default()
                        }),
                    );
                }
                continue;
            }
            last_active = tokio::time::Instant::now();
            match m.msg {
                None => return (RemoveReason::ProtocolError, "empty ClientMessage".into()),
                Some(Msg::Hello(_) | Msg::Authenticate(_)) => {
                    return (
                        RemoveReason::ProtocolError,
                        "handshake message after authentication".into(),
                    );
                }
                Some(Msg::KeyLinkCreate(_)) => {
                    let made = self.lock().key_link_create(session);
                    if m.req == 0 {
                        continue;
                    }
                    let msg = match made {
                        Ok((code, expires_unix)) => {
                            pb::server_message::Msg::KeyLinkCode(pb::KeyLinkCode {
                                code,
                                expires_unix,
                            })
                        }
                        Err((code, message)) => pb::server_message::Msg::Result(pb::Result {
                            code: code as i32,
                            message,
                            ..Default::default()
                        }),
                    };
                    self.reply(h, session, m.req, msg);
                }
                Some(msg) if State::serves(&msg) => {
                    self.lock().request(session, m.req, msg);
                }
                Some(_) => {
                    if m.req != 0 {
                        self.reply(
                            h,
                            session,
                            m.req,
                            pb::server_message::Msg::Result(pb::Result {
                                code: pb::Code::Unimplemented as i32,
                                message: "this request is not implemented yet".into(),
                                ..Default::default()
                            }),
                        );
                    }
                }
            }
        }
    }

    /// Reads the session's datagrams: voice is routed, pings are echoed.
    async fn read_datagrams<T: Transport>(
        self: Arc<Self>,
        t: Arc<T>,
        link: Arc<LinkStats>,
        ctr: Arc<Counters>,
        session: u32,
    ) {
        use monitor::Kind;
        while let Ok(b) = t.receive_datagram().await {
            if b.is_empty() {
                continue;
            }
            match b[0] >> 4 {
                neo_wire::TYPE_PING => {
                    ctr.datagram_in(Kind::Control, b.len());
                    if b.len() == neo_wire::PING_SIZE {
                        let _ = t.send_datagram(&b);
                    }
                }
                neo_wire::TYPE_VOICE => {
                    ctr.datagram_in(Kind::Voice, b.len());
                    link.datagram(&b, std::time::Instant::now());
                    self.route_voice(session, &b);
                }
                neo_wire::TYPE_SHARE_AUDIO => {
                    ctr.datagram_in(Kind::ShareAudio, b.len());
                    self.route_voice(session, &b);
                }
                _ => {}
            }
        }
    }

    /// Routes one c->s body (a datagram, or read off a 0x03 stream) by its
    /// type: voice to the router, share audio to the video relay.
    fn route_voice(&self, session: u32, body: &[u8]) {
        let ok = if body.first().is_some_and(|b| b >> 4 == neo_wire::TYPE_SHARE_AUDIO) {
            self.video.route_share_audio(session, body).is_ok()
        } else {
            let r = self.router.route(session, body);
            // Voice refused for -max-bandwidth (the status window's probe).
            if r == Err(crate::voice::RouteError::Bandwidth) {
                Events::bump(&self.mon.events.voice_over_bandwidth);
            }
            r.is_ok()
        };
        if ok {
            self.router.tap(session, body);
        }
    }

    /// Hands a 0x04 or 0x05 stream to the relay: refused (0x13) without the
    /// kind's capability or with the kind off, and (STREAM_CODE_REFUSED)
    /// beyond `MAX_SESSION_UP_STREAMS` open at once, both kinds together.
    fn serve_video_up(
        self: &Arc<Self>,
        tasks: &mut tokio::task::JoinSet<()>,
        permits: &Arc<tokio::sync::Semaphore>,
        session: u32,
        kind: video::Kind,
        mut r: BoxUniRead,
    ) {
        let on = self.lock().video_enabled(session, kind);
        if !on {
            r.stop(video::RESET_ENDED);
            return;
        }
        let Ok(permit) = permits.clone().try_acquire_owned() else {
            r.stop(crate::quic::STREAM_CODE_REFUSED);
            return;
        };
        let m = self.clone();
        tasks.spawn(async move {
            m.video.serve_up(session, kind, r).await;
            drop(permit);
        });
    }

    /// Serves the client's unidirectional streams. 0x03 voice fallback
    /// streams carry voice bodies; at most one is read at a time: a new one
    /// replaces (stops) the previous, so a client can recover from a stream
    /// it gave up on.
    async fn accept_uni<T: Transport>(
        self: Arc<Self>,
        t: Arc<T>,
        link: Arc<LinkStats>,
        ctr: Arc<Counters>,
        session: u32,
    ) {
        let mut current: Option<tokio::task::JoinHandle<()>> = None;
        // Dropped with this task, which aborts the video streams being read.
        let mut videos = tokio::task::JoinSet::new();
        let permits = Arc::new(tokio::sync::Semaphore::new(video::MAX_SESSION_UP_STREAMS));
        while let Some((kind, mut r)) = t.accept_uni().await {
            while videos.try_join_next().is_some() {}
            if let Some(vk) = video::Kind::from_up(kind) {
                let r: BoxUniRead = Box::new(CountRead {
                    r,
                    ctr: ctr.clone(),
                    kind: video_kind(vk),
                });
                self.serve_video_up(&mut videos, &permits, session, vk, r);
                continue;
            }
            if kind != neo_wire::StreamKind::VoiceUp {
                r.stop(crate::quic::STREAM_CODE_BAD_KIND);
                continue;
            }
            if let Some(c) = current.take() {
                c.abort();
            }
            let m = self.clone();
            let link = link.clone();
            let ctr = ctr.clone();
            current = Some(tokio::spawn(async move {
                while let Ok(body) = read_voice_body(&mut r).await {
                    ctr.add_in(monitor::Kind::of_frame(&body), body.len());
                    if body.first().is_some_and(|b| b >> 4 == neo_wire::TYPE_VOICE) {
                        link.bytes(body.len(), std::time::Instant::now());
                    }
                    m.route_voice(session, &body);
                }
            }));
        }
        if let Some(c) = current {
            c.abort();
        }
    }

    /// Serves the client's bidirectional streams after the control stream
    /// (Go: `conn.acceptBidi`): blob streams, at most `MAX_BLOB_STREAMS` at
    /// once (more are refused); a second control stream is a protocol error;
    /// any other kind is reset. The blob streams end with this task, that
    /// is with the session.
    async fn accept_bidi<T: Transport>(
        self: Arc<Self>,
        t: Arc<T>,
        h: Arc<Handle>,
        ctr: Arc<Counters>,
        session: u32,
    ) {
        use crate::quic::{STREAM_CODE_BAD_KIND, STREAM_CODE_REFUSED};
        use neo_wire::StreamKind;
        let mut tasks = tokio::task::JoinSet::new();
        let slots = Arc::new(tokio::sync::Semaphore::new(neo_wire::MAX_BLOB_STREAMS));
        let quota = {
            let cfg = self.lock().config().clone();
            Arc::new(blobs::UploadQuota::new(&cfg))
        };
        while let Some((kind, mut w, mut r)) = t.accept_bidi().await {
            while tasks.try_join_next().is_some() {}
            match kind {
                StreamKind::Control => {
                    r.stop(STREAM_CODE_BAD_KIND);
                    w.reset(STREAM_CODE_BAD_KIND);
                    h.close(CLOSE_PROTOCOL_ERROR, "second control stream");
                    return;
                }
                StreamKind::BlobGet | StreamKind::BlobPut => {
                    let Ok(slot) = slots.clone().try_acquire_owned() else {
                        r.stop(STREAM_CODE_REFUSED);
                        w.reset(STREAM_CODE_REFUSED);
                        continue;
                    };
                    let (m, q) = (self.clone(), quota.clone());
                    let w: BoxUniWrite = Box::new(CountWrite {
                        w,
                        ctr: ctr.clone(),
                        kind: monitor::Kind::Blob,
                    });
                    let r: BoxUniRead = Box::new(CountRead {
                        r,
                        ctr: ctr.clone(),
                        kind: monitor::Kind::Blob,
                    });
                    tasks.spawn(async move {
                        m.serve_blob(kind, w, r, session, &q).await;
                        drop(slot);
                    });
                }
                _ => {
                    r.stop(STREAM_CODE_BAD_KIND);
                    w.reset(STREAM_CODE_BAD_KIND);
                }
            }
        }
    }

    /// Sends one reply to a request; a full queue removes the session.
    fn reply(&self, h: &Arc<Handle>, session: u32, req: u32, msg: pb::server_message::Msg) {
        let m = pb::ServerMessage {
            req,
            msg: Some(msg),
            ..Default::default()
        };
        let Ok(frame) = state::encode_frame(&m) else {
            return;
        };
        if !h.send(frame) {
            self.lock()
                .leave(session, RemoveReason::SlowConsumer, "outbound queue full");
        }
    }
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 || !s.is_ascii() {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_ids_decode() {
        assert_eq!(unhex("00ff10").unwrap(), vec![0, 255, 16]);
        assert!(unhex("0").is_none());
        assert!(unhex("zz").is_none());
    }

    #[tokio::test]
    async fn frames_round_trip_and_end_cleanly() {
        let m = pb::ClientMessage {
            req: 7,
            msg: Some(pb::client_message::Msg::Ping(pb::Ping {
                client_time_us: 99,
                ..Default::default()
            })),
        };
        let mut bytes = m.encode_length_delimited_to_vec();
        bytes.extend_from_slice(&m.encode_length_delimited_to_vec());
        let mut r = bytes.as_slice();
        let a: pb::ClientMessage = read_frame(&mut r).await.unwrap();
        assert_eq!(a, m);
        let _: pb::ClientMessage = read_frame(&mut r).await.unwrap();
        assert!(matches!(
            read_frame::<pb::ClientMessage, _>(&mut r).await,
            Err(FrameError::Eof)
        ));
    }

    #[tokio::test]
    async fn frame_errors_are_told_apart() {
        // Truncated: declares 5 bytes, has 2.
        let mut r: &[u8] = &[5, 1, 2];
        assert!(matches!(
            read_frame::<pb::ClientMessage, _>(&mut r).await,
            Err(FrameError::Truncated)
        ));
        // Truncated inside the length.
        let mut r: &[u8] = &[0x80];
        assert!(matches!(
            read_frame::<pb::ClientMessage, _>(&mut r).await,
            Err(FrameError::Truncated)
        ));
        // Over 256 KiB.
        let mut big = Vec::new();
        let mut n = (MAX_FRAME_SIZE + 1) as u64;
        while n >= 0x80 {
            big.push((n as u8 & 0x7f) | 0x80);
            n >>= 7;
        }
        big.push(n as u8);
        let mut r = big.as_slice();
        assert!(matches!(
            read_frame::<pb::ClientMessage, _>(&mut r).await,
            Err(FrameError::TooLarge)
        ));
        // Not a protobuf message: a field header with a bad wire type.
        let mut r: &[u8] = &[2, 0xff, 0xff];
        assert!(matches!(
            read_frame::<pb::ClientMessage, _>(&mut r).await,
            Err(FrameError::Decode(_))
        ));
    }
}
