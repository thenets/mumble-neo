//! Command line, shaped like Go's `flag` package and the Go server's
//! `MUMBLE_NEO_<NAME>` environment fallback (server/cmd/mumble-neo/env.go).
//!
//! Only `-version`, `-healthcheck`, `-listen` and `-data-dir` do anything in
//! this first step. The other flags the harnesses pass to the Go server are
//! accepted and ignored (`IGNORED`), so one harness command line serves both
//! implementations; any other flag is an error, exit 2, like Go's.

pub const DEFAULT_LISTEN: &str = ":8443";
pub const DEFAULT_DATA_DIR: &str = "data";

/// Flags the Go server has that this server accepts and does not act on yet.
/// Boolean ones take no separate value (`-mumble-classic=false`).
const IGNORED_BOOL: &[&str] = &["mumble-classic", "allow-any-origin"];
const IGNORED_VALUE: &[&str] = &[
    "log-level",
    "server-password",
    "max-attachment-bytes",
    "web-dir",
    "allowed-origins",
    "public-url",
    "name",
    "classic-listen",
];

#[derive(Debug, PartialEq, Eq)]
pub struct Args {
    pub version: bool,
    pub healthcheck: bool,
    pub listen: String,
    pub data_dir: String,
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
        ignored: Vec::new(),
    };
    let (mut listen, mut data_dir) = (None, None);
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
    out.listen = listen
        .or_else(|| from_env("listen"))
        .unwrap_or_else(|| DEFAULT_LISTEN.into());
    out.data_dir = data_dir
        .or_else(|| from_env("data-dir"))
        .unwrap_or_else(|| DEFAULT_DATA_DIR.into());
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
    fn command_line_beats_env() {
        let env = |k: &str| (k == "MUMBLE_NEO_LISTEN").then(|| ":1".to_string());
        assert_eq!(parse(&v(&["-listen=:2"]), &env).unwrap().listen, ":2");
        assert_eq!(parse(&[], &env).unwrap().listen, ":1");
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
