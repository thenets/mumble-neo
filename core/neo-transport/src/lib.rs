//! Mumble Neo session transport over WebTransport or the WebSocket relay.
use std::{io, sync::Arc, time::Duration};

use async_trait::async_trait;
use bytes::{BufMut, Bytes, BytesMut};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use url::Url;

mod info;
mod relay;

#[cfg(feature = "native")]
mod native;

pub use info::{ServerInfo, info_url, parse_server_info};
#[cfg(feature = "native")]
pub use native::dial;
pub use relay::{MAX_RELAY_MESSAGE_SIZE, RelaySocket, RelayTiming};

pub const CONTROL_STREAM: u8 = 0;
pub const MAX_MESSAGE_SIZE: usize = 256 << 10;
pub const RELAY_SUBPROTOCOL: &str = "neo.v1";

pub type SendStream = Box<dyn SendStreamIo>;
pub type ReceiveStream = Box<dyn ReceiveStreamIo>;

pub trait ReceiveStreamIo: AsyncRead + Send + Unpin {
    /// Discard unread bytes and stop the stream with an application code.
    fn stop(self: Box<Self>, code: u32);
}

#[async_trait]
pub trait SendStreamIo: AsyncWrite + Send + Unpin {
    /// Discard queued bytes and reset the stream with an application code.
    fn reset(&mut self, code: u32);

    /// Wait for the peer to stop accepting bytes. Clean completion returns `Ok(())`.
    async fn stopped(&mut self) -> io::Result<()>;
}

/// An application stream error from the peer, carried inside an `io::Error`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum StreamError {
    #[error("stream stopped by peer ({0:#x})")]
    Stopped(u32),
    #[error("stream reset by peer ({0:#x})")]
    Reset(u32),
}

impl From<StreamError> for io::Error {
    fn from(error: StreamError) -> Self {
        Self::new(io::ErrorKind::ConnectionReset, error)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transport {
    WebTransport,
    Relay,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum DialMode {
    #[default]
    Auto,
    WebTransport,
    Relay,
}

#[derive(Debug, Clone)]
pub struct DialOptions {
    pub mode: DialMode,
    pub pinned_cert_sha256: Vec<[u8; 32]>,
    pub timeout: Duration,
    pub relay_delay: Duration,
}

impl Default for DialOptions {
    fn default() -> Self {
        Self {
            mode: DialMode::Auto,
            pinned_cert_sha256: Vec::new(),
            timeout: Duration::from_secs(10),
            relay_delay: Duration::from_millis(2500),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("invalid server address: {0}")]
    InvalidAddress(String),
    #[error("invalid server connection info: {0}")]
    InvalidInfo(String),
    #[error("the server speaks info protocol {0}; this client speaks 1")]
    ProtocolVersion(u32),
    #[error("the server's TLS certificate is untrusted: {reason} (pin mismatch: {pin_mismatch})")]
    UntrustedCertificate {
        der: Bytes,
        sha256: [u8; 32],
        reason: String,
        pin_mismatch: bool,
    },
    #[error("the server answered HTTP {0}")]
    HttpStatus(u16),
    #[error("the server does not advertise a WebSocket relay")]
    NoRelay,
    #[error("the connection attempt timed out")]
    Timeout,
    #[error("WebTransport failed: {webtransport}; relay failed: {relay}")]
    Dial {
        webtransport: Box<Error>,
        relay: Box<Error>,
    },
    #[error("connection lost: {0}")]
    Connection(String),
    #[error("transport protocol error: {0}")]
    Protocol(String),
    #[error("session closed ({code}): {reason}")]
    Closed { code: u32, reason: String },
    #[error("datagram is {size} bytes; the transport limit is {maximum}")]
    DatagramTooLarge { size: usize, maximum: usize },
    #[error(transparent)]
    Io(io::Error),
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        let Some(failure) = error
            .get_ref()
            .and_then(|source| source.downcast_ref::<relay::Failure>())
        else {
            return Self::Io(error);
        };
        failure.clone().into()
    }
}

#[derive(Debug)]
pub struct Dialed {
    pub session: Session,
    pub info: ServerInfo,
    pub fallback_reason: Option<String>,
}

#[derive(Clone)]
pub struct Session {
    backend: Arc<dyn Backend>,
    authority: String,
    transport: Transport,
}

impl std::fmt::Debug for Session {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Session")
            .field("authority", &self.authority)
            .field("transport", &self.transport)
            .finish_non_exhaustive()
    }
}

#[async_trait]
trait Backend: Send + Sync {
    async fn open_bi(&self) -> Result<(SendStream, ReceiveStream), Error>;
    async fn open_uni(&self) -> Result<SendStream, Error>;
    async fn accept_uni(&self) -> Result<ReceiveStream, Error>;
    fn send_datagram(&self, payload: Bytes) -> Result<(), Error>;
    async fn receive_datagram(&self) -> Result<Bytes, Error>;
    async fn closed(&self) -> Error;
    fn close(&self, code: u32, reason: &str);
}

impl Session {
    /// Takes ownership of an already negotiated binary neo.v1 WebSocket.
    /// Call inside a Tokio runtime. The platform supplies concurrent read and write operations.
    pub fn over_relay(authority: String, socket: impl RelaySocket) -> Self {
        Self::new(authority, Transport::Relay, relay::Relay::new(socket))
    }

    fn new(authority: String, transport: Transport, backend: impl Backend + 'static) -> Self {
        Self {
            authority,
            transport,
            backend: Arc::new(backend),
        }
    }

    pub fn transport(&self) -> Transport {
        self.transport
    }

    /// The Host authority signed into Neo's handshake.
    pub fn authority(&self) -> &str {
        &self.authority
    }

    pub async fn open_bi(&self, kind: u8) -> Result<(SendStream, ReceiveStream), Error> {
        let (mut send, receive) = self.backend.open_bi().await?;
        send.write_u8(kind).await?;
        Ok((send, receive))
    }

    pub async fn open_uni(&self, kind: u8) -> Result<SendStream, Error> {
        let mut send = self.backend.open_uni().await?;
        send.write_u8(kind).await?;
        Ok(send)
    }

    pub async fn accept_uni(&self) -> Result<(u8, ReceiveStream), Error> {
        let mut receive = self.backend.accept_uni().await?;
        let kind = tokio::time::timeout(Duration::from_secs(5), receive.read_u8())
            .await
            .map_err(|_| Error::Timeout)??;
        Ok((kind, receive))
    }

    pub fn send_datagram(&self, payload: Bytes) -> Result<(), Error> {
        self.backend.send_datagram(payload)
    }

    pub async fn receive_datagram(&self) -> Result<Bytes, Error> {
        self.backend.receive_datagram().await
    }

    pub async fn closed(&self) -> Error {
        self.backend.closed().await
    }

    pub fn close(&self, code: u32, reason: &str) {
        self.backend.close(code, reason);
    }
}

/// The server end of the WebSocket relay (docs/protocol.md section 10): the
/// same multiplexer as `Session::over_relay`, numbering its streams 1, 3, ...
/// It accepts the client's bidirectional and unidirectional streams and opens
/// only unidirectional ones. Kind bytes are the session layer's business: no
/// byte is read or written here. Call inside a Tokio runtime.
pub struct RelayServer {
    relay: relay::Relay,
}

impl RelayServer {
    /// Takes ownership of an already negotiated binary neo.v1 WebSocket.
    pub fn new(socket: impl RelaySocket) -> Self {
        Self::with_timing(socket, RelayTiming::default())
    }

    /// As `new`, with other ping and idle timings (for tests).
    pub fn with_timing(socket: impl RelaySocket, timing: RelayTiming) -> Self {
        Self {
            relay: relay::Relay::new_server(socket, timing),
        }
    }

    pub async fn accept_bi(&self) -> Result<(SendStream, ReceiveStream), Error> {
        self.relay.accept_bi().await
    }

    pub async fn accept_uni(&self) -> Result<ReceiveStream, Error> {
        Backend::accept_uni(&self.relay).await
    }

    pub async fn open_uni(&self) -> Result<SendStream, Error> {
        Backend::open_uni(&self.relay).await
    }

    pub fn send_datagram(&self, payload: Bytes) -> Result<(), Error> {
        Backend::send_datagram(&self.relay, payload)
    }

    pub async fn receive_datagram(&self) -> Result<Bytes, Error> {
        Backend::receive_datagram(&self.relay).await
    }

    /// Resolves with why the session ended.
    pub async fn closed(&self) -> Error {
        Backend::closed(&self.relay).await
    }

    /// Sends CLOSE (the first call wins) and ends the session.
    pub fn close(&self, code: u32, reason: &str) {
        Backend::close(&self.relay, code, reason);
    }

    /// The smoothed PING to PONG time; zero before the first PONG.
    pub fn rtt(&self) -> Duration {
        self.relay.rtt()
    }
}

pub async fn write_message(
    stream: &mut (impl AsyncWrite + Unpin + ?Sized),
    payload: &[u8],
) -> Result<(), Error> {
    if payload.len() > MAX_MESSAGE_SIZE {
        return Err(Error::Protocol("message exceeds 256 KiB".into()));
    }
    let mut prefix = BytesMut::with_capacity(3);
    put_varint(&mut prefix, payload.len() as u64);
    stream.write_all(&prefix).await?;
    stream.write_all(payload).await?;
    Ok(())
}

pub async fn read_message(stream: &mut (impl AsyncRead + Unpin + ?Sized)) -> Result<Bytes, Error> {
    let mut size = 0u64;
    for shift in (0..=63).step_by(7) {
        let byte = stream.read_u8().await?;
        if shift == 63 && byte > 1 {
            break;
        }
        size |= u64::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            if size > MAX_MESSAGE_SIZE as u64 {
                return Err(Error::Protocol("message exceeds 256 KiB".into()));
            }
            let mut data = vec![0; size as usize];
            stream.read_exact(&mut data).await?;
            return Ok(Bytes::from(data));
        }
    }
    Err(Error::Protocol("invalid message length".into()))
}

fn put_varint(buffer: &mut BytesMut, mut value: u64) {
    while value >= 0x80 {
        buffer.put_u8(value as u8 | 0x80);
        value >>= 7;
    }
    buffer.put_u8(value as u8);
}

/// URL-normalized host and explicit non-default port, including IPv6 brackets.
pub fn authority(url: &Url) -> String {
    let host = url.host_str().unwrap_or_default();
    match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    }
}
