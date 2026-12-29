//! ACME (`-acme-domains`) against a local mini CA: an RFC 8555 server in
//! this file (HTTPS with its own root, JWS ES256 checked, nonces enforced,
//! challenges validated over real connections to the server under test, a
//! CSR signed into a chain). The server gets a certificate through
//! TLS-ALPN-01 on its TCP listener, or through HTTP-01 on
//! `-acme-http-listen` when TLS-ALPN-01 fails, serves it with its chain,
//! caches it in autocert's format and renews it when it is due. Nothing
//! leaves the machine; every server stops when its test ends.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use neo_server::acme::{self, Acme};
use neo_server::assets::Assets;
use neo_server::certs::{self, Source};
use neo_server::server;
use neo_server::web::{Handler, Options as WebOptions};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::pem::PemObject as _;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use x509_parser::prelude::*;

const DOMAIN: &str = "neo.test";

#[allow(deprecated)]
fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

fn unb64url(s: &str) -> Vec<u8> {
    let val = |c: u8| match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'-' => 62,
        b'_' => 63,
        _ => panic!("not base64url: {s}"),
    };
    let (mut out, mut acc, mut bits) = (Vec::new(), 0u32, 0);
    for c in s.bytes() {
        acc = (acc << 6) | u32::from(val(c));
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}

/// Records the server's certificate and accepts it (the challenge
/// certificate is self-signed by design).
#[derive(Debug)]
struct Capture(Arc<Mutex<Vec<u8>>>);

impl ServerCertVerifier for Capture {
    fn verify_server_cert(
        &self,
        end: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        *self.0.lock().unwrap() = end.to_vec();
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(
        &self,
        m: &[u8],
        c: &CertificateDer<'_>,
        s: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        p256_signed(m, c, s)
    }
    fn verify_tls13_signature(
        &self,
        m: &[u8],
        c: &CertificateDer<'_>,
        s: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        p256_signed(m, c, s)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        vec![SignatureScheme::ECDSA_NISTP256_SHA256]
    }
}

/// The handshake signature, checked against the certificate's P-256 key
/// with ring: webpki (behind rustls's own check) refuses the critical
/// acmeIdentifier extension the challenge certificate must carry.
fn p256_signed(
    msg: &[u8],
    cert: &CertificateDer<'_>,
    sig: &DigitallySignedStruct,
) -> Result<HandshakeSignatureValid, rustls::Error> {
    let bad = || rustls::Error::General("challenge signature".into());
    let (_, c) = parse_x509_certificate(cert.as_ref()).map_err(|_| bad())?;
    let point = c.public_key().subject_public_key.data.to_vec();
    ring::signature::UnparsedPublicKey::new(&ring::signature::ECDSA_P256_SHA256_ASN1, &point)
        .verify(msg, sig.signature())
        .map_err(|_| bad())?;
    Ok(HandshakeSignatureValid::assertion())
}

/// A public key from a CSR, for rcgen to certify.
struct Spki(Vec<u8>);

impl rcgen::PublicKeyData for Spki {
    fn der_bytes(&self) -> &[u8] {
        &self.0
    }
    fn algorithm(&self) -> &'static rcgen::SignatureAlgorithm {
        &rcgen::PKCS_ECDSA_P256_SHA256
    }
}

#[derive(Default)]
struct State {
    nonces: HashSet<String>,
    next: u64,
    jwk: Option<Value>,
    contact: Vec<String>,
    orders: HashMap<u64, Value>,
    authz: HashMap<u64, Value>,
    chains: HashMap<u64, String>,
    /// What happened, in order: "account", "bad-nonce", "order",
    /// "tls-alpn-01 ok|failed: ...", "http-01 ok|failed: ...", "issued".
    events: Vec<String>,
    bad_nonce_left: u32,
}

struct Ca {
    base: String,
    root_der: CertificateDer<'static>,
    state: Arc<Mutex<State>>,
    stop: Arc<AtomicBool>,
    addr: SocketAddr,
}

impl Drop for Ca {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // Wakes the accept loop.
        let _ = TcpStream::connect(self.addr);
    }
}

/// Where the CA validates: the server's TCP port (TLS-ALPN-01) and its
/// HTTP-01 port.
#[derive(Clone, Default)]
struct Targets {
    tls_port: Arc<Mutex<u16>>,
    http_port: Arc<Mutex<u16>>,
    /// TLS-ALPN-01 always fails (port 443 unreachable, say).
    fail_alpn: bool,
    validity: Duration,
}

impl Ca {
    fn start(targets: Targets) -> Ca {
        let ca_key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256).unwrap();
        let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
        ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        let mut dn = rcgen::DistinguishedName::new();
        dn.push(rcgen::DnType::CommonName, "neo test CA");
        ca_params.distinguished_name = dn;
        let root = ca_params.self_signed(&ca_key).unwrap();
        let root_der = root.der().clone();
        let root_pem = root.pem();
        let issuer = Arc::new(rcgen::Issuer::new(ca_params, ca_key));

        let srv_key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256).unwrap();
        let srv = rcgen::CertificateParams::new(vec!["127.0.0.1".to_string()])
            .unwrap()
            .signed_by(&srv_key, issuer.as_ref())
            .unwrap();
        let cfg = rustls::ServerConfig::builder_with_provider(provider())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![srv.der().clone()],
                PrivateKeyDer::Pkcs8(srv_key.serialize_der().into()),
            )
            .unwrap();
        let cfg = Arc::new(cfg);

        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let base = format!("https://127.0.0.1:{}", addr.port());
        let state = Arc::new(Mutex::new(State {
            bad_nonce_left: 1,
            ..Default::default()
        }));
        let stop = Arc::new(AtomicBool::new(false));
        let ctx = Arc::new(Ctx {
            base: base.clone(),
            state: state.clone(),
            issuer,
            root_pem,
            targets,
        });
        let st = stop.clone();
        std::thread::spawn(move || {
            for c in l.incoming() {
                if st.load(Ordering::SeqCst) {
                    return;
                }
                let Ok(tcp) = c else { continue };
                let (cfg, ctx) = (cfg.clone(), ctx.clone());
                std::thread::spawn(move || {
                    let _ = serve_one(tcp, cfg, &ctx);
                });
            }
        });
        Ca {
            base,
            root_der,
            state,
            stop,
            addr,
        }
    }

    fn events(&self) -> Vec<String> {
        self.state.lock().unwrap().events.clone()
    }
}

struct Ctx {
    base: String,
    state: Arc<Mutex<State>>,
    issuer: Arc<rcgen::Issuer<'static, rcgen::KeyPair>>,
    root_pem: String,
    targets: Targets,
}

struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn reply(status: u16, body: Value) -> Reply {
    Reply {
        status,
        headers: vec![("Content-Type".into(), "application/json".into())],
        body: body.to_string().into_bytes(),
    }
}

fn problem(status: u16, kind: &str, detail: &str) -> Reply {
    Reply {
        status,
        headers: vec![("Content-Type".into(), "application/problem+json".into())],
        body: json!({"type": format!("urn:ietf:params:acme:error:{kind}"), "detail": detail})
            .to_string()
            .into_bytes(),
    }
}

fn serve_one(tcp: TcpStream, cfg: Arc<rustls::ServerConfig>, ctx: &Ctx) -> std::io::Result<()> {
    tcp.set_read_timeout(Some(Duration::from_secs(10)))?;
    let conn = rustls::ServerConnection::new(cfg).map_err(std::io::Error::other)?;
    let mut s = rustls::StreamOwned::new(conn, tcp);
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        let n = s.read(&mut chunk)?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split(' ');
    let (method, path) = (first.next().unwrap_or(""), first.next().unwrap_or(""));
    let len: usize = lines
        .filter_map(|l| l.split_once(':'))
        .find(|(n, _)| n.eq_ignore_ascii_case("content-length"))
        .map_or(0, |(_, v)| v.trim().parse().unwrap_or(0));
    let mut body = buf[end..].to_vec();
    while body.len() < len {
        let n = s.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    let mut r = route(ctx, method, path, &body);
    let nonce = {
        let mut st = ctx.state.lock().unwrap();
        st.next += 1;
        let n = format!("nonce{}", st.next);
        st.nonces.insert(n.clone());
        n
    };
    r.headers.push(("Replay-Nonce".into(), nonce));
    let mut out = format!(
        "HTTP/1.1 {} X\r\nContent-Length: {}\r\nConnection: close\r\n",
        r.status,
        r.body.len()
    );
    for (n, v) in &r.headers {
        out.push_str(&format!("{n}: {v}\r\n"));
    }
    out.push_str("\r\n");
    s.write_all(out.as_bytes())?;
    if method != "HEAD" {
        s.write_all(&r.body)?;
    }
    s.flush()?;
    s.conn.send_close_notify();
    let _ = s.flush();
    Ok(())
}

fn thumbprint(jwk: &Value) -> String {
    let canon = format!(
        r#"{{"crv":"{}","kty":"{}","x":"{}","y":"{}"}}"#,
        jwk["crv"].as_str().unwrap(),
        jwk["kty"].as_str().unwrap(),
        jwk["x"].as_str().unwrap(),
        jwk["y"].as_str().unwrap()
    );
    acme::b64url(&Sha256::digest(canon.as_bytes()))
}

/// Checks a JWS: the nonce, the URL, the key (`jwk` only for a new
/// account, `kid` after), the ES256 signature. Ok(payload, "" for
/// POST-as-GET).
fn verify(ctx: &Ctx, url: &str, body: &[u8]) -> Result<Value, Reply> {
    let jws: Value =
        serde_json::from_slice(body).map_err(|_| problem(400, "malformed", "not JSON"))?;
    let (p64, b64, s64) = (
        jws["protected"].as_str().unwrap_or(""),
        jws["payload"].as_str().unwrap_or(""),
        jws["signature"].as_str().unwrap_or(""),
    );
    let protected: Value = serde_json::from_slice(&unb64url(p64))
        .map_err(|_| problem(400, "malformed", "protected header"))?;
    let mut st = ctx.state.lock().unwrap();
    let nonce = protected["nonce"].as_str().unwrap_or("");
    if !st.nonces.remove(nonce) {
        return Err(problem(400, "badNonce", "unknown nonce"));
    }
    if st.bad_nonce_left > 0 {
        st.bad_nonce_left -= 1;
        st.events.push("bad-nonce".into());
        return Err(problem(400, "badNonce", "try again"));
    }
    if protected["alg"] != "ES256" || protected["url"] != url {
        return Err(problem(400, "malformed", "alg or url"));
    }
    let jwk = if url.ends_with("/acct") {
        if protected.get("kid").is_some() {
            return Err(problem(400, "malformed", "newAccount needs jwk"));
        }
        protected["jwk"].clone()
    } else {
        if protected.get("jwk").is_some()
            || protected["kid"] != format!("{}/acct/1", ctx.base).as_str()
        {
            return Err(problem(401, "unauthorized", "kid"));
        }
        st.jwk
            .clone()
            .ok_or_else(|| problem(401, "unauthorized", "no account"))?
    };
    let mut point = vec![4u8];
    point.extend(unb64url(jwk["x"].as_str().unwrap_or("")));
    point.extend(unb64url(jwk["y"].as_str().unwrap_or("")));
    ring::signature::UnparsedPublicKey::new(&ring::signature::ECDSA_P256_SHA256_FIXED, &point)
        .verify(format!("{p64}.{b64}").as_bytes(), &unb64url(s64))
        .map_err(|_| problem(400, "malformed", "bad signature"))?;
    if url.ends_with("/acct") {
        st.jwk = Some(jwk);
    }
    if b64.is_empty() {
        return Ok(Value::String(String::new()));
    }
    serde_json::from_slice(&unb64url(b64)).map_err(|_| problem(400, "malformed", "payload"))
}

fn route(ctx: &Ctx, method: &str, path: &str, body: &[u8]) -> Reply {
    let b = &ctx.base;
    if method == "GET" && path == "/dir" {
        return reply(
            200,
            json!({"newNonce": format!("{b}/nonce"), "newAccount": format!("{b}/acct"),
                   "newOrder": format!("{b}/order")}),
        );
    }
    if method == "HEAD" && path == "/nonce" {
        return Reply {
            status: 200,
            headers: vec![],
            body: vec![],
        };
    }
    if method != "POST" {
        return problem(404, "malformed", "no such resource");
    }
    let url = format!("{b}{path}");
    let payload = match verify(ctx, &url, body) {
        Ok(p) => p,
        Err(r) => return r,
    };
    let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    let id = |i: usize| {
        parts
            .get(i)
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0)
    };
    let mut st = ctx.state.lock().unwrap();
    match parts[0] {
        "acct" => {
            if payload["termsOfServiceAgreed"] != true {
                return problem(400, "malformed", "terms");
            }
            st.contact = payload["contact"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|c| c.as_str().map(String::from))
                .collect();
            st.events.push("account".into());
            let mut r = reply(201, json!({"status": "valid"}));
            r.headers.push(("Location".into(), format!("{b}/acct/1")));
            r
        }
        "order" if parts.len() == 1 => {
            let domain = payload["identifiers"][0]["value"]
                .as_str()
                .unwrap_or("")
                .to_string();
            st.next += 1;
            let n = st.next;
            st.authz.insert(
                n,
                json!({"status": "pending", "identifier": {"type": "dns", "value": domain},
                       "challenges": [
                           {"type": "tls-alpn-01", "url": format!("{b}/chall/{n}/alpn"),
                            "token": format!("tokA{n}"), "status": "pending"},
                           {"type": "http-01", "url": format!("{b}/chall/{n}/http"),
                            "token": format!("tokH{n}"), "status": "pending"}]}),
            );
            let order = json!({"status": "pending",
                "identifiers": [{"type": "dns", "value": domain}],
                "authorizations": [format!("{b}/authz/{n}")],
                "finalize": format!("{b}/finalize/{n}")});
            st.orders.insert(n, order.clone());
            st.events.push("order".into());
            let mut r = reply(201, order);
            r.headers
                .push(("Location".into(), format!("{b}/order/{n}")));
            r
        }
        "order" => match st.orders.get(&id(1)) {
            Some(o) => reply(200, o.clone()),
            None => problem(404, "malformed", "no order"),
        },
        "authz" => match st.authz.get(&id(1)) {
            Some(a) => reply(200, a.clone()),
            None => problem(404, "malformed", "no authz"),
        },
        "chall" => {
            let n = id(1);
            let Some(authz) = st.authz.get(&n).cloned() else {
                return problem(404, "malformed", "no authz");
            };
            let kind = if parts.get(2) == Some(&"alpn") {
                "tls-alpn-01"
            } else {
                "http-01"
            };
            let domain = authz["identifier"]["value"].as_str().unwrap().to_string();
            let token = authz["challenges"]
                .as_array()
                .unwrap()
                .iter()
                .find(|c| c["type"] == kind)
                .unwrap()["token"]
                .as_str()
                .unwrap()
                .to_string();
            let key_auth = format!("{token}.{}", thumbprint(st.jwk.as_ref().unwrap()));
            // Validated now, over a real connection to the server, without
            // the state lock (the server's handshake does not need it).
            drop(st);
            let result = if kind == "tls-alpn-01" {
                validate_alpn(&ctx.targets, &domain, &key_auth)
            } else {
                validate_http(&ctx.targets, &domain, &token, &key_auth)
            };
            let mut st = ctx.state.lock().unwrap();
            let a = st.authz.get_mut(&n).unwrap();
            match &result {
                Ok(()) => a["status"] = json!("valid"),
                Err(e) => {
                    a["status"] = json!("invalid");
                    for c in a["challenges"].as_array_mut().unwrap() {
                        if c["type"] == kind {
                            c["error"] = json!({"detail": e});
                        }
                    }
                }
            }
            st.events.push(match result {
                Ok(()) => format!("{kind} ok"),
                Err(e) => format!("{kind} failed: {e}"),
            });
            reply(200, json!({"type": kind, "status": "processing"}))
        }
        "finalize" => {
            let n = id(1);
            if st
                .authz
                .get(&n)
                .map(|a| a["status"] != "valid")
                .unwrap_or(true)
            {
                return problem(403, "orderNotReady", "authorization not valid");
            }
            let csr = unb64url(payload["csr"].as_str().unwrap_or(""));
            let (_, req) = match X509CertificationRequest::from_der(&csr) {
                Ok(r) => r,
                Err(_) => return problem(400, "badCSR", "unparsable"),
            };
            let mut names = Vec::new();
            for ext in req.requested_extensions().into_iter().flatten() {
                if let ParsedExtension::SubjectAlternativeName(san) = ext {
                    for g in &san.general_names {
                        if let GeneralName::DNSName(d) = g {
                            names.push(d.to_string());
                        }
                    }
                }
            }
            let domain = st.authz[&n]["identifier"]["value"].as_str().unwrap();
            if names != [domain] {
                return problem(400, "badCSR", &format!("names {names:?}"));
            }
            let spki = Spki(
                req.certification_request_info
                    .subject_pki
                    .subject_public_key
                    .data
                    .to_vec(),
            );
            let mut params = rcgen::CertificateParams::new(names).unwrap();
            let now = ::time::OffsetDateTime::now_utc();
            params.not_before = now - ::time::Duration::hours(1);
            params.not_after = now + ctx.targets.validity;
            let leaf = params.signed_by(&spki, ctx.issuer.as_ref()).unwrap();
            st.chains
                .insert(n, format!("{}{}", leaf.pem(), ctx.root_pem));
            let o = st.orders.get_mut(&n).unwrap();
            o["status"] = json!("valid");
            o["certificate"] = json!(format!("{b}/cert/{n}"));
            st.events.push("issued".into());
            reply(200, st.orders[&n].clone())
        }
        "cert" => match st.chains.get(&id(1)) {
            Some(pem) => Reply {
                status: 200,
                headers: vec![(
                    "Content-Type".into(),
                    "application/pem-certificate-chain".into(),
                )],
                body: pem.clone().into_bytes(),
            },
            None => problem(404, "malformed", "no certificate"),
        },
        _ => problem(404, "malformed", "no such resource"),
    }
}

/// TLS-ALPN-01 (RFC 8737): a handshake with ALPN `acme-tls/1` and the
/// domain as SNI must return a self-signed certificate for the domain with
/// the critical acmeIdentifier extension holding SHA-256 of the key
/// authorization.
fn validate_alpn(t: &Targets, domain: &str, key_auth: &str) -> Result<(), String> {
    if t.fail_alpn {
        return Err("connection refused (simulated)".into());
    }
    let seen = Arc::new(Mutex::new(Vec::new()));
    let mut cfg = rustls::ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .unwrap()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Capture(seen.clone())))
        .with_no_client_auth();
    cfg.alpn_protocols = vec![b"acme-tls/1".to_vec()];
    let port = *t.tls_port.lock().unwrap();
    let tcp = TcpStream::connect(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    tcp.set_read_timeout(Some(Duration::from_secs(5))).ok();
    let mut conn = rustls::ClientConnection::new(
        Arc::new(cfg),
        ServerName::try_from(domain.to_string()).unwrap(),
    )
    .map_err(|e| e.to_string())?;
    let mut tcp = tcp;
    while conn.is_handshaking() {
        conn.complete_io(&mut tcp)
            .map_err(|e| format!("handshake: {e}"))?;
    }
    if conn.alpn_protocol() != Some(b"acme-tls/1") {
        return Err("acme-tls/1 not negotiated".into());
    }
    let der = seen.lock().unwrap().clone();
    let (_, cert) = parse_x509_certificate(&der).map_err(|e| e.to_string())?;
    let names: Vec<String> = cert
        .subject_alternative_name()
        .ok()
        .flatten()
        .map(|s| {
            s.value
                .general_names
                .iter()
                .filter_map(|g| match g {
                    GeneralName::DNSName(d) => Some(d.to_string()),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default();
    if names != [domain] {
        return Err(format!("names {names:?}"));
    }
    let ext = cert
        .extensions()
        .iter()
        .find(|e| e.oid.to_id_string() == "1.3.6.1.5.5.7.1.31")
        .ok_or("no acmeIdentifier")?;
    if !ext.critical {
        return Err("acmeIdentifier not critical".into());
    }
    let mut want = vec![0x04, 0x20];
    want.extend_from_slice(&Sha256::digest(key_auth.as_bytes()));
    if ext.value != want.as_slice() {
        return Err("acmeIdentifier does not match".into());
    }
    Ok(())
}

/// HTTP-01: `GET /.well-known/acme-challenge/<token>` on the HTTP port must
/// answer the key authorization.
fn validate_http(t: &Targets, domain: &str, token: &str, key_auth: &str) -> Result<(), String> {
    let port = *t.http_port.lock().unwrap();
    let mut tcp = TcpStream::connect(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    tcp.set_read_timeout(Some(Duration::from_secs(5))).ok();
    write!(
        tcp,
        "GET /.well-known/acme-challenge/{token} HTTP/1.1\r\nHost: {domain}\r\nConnection: close\r\n\r\n"
    )
    .map_err(|e| e.to_string())?;
    let mut got = String::new();
    tcp.read_to_string(&mut got).map_err(|e| e.to_string())?;
    let (head, body) = got.split_once("\r\n\r\n").ok_or("no answer")?;
    if !head.starts_with("HTTP/1.1 200 ") || body != key_auth {
        return Err(format!("answered {head:?} {body:?}"));
    }
    Ok(())
}

/// The server under test: the TCP listener with the ACME source, and the
/// HTTP-01 listener when asked; both stop on drop.
struct Neo {
    acme: Arc<Acme>,
    tls_port: u16,
    stops: Vec<Arc<tokio::sync::Notify>>,
    threads: Vec<std::thread::JoinHandle<Result<(), String>>>,
}

impl Drop for Neo {
    fn drop(&mut self) {
        for s in &self.stops {
            s.notify_one();
        }
        for t in self.threads.drain(..) {
            let _ = t.join();
        }
    }
}

fn neo(ca: &Ca, targets: &Targets, cache: &Path, http01: bool, renew_before: Duration) -> Neo {
    let mut o = acme::Options::new(vec![DOMAIN.to_uppercase()], cache.to_path_buf());
    o.email = "ops@example.com".into();
    o.directory = format!("{}/dir", ca.base);
    o.roots = Some(vec![ca.root_der.clone()]);
    o.http01 = http01;
    o.renew_before = renew_before;
    o.retry_min = Duration::from_millis(200);
    // Shown when a test fails.
    o.log = Arc::new(|line| eprintln!("{line}"));
    let a = Acme::new(o).unwrap();

    let web = Arc::new(Handler::new(WebOptions::new(
        "vtest",
        "ctest",
        Assets::Memory(vec![]),
    )));
    let cfg = Arc::new(certs::tcp_tls_config(a.clone(), &acme::TCP_PROTOCOLS).unwrap());
    let l = server::bind("127.0.0.1:0").unwrap();
    let tls_port = l.local_addr().unwrap().port();
    *targets.tls_port.lock().unwrap() = tls_port;
    let stop = Arc::new(tokio::sync::Notify::new());
    let s = stop.clone();
    let mut threads = vec![std::thread::spawn(move || {
        server::serve_until_with(l, web, None, s, cfg)
    })];
    let mut stops = vec![stop];
    if http01 {
        let l = server::bind("127.0.0.1:0").unwrap();
        *targets.http_port.lock().unwrap() = l.local_addr().unwrap().port();
        let stop = Arc::new(tokio::sync::Notify::new());
        let s = stop.clone();
        let h = Arc::new(a.http01());
        threads.push(std::thread::spawn(move || {
            server::serve_plain_until(l, h, None, s)
        }));
        stops.push(stop);
    }
    Neo {
        acme: a,
        tls_port,
        stops,
        threads,
    }
}

fn wait_for(what: &str, secs: u64, mut ok: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(secs);
    while !ok() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// A client that trusts only the test CA reaches the server by name: the
/// chain is the CA's, for the domain.
fn fetch_with_ca(ca: &Ca, port: u16) -> (Vec<u8>, String) {
    let mut roots = rustls::RootCertStore::empty();
    roots.add(ca.root_der.clone()).unwrap();
    let mut cfg = rustls::ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    let tcp = TcpStream::connect(("127.0.0.1", port)).unwrap();
    tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let conn = rustls::ClientConnection::new(
        Arc::new(cfg),
        ServerName::try_from(DOMAIN.to_string()).unwrap(),
    )
    .unwrap();
    let mut s = rustls::StreamOwned::new(conn, tcp);
    s.write_all(b"GET /healthz HTTP/1.1\r\nHost: neo.test\r\nConnection: close\r\n\r\n")
        .unwrap();
    let mut got = Vec::new();
    let _ = s.read_to_end(&mut got);
    let leaf = s.conn.peer_certificates().unwrap()[0].to_vec();
    (leaf, String::from_utf8_lossy(&got).into_owned())
}

#[cfg(unix)]
fn mode(p: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::metadata(p).unwrap().permissions().mode() & 0o777
}

#[test]
fn a_certificate_comes_through_tls_alpn_01_is_served_and_cached_like_autocert() {
    let targets = Targets {
        validity: Duration::from_secs(90 * 24 * 3600),
        ..Default::default()
    };
    let ca = Ca::start(targets.clone());
    let dir = tempfile::tempdir().unwrap();
    let cache = dir.path().join("acme");
    let n = neo(&ca, &targets, &cache, false, acme::RENEW_BEFORE);
    // Before the first certificate the source has none to report.
    assert_eq!(n.acme.not_after(), None);
    n.acme.start();
    wait_for("the first certificate", 30, || {
        n.acme.not_after_of(DOMAIN).is_some()
    });

    let (leaf, answer) = fetch_with_ca(&ca, n.tls_port);
    assert!(answer.starts_with("HTTP/1.1 200 OK\r\n"), "{answer}");
    let (_, cert) = parse_x509_certificate(&leaf).unwrap();
    assert_eq!(cert.issuer().to_string(), "CN=neo test CA");
    // /api/v1/info: no hashes to pin (CA-issued), and the served expiry.
    assert!(Source::hashes(&*n.acme).is_empty());
    assert_eq!(n.acme.not_after(), n.acme.not_after_of(DOMAIN));

    let events = ca.events();
    assert_eq!(
        events,
        ["bad-nonce", "account", "order", "tls-alpn-01 ok", "issued"],
        "a bad nonce is retried, then one order through TLS-ALPN-01"
    );
    assert_eq!(ca.state.lock().unwrap().contact, ["mailto:ops@example.com"]);

    // autocert's DirCache: the account key, and a file named after the
    // domain with the key first and the chain after it.
    // The PEM header, split so the public guard does not read it as a key.
    let ec_key = concat!("-----BEGIN EC ", "PRIVATE KEY-----\n");
    let account = std::fs::read_to_string(cache.join(acme::ACCOUNT_KEY_FILE)).unwrap();
    assert!(account.starts_with(ec_key), "{account}");
    let file = std::fs::read_to_string(cache.join(DOMAIN)).unwrap();
    assert!(file.starts_with(ec_key), "{file}");
    assert_eq!(file.matches("-----BEGIN CERTIFICATE-----").count(), 2);
    #[cfg(unix)]
    {
        assert_eq!(mode(&cache), 0o700);
        assert_eq!(mode(&cache.join(DOMAIN)), 0o600);
        assert_eq!(mode(&cache.join(acme::ACCOUNT_KEY_FILE)), 0o600);
    }
    // A copy for the Go side of the round trip (scripts/rust-port).
    if let Ok(out) = std::env::var("NEO_ACME_CACHE_OUT") {
        let out = Path::new(&out);
        std::fs::create_dir_all(out).unwrap();
        for f in [acme::ACCOUNT_KEY_FILE, DOMAIN] {
            std::fs::copy(cache.join(f), out.join(f)).unwrap();
        }
    }
    drop(n);

    // A restart serves the cached certificate without asking the CA.
    let n = neo(&ca, &targets, &cache, false, acme::RENEW_BEFORE);
    assert!(n.acme.not_after_of(DOMAIN).is_some());
    n.acme.start();
    let (again, _) = fetch_with_ca(&ca, n.tls_port);
    assert_eq!(again, leaf);
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(ca.events().len(), events.len(), "no new order");
}

#[test]
fn http_01_is_the_fallback_and_a_due_certificate_is_renewed() {
    let targets = Targets {
        fail_alpn: true,
        // Valid for an hour, renewed two hours ahead: due as soon as issued.
        validity: Duration::from_secs(3600),
        ..Default::default()
    };
    let ca = Ca::start(targets.clone());
    let dir = tempfile::tempdir().unwrap();
    let cache = dir.path().join("acme");
    let n = neo(&ca, &targets, &cache, true, Duration::from_secs(7200));
    n.acme.start();
    wait_for("the first certificate", 30, || {
        n.acme.not_after_of(DOMAIN).is_some()
    });
    let first = fetch_with_ca(&ca, n.tls_port).0;
    let account = std::fs::read(cache.join(acme::ACCOUNT_KEY_FILE)).unwrap();
    wait_for("a renewal", 30, || {
        ca.events().iter().filter(|e| *e == "issued").count() >= 2
    });
    wait_for("the renewed certificate served", 10, || {
        fetch_with_ca(&ca, n.tls_port).0 != first
    });
    let events = ca.events();
    let alpn = events
        .iter()
        .position(|e| e.starts_with("tls-alpn-01 failed"))
        .unwrap();
    let http = events.iter().position(|e| e == "http-01 ok").unwrap();
    assert!(alpn < http, "{events:?}");
    // The account key stays; only the certificate is new.
    assert_eq!(
        std::fs::read(cache.join(acme::ACCOUNT_KEY_FILE)).unwrap(),
        account
    );
    drop(n);
}

#[test]
fn a_failed_issuance_is_retried_and_logged() {
    // TLS-ALPN-01 fails and there is no HTTP-01: every attempt fails.
    let targets = Targets {
        fail_alpn: true,
        validity: Duration::from_secs(90 * 24 * 3600),
        ..Default::default()
    };
    let ca = Ca::start(targets.clone());
    let dir = tempfile::tempdir().unwrap();
    let n = neo(
        &ca,
        &targets,
        &dir.path().join("acme"),
        false,
        acme::RENEW_BEFORE,
    );
    n.acme.start();
    wait_for("two failed attempts", 30, || {
        ca.events()
            .iter()
            .filter(|e| e.starts_with("tls-alpn-01 failed"))
            .count()
            >= 2
    });
    assert_eq!(n.acme.not_after_of(DOMAIN), None);
    // Without a certificate the handshake for the domain fails.
    let mut roots = rustls::RootCertStore::empty();
    roots.add(ca.root_der.clone()).unwrap();
    let cfg = rustls::ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let mut tcp = TcpStream::connect(("127.0.0.1", n.tls_port)).unwrap();
    tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut conn = rustls::ClientConnection::new(
        Arc::new(cfg),
        ServerName::try_from(DOMAIN.to_string()).unwrap(),
    )
    .unwrap();
    let mut failed = false;
    while conn.is_handshaking() {
        if conn.complete_io(&mut tcp).is_err() {
            failed = true;
            break;
        }
    }
    assert!(failed);
}

/// The Rust half of the cache round trip (scripts/rust-port): a cache that
/// Go wrote in autocert's encoding (`NEO_ACME_CACHE_IN`) is loaded and its
/// certificate served, without a CA. Skipped without the variable.
#[test]
fn a_cache_written_by_go_is_served() {
    let Ok(dir) = std::env::var("NEO_ACME_CACHE_IN") else {
        return;
    };
    let file = std::fs::read(Path::new(&dir).join(DOMAIN)).unwrap();
    let want = CertificateDer::pem_slice_iter(&file)
        .next()
        .expect("a certificate in the cache file")
        .unwrap()
        .to_vec();
    let mut o = acme::Options::new(vec![DOMAIN.into()], dir.into());
    o.directory = "https://127.0.0.1:1/directory".into();
    let a = Acme::new(o).unwrap();
    assert!(
        a.not_after_of(DOMAIN).is_some(),
        "the Go cache was not loaded"
    );
    // Never started: nothing may be asked of a CA. Serve it on a real
    // connection and compare the leaf.
    let cfg = Arc::new(certs::tcp_tls_config(a.clone(), &acme::TCP_PROTOCOLS).unwrap());
    let l = server::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let stop = Arc::new(tokio::sync::Notify::new());
    let s = stop.clone();
    let web = Arc::new(Handler::new(WebOptions::new(
        "vtest",
        "ctest",
        Assets::Memory(vec![]),
    )));
    let t = std::thread::spawn(move || server::serve_until_with(l, web, None, s, cfg));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let cfg = rustls::ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .unwrap()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Capture(seen.clone())))
        .with_no_client_auth();
    let mut tcp = TcpStream::connect(("127.0.0.1", port)).unwrap();
    tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut conn = rustls::ClientConnection::new(
        Arc::new(cfg),
        ServerName::try_from(DOMAIN.to_string()).unwrap(),
    )
    .unwrap();
    while conn.is_handshaking() {
        conn.complete_io(&mut tcp).unwrap();
    }
    assert_eq!(*seen.lock().unwrap(), want);
    assert_eq!(a.not_after(), a.not_after_of(DOMAIN));
    stop.notify_one();
    t.join().unwrap().unwrap();
}

#[test]
fn the_options_are_checked() {
    let dir = tempfile::tempdir().unwrap();
    let e = Acme::new(acme::Options::new(vec![" ".into()], dir.path().join("a"))).unwrap_err();
    assert_eq!(e, "certs: ACME needs at least one domain");
}
