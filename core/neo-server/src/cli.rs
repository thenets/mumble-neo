//! Command line, shaped like Go's `flag` package and the Go server's
//! `MUMBLE_NEO_<NAME>` environment fallback (server/cmd/mumble-neo/env.go).
//!
//! The flags this server acts on are the fields of [`Args`] (the TLS ones,
//! `-tls-cert` to `-http-listen`, checked as Go's `config.Validate` checks
//! them). The other flags the harnesses pass to the Go server are accepted
//! and ignored (`IGNORED`), so one harness command line serves both
//! implementations; any other flag is an error, exit 2, like Go's.

pub const DEFAULT_LISTEN: &str = ":8443";
pub const DEFAULT_DATA_DIR: &str = "data";

/// Flags the Go server has that this server accepts and does not act on yet.
/// Boolean ones take no separate value (`-mumble-classic=false`).
const IGNORED_BOOL: &[&str] = &["mumble-classic"];
const IGNORED_VALUE: &[&str] = &[
    "log-level",
    "max-attachment-bytes",
    "name",
    "classic-listen",
];

/// Go's `config.MaxServerNameBytes` and `MaxUsersLimit`.
const MAX_SERVER_NAME_BYTES: usize = 128;
const MAX_USERS_LIMIT: u32 = 100_000;

#[derive(Debug, PartialEq, Eq)]
pub struct Args {
    pub version: bool,
    pub healthcheck: bool,
    pub listen: String,
    pub data_dir: String,
    /// `-server-name`: the name `/api/v1/info` shows ("mumble-neo").
    pub server_name: String,
    /// `-max-users` (100): shown by `/api/v1/info`.
    pub max_users: u32,
    /// `-server-password`: only whether it is set shows (`passwordRequired`).
    pub server_password: String,
    /// `-public-url`: the base URL `/api/v1/info` advertises ("" = from Host).
    pub public_url: String,
    /// `-web-dir`: serve the web client from here, not from the binary.
    pub web_dir: String,
    /// `-allowed-origins`: comma separated Origins that may open a
    /// WebTransport session besides the page's own host.
    pub allowed_origins: Vec<String>,
    /// `-allow-any-origin`: skip the Origin check (development only).
    pub allow_any_origin: bool,
    /// `-trusted-proxies`: comma separated reverse proxy addresses or CIDRs
    /// whose `X-Forwarded-For` is believed for relay clients (default none).
    pub trusted_proxies: Vec<String>,
    /// `-tls-cert` / `-tls-key`: a PEM chain and key for both listeners,
    /// reloaded when the files change or on SIGHUP.
    pub tls_cert: String,
    pub tls_key: String,
    /// `-acme-domains`: get certificates for these names from an ACME CA.
    pub acme_domains: Vec<String>,
    /// `-acme-email`: the ACME account's contact.
    pub acme_email: String,
    /// `-acme-directory`: the CA's directory URL ("" = Let's Encrypt).
    pub acme_directory: String,
    /// `-acme-http-listen`: also answer HTTP-01 challenges here (e.g. `:80`).
    pub acme_http_listen: String,
    /// `-http-listen`: plain HTTP on a loopback host:port, for a proxy on the
    /// same machine that terminates TLS.
    pub http_listen: String,
    /// The other configuration flags the session layer reads
    /// (`config::FLAGS`: `-registered-only`, `-admin-token`, `-welcome-text`,
    /// the limits, ...), as (name, value) in the order given; a flag not on
    /// the command line is read from its `MUMBLE_NEO_<NAME>` variable.
    pub session: Vec<(String, String)>,
    /// Flags accepted but not acted on, in the order given (for a log line).
    pub ignored: Vec<String>,
}

fn env_name(flag: &str) -> String {
    format!(
        "MUMBLE_NEO_{}",
        flag.to_uppercase().replace(['-', '.'], "_")
    )
}

/// Parse `args` (without the program name). `env` looks a variable up; the
/// command line wins over it, an empty variable counts as unset.
pub fn parse(args: &[String], env: &dyn Fn(&str) -> Option<String>) -> Result<Args, String> {
    let mut out = Args {
        version: false,
        healthcheck: false,
        listen: String::new(),
        data_dir: String::new(),
        server_name: String::new(),
        max_users: 0,
        server_password: String::new(),
        public_url: String::new(),
        web_dir: String::new(),
        allowed_origins: Vec::new(),
        allow_any_origin: false,
        trusted_proxies: Vec::new(),
        tls_cert: String::new(),
        tls_key: String::new(),
        acme_domains: Vec::new(),
        acme_email: String::new(),
        acme_directory: String::new(),
        acme_http_listen: String::new(),
        http_listen: String::new(),
        session: Vec::new(),
        ignored: Vec::new(),
    };
    let (mut tls_cert, mut tls_key, mut acme_domains, mut acme_email) = (None, None, None, None);
    let (mut acme_directory, mut acme_http_listen, mut http_listen) = (None, None, None);
    let (mut allowed_origins, mut allow_any_origin) = (None, None);
    let mut trusted_proxies = None;
    let (mut listen, mut data_dir) = (None, None);
    let (mut server_name, mut max_users, mut server_password, mut public_url, mut web_dir) =
        (None, None, None, None, None);
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        i += 1;
        let body = arg
            .strip_prefix("--")
            .or_else(|| arg.strip_prefix('-'))
            .filter(|b| !b.is_empty() && !b.starts_with('-') && !b.starts_with('='))
            .ok_or_else(|| format!("bad flag syntax: {arg}"))?;
        let (name, inline) = match body.split_once('=') {
            Some((n, v)) => (n, Some(v.to_string())),
            None => (body, None),
        };
        let mut value = |what: &str| -> Result<String, String> {
            if let Some(v) = inline.clone() {
                return Ok(v);
            }
            let v = args
                .get(i)
                .cloned()
                .ok_or_else(|| format!("flag needs an argument: -{what}"))?;
            i += 1;
            Ok(v)
        };
        match name {
            "version" => out.version = bool_value(name, inline.as_deref())?,
            "healthcheck" => out.healthcheck = bool_value(name, inline.as_deref())?,
            "listen" => listen = Some(value(name)?),
            "data-dir" => data_dir = Some(value(name)?),
            "server-name" => server_name = Some(value(name)?),
            "max-users" => max_users = Some(value(name)?),
            "server-password" => server_password = Some(value(name)?),
            "public-url" => public_url = Some(value(name)?),
            "web-dir" => web_dir = Some(value(name)?),
            "allowed-origins" => allowed_origins = Some(value(name)?),
            "trusted-proxies" => trusted_proxies = Some(value(name)?),
            "tls-cert" => tls_cert = Some(value(name)?),
            "tls-key" => tls_key = Some(value(name)?),
            "acme-domains" => acme_domains = Some(value(name)?),
            "acme-email" => acme_email = Some(value(name)?),
            "acme-directory" => acme_directory = Some(value(name)?),
            "acme-http-listen" => acme_http_listen = Some(value(name)?),
            "http-listen" => http_listen = Some(value(name)?),
            "allow-any-origin" => allow_any_origin = Some(bool_value(name, inline.as_deref())?),
            n if crate::config::flag_kind(n).is_some() => {
                let v = if crate::config::flag_kind(n) == Some(true) {
                    match inline.as_deref() {
                        None => "true".to_string(),
                        Some(v) => {
                            bool_value(n, Some(v))?;
                            v.to_string()
                        }
                    }
                } else {
                    value(n)?
                };
                out.session.retain(|(k, _)| k != n);
                out.session.push((n.to_string(), v));
            }
            n if IGNORED_BOOL.contains(&n) => {
                bool_value(n, inline.as_deref())?;
                out.ignored.push(arg.clone());
            }
            n if IGNORED_VALUE.contains(&n) => {
                let v = value(n)?;
                out.ignored.push(format!("-{n}={v}"));
            }
            _ => return Err(format!("flag provided but not defined: -{name}")),
        }
    }
    let from_env = |flag: &str| env(&env_name(flag)).filter(|v| !v.is_empty());
    for (name, _) in crate::config::FLAGS {
        if !out.session.iter().any(|(k, _)| k == name)
            && let Some(v) = from_env(name)
        {
            out.session.push((name.to_string(), v));
        }
    }
    out.listen = listen
        .or_else(|| from_env("listen"))
        .unwrap_or_else(|| DEFAULT_LISTEN.into());
    out.data_dir = data_dir
        .or_else(|| from_env("data-dir"))
        .unwrap_or_else(|| DEFAULT_DATA_DIR.into());
    let string = |v: Option<String>, flag: &str| v.or_else(|| from_env(flag)).unwrap_or_default();
    out.server_password = string(server_password, "server-password");
    out.public_url = string(public_url, "public-url");
    out.web_dir = string(web_dir, "web-dir");
    out.allowed_origins = string(allowed_origins, "allowed-origins")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();
    out.trusted_proxies = string(trusted_proxies, "trusted-proxies")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();
    crate::relay::parse_trusted_proxies(&out.trusted_proxies)
        .map_err(|e| format!("-trusted-proxies: {e}"))?;
    out.tls_cert = string(tls_cert, "tls-cert");
    out.tls_key = string(tls_key, "tls-key");
    out.acme_domains = string(acme_domains, "acme-domains")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();
    out.acme_email = string(acme_email, "acme-email");
    out.acme_directory = string(acme_directory, "acme-directory");
    out.acme_http_listen = string(acme_http_listen, "acme-http-listen");
    out.http_listen = string(http_listen, "http-listen");
    // Go `config.Validate`.
    if out.tls_cert.is_empty() != out.tls_key.is_empty() {
        return Err("-tls-cert and -tls-key must be given together".into());
    }
    if !out.acme_domains.is_empty() && !out.tls_cert.is_empty() {
        return Err("-acme-domains and -tls-cert are mutually exclusive".into());
    }
    if !out.http_listen.is_empty() {
        let loopback = split_host_port(&out.http_listen)
            .and_then(|(h, _)| h.parse::<std::net::IpAddr>().ok())
            .is_some_and(|ip| ip.is_loopback());
        if !loopback {
            return Err(format!(
                "-http-listen {:?}: want a loopback address and port (e.g. 127.0.0.1:8080): plain HTTP must never leave the machine",
                out.http_listen
            ));
        }
    }
    out.allow_any_origin = match allow_any_origin {
        Some(b) => b,
        None => match from_env("allow-any-origin") {
            Some(v) => bool_value("allow-any-origin", Some(&v))?,
            None => false,
        },
    };
    out.server_name = server_name
        .or_else(|| from_env("server-name"))
        .unwrap_or_else(|| "mumble-neo".into());
    if out.server_name.trim().is_empty() || out.server_name.len() > MAX_SERVER_NAME_BYTES {
        return Err(format!(
            "-server-name: must not be empty and at most {MAX_SERVER_NAME_BYTES} bytes"
        ));
    }
    out.max_users = match max_users.or_else(|| from_env("max-users")) {
        None => 100,
        Some(v) => v
            .parse::<u32>()
            .map_err(|_| format!("invalid value {v:?} for flag -max-users: parse error"))?,
    };
    if !(1..=MAX_USERS_LIMIT).contains(&out.max_users) {
        return Err(format!(
            "-max-users: must be between 1 and {MAX_USERS_LIMIT}"
        ));
    }
    Ok(out)
}

fn bool_value(name: &str, inline: Option<&str>) -> Result<bool, String> {
    match inline {
        None => Ok(true),
        Some("1" | "t" | "T" | "true" | "TRUE" | "True") => Ok(true),
        Some("0" | "f" | "F" | "false" | "FALSE" | "False") => Ok(false),
        Some(v) => Err(format!("invalid boolean value {v:?} for -{name}")),
    }
}

/// `host:port` of the `/healthz` probe for a `-listen` value, as the Go server
/// derives it: an unspecified or missing host becomes 127.0.0.1, an
/// unparsable value 127.0.0.1:8443. Returns (host, port).
pub fn health_target(listen: &str) -> (String, String) {
    let (host, port) = match split_host_port(listen) {
        Some(hp) => hp,
        None => return ("127.0.0.1".into(), "8443".into()),
    };
    let unspecified = host.is_empty()
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_unspecified());
    (
        if unspecified {
            "127.0.0.1".into()
        } else {
            host
        },
        port,
    )
}

fn split_host_port(s: &str) -> Option<(String, String)> {
    if let Some(rest) = s.strip_prefix('[') {
        let (host, tail) = rest.split_once(']')?;
        let port = tail.strip_prefix(':')?;
        return Some((host.to_string(), port.to_string()));
    }
    let (host, port) = s.rsplit_once(':')?;
    if host.contains(':') || port.is_empty() {
        return None;
    }
    Some((host.to_string(), port.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }
    fn no_env(_: &str) -> Option<String> {
        None
    }

    #[test]
    fn defaults() {
        let a = parse(&[], &no_env).unwrap();
        assert_eq!((a.listen.as_str(), a.data_dir.as_str()), (":8443", "data"));
        assert!(!a.version && !a.healthcheck);
    }

    /// The TLS flags, their `MUMBLE_NEO_*` fallbacks and Go's checks.
    #[test]
    fn tls_flags_like_go() {
        let env = |k: &str| (k == "MUMBLE_NEO_ACME_EMAIL").then(|| "ops@example.com".to_string());
        let a = parse(
            &v(&[
                "-acme-domains",
                " voice.example.com, b.example.com ,",
                "-acme-directory",
                "https://acme.example/dir",
                "-acme-http-listen",
                ":80",
                "-http-listen",
                "[::1]:8080",
            ]),
            &env,
        )
        .unwrap();
        assert_eq!(a.acme_domains, ["voice.example.com", "b.example.com"]);
        assert_eq!(a.acme_email, "ops@example.com");
        assert_eq!(a.acme_directory, "https://acme.example/dir");
        assert_eq!(
            (a.acme_http_listen.as_str(), a.http_listen.as_str()),
            (":80", "[::1]:8080")
        );
        assert!(a.ignored.is_empty());

        let a = parse(&v(&["-tls-cert", "c.pem", "-tls-key=k.pem"]), &no_env).unwrap();
        assert_eq!(
            (a.tls_cert.as_str(), a.tls_key.as_str()),
            ("c.pem", "k.pem")
        );

        for (args, want) in [
            (
                &["-tls-key", "k.pem"][..],
                "-tls-cert and -tls-key must be given together",
            ),
            (
                &[
                    "-acme-domains",
                    "a.example",
                    "-tls-cert",
                    "c",
                    "-tls-key",
                    "k",
                ],
                "-acme-domains and -tls-cert are mutually exclusive",
            ),
            (
                &["-http-listen", "192.168.1.10:80"],
                "want a loopback address",
            ),
            (&["-http-listen", ":8080"], "want a loopback address"),
            (
                &["-http-listen", "localhost:8080"],
                "want a loopback address",
            ),
        ] {
            let e = parse(&v(args), &no_env).unwrap_err();
            assert!(e.contains(want), "{args:?}: {e}");
        }
    }

    #[test]
    fn version_both_dash_styles() {
        assert!(parse(&v(&["-version"]), &no_env).unwrap().version);
        assert!(parse(&v(&["--version"]), &no_env).unwrap().version);
        assert!(!parse(&v(&["-version=false"]), &no_env).unwrap().version);
    }

    #[test]
    fn flags_and_env() {
        let env = |k: &str| (k == "MUMBLE_NEO_DATA_DIR").then(|| "/d".to_string());
        let a = parse(
            &v(&[
                "-listen",
                "127.0.0.1:9",
                "-mumble-classic=false",
                "-log-level",
                "info",
            ]),
            &env,
        )
        .unwrap();
        assert_eq!(a.listen, "127.0.0.1:9");
        assert_eq!(a.data_dir, "/d");
        assert_eq!(a.ignored, vec!["-mumble-classic=false", "-log-level=info"]);
    }

    #[test]
    fn media_limit_flags_come_from_the_command_line_or_env() {
        let env =
            |k: &str| (k == "MUMBLE_NEO_MAX_SHARE_AUDIO_BANDWIDTH").then(|| "32000".to_string());
        let a = parse(
            &v(&[
                "-max-camera-bandwidth",
                "150000",
                "--max-video-frame-bytes=20000",
            ]),
            &env,
        )
        .unwrap();
        let get = |n: &str| {
            a.session
                .iter()
                .find(|(k, _)| k == n)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(get("max-camera-bandwidth"), Some("150000"));
        assert_eq!(get("max-video-frame-bytes"), Some("20000"));
        assert_eq!(get("max-share-audio-bandwidth"), Some("32000"));
        assert!(a.ignored.is_empty());
    }

    #[test]
    fn command_line_beats_env() {
        let env = |k: &str| (k == "MUMBLE_NEO_LISTEN").then(|| ":1".to_string());
        assert_eq!(parse(&v(&["-listen=:2"]), &env).unwrap().listen, ":2");
        assert_eq!(parse(&[], &env).unwrap().listen, ":1");
    }

    #[test]
    fn web_flags_and_their_defaults() {
        let a = parse(&[], &no_env).unwrap();
        assert_eq!(
            (a.server_name.as_str(), a.max_users, a.web_dir.as_str()),
            ("mumble-neo", 100, "")
        );
        assert!(a.server_password.is_empty() && a.public_url.is_empty());
        let env = |k: &str| (k == "MUMBLE_NEO_MAX_USERS").then(|| "9".to_string());
        let a = parse(
            &v(&[
                "-server-name=Den",
                "-server-password",
                "x",
                "-public-url=https://v.example.com",
                "-web-dir",
                "/w",
            ]),
            &env,
        )
        .unwrap();
        assert_eq!(a.server_name, "Den");
        assert_eq!(a.max_users, 9);
        assert_eq!(
            (
                a.server_password.as_str(),
                a.public_url.as_str(),
                a.web_dir.as_str()
            ),
            ("x", "https://v.example.com", "/w")
        );
        assert!(a.ignored.is_empty());
    }

    #[test]
    fn origin_flags_and_env() {
        let a = parse(&[], &no_env).unwrap();
        assert!(a.allowed_origins.is_empty() && !a.allow_any_origin);
        let a = parse(
            &v(&[
                "-allowed-origins",
                "https://a.example, https://b.example,",
                "-allow-any-origin",
            ]),
            &no_env,
        )
        .unwrap();
        assert_eq!(
            a.allowed_origins,
            vec!["https://a.example", "https://b.example"]
        );
        assert!(a.allow_any_origin && a.ignored.is_empty());
        let env = |k: &str| match k {
            "MUMBLE_NEO_ALLOWED_ORIGINS" => Some("https://c.example".to_string()),
            "MUMBLE_NEO_ALLOW_ANY_ORIGIN" => Some("true".to_string()),
            _ => None,
        };
        let a = parse(&[], &env).unwrap();
        assert_eq!(a.allowed_origins, vec!["https://c.example"]);
        assert!(a.allow_any_origin);
        assert!(
            !parse(&v(&["-allow-any-origin=false"]), &env)
                .unwrap()
                .allow_any_origin
        );
    }

    #[test]
    fn trusted_proxies_flag_env_and_errors() {
        assert!(parse(&[], &no_env).unwrap().trusted_proxies.is_empty());
        let a = parse(&v(&["-trusted-proxies", "10.0.0.0/8, 192.0.2.1,"]), &no_env).unwrap();
        assert_eq!(a.trusted_proxies, vec!["10.0.0.0/8", "192.0.2.1"]);
        let env = |k: &str| (k == "MUMBLE_NEO_TRUSTED_PROXIES").then(|| "::1".to_string());
        assert_eq!(parse(&[], &env).unwrap().trusted_proxies, vec!["::1"]);
        let e = parse(&v(&["-trusted-proxies=nope"]), &no_env).unwrap_err();
        assert_eq!(e, "-trusted-proxies: not an IP address or CIDR: nope");
    }

    #[test]
    fn bad_web_values_are_errors() {
        for bad in [
            &["-max-users=0"][..],
            &["-max-users=100001"],
            &["-max-users=many"],
            &["-server-name= "],
        ] {
            assert!(parse(&v(bad), &no_env).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn unknown_flag_is_an_error() {
        let e = parse(&v(&["-nope"]), &no_env).unwrap_err();
        assert_eq!(e, "flag provided but not defined: -nope");
        assert!(parse(&v(&["-listen"]), &no_env).is_err());
    }

    #[test]
    fn health_target_like_go() {
        let t = |s| health_target(s);
        assert_eq!(t("0.0.0.0:8443"), ("127.0.0.1".into(), "8443".into()));
        assert_eq!(t(":9000"), ("127.0.0.1".into(), "9000".into()));
        assert_eq!(t("[::]:8443"), ("127.0.0.1".into(), "8443".into()));
        assert_eq!(t("10.0.0.5:8443"), ("10.0.0.5".into(), "8443".into()));
        assert_eq!(t("garbage"), ("127.0.0.1".into(), "8443".into()));
    }
}
