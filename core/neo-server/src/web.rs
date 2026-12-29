//! The HTTP side, answered the way the Go server's handler does it
//! (server/internal/web/handler.go and the `net/http` pieces it relies on):
//!
//! * `GET /healthz`: status, version, commit, sessions, uptime, store state;
//! * `GET /api/v1/info`: what a client needs to connect, CORS `*`;
//! * `/api/...` anything else: a JSON 404;
//! * everything else is the single-page app: a file of the build, or
//!   `index.html` for a client route (a path without an extension), a real
//!   404 for a missing asset, with the same security headers, cache rules,
//!   gzip for text and WebAssembly, `Content-Type`, `Last-Modified`, ranges
//!   and redirects of cleaned paths as `http.ServeMux` and `http.ServeContent`
//!   do them.
//!
//! Not served here: the WebSocket relay (`/neo/v1/ws`, answered by
//! `relay.rs` before a request reaches this module; `info` carries
//! `"relay":{"url":"/neo/v1/ws"}` when `Options::relay` is set) and
//! WebTransport (`/neo/v1`, served on UDP by `quic.rs`; `info` carries its
//! certificate hashes and expiry when `Options::certs` is set). Every answer
//! carries `Options::alt_svc` (`h3=":PORT"; ma=86400` in the binary), and
//! plain HTTP/3 requests reach this module too (`quic::WebH3`). A request for
//! a transport path that reaches this module anyway gets the app's
//! `index.html`. Several byte ranges at once are answered with
//! `multipart/byteranges`, as `http.ServeContent` does.

use std::borrow::Cow;
use std::collections::HashMap;
use std::io::Write as _;
use std::ops::Deref;
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use crate::assets::Assets;

/// The WebTransport endpoint advertised in `/api/v1/info` (Go: `SessionPath`).
pub const SESSION_PATH: &str = "/neo/v1";
/// The wire major version in `/api/v1/info`.
pub const PROTOCOL_VERSION: u32 = 1;
/// The file the web build writes beside `index.html` with its build id.
pub const UI_BUILD_FILE: &str = "ui-build.json";

/// A response body: an embedded asset is sent without copying it.
pub enum Body {
    Static(&'static [u8]),
    Shared(Arc<Vec<u8>>),
    Owned(Vec<u8>),
}

impl Deref for Body {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        match self {
            Body::Static(b) => b,
            Body::Shared(b) => b,
            Body::Owned(b) => b,
        }
    }
}

pub struct Response {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Body,
}

impl Response {
    pub fn reason(&self) -> &'static str {
        match self.status {
            200 => "OK",
            204 => "No Content",
            206 => "Partial Content",
            302 => "Found",
            307 => "Temporary Redirect",
            304 => "Not Modified",
            400 => "Bad Request",
            403 => "Forbidden",
            404 => "Not Found",
            405 => "Method Not Allowed",
            412 => "Precondition Failed",
            416 => "Requested Range Not Satisfiable",
            429 => "Too Many Requests",
            500 => "Internal Server Error",
            503 => "Service Unavailable",
            _ => "",
        }
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    /// Sets a header, replacing one of that name (`Header().Set`).
    fn set(&mut self, name: &'static str, value: impl Into<String>) {
        let value = value.into();
        match self.headers.iter_mut().find(|(n, _)| *n == name) {
            Some(h) => h.1 = value,
            None => self.headers.push((name, value)),
        }
    }
}

/// One parsed request: the request line and the headers.
pub struct Request<'a> {
    pub method: &'a str,
    /// The request target as sent: path and query.
    pub target: &'a str,
    pub headers: Vec<(String, String)>,
}

impl Request<'_> {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

pub struct Options {
    pub name: String,
    pub version: String,
    pub commit: String,
    /// Overrides the advertised base URL (`-public-url`).
    pub public_url: String,
    pub password_required: bool,
    pub max_users: u32,
    pub assets: Assets,
    pub started: Instant,
    /// Sent on every response when set (`h3=":8443"; ma=86400`).
    pub alt_svc: Option<String>,
    /// The name and user limit in effect now (an admin may change them while
    /// the server runs); replaces `name` and `max_users` when set.
    pub live: Option<Box<dyn Fn() -> (String, u32) + Send + Sync>>,
    pub sessions: Option<Box<dyn Fn() -> usize + Send + Sync>>,
    pub store_ok: Option<Box<dyn Fn() -> bool + Send + Sync>>,
    /// The QUIC certificates a browser should pin (SHA-256 digests of the DER,
    /// current first) and the current one's expiry: `certHashes` and
    /// `certNotAfter` of `/api/v1/info` (Go: `Options.Certs`).
    pub certs: Option<CertInfo>,
    /// The WebSocket relay is mounted: `/api/v1/info` has `"relay":{"url":
    /// "/neo/v1/ws"}` (relative to the origin that answered).
    pub relay: bool,
}

/// The current QUIC certificate hashes and the current one's expiry.
pub type CertInfo = Box<dyn Fn() -> (Vec<[u8; 32]>, Option<SystemTime>) + Send + Sync>;

impl Options {
    pub fn new(version: &str, commit: &str, assets: Assets) -> Options {
        Options {
            name: "mumble-neo".into(),
            version: version.into(),
            commit: commit.into(),
            public_url: String::new(),
            password_required: false,
            max_users: 100,
            assets,
            started: Instant::now(),
            alt_svc: None,
            live: None,
            sessions: None,
            store_ok: None,
            certs: None,
            relay: false,
        }
    }
}

pub struct Handler {
    opts: Options,
    static_ok: bool,
    ui_build: String,
    gzipped: Mutex<HashMap<String, Arc<Vec<u8>>>>,
}

impl Handler {
    pub fn new(mut opts: Options) -> Handler {
        opts.public_url = opts.public_url.trim_end_matches('/').to_string();
        let static_ok = opts.assets.built();
        let ui_build = if static_ok {
            ui_build(&opts.assets)
        } else {
            String::new()
        };
        Handler {
            opts,
            static_ok,
            ui_build,
            gzipped: Mutex::new(HashMap::new()),
        }
    }

    /// The build id of the app being served ("" without one).
    pub fn ui_build(&self) -> &str {
        &self.ui_build
    }

    pub fn respond(&self, req: &Request) -> Response {
        let mut r = self.route(req);
        // Go sets Alt-Svc in a wrapper around its handler; an undecodable URL
        // is answered by net/http before any handler runs, without it.
        let raw_path = req.target.split('?').next().unwrap_or("");
        if let Some(a) = &self.opts.alt_svc
            && percent_decode(raw_path).is_some()
        {
            r.set("Alt-Svc", a.clone());
        }
        r
    }

    fn route(&self, req: &Request) -> Response {
        let (raw_path, query) = match req.target.split_once('?') {
            Some((p, q)) => (p, Some(q)),
            None => (req.target, None),
        };
        let Some(path) = percent_decode(raw_path) else {
            // net/http answers an undecodable URL itself, before any handler.
            return Response {
                status: 400,
                headers: vec![("Content-Type", "text/plain; charset=utf-8".into())],
                body: Body::Static(b"400 Bad Request"),
            };
        };
        // http.ServeMux: a path that is not clean is redirected to the clean one,
        // and "/api" to "/api/" (the subtree pattern).
        let clean_path = clean_url_path(&path);
        let target = if clean_path != path {
            Some(clean_path.clone())
        } else if path == "/api" {
            Some("/api/".to_string())
        } else {
            None
        };
        if let Some(t) = target {
            return redirect(req.method, &t, query);
        }
        match path.as_str() {
            "/healthz" => self.health(req),
            "/api/v1/info" => self.info(req),
            // Reached over HTTP/2 and HTTP/3 only (HTTP/1.1 hands the path to
            // the relay before this handler): no WebSocket upgrade there, so
            // Go's relay handler refuses the request.
            crate::relay::RELAY_PATH if self.opts.relay => Response {
                status: 400,
                headers: vec![
                    ("Content-Type", "text/plain; charset=utf-8".into()),
                    ("X-Content-Type-Options", "nosniff".into()),
                ],
                body: Body::Static(b"WebSocket only\n"),
            },
            p if p.starts_with("/api/") => json(404, r#"{"error":"not found"}"#.into(), vec![]),
            _ => self.spa(req, &path),
        }
    }

    fn health(&self, req: &Request) -> Response {
        if req.method != "GET" && req.method != "HEAD" {
            return method_not_allowed("GET, HEAD", vec![]);
        }
        let store_ok = self.opts.store_ok.as_ref().is_none_or(|f| f());
        let sessions = self.opts.sessions.as_ref().map_or(0, |f| f());
        let body = format!(
            r#"{{"status":{},"version":{},"commit":{},"sessions":{},"uptime_s":{},"store_ok":{}}}"#,
            json_str(if store_ok { "ok" } else { "degraded" }),
            json_str(&self.opts.version),
            json_str(&self.opts.commit),
            sessions,
            self.opts.started.elapsed().as_secs(),
            store_ok
        );
        json(
            if store_ok { 200 } else { 503 },
            body,
            vec![("Cache-Control", "no-store".into())],
        )
    }

    fn info(&self, req: &Request) -> Response {
        let base_headers = || {
            vec![
                ("Access-Control-Allow-Origin", "*".to_string()),
                ("Cache-Control", "no-store".to_string()),
            ]
        };
        match req.method {
            "GET" | "HEAD" => {}
            "OPTIONS" => {
                let mut headers = base_headers();
                headers.push(("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS".into()));
                headers.push(("Access-Control-Allow-Headers", "Content-Type".into()));
                headers.push(("Access-Control-Max-Age", "600".into()));
                return Response {
                    status: 204,
                    headers,
                    body: Body::Static(b""),
                };
            }
            _ => return method_not_allowed("GET, HEAD, OPTIONS", base_headers()),
        }
        json(200, self.info_json(req), base_headers())
    }

    /// The body of `/api/v1/info`, fields in Go's struct order.
    fn info_json(&self, req: &Request) -> String {
        let base = if self.opts.public_url.is_empty() {
            format!("https://{}", req.header("Host").unwrap_or(""))
        } else {
            self.opts.public_url.clone()
        };
        let (name, max_users) = match &self.opts.live {
            Some(f) => f(),
            None => (self.opts.name.clone(), self.opts.max_users),
        };
        let (hashes, not_after) = match &self.opts.certs {
            Some(f) => f(),
            None => (Vec::new(), None),
        };
        let hashes: Vec<String> = hashes
            .iter()
            .map(|h| json_str(&crate::certs::base64(h)))
            .collect();
        // Omitted when unknown, as Go's `omitempty`.
        let not_after = not_after
            .map(|t| format!(r#","certNotAfter":{}"#, json_str(&crate::certs::rfc3339(t))))
            .unwrap_or_default();
        // Relative: the relay is on the TCP origin that answered, never on
        // -public-url, which names the QUIC address.
        let relay = if self.opts.relay {
            format!(
                r#","relay":{{"url":{}}}"#,
                json_str(crate::relay::RELAY_PATH)
            )
        } else {
            String::new()
        };
        let mut s = format!(
            r#"{{"name":{},"version":{},"protocol":{PROTOCOL_VERSION},"webtransport":{{"url":{},"certHashes":[{}]{not_after}}}{relay},"passwordRequired":{},"maxUsers":{max_users}"#,
            json_str(&name),
            json_str(&self.opts.version),
            json_str(&format!("{base}{SESSION_PATH}")),
            hashes.join(","),
            self.opts.password_required,
        );
        if !self.ui_build.is_empty() {
            s.push_str(&format!(r#","ui":{}"#, json_str(&self.ui_build)));
        }
        s.push('}');
        s
    }

    /// The single-page app.
    fn spa(&self, req: &Request, path: &str) -> Response {
        let mut r = self.spa_inner(req, path);
        // Every page the app handler serves carries these (Go: securityHeaders).
        for (n, v) in SECURITY_HEADERS {
            r.set(n, v);
        }
        r
    }

    fn spa_inner(&self, req: &Request, path: &str) -> Response {
        if req.method != "GET" && req.method != "HEAD" {
            return method_not_allowed("GET, HEAD", vec![]);
        }
        if !self.static_ok {
            return Response {
                status: 200,
                headers: vec![
                    ("Cache-Control", "no-store".into()),
                    ("Content-Type", "text/html; charset=utf-8".into()),
                ],
                body: Body::Static(NOT_BUILT_PAGE.as_bytes()),
            };
        }
        let mut name = clean_path(&format!("/{path}"))
            .trim_start_matches('/')
            .to_string();
        if name.is_empty() {
            name = "index.html".into();
        }
        if self.opts.assets.file(&name).is_some() {
            return self.serve_file(req, &name);
        }
        // A missing asset is a real 404 (a stale tab asking for an old hashed
        // bundle must not get HTML back); anything else is a client route.
        if !ext(&name).is_empty() {
            return plain(404, "404 page not found");
        }
        self.serve_file(req, "index.html")
    }

    fn serve_file(&self, req: &Request, name: &str) -> Response {
        let Some(file) = self.opts.assets.file(name) else {
            return plain(500, "internal error");
        };
        let mut headers: Vec<(&'static str, String)> = vec![(
            "Cache-Control",
            if name.starts_with("assets/") {
                // Vite content-hashes everything under assets/.
                "public, max-age=31536000, immutable"
            } else {
                "no-cache"
            }
            .into(),
        )];
        let mut body = match file.data {
            Cow::Borrowed(b) => Body::Static(b),
            Cow::Owned(v) => Body::Owned(v),
        };
        if compressible(name, body.len()) {
            headers.push(("Vary", "Accept-Encoding".into()));
            if accepts_gzip(req.header("Accept-Encoding").unwrap_or("")) {
                // The type comes from the file, not from its gzip: sniffing
                // the compressed bytes would send a `.txt` or `.map` as
                // application/x-gzip beside `Content-Encoding: gzip`, and a
                // browser would offer a download (Go's `serveFile` does the same).
                let ct = mime_by_ext(name).map_or_else(|| sniff(&body), |s| s.to_string());
                headers.push(("Content-Type", ct));
                body = Body::Shared(self.gzip(name, &body));
                headers.push(("Content-Encoding", "gzip".into()));
            }
        }
        serve_content(req, name, file.modified, headers, body)
    }

    /// The gzip of file `name`, made on the first request (the files never change).
    fn gzip(&self, name: &str, b: &[u8]) -> Arc<Vec<u8>> {
        if let Some(v) = self
            .gzipped
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(name)
        {
            return v.clone();
        }
        let mut z = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
        z.write_all(b).expect("gzip to memory");
        let out = Arc::new(z.finish().expect("gzip to memory"));
        self.gzipped
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(name.to_string())
            .or_insert(out)
            .clone()
    }
}

/// The server name and user limit in effect: an admin's stored setting
/// (`server-name`, `max-users` in the config table) wins over the flag, one
/// that no longer fits its limits is skipped (Go: `Config.WithStored`).
pub fn live_settings(
    stored: Option<&std::collections::BTreeMap<String, String>>,
    flag_name: &str,
    flag_max_users: u32,
) -> (String, u32) {
    let mut name = flag_name.to_string();
    let mut max = flag_max_users;
    if let Some(s) = stored {
        if let Some(n) = s.get("server-name")
            && !n.trim().is_empty()
            && n.len() <= 128
        {
            name = n.clone();
        }
        if let Some(m) = s.get("max-users").and_then(|m| m.parse::<u32>().ok())
            && (1..=100_000).contains(&m)
        {
            max = m;
        }
    }
    (name, max)
}

/// The app's build id from `ui-build.json` (`{"id": "<hex>"}`), or "" when it
/// has none: no file, malformed, over 64 bytes, or a character outside
/// `[0-9A-Za-z_-]` (Go: `UIBuild`).
pub fn ui_build(assets: &Assets) -> String {
    let Some(f) = assets.file(UI_BUILD_FILE) else {
        return String::new();
    };
    let Some(id) = json_string_field(&f.data, "id") else {
        return String::new();
    };
    if id.len() > 64
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return String::new();
    }
    id
}

/// `{"<field>": "<string>"}` from a JSON object, the value of one string field.
fn json_string_field(data: &[u8], field: &str) -> Option<String> {
    let text = std::str::from_utf8(data).ok()?;
    let v = mini_json::parse(text)?;
    match v {
        mini_json::Value::Object(o) => o.into_iter().find_map(|(k, v)| match v {
            mini_json::Value::String(s) if k == field => Some(s),
            _ => None,
        }),
        _ => None,
    }
}

/// The few JSON values `ui-build.json` can hold; enough to read one string
/// field and to tell malformed input (Go's `json.Unmarshal` fails on it).
mod mini_json {
    pub enum Value {
        Null,
        Bool,
        Number,
        String(String),
        Array,
        Object(Vec<(String, Value)>),
    }

    pub fn parse(s: &str) -> Option<Value> {
        let b = s.as_bytes();
        let mut i = 0;
        let v = value(b, &mut i, 0)?;
        ws(b, &mut i);
        (i == b.len()).then_some(v)
    }

    fn ws(b: &[u8], i: &mut usize) {
        while *i < b.len() && matches!(b[*i], b' ' | b'\t' | b'\n' | b'\r') {
            *i += 1;
        }
    }

    fn value(b: &[u8], i: &mut usize, depth: usize) -> Option<Value> {
        if depth > 64 {
            return None;
        }
        ws(b, i);
        match *b.get(*i)? {
            b'{' => {
                *i += 1;
                let mut o = Vec::new();
                ws(b, i);
                if b.get(*i) == Some(&b'}') {
                    *i += 1;
                    return Some(Value::Object(o));
                }
                loop {
                    ws(b, i);
                    let k = string(b, i)?;
                    ws(b, i);
                    if *b.get(*i)? != b':' {
                        return None;
                    }
                    *i += 1;
                    o.push((k, value(b, i, depth + 1)?));
                    ws(b, i);
                    match *b.get(*i)? {
                        b',' => *i += 1,
                        b'}' => {
                            *i += 1;
                            return Some(Value::Object(o));
                        }
                        _ => return None,
                    }
                }
            }
            b'[' => {
                *i += 1;
                ws(b, i);
                if b.get(*i) == Some(&b']') {
                    *i += 1;
                    return Some(Value::Array);
                }
                loop {
                    value(b, i, depth + 1)?;
                    ws(b, i);
                    match *b.get(*i)? {
                        b',' => *i += 1,
                        b']' => {
                            *i += 1;
                            return Some(Value::Array);
                        }
                        _ => return None,
                    }
                }
            }
            b'"' => string(b, i).map(Value::String),
            b't' => lit(b, i, "true", Value::Bool),
            b'f' => lit(b, i, "false", Value::Bool),
            b'n' => lit(b, i, "null", Value::Null),
            b'-' | b'0'..=b'9' => {
                let st = *i;
                while *i < b.len()
                    && matches!(b[*i], b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9')
                {
                    *i += 1;
                }
                std::str::from_utf8(&b[st..*i])
                    .ok()?
                    .parse::<f64>()
                    .ok()
                    .map(|_| Value::Number)
            }
            _ => None,
        }
    }

    fn lit(b: &[u8], i: &mut usize, word: &str, v: Value) -> Option<Value> {
        if b[*i..].starts_with(word.as_bytes()) {
            *i += word.len();
            Some(v)
        } else {
            None
        }
    }

    fn string(b: &[u8], i: &mut usize) -> Option<String> {
        if *b.get(*i)? != b'"' {
            return None;
        }
        *i += 1;
        let mut out = String::new();
        loop {
            let c = *b.get(*i)?;
            *i += 1;
            match c {
                b'"' => return Some(out),
                b'\\' => {
                    let e = *b.get(*i)?;
                    *i += 1;
                    match e {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let h = std::str::from_utf8(b.get(*i..*i + 4)?).ok()?;
                            *i += 4;
                            out.push(
                                char::from_u32(u32::from_str_radix(h, 16).ok()?)
                                    .unwrap_or('\u{fffd}'),
                            );
                        }
                        _ => return None,
                    }
                }
                c if c < 0x20 => return None,
                _ => {
                    // Copy one UTF-8 sequence.
                    let st = *i - 1;
                    let len = match c {
                        0..=0x7f => 1,
                        0xc0..=0xdf => 2,
                        0xe0..=0xef => 3,
                        _ => 4,
                    };
                    *i = st + len;
                    out.push_str(std::str::from_utf8(b.get(st..*i)?).ok()?);
                }
            }
        }
    }
}

// --- ServeContent -----------------------------------------------------------

/// `http.ServeContent`: `Content-Type` from the extension or the content,
/// `Last-Modified` and the conditional and range requests, `Accept-Ranges`,
/// `Content-Length` (the server adds it from the body).
fn serve_content(
    req: &Request,
    name: &str,
    modified: Option<SystemTime>,
    mut headers: Vec<(&'static str, String)>,
    body: Body,
) -> Response {
    let mod_secs = modified
        .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64);
    if let Some(s) = mod_secs.filter(|s| *s > 0) {
        headers.push(("Last-Modified", http_date_secs(s)));
    }
    // Preconditions (there is no ETag): If-Unmodified-Since, If-Modified-Since, If-Range.
    if let (Some(ms), Some(v)) = (mod_secs, req.header("If-Unmodified-Since"))
        && let Some(t) = parse_http_date(v)
        && ms > t
    {
        // Go answers with the headers set so far (cache rules, Last-Modified).
        return Response {
            status: 412,
            headers,
            body: Body::Static(b""),
        };
    }
    if let (Some(ms), Some(v)) = (mod_secs, req.header("If-Modified-Since"))
        && ms > 0
        && let Some(t) = parse_http_date(v)
        && ms <= t
    {
        headers.retain(|(n, _)| !matches!(*n, "Content-Encoding" | "Content-Length"));
        return Response {
            status: 304,
            headers,
            body: Body::Static(b""),
        };
    }
    let mut range = req.header("Range");
    if let Some(ir) = req.header("If-Range") {
        let same = parse_http_date(ir).is_some_and(|t| Some(t) == mod_secs);
        if !same {
            range = None;
        }
    }
    if !headers.iter().any(|(n, _)| *n == "Content-Type") {
        let ct = mime_by_ext(name).map_or_else(|| sniff(&body), |s| s.to_string());
        headers.push(("Content-Type", ct));
    }
    headers.push(("Accept-Ranges", "bytes".into()));

    let size = body.len() as u64;
    let mut status = 200;
    let mut body = body;
    if let Some(spec) = range {
        match parse_range(spec, size) {
            RangeSpec::None => {}
            RangeSpec::One(a, b) => {
                status = 206;
                headers.push(("Content-Range", format!("bytes {a}-{b}/{size}")));
                body = Body::Owned(body[a as usize..=b as usize].to_vec());
            }
            RangeSpec::Many(ranges) => {
                status = 206;
                let ctype = headers
                    .iter()
                    .find(|(n, _)| *n == "Content-Type")
                    .map(|(_, v)| v.clone())
                    .unwrap_or_default();
                let boundary = random_boundary();
                body = Body::Owned(multipart_byteranges(
                    &body, &ranges, size, &ctype, &boundary,
                ));
                headers.retain(|(n, _)| *n != "Content-Type");
                headers.push((
                    "Content-Type",
                    format!("multipart/byteranges; boundary={boundary}"),
                ));
            }
            RangeSpec::NoOverlap => {
                let mut r = plain(416, "invalid range: failed to overlap");
                r.set("Content-Range", format!("bytes */{size}"));
                return r;
            }
            RangeSpec::Invalid => return plain(416, "invalid range"),
        }
    }
    Response {
        status,
        headers,
        body,
    }
}

enum RangeSpec {
    None,
    One(u64, u64),
    /// Several ranges, inclusive, in the order asked: a `multipart/byteranges` answer.
    Many(Vec<(u64, u64)>),
    NoOverlap,
    Invalid,
}

/// A `multipart/byteranges` body as Go's `mime/multipart` writer makes it for
/// `http.ServeContent`: each part `--boundary`, its `Content-Range` and
/// `Content-Type` (sorted, as Go writes header keys), a blank line and the
/// bytes; parts after the first start with CRLF; `CRLF--boundary--CRLF` ends it.
fn multipart_byteranges(
    data: &[u8],
    ranges: &[(u64, u64)],
    size: u64,
    ctype: &str,
    boundary: &str,
) -> Vec<u8> {
    let mut out = Vec::new();
    for (i, (a, b)) in ranges.iter().enumerate() {
        if i > 0 {
            out.extend_from_slice(b"\r\n");
        }
        out.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Range: bytes {a}-{b}/{size}\r\nContent-Type: {ctype}\r\n\r\n"
            )
            .as_bytes(),
        );
        out.extend_from_slice(&data[*a as usize..=*b as usize]);
    }
    out.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    out
}

/// A multipart boundary like Go's `randomBoundary`: 30 random bytes in hex.
fn random_boundary() -> String {
    let mut b = [0u8; 30];
    getrandom::fill(&mut b).expect("system randomness");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// `Range: bytes=...` for a file of `size` bytes (Go: `parseRange`).
fn parse_range(s: &str, size: u64) -> RangeSpec {
    if s.is_empty() {
        return RangeSpec::None;
    }
    let Some(specs) = s.strip_prefix("bytes=") else {
        return RangeSpec::Invalid;
    };
    let mut out = Vec::new();
    let mut no_overlap = false;
    for part in specs.split(',') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        let Some((start, end)) = part.split_once('-') else {
            return RangeSpec::Invalid;
        };
        let (start, end) = (start.trim(), end.trim());
        let digits = |t: &str| !t.is_empty() && t.bytes().all(|c| c.is_ascii_digit());
        if start.is_empty() {
            // "-n": the last n bytes.
            if !digits(end) {
                return RangeSpec::Invalid;
            }
            let Ok(n) = end.parse::<u64>() else {
                return RangeSpec::Invalid;
            };
            if n == 0 {
                no_overlap = true;
                continue;
            }
            let n = n.min(size);
            out.push((size - n, size.saturating_sub(1)));
        } else {
            if !digits(start) || (!end.is_empty() && !digits(end)) {
                return RangeSpec::Invalid;
            }
            let Ok(a) = start.parse::<u64>() else {
                return RangeSpec::Invalid;
            };
            if a >= size {
                no_overlap = true;
                continue;
            }
            let b = if end.is_empty() {
                size - 1
            } else {
                match end.parse::<u64>() {
                    Ok(b) if b >= a => b.min(size - 1),
                    _ => return RangeSpec::Invalid,
                }
            };
            out.push((a, b));
        }
    }
    if no_overlap && out.is_empty() {
        return if size == 0 {
            RangeSpec::None
        } else {
            RangeSpec::NoOverlap
        };
    }
    // More bytes in all the ranges than in the file: an attack or a confused
    // client; Go ignores the header and sends the whole file.
    if out.iter().map(|(a, b)| b - a + 1).sum::<u64>() > size {
        return RangeSpec::None;
    }
    match out.len() {
        0 => RangeSpec::None,
        1 => RangeSpec::One(out[0].0, out[0].1),
        _ => RangeSpec::Many(out),
    }
}

/// Go's built-in extension table (`mime.TypeByExtension` without system files).
fn mime_by_ext(name: &str) -> Option<&'static str> {
    Some(match ext(name).to_ascii_lowercase().as_str() {
        ".avif" => "image/avif",
        ".css" => "text/css; charset=utf-8",
        ".gif" => "image/gif",
        ".htm" | ".html" => "text/html; charset=utf-8",
        ".jpeg" | ".jpg" => "image/jpeg",
        ".js" | ".mjs" => "text/javascript; charset=utf-8",
        ".json" => "application/json",
        ".pdf" => "application/pdf",
        ".png" => "image/png",
        ".svg" => "image/svg+xml",
        ".wasm" => "application/wasm",
        ".webp" => "image/webp",
        ".xml" => "text/xml; charset=utf-8",
        _ => return None,
    })
}

/// `http.DetectContentType` on the first 512 bytes, for the signatures the
/// web build can contain, else text or binary.
fn sniff(data: &[u8]) -> String {
    let d = &data[..data.len().min(512)];
    let starts = |p: &[u8]| d.starts_with(p);
    let first = d
        .iter()
        .position(|b| !matches!(b, b'\t' | b'\n' | 0x0c | b'\r' | b' '));
    if let Some(i) = first {
        let t = &d[i..];
        let tag = |p: &str| {
            t.len() > p.len()
                && t[..p.len()].eq_ignore_ascii_case(p.as_bytes())
                && matches!(t[p.len()], b' ' | b'>')
        };
        if [
            "<!DOCTYPE HTML",
            "<HTML",
            "<HEAD",
            "<SCRIPT",
            "<IFRAME",
            "<H1",
            "<DIV",
            "<FONT",
            "<TABLE",
            "<A",
            "<STYLE",
            "<TITLE",
            "<B",
            "<BODY",
            "<BR",
            "<P",
            "<!--",
        ]
        .iter()
        .any(|p| tag(p) || (*p == "<!--" && t.starts_with(b"<!--")))
        {
            return "text/html; charset=utf-8".into();
        }
        if t.starts_with(b"<?xml") {
            return "text/xml; charset=utf-8".into();
        }
    }
    if starts(b"%PDF-") {
        return "application/pdf".into();
    }
    if starts(b"%!PS-Adobe-") {
        return "application/postscript".into();
    }
    if starts(b"\xef\xbb\xbf") {
        return "text/plain; charset=utf-8".into();
    }
    if starts(b"GIF87a") || starts(b"GIF89a") {
        return "image/gif".into();
    }
    if starts(b"\x89PNG\x0d\x0a\x1a\x0a") {
        return "image/png".into();
    }
    if starts(b"\xff\xd8\xff") {
        return "image/jpeg".into();
    }
    if d.len() >= 14 && starts(b"RIFF") && &d[8..14] == b"WEBPVP" {
        return "image/webp".into();
    }
    if starts(b"wOF2") {
        return "font/woff2".into();
    }
    if starts(b"wOFF") {
        return "font/woff".into();
    }
    if starts(b"\0asm") {
        return "application/wasm".into();
    }
    if starts(b"\x1f\x8b\x08") {
        return "application/x-gzip".into();
    }
    if starts(b"PK\x03\x04") {
        return "application/zip".into();
    }
    if starts(b"OggS\x00") {
        return "application/ogg".into();
    }
    let binary = d
        .iter()
        .any(|&b| matches!(b, 0x00..=0x08 | 0x0b | 0x0e..=0x1a | 0x1c..=0x1f));
    if binary {
        "application/octet-stream".into()
    } else {
        "text/plain; charset=utf-8".into()
    }
}

/// Whether a file is worth gzipping: text and WebAssembly, not images, fonts or
/// the already-compressed DeepFilterNet model; small files go as they are.
fn compressible(name: &str, size: usize) -> bool {
    size >= 1024
        && matches!(
            ext(name),
            ".html" | ".js" | ".mjs" | ".css" | ".json" | ".map" | ".svg" | ".wasm" | ".txt"
        )
}

/// Whether `Accept-Encoding` allows gzip: listed, and not with `q=0`.
fn accepts_gzip(accept: &str) -> bool {
    for part in accept.split(',') {
        let part = part.trim();
        let (coding, params) = part.split_once(';').unwrap_or((part, ""));
        if !coding.trim().eq_ignore_ascii_case("gzip") {
            continue;
        }
        let q: String = params.chars().filter(|c| *c != ' ').collect();
        return !(q == "q=0" || (q.starts_with("q=0.") && q[4..].trim_matches('0').is_empty()));
    }
    false
}

// --- paths ------------------------------------------------------------------

/// Go's `path.Ext`: from the last dot of the last element, "" if none.
fn ext(p: &str) -> &str {
    for (i, c) in p.char_indices().rev() {
        if c == '/' {
            break;
        }
        if c == '.' {
            return &p[i..];
        }
    }
    ""
}

/// Go's `path.Clean`.
pub fn clean_path(p: &str) -> String {
    if p.is_empty() {
        return ".".into();
    }
    let rooted = p.starts_with('/');
    let mut out: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if out.last().is_some_and(|l| *l != "..") {
                    out.pop();
                } else if !rooted {
                    out.push("..");
                }
            }
            s => out.push(s),
        }
    }
    let body = out.join("/");
    match (rooted, body.is_empty()) {
        (true, _) => format!("/{body}"),
        (false, true) => ".".into(),
        (false, false) => body,
    }
}

/// `http.ServeMux`'s `cleanPath`: `path.Clean` that keeps a trailing slash.
fn clean_url_path(p: &str) -> String {
    if p.is_empty() {
        return "/".into();
    }
    let p = if p.starts_with('/') {
        p.to_string()
    } else {
        format!("/{p}")
    };
    let mut c = clean_path(&p);
    if p.ends_with('/') && c != "/" {
        c.push('/');
    }
    c
}

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let h = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(h, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    Some(String::from_utf8_lossy(&out).into_owned())
}

/// A path as a URL (`url.URL.EscapedPath`): everything but unreserved and
/// sub-delimiters percent-encoded.
fn escape_path(p: &str) -> String {
    let mut o = String::new();
    for &c in p.as_bytes() {
        if c.is_ascii_alphanumeric() || b"-._~/!$&'()*+,;=:@".contains(&c) {
            o.push(c as char);
        } else {
            o.push_str(&format!("%{c:02X}"));
        }
    }
    o
}

// --- response helpers -------------------------------------------------------

fn redirect(method: &str, path: &str, query: Option<&str>) -> Response {
    let mut url = escape_path(path);
    if let Some(q) = query {
        url.push('?');
        url.push_str(q);
    }
    // `http.Redirect` as `ServeMux` calls it (307): a GET or HEAD gets a
    // `Content-Type`, and a GET a one-line body; any other method just the
    // `Location`.
    let get_or_head = method == "GET" || method == "HEAD";
    let body = if method == "GET" {
        format!(
            "<a href=\"{}\">Temporary Redirect</a>.\n\n",
            url.replace('&', "&amp;").replace('"', "&#34;")
        )
    } else {
        String::new()
    };
    let mut headers = vec![("Location", url)];
    if get_or_head {
        headers.push(("Content-Type", "text/html; charset=utf-8".into()));
    }
    Response {
        status: 307,
        headers,
        body: Body::Owned(body.into_bytes()),
    }
}

/// `http.Error`.
fn plain(status: u16, msg: &str) -> Response {
    Response {
        status,
        headers: vec![
            ("Content-Type", "text/plain; charset=utf-8".into()),
            ("X-Content-Type-Options", "nosniff".into()),
        ],
        body: Body::Owned(format!("{msg}\n").into_bytes()),
    }
}

fn json(status: u16, body: String, extra: Vec<(&'static str, String)>) -> Response {
    let mut headers = extra;
    headers.push(("Content-Type", "application/json".into()));
    Response {
        status,
        headers,
        body: Body::Owned((body + "\n").into_bytes()),
    }
}

fn method_not_allowed(allow: &str, mut extra: Vec<(&'static str, String)>) -> Response {
    extra.push(("Allow", allow.into()));
    json(405, r#"{"error":"method not allowed"}"#.into(), extra)
}

/// Go's `json.Marshal` of a string: HTML-significant characters, U+2028/9 and
/// control characters escaped, invalid UTF-8 impossible here.
pub fn json_str(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 2);
    o.push('"');
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            '<' | '>' | '&' | '\u{2028}' | '\u{2029}' => {
                o.push_str(&format!("\\u{:04x}", c as u32))
            }
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o.push('"');
    o
}

// --- dates ------------------------------------------------------------------

/// RFC 9110 IMF-fixdate, `Mon, 02 Jan 2006 15:04:05 GMT`.
pub fn http_date(t: SystemTime) -> String {
    http_date_secs(
        t.duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0),
    )
}

const DAYS: [&str; 7] = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

fn http_date_secs(secs: i64) -> String {
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    // Howard Hinnant's civil-from-days.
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
        "{}, {:02} {} {} {:02}:{:02}:{:02} GMT",
        DAYS[days.rem_euclid(7) as usize],
        d,
        MONTHS[(m - 1) as usize],
        y,
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// Seconds since the epoch of an IMF-fixdate.
fn parse_http_date(s: &str) -> Option<i64> {
    let s = s.trim();
    let (_, rest) = s.split_once(", ")?;
    let mut it = rest.split(' ');
    let d: i64 = it.next()?.parse().ok()?;
    let mon = it.next()?;
    let m = MONTHS.iter().position(|m| *m == mon)? as i64 + 1;
    let y: i64 = it.next()?.parse().ok()?;
    let hms = it.next()?;
    if it.next()? != "GMT" || it.next().is_some() {
        return None;
    }
    let mut t = hms.split(':');
    let (h, mi, se): (i64, i64, i64) = (
        t.next()?.parse().ok()?,
        t.next()?.parse().ok()?,
        t.next()?.parse().ok()?,
    );
    // Days from civil.
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2.rem_euclid(400);
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86400 + h * 3600 + mi * 60 + se)
}

// --- constants --------------------------------------------------------------

/// Confines the client to its own origin (Go: `contentSecurityPolicy`).
const CONTENT_SECURITY_POLICY: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self' https: wss:; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self'; frame-ancestors 'self'; base-uri 'none'; object-src 'none'; form-action 'self'";

const SECURITY_HEADERS: [(&str, &str); 3] = [
    ("Content-Security-Policy", CONTENT_SECURITY_POLICY),
    ("X-Content-Type-Options", "nosniff"),
    ("Referrer-Policy", "no-referrer"),
];

const NOT_BUILT_PAGE: &str = "<!doctype html>
<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">
<title>mumble-neo</title></head>
<body>
<h1>mumble-neo</h1>
<p>The server is running, but this binary was built without the web client.
Build it with <code>make web</code> (or <code>npm run build</code> in <code>web/</code>),
copy <code>web/dist</code> to <code>server/web/dist</code> and rebuild, or start
the server with <code>-web-dir web/dist</code>.</p>
</body>
</html>
";

#[cfg(test)]
mod tests;
