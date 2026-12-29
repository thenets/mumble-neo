//! The Rust handler against the cases of the Go handler's tests
//! (server/internal/web/handler_test.go) and the `net/http` behaviour the Go
//! handler gets for free.

use super::*;
use std::io::Read as _;
use std::time::Duration;

fn spa_files() -> Vec<(String, Vec<u8>)> {
    vec![
        (
            "index.html".into(),
            b"<!doctype html><title>neo</title>".to_vec(),
        ),
        ("assets/app-abc12.js".into(), b"console.log(1)".to_vec()),
        ("favicon.svg".into(), b"<svg/>".to_vec()),
    ]
}

fn handler_with(files: Vec<(String, Vec<u8>)>, f: impl FnOnce(&mut Options)) -> Handler {
    let mut o = Options::new("v1.2.3", "abc1234", Assets::Memory(files));
    o.name = "test server".into();
    o.max_users = 42;
    o.started = Instant::now() - Duration::from_secs(90);
    f(&mut o);
    Handler::new(o)
}

fn handler(f: impl FnOnce(&mut Options)) -> Handler {
    handler_with(spa_files(), f)
}

fn go(h: &Handler, method: &str, target: &str, headers: &[(&str, &str)]) -> Response {
    h.respond(&Request {
        method,
        target,
        headers: headers
            .iter()
            .map(|(n, v)| (n.to_string(), v.to_string()))
            .collect(),
    })
}

fn get(h: &Handler, target: &str) -> Response {
    go(h, "GET", target, &[])
}

fn text(r: &Response) -> String {
    String::from_utf8(r.body.to_vec()).unwrap()
}

// --- /healthz ---------------------------------------------------------------

#[test]
fn healthz_is_what_go_sends() {
    let h = handler(|o| o.sessions = Some(Box::new(|| 3)));
    let r = get(&h, "/healthz");
    assert_eq!(r.status, 200);
    let body = text(&r);
    assert!(
        body.starts_with(
            "{\"status\":\"ok\",\"version\":\"v1.2.3\",\"commit\":\"abc1234\",\"sessions\":3,\"uptime_s\":9"
        ),
        "{body}"
    );
    assert!(body.ends_with(",\"store_ok\":true}\n"), "{body}");
    assert_eq!(r.header("Content-Type"), Some("application/json"));
    assert_eq!(r.header("Cache-Control"), Some("no-store"));
}

#[test]
fn healthz_degraded_when_the_store_does_not_answer() {
    let h = handler(|o| o.store_ok = Some(Box::new(|| false)));
    let r = get(&h, "/healthz");
    assert_eq!(r.status, 503);
    assert!(text(&r).starts_with("{\"status\":\"degraded\""));
    assert!(text(&r).contains("\"store_ok\":false"));
}

#[test]
fn healthz_ignores_the_query_and_serves_head() {
    let h = handler(|_| {});
    assert_eq!(get(&h, "/healthz?x=1").status, 200);
    assert_eq!(go(&h, "HEAD", "/healthz", &[]).status, 200);
}

#[test]
fn healthz_rejects_other_methods() {
    let r = go(&handler(|_| {}), "POST", "/healthz", &[]);
    assert_eq!(r.status, 405);
    assert_eq!(r.header("Allow"), Some("GET, HEAD"));
    assert_eq!(text(&r), "{\"error\":\"method not allowed\"}\n");
}

// --- /api -------------------------------------------------------------------

#[test]
fn unknown_api_path_is_a_json_404_for_every_method() {
    let h = handler(|_| {});
    for m in ["GET", "POST", "DELETE"] {
        let r = go(&h, m, "/api/v2/nothing", &[]);
        assert_eq!(r.status, 404, "{m}");
        assert_eq!(text(&r), "{\"error\":\"not found\"}\n");
        assert_eq!(r.header("Content-Type"), Some("application/json"));
    }
}

#[test]
fn info_has_every_key_of_the_protocol() {
    let h = handler(|_| {});
    let r = go(&h, "GET", "/api/v1/info", &[("Host", "192.168.1.10:8443")]);
    assert_eq!(r.status, 200);
    assert_eq!(r.header("Access-Control-Allow-Origin"), Some("*"));
    assert_eq!(r.header("Cache-Control"), Some("no-store"));
    assert_eq!(r.header("Content-Type"), Some("application/json"));
    assert_eq!(
        text(&r),
        "{\"name\":\"test server\",\"version\":\"v1.2.3\",\"backend\":\"rust\",\"protocol\":1,\
         \"webtransport\":{\"url\":\"https://192.168.1.10:8443/neo/v1\",\"certHashes\":[]},\
         \"passwordRequired\":false,\"maxUsers\":42}\n"
    );
}

#[test]
fn info_uses_the_public_url_and_reports_the_password() {
    let h = handler(|o| {
        o.public_url = "https://voice.example.com/".into();
        o.password_required = true;
    });
    let r = go(&h, "GET", "/api/v1/info", &[("Host", "internal:8443")]);
    let b = text(&r);
    assert!(
        b.contains("\"url\":\"https://voice.example.com/neo/v1\""),
        "{b}"
    );
    assert!(b.contains("\"certHashes\":[]"), "{b}");
    assert!(b.contains("\"passwordRequired\":true"), "{b}");
    assert!(!b.contains("certNotAfter") && !b.contains("relay"), "{b}");
}

#[test]
fn info_follows_the_live_settings_at_each_request() {
    let n = Arc::new(Mutex::new(("before".to_string(), 5u32)));
    let m = n.clone();
    let h = handler(|o| o.live = Some(Box::new(move || m.lock().unwrap().clone())));
    for (name, users) in [("before", 5u32), ("after", 9)] {
        *n.lock().unwrap() = (name.into(), users);
        let b = text(&get(&h, "/api/v1/info"));
        assert!(
            b.starts_with(&format!("{{\"name\":\"{name}\""))
                && b.ends_with(&format!("\"maxUsers\":{users}}}\n")),
            "{b}"
        );
    }
}

#[test]
fn info_name_is_escaped_like_go() {
    let h = handler(|o| o.name = "a<b>&\"".into());
    assert!(text(&get(&h, "/api/v1/info")).contains("\"name\":\"a\\u003cb\\u003e\\u0026\\\"\""));
}

#[test]
fn info_preflight_and_methods() {
    let h = handler(|_| {});
    let r = go(&h, "OPTIONS", "/api/v1/info", &[]);
    assert_eq!(r.status, 204);
    assert_eq!(r.header("Access-Control-Allow-Origin"), Some("*"));
    assert_eq!(
        r.header("Access-Control-Allow-Methods"),
        Some("GET, HEAD, OPTIONS")
    );
    assert_eq!(
        r.header("Access-Control-Allow-Headers"),
        Some("Content-Type")
    );
    assert_eq!(r.header("Access-Control-Max-Age"), Some("600"));
    assert!(r.body.is_empty());
    let r = go(&h, "POST", "/api/v1/info", &[]);
    assert_eq!(r.status, 405);
    assert_eq!(r.header("Allow"), Some("GET, HEAD, OPTIONS"));
    assert_eq!(r.header("Access-Control-Allow-Origin"), Some("*"));
}

#[test]
fn info_shows_the_build_id_of_the_app_it_serves() {
    let with = |ui: &str| {
        let mut f = spa_files();
        f.push((UI_BUILD_FILE.into(), ui.as_bytes().to_vec()));
        text(&get(&handler_with(f, |_| {}), "/api/v1/info"))
    };
    assert!(with(r#"{"id":"0123abcd4567"}"#).ends_with(",\"ui\":\"0123abcd4567\"}\n"));
    assert!(with(r#"{"other":1, "id": "a-b_C"}"#).contains("\"ui\":\"a-b_C\""));
    for bad in [
        r#"{"id":"#,
        r#"{"id":"<script>"}"#,
        r#"{"id":""}"#,
        r#"{"id":7}"#,
        r#"[]"#,
        "",
        &format!("{{\"id\":\"{}\"}}", "a".repeat(65)),
    ] {
        assert!(!with(bad).contains("\"ui\""), "{bad}");
    }
    // No file at all, and a build without index.html (its id is ignored).
    assert!(!text(&get(&handler(|_| {}), "/api/v1/info")).contains("\"ui\""));
    let only = vec![(UI_BUILD_FILE.to_string(), br#"{"id":"abc"}"#.to_vec())];
    assert!(!text(&get(&handler_with(only, |_| {}), "/api/v1/info")).contains("\"ui\""));
    // Read once: a later change is not picked up (the handler keeps the id).
    assert_eq!(handler(|_| {}).ui_build(), "");
}

// --- the app ------------------------------------------------------------------

#[test]
fn spa_serves_files_routes_and_real_404s() {
    let h = handler(|_| {});
    for (path, body, cache) in [
        ("/", "<!doctype html>", "no-cache"),
        ("/channel/3", "<!doctype html>", "no-cache"),
        ("/favicon.svg", "<svg/>", "no-cache"),
        ("/assets/app-abc12.js", "console.log", "immutable"),
        ("/neo/v1/ws", "<!doctype html>", "no-cache"),
        ("/index.html", "<!doctype html>", "no-cache"),
    ] {
        let r = get(&h, path);
        assert_eq!(r.status, 200, "{path}");
        assert!(text(&r).starts_with(body), "{path}");
        assert!(r.header("Cache-Control").unwrap().contains(cache), "{path}");
    }
    let r = get(&h, "/assets/app-old.js");
    assert_eq!(r.status, 404, "a stale bundle gets no HTML");
    assert_eq!(text(&r), "404 page not found\n");
    assert_eq!(r.header("Content-Type"), Some("text/plain; charset=utf-8"));
    assert_eq!(get(&h, "/missing.css").status, 404);
}

#[test]
fn spa_content_types_follow_go() {
    let big = vec![b'x'; 10];
    let files = vec![
        ("index.html".to_string(), b"<!doctype html>".to_vec()),
        ("assets/a.js".into(), big.clone()),
        ("assets/a.css".into(), big.clone()),
        ("assets/a.wasm".into(), b"\0asm\x01\0\0\0".to_vec()),
        ("assets/a.woff2".into(), b"wOF2\0\x01\0\0".to_vec()),
        ("assets/a.js.map".into(), b"{\"version\":3}".to_vec()),
        ("assets/a.bin".into(), vec![0, 1, 2, 3]),
        ("assets/a.txt".into(), b"hello".to_vec()),
        ("assets/a.json".into(), b"{}".to_vec()),
        ("assets/a.png".into(), b"\x89PNG\r\n\x1a\n".to_vec()),
    ];
    let h = handler_with(files, |_| {});
    for (path, ct) in [
        ("/", "text/html; charset=utf-8"),
        ("/assets/a.js", "text/javascript; charset=utf-8"),
        ("/assets/a.css", "text/css; charset=utf-8"),
        ("/assets/a.wasm", "application/wasm"),
        ("/assets/a.woff2", "font/woff2"),
        ("/assets/a.js.map", "text/plain; charset=utf-8"),
        ("/assets/a.bin", "application/octet-stream"),
        ("/assets/a.txt", "text/plain; charset=utf-8"),
        ("/assets/a.json", "application/json"),
        ("/assets/a.png", "image/png"),
    ] {
        assert_eq!(get(&h, path).header("Content-Type"), Some(ct), "{path}");
    }
    assert_eq!(get(&h, "/").header("Accept-Ranges"), Some("bytes"));
}

#[test]
fn spa_not_built_page() {
    let h = handler_with(vec![(".gitkeep".into(), vec![])], |_| {});
    let r = get(&h, "/");
    assert_eq!(r.status, 200);
    assert!(text(&r).contains("without the web client"));
    assert_eq!(r.header("Cache-Control"), Some("no-store"));
    assert_eq!(r.header("Content-Type"), Some("text/html; charset=utf-8"));
    assert!(r.header("Alt-Svc").is_none());
    assert!(
        !text(&r).contains("style="),
        "an inline style the CSP blocks"
    );
    // Any path gets it, and the id of a build without index.html is ignored.
    assert!(text(&get(&h, "/assets/x.js")).contains("without the web client"));
    assert_eq!(h.ui_build(), "");
}

#[test]
fn spa_methods() {
    let h = handler(|_| {});
    let r = go(&h, "POST", "/", &[]);
    assert_eq!(r.status, 405);
    assert_eq!(r.header("Allow"), Some("GET, HEAD"));
    assert!(r.header("Content-Security-Policy").is_some());
    assert_eq!(go(&h, "HEAD", "/", &[]).status, 200);
}

#[test]
fn every_page_has_the_security_headers() {
    let built = handler(|_| {});
    let not_built = handler_with(vec![(".gitkeep".into(), vec![])], |_| {});
    let want = [
        "default-src 'self'",
        "script-src 'self' 'wasm-unsafe-eval'",
        "worker-src 'self' blob:",
        "connect-src 'self' https: wss:",
        "img-src 'self' blob: data:",
        "media-src 'self' blob:",
        "style-src 'self'",
        "frame-ancestors 'self'",
        "base-uri 'none'",
        "object-src 'none'",
    ];
    for (h, path) in [
        (&built, "/"),
        (&built, "/channel/3"),
        (&built, "/assets/app-abc12.js"),
        (&built, "/assets/gone.js"),
        (&not_built, "/"),
    ] {
        let r = get(h, path);
        let csp = r.header("Content-Security-Policy").unwrap();
        for w in want {
            assert!(csp.contains(w), "{path}: {csp}");
        }
        assert!(!csp.replace("'wasm-unsafe-eval'", "").contains("unsafe"));
        assert_eq!(r.header("Referrer-Policy"), Some("no-referrer"));
        assert_eq!(
            r.headers
                .iter()
                .filter(|(n, _)| *n == "X-Content-Type-Options")
                .count(),
            1,
            "{path}: set once"
        );
        assert_eq!(r.header("X-Content-Type-Options"), Some("nosniff"));
    }
    // The API answers do not carry the app's policy.
    assert!(
        get(&built, "/healthz")
            .header("Content-Security-Policy")
            .is_none()
    );
}

#[test]
fn alt_svc_is_sent_everywhere_when_set() {
    let h = handler(|o| o.alt_svc = Some("h3=\":8443\"; ma=86400".into()));
    for p in ["/", "/healthz", "/api/v1/info", "/api/x", "/assets/gone.js"] {
        assert_eq!(
            get(&h, p).header("Alt-Svc"),
            Some("h3=\":8443\"; ma=86400"),
            "{p}"
        );
    }
    assert!(get(&handler(|_| {}), "/").header("Alt-Svc").is_none());
}

fn gunzip(b: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    flate2::read::GzDecoder::new(b)
        .read_to_end(&mut out)
        .unwrap();
    out
}

#[test]
fn text_and_wasm_go_out_gzipped_to_a_client_that_accepts_it() {
    let wasm = b"\0asm wasm body ".repeat(1000);
    let model = [0x1f, 0x8b, 9].repeat(1000);
    let h = handler_with(
        vec![
            (
                "index.html".into(),
                b"<!doctype html><title>neo</title>".to_vec(),
            ),
            ("assets/df_bg-abc.wasm".into(), wasm.clone()),
            ("assets/model-abc.tar.gz".into(), model),
            ("assets/app-abc12.js".into(), b"console.log(1)".to_vec()),
        ],
        |_| {},
    );
    for accept in ["gzip, deflate, br, zstd", "br;q=1.0, gzip;q=0.8", "GZIP"] {
        let r = go(
            &h,
            "GET",
            "/assets/df_bg-abc.wasm",
            &[("Accept-Encoding", accept)],
        );
        assert_eq!(r.header("Content-Encoding"), Some("gzip"), "{accept}");
        assert_eq!(r.header("Content-Type"), Some("application/wasm"));
        assert!(r.header("Vary").unwrap().contains("Accept-Encoding"));
        assert!(r.header("Cache-Control").unwrap().contains("immutable"));
        assert_eq!(gunzip(&r.body), wasm);
        assert!(r.body.len() < wasm.len() / 4, "{}", r.body.len());
    }
    // Twice: the second one comes from the cache and is the same bytes.
    let a = go(
        &h,
        "GET",
        "/assets/df_bg-abc.wasm",
        &[("Accept-Encoding", "gzip")],
    );
    let b = go(
        &h,
        "GET",
        "/assets/df_bg-abc.wasm",
        &[("Accept-Encoding", "gzip")],
    );
    assert_eq!(&*a.body, &*b.body);
    for (path, accept) in [
        ("/assets/df_bg-abc.wasm", ""),
        ("/assets/df_bg-abc.wasm", "gzip;q=0, br"),
        ("/assets/df_bg-abc.wasm", "gzip; q=0.0"),
        ("/assets/df_bg-abc.wasm", "identity"),
        ("/assets/model-abc.tar.gz", "gzip"),
        ("/assets/app-abc12.js", "gzip"),
    ] {
        let r = go(&h, "GET", path, &[("Accept-Encoding", accept)]);
        assert_eq!(r.status, 200);
        assert!(
            r.header("Content-Encoding").is_none(),
            "{path} with {accept:?}"
        );
    }
    // A compressible file says it varies even when it was not compressed.
    let r = go(&h, "GET", "/assets/df_bg-abc.wasm", &[]);
    assert!(r.header("Vary").unwrap().contains("Accept-Encoding"));
}

#[test]
fn a_gzipped_file_keeps_the_type_of_the_file_not_of_its_gzip() {
    // `.txt` and `.map` are not in Go's built-in table, so the type is sniffed:
    // from the file, not from its gzip (application/x-gzip), as the Go
    // reference now does too (handler.go `serveFile`).
    let text = b"Third party notices\n".repeat(200);
    let h = handler_with(
        vec![
            ("index.html".into(), b"<!doctype html>".to_vec()),
            ("THIRD_PARTY_NOTICES.txt".into(), text),
            ("assets/a.js.map".into(), b"{\"version\":3}".repeat(200)),
        ],
        |_| {},
    );
    for path in ["/THIRD_PARTY_NOTICES.txt", "/assets/a.js.map"] {
        let plain = get(&h, path);
        let gz = go(&h, "GET", path, &[("Accept-Encoding", "gzip")]);
        assert_eq!(gz.header("Content-Encoding"), Some("gzip"));
        assert_eq!(gz.header("Content-Type"), Some("text/plain; charset=utf-8"));
        assert_eq!(gz.header("Content-Type"), plain.header("Content-Type"));
    }
}

// --- net/http behaviours --------------------------------------------------------

#[test]
fn paths_are_cleaned_by_redirect_like_servemux() {
    let h = handler(|_| {});
    for (target, to) in [
        ("/a/../healthz", "/healthz"),
        ("//assets//app-abc12.js", "/assets/app-abc12.js"),
        ("/channel/./3", "/channel/3"),
        ("/api", "/api/"),
        ("/x/..", "/"),
        ("/a/../healthz?x=1&y=2", "/healthz?x=1&y=2"),
        ("/%61/../b", "/b"),
    ] {
        let r = get(&h, target);
        // Go's ServeMux redirects with 307, not 301.
        assert_eq!(r.status, 307, "{target}");
        assert_eq!(r.header("Location"), Some(to), "{target}");
        assert_eq!(r.header("Content-Type"), Some("text/html; charset=utf-8"));
        assert_eq!(
            text(&r),
            format!(
                "<a href=\"{}\">Temporary Redirect</a>.\n\n",
                to.replace('&', "&amp;")
            )
        );
        // HEAD: the type and no body; any other method: just the Location.
        let hd = go(&h, "HEAD", target, &[]);
        assert_eq!((hd.status, hd.body.len()), (307, 0));
        assert!(hd.header("Content-Type").is_some());
        let po = go(&h, "POST", target, &[]);
        assert_eq!((po.status, po.body.len()), (307, 0));
        assert!(po.header("Content-Type").is_none());
        assert_eq!(po.header("Location"), Some(to));
    }
    assert_eq!(
        get(&h, "/channel/3/").status,
        200,
        "a trailing slash is kept"
    );
    assert_eq!(get(&h, "/api/").status, 404);
}

#[test]
fn an_undecodable_path_is_a_400() {
    let r = get(&handler(|_| {}), "/%zz");
    assert_eq!(r.status, 400);
    assert_eq!(text(&r), "400 Bad Request");
}

#[test]
fn encoded_paths_reach_the_file() {
    let h = handler_with(
        vec![
            ("index.html".into(), b"<!doctype html>".to_vec()),
            ("assets/a b.js".into(), b"spaced".to_vec()),
        ],
        |_| {},
    );
    assert_eq!(text(&get(&h, "/assets/a%20b.js")), "spaced");
}

fn dir_handler() -> (tempfile::TempDir, Handler) {
    let d = tempfile::tempdir().unwrap();
    std::fs::write(d.path().join("index.html"), "<!doctype html>0123456789").unwrap();
    std::fs::create_dir(d.path().join("assets")).unwrap();
    std::fs::write(d.path().join("assets/n.bin"), "0123456789").unwrap();
    let a = Assets::dir(d.path().to_str().unwrap()).unwrap();
    let h = Handler::new(Options::new("v", "c", a));
    (d, h)
}

#[test]
fn a_web_dir_serves_last_modified_and_conditional_requests() {
    let (_d, h) = dir_handler();
    let r = get(&h, "/assets/n.bin");
    let lm = r.header("Last-Modified").unwrap().to_string();
    assert!(lm.ends_with(" GMT"), "{lm}");
    let r = go(&h, "GET", "/assets/n.bin", &[("If-Modified-Since", &lm)]);
    assert_eq!(r.status, 304);
    assert!(r.body.is_empty());
    assert!(r.header("Content-Type").is_none());
    let r = go(
        &h,
        "GET",
        "/assets/n.bin",
        &[("If-Modified-Since", "Thu, 01 Jan 1970 00:00:01 GMT")],
    );
    assert_eq!(r.status, 200);
    let r = go(
        &h,
        "GET",
        "/assets/n.bin",
        &[("If-Unmodified-Since", "Thu, 01 Jan 1970 00:00:01 GMT")],
    );
    assert_eq!(r.status, 412);
    // Go answers with the headers it had set: the cache rule and Last-Modified.
    assert_eq!(
        r.header("Cache-Control"),
        Some("public, max-age=31536000, immutable")
    );
    assert!(r.header("Last-Modified").is_some() && r.header("Content-Type").is_none());
    // The embedded and in-memory files have no modification time.
    assert!(get(&handler(|_| {}), "/").header("Last-Modified").is_none());
}

#[test]
fn ranges() {
    let (_d, h) = dir_handler();
    let range = |v: &str| go(&h, "GET", "/assets/n.bin", &[("Range", v)]);
    let r = range("bytes=2-4");
    assert_eq!((r.status, text(&r).as_str()), (206, "234"));
    assert_eq!(r.header("Content-Range"), Some("bytes 2-4/10"));
    assert_eq!(text(&range("bytes=7-")), "789");
    assert_eq!(text(&range("bytes=-3")), "789");
    assert_eq!(text(&range("bytes=8-100")), "89");
    let r = range("bytes=-100");
    assert_eq!((r.status, text(&r).as_str()), (206, "0123456789"));
    assert_eq!(r.header("Content-Range"), Some("bytes 0-9/10"));
    let r = range("bytes=10-");
    assert_eq!(r.status, 416);
    assert_eq!(r.header("Content-Range"), Some("bytes */10"));
    assert_eq!(text(&r), "invalid range: failed to overlap\n");
    assert_eq!(text(&range("bytes=5-2")), "invalid range\n");
    assert_eq!(range("bytes=5-2").status, 416);
    assert_eq!(range("lines=1-2").status, 416);
    assert_eq!(range("bytes=a-b").status, 416);
    // Several ranges: multipart/byteranges, byte for byte as Go's writer
    // makes it, with a fresh 60-hex-digit boundary each time.
    let r = range("bytes=0-1,4-5");
    assert_eq!(r.status, 206);
    assert!(r.header("Content-Range").is_none());
    let ct = r.header("Content-Type").unwrap().to_string();
    let boundary = ct
        .strip_prefix("multipart/byteranges; boundary=")
        .unwrap_or_else(|| panic!("{ct}"));
    assert!(boundary.len() == 60 && boundary.bytes().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(
        text(&r),
        format!(
            "--{boundary}\r\nContent-Range: bytes 0-1/10\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n01\
             \r\n--{boundary}\r\nContent-Range: bytes 4-5/10\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n45\
             \r\n--{boundary}--\r\n"
        )
    );
    assert_ne!(
        range("bytes=0-1,4-5").header("Content-Type"),
        Some(ct.as_str()),
        "a new boundary per answer"
    );
    // Order kept, overlaps allowed while the parts add up to no more than the file.
    let r = range("bytes=8-9,0-0");
    assert_eq!(r.status, 206);
    assert!(text(&r).contains("bytes 8-9/10") && text(&r).contains("bytes 0-0/10"));
    assert!(text(&r).find("bytes 8-9").unwrap() < text(&r).find("bytes 0-0").unwrap());
    // More bytes than the file in all: the range is ignored, the whole file.
    let r = range("bytes=0-8,1-9");
    assert_eq!((r.status, text(&r).as_str()), (200, "0123456789"));
    // One range left after the ones that miss: a plain 206.
    let r = range("bytes=2-3,50-60");
    assert_eq!(
        (r.status, r.header("Content-Range")),
        (206, Some("bytes 2-3/10"))
    );
    // If-Range with a date that is not the file's drops the range.
    let r = go(
        &h,
        "GET",
        "/assets/n.bin",
        &[
            ("Range", "bytes=0-1"),
            ("If-Range", "Thu, 01 Jan 1970 00:00:01 GMT"),
        ],
    );
    assert_eq!(r.status, 200);
    let lm = get(&h, "/assets/n.bin")
        .header("Last-Modified")
        .unwrap()
        .to_string();
    let r = go(
        &h,
        "GET",
        "/assets/n.bin",
        &[("Range", "bytes=0-1"), ("If-Range", &lm)],
    );
    assert_eq!(r.status, 206);
}

// --- helpers --------------------------------------------------------------------

#[test]
fn http_dates() {
    assert_eq!(http_date(UNIX_EPOCH), "Thu, 01 Jan 1970 00:00:00 GMT");
    assert_eq!(
        http_date(UNIX_EPOCH + Duration::from_secs(1_136_214_245)),
        "Mon, 02 Jan 2006 15:04:05 GMT"
    );
    assert_eq!(
        http_date(UNIX_EPOCH + Duration::from_secs(1_709_164_800)),
        "Thu, 29 Feb 2024 00:00:00 GMT"
    );
    for s in [0i64, 1, 1_136_214_245, 1_709_164_800, 4_102_444_800] {
        assert_eq!(parse_http_date(&http_date_secs(s)), Some(s));
    }
    assert_eq!(parse_http_date("yesterday"), None);
    assert_eq!(parse_http_date("Mon, 02 Jan 2006 15:04:05 UTC"), None);
}

#[test]
fn path_clean_is_gos() {
    for (a, b) in [
        ("", "."),
        ("/", "/"),
        ("/a/b/../c", "/a/c"),
        ("/../a", "/a"),
        ("a//b/./c/..", "a/b"),
        ("../a", "../a"),
        ("/a/", "/a"),
        ("a/..", "."),
    ] {
        assert_eq!(clean_path(a), b, "{a:?}");
    }
    assert_eq!(clean_url_path("/a/"), "/a/");
    assert_eq!(clean_url_path(""), "/");
    assert_eq!(ext("a/b.d/c"), "");
    assert_eq!(ext("a/b.tar.gz"), ".gz");
}

#[test]
fn json_escaping_matches_go() {
    assert_eq!(
        json_str("a<b>&\"\\\n\u{1}\u{2028}é"),
        "\"a\\u003cb\\u003e\\u0026\\\"\\\\\\n\\u0001\\u2028é\""
    );
}

#[test]
fn stored_settings_win_when_they_fit() {
    let mut s = std::collections::BTreeMap::new();
    assert_eq!(live_settings(None, "a", 5), ("a".into(), 5));
    s.insert("server-name".to_string(), "Den".to_string());
    s.insert("max-users".to_string(), "7".to_string());
    assert_eq!(live_settings(Some(&s), "a", 5), ("Den".into(), 7));
    s.insert("server-name".to_string(), "  ".to_string());
    s.insert("max-users".to_string(), "0".to_string());
    assert_eq!(live_settings(Some(&s), "a", 5), ("a".into(), 5));
    s.insert("server-name".to_string(), "x".repeat(129));
    s.insert("max-users".to_string(), "lots".to_string());
    assert_eq!(live_settings(Some(&s), "a", 5), ("a".into(), 5));
}

#[test]
fn the_embedded_build_is_served_as_it_is_on_disk() {
    // Whatever the build embedded: the files of web/dist when it is
    // built, nothing (the "not built" page) when it is not.
    let h = Handler::new(Options::new("v", "c", Assets::Embedded));
    let dist = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/dist");
    let r = get(&h, "/");
    match std::fs::read(dist.join("index.html")) {
        Ok(index) if std::env::var_os("NEO_WEB_DIST").is_none() => {
            assert_eq!(&*r.body, &index[..]);
            assert_eq!(r.header("Content-Type"), Some("text/html; charset=utf-8"));
            // The id in ui-build.json is what /api/v1/info shows.
            if let Ok(b) = std::fs::read(dist.join(UI_BUILD_FILE)) {
                let want = json_string_field(&b, "id").unwrap_or_default();
                assert_eq!(h.ui_build(), want);
            }
        }
        _ => {}
    }
}
