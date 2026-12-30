//! The command line, as the Go server's (`server/cmd/mumble-neo`,
//! `server/internal/config`): every flag of Go's `-h` ([`FLAGS`], checked
//! against Go's own output by `tests/cli_usage.rs`), parsed by the rules of
//! Go's `flag` package, each also settable as `MUMBLE_NEO_<NAME>` with
//! `env.go`'s precedence, then checked as `config.Validate` checks them.
//!
//! The steps and their failures are Go's:
//! - [`parse_full`]: the command line (an error is the flag package's, which
//!   prints it and the usage and exits 2; `-h` prints the usage and exits
//!   0), then the environment for every flag the command line did not set
//!   (an invalid value is `invalid value "x" for MUMBLE_NEO_X (flag -x): ...`,
//!   exit 1), and the `MUMBLE_NEO_*` variables that match no flag, which are
//!   warned about.
//! - `-version` and `-healthcheck` run before anything is checked.
//! - [`validate`]: every problem of `config.Validate`, one per line, exit 1.

use crate::config;
use crate::relay::go_quote;

pub const DEFAULT_LISTEN: &str = ":8443";
pub const DEFAULT_DATA_DIR: &str = "data";

/// The classic Mumble gateway's default address (murmur's port, TCP and UDP).
pub const DEFAULT_CLASSIC_LISTEN: &str = ":64738";

/// How a flag's value is read (Go: the `flag.Value` behind it).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// `fs.StringVar`: any text.
    Str,
    /// `fs.BoolVar`: `strconv.ParseBool`; on the command line `-x` alone is
    /// true and a value needs `-x=false`.
    Bool,
    /// `config.uint32Value`: decimal, 32 bits.
    U32,
    /// `fs.Uint64Var`: `strconv.ParseUint(s, 0, 64)`.
    U64,
    /// `fs.DurationVar`: `time.ParseDuration`.
    Duration,
    /// `config.listValue`: comma separated, blanks dropped.
    List,
}

impl Kind {
    /// The type name `flag.PrintDefaults` writes after the flag.
    fn type_name(self) -> &'static str {
        match self {
            Kind::Str => "string",
            Kind::Bool => "",
            Kind::U32 | Kind::List => "value",
            Kind::U64 => "uint",
            Kind::Duration => "duration",
        }
    }

    /// The text of the type's zero value (`flag.isZeroValue`).
    fn zero(self) -> &'static str {
        match self {
            Kind::Str | Kind::List => "",
            Kind::Bool => "false",
            Kind::U32 | Kind::U64 => "0",
            Kind::Duration => "0s",
        }
    }
}

/// One flag: its name, kind, default (as Go's `DefValue` prints it) and
/// usage text, word for word Go's.
pub struct Flag {
    pub name: &'static str,
    pub kind: Kind,
    pub default: &'static str,
    pub usage: &'static str,
}

const fn f(name: &'static str, kind: Kind, default: &'static str, usage: &'static str) -> Flag {
    Flag {
        name,
        kind,
        default,
        usage,
    }
}

use Kind::{Bool, Duration as Dur, List, Str, U32, U64};

/// Every flag of the Go server, in `config.RegisterFlags` order, then
/// `main.go`'s `-acme-http-listen` and `meta.go`'s `-version` and
/// `-healthcheck`.
#[rustfmt::skip]
pub const FLAGS: &[Flag] = &[
    f("listen", Str, DEFAULT_LISTEN, "host:port for HTTPS (TCP) and HTTP/3 + WebTransport (UDP)"),
    f("http-listen", Str, "", "also serve plain HTTP (no TLS) on this loopback host:port, for a TLS-terminating reverse proxy on the same machine"),
    f("public-url", Str, "", "base URL advertised to clients (default: derived from the request Host)"),
    f("allowed-origins", List, "", "comma-separated Origins allowed to connect (default: same host only)"),
    f("allow-any-origin", Bool, "false", "accept any Origin (development only)"),
    f("trusted-proxies", List, "", "comma-separated reverse proxy addresses or CIDRs whose X-Forwarded-For is believed for relay clients (default: none)"),
    f("data-dir", Str, DEFAULT_DATA_DIR, "directory for neo.db, development certificates and the ACME cache"),
    f("tls-cert", Str, "", "PEM certificate chain (reloaded on SIGHUP or change)"),
    f("tls-key", Str, "", "PEM private key for -tls-cert"),
    f("acme-domains", List, "", "comma-separated domain names to get certificates for via ACME"),
    f("acme-email", Str, "", "ACME account contact e-mail"),
    f("acme-directory", Str, "", "ACME directory URL (default: Let's Encrypt production)"),
    f("server-name", Str, "mumble-neo", "server display name"),
    f("welcome-text", Str, "", "welcome text shown after joining"),
    f("welcome-text-file", Str, "", "read the welcome text from this file"),
    f("server-password", Str, "", "password required from unregistered users"),
    f("registered-only", Bool, "false", "only admit registered users"),
    f("admin-token", Str, "", "admin bootstrap token (default: generated and logged on first start)"),
    f("admin-fingerprints", List, "", "comma-separated identity fingerprints with superuser rights"),
    f("max-users", U32, "100", "maximum concurrent users"),
    f("max-bandwidth", U32, "82000", "maximum voice bandwidth per user, bits per second"),
    f("uplink-bandwidth", U64, "0", "the server's outgoing link capacity, bits per second; the admin status window warns near it (0 = unknown)"),
    f("text-message-length", U32, "5000", "maximum text message length, bytes"),
    f("max-avatar-bytes", U32, "131072", "maximum avatar size, bytes"),
    f("max-attachment-bytes", U32, "4194304", "maximum attachment size, bytes"),
    f("blob-upload-bytes-per-minute", U32, "8388608", "blob upload bytes per minute per session (0 = unlimited)"),
    f("blob-uploads-in-flight-bytes", U64, "67108864", "declared bytes of all blob uploads in progress (0 = unlimited)"),
    f("blob-store-max-bytes", U64, "1073741824", "total bytes of stored blobs (0 = unlimited)"),
    f("blob-gc-age", Dur, "6h0m0s", "delete unreferenced blobs not stored or fetched for this long"),
    f("guest-avatar-retention", Dur, "720h0m0s", "forget a guest's remembered avatar after this long without the guest connecting"),
    f("guest-avatar-max", U32, "1000", "most guest avatars remembered; the least recently used are forgotten first (0 = no limit)"),
    f("account-retention", Dur, "8760h0m0s", "delete a registered account after this long without it connecting; online, admin and other ACL-named accounts are kept (0 = never)"),
    f("max-registered-users", U32, "1000", "most registered accounts; registering more is refused (0 = no limit)"),
    f("max-comment-length", U32, "5000", "maximum comment / channel description length, bytes"),
    f("inline-text-threshold", U32, "128", "comments/descriptions longer than this are sent by hash"),
    f("message-limit", U32, "1", "text messages per second per user"),
    f("message-burst", U32, "5", "text message burst per user"),
    f("plugin-message-limit", U32, "4", "plugin messages per second per user"),
    f("plugin-message-burst", U32, "15", "plugin message burst per user"),
    f("channel-nesting-limit", U32, "10", "maximum channel depth"),
    f("channel-count-limit", U32, "1000", "maximum number of channels"),
    f("max-listeners-per-channel", U32, "0", "maximum listeners per channel (0 = unlimited)"),
    f("max-listeners-per-user", U32, "0", "maximum channels one user may listen to (0 = unlimited)"),
    f("username-regex", Str, r"[ \-=\w\[\]\{\}\(\)\@\|\.]+", "regular expression a username must match entirely"),
    f("channel-name-regex", Str, r"[ \-=\w\#\[\]\{\}\(\)\@\|]+", "regular expression a channel name must match entirely"),
    f("default-channel", U32, "0", "channel id new users join"),
    f("remember-channel", Bool, "true", "registered users rejoin their last channel"),
    f("screen-share", Bool, "true", "relay screen shares (VP9 video + Opus audio)"),
    f("max-video-bandwidth", U32, "4000000", "maximum screen share video bandwidth per share, bits per second"),
    f("max-video-frame-bytes", U32, "1048576", "largest encoded screen share video frame, bytes"),
    f("max-video-width", U32, "1920", "largest screen share width, pixels (even)"),
    f("max-video-height", U32, "1080", "largest screen share height, pixels (even)"),
    f("max-video-fps", U32, "30", "highest screen share frame rate"),
    f("max-screen-shares-per-channel", U32, "2", "maximum concurrent screen shares in one channel"),
    f("max-share-audio-bandwidth", U32, "138000", "maximum screen share audio bandwidth per share, bits per second"),
    f("video-transcode", Str, "auto", "add a server-transcoded low layer to screen shares: auto (when the ffmpeg binary resolves), on or off"),
    f("ffmpeg", Str, "ffmpeg", "ffmpeg binary for -video-transcode (a name looked up in PATH, or a path)"),
    f("video-transcode-max", U32, "4", "most screen share transcoders running at once"),
    f("camera", Bool, "true", "relay camera video (VP9)"),
    f("max-camera-bandwidth", U32, "2000000", "maximum video bandwidth per camera (all its layers), bits per second"),
    f("max-camera-frame-bytes", U32, "262144", "largest encoded camera video frame, bytes"),
    f("max-camera-width", U32, "1280", "largest camera long side, pixels (even; either orientation)"),
    f("max-camera-height", U32, "720", "largest camera short side, pixels (even; either orientation)"),
    f("max-camera-fps", U32, "30", "highest camera frame rate"),
    f("max-cameras-per-channel", U32, "16", "maximum concurrent cameras in one channel"),
    f("camera-transcode", Bool, "true", "add a server-transcoded low layer to cameras larger than 320x180 (needs -video-transcode on or auto with ffmpeg)"),
    f("camera-transcode-max", U32, "4", "most camera transcoders running at once"),
    f("mumble-classic", Bool, "true", "accept classic Mumble clients (their audio is decrypted by the server: not end-to-end encrypted)"),
    f("mumble-classic-listen", Str, DEFAULT_CLASSIC_LISTEN, "host:port for classic Mumble clients, TCP (TLS control) and UDP (voice)"),
    f("mumble-classic-tls-cert", Str, "", "PEM certificate chain for the classic port only (default: the HTTPS certificate); reloaded on change"),
    f("mumble-classic-tls-key", Str, "", "PEM private key for -mumble-classic-tls-cert"),
    f("allow-recording", Bool, "false", "allow clients to record"),
    f("suggest-positional", Bool, "false", "suggest clients enable positional audio"),
    f("suggest-push-to-talk", Bool, "false", "suggest clients use push-to-talk"),
    f("log-level", Str, "info", "debug, info, warn or error"),
    f("log-format", Str, "text", "text or json"),
    f("web-dir", Str, "", "serve the web client from this directory instead of the embedded build (development)"),
    f("acme-http-listen", Str, "", "with -acme-domains, also answer ACME HTTP-01 challenges on this address (e.g. :80)"),
    f("version", Bool, "false", "print the version and exit"),
    f("healthcheck", Bool, "false", "probe /healthz on the -listen address and exit 0 if healthy (for container health checks)"),
];

/// Go's `envExempt`: actions, never set from the environment (a stray
/// `MUMBLE_NEO_HEALTHCHECK` would turn the server into a probe).
pub const ENV_EXEMPT: &[&str] = &["healthcheck", "version"];

/// Go's `envPrefix`.
pub const ENV_PREFIX: &str = "MUMBLE_NEO_";

pub fn flag(name: &str) -> Option<&'static Flag> {
    FLAGS.iter().find(|f| f.name == name)
}

/// Go's `envName`: `-allow-any-origin` is `MUMBLE_NEO_ALLOW_ANY_ORIGIN`.
pub fn env_name(flag: &str) -> String {
    format!(
        "{ENV_PREFIX}{}",
        flag.to_uppercase().replace(['-', '.'], "_")
    )
}

#[derive(Debug, PartialEq, Eq)]
pub struct Args {
    /// `-h` / `-help`: print the usage (Go's flag package: to stderr, exit 0).
    pub help: bool,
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
    /// `-mumble-classic` (default true): accept classic Mumble clients
    /// (their audio is decrypted by the server: not end-to-end encrypted).
    pub classic: bool,
    /// `-mumble-classic-listen` (":64738"): their TLS control (TCP) and
    /// voice (UDP), on one port.
    pub classic_listen: String,
    /// `-mumble-classic-tls-cert` / `-key`: a certificate for the classic
    /// port only (default: the HTTPS one), reloaded on change.
    pub classic_tls_cert: String,
    pub classic_tls_key: String,
    /// `-log-level` (debug, info, warn, error) and `-log-format` (text,
    /// json): the server log (`slog`).
    pub log_level: String,
    pub log_format: String,
    /// `-video-transcode` (auto, on, off) and `-ffmpeg`: the transcoded
    /// layer (`transcode`).
    pub video_transcode: String,
    pub ffmpeg: String,
    /// The other configuration flags the session layer reads
    /// (`config::FLAGS`: `-registered-only`, `-admin-token`, `-welcome-text`,
    /// the limits, ...) that the command line or the environment set, as
    /// (name, value) in `config::FLAGS` order.
    pub session: Vec<(String, String)>,
    /// `MUMBLE_NEO_*` variables that match no flag (Go warns about each).
    pub unknown_env: Vec<String>,
    /// Every flag's value in effect (default, environment or command line).
    pub values: std::collections::BTreeMap<&'static str, String>,
}

impl Args {
    fn value(&self, name: &str) -> &str {
        self.values.get(name).map_or("", String::as_str)
    }
}

/// Why parsing stopped.
#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    /// The flag package's error: printed with the usage, exit 2.
    Flag(String),
    /// A bad `MUMBLE_NEO_*` value: `mumble-neo: <it>`, exit 1.
    Env(String),
}

/// Go's `strconv.ParseBool` with the flag package's error.
fn parse_bool(v: &str) -> Result<bool, String> {
    match v {
        "1" | "t" | "T" | "true" | "TRUE" | "True" => Ok(true),
        "0" | "f" | "F" | "false" | "FALSE" | "False" => Ok(false),
        _ => Err("parse error".into()),
    }
}

/// Go's `time.ParseDuration`, in nanoseconds (negative ones too, which
/// `validate` refuses where Go's `Validate` does).
pub fn parse_duration_ns(v: &str) -> Result<i64, String> {
    let bad = || "parse error".to_string();
    let (neg, rest) = match v.strip_prefix('-') {
        Some(r) => (true, r),
        None => (false, v),
    };
    if rest.starts_with(['-', '+']) {
        return Err(bad());
    }
    let d = config::parse_duration(rest).map_err(|_| bad())?;
    let ns = i64::try_from(d.as_nanos()).map_err(|_| bad())?;
    Ok(if neg { -ns } else { ns })
}

/// The flag's `Value.Set`: the value checked by its kind and kept in a form
/// `config::Config::set_flag` reads.
fn set(fl: &Flag, v: &str) -> Result<String, String> {
    match fl.kind {
        Kind::Str | Kind::List => Ok(v.to_string()),
        Kind::Bool => parse_bool(v).map(|b| b.to_string()),
        Kind::U32 => config::parse_u32(v).map(|n| n.to_string()),
        Kind::U64 => config::parse_u64(v).map(|n| n.to_string()),
        Kind::Duration => parse_duration_ns(v).map(|_| v.to_string()),
    }
}

fn list(v: &str) -> Vec<String> {
    v.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect()
}

/// [`parse_full`] for tests: no environment listing, both errors as text.
pub fn parse(args: &[String], env: &dyn Fn(&str) -> Option<String>) -> Result<Args, String> {
    parse_full(args, env, &[]).map_err(|e| match e {
        Error::Flag(s) | Error::Env(s) => s,
    })
}

/// Parses `args` (without the program name) as Go's `flag.Parse` does, then
/// fills each flag the command line did not set from its `MUMBLE_NEO_<NAME>`
/// variable (`env` looks one up; an empty one counts as unset), as Go's
/// `parseFlags`. `environ` names the variables set, for the unknown ones.
pub fn parse_full(
    args: &[String],
    env: &dyn Fn(&str) -> Option<String>,
    environ: &[String],
) -> Result<Args, Error> {
    let mut values: std::collections::BTreeMap<&'static str, String> = FLAGS
        .iter()
        .map(|fl| (fl.name, fl.default.to_string()))
        .collect();
    let mut explicit = std::collections::BTreeSet::new();
    let mut help = false;
    let mut i = 0;
    // Go's FlagSet.parseOne, until the first non-flag argument or "--".
    while i < args.len() {
        let s = &args[i];
        if s.len() < 2 || !s.starts_with('-') {
            break;
        }
        let minuses = if s.as_bytes()[1] == b'-' {
            if s.len() == 2 {
                break;
            }
            2
        } else {
            1
        };
        let body = &s[minuses..];
        if body.is_empty() || body.starts_with(['-', '=']) {
            return Err(Error::Flag(format!("bad flag syntax: {s}")));
        }
        i += 1;
        let (name, inline) = match body[1..].find('=') {
            Some(at) => (&body[..at + 1], Some(&body[at + 2..])),
            None => (body, None),
        };
        let Some(fl) = flag(name) else {
            if name == "h" || name == "help" {
                help = true;
                break;
            }
            return Err(Error::Flag(format!(
                "flag provided but not defined: -{name}"
            )));
        };
        let v = if fl.kind == Kind::Bool {
            let v = inline.unwrap_or("true");
            parse_bool(v).map_err(|e| {
                Error::Flag(format!(
                    "invalid boolean value {} for -{name}: {e}",
                    go_quote(v)
                ))
            })?;
            v.to_string()
        } else {
            match inline {
                Some(v) => v.to_string(),
                None => match args.get(i) {
                    Some(v) => {
                        i += 1;
                        v.clone()
                    }
                    None => {
                        return Err(Error::Flag(format!("flag needs an argument: -{name}")));
                    }
                },
            }
        };
        let kept = set(fl, &v).map_err(|e| {
            Error::Flag(format!(
                "invalid value {} for flag -{name}: {e}",
                go_quote(&v)
            ))
        })?;
        values.insert(fl.name, kept);
        explicit.insert(fl.name);
    }
    if help {
        let mut a = build(values, Vec::new(), Vec::new());
        a.help = true;
        return Ok(a);
    }

    // env.go: in flag name order, the first bad value stops it.
    let mut sorted: Vec<&Flag> = FLAGS.iter().collect();
    sorted.sort_by_key(|f| f.name);
    let mut from_env = std::collections::BTreeSet::new();
    for fl in &sorted {
        if ENV_EXEMPT.contains(&fl.name) || explicit.contains(fl.name) {
            continue;
        }
        let name = env_name(fl.name);
        let Some(v) = env(&name).filter(|v| !v.is_empty()) else {
            continue;
        };
        let kept = set(fl, &v).map_err(|e| {
            Error::Env(format!(
                "invalid value {} for {name} (flag -{}): {e}",
                go_quote(&v),
                fl.name
            ))
        })?;
        values.insert(fl.name, kept);
        from_env.insert(fl.name);
    }
    let known: Vec<String> = FLAGS
        .iter()
        .filter(|f| !ENV_EXEMPT.contains(&f.name))
        .map(|f| env_name(f.name))
        .collect();
    let mut unknown: Vec<String> = environ
        .iter()
        .map(|kv| {
            kv.split_once('=')
                .map_or(kv.as_str(), |(k, _)| k)
                .to_string()
        })
        .filter(|k| k.starts_with(ENV_PREFIX) && !known.contains(k))
        .collect();
    unknown.sort();
    unknown.dedup();

    let session: Vec<(String, String)> = config::FLAGS
        .iter()
        .filter(|(n, _)| explicit.contains(n) || from_env.contains(n))
        .map(|(n, _)| (n.to_string(), values[n].clone()))
        .collect();
    Ok(build(values, session, unknown))
}

fn build(
    values: std::collections::BTreeMap<&'static str, String>,
    session: Vec<(String, String)>,
    unknown_env: Vec<String>,
) -> Args {
    let s = |n: &str| values.get(n).cloned().unwrap_or_default();
    let b = |n: &str| values.get(n).is_some_and(|v| v == "true");
    Args {
        help: false,
        version: b("version"),
        healthcheck: b("healthcheck"),
        listen: s("listen"),
        data_dir: s("data-dir"),
        server_name: s("server-name"),
        max_users: s("max-users").parse().unwrap_or(0),
        server_password: s("server-password"),
        public_url: s("public-url"),
        web_dir: s("web-dir"),
        allowed_origins: list(&s("allowed-origins")),
        allow_any_origin: b("allow-any-origin"),
        trusted_proxies: list(&s("trusted-proxies")),
        tls_cert: s("tls-cert"),
        tls_key: s("tls-key"),
        acme_domains: list(&s("acme-domains")),
        acme_email: s("acme-email"),
        acme_directory: s("acme-directory"),
        acme_http_listen: s("acme-http-listen"),
        http_listen: s("http-listen"),
        classic: b("mumble-classic"),
        classic_listen: s("mumble-classic-listen"),
        classic_tls_cert: s("mumble-classic-tls-cert"),
        classic_tls_key: s("mumble-classic-tls-key"),
        log_level: s("log-level"),
        log_format: s("log-format"),
        video_transcode: s("video-transcode"),
        ffmpeg: s("ffmpeg"),
        session,
        unknown_env,
        values,
    }
}

/// The session layer's configuration: Go's defaults, then `-server-name`,
/// `-max-users`, `-server-password` and the rest of `config::FLAGS` as the
/// command line and the environment set them. Not checked: [`validate`].
pub fn session_config(a: &Args) -> Result<config::Config, String> {
    let mut cfg = config::Config {
        server_name: a.server_name.clone(),
        max_users: a.max_users,
        server_password: a.server_password.clone(),
        ..config::Config::default()
    };
    for (name, value) in &a.session {
        // Go keeps a negative duration and refuses it in Validate; the
        // configuration here holds only non-negative ones, so it is zero
        // until `validate` reports it.
        let negative = flag(name).is_some_and(|f| f.kind == Kind::Duration)
            && parse_duration_ns(value).is_ok_and(|ns| ns < 0);
        cfg.set_flag(name, if negative { "0" } else { value })?;
    }
    Ok(cfg)
}

/// The text after the flags in `-h` (Go: `addEnvUsage`).
pub const ENV_USAGE: &str = "\nEvery flag can also be set from the environment as MUMBLE_NEO_<NAME>, upper case\n\
with dashes as underscores (-allow-any-origin is MUMBLE_NEO_ALLOW_ANY_ORIGIN). A flag given on\n\
the command line takes precedence over the environment.\n";

/// The usage text `-h` prints: Go's `Usage of <argv0>:`, its
/// `flag.PrintDefaults` (flags by name, the type, the usage, a default that
/// is not the zero value), then the note about the environment.
pub fn usage(argv0: &str) -> String {
    let mut s = format!("Usage of {argv0}:\n");
    let mut sorted: Vec<&Flag> = FLAGS.iter().collect();
    sorted.sort_by_key(|f| f.name);
    for fl in sorted {
        let mut line = format!("  -{}", fl.name);
        let t = fl.kind.type_name();
        if !t.is_empty() {
            line.push(' ');
            line.push_str(t);
        }
        line.push_str(if line.len() <= 4 { "\t" } else { "\n    \t" });
        line.push_str(&fl.usage.replace('\n', "\n    \t"));
        if fl.default != fl.kind.zero() {
            if fl.kind == Kind::Str {
                line.push_str(&format!(" (default {})", go_quote(fl.default)));
            } else {
                line.push_str(&format!(" (default {})", fl.default));
            }
        }
        s.push_str(&line);
        s.push('\n');
    }
    s.push_str(ENV_USAGE);
    s
}

/// Go's `net.SplitHostPort`, with its errors (`address X: missing port in
/// address`, ...). An empty port is allowed, as in Go.
pub fn split_host_port_go(hostport: &str) -> Result<(String, String), String> {
    let err = |why: &str| Err(format!("address {hostport}: {why}"));
    let Some(i) = hostport.rfind(':') else {
        return err("missing port in address");
    };
    let (host, j, k);
    if hostport.starts_with('[') {
        let Some(end) = hostport.find(']') else {
            return err("missing ']' in address");
        };
        if end + 1 == hostport.len() {
            return err("missing port in address");
        } else if end + 1 != i {
            if hostport.as_bytes()[end + 1] == b':' {
                return err("too many colons in address");
            }
            return err("missing port in address");
        }
        host = &hostport[1..end];
        (j, k) = (1, end + 1);
    } else {
        host = &hostport[..i];
        if host.contains(':') {
            return err("too many colons in address");
        }
        (j, k) = (0, 0);
    }
    if hostport[j..].contains('[') {
        return err("unexpected '[' in address");
    }
    if hostport[k..].contains(']') {
        return err("unexpected ']' in address");
    }
    Ok((host.to_string(), hostport[i + 1..].to_string()))
}

fn split_host_port(s: &str) -> Option<(String, String)> {
    split_host_port_go(s).ok()
}

/// What Go's `url.Parse` makes of `raw`: (scheme, host, path), or an error.
/// Only what `Validate` looks at.
fn parse_url(raw: &str) -> Result<(String, String, String), ()> {
    if raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(());
    }
    let raw = raw.split_once('#').map_or(raw, |(u, _)| u);
    // getScheme.
    let mut scheme = String::new();
    let mut rest = raw;
    for (i, c) in raw.char_indices() {
        if c.is_ascii_alphabetic() {
            continue;
        }
        if c.is_ascii_digit() || c == '+' || c == '-' || c == '.' {
            if i == 0 {
                break;
            }
            continue;
        }
        if c == ':' {
            if i == 0 {
                return Err(());
            }
            scheme = raw[..i].to_ascii_lowercase();
            rest = &raw[i + 1..];
        }
        break;
    }
    let rest = if rest.ends_with('?') && rest.matches('?').count() == 1 {
        &rest[..rest.len() - 1]
    } else {
        rest.split_once('?').map_or(rest, |(p, _)| p)
    };
    if !rest.starts_with('/') {
        if !scheme.is_empty() {
            return Ok((scheme, String::new(), String::new()));
        }
        let first = rest.split('/').next().unwrap_or("");
        if first.contains(':') {
            return Err(());
        }
        return Ok((scheme, String::new(), rest.to_string()));
    }
    let Some(after) = rest.strip_prefix("//") else {
        return Ok((scheme, String::new(), rest.to_string()));
    };
    if scheme.is_empty() && rest.starts_with("///") {
        return Ok((scheme, String::new(), rest.to_string()));
    }
    let (authority, path) = match after.find('/') {
        Some(i) => (&after[..i], &after[i..]),
        None => (after, ""),
    };
    let host = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let valid_port = |p: &str| {
        p.is_empty() || (p.starts_with(':') && p[1..].bytes().all(|b| b.is_ascii_digit()))
    };
    if host.starts_with('[') {
        let Some(end) = host.rfind(']') else {
            return Err(());
        };
        if !valid_port(&host[end + 1..]) {
            return Err(());
        }
    } else if let Some(i) = host.rfind(':')
        && !valid_port(&host[i..])
    {
        return Err(());
    }
    let ok_host = |c: char| {
        !c.is_ascii() || c.is_ascii_alphanumeric() || "!$&'()*+,;=:[]<>\"-_.~%".contains(c)
    };
    if !host.chars().all(ok_host) {
        return Err(());
    }
    Ok((scheme, host.to_string(), path.to_string()))
}

/// Go's `isAddrOrPrefix`: `netip.ParsePrefix` or `netip.ParseAddr`.
fn is_addr_or_prefix(s: &str) -> bool {
    let addr = |a: &str| -> Option<std::net::IpAddr> {
        if let Some((ip, zone)) = a.split_once('%') {
            // A zone only on an IPv6 address (netip.ParseAddr).
            return match ip.parse::<std::net::Ipv6Addr>() {
                Ok(v6) if !zone.is_empty() => Some(std::net::IpAddr::V6(v6)),
                _ => None,
            };
        }
        a.parse().ok()
    };
    match s.split_once('/') {
        Some((a, bits)) => {
            if a.contains('%') {
                return false;
            }
            let Some(ip) = addr(a) else { return false };
            let digits_ok = !bits.is_empty()
                && bits.bytes().all(|b| b.is_ascii_digit())
                && (bits == "0" || !bits.starts_with('0'));
            let max = if ip.is_ipv4() { 32 } else { 128 };
            digits_ok && bits.parse::<u32>().is_ok_and(|n| n <= max)
        }
        None => addr(s).is_some(),
    }
}

/// `config.Validate`: every problem of the configuration, in Go's order,
/// one per line (Go's `errors.Join`). `cfg` is [`session_config`] of `a`.
pub fn validate(a: &Args, cfg: &config::Config) -> Result<(), String> {
    let mut errs: Vec<String> = Vec::new();
    let mut bad = |s: String| errs.push(s);

    if let Err(e) = split_host_port_go(&a.listen) {
        bad(format!("-listen {}: {e}", go_quote(&a.listen)));
    }
    if !a.public_url.is_empty() {
        let ok = matches!(parse_url(&a.public_url), Ok((s, h, _)) if s == "https" && !h.is_empty());
        if !ok {
            bad(format!(
                "-public-url {}: must be an https:// URL",
                go_quote(&a.public_url)
            ));
        }
    }
    for o in &a.allowed_origins {
        let ok = matches!(parse_url(o), Ok((s, h, p)) if !s.is_empty() && !h.is_empty() && (p.is_empty() || p == "/"));
        if !ok {
            bad(format!(
                "-allowed-origins: {} is not an origin (scheme://host[:port])",
                go_quote(o)
            ));
        }
    }
    for p in &a.trusted_proxies {
        if !is_addr_or_prefix(p) {
            bad(format!(
                "-trusted-proxies: {} is not an IP address or CIDR",
                go_quote(p)
            ));
        }
    }
    if a.data_dir.is_empty() {
        bad("-data-dir must not be empty".into());
    }
    if a.tls_cert.is_empty() != a.tls_key.is_empty() {
        bad("-tls-cert and -tls-key must be given together".into());
    }
    if !a.acme_domains.is_empty() && !a.tls_cert.is_empty() {
        bad("-acme-domains and -tls-cert are mutually exclusive".into());
    }
    for fp in &cfg.admin_fingerprints {
        if !config::is_fingerprint(fp) {
            bad(format!(
                "-admin-fingerprints: {} is not a 64-character lowercase hex SHA-256",
                go_quote(fp)
            ));
        }
    }
    if cfg.max_comment_length == 0 || cfg.max_comment_length > config::MAX_TEXT_LENGTH {
        bad(format!(
            "-max-comment-length must be between 1 and {}",
            config::MAX_TEXT_LENGTH
        ));
    }
    for (flag, why) in cfg.setting_problems() {
        bad(format!("-{flag} {why}"));
    }
    if cfg.blob_uploads_in_flight_bytes != 0
        && cfg.blob_uploads_in_flight_bytes < u64::from(cfg.max_blob_bytes())
    {
        bad(format!(
            "-blob-uploads-in-flight-bytes must be 0 or at least the largest blob limit ({})",
            cfg.max_blob_bytes()
        ));
    }
    let dur = |n: &str| parse_duration_ns(a.value(n)).unwrap_or(0);
    const MINUTE: i64 = 60_000_000_000;
    const HOUR: i64 = 60 * MINUTE;
    if dur("blob-gc-age") < MINUTE {
        bad("-blob-gc-age must be at least 1m".into());
    }
    if dur("guest-avatar-retention") < HOUR {
        bad("-guest-avatar-retention must be at least 1h".into());
    }
    let retention = dur("account-retention");
    if retention != 0 && retention < HOUR {
        bad("-account-retention must be 0 (never) or at least 1h".into());
    }
    if cfg.plugin_message_burst == 0 {
        bad("-plugin-message-burst must be at least 1".into());
    }
    if cfg.channel_count_limit == 0 {
        bad("-channel-count-limit must be at least 1".into());
    }
    if !a.http_listen.is_empty() {
        let loopback = split_host_port(&a.http_listen)
            .and_then(|(h, _)| h.parse::<std::net::IpAddr>().ok())
            .is_some_and(|ip| ip.to_canonical().is_loopback());
        if !loopback {
            bad(format!(
                "-http-listen {}: want a loopback address and port (e.g. 127.0.0.1:8080): plain HTTP must never leave the machine",
                go_quote(&a.http_listen)
            ));
        }
    }
    if a.classic {
        if let Err(e) = split_host_port_go(&a.classic_listen) {
            bad(format!(
                "-mumble-classic-listen {}: {e}",
                go_quote(&a.classic_listen)
            ));
        }
        if a.classic_tls_cert.is_empty() != a.classic_tls_key.is_empty() {
            bad("-mumble-classic-tls-cert and -mumble-classic-tls-key go together".into());
        }
    }
    if let Err(e) = config::compile_full(&cfg.username_regex) {
        bad(format!("-username-regex: {e}"));
    }
    if let Err(e) = config::compile_full(&cfg.channel_name_regex) {
        bad(format!("-channel-name-regex: {e}"));
    }
    if !matches!(a.log_level.as_str(), "debug" | "info" | "warn" | "error") {
        bad(format!(
            "-log-level {}: want debug, info, warn or error",
            go_quote(&a.log_level)
        ));
    }
    if !matches!(a.video_transcode.as_str(), "auto" | "on" | "off") {
        bad(format!(
            "-video-transcode {}: want auto, on or off",
            go_quote(&a.video_transcode)
        ));
    }
    if a.video_transcode != "off" && (a.ffmpeg.is_empty() || cfg.video_transcode_max == 0) {
        bad(format!(
            "-video-transcode {} needs -ffmpeg and a -video-transcode-max of at least 1",
            a.video_transcode
        ));
    }
    if cfg.camera_transcode && cfg.camera_transcode_max == 0 {
        bad("-camera-transcode needs a -camera-transcode-max of at least 1".into());
    }
    if !matches!(a.log_format.as_str(), "text" | "json") {
        bad(format!(
            "-log-format {}: want text or json",
            go_quote(&a.log_format)
        ));
    }
    if errs.is_empty() {
        Ok(())
    } else {
        Err(errs.join("\n"))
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

#[cfg(test)]
mod tests;
