//! Certificates from an ACME CA, Let's Encrypt by default (Go:
//! `server/internal/certs/acme.go`, which wraps `autocert`).
//!
//! - The cache is autocert's `DirCache` format in `<data-dir>/acme` (mode
//!   0700), so a data directory moves between the Go and the Rust server
//!   with its account and certificates: the account key is
//!   `acme_account+key` (a PEM `EC PRIVATE KEY`), and each domain's file is
//!   named after the domain and holds its `EC PRIVATE KEY` followed by the
//!   certificate chain.
//! - Challenges: TLS-ALPN-01 on the TCP listener (its ALPN list must carry
//!   `acme-tls/1`, see [`TCP_PROTOCOLS`]; [`Acme`] answers those handshakes
//!   with the challenge certificate) and, with `-acme-http-listen`, HTTP-01
//!   ([`Http01`]), tried in that order as autocert does.
//! - Unlike autocert, which gets a certificate during the first handshake
//!   that names the domain, a thread here gets them at start and renews each
//!   [`RENEW_BEFORE`] its expiry (autocert renews 30 days ahead too), backing
//!   off after a failure. rustls resolves certificates synchronously, so a
//!   handshake cannot wait for the CA; until the first certificate arrives a
//!   handshake for the domain fails, as it does in Go when issuance fails.
//! - The client is RFC 8555 over HTTPS (JWS ES256 with the account key, the
//!   CA verified against the system roots), written for the few requests
//!   ACME needs.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::{Duration, Instant, SystemTime};

use rustls::SignatureScheme;
use rustls::pki_types::pem::PemObject as _;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivateSec1KeyDer, ServerName};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::{CertifiedKey, SigningKey};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::web::{Body, Request, Response};

/// Let's Encrypt's production directory (Go: `autocert`'s default).
pub const LETS_ENCRYPT: &str = "https://acme-v02.api.letsencrypt.org/directory";
/// The TLS-ALPN-01 protocol (RFC 8737).
pub const ALPN_PROTO: &str = "acme-tls/1";
/// The TCP listener's ALPN list with ACME (Go `ACME.TLSNextProtos`).
pub const TCP_PROTOCOLS: [&str; 3] = ["h2", "http/1.1", ALPN_PROTO];
/// The account key's cache file (autocert's name).
pub const ACCOUNT_KEY_FILE: &str = "acme_account+key";
/// Renew this long before expiry (autocert's `RenewBefore` default).
pub const RENEW_BEFORE: Duration = Duration::from_secs(30 * 24 * 3600);
/// The first retry after a failed issuance; it doubles up to [`RETRY_MAX`].
pub const RETRY_MIN: Duration = Duration::from_secs(60);
pub const RETRY_MAX: Duration = Duration::from_secs(3600);
/// How long one authorization or order may stay pending.
const POLL_LIMIT: Duration = Duration::from_secs(120);
const NET_TIMEOUT: Duration = Duration::from_secs(30);

pub struct Options {
    /// The names to get certificates for (one certificate each).
    pub domains: Vec<String>,
    /// The account's contact (`mailto:`); "" for none.
    pub email: String,
    /// The directory URL; "" for [`LETS_ENCRYPT`].
    pub directory: String,
    /// The cache directory (`<data-dir>/acme`).
    pub cache_dir: PathBuf,
    /// Whether HTTP-01 is answered too (`-acme-http-listen`).
    pub http01: bool,
    /// Roots to trust for the CA's HTTPS instead of the system's.
    pub roots: Option<Vec<CertificateDer<'static>>>,
    pub renew_before: Duration,
    pub retry_min: Duration,
    /// One line per issuance, renewal or failure.
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
}

impl Options {
    pub fn new(domains: Vec<String>, cache_dir: PathBuf) -> Options {
        Options {
            domains,
            email: String::new(),
            directory: String::new(),
            cache_dir,
            http01: false,
            roots: None,
            renew_before: RENEW_BEFORE,
            retry_min: RETRY_MIN,
            log: Arc::new(|_| {}),
        }
    }
}

struct Held {
    key: Arc<CertifiedKey>,
    not_after: SystemTime,
}

/// The ACME certificate source (Go `certs.ACME`).
pub struct Acme {
    opts: Options,
    certs: RwLock<HashMap<String, Held>>,
    /// TLS-ALPN-01 certificates by domain, while a challenge is open.
    alpn: Mutex<HashMap<String, Arc<CertifiedKey>>>,
    /// HTTP-01 key authorizations by token, while a challenge is open.
    tokens: Arc<Mutex<HashMap<String, String>>>,
    served_not_after: Mutex<Option<SystemTime>>,
}

impl std::fmt::Debug for Acme {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Acme({:?})", self.opts.domains)
    }
}

fn normalize(name: &str) -> String {
    name.trim().trim_end_matches('.').to_ascii_lowercase()
}

impl Acme {
    /// Makes the cache directory and loads what it holds; nothing is asked
    /// of the CA until [`start`](Self::start).
    pub fn new(mut opts: Options) -> Result<Arc<Acme>, String> {
        opts.domains = opts.domains.iter().map(|d| normalize(d)).collect();
        opts.domains.retain(|d| !d.is_empty());
        if opts.domains.is_empty() {
            return Err("certs: ACME needs at least one domain".into());
        }
        if opts.directory.is_empty() {
            opts.directory = LETS_ENCRYPT.into();
        }
        make_private_dir(&opts.cache_dir).map_err(|e| format!("certs: ACME cache: {e}"))?;
        let a = Acme {
            certs: RwLock::new(HashMap::new()),
            alpn: Mutex::new(HashMap::new()),
            tokens: Arc::new(Mutex::new(HashMap::new())),
            served_not_after: Mutex::new(None),
            opts,
        };
        for d in &a.opts.domains {
            match load_cached(&a.opts.cache_dir.join(d)) {
                Ok(Some(h)) => {
                    a.certs.write().unwrap().insert(d.clone(), h);
                }
                Ok(None) => {}
                Err(e) => (a.opts.log)(&format!("acme: cached certificate for {d} not used: {e}")),
            }
        }
        Ok(Arc::new(a))
    }

    /// Gets missing certificates and renews old ones on a thread of its own,
    /// until the source is dropped.
    pub fn start(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let _ = std::thread::Builder::new()
            .name("neo-acme".into())
            .spawn(move || run(weak));
    }

    /// The HTTP-01 responder for `-acme-http-listen`.
    pub fn http01(&self) -> Http01 {
        Http01 {
            tokens: self.tokens.clone(),
        }
    }

    /// The expiry of the certificate held for `domain`.
    pub fn not_after_of(&self, domain: &str) -> Option<SystemTime> {
        self.certs
            .read()
            .unwrap()
            .get(&normalize(domain))
            .map(|h| h.not_after)
    }

    fn due(&self, domain: &str) -> bool {
        match self.not_after_of(domain) {
            None => true,
            Some(t) => t
                .checked_sub(self.opts.renew_before)
                .is_none_or(|renew| renew <= SystemTime::now()),
        }
    }

    /// Gets a certificate for `domain` now, trying TLS-ALPN-01 and then
    /// (when enabled) HTTP-01, and caches it.
    pub fn obtain(&self, domain: &str) -> Result<(), String> {
        let domain = normalize(domain);
        let key = self.account_key()?;
        let mut client = Client::new(&self.opts.directory, self.opts.roots.as_deref(), key)?;
        client.register(&self.opts.email)?;
        let mut kinds = vec!["tls-alpn-01"];
        if self.opts.http01 {
            kinds.push("http-01");
        }
        let mut last = String::new();
        for kind in kinds {
            match self.issue(&mut client, &domain, kind) {
                Ok(()) => return Ok(()),
                Err(e) => last = e,
            }
        }
        Err(last)
    }

    fn issue(&self, c: &mut Client, domain: &str, kind: &str) -> Result<(), String> {
        let new_order = c.dir.new_order.clone();
        let r = c.post(
            &new_order,
            Some(&json!({"identifiers": [{"type": "dns", "value": domain}]})),
        )?;
        let order_url = r.header("location").ok_or("acme: order without Location")?;
        let order = r.json()?;
        for authz in order["authorizations"]
            .as_array()
            .cloned()
            .unwrap_or_default()
        {
            let url = authz.as_str().ok_or("acme: bad authorization URL")?;
            self.authorize(c, domain, url, kind)?;
        }

        let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)
            .map_err(|e| format!("acme: key: {e}"))?;
        let mut params = rcgen::CertificateParams::new(vec![domain.to_string()])
            .map_err(|e| format!("acme: csr: {e}"))?;
        params.distinguished_name = rcgen::DistinguishedName::new();
        let csr = params
            .serialize_request(&key)
            .map_err(|e| format!("acme: csr: {e}"))?;
        let finalize = order["finalize"]
            .as_str()
            .ok_or("acme: order without finalize")?
            .to_string();
        c.post(&finalize, Some(&json!({"csr": b64url(csr.der())})))?;
        let order = c.poll(&order_url, "valid", "order")?;
        let cert_url = order["certificate"]
            .as_str()
            .ok_or("acme: order without certificate")?;
        let chain_pem = String::from_utf8(c.post(cert_url, None)?.body)
            .map_err(|_| "acme: certificate is not PEM")?;

        let sec1 = pkcs8_to_sec1(&key.serialize_der()).ok_or("acme: key encoding")?;
        let mut file = pem("EC PRIVATE KEY", &sec1);
        file.push_str(&chain_pem);
        let held = parse_cached(file.as_bytes())?;
        write_private_atomic(&self.opts.cache_dir.join(domain), file.as_bytes())
            .map_err(|e| format!("acme: cache {domain}: {e}"))?;
        self.certs.write().unwrap().insert(domain.to_string(), held);
        Ok(())
    }

    fn authorize(&self, c: &mut Client, domain: &str, url: &str, kind: &str) -> Result<(), String> {
        let authz = c.post(url, None)?.json()?;
        if authz["status"] == "valid" {
            return Ok(());
        }
        let ch = authz["challenges"]
            .as_array()
            .and_then(|cs| cs.iter().find(|ch| ch["type"] == kind))
            .ok_or_else(|| format!("acme: {domain}: no {kind} challenge offered"))?
            .clone();
        let token = ch["token"]
            .as_str()
            .ok_or("acme: challenge without token")?;
        let ch_url = ch["url"].as_str().ok_or("acme: challenge without url")?;
        let key_auth = format!("{token}.{}", c.key.thumbprint());
        match kind {
            "tls-alpn-01" => {
                let cert = alpn_cert(domain, &Sha256::digest(key_auth.as_bytes()))?;
                self.alpn
                    .lock()
                    .unwrap()
                    .insert(domain.to_string(), Arc::new(cert));
            }
            _ => {
                self.tokens
                    .lock()
                    .unwrap()
                    .insert(token.to_string(), key_auth.clone());
            }
        }
        let result = c
            .post(ch_url, Some(&json!({})))
            .and_then(|_| c.poll(url, "valid", "authorization"));
        self.alpn.lock().unwrap().remove(domain);
        self.tokens.lock().unwrap().remove(token);
        result.map(|_| ())
    }

    fn account_key(&self) -> Result<AccountKey, String> {
        let path = self.opts.cache_dir.join(ACCOUNT_KEY_FILE);
        if let Ok(bytes) = std::fs::read(&path) {
            let der = PrivateKeyDer::from_pem_slice(&bytes)
                .map_err(|e| format!("acme: {}: {e}", path.display()))?;
            return AccountKey::new(&der);
        }
        let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)
            .map_err(|e| format!("acme: account key: {e}"))?;
        let sec1 = pkcs8_to_sec1(&key.serialize_der()).ok_or("acme: key encoding")?;
        write_private_atomic(&path, pem("EC PRIVATE KEY", &sec1).as_bytes())
            .map_err(|e| format!("acme: {}: {e}", path.display()))?;
        AccountKey::new(&PrivateKeyDer::Sec1(PrivateSec1KeyDer::from(sec1)))
    }
}

fn run(weak: Weak<Acme>) {
    let mut retry: HashMap<String, (Instant, Duration)> = HashMap::new();
    loop {
        let Some(a) = weak.upgrade() else { return };
        for d in a.opts.domains.clone() {
            if !a.due(&d) || retry.get(&d).is_some_and(|(at, _)| Instant::now() < *at) {
                continue;
            }
            let renewing = a.not_after_of(&d).is_some();
            match a.obtain(&d) {
                Ok(()) => {
                    retry.remove(&d);
                    let until = a.not_after_of(&d).map(crate::certs::rfc3339);
                    (a.opts.log)(&format!(
                        "acme: certificate for {d} {} (not after {})",
                        if renewing { "renewed" } else { "obtained" },
                        until.unwrap_or_default()
                    ));
                }
                Err(e) => {
                    let wait = retry
                        .get(&d)
                        .map_or(a.opts.retry_min, |(_, w)| (*w * 2).min(RETRY_MAX));
                    retry.insert(d.clone(), (Instant::now() + wait, wait));
                    (a.opts.log)(&format!(
                        "acme: certificate for {d} failed, retrying in {}s: {e}",
                        wait.as_secs()
                    ));
                }
            }
        }
        drop(a);
        std::thread::sleep(Duration::from_secs(1));
    }
}

impl Acme {
    /// The certificate held for `name`, for a handshake that named no
    /// server: the classic Mumble gateway serves its default name's (Go:
    /// `bridge.Options.DefaultServerName`), since a Mumble client
    /// connecting to an IP address sends no SNI.
    pub fn certificate_for(&self, name: &str) -> Option<Arc<CertifiedKey>> {
        let certs = self.certs.read().unwrap();
        let held = certs.get(&normalize(name))?;
        *self.served_not_after.lock().unwrap() = Some(held.not_after);
        Some(held.key.clone())
    }
}

impl ResolvesServerCert for Acme {
    fn resolve(&self, hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let name = normalize(hello.server_name()?);
        let challenge = hello
            .alpn()
            .is_some_and(|mut p| p.any(|p| p == ALPN_PROTO.as_bytes()));
        if challenge {
            return self.alpn.lock().unwrap().get(&name).cloned();
        }
        let certs = self.certs.read().unwrap();
        let held = certs.get(&name)?;
        *self.served_not_after.lock().unwrap() = Some(held.not_after);
        Some(held.key.clone())
    }
}

impl crate::certs::Source for Acme {
    /// None: ACME certificates are CA-issued.
    fn hashes(&self) -> Vec<[u8; 32]> {
        Vec::new()
    }
    /// The expiry of the last certificate served (none before the first
    /// handshake), as Go reports it.
    fn not_after(&self) -> Option<SystemTime> {
        *self.served_not_after.lock().unwrap()
    }
}

/// `-acme-http-listen` (autocert's `HTTPHandler(nil)`): HTTP-01 answers
/// under `/.well-known/acme-challenge/`, and a redirect to HTTPS for the rest.
pub struct Http01 {
    tokens: Arc<Mutex<HashMap<String, String>>>,
}

impl crate::server::Responder for Http01 {
    fn respond(&self, req: &Request) -> Response {
        let path = req.target.split(['?', '#']).next().unwrap_or("");
        if let Some(token) = path.strip_prefix("/.well-known/acme-challenge/") {
            return match self.tokens.lock().unwrap().get(token) {
                Some(ka) => Response {
                    status: 200,
                    headers: vec![("Content-Type", "text/plain; charset=utf-8".into())],
                    body: Body::Owned(ka.clone().into_bytes()),
                },
                None => text(404, "acme/autocert: certificate cache miss"),
            };
        }
        if req.method != "GET" && req.method != "HEAD" {
            return text(400, "Use HTTPS");
        }
        let host = req.header("Host").unwrap_or("");
        let host = match host.rsplit_once(':') {
            Some((h, p)) if p.bytes().all(|b| b.is_ascii_digit()) && !h.ends_with(':') => h,
            _ => host,
        };
        let target = format!("https://{host}{}", req.target);
        let mut headers = vec![("Location", target.clone())];
        let body = if req.method == "GET" {
            headers.push(("Content-Type", "text/html; charset=utf-8".into()));
            format!(
                "<a href=\"{}\">Found</a>.\n\n",
                target.replace('&', "&amp;").replace('"', "&#34;")
            )
        } else {
            String::new()
        };
        Response {
            status: 302,
            headers,
            body: Body::Owned(body.into_bytes()),
        }
    }
}

fn text(status: u16, msg: &str) -> Response {
    Response {
        status,
        headers: vec![
            ("Content-Type", "text/plain; charset=utf-8".into()),
            ("X-Content-Type-Options", "nosniff".into()),
        ],
        body: Body::Owned(format!("{msg}\n").into_bytes()),
    }
}

/// The TLS-ALPN-01 certificate (RFC 8737): self-signed for `domain`, with
/// the critical acmeIdentifier extension holding SHA-256 of the key
/// authorization.
fn alpn_cert(domain: &str, digest: &[u8]) -> Result<CertifiedKey, String> {
    let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)
        .map_err(|e| format!("acme: key: {e}"))?;
    let mut params = rcgen::CertificateParams::new(vec![domain.to_string()])
        .map_err(|e| format!("acme: challenge certificate: {e}"))?;
    params
        .custom_extensions
        .push(rcgen::CustomExtension::new_acme_identifier(digest));
    let cert = params
        .self_signed(&key)
        .map_err(|e| format!("acme: challenge certificate: {e}"))?;
    let der = PrivateKeyDer::Pkcs8(key.serialize_der().into());
    // Not `certs::certified_key`: its check parses the certificate with
    // webpki, which refuses the critical acmeIdentifier extension. The pair
    // was made together just above.
    let signing = rustls::crypto::ring::sign::any_supported_type(&der)
        .map_err(|e| format!("acme: challenge key: {e}"))?;
    Ok(CertifiedKey::new(vec![cert.der().clone()], signing))
}

/// A cache file: its key and chain, checked to match and not expired.
fn parse_cached(bytes: &[u8]) -> Result<Held, String> {
    let key = PrivateKeyDer::from_pem_slice(bytes).map_err(|e| format!("key: {e}"))?;
    let chain = CertificateDer::pem_slice_iter(bytes)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("certificate: {e}"))?;
    if chain.is_empty() {
        return Err("no certificate".into());
    }
    let ck = crate::certs::certified_key(chain, &key)?;
    let not_after = crate::certs::leaf_not_after(ck.cert[0].as_ref())?;
    if not_after <= SystemTime::now() {
        return Err("expired".into());
    }
    Ok(Held {
        key: Arc::new(ck),
        not_after,
    })
}

fn load_cached(path: &Path) -> Result<Option<Held>, String> {
    match std::fs::read(path) {
        Ok(b) => parse_cached(&b).map(Some),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn make_private_dir(dir: &Path) -> std::io::Result<()> {
    let mut b = std::fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        b.mode(0o700);
    }
    b.create(dir)
}

/// Writes `path` through a temporary file and a rename, readable by its
/// owner only (autocert's `DirCache.Put`).
fn write_private_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    {
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            o.mode(0o600);
        }
        let mut f = o.open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path)
}

pub fn b64url(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let n = (u32::from(c[0]) << 16)
            | (u32::from(*c.get(1).unwrap_or(&0)) << 8)
            | u32::from(*c.get(2).unwrap_or(&0));
        let digits = c.len() + 1;
        for i in 0..digits {
            out.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
        }
    }
    out
}

fn pem(label: &str, der: &[u8]) -> String {
    let b64 = crate::certs::base64(der);
    let mut s = format!("-----BEGIN {label}-----\n");
    for line in b64.as_bytes().chunks(64) {
        s.push_str(std::str::from_utf8(line).unwrap_or(""));
        s.push('\n');
    }
    s.push_str(&format!("-----END {label}-----\n"));
    s
}

/// One DER element: (tag, content, the bytes after it).
fn tlv(b: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = b.split_first()?;
    let (&l, rest) = rest.split_first()?;
    let (len, rest) = if l < 0x80 {
        (usize::from(l), rest)
    } else {
        let n = usize::from(l & 0x7f);
        if n == 0 || n > 2 || rest.len() < n {
            return None;
        }
        let len = rest[..n]
            .iter()
            .fold(0usize, |a, &x| a << 8 | usize::from(x));
        (len, &rest[n..])
    };
    (rest.len() >= len).then(|| (tag, &rest[..len], &rest[len..]))
}

fn der(tag: u8, content: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    match content.len() {
        n if n < 0x80 => out.push(n as u8),
        n if n < 0x100 => out.extend([0x81, n as u8]),
        n => out.extend([0x82, (n >> 8) as u8, n as u8]),
    }
    out.extend_from_slice(content);
    out
}

/// prime256v1 (1.2.840.10045.3.1.7).
const P256_OID: &[u8] = &[0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];

/// A P-256 PKCS#8 key as SEC1 `ECPrivateKey` with the curve named, as Go's
/// `x509.MarshalECPrivateKey` writes it (Go cannot read one without it).
pub fn pkcs8_to_sec1(pkcs8: &[u8]) -> Option<Vec<u8>> {
    let (0x30, outer, _) = tlv(pkcs8)? else {
        return None;
    };
    let (0x02, _, rest) = tlv(outer)? else {
        return None;
    };
    let (0x30, _, rest) = tlv(rest)? else {
        return None;
    };
    let (0x04, inner, _) = tlv(rest)? else {
        return None;
    };
    let (0x30, ec, _) = tlv(inner)? else {
        return None;
    };
    let (0x02, version, rest) = tlv(ec)? else {
        return None;
    };
    let (0x04, private, mut rest) = tlv(rest)? else {
        return None;
    };
    let mut public = None;
    while let Some((tag, content, next)) = tlv(rest) {
        if tag == 0xa1 {
            public = Some(content.to_vec());
        }
        rest = next;
    }
    let mut body = der(0x02, version);
    body.extend(der(0x04, private));
    body.extend(der(0xa0, P256_OID));
    if let Some(p) = public {
        body.extend(der(0xa1, &p));
    }
    Some(der(0x30, &body))
}

/// The ACME account key: ES256 signatures and its JWK.
struct AccountKey {
    signer: Arc<dyn SigningKey>,
    x: Vec<u8>,
    y: Vec<u8>,
}

impl AccountKey {
    fn new(der: &PrivateKeyDer<'_>) -> Result<AccountKey, String> {
        let signer = rustls::crypto::ring::sign::any_ecdsa_type(der)
            .map_err(|e| format!("acme: account key: {e}"))?;
        let spki = signer
            .public_key()
            .ok_or("acme: account key has no public key")?;
        let spki = spki.as_ref().to_vec();
        // The uncompressed point closes the SubjectPublicKeyInfo.
        if spki.len() < 65 || spki[spki.len() - 65] != 4 {
            return Err("acme: account key is not P-256".into());
        }
        let point = &spki[spki.len() - 64..];
        Ok(AccountKey {
            x: point[..32].to_vec(),
            y: point[32..].to_vec(),
            signer,
        })
    }

    fn jwk(&self) -> Value {
        json!({"crv": "P-256", "kty": "EC", "x": b64url(&self.x), "y": b64url(&self.y)})
    }

    /// RFC 7638: SHA-256 of the JWK's required members, in order.
    fn thumbprint(&self) -> String {
        let canon = format!(
            r#"{{"crv":"P-256","kty":"EC","x":"{}","y":"{}"}}"#,
            b64url(&self.x),
            b64url(&self.y)
        );
        b64url(&Sha256::digest(canon.as_bytes()))
    }

    /// ES256: r and s, 32 bytes each.
    fn sign(&self, msg: &[u8]) -> Result<Vec<u8>, String> {
        let s = self
            .signer
            .choose_scheme(&[SignatureScheme::ECDSA_NISTP256_SHA256])
            .ok_or("acme: account key cannot sign ES256")?;
        let sig = s.sign(msg).map_err(|e| format!("acme: sign: {e}"))?;
        let bad = || "acme: signature encoding".to_string();
        let (0x30, seq, _) = tlv(&sig).ok_or_else(bad)? else {
            return Err(bad());
        };
        let (0x02, r, rest) = tlv(seq).ok_or_else(bad)? else {
            return Err(bad());
        };
        let (0x02, s, _) = tlv(rest).ok_or_else(bad)? else {
            return Err(bad());
        };
        let mut out = Vec::with_capacity(64);
        for n in [r, s] {
            let n = &n[n.len().saturating_sub(32)..];
            out.extend(std::iter::repeat_n(0u8, 32 - n.len()));
            out.extend_from_slice(n);
        }
        Ok(out)
    }
}

struct Directory {
    new_nonce: String,
    new_account: String,
    new_order: String,
}

struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Reply {
    fn header(&self, name: &str) -> Option<String> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.clone())
    }
    fn json(&self) -> Result<Value, String> {
        serde_json::from_slice(&self.body).map_err(|e| format!("acme: bad JSON: {e}"))
    }
}

/// The ACME client: one CA directory, one account.
struct Client {
    tls: Arc<rustls::ClientConfig>,
    dir: Directory,
    key: AccountKey,
    kid: Option<String>,
    nonce: Option<String>,
}

impl Client {
    fn new(
        directory: &str,
        roots: Option<&[CertificateDer<'static>]>,
        key: AccountKey,
    ) -> Result<Client, String> {
        let mut store = rustls::RootCertStore::empty();
        match roots {
            Some(r) => {
                for c in r {
                    store
                        .add(c.clone())
                        .map_err(|e| format!("acme: root: {e}"))?;
                }
            }
            None => {
                for c in rustls_native_certs::load_native_certs().certs {
                    let _ = store.add(c);
                }
            }
        }
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let tls = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| e.to_string())?
            .with_root_certificates(store)
            .with_no_client_auth();
        let mut c = Client {
            tls: Arc::new(tls),
            dir: Directory {
                new_nonce: String::new(),
                new_account: String::new(),
                new_order: String::new(),
            },
            key,
            kid: None,
            nonce: None,
        };
        let d = c.request("GET", directory, None)?;
        if d.status != 200 {
            return Err(format!("acme: directory {directory}: HTTP {}", d.status));
        }
        let d = d.json()?;
        let field = |k: &str| {
            d[k].as_str()
                .map(String::from)
                .ok_or_else(|| format!("acme: directory has no {k}"))
        };
        c.dir = Directory {
            new_nonce: field("newNonce")?,
            new_account: field("newAccount")?,
            new_order: field("newOrder")?,
        };
        Ok(c)
    }

    /// Creates the account, or finds the one this key already has.
    fn register(&mut self, email: &str) -> Result<(), String> {
        let mut payload = json!({"termsOfServiceAgreed": true});
        if !email.is_empty() {
            payload["contact"] = json!([format!("mailto:{email}")]);
        }
        let url = self.dir.new_account.clone();
        let r = self.post(&url, Some(&payload))?;
        self.kid = Some(
            r.header("location")
                .ok_or("acme: account without Location")?,
        );
        Ok(())
    }

    /// A JWS POST (`payload` None: POST-as-GET), retried on a bad nonce.
    fn post(&mut self, url: &str, payload: Option<&Value>) -> Result<Reply, String> {
        for _ in 0..3 {
            let nonce = match self.nonce.take() {
                Some(n) => n,
                None => {
                    let u = self.dir.new_nonce.clone();
                    self.request("HEAD", &u, None)?
                        .header("replay-nonce")
                        .ok_or("acme: no nonce")?
                }
            };
            let mut protected = json!({"alg": "ES256", "nonce": nonce, "url": url});
            match &self.kid {
                Some(kid) => protected["kid"] = json!(kid),
                None => protected["jwk"] = self.key.jwk(),
            }
            let p64 = b64url(protected.to_string().as_bytes());
            let b64 = payload.map_or_else(String::new, |p| b64url(p.to_string().as_bytes()));
            let sig = self.key.sign(format!("{p64}.{b64}").as_bytes())?;
            let body = json!({"protected": p64, "payload": b64, "signature": b64url(&sig)});
            let r = self.request("POST", url, Some(body.to_string().as_bytes()))?;
            if r.status < 300 {
                return Ok(r);
            }
            let problem = r.json().unwrap_or(Value::Null);
            if problem["type"] == "urn:ietf:params:acme:error:badNonce" {
                continue;
            }
            return Err(format!(
                "acme: {url}: HTTP {}: {} {}",
                r.status,
                problem["type"].as_str().unwrap_or(""),
                problem["detail"].as_str().unwrap_or("")
            ));
        }
        Err(format!("acme: {url}: bad nonce three times"))
    }

    /// POST-as-GET `url` until its status is `want`; "invalid" ends it.
    fn poll(&mut self, url: &str, want: &str, what: &str) -> Result<Value, String> {
        let start = Instant::now();
        let mut wait = Duration::from_millis(250);
        loop {
            let v = self.post(url, None)?.json()?;
            match v["status"].as_str().unwrap_or("") {
                s if s == want => return Ok(v),
                "invalid" | "revoked" | "deactivated" | "expired" => {
                    let detail = v["challenges"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|c| c["error"]["detail"].as_str())
                        .chain(v["error"]["detail"].as_str())
                        .collect::<Vec<_>>()
                        .join("; ");
                    return Err(format!("acme: {what} {url} is {}: {detail}", v["status"]));
                }
                _ => {}
            }
            if start.elapsed() > POLL_LIMIT {
                return Err(format!("acme: {what} {url} still pending"));
            }
            std::thread::sleep(wait);
            wait = (wait * 2).min(Duration::from_secs(3));
        }
    }

    /// One HTTPS request (HTTP/1.1, the connection closed after it).
    fn request(&mut self, method: &str, url: &str, body: Option<&[u8]>) -> Result<Reply, String> {
        let rest = url
            .strip_prefix("https://")
            .ok_or_else(|| format!("acme: {url}: not https"))?;
        let (hostport, path) = match rest.find('/') {
            Some(i) => (&rest[..i], &rest[i..]),
            None => (rest, "/"),
        };
        let (host, port) = match hostport.strip_prefix('[') {
            Some(v6) => {
                let (h, p) = v6.split_once(']').ok_or("acme: bad host")?;
                (h, p.strip_prefix(':').unwrap_or("443"))
            }
            None => match hostport.rsplit_once(':') {
                Some((h, p)) => (h, p),
                None => (hostport, "443"),
            },
        };
        let port: u16 = port.parse().map_err(|_| format!("acme: {url}: bad port"))?;
        let addrs = (host, port)
            .to_socket_addrs()
            .map_err(|e| format!("acme: {host}: {e}"))?;
        let tcp = connect_any(hostport, addrs)?;
        tcp.set_read_timeout(Some(NET_TIMEOUT)).ok();
        tcp.set_write_timeout(Some(NET_TIMEOUT)).ok();
        let name = ServerName::try_from(host.to_string()).map_err(|e| e.to_string())?;
        let conn = rustls::ClientConnection::new(self.tls.clone(), name)
            .map_err(|e| format!("acme: tls: {e}"))?;
        let mut s = rustls::StreamOwned::new(conn, tcp);
        let mut head = format!(
            "{method} {path} HTTP/1.1\r\nHost: {hostport}\r\nUser-Agent: mumble-neo\r\nAccept: */*\r\nConnection: close\r\n"
        );
        if let Some(b) = body {
            head.push_str(&format!(
                "Content-Type: application/jose+json\r\nContent-Length: {}\r\n",
                b.len()
            ));
        }
        head.push_str("\r\n");
        s.write_all(head.as_bytes())
            .and_then(|()| s.write_all(body.unwrap_or_default()))
            .and_then(|()| s.flush())
            .map_err(|e| format!("acme: {url}: {e}"))?;
        let mut raw = Vec::new();
        if let Err(e) = s.read_to_end(&mut raw)
            && raw.is_empty()
        {
            return Err(format!("acme: {url}: {e}"));
        }
        let end = raw
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .ok_or_else(|| format!("acme: {url}: no HTTP answer"))?;
        let text = String::from_utf8_lossy(&raw[..end]).into_owned();
        let mut lines = text.split("\r\n");
        let status = lines
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|c| c.parse().ok())
            .ok_or_else(|| format!("acme: {url}: bad status line"))?;
        let headers: Vec<(String, String)> = lines
            .filter_map(|l| l.split_once(':'))
            .map(|(n, v)| (n.trim().to_string(), v.trim().to_string()))
            .collect();
        let mut body = raw[end + 4..].to_vec();
        let chunked = headers.iter().any(|(n, v)| {
            n.eq_ignore_ascii_case("transfer-encoding") && v.eq_ignore_ascii_case("chunked")
        });
        if chunked {
            body = dechunk(&body).ok_or_else(|| format!("acme: {url}: bad chunked body"))?;
        } else if let Some(len) = headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case("content-length"))
            .and_then(|(_, v)| v.parse::<usize>().ok())
            && method != "HEAD"
        {
            body.truncate(len);
        }
        let reply = Reply {
            status,
            headers,
            body,
        };
        if let Some(n) = reply.header("replay-nonce") {
            self.nonce = Some(n);
        }
        Ok(reply)
    }
}

fn dechunk(mut b: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let i = b.windows(2).position(|w| w == b"\r\n")?;
        let size = std::str::from_utf8(&b[..i]).ok()?;
        let size = usize::from_str_radix(size.split(';').next()?.trim(), 16).ok()?;
        b = &b[i + 2..];
        if size == 0 {
            return Some(out);
        }
        out.extend_from_slice(b.get(..size)?);
        b = b.get(size + 2..)?;
    }
}

/// Connects to the first of `addrs` that answers, in the resolver's order,
/// as Go's dialer does: an address family the host cannot reach (an IPv6
/// address listed first in an IPv4-only container) does not stop the rest.
fn connect_any(
    hostport: &str,
    addrs: impl IntoIterator<Item = std::net::SocketAddr>,
) -> Result<TcpStream, String> {
    let mut last = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, Duration::from_secs(10)) {
            Ok(s) => return Ok(s),
            Err(e) => last = Some(format!("acme: connect {hostport} ({addr}): {e}")),
        }
    }
    Err(last.unwrap_or_else(|| format!("acme: {hostport}: no address")))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The CA's addresses are tried in turn, as Go's dialer does: one that
    /// refuses (an IPv6 address listed first on a host without IPv6) does
    /// not stop issuance.
    #[test]
    fn every_resolved_address_is_tried_in_turn() {
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let refused = closed.local_addr().unwrap();
        drop(closed);
        let open = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let good = open.local_addr().unwrap();
        let s = connect_any("ca.example", vec![refused, good]).unwrap();
        assert_eq!(s.peer_addr().unwrap(), good);
        assert!(connect_any("ca.example", vec![refused]).is_err());
        assert!(
            connect_any("ca.example", Vec::new())
                .unwrap_err()
                .contains("no address")
        );
    }

    #[test]
    fn b64url_has_no_padding() {
        assert_eq!(b64url(b""), "");
        assert_eq!(b64url(b"f"), "Zg");
        assert_eq!(b64url(b"fo"), "Zm8");
        assert_eq!(b64url(b"foo"), "Zm9v");
        assert_eq!(b64url(&[0xfb, 0xff]), "-_8");
    }

    #[test]
    fn dechunk_reads_chunks() {
        assert_eq!(
            dechunk(b"3\r\nabc\r\n2;x=1\r\nde\r\n0\r\n\r\n").unwrap(),
            b"abcde"
        );
        assert!(dechunk(b"5\r\nab").is_none());
    }

    /// The SEC1 form names the curve, and rustls (like Go) reads it back as
    /// the same key.
    #[test]
    fn sec1_keys_name_the_curve_and_load() {
        let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256).unwrap();
        let sec1 = pkcs8_to_sec1(&key.serialize_der()).unwrap();
        assert!(sec1.windows(P256_OID.len()).any(|w| w == P256_OID));
        let a = AccountKey::new(&PrivateKeyDer::Sec1(PrivateSec1KeyDer::from(sec1))).unwrap();
        let b = AccountKey::new(&PrivateKeyDer::Pkcs8(key.serialize_der().into())).unwrap();
        assert_eq!((a.x.clone(), a.y.clone()), (b.x.clone(), b.y.clone()));
        assert_eq!(a.sign(b"m").unwrap().len(), 64);
        assert_eq!(a.thumbprint().len(), 43);
    }

    #[test]
    fn http01_redirects_and_answers_tokens() {
        use crate::server::Responder as _;
        let h = Http01 {
            tokens: Arc::new(Mutex::new(HashMap::from([(
                "tok".to_string(),
                "tok.thumb".to_string(),
            )]))),
        };
        let req = |method, target, host: &str| Request {
            method,
            target,
            headers: vec![("Host".into(), host.into())],
        };
        let r = h.respond(&req("GET", "/.well-known/acme-challenge/tok", "a.example"));
        assert_eq!((r.status, &*r.body), (200, &b"tok.thumb"[..]));
        let r = h.respond(&req("GET", "/.well-known/acme-challenge/nope", "a.example"));
        assert_eq!(r.status, 404);
        let r = h.respond(&req("GET", "/x?y=1", "a.example:80"));
        assert_eq!(r.status, 302);
        assert_eq!(r.header("Location"), Some("https://a.example/x?y=1"));
        let r = h.respond(&req("POST", "/x", "a.example"));
        assert_eq!((r.status, &*r.body), (400, &b"Use HTTPS\n"[..]));
    }
}
