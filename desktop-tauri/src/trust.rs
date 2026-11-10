//! Trust on first use for the chosen server's certificate, the same policy as
//! desktop/src/certs.ts:
//!
//!   - a certificate the platform verifies (ACME, a CA) is never asked about;
//!   - the first time a server presents one no authority vouches for, the app
//!     shows its SHA-256 fingerprint and asks; a yes pins it for the address;
//!   - later the pinned certificate is accepted silently, and a different one
//!     is refused with a loud warning (the picker shows it too) until the
//!     server is forgotten;
//!   - except the server's rotating QUIC certificate, which cannot be pinned:
//!     it is accepted when /api/v1/info, fetched over a connection that
//!     presents the pinned certificate, lists its hash (webtransport.certHashes).
//!
//! This file is the portable half: the policy, fingerprints, the questions,
//! and two rustls connections (the probe before a server opens, and the
//! pinned fetch of /api/v1/info). The web view's half, which answers the
//! engine's own certificate checks with this policy, is per platform
//! (trust_macos.rs).

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use sha2::{Digest, Sha256};

const TIMEOUT: Duration = Duration::from_secs(5);

/// SHA-256 of a DER certificate, as openssl and Electron print it (AA:BB:…).
pub fn fingerprint(der: &[u8]) -> String {
    Sha256::digest(der)
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}

/// The same digest in base64, the form /api/v1/info lists QUIC certificates in.
pub fn fingerprint_b64(fp: &str) -> Option<String> {
    let bytes = fp
        .split(':')
        .map(|h| u8::from_str_radix(h, 16).ok())
        .collect::<Option<Vec<u8>>>()?;
    (bytes.len() == 32).then(|| base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// What to do with one certificate the chosen server presents.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// The platform verified it: its own verdict stands, nothing is asked.
    Platform,
    /// It is the pinned one.
    Accept,
    /// Nothing is pinned yet: ask the user.
    Ask,
    /// Another certificate than the pinned one: accept it only if the server,
    /// reached with the pinned certificate, vouches for it (the QUIC one);
    /// otherwise refuse it.
    Vouch { pinned: String },
}

pub fn decide(ca_verified: bool, pinned: Option<&str>, fp: &str) -> Decision {
    if ca_verified {
        return Decision::Platform;
    }
    match pinned {
        Some(p) if p.eq_ignore_ascii_case(fp) => Decision::Accept,
        Some(p) => Decision::Vouch {
            pinned: p.to_owned(),
        },
        None => Decision::Ask,
    }
}

/// Whether a certificate is vouched for: its hash is among the QUIC certificate
/// hashes the server lists.
pub fn is_vouched(hashes: &[String], fp: &str) -> bool {
    fingerprint_b64(fp).is_some_and(|b64| hashes.contains(&b64))
}

/// The hostname of an address, without IPv6 brackets.
pub fn hostname_of(address: &str) -> Option<String> {
    let url = url::Url::parse(&format!("https://{address}")).ok()?;
    Some(
        url.host_str()?
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_owned(),
    )
}

fn port_of(address: &str) -> u16 {
    url::Url::parse(&format!("https://{address}"))
        .ok()
        .and_then(|u| u.port_or_known_default())
        .unwrap_or(443)
}

// --- What the policy needs from the app ---------------------------------------

/// The app, as the trust code sees it (walls.rs implements it).
pub trait Host: Send + Sync {
    /// The chosen server's address, or None while the picker shows.
    fn chosen(&self) -> Option<String>;
    fn pinned(&self, address: &str) -> Option<String>;
    fn pin(&self, address: &str, fp: &str);
    /// A pinned certificate changed: back to the picker with this message.
    fn refused(&self, address: &str, message: String);
    fn run_on_main(&self, f: Box<dyn FnOnce() + Send>);
}

static HOST: OnceLock<Box<dyn Host>> = OnceLock::new();

pub fn install_host(host: Box<dyn Host>) {
    let _ = HOST.set(host);
}

pub fn host() -> Option<&'static dyn Host> {
    HOST.get().map(|h| h.as_ref())
}

/// A line on stderr per trust event, for the logs and the tests that read them.
pub fn record(event: &str) {
    eprintln!("mumble-neo: trust {event}");
    // Test mode: the smoke suite's record too (testmode.rs).
    crate::testmode::record("trust", serde_json::json!({ "event": event }));
}

// --- The questions -----------------------------------------------------------

/// MUMBLE_NEO_DESKTOP_TOFU=yes|no answers the question instead of the user, and
/// silences the refusal dialog. Debug builds only (the Electron app's
/// testTofuAnswer): a release build always asks.
pub fn test_answer() -> Option<bool> {
    if !cfg!(debug_assertions) {
        return None;
    }
    match std::env::var("MUMBLE_NEO_DESKTOP_TOFU").ok()?.as_str() {
        "yes" => Some(true),
        "no" => Some(false),
        _ => None,
    }
}

/// Asks whether to trust `fp` for `address`, and pins it on a yes. Blocks; on
/// macOS it must run on the main thread.
pub fn ask_and_pin(address: &str, fp: &str, why: &str) -> bool {
    record(&format!(
        "ask address={address} fingerprint={fp} why={why:?}"
    ));
    let yes = test_answer().unwrap_or_else(|| {
        let trust = "Trust and connect";
        let answer = rfd::MessageDialog::new()
            .set_level(rfd::MessageLevel::Warning)
            .set_title("Unverified certificate")
            .set_description(format!(
                "{address} uses a certificate that no certificate authority vouches for.\n\n\
                 That is normal for a mumble-neo server with its own self-signed certificate. \
                 Its SHA-256 fingerprint is:\n\n{fp}\n\n\
                 If it matches the one the server's administrator gave you, trust it. The app \
                 remembers it for this server and refuses to connect if it ever changes. ({why})"
            ))
            .set_buttons(rfd::MessageButtons::OkCancelCustom(
                trust.into(),
                "Cancel".into(),
            ))
            .show();
        matches!(answer, rfd::MessageDialogResult::Ok)
            || answer == rfd::MessageDialogResult::Custom(trust.into())
    });
    record(&format!(
        "answer address={address} fingerprint={fp} trusted={yes}"
    ));
    if yes && let Some(host) = host() {
        host.pin(address, fp);
    }
    yes
}

/// The picker's message for a changed certificate.
pub fn refusal_message(address: &str, pinned: &str, seen: &str) -> String {
    format!(
        "{address} presented a different certificate from the one you trusted. Someone may be \
         intercepting the connection, or the server's certificate was replaced. Trusted: \
         {pinned}. Presented: {seen}. If the administrator confirms the new one, forget the \
         server here and connect again."
    )
}

/// The loud warning for a changed certificate, once per address and certificate per run.
pub fn warn_refused(address: &str, pinned: &str, seen: &str) {
    static WARNED: Mutex<Option<HashSet<String>>> = Mutex::new(None);
    let first = WARNED
        .lock()
        .unwrap()
        .get_or_insert_with(HashSet::new)
        .insert(format!("{address} {seen}"));
    if !first {
        return;
    }
    record(&format!(
        "refused address={address} pinned={pinned} seen={seen}"
    ));
    if test_answer().is_some() {
        return;
    }
    rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Error)
        .set_title("Certificate changed")
        .set_description(format!(
            "The certificate of {address} has changed. The app refused to connect.\n\n\
             Trusted fingerprint:\n{pinned}\n\nPresented now:\n{seen}\n\n\
             Someone may be intercepting the connection, or the server's certificate was \
             replaced. If the server's administrator confirms the new fingerprint, choose \
             \"Forget\" for this server in the server list and connect again."
        ))
        .set_buttons(rfd::MessageButtons::Ok)
        .show();
}

// --- The server's word on its QUIC certificate --------------------------------

/// Whether the server, reached with its pinned certificate, lists `fp` among
/// its QUIC certificate hashes. Positive answers are kept for the run (a
/// rotated certificate is a new fingerprint, so it is checked again). Blocks
/// on the network: not on the main thread.
pub fn vouched(address: &str, pinned: &str, fp: &str) -> bool {
    static VOUCHED: Mutex<Option<HashSet<String>>> = Mutex::new(None);
    let key = format!("{address} {fp}");
    if VOUCHED
        .lock()
        .unwrap()
        .get_or_insert_with(HashSet::new)
        .contains(&key)
    {
        return true;
    }
    let hashes = fetch_cert_hashes(address, pinned).unwrap_or_else(|err| {
        record(&format!("info-failed address={address} error={err:?}"));
        Vec::new()
    });
    let ok = is_vouched(&hashes, fp);
    record(&format!(
        "quic-cert address={address} fingerprint={fp} vouched={ok}"
    ));
    if ok {
        VOUCHED
            .lock()
            .unwrap()
            .get_or_insert_with(HashSet::new)
            .insert(key);
    }
    ok
}

/// /api/v1/info's webtransport.certHashes, over TLS that must present `pinned`.
pub fn fetch_cert_hashes(address: &str, pinned: &str) -> Result<Vec<String>, String> {
    let verifier = Arc::new(PinOnly {
        pinned: pinned.to_owned(),
        provider: provider(),
    });
    let mut tls = connect(address, verifier)?;
    let request = format!(
        "GET /api/v1/info HTTP/1.0\r\nHost: {address}\r\nAccept: application/json\r\n\
         User-Agent: mumble-neo-desktop\r\n\r\n"
    );
    tls.write_all(request.as_bytes())
        .map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match tls.read(&mut buf) {
            Ok(0) => break,
            Ok(n) if raw.len() < 1 << 16 => raw.extend_from_slice(&buf[..n]),
            Ok(_) => break,
            // A close without close_notify ends the body all the same.
            Err(_) if !raw.is_empty() => break,
            Err(e) => return Err(e.to_string()),
        }
    }
    parse_info_response(&raw)
}

fn parse_info_response(raw: &[u8]) -> Result<Vec<String>, String> {
    let text = String::from_utf8_lossy(raw);
    let (head, body) = text.split_once("\r\n\r\n").ok_or("no HTTP response")?;
    let status = head.lines().next().unwrap_or_default();
    if status.split_whitespace().nth(1) != Some("200") {
        return Err(format!("unexpected response: {status}"));
    }
    let json: serde_json::Value = serde_json::from_str(body).map_err(|e| e.to_string())?;
    Ok(json["webtransport"]["certHashes"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|h| h.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default())
}

// --- The probe ----------------------------------------------------------------

/// The page certificate a server presents, and whether the platform verifies it.
#[derive(Debug, Clone)]
pub struct Probe {
    pub fingerprint: String,
    pub ca_verified: bool,
    /// Why the platform did not verify it, when it did not.
    pub why: String,
}

/// Connects to `address` over TLS and captures its certificate, checked with
/// the platform's own verifier (Security.framework on macOS, the same that
/// WebKit uses). Blocks on the network, up to a few seconds.
pub fn probe(address: &str) -> Result<Probe, String> {
    let capture = Arc::new(Capture {
        inner: rustls_platform_verifier::Verifier::new(provider()).map_err(|e| e.to_string())?,
        seen: Mutex::new(None),
    });
    connect(address, capture.clone())?;
    let (der, verdict) = capture
        .seen
        .lock()
        .unwrap()
        .take()
        .ok_or("no certificate presented")?;
    Ok(Probe {
        fingerprint: fingerprint(&der),
        ca_verified: verdict.is_ok(),
        why: verdict.err().unwrap_or_default(),
    })
}

fn provider() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

/// A TLS connection to `address`, handshake done.
fn connect(
    address: &str,
    verifier: Arc<dyn ServerCertVerifier>,
) -> Result<rustls::StreamOwned<rustls::ClientConnection, TcpStream>, String> {
    let host = hostname_of(address).ok_or("not an address")?;
    let port = port_of(address);
    let name = ServerName::try_from(host.clone()).map_err(|e| e.to_string())?;
    let config = rustls::ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    let mut conn =
        rustls::ClientConnection::new(Arc::new(config), name).map_err(|e| e.to_string())?;
    let addrs = (host.as_str(), port)
        .to_socket_addrs()
        .map_err(|e| e.to_string())?;
    let mut last = String::from("no address");
    let mut tcp = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, TIMEOUT) {
            Ok(s) => {
                tcp = Some(s);
                break;
            }
            Err(e) => last = e.to_string(),
        }
    }
    let mut tcp = tcp.ok_or(last)?;
    tcp.set_read_timeout(Some(TIMEOUT)).ok();
    tcp.set_write_timeout(Some(TIMEOUT)).ok();
    while conn.is_handshaking() {
        conn.complete_io(&mut tcp).map_err(|e| e.to_string())?;
    }
    Ok(rustls::StreamOwned::new(conn, tcp))
}

type Seen = (Vec<u8>, Result<(), String>);

/// Records the leaf certificate and the platform's verdict, and lets the
/// handshake go on (the probe sends nothing over it).
#[derive(Debug)]
struct Capture {
    inner: rustls_platform_verifier::Verifier,
    /// The leaf certificate (DER) and the platform's verdict on it.
    seen: Mutex<Option<Seen>>,
}

impl ServerCertVerifier for Capture {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let verdict = self
            .inner
            .verify_server_cert(end_entity, intermediates, server_name, ocsp, now)
            .map(|_| ())
            .map_err(|e| e.to_string());
        *self.seen.lock().unwrap() = Some((end_entity.to_vec(), verdict));
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.inner.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }
}

/// Accepts exactly the pinned certificate: not the CA check (it is
/// self-signed), the pin is the check.
#[derive(Debug)]
struct PinOnly {
    pinned: String,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for PinOnly {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if fingerprint(end_entity).eq_ignore_ascii_case(&self.pinned) {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General("not the pinned certificate".into()))
        }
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
            &self.provider.signature_verification_algorithms,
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
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

// --- One question at a time ----------------------------------------------------

/// Callers waiting for the answer about one address and certificate, so that
/// many connections asking at once (the page, its fetches, the relay) get one
/// question. Used on the main thread, where a modal dialog can re-enter.
pub struct Pending<T> {
    waiting: HashMap<String, Vec<T>>,
}

impl<T> Default for Pending<T> {
    fn default() -> Self {
        Self {
            waiting: HashMap::new(),
        }
    }
}

impl<T> Pending<T> {
    /// Adds a waiter; true when it is the first, which must ask.
    pub fn join(&mut self, key: &str, waiter: T) -> bool {
        let list = self.waiting.entry(key.to_owned()).or_default();
        list.push(waiter);
        list.len() == 1
    }

    pub fn take(&mut self, key: &str) -> Vec<T> {
        self.waiting.remove(key).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "AA:BB:CC";
    const B: &str = "DD:EE:FF";

    #[test]
    fn a_ca_verified_certificate_is_never_asked_about() {
        assert_eq!(decide(true, None, A), Decision::Platform);
        assert_eq!(decide(true, Some(B), A), Decision::Platform);
    }

    #[test]
    fn the_first_unverified_certificate_is_asked_about() {
        assert_eq!(decide(false, None, A), Decision::Ask);
    }

    #[test]
    fn the_pinned_certificate_is_accepted_silently() {
        assert_eq!(decide(false, Some(A), A), Decision::Accept);
        assert_eq!(decide(false, Some("aa:bb:cc"), A), Decision::Accept);
    }

    #[test]
    fn another_certificate_needs_the_servers_word_or_is_refused() {
        assert_eq!(
            decide(false, Some(A), B),
            Decision::Vouch { pinned: A.into() }
        );
        let der = b"quic certificate";
        let fp = fingerprint(der);
        let b64 = base64::engine::general_purpose::STANDARD.encode(Sha256::digest(der));
        assert!(is_vouched(&["x".into(), b64], &fp));
        assert!(!is_vouched(&["x".into()], &fp));
        assert!(!is_vouched(&[], &fp));
    }

    #[test]
    fn fingerprints_print_like_openssl() {
        let fp = fingerprint(b"");
        assert_eq!(
            fp,
            "E3:B0:C4:42:98:FC:1C:14:9A:FB:F4:C8:99:6F:B9:24:27:AE:41:E4:64:9B:93:4C:A4:95:99:1B:78:52:B8:55"
        );
        assert_eq!(
            fingerprint_b64(&fp).as_deref(),
            Some("47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=")
        );
        assert_eq!(fingerprint_b64("AA:BB"), None);
    }

    #[test]
    fn parses_the_info_response() {
        let raw = b"HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n\
            {\"webtransport\":{\"url\":\"https://x/neo/v1\",\"certHashes\":[\"h1\",\"h2\"]}}";
        assert_eq!(parse_info_response(raw).unwrap(), ["h1", "h2"]);
        assert!(parse_info_response(b"HTTP/1.0 404 Not Found\r\n\r\n{}").is_err());
        let none = b"HTTP/1.1 200 OK\r\n\r\n{\"webtransport\":{\"certHashes\":null}}";
        assert!(parse_info_response(none).unwrap().is_empty());
    }

    #[test]
    fn hostnames_lose_their_brackets() {
        assert_eq!(hostname_of("[::1]:8443").as_deref(), Some("::1"));
        assert_eq!(
            hostname_of("Voice.Example.com").as_deref(),
            Some("voice.example.com")
        );
        assert_eq!(port_of("a.example"), 443);
        assert_eq!(port_of("a.example:19443"), 19443);
    }

    #[test]
    fn one_question_per_certificate() {
        let mut p = Pending::default();
        assert!(p.join("a A", 1));
        assert!(!p.join("a A", 2));
        assert!(p.join("a B", 3));
        assert_eq!(p.take("a A"), [1, 2]);
        assert!(p.join("a A", 4));
    }

    // A real self-signed server: probe sees it unverified, the pinned fetch
    // only talks to the pinned certificate. Needs MUMBLE_NEO_TEST_SERVER.
    #[test]
    fn probe_and_pinned_fetch_against_a_live_server() {
        let Ok(address) = std::env::var("MUMBLE_NEO_TEST_SERVER") else {
            return;
        };
        let p = probe(&address).expect("probe");
        assert!(!p.ca_verified, "a dev server's certificate is self-signed");
        let hashes = fetch_cert_hashes(&address, &p.fingerprint).expect("info over the pin");
        assert!(!hashes.is_empty());
        assert!(
            fetch_cert_hashes(&address, B).is_err(),
            "another pin must not connect"
        );
    }
}
