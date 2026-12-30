//! The classic Mumble gateway (Go: `bridge/gateway.go`): what a classic
//! Mumble client connects to, a TLS listener for the control channel and
//! one UDP socket for voice on the same port (64738 by default, as murmur).
//! Each TLS connection becomes a [`Conn`], which runs a neo session for the
//! classic user through an in-process pipe, translating both ways; the UDP
//! socket ([`UdpServer`]) is shared by every connection, as murmur's is.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use rustls::client::danger::HandshakeSignatureValid;
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, UnixTime};
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use rustls::{DigitallySignedStruct, DistinguishedName, SignatureScheme};
use tokio::sync::Notify;

use super::conn::{Conn, TLS_TIMEOUT};
use super::udp::{PingInfo, UdpServer, canonical};
use super::wire::Version;
use crate::session::Manager;

pub type Log = Arc<dyn Fn(&str) + Send + Sync>;

/// The Mumble version the gateway announces: a 1.5 version, so that 1.5
/// clients use the protobuf UDP format; older clients keep the legacy
/// format by their own version ([`super::wire::format_for`]).
pub const SERVER_VERSION: Version = Version::new(1, 5, 735);

/// New TLS connections per client IP, as the neo transport limits CONNECTs.
pub const DEFAULT_CONNECT_RATE: f64 = 2.0;
pub const DEFAULT_CONNECT_BURST: u32 = 10;
/// Connections that have not finished the handshake (TLS, Authenticate,
/// the neo join).
pub const DEFAULT_MAX_UNAUTHENTICATED: usize = 100;
/// The authority of the neo sessions when the server has no public name.
pub const DEFAULT_AUTHORITY: &str = "mumble-classic.invalid";
/// How long [`Gateway::serve_until`] waits for the connections to end once
/// stopped.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(10);

/// Maps classic certificates to neo identity keys (the store implements
/// it): the key stored for `cert_hash`, or `fresh` (PKCS#8 DER), stored for
/// it now, if there was none.
pub trait IdentityStore: Send + Sync {
    fn classic_identity(&self, cert_hash: &str, fresh: &[u8]) -> Result<Vec<u8>, String>;
}

impl IdentityStore for crate::store::Store {
    fn classic_identity(&self, cert_hash: &str, fresh: &[u8]) -> Result<Vec<u8>, String> {
        crate::store::Store::classic_identity(self, cert_hash, fresh).map_err(|e| e.to_string())
    }
}

/// Configures a [`Gateway`].
pub struct Options {
    /// Serves the neo sessions.
    pub manager: Arc<Manager>,
    /// Stores the neo keys of classic certificates (`None`: every client is
    /// a guest with a fresh key).
    pub identities: Option<Arc<dyn IdentityStore>>,
    /// The server's TCP certificate source (the one the HTTPS listener
    /// uses: never the rotating QUIC certificate, which a Mumble client
    /// would have to accept anew every few days), or the
    /// `-mumble-classic-tls-cert` files.
    pub certs: Arc<dyn crate::certs::Source>,
    /// With an ACME source: the certificate served to a client that sends
    /// no SNI (a Mumble client connecting to an IP address) is the one of
    /// `default_server_name`.
    pub acme: Option<Arc<crate::acme::Acme>>,
    pub default_server_name: String,
    /// What the neo sessions report as their `:authority` (and sign in the
    /// handshake transcript).
    pub authority: String,
    /// The server's version string (Mumble's "release").
    pub version: String,
    /// For server-browser pings.
    pub ping: PingInfo,
    pub connect_rate: f64,
    pub connect_burst: u32,
    pub max_unauthenticated: usize,
    pub log: Log,
    /// A test hook that sees each control message a joined classic client
    /// sent, before it is translated. `None` (no cost) except in tests,
    /// which use it to make a connection's own task panic.
    pub message_hook: Option<MessageHook>,
}

/// The type of [`Options::message_hook`].
pub type MessageHook = Arc<dyn Fn(&super::wire::Message) + Send + Sync>;

impl Options {
    pub fn new(manager: Arc<Manager>, certs: Arc<dyn crate::certs::Source>) -> Options {
        Options {
            manager,
            identities: None,
            certs,
            acme: None,
            default_server_name: String::new(),
            authority: DEFAULT_AUTHORITY.to_string(),
            version: String::new(),
            ping: PingInfo {
                users: None,
                max_users: 0,
                max_bandwidth: 0,
                limits: None,
            },
            connect_rate: DEFAULT_CONNECT_RATE,
            connect_burst: DEFAULT_CONNECT_BURST,
            max_unauthenticated: DEFAULT_MAX_UNAUTHENTICATED,
            log: Arc::new(|_| {}),
            message_hook: None,
        }
    }
}

/// Serves classic Mumble clients.
pub struct Gateway {
    pub(crate) opts: Options,
    tls: Arc<rustls::ServerConfig>,
    limiter: crate::origin::IpLimiter,
    unauth: AtomicUsize,
    udp: OnceLock<Arc<UdpServer>>,
    conns: Mutex<HashMap<u64, Arc<Conn>>>,
    drained: Notify,
    next_id: AtomicU64,
    closed: AtomicBool,
}

impl Gateway {
    pub fn new(mut opts: Options) -> Result<Arc<Gateway>, String> {
        if opts.connect_rate <= 0.0 {
            opts.connect_rate = DEFAULT_CONNECT_RATE;
        }
        if opts.connect_burst == 0 {
            opts.connect_burst = DEFAULT_CONNECT_BURST;
        }
        if opts.max_unauthenticated == 0 {
            opts.max_unauthenticated = DEFAULT_MAX_UNAUTHENTICATED;
        }
        if opts.authority.is_empty() {
            opts.authority = DEFAULT_AUTHORITY.to_string();
        }
        let tls = tls_config(Arc::new(DefaultName {
            certs: opts.certs.clone(),
            acme: opts.acme.clone(),
            name: opts.default_server_name.clone(),
        }))?;
        Ok(Arc::new(Gateway {
            limiter: crate::origin::IpLimiter::new(opts.connect_rate, opts.connect_burst),
            opts,
            tls: Arc::new(tls),
            unauth: AtomicUsize::new(0),
            udp: OnceLock::new(),
            conns: Mutex::new(HashMap::new()),
            drained: Notify::new(),
            next_id: AtomicU64::new(1),
            closed: AtomicBool::new(false),
        }))
    }

    /// The number of classic connections (handshake included).
    pub fn connections(&self) -> usize {
        self.conns.lock().unwrap().len()
    }

    /// Accepts classic connections on `ln` and voice on `udp`, on a runtime
    /// of its own, until `stop` is notified; then disconnects every classic
    /// client (their neo sessions end with them) and waits for them, at
    /// most 10 s.
    pub fn serve_until(
        self: &Arc<Self>,
        ln: std::net::TcpListener,
        udp: std::net::UdpSocket,
        stop: Arc<Notify>,
    ) -> Result<(), String> {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("neo-classic")
            .enable_all()
            .build()
            .map_err(|e| e.to_string())?;
        let g = self.clone();
        let res = rt.block_on(async move {
            ln.set_nonblocking(true).map_err(|e| e.to_string())?;
            udp.set_nonblocking(true).map_err(|e| e.to_string())?;
            let ln = tokio::net::TcpListener::from_std(ln).map_err(|e| e.to_string())?;
            let udp = tokio::net::UdpSocket::from_std(udp).map_err(|e| e.to_string())?;
            g.serve(ln, udp, stop).await
        });
        rt.shutdown_timeout(Duration::from_secs(1));
        res
    }

    /// [`serve_until`](Self::serve_until) on the caller's runtime.
    pub async fn serve(
        self: &Arc<Self>,
        ln: tokio::net::TcpListener,
        udp: tokio::net::UdpSocket,
        stop: Arc<Notify>,
    ) -> Result<(), String> {
        let u = UdpServer::new(udp, self.opts.ping.clone());
        let _ = self.udp.set(u.clone());
        tokio::spawn(u.clone().serve());
        // The first Normaliser in a process sets libopus up: do it now
        // rather than in the first classic speaker's first packet.
        tokio::task::spawn_blocking(|| {
            let _ = crate::opusnorm::Normaliser::new(0);
        });
        let result = loop {
            if self.closed.load(Ordering::SeqCst) {
                break Ok(());
            }
            let got = tokio::select! {
                a = ln.accept() => a,
                () = stop.notified() => break Ok(()),
            };
            let (tcp, peer) = match got {
                Ok(x) => x,
                Err(e) => {
                    // EMFILE and the like: wait, as Go's server does.
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::ConnectionAborted
                            | std::io::ErrorKind::ConnectionReset
                            | std::io::ErrorKind::Interrupted
                    ) {
                        continue;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                    continue;
                }
            };
            let remote = canonical(peer);
            if !self.limiter.allow(remote.ip(), Instant::now()) {
                (self.opts.log)(&format!(
                    "{}connection rate limited component=mumble-classic remote={remote}",
                    crate::slog::DEBUG
                ));
                continue;
            }
            if self.unauth.fetch_add(1, Ordering::SeqCst) + 1 > self.opts.max_unauthenticated {
                self.unauth.fetch_sub(1, Ordering::SeqCst);
                (self.opts.log)(&format!(
                    "{}too many classic connections in the handshake; refusing component=mumble-classic remote={remote}",
                    crate::slog::WARN
                ));
                continue;
            }
            let _ = tcp.set_nodelay(true);
            let g = self.clone();
            tokio::spawn(async move { g.serve_tcp(tcp, remote).await });
        };
        self.shutdown();
        u.close();
        let wait = async {
            loop {
                let n = self.drained.notified();
                if self.connections() == 0 {
                    return;
                }
                n.await;
            }
        };
        let _ = tokio::time::timeout(SHUTDOWN_TIMEOUT, wait).await;
        result
    }

    /// Stops accepting and disconnects every classic client.
    pub fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let conns: Vec<_> = self.conns.lock().unwrap().values().cloned().collect();
        for c in conns {
            c.close("server shutting down");
        }
    }

    fn track(&self, c: &Arc<Conn>) -> bool {
        let mut m = self.conns.lock().unwrap();
        if self.closed.load(Ordering::SeqCst) {
            return false;
        }
        m.insert(c.id, c.clone());
        true
    }

    fn untrack(&self, c: &Conn) {
        let empty = {
            let mut m = self.conns.lock().unwrap();
            m.remove(&c.id);
            m.is_empty()
        };
        if empty {
            self.drained.notify_waiters();
        }
    }

    /// The handshake of `c` ended (admitted or not): it no longer counts
    /// against the cap on unauthenticated connections.
    pub(crate) fn authenticated(&self, _c: &Conn, _ok: bool) {
        self.unauth.fetch_sub(1, Ordering::SeqCst);
    }

    async fn serve_tcp(self: Arc<Self>, tcp: tokio::net::TcpStream, remote: SocketAddr) {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (c, out_rx) = Conn::new(id, remote, self.udp.get().cloned(), self.opts.log.clone());
        if !self.track(&c) {
            self.unauth.fetch_sub(1, Ordering::SeqCst);
            return;
        }
        let _tracked = Tracked {
            g: &self,
            c: c.clone(),
        };
        let acceptor = tokio_rustls::TlsAcceptor::from(self.tls.clone());
        let tls = tokio::select! {
            t = tokio::time::timeout(TLS_TIMEOUT, acceptor.accept(tcp)) => t,
            () = c.wait_closed() => {
                self.unauth.fetch_sub(1, Ordering::SeqCst);
                return;
            }
        };
        let tls = match tls {
            Ok(Ok(tls)) => tls,
            failed => {
                // Go's handshake() includes the TLS one: a failure is
                // logged at debug level.
                let err = match failed {
                    Ok(Err(e)) => format!("tls: {e}"),
                    _ => "tls: handshake timeout".to_string(),
                };
                (self.opts.log)(&format!(
                    "{}classic handshake failed component=mumble-classic remote={remote} err={err:?}",
                    crate::slog::DEBUG
                ));
                self.unauth.fetch_sub(1, Ordering::SeqCst);
                return;
            }
        };
        let cert = tls
            .get_ref()
            .1
            .peer_certificates()
            .and_then(|certs| certs.first())
            .map(|leaf| leaf.as_ref().to_vec());
        c.serve(&self, tls, cert, out_rx).await;
    }
}

/// A tracked connection, closed and untracked however its task ends: at
/// the end of `serve`, or by a panic in the connection's own code (Go: the
/// deferred cleanup of `serveConn`). Closing it closes its neo session's
/// pipe, so the session layer removes its user at once and tells the
/// others, instead of keeping it listed.
struct Tracked<'a> {
    g: &'a Gateway,
    c: Arc<Conn>,
}

impl Drop for Tracked<'_> {
    fn drop(&mut self) {
        self.c.close(if std::thread::panicking() {
            "internal error"
        } else {
            ""
        });
        self.g.untrack(&self.c);
    }
}

/// A certificate resolver that serves the default name's ACME certificate
/// to a client that sent no SNI (Go fills in `ClientHelloInfo.ServerName`;
/// a rustls `ClientHello` cannot be changed).
struct DefaultName {
    certs: Arc<dyn crate::certs::Source>,
    acme: Option<Arc<crate::acme::Acme>>,
    name: String,
}

impl std::fmt::Debug for DefaultName {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "DefaultName({:?})", self.name)
    }
}

impl ResolvesServerCert for DefaultName {
    fn resolve(&self, hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        if hello.server_name().is_none()
            && !self.name.is_empty()
            && let Some(a) = &self.acme
        {
            return a.certificate_for(&self.name);
        }
        self.certs.resolve(hello)
    }
}

#[allow(deprecated)]
fn provider() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

/// The gateway's TLS: 1.2 and 1.3 (Go `MinVersion: tls.VersionTLS12`), no
/// ALPN, and a client certificate asked for but not required. Mumble's
/// identity is a client certificate, nearly always self-signed: nothing is
/// verified but the handshake signature (the hash is the identity, as in
/// murmur), and a client without one is admitted as a guest (Go:
/// `tls.RequestClientCert`).
pub fn tls_config(certs: Arc<dyn ResolvesServerCert>) -> Result<rustls::ServerConfig, String> {
    let p = provider();
    let cfg = rustls::ServerConfig::builder_with_provider(p.clone())
        .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
        .map_err(|e| e.to_string())?
        .with_client_cert_verifier(Arc::new(AnyClientCert(p)))
        .with_cert_resolver(certs);
    Ok(cfg)
}

/// Accepts any client certificate (or none).
#[derive(Debug)]
struct AnyClientCert(Arc<CryptoProvider>);

impl ClientCertVerifier for AnyClientCert {
    fn offer_client_auth(&self) -> bool {
        true
    }

    fn client_auth_mandatory(&self) -> bool {
        false
    }

    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _now: UnixTime,
    ) -> Result<ClientCertVerified, rustls::Error> {
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

/// Binds TCP and UDP on the same port (Go: `listenBoth`). With port 0 it
/// retries until the kernel's TCP pick is also free for UDP.
pub fn listen_both(
    flag: &str,
    addr: &str,
) -> Result<(std::net::TcpListener, std::net::UdpSocket), String> {
    let (host, port) = addr
        .rsplit_once(':')
        .ok_or_else(|| format!("{flag} {addr:?}: missing port in address"))?;
    // Every interface: IPv6 and IPv4 on each socket, as Go's listenBoth.
    if let Some(want) = crate::server::wildcard_port(addr) {
        let mut attempt = 0;
        loop {
            let ln = crate::server::bind_any(want, socket2::Type::STREAM)
                .map_err(|e| format!("listen tcp {addr}: {e}"))?;
            let p = ln
                .local_addr()
                .ok()
                .and_then(|a| a.as_socket())
                .map(|a| a.port())
                .ok_or("listen tcp: no local address")?;
            match crate::server::bind_any(p, socket2::Type::DGRAM) {
                Ok(u) => return Ok((ln.into(), u.into())),
                Err(e) => {
                    drop(ln);
                    if want != 0 || attempt >= 20 {
                        return Err(format!("listen udp {addr}: {e}"));
                    }
                }
            }
            attempt += 1;
        }
    }
    let bind_host = host.trim_start_matches('[').trim_end_matches(']');
    let tcp_addr = if bind_host.contains(':') {
        format!("[{bind_host}]:{port}")
    } else {
        format!("{bind_host}:{port}")
    };
    let mut attempt = 0;
    loop {
        let ln = std::net::TcpListener::bind(&tcp_addr)
            .map_err(|e| format!("listen tcp {addr}: {e}"))?;
        let p = ln.local_addr().map_err(|e| e.to_string())?.port();
        let ua = if bind_host.contains(':') {
            format!("[{bind_host}]:{p}")
        } else {
            format!("{bind_host}:{p}")
        };
        match std::net::UdpSocket::bind(&ua) {
            Ok(u) => return Ok((ln, u)),
            Err(e) => {
                drop(ln);
                if port != "0" || attempt >= 20 {
                    return Err(format!("listen udp {ua}: {e}"));
                }
            }
        }
        attempt += 1;
    }
}
