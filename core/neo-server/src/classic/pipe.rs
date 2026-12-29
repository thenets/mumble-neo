//! An in-process neo session (Go: `transport.NewPipe`): the server end is a
//! [`session::Transport`] handed to [`session::Manager::serve`] like a
//! WebTransport or relay session, the client end ([`PipeClient`]) is what
//! the classic gateway speaks the neo protocol through. Every rule the
//! session layer applies to a browser applies to a bridged session too.
//!
//! Go builds its pipe from two relay multiplexers over an in-memory message
//! channel. Here the pieces are direct: one in-memory byte stream each way
//! for the control stream, a bounded queue each way for datagrams (a full
//! queue drops, as a network would), and the server's voice fallback
//! streams (kind 0x13) handed over as in-memory streams. The client never
//! opens streams of its own (no blobs, no video).

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use neo_proto::neo::v1 as pb;
use neo_wire::{CloseCode, StreamKind};
use tokio::io::DuplexStream;
use tokio::sync::{mpsc, watch};

use crate::session::{BoxRead, BoxWrite, Transport};
use crate::video::{BoxUniRead, BoxUniWrite, UniWrite};

/// The control stream's in-memory buffer per direction (the snapshot of a
/// big server is written whole before the client reads it).
const CONTROL_BUFFER: usize = 256 << 10;
/// Datagrams queued per direction before new ones are dropped.
const DATAGRAM_QUEUE: usize = 256;
/// A voice fallback stream's in-memory buffer.
const STREAM_BUFFER: usize = 64 << 10;
/// The largest datagram the pipe carries (the relay's limit).
const MAX_DATAGRAM: usize = 1200;

/// Shared by both ends: closing either ends the session.
struct Closed {
    tx: watch::Sender<bool>,
    code: Mutex<Option<(CloseCode, String)>>,
}

impl Closed {
    fn close(&self, code: CloseCode, msg: &str) {
        {
            let mut c = self.code.lock().unwrap();
            if c.is_none() {
                *c = Some((code, msg.to_string()));
            }
        }
        self.tx.send_replace(true);
    }

    fn is_closed(&self) -> bool {
        *self.tx.borrow()
    }

    async fn wait(&self) {
        let mut rx = self.tx.subscribe();
        let _ = rx.wait_for(|c| *c).await;
    }
}

/// The server's end of the control stream: once either end closed the
/// pipe, a read that finds nothing buffered fails, as a stream of a closed
/// WebTransport or relay session does (Go's pipe is two relay
/// multiplexers). So the session sees the end at once, even while the
/// client's writing half is still held somewhere (a classic connection
/// whose task panicked), and its user is removed.
struct ClosingRead {
    inner: DuplexStream,
    closed: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>,
}

impl tokio::io::AsyncRead for ClosingRead {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        if let std::task::Poll::Ready(r) = std::pin::Pin::new(&mut self.inner).poll_read(cx, buf) {
            return std::task::Poll::Ready(r);
        }
        match self.closed.as_mut().poll(cx) {
            std::task::Poll::Ready(()) => std::task::Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::ConnectionAborted,
                "pipe closed",
            ))),
            std::task::Poll::Pending => std::task::Poll::Pending,
        }
    }
}

/// Options of [`new_pipe`].
#[derive(Clone, Debug)]
pub struct PipeOptions {
    /// The address the session layer sees as the client's (the classic
    /// client's own, for bans and logs).
    pub remote: SocketAddr,
    /// What the session reports as its `:authority`; the client signs it in
    /// its handshake transcript.
    pub authority: String,
    /// Marks the session as a classic Mumble client (`UserState.bridged`).
    pub bridged: bool,
}

/// The server end of a pipe.
pub struct Pipe {
    control: Mutex<Option<(BoxWrite, BoxRead)>>,
    opts: PipeOptions,
    closed: Arc<Closed>,
    dgram_in: tokio::sync::Mutex<mpsc::Receiver<Vec<u8>>>,
    dgram_out: mpsc::Sender<Vec<u8>>,
    uni_out: mpsc::Sender<DuplexStream>,
}

/// The client end of a pipe.
pub struct PipeClient {
    /// The control stream: what the client writes, what it reads.
    pub control_write: DuplexStream,
    pub control_read: DuplexStream,
    dgram_out: mpsc::Sender<Vec<u8>>,
    dgram_in: tokio::sync::Mutex<mpsc::Receiver<Vec<u8>>>,
    uni_in: tokio::sync::Mutex<mpsc::Receiver<DuplexStream>>,
    closed: Arc<Closed>,
}

/// Connects an in-process client to the session layer: hand the [`Pipe`]
/// to [`crate::session::Manager::serve`], speak neo through the
/// [`PipeClient`]. Closing either end ends both.
pub fn new_pipe(opts: PipeOptions) -> (Arc<Pipe>, PipeClient) {
    let (c2s_w, c2s_r) = tokio::io::duplex(CONTROL_BUFFER);
    let (s2c_w, s2c_r) = tokio::io::duplex(CONTROL_BUFFER);
    let (up_tx, up_rx) = mpsc::channel(DATAGRAM_QUEUE);
    let (down_tx, down_rx) = mpsc::channel(DATAGRAM_QUEUE);
    let (uni_tx, uni_rx) = mpsc::channel(16);
    let (tx, _) = watch::channel(false);
    let closed = Arc::new(Closed {
        tx,
        code: Mutex::new(None),
    });
    let c = closed.clone();
    let control_read = ClosingRead {
        inner: c2s_r,
        closed: Box::pin(async move { c.wait().await }),
    };
    let server = Arc::new(Pipe {
        control: Mutex::new(Some((Box::new(s2c_w), Box::new(control_read)))),
        opts,
        closed: closed.clone(),
        dgram_in: tokio::sync::Mutex::new(up_rx),
        dgram_out: down_tx,
        uni_out: uni_tx,
    });
    let client = PipeClient {
        control_write: c2s_w,
        control_read: s2c_r,
        dgram_out: up_tx,
        dgram_in: tokio::sync::Mutex::new(down_rx),
        uni_in: tokio::sync::Mutex::new(uni_rx),
        closed,
    };
    (server, client)
}

impl Pipe {
    /// The close code the server gave, if it closed the session.
    pub fn close_code(&self) -> Option<(CloseCode, String)> {
        self.closed.code.lock().unwrap().clone()
    }
}

impl PipeClient {
    /// Takes the control stream (what the client writes, what it reads), for
    /// a reader and a writer that live apart; the fields are left with
    /// unconnected streams.
    pub fn take_control(&mut self) -> (DuplexStream, DuplexStream) {
        let (a, b) = tokio::io::duplex(1);
        (
            std::mem::replace(&mut self.control_write, a),
            std::mem::replace(&mut self.control_read, b),
        )
    }

    /// Sends one datagram to the server; a full queue drops it.
    pub fn send_datagram(&self, b: Vec<u8>) -> Result<(), String> {
        if self.closed.is_closed() {
            return Err("pipe closed".into());
        }
        self.dgram_out
            .try_send(b)
            .map_err(|_| "datagram queue full".to_string())
    }

    /// The next datagram from the server (an error once the pipe closed).
    pub async fn receive_datagram(&self) -> Result<Vec<u8>, String> {
        let mut rx = self.dgram_in.lock().await;
        tokio::select! {
            d = rx.recv() => d.ok_or_else(|| "pipe closed".to_string()),
            () = self.closed.wait() => Err("pipe closed".into()),
        }
    }

    /// The next voice fallback stream the server opened (its kind, 0x13,
    /// is not written into it).
    pub async fn accept_uni(&self) -> Option<DuplexStream> {
        let mut rx = self.uni_in.lock().await;
        tokio::select! {
            s = rx.recv() => s,
            () = self.closed.wait() => None,
        }
    }

    /// Ends the session (both ends).
    pub fn close(&self) {
        self.closed.close(neo_wire::CLOSE_NORMAL, "");
    }

    /// Resolves once either end closed.
    pub async fn closed(&self) {
        self.closed.wait().await
    }

    /// The close code the server gave, if any.
    pub fn close_code(&self) -> Option<(CloseCode, String)> {
        self.closed.code.lock().unwrap().clone()
    }

    /// A handle that ends the session when called, for whoever does not own
    /// the client.
    pub fn closer(&self) -> PipeCloser {
        PipeCloser(self.closed.clone())
    }
}

/// Closes a pipe from anywhere.
#[derive(Clone)]
pub struct PipeCloser(Arc<Closed>);

impl PipeCloser {
    pub fn close(&self) {
        self.0.close(neo_wire::CLOSE_NORMAL, "");
    }
}

/// A server-to-client stream of the pipe.
struct PipeUniWrite(Option<DuplexStream>);

impl tokio::io::AsyncWrite for PipeUniWrite {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        match self.0.as_mut() {
            Some(s) => std::pin::Pin::new(s).poll_write(cx, buf),
            None => std::task::Poll::Ready(Err(std::io::ErrorKind::BrokenPipe.into())),
        }
    }
    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.0.as_mut() {
            Some(s) => std::pin::Pin::new(s).poll_flush(cx),
            None => std::task::Poll::Ready(Ok(())),
        }
    }
    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.0.as_mut() {
            Some(s) => std::pin::Pin::new(s).poll_shutdown(cx),
            None => std::task::Poll::Ready(Ok(())),
        }
    }
}

impl UniWrite for PipeUniWrite {
    fn reset(&mut self, _code: u32) {
        self.0 = None;
    }
}

#[async_trait]
impl Transport for Pipe {
    async fn accept_control(&self) -> Option<Option<(BoxWrite, BoxRead)>> {
        let taken = self.control.lock().unwrap().take();
        match taken {
            Some(c) => Some(Some(c)),
            None => {
                self.closed.wait().await;
                None
            }
        }
    }
    fn authority(&self) -> String {
        self.opts.authority.clone()
    }
    fn remote_addr(&self) -> SocketAddr {
        self.opts.remote
    }
    fn authenticated(&self) {}
    fn close_with_error(&self, code: CloseCode, msg: &str) {
        self.closed.close(code, msg);
    }
    async fn closed(&self) {
        self.closed.wait().await
    }
    fn rtt(&self) -> Duration {
        Duration::ZERO
    }
    fn kind(&self) -> pb::SessionTransport {
        pb::SessionTransport::Classic
    }
    fn bridged(&self) -> bool {
        self.opts.bridged
    }
    fn send_datagram(&self, b: &[u8]) -> Result<(), String> {
        if self.closed.is_closed() {
            return Err("pipe closed".into());
        }
        self.dgram_out
            .try_send(b.to_vec())
            .map_err(|_| "datagram queue full".to_string())
    }
    async fn receive_datagram(&self) -> Result<Vec<u8>, String> {
        let mut rx = self.dgram_in.lock().await;
        tokio::select! {
            d = rx.recv() => d.ok_or_else(|| "pipe closed".to_string()),
            () = self.closed.wait() => Err("pipe closed".into()),
        }
    }
    fn max_datagram_size(&self) -> usize {
        MAX_DATAGRAM
    }
    async fn accept_uni(&self) -> Option<(StreamKind, BoxUniRead)> {
        self.closed.wait().await;
        None
    }
    async fn open_uni(&self, kind: StreamKind) -> Result<BoxUniWrite, String> {
        if kind != StreamKind::VoiceDown {
            return Err(format!("{} streams are not bridged", kind.name()));
        }
        if self.closed.is_closed() {
            return Err("pipe closed".into());
        }
        let (w, r) = tokio::io::duplex(STREAM_BUFFER);
        tokio::select! {
            sent = self.uni_out.send(r) => sent.map_err(|_| "pipe closed".to_string())?,
            () = self.closed.wait() => return Err("pipe closed".into()),
        }
        Ok(Box::new(PipeUniWrite(Some(w))))
    }
    async fn accept_bidi(&self) -> Option<(StreamKind, BoxUniWrite, BoxUniRead)> {
        self.closed.wait().await;
        None
    }
}
