use std::{
    io,
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll},
    time::Duration,
};

use async_trait::async_trait;
use bytes::{Bytes, BytesMut};
use futures_util::{
    SinkExt, StreamExt,
    stream::{SplitSink, SplitStream},
};
use rustls::{
    ClientConfig as TlsConfig, DigitallySignedStruct, SignatureScheme,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    pki_types::{CertificateDer, ServerName, UnixTime},
};
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::TcpStream,
    time::timeout,
};
use tokio_tungstenite::{
    Connector, MaybeTlsStream, WebSocketStream, client_async_tls_with_config,
    tungstenite::{
        self, Message, client::IntoClientRequest, http::header::SEC_WEBSOCKET_PROTOCOL,
        protocol::WebSocketConfig,
    },
};
use url::Url;
use wtransport::{
    ClientConfig, Connection, Endpoint, VarInt,
    endpoint::endpoint_side::Client,
    error::{ConnectionError, SendDatagramError, StreamWriteError},
    quinn,
    stream::{RecvStream, SendStream as QuicSendStream},
    tls::Sha256Digest,
};

use crate::{
    Backend, DialMode, DialOptions, Dialed, Error, MAX_RELAY_MESSAGE_SIZE, RELAY_SUBPROTOCOL,
    ReceiveStream, ReceiveStreamIo, RelaySocket, SendStream, SendStreamIo, ServerInfo, Session,
    StreamError, Transport, authority, info_url, parse_server_info,
};

const MAX_INFO_SIZE: usize = 1 << 20;

pub async fn dial(address: &str, options: &DialOptions) -> Result<Dialed, Error> {
    let info_url = info_url(address)?;
    let info = timeout(
        options.timeout,
        discover(&info_url, &options.pinned_cert_sha256),
    )
    .await
    .map_err(|_| Error::Timeout)??;
    let quic = || timeout(options.timeout, dial_quic(&info));
    let relay = |url| {
        let pins: &[[u8; 32]] = if same_authority(&info_url, url) {
            &options.pinned_cert_sha256
        } else {
            &[]
        };
        timeout(options.timeout, dial_relay(url, pins))
    };

    let (session, fallback_reason) = match (options.mode, info.relay_url.as_ref()) {
        (DialMode::WebTransport, _) | (DialMode::Auto, None) => {
            (quic().await.map_err(|_| Error::Timeout)??, None)
        }
        (DialMode::Relay, None) => return Err(Error::NoRelay),
        (DialMode::Relay, Some(url)) => (
            relay(url).await.map_err(|_| Error::Timeout)??,
            Some("The relay was forced (ConnectOptions.transport).".into()),
        ),
        (DialMode::Auto, Some(url)) => {
            race(
                quic(),
                || relay(url),
                options.relay_delay,
                &info.webtransport_url,
            )
            .await?
        }
    };
    Ok(Dialed {
        session,
        info,
        fallback_reason,
    })
}

type Attempt = Result<Result<Session, Error>, tokio::time::error::Elapsed>;

fn attempt(outcome: Attempt) -> Result<Session, Error> {
    outcome.unwrap_or(Err(Error::Timeout))
}

async fn race<R, F>(
    quic: impl Future<Output = Attempt>,
    relay: R,
    relay_delay: Duration,
    url: &Url,
) -> Result<(Session, Option<String>), Error>
where
    R: FnOnce() -> F,
    F: Future<Output = Attempt>,
{
    tokio::pin!(quic);
    let reason = tokio::select! {
        biased;
        result = &mut quic => match attempt(result) {
            Ok(session) => return Ok((session, None)),
            Err(error) => return match attempt(relay().await) {
                Ok(session) => Ok((session, Some(format!("WebTransport ({url}) failed: {error}")))),
                Err(relay) => Err(Error::Dial { webtransport: Box::new(error), relay: Box::new(relay) }),
            },
        },
        _ = tokio::time::sleep(relay_delay) => {
            format!("WebTransport ({url}) was not ready after {:.1} s.", relay_delay.as_secs_f64())
        },
    };
    let relay = relay();
    tokio::pin!(relay);
    tokio::select! {
        biased;
        result = &mut quic => match attempt(result) {
            Ok(session) => Ok((session, None)),
            Err(error) => match attempt(relay.await) {
                Ok(session) => Ok((session, Some(format!("WebTransport ({url}) failed: {error}")))),
                Err(relay) => Err(Error::Dial { webtransport: Box::new(error), relay: Box::new(relay) }),
            },
        },
        result = &mut relay => match attempt(result) {
            Ok(session) => Ok((session, Some(reason))),
            Err(relay) => match attempt(quic.await) {
                Ok(session) => Ok((session, None)),
                Err(error) => Err(Error::Dial { webtransport: Box::new(error), relay: Box::new(relay) }),
            },
        },
    }
}

fn same_authority(base: &Url, relay: &Url) -> bool {
    base.host() == relay.host() && base.port_or_known_default() == relay.port_or_known_default()
}

async fn discover(url: &Url, pins: &[[u8; 32]]) -> Result<ServerInfo, Error> {
    let (tls, verifier) = https_tls(pins)?;
    let client = reqwest::Client::builder()
        .use_preconfigured_tls(tls)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(connection)?;
    let mut response = client
        .get(url.clone())
        .header(reqwest::header::CACHE_CONTROL, "no-store")
        .send()
        .await
        .map_err(|error| verifier.failure().unwrap_or_else(|| connection(error)))?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(Error::HttpStatus(response.status().as_u16()));
    }
    if response
        .content_length()
        .is_some_and(|size| size > MAX_INFO_SIZE as u64)
    {
        return Err(Error::InvalidInfo("connection info exceeds 1 MiB".into()));
    }
    let mut data = BytesMut::new();
    while let Some(chunk) = response.chunk().await.map_err(connection)? {
        if data.len() + chunk.len() > MAX_INFO_SIZE {
            return Err(Error::InvalidInfo("connection info exceeds 1 MiB".into()));
        }
        data.extend_from_slice(&chunk);
    }
    parse_server_info(&data, url)
}

async fn dial_quic(info: &ServerInfo) -> Result<Session, Error> {
    let builder = ClientConfig::builder().with_bind_default();
    let builder = if info.cert_hashes.is_empty() {
        builder.with_native_certs()
    } else {
        builder
            .with_server_certificate_hashes(info.cert_hashes.iter().copied().map(Sha256Digest::new))
    };
    let config = builder
        .keep_alive_interval(Some(Duration::from_secs(10)))
        .max_idle_timeout(Some(Duration::from_secs(30)))
        .map_err(connection)?
        .build();
    let endpoint = Endpoint::client(config)?;
    let connected = endpoint
        .connect(info.webtransport_url.as_str())
        .await
        .map_err(connection)?;
    Ok(Session::new(
        authority(&info.webtransport_url),
        Transport::WebTransport,
        WebTransport {
            connected,
            _endpoint: endpoint,
        },
    ))
}

async fn dial_relay(url: &Url, pins: &[[u8; 32]]) -> Result<Session, Error> {
    let (tls, verifier) = https_tls(pins)?;
    let mut request = url.as_str().into_client_request().map_err(connection)?;
    request
        .headers_mut()
        .insert(SEC_WEBSOCKET_PROTOCOL, RELAY_SUBPROTOCOL.parse().unwrap());
    let config = WebSocketConfig::default()
        .write_buffer_size(0)
        .max_write_buffer_size(MAX_RELAY_MESSAGE_SIZE * 2)
        .max_message_size(Some(MAX_RELAY_MESSAGE_SIZE))
        .max_frame_size(Some(MAX_RELAY_MESSAGE_SIZE));
    let host = url
        .host_str()
        .ok_or_else(|| Error::InvalidAddress(url.to_string()))?;
    let host = host
        .strip_prefix('[')
        .and_then(|ip| ip.strip_suffix(']'))
        .unwrap_or(host);
    let tcp = TcpStream::connect((host, url.port_or_known_default().unwrap_or(443))).await?;
    tcp.set_nodelay(true)?;
    limit_unsent_bytes(&tcp);
    let (stream, response) = client_async_tls_with_config(
        request,
        tcp,
        Some(config),
        Some(Connector::Rustls(Arc::new(tls))),
    )
    .await
    .map_err(|error| {
        verifier.failure().unwrap_or_else(|| match error {
            tungstenite::Error::Http(response) => Error::HttpStatus(response.status().as_u16()),
            _ => connection(error),
        })
    })?;
    if response
        .headers()
        .get(SEC_WEBSOCKET_PROTOCOL)
        .and_then(|value| value.to_str().ok())
        != Some(RELAY_SUBPROTOCOL)
    {
        return Err(Error::Protocol(
            "the server did not negotiate neo.v1".into(),
        ));
    }
    let (writer, reader) = stream.split();
    Ok(Session::over_relay(
        authority(url),
        NativeSocket {
            writer: tokio::sync::Mutex::new(writer),
            reader: tokio::sync::Mutex::new(reader),
        },
    ))
}

#[cfg(any(target_os = "macos", target_os = "linux", target_os = "android"))]
fn limit_unsent_bytes(stream: &TcpStream) {
    use std::os::fd::AsRawFd;

    #[cfg(target_os = "macos")]
    const TCP_NOTSENT_LOWAT: libc::c_int = 0x201;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    const TCP_NOTSENT_LOWAT: libc::c_int = libc::TCP_NOTSENT_LOWAT;
    let low_watermark: libc::c_int = 32 << 10;
    // The socket remains open and the kernel copies the initialized integer during this call.
    unsafe {
        libc::setsockopt(
            stream.as_raw_fd(),
            libc::IPPROTO_TCP,
            TCP_NOTSENT_LOWAT,
            std::ptr::from_ref(&low_watermark).cast(),
            std::mem::size_of_val(&low_watermark) as libc::socklen_t,
        );
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "android")))]
fn limit_unsent_bytes(_: &TcpStream) {}

fn connection(error: impl std::fmt::Display) -> Error {
    Error::Connection(error.to_string())
}

fn webtransport_failure(error: ConnectionError) -> Error {
    match error {
        ConnectionError::ApplicationClosed(close) => {
            if let Ok(code) = u32::try_from(close.code().into_inner()) {
                Error::Closed {
                    code,
                    reason: String::from_utf8_lossy(close.reason()).into_owned(),
                }
            } else {
                connection(close)
            }
        }
        ConnectionError::TimedOut => Error::Timeout,
        _ => connection(error),
    }
}

struct WebTransport {
    connected: Connection,
    _endpoint: Endpoint<Client>,
}

struct WebTransportWriter(QuicSendStream);
struct WebTransportReader(RecvStream);

// WebTransport application stream codes occupy an HTTP/3 range with grease
// values skipped every 31 codes.
const FIRST_STREAM_ERROR: u64 = 0x52e4_a40f_a8db;

fn http3_stream_code(code: u32) -> VarInt {
    let code = u64::from(code);
    VarInt::try_from_u64(FIRST_STREAM_ERROR + code + code / 30).unwrap()
}

fn application_stream_code(code: u64) -> Option<u32> {
    let offset = code.checked_sub(FIRST_STREAM_ERROR)?;
    if offset % 31 == 30 {
        return None;
    }
    u32::try_from(offset - offset / 31).ok()
}

fn translate_write_error(error: io::Error) -> io::Error {
    let Some(quinn::WriteError::Stopped(code)) = error
        .get_ref()
        .and_then(|error| error.downcast_ref::<quinn::WriteError>())
    else {
        return error;
    };
    application_stream_code(code.into_inner())
        .map_or(error, |code| StreamError::Stopped(code).into())
}

impl AsyncWrite for WebTransportWriter {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        data: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.0)
            .poll_write(cx, data)
            .map_err(translate_write_error)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0)
            .poll_shutdown(cx)
            .map_err(translate_write_error)
    }
}

#[async_trait]
impl SendStreamIo for WebTransportWriter {
    fn reset(&mut self, code: u32) {
        let _ = self.0.reset(http3_stream_code(code));
    }

    async fn stopped(&mut self) -> io::Result<()> {
        match self.0.stopped().await {
            StreamWriteError::Closed => Ok(()),
            StreamWriteError::Stopped(code) => match application_stream_code(code.into_inner()) {
                Some(code) => Err(StreamError::Stopped(code).into()),
                None => Err(io::Error::new(
                    io::ErrorKind::ConnectionReset,
                    StreamWriteError::Stopped(code),
                )),
            },
            err => Err(io::Error::new(io::ErrorKind::NotConnected, err)),
        }
    }
}

impl AsyncRead for WebTransportReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        output: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0)
            .poll_read(cx, output)
            .map_err(|error| {
                let Some(quinn::ReadError::Reset(code)) = error
                    .get_ref()
                    .and_then(|error| error.downcast_ref::<quinn::ReadError>())
                else {
                    return error;
                };
                application_stream_code(code.into_inner())
                    .map_or(error, |code| StreamError::Reset(code).into())
            })
    }
}

impl ReceiveStreamIo for WebTransportReader {
    fn stop(self: Box<Self>, code: u32) {
        self.0.stop(http3_stream_code(code));
    }
}

#[async_trait]
impl Backend for WebTransport {
    async fn open_bi(&self) -> Result<(SendStream, ReceiveStream), Error> {
        let (write, read) = self
            .connected
            .open_bi()
            .await
            .map_err(webtransport_failure)?
            .await
            .map_err(connection)?;
        Ok((
            Box::new(WebTransportWriter(write)),
            Box::new(WebTransportReader(read)),
        ))
    }

    async fn open_uni(&self) -> Result<SendStream, Error> {
        let stream = self
            .connected
            .open_uni()
            .await
            .map_err(webtransport_failure)?
            .await
            .map_err(connection)?;
        Ok(Box::new(WebTransportWriter(stream)))
    }

    async fn accept_uni(&self) -> Result<ReceiveStream, Error> {
        let read = self
            .connected
            .accept_uni()
            .await
            .map_err(webtransport_failure)?;
        Ok(Box::new(WebTransportReader(read)))
    }

    fn send_datagram(&self, payload: Bytes) -> Result<(), Error> {
        self.connected
            .send_datagram(&payload)
            .map_err(|error| match error {
                SendDatagramError::TooLarge => Error::DatagramTooLarge {
                    size: payload.len(),
                    maximum: self.connected.max_datagram_size().unwrap_or(0),
                },
                _ => connection(error),
            })
    }

    async fn receive_datagram(&self) -> Result<Bytes, Error> {
        self.connected
            .receive_datagram()
            .await
            .map(|packet| packet.payload())
            .map_err(webtransport_failure)
    }

    async fn closed(&self) -> Error {
        // Waiting on the WebTransport driver preserves the close capsule code.
        // Neo permits the server to open only unidirectional streams.
        match self.connected.accept_bi().await {
            Err(error) => webtransport_failure(error),
            Ok(_) => {
                self.close(1, "server opened a bidirectional stream");
                Error::Protocol("server opened a bidirectional stream".into())
            }
        }
    }

    fn close(&self, code: u32, reason: &str) {
        self.connected
            .close(VarInt::from_u32(code), reason.as_bytes());
    }
}

type WebSocket = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct NativeSocket {
    writer: tokio::sync::Mutex<SplitSink<WebSocket, Message>>,
    reader: tokio::sync::Mutex<SplitStream<WebSocket>>,
}

#[async_trait]
impl RelaySocket for NativeSocket {
    async fn send(&self, message: Bytes) -> Result<(), Error> {
        self.writer
            .lock()
            .await
            .send(Message::Binary(message))
            .await
            .map_err(connection)
    }

    async fn receive(&self) -> Result<Bytes, Error> {
        let mut reader = self.reader.lock().await;
        while let Some(message) = reader.next().await {
            match message.map_err(connection)? {
                Message::Binary(payload) => return Ok(payload),
                Message::Text(_) => {
                    return Err(Error::Protocol("relay sent a text message".into()));
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        Err(Error::Connection("WebSocket closed".into()))
    }

    async fn close(&self) {
        let _ = self.writer.lock().await.close().await;
    }
}

#[derive(Debug)]
struct RejectedCertificate {
    der: Bytes,
    sha256: [u8; 32],
    reason: String,
}

#[derive(Debug)]
struct HttpsVerifier {
    platform: rustls_platform_verifier::Verifier,
    pins: Vec<[u8; 32]>,
    rejected: Mutex<Option<RejectedCertificate>>,
}

fn https_tls(pins: &[[u8; 32]]) -> Result<(TlsConfig, Arc<HttpsVerifier>), Error> {
    // Use the same provider as the WebTransport dependency.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let verifier = Arc::new(HttpsVerifier {
        platform: rustls_platform_verifier::Verifier::new(provider.clone()).map_err(connection)?,
        pins: pins.to_vec(),
        rejected: Mutex::new(None),
    });
    let config = TlsConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(connection)?
        .dangerous()
        .with_custom_certificate_verifier(verifier.clone())
        .with_no_client_auth();
    Ok((config, verifier))
}

impl HttpsVerifier {
    fn failure(&self) -> Option<Error> {
        let rejected = self.rejected.lock().unwrap().take()?;
        Some(Error::UntrustedCertificate {
            der: rejected.der,
            sha256: rejected.sha256,
            reason: rejected.reason,
            pin_mismatch: !self.pins.is_empty(),
        })
    }
}

impl ServerCertVerifier for HttpsVerifier {
    fn verify_server_cert(
        &self,
        leaf: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let result = self
            .platform
            .verify_server_cert(leaf, chain, server_name, ocsp, now);
        if let Err(error) = &result {
            let sha256: [u8; 32] = Sha256::digest(leaf.as_ref()).into();
            if self.pins.contains(&sha256) {
                return Ok(ServerCertVerified::assertion());
            }
            *self.rejected.lock().unwrap() = Some(RejectedCertificate {
                der: Bytes::copy_from_slice(leaf.as_ref()),
                sha256,
                reason: error.to_string(),
            });
        }
        result
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.platform
            .verify_tls12_signature(message, certificate, signature)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.platform
            .verify_tls13_signature(message, certificate, signature)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.platform.supported_verify_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use wtransport::{Identity, ServerConfig, error::StreamReadError};

    #[tokio::test]
    async fn preserves_webtransport_application_stream_codes() {
        timeout(Duration::from_secs(5), async {
            let identity = Identity::self_signed(["127.0.0.1"]).unwrap();
            let cert = identity.certificate_chain().as_slice()[0].hash();
            let server = Endpoint::server(
                ServerConfig::builder()
                    .with_bind_address("127.0.0.1:0".parse().unwrap())
                    .with_identity(identity)
                    .build(),
            )
            .unwrap();
            let endpoint = Endpoint::client(
                ClientConfig::builder()
                    .with_bind_default()
                    .with_server_certificate_hashes([cert])
                    .build(),
            )
            .unwrap();
            let url = format!("https://{}", server.local_addr().unwrap());
            let (connection, peer) = tokio::join!(endpoint.connect(url), async {
                server.accept().await.await.unwrap().accept().await.unwrap()
            });
            let client = Session::new(
                "127.0.0.1".into(),
                Transport::WebTransport,
                WebTransport {
                    connected: connection.unwrap(),
                    _endpoint: endpoint,
                },
            );
            let mut writer = client.open_uni(5).await.unwrap();
            let mut recv = peer.accept_uni().await.unwrap();
            assert_eq!(recv.read_u8().await.unwrap(), 5);
            recv.stop(VarInt::try_from_u64(0x52e4_a40f_a8ef).unwrap());
            let stopped = writer.stopped().await.unwrap_err();
            let write_error = writer.write_u8(1).await.unwrap_err();
            for error in [stopped, write_error] {
                assert_eq!(
                    error.get_ref().unwrap().downcast_ref::<StreamError>(),
                    Some(&StreamError::Stopped(0x14))
                );
            }

            let mut send = peer.open_uni().await.unwrap().await.unwrap();
            send.write_u8(0x15).await.unwrap();
            let (kind, mut reader) = client.accept_uni().await.unwrap();
            assert_eq!(kind, 0x15);
            let superseded = VarInt::try_from_u64(0x52e4_a40f_a8ec).unwrap();
            send.reset(superseded).unwrap();
            let error = reader.read_u8().await.unwrap_err();
            assert_eq!(
                error.get_ref().unwrap().downcast_ref::<StreamError>(),
                Some(&StreamError::Reset(0x11))
            );

            let mut writer = client.open_uni(5).await.unwrap();
            let mut recv = peer.accept_uni().await.unwrap();
            assert_eq!(recv.read_u8().await.unwrap(), 5);
            writer.reset(0x11);
            assert_eq!(
                recv.read(&mut [0]).await.unwrap_err(),
                StreamReadError::Reset(superseded)
            );

            let mut send = peer.open_uni().await.unwrap().await.unwrap();
            send.write_u8(0x15).await.unwrap();
            let (kind, reader) = client.accept_uni().await.unwrap();
            assert_eq!(kind, 0x15);
            reader.stop(0x12);
            assert_eq!(
                send.stopped().await,
                StreamWriteError::Stopped(VarInt::try_from_u64(0x52e4_a40f_a8ed).unwrap())
            );
        })
        .await
        .unwrap();
    }
}
