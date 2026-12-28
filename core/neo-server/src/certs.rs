//! The QUIC certificate source (Go: `server/internal/certs/rotating.go`).
//!
//! A browser pins the WebTransport certificate with `serverCertificateHashes`,
//! which accepts only an ECDSA certificate valid for at most 14 days. So the
//! development source mints ECDSA P-256 certificates valid for 13 days
//! (`NotBefore` an hour back, for clock skew), serves the current one to every
//! handshake and keeps the next one minted too: a page that fetched
//! `/api/v1/info` just before a rotation still holds a matching hash. Rotation
//! is lazy, every call made at or after the rotation time promotes the next
//! certificate and mints a new one, so no thread is needed.
//!
//! Certificates from files (`-tls-cert`) and ACME are not ported yet; the
//! server uses this source for its UDP listener only (the TCP one keeps its
//! own throwaway certificate, see `server.rs`).

use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rustls::crypto::ring::sign::any_supported_type;
use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use sha2::{Digest, Sha256};

pub const DEFAULT_VALIDITY: Duration = Duration::from_secs(13 * 24 * 3600);
pub const DEFAULT_ROTATE: Duration = Duration::from_secs(24 * 3600);
/// The longest `NotAfter - NotBefore` browsers accept with a pinned hash.
pub const MAX_VALIDITY: Duration = Duration::from_secs(14 * 24 * 3600);
const BACKDATE: Duration = Duration::from_secs(3600);

pub type Clock = Arc<dyn Fn() -> SystemTime + Send + Sync>;

pub struct RotatingOptions {
    /// SANs: names and IP addresses. Empty: localhost, 127.0.0.1 and ::1.
    pub hosts: Vec<String>,
    pub validity: Duration,
    pub rotate: Duration,
    pub now: Clock,
}

impl Default for RotatingOptions {
    fn default() -> Self {
        RotatingOptions {
            hosts: Vec::new(),
            validity: DEFAULT_VALIDITY,
            rotate: DEFAULT_ROTATE,
            now: Arc::new(SystemTime::now),
        }
    }
}

struct Issued {
    key: Arc<CertifiedKey>,
    hash: [u8; 32],
    not_after: SystemTime,
}

struct State {
    cur: Arc<Issued>,
    next: Arc<Issued>,
    rotate_at: SystemTime,
}

pub struct Rotating {
    opts: RotatingOptions,
    state: Mutex<State>,
}

impl std::fmt::Debug for Rotating {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Rotating")
    }
}

/// SHA-256 of a DER certificate: the `serverCertificateHashes` digest.
pub fn hash(der: &[u8]) -> [u8; 32] {
    Sha256::digest(der).into()
}

impl Rotating {
    pub fn new(mut opts: RotatingOptions) -> Result<Arc<Rotating>, String> {
        if opts.validity + BACKDATE > MAX_VALIDITY {
            return Err(format!(
                "certs: validity {:?} exceeds the {:?} serverCertificateHashes limit",
                opts.validity,
                MAX_VALIDITY - BACKDATE
            ));
        }
        // The next certificate is minted now and served after one rotation; it
        // must still be valid when it is retired after the second.
        if opts.rotate * 2 >= opts.validity {
            return Err(format!(
                "certs: rotation period {:?} is too long for validity {:?}",
                opts.rotate, opts.validity
            ));
        }
        if opts.hosts.is_empty() {
            opts.hosts = vec!["localhost".into(), "127.0.0.1".into(), "::1".into()];
        }
        let now = (opts.now)();
        let cur = Arc::new(mint(&opts, now)?);
        let next = Arc::new(mint(&opts, now)?);
        let rotate_at = now + opts.rotate;
        Ok(Arc::new(Rotating {
            opts,
            state: Mutex::new(State {
                cur,
                next,
                rotate_at,
            }),
        }))
    }

    /// Current state, rotating first when it is time. On a minting failure the
    /// old pair keeps being served; it is still valid for days.
    fn current(&self) -> (Arc<Issued>, Arc<Issued>) {
        let mut st = self.state.lock().unwrap();
        let now = (self.opts.now)();
        if now >= st.rotate_at {
            let _ = rotate_locked(&self.opts, &mut st, now);
        }
        (st.cur.clone(), st.next.clone())
    }

    /// The current and the next certificate's SHA-256 digests, current first.
    pub fn hashes(&self) -> Vec<[u8; 32]> {
        let (cur, next) = self.current();
        vec![cur.hash, next.hash]
    }

    /// The current certificate's expiry.
    pub fn not_after(&self) -> SystemTime {
        self.current().0.not_after
    }

    /// Promotes the next certificate now, whatever the schedule says.
    pub fn rotate(&self) -> Result<(), String> {
        let mut st = self.state.lock().unwrap();
        let now = (self.opts.now)();
        rotate_locked(&self.opts, &mut st, now)
    }

    /// The DER of the certificate served now.
    pub fn current_der(&self) -> Vec<u8> {
        self.current().0.key.cert[0].as_ref().to_vec()
    }

    /// A rustls server config for QUIC: TLS 1.3 only, ALPN `h3`, serving this
    /// source's current certificate.
    pub fn tls_config(self: &Arc<Self>) -> Result<rustls::ServerConfig, String> {
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut cfg = rustls::ServerConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|e| e.to_string())?
            .with_no_client_auth()
            .with_cert_resolver(self.clone());
        cfg.alpn_protocols = vec![b"h3".to_vec()];
        Ok(cfg)
    }
}

impl ResolvesServerCert for Rotating {
    fn resolve(&self, _: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        Some(self.current().0.key.clone())
    }
}

fn rotate_locked(opts: &RotatingOptions, st: &mut State, now: SystemTime) -> Result<(), String> {
    let fresh = Arc::new(mint(opts, now)?);
    st.cur = std::mem::replace(&mut st.next, fresh);
    st.rotate_at = now + opts.rotate;
    Ok(())
}

fn odt(t: SystemTime) -> time::OffsetDateTime {
    let secs = match t.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_secs() as i64,
        Err(e) => -(e.duration().as_secs() as i64),
    };
    time::OffsetDateTime::from_unix_timestamp(secs).unwrap_or(time::OffsetDateTime::UNIX_EPOCH)
}

fn mint(opts: &RotatingOptions, now: SystemTime) -> Result<Issued, String> {
    // ECDSA P-256: the only key type `serverCertificateHashes` accepts (rcgen's
    // own default is P-384).
    let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)
        .map_err(|e| format!("certs: generate key: {e}"))?;
    let mut params = rcgen::CertificateParams::default();
    for h in &opts.hosts {
        params.subject_alt_names.push(match h.parse::<IpAddr>() {
            Ok(ip) => rcgen::SanType::IpAddress(ip),
            Err(_) => rcgen::SanType::DnsName(
                rcgen::string::Ia5String::try_from(h.clone())
                    .map_err(|e| format!("certs: host {h}: {e}"))?,
            ),
        });
    }
    let mut dn = rcgen::DistinguishedName::new();
    dn.push(rcgen::DnType::OrganizationName, "mumble-neo development");
    dn.push(rcgen::DnType::CommonName, "mumble-neo QUIC");
    params.distinguished_name = dn;
    let not_after = now + opts.validity;
    params.not_before = odt(now - BACKDATE);
    params.not_after = odt(not_after);
    // Not a CA: a certificate pinned by hash is a plain leaf.
    params.is_ca = rcgen::IsCa::ExplicitNoCa;
    params.key_usages = vec![rcgen::KeyUsagePurpose::DigitalSignature];
    params.extended_key_usages = vec![rcgen::ExtendedKeyUsagePurpose::ServerAuth];
    let mut serial = [0u8; 16];
    getrandom::fill(&mut serial).map_err(|e| format!("certs: serial number: {e}"))?;
    serial[0] &= 0x7f; // positive
    params.serial_number = Some(rcgen::SerialNumber::from_slice(&serial));
    let cert = params
        .self_signed(&key)
        .map_err(|e| format!("certs: create certificate: {e}"))?;
    let der = cert.der().clone();
    let signing = any_supported_type(&PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(
        key.serialize_der(),
    )))
    .map_err(|e| format!("certs: key: {e}"))?;
    let h = hash(der.as_ref());
    Ok(Issued {
        key: Arc::new(CertifiedKey::new(vec![der], signing)),
        hash: h,
        // The certificate stores whole seconds.
        not_after: UNIX_EPOCH + Duration::from_secs(odt(not_after).unix_timestamp() as u64),
    })
}

/// `2006-01-02T15:04:05Z` (RFC 3339, UTC, whole seconds), as Go formats
/// `certNotAfter`.
pub fn rfc3339(t: SystemTime) -> String {
    let secs = t
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// Standard base64 with padding: how `certHashes` carries a digest.
pub fn base64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let n = (u32::from(c[0]) << 16)
            | (u32::from(*c.get(1).unwrap_or(&0)) << 8)
            | u32::from(*c.get(2).unwrap_or(&0));
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if c.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clock(start: SystemTime) -> (Clock, Arc<Mutex<SystemTime>>) {
        let t = Arc::new(Mutex::new(start));
        let t2 = t.clone();
        (Arc::new(move || *t2.lock().unwrap()), t)
    }

    fn at(secs: u64) -> SystemTime {
        UNIX_EPOCH + Duration::from_secs(secs)
    }

    #[test]
    fn base64_and_rfc3339() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(&[0xfb, 0xff]), "+/8=");
        assert_eq!(rfc3339(at(0)), "1970-01-01T00:00:00Z");
        assert_eq!(rfc3339(at(1_700_000_000)), "2023-11-14T22:13:20Z");
        assert_eq!(rfc3339(at(951_782_400)), "2000-02-29T00:00:00Z");
    }

    #[test]
    fn validity_and_rotation_limits() {
        let bad = |validity, rotate| {
            Rotating::new(RotatingOptions {
                validity,
                rotate,
                ..Default::default()
            })
            .is_err()
        };
        assert!(bad(Duration::from_secs(14 * 24 * 3600), DEFAULT_ROTATE));
        assert!(bad(DEFAULT_VALIDITY, DEFAULT_VALIDITY / 2));
        assert!(!bad(DEFAULT_VALIDITY, DEFAULT_ROTATE));
    }

    #[test]
    fn two_certificates_rotate_lazily_with_the_clock() {
        let (now, t) = clock(at(1_800_000_000));
        let r = Rotating::new(RotatingOptions {
            now,
            ..Default::default()
        })
        .unwrap();
        let h0 = r.hashes();
        assert_eq!(h0.len(), 2);
        assert_ne!(h0[0], h0[1]);
        assert_eq!(
            hash(&r.current_der()),
            h0[0],
            "the served one is the first hash"
        );
        assert_eq!(r.hashes(), h0, "stable until the rotation time");
        // The expiry is 13 days from now, whole seconds.
        assert_eq!(r.not_after(), at(1_800_000_000 + 13 * 24 * 3600));

        *t.lock().unwrap() = at(1_800_000_000 + 24 * 3600);
        let h1 = r.hashes();
        assert_eq!(h1[0], h0[1], "the next one became current");
        assert_ne!(h1[1], h0[0]);
        assert_ne!(h1[1], h0[1]);
        assert_eq!(hash(&r.current_der()), h1[0]);
        // The promoted certificate was minted at the start, so it expires then
        // plus 13 days; the one minted at the rotation expires a day later.
        assert_eq!(r.not_after(), at(1_800_000_000 + 13 * 24 * 3600));

        r.rotate().unwrap();
        assert_eq!(r.hashes()[0], h1[1]);
        assert_eq!(
            r.not_after(),
            at(1_800_000_000 + 24 * 3600 + 13 * 24 * 3600)
        );
    }

    #[test]
    fn the_certificate_is_a_pinnable_leaf() {
        let r = Rotating::new(RotatingOptions {
            hosts: vec!["voice.example.com".into(), "192.0.2.7".into()],
            ..Default::default()
        })
        .unwrap();
        let der = r.current_der();
        // ECDSA P-256 (the OID of prime256v1) and both SANs are in the DER.
        let has = |needle: &[u8]| der.windows(needle.len()).any(|w| w == needle);
        assert!(
            has(&[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07]),
            "P-256"
        );
        assert!(has(b"voice.example.com"));
        assert!(has(&[192, 0, 2, 7]));
        assert!(r.tls_config().is_ok());
    }
}
