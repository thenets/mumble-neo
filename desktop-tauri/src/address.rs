//! Server addresses: what the picker, a deep link or MUMBLE_NEO_DESKTOP_SERVER
//! gives, normalised to the URL host everything is keyed by. Mirrors
//! the Android app's core/Address.kt, so the apps accept the same input.
//!
//!   "voice.example.com:8443", "https://voice.example.com:8443/x",
//!   "mumble-neo://voice.example.com:8443"  -> "voice.example.com:8443"
//!   "voice.example.com"                     -> "voice.example.com" (443)

use url::Url;

pub const SCHEME: &str = "mumble-neo";

/// The normalised address ("host[:port]"), or None when it is not one.
pub fn normalize(input: &str) -> Option<String> {
    let mut s = input.trim().to_owned();
    if s.is_empty() {
        return None;
    }
    let lower = s.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix(&format!("{SCHEME}:")) {
        let rest = rest.strip_prefix("//").unwrap_or(rest);
        s = s[s.len() - rest.len()..].to_owned();
    }
    if !s.to_ascii_lowercase().starts_with("https://") {
        if has_scheme(&s) {
            return None; // http://, file://, …
        }
        s = format!("https://{s}");
    }
    let url = Url::parse(&s).ok()?;
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let host = url.host_str()?;
    if host.is_empty() {
        return None;
    }
    Some(match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    })
}

fn has_scheme(s: &str) -> bool {
    let Some((scheme, _)) = s.split_once("://") else {
        return false;
    };
    let mut chars = scheme.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
}

/// https://<address> as an origin string, with no trailing slash.
pub fn origin_of(address: &str) -> String {
    format!("https://{address}")
}

/// The page the window loads for a server.
pub fn page_of(address: &str) -> Url {
    Url::parse(&format!("https://{address}/")).expect("a normalised address parses")
}

/// The mumble-neo:// link in a command line, normalised.
pub fn deep_link_in(args: &[String]) -> Option<String> {
    args.iter()
        .find(|a| a.to_ascii_lowercase().starts_with(&format!("{SCHEME}:")))
        .and_then(|a| normalize(a))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalises_like_the_other_apps() {
        let cases = [
            ("voice.example.com:8443", Some("voice.example.com:8443")),
            ("https://voice.example.com:8443/x", Some("voice.example.com:8443")),
            ("mumble-neo://voice.example.com:8443", Some("voice.example.com:8443")),
            ("MUMBLE-NEO:voice.example.com", Some("voice.example.com")),
            ("voice.example.com", Some("voice.example.com")),
            ("https://voice.example.com:443/", Some("voice.example.com")),
            ("  192.168.1.10:8443 ", Some("192.168.1.10:8443")),
            ("[::1]:8443", Some("[::1]:8443")),
            ("http://voice.example.com", None),
            ("file:///etc/passwd", None),
            ("https://user:pw@voice.example.com", None),
            ("", None),
        ];
        for (input, want) in cases {
            assert_eq!(normalize(input).as_deref(), want, "{input:?}");
        }
    }

    #[test]
    fn finds_a_deep_link_in_argv() {
        let args = ["app".to_owned(), "mumble-neo://a.example:1".to_owned()];
        assert_eq!(deep_link_in(&args).as_deref(), Some("a.example:1"));
        assert_eq!(deep_link_in(&["app".to_owned()]), None);
    }
}
