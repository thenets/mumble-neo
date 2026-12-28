//! The HTTP side, so far `GET /healthz` only, with the bytes the Go server
//! (server/internal/web/handler.go) sends: status, `Content-Type`,
//! `Cache-Control`, `Allow` and a JSON body ending in a newline, field order
//! and escaping of Go's `encoding/json`.
//!
//! Everything else answers 404 `{"error":"not found"}` (Go does that for
//! `/api/...` paths it does not know; for `/`, `/api/v1/info` and the rest Go
//! serves more, so those are the cases the parity command reports as failing).

pub struct Response {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}

impl Response {
    pub fn reason(&self) -> &'static str {
        match self.status {
            200 => "OK",
            404 => "Not Found",
            405 => "Method Not Allowed",
            503 => "Service Unavailable",
            _ => "",
        }
    }
}

/// What `/healthz` reports. `sessions` and `store_ok` are fixed until the
/// server has sessions and a store.
pub struct Health<'a> {
    pub version: &'a str,
    pub commit: &'a str,
    pub uptime_s: i64,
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

fn json(status: u16, body: String, extra: Vec<(&'static str, String)>) -> Response {
    let mut headers = extra;
    headers.push(("Content-Type", "application/json".into()));
    Response {
        status,
        headers,
        body: (body + "\n").into_bytes(),
    }
}

fn method_not_allowed(allow: &str) -> Response {
    json(
        405,
        r#"{"error":"method not allowed"}"#.into(),
        vec![("Allow", allow.into())],
    )
}

/// Answer one request. `HEAD` gets the headers of `GET` and no body (the
/// caller drops the body).
pub fn respond(method: &str, path: &str, health: &Health) -> Response {
    // Go's ServeMux matches the path without the query string.
    let path = path.split('?').next().unwrap_or(path);
    match path {
        "/healthz" => {
            if method != "GET" && method != "HEAD" {
                return method_not_allowed("GET, HEAD");
            }
            let body = format!(
                r#"{{"status":"ok","version":{},"commit":{},"sessions":0,"uptime_s":{},"store_ok":true}}"#,
                json_str(health.version),
                json_str(health.commit),
                health.uptime_s
            );
            json(200, body, vec![("Cache-Control", "no-store".into())])
        }
        _ => json(404, r#"{"error":"not found"}"#.into(), vec![]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const H: Health = Health {
        version: "v0.1.5",
        commit: "f6b9fe6",
        uptime_s: 3,
    };

    fn header<'a>(r: &'a Response, name: &str) -> Option<&'a str> {
        r.headers
            .iter()
            .find(|(n, _)| *n == name)
            .map(|(_, v)| v.as_str())
    }

    #[test]
    fn healthz_is_what_go_sends() {
        let r = respond("GET", "/healthz", &H);
        assert_eq!(r.status, 200);
        assert_eq!(
            String::from_utf8(r.body.clone()).unwrap(),
            "{\"status\":\"ok\",\"version\":\"v0.1.5\",\"commit\":\"f6b9fe6\",\"sessions\":0,\"uptime_s\":3,\"store_ok\":true}\n"
        );
        assert_eq!(header(&r, "Content-Type"), Some("application/json"));
        assert_eq!(header(&r, "Cache-Control"), Some("no-store"));
    }

    #[test]
    fn healthz_ignores_the_query_and_serves_head() {
        assert_eq!(respond("GET", "/healthz?x=1", &H).status, 200);
        assert_eq!(respond("HEAD", "/healthz", &H).status, 200);
    }

    #[test]
    fn healthz_rejects_other_methods() {
        let r = respond("POST", "/healthz", &H);
        assert_eq!(r.status, 405);
        assert_eq!(header(&r, "Allow"), Some("GET, HEAD"));
        assert_eq!(r.body, b"{\"error\":\"method not allowed\"}\n");
    }

    #[test]
    fn unknown_path_is_a_json_404() {
        let r = respond("GET", "/api/v1/nope", &H);
        assert_eq!(r.status, 404);
        assert_eq!(r.body, b"{\"error\":\"not found\"}\n");
    }

    #[test]
    fn json_escaping_matches_go() {
        assert_eq!(
            json_str("a<b>&\"\\\n\u{1}\u{2028}é"),
            "\"a\\u003cb\\u003e\\u0026\\\"\\\\\\n\\u0001\\u2028é\""
        );
    }
}
