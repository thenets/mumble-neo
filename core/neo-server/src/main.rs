use std::process::ExitCode;

use neo_server::{
    acme, admin, assets, certs, classic, cli, config, gopath, meta, monitor, origin, quic, relay,
    server, session, slog, state, store, testknobs, web,
};

/// Counts the heap for the status window (`monitor::alloc`).
#[global_allocator]
static ALLOC: monitor::alloc::Counting = monitor::alloc::Counting;

/// The host part of a URL (Go: `url.URL.Hostname`): no user info, no port,
/// an IPv6 literal without its brackets; "" when there is none.
fn url_hostname(u: &str) -> String {
    let Some((_, rest)) = u.split_once("://") else {
        return String::new();
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    if let Some(v6) = host.strip_prefix('[') {
        return v6.split(']').next().unwrap_or("").to_string();
    }
    host.split(':').next().unwrap_or("").to_string()
}

/// The classic Mumble gateway over the session layer (Go:
/// `newClassicGateway`). It serves TLS with the HTTPS listener's
/// certificate source (the long-lived development certificate, the
/// -tls-cert files or ACME), never the rotating QUIC certificate, which a
/// Mumble client would have to accept again every few days;
/// -mumble-classic-tls-cert replaces it on the classic port alone.
fn classic_gateway(
    a: &cli::Args,
    tls: &Tls,
    sessions: &std::sync::Arc<session::Manager>,
    store: &std::sync::Arc<store::Store>,
    knobs: &testknobs::Knobs,
    log: &Log,
) -> Result<std::sync::Arc<classic::gateway::Gateway>, String> {
    let certs: std::sync::Arc<dyn certs::Source> = if a.classic_tls_cert.is_empty() {
        tls.tcp.clone()
    } else {
        let f = certs::FileSource::new(
            std::path::Path::new(&a.classic_tls_cert),
            std::path::Path::new(&a.classic_tls_key),
        )
        .map_err(|e| format!("-mumble-classic-tls-cert: {e}"))?;
        f.watch(certs::FILE_POLL, log.clone());
        log(&format!(
            "tls: classic Mumble certificate files cert={:?} not_after={}",
            a.classic_tls_cert,
            certs::rfc3339(f.not_after_time())
        ));
        f
    };
    let host = match a.acme_domains.first() {
        Some(d) => d.clone(),
        None => url_hostname(&a.public_url),
    };
    // The port as written in the flag, as Go's net.SplitHostPort gives it.
    let port = a
        .classic_listen
        .rsplit_once(':')
        .map_or("", |(_, p)| p)
        .to_string();
    let name = if host.is_empty() {
        classic::gateway::DEFAULT_AUTHORITY.to_string()
    } else {
        host.clone()
    };
    let authority = if name.contains(':') {
        format!("[{name}]:{port}")
    } else {
        format!("{name}:{port}")
    };
    let mut o = classic::gateway::Options::new(sessions.clone(), certs);
    o.identities = Some(store.clone());
    o.acme = tls.acme.clone();
    o.default_server_name = host;
    o.authority = authority;
    o.version = meta::VERSION.to_string();
    let (users, limits) = (sessions.clone(), sessions.clone());
    o.ping = classic::udp::PingInfo {
        users: Some(std::sync::Arc::new(move || users.sessions())),
        max_users: a.max_users,
        max_bandwidth: 0,
        limits: Some(std::sync::Arc::new(move || {
            let s = limits.lock();
            (s.config().max_users, s.config().max_bandwidth)
        })),
    };
    o.log = log.clone();
    if let Some(r) = knobs.classic_connect_rate {
        o.connect_rate = r;
    }
    if let Some(b) = knobs.classic_connect_burst {
        o.connect_burst = b;
    }
    classic::gateway::Gateway::new(o)
}

/// What the HTTP handler needs from the command line and the store: the name
/// and user limit in effect (an admin's stored setting wins over the flag, as
/// in Go) and whether the store answers.
fn web_options(
    a: &cli::Args,
    store: &std::sync::Arc<store::Store>,
    assets: assets::Assets,
) -> web::Options {
    let mut o = web::Options::new(meta::VERSION, meta::COMMIT, assets);
    o.name = a.server_name.clone();
    o.max_users = a.max_users;
    o.public_url = a.public_url.clone();
    o.password_required = !a.server_password.is_empty();
    let (flag_name, flag_max, s) = (a.server_name.clone(), a.max_users, store.clone());
    o.live = Some(Box::new(move || {
        web::live_settings(s.config_values().ok().as_ref(), &flag_name, flag_max)
    }));
    let s = store.clone();
    o.store_ok = Some(Box::new(move || s.schema_version().is_ok()));
    o
}

/// The names and addresses the QUIC certificate covers: loopback, the host of
/// `-listen` when it is a specific one, and the host of `-public-url`. (A
/// browser pinning the certificate by hash does not check them; other clients
/// do.)
fn cert_hosts(a: &cli::Args) -> Vec<String> {
    let mut hosts: Vec<String> = ["localhost", "127.0.0.1", "::1"].map(String::from).into();
    let (host, _) = cli::health_target(&a.listen);
    let public = a
        .public_url
        .split_once("://")
        .map(|(_, r)| r.split(['/', ':']).next().unwrap_or("").to_string())
        .unwrap_or_default();
    for h in [host, public] {
        if !h.is_empty() && !hosts.contains(&h) {
            hosts.push(h);
        }
    }
    hosts
}

type Log = slog::Log;

/// The certificate sources of the two listeners (Go `setupCerts`).
struct Tls {
    mode: &'static str,
    tcp: std::sync::Arc<dyn certs::Source>,
    quic: std::sync::Arc<dyn certs::Source>,
    protocols: Vec<&'static str>,
    /// `-tls-cert`: reloaded on SIGHUP.
    files: Option<std::sync::Arc<certs::FileSource>>,
    acme: Option<std::sync::Arc<acme::Acme>>,
}

fn setup_certs(a: &cli::Args, data_dir: &std::path::Path, log: &Log) -> Result<Tls, String> {
    if !a.acme_domains.is_empty() {
        let dir = gopath::join_path(data_dir, "acme");
        let mut o = acme::Options::new(a.acme_domains.clone(), dir.clone());
        o.email = a.acme_email.clone();
        o.directory = a.acme_directory.clone();
        o.http01 = !a.acme_http_listen.is_empty();
        o.log = log.clone();
        let src = acme::Acme::new(o)?;
        log(&format!(
            "tls: ACME domains=\"[{}]\" cache={:?}",
            a.acme_domains.join(" "),
            dir.display().to_string()
        ));
        return Ok(Tls {
            mode: "acme",
            tcp: src.clone(),
            quic: src.clone(),
            protocols: acme::TCP_PROTOCOLS.to_vec(),
            files: None,
            acme: Some(src),
        });
    }
    if !a.tls_cert.is_empty() {
        let src = certs::FileSource::new(
            std::path::Path::new(&a.tls_cert),
            std::path::Path::new(&a.tls_key),
        )?;
        src.watch(certs::FILE_POLL, log.clone());
        log(&format!(
            "tls: certificate files cert={:?} not_after={}",
            a.tls_cert,
            certs::rfc3339(src.not_after_time())
        ));
        return Ok(Tls {
            mode: "files",
            tcp: src.clone(),
            quic: src.clone(),
            protocols: certs::TCP_PROTOCOLS.to_vec(),
            files: Some(src),
            acme: None,
        });
    }
    // Development: one long-lived self-signed TCP certificate in
    // <data-dir>/tls (accept the browser warning once) and a rotating QUIC
    // certificate pinned by hash.
    let dir = gopath::join_path(data_dir, "tls");
    let tcp = server::dev_source(&dir, &cert_hosts(a))?;
    let quic = certs::Rotating::new(certs::RotatingOptions {
        hosts: cert_hosts(a),
        ..Default::default()
    })?;
    log(&format!(
        "tls: development certificates (self-signed HTTPS, rotating QUIC certificate pinned via /api/v1/info) https_cert={:?}",
        gopath::join_path(&dir, server::DEV_CERT_FILE)
            .display()
            .to_string()
    ));
    Ok(Tls {
        mode: "dev",
        tcp,
        quic,
        protocols: certs::TCP_PROTOCOLS.to_vec(),
        files: None,
        acme: None,
    })
}

/// The served certificates for the status window's probes (Go `certInfo`):
/// the HTTPS one (also the WebSocket relay's) and, when it is another, the
/// QUIC one, which in development mode rotates by itself. A `-tls-cert`
/// certificate is self-signed when its issuer is its subject (checked again
/// when its expiry changes, that is when it was reloaded).
fn cert_info(tls: &Tls) -> std::sync::Arc<dyn Fn() -> Vec<monitor::CertInfo> + Send + Sync> {
    let (mode, tcp, quic, files) = (
        tls.mode,
        tls.tcp.clone(),
        tls.quic.clone(),
        tls.files.clone(),
    );
    let nanos = |t: Option<std::time::SystemTime>| {
        t.and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos() as i64)
    };
    let last = std::sync::Mutex::new((None, false));
    std::sync::Arc::new(move || {
        let exp = nanos(tcp.not_after());
        let self_signed = {
            let mut last = last.lock().unwrap();
            if last.0 != Some(exp) {
                let mut s = mode == "dev";
                if let Some(f) = &files
                    && let Ok((_, leaf)) = x509_parser::parse_x509_certificate(&f.current_der())
                {
                    s = leaf.issuer().as_raw() == leaf.subject().as_raw();
                }
                *last = (Some(exp), s);
            }
            last.1
        };
        let mut out = vec![monitor::CertInfo {
            name: "HTTPS".into(),
            not_after: exp,
            self_signed,
            rotating: false,
        }];
        if !std::sync::Arc::ptr_eq(&tcp, &quic) {
            out.push(monitor::CertInfo {
                name: "QUIC".into(),
                not_after: nanos(quic.not_after()),
                self_signed: mode == "dev",
                rotating: mode == "dev",
            });
        }
        out
    })
}

/// What SIGINT and SIGTERM stop: every listener registered, before the
/// signal or after it. A signal that arrives while the server is still
/// starting is kept, as Go's `signal.NotifyContext` keeps it: the start
/// finishes, and each listener stops as soon as it serves (a `Notify`
/// permit), so the server shuts down cleanly and exits 0 instead of dying of
/// the signal half started.
#[derive(Default)]
struct Stops(std::sync::Mutex<StopsInner>);

/// Fired yet, the listeners' stops, and what runs before they are told.
type StopsInner = (
    bool,
    Vec<std::sync::Arc<tokio::sync::Notify>>,
    Vec<Box<dyn Fn() + Send>>,
);

impl Stops {
    fn add(&self, stop: std::sync::Arc<tokio::sync::Notify>) {
        let mut s = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if s.0 {
            stop.notify_one();
        }
        s.1.push(stop);
    }

    /// Runs `f` at the signal, before any listener is told to stop (at once
    /// when the signal came already).
    fn on_fire(&self, f: Box<dyn Fn() + Send>) {
        let mut s = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if s.0 {
            f();
        }
        s.2.push(f);
    }

    fn fire(&self) {
        let mut s = self.0.lock().unwrap_or_else(|e| e.into_inner());
        s.0 = true;
        for f in &s.2 {
            f();
        }
        for stop in &s.1 {
            stop.notify_one();
        }
    }
}

/// SIGINT and SIGTERM stop the listeners (the caller then closes the
/// sessions and the store). Watched from right after the command line is
/// read, as in Go (`run` in `cmd/mumble-neo`); returns once the handlers are
/// installed.
fn watch_stop_signals(stops: std::sync::Arc<Stops>) {
    let (ready, installed) = std::sync::mpsc::channel::<()>();
    let _ = std::thread::Builder::new()
        .name("neo-signals".into())
        .spawn(move || {
            let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            else {
                return;
            };
            rt.block_on(async move {
                #[cfg(unix)]
                {
                    use tokio::signal::unix::{SignalKind, signal};
                    let (Ok(mut term), Ok(mut int)) = (
                        signal(SignalKind::terminate()),
                        signal(SignalKind::interrupt()),
                    ) else {
                        return;
                    };
                    let _ = ready.send(());
                    tokio::select! {
                        _ = term.recv() => {}
                        _ = int.recv() => {}
                    }
                }
                #[cfg(not(unix))]
                {
                    let ctrl_c = tokio::signal::ctrl_c();
                    let _ = ready.send(());
                    let _ = ctrl_c.await;
                }
                stops.fire();
            });
        });
    // An error means the thread could not start or register: go on without
    // (the signals keep their default action).
    let _ = installed.recv();
}

/// With `-tls-cert`, SIGHUP reloads the files, a failed reload keeping the
/// previous certificate (Go: `setupCerts` in `run.go`). Without it SIGHUP
/// keeps its default action, as in Go.
fn watch_hup(files: Option<std::sync::Arc<certs::FileSource>>, log: Log) {
    #[cfg(unix)]
    {
        let Some(f) = files else { return };
        let _ = std::thread::Builder::new()
            .name("neo-sighup".into())
            .spawn(move || {
                let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                else {
                    return;
                };
                rt.block_on(async move {
                    use tokio::signal::unix::{SignalKind, signal};
                    let Ok(mut hup) = signal(SignalKind::hangup()) else {
                        return;
                    };
                    while hup.recv().await.is_some() {
                        match f.reload() {
                            Ok(()) => log(&format!(
                                "SIGHUP: tls certificate reloaded not_after={}",
                                certs::rfc3339(f.not_after_time())
                            )),
                            Err(e) => log(&format!(
                                "{}SIGHUP: tls certificate reload failed; keeping the previous one err={e:?}",
                                slog::WARN
                            )),
                        }
                    }
                });
            });
    }
    #[cfg(not(unix))]
    {
        let _ = (files, log);
    }
}

/// The configuration the session layer reads (`cli::session_config`),
/// checked as Go's `config.Validate` checks it: every problem, one per line.
fn session_config(a: &cli::Args) -> Result<config::Config, String> {
    let cfg = cli::session_config(a)?;
    cli::validate(a, &cfg)?;
    Ok(cfg)
}

fn main() -> ExitCode {
    let argv0 = std::env::args()
        .next()
        .unwrap_or_else(|| "mumble-neo".into());
    let args: Vec<String> = std::env::args().skip(1).collect();
    let env = |k: &str| std::env::var(k).ok();
    // The offline admin subcommands (Go: `runAdmin`): any error exits 1.
    if args.first().is_some_and(|a| a == "admin") {
        let mut out = std::io::stdout().lock();
        return match admin::run(&args[1..], &mut out, &env, state::system_now()) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("mumble-neo: {e}");
                ExitCode::FAILURE
            }
        };
    }
    let environ: Vec<String> = std::env::vars_os()
        .map(|(k, _)| k.to_string_lossy().into_owned())
        .collect();
    let a = match cli::parse_full(&args, &env, &environ) {
        Ok(a) => a,
        Err(cli::Error::Flag(e)) => {
            // Go's flag package: message and usage to stderr, exit 2.
            eprint!("{e}\n{}", cli::usage(&argv0));
            return ExitCode::from(2);
        }
        Err(cli::Error::Env(e)) => {
            eprintln!("mumble-neo: {e}");
            return ExitCode::FAILURE;
        }
    };
    if a.help {
        // Go's flag package (ExitOnError): the usage to stderr, exit 0.
        eprint!("{}", cli::usage(&argv0));
        return ExitCode::SUCCESS;
    }
    for name in &a.unknown_env {
        eprintln!("mumble-neo: warning: {name} matches no flag and is ignored");
    }
    if a.version {
        println!("{}", meta::version_line(meta::VERSION, meta::COMMIT));
        return ExitCode::SUCCESS;
    }
    if a.healthcheck {
        let (host, port) = cli::health_target(&a.listen);
        return match server::probe(&host, &port) {
            Ok(()) => {
                println!("ok");
                ExitCode::SUCCESS
            }
            Err(e) => {
                eprintln!("mumble-neo: {e}");
                ExitCode::FAILURE
            }
        };
    }
    // Go: signal.NotifyContext before app.Run, so a SIGINT or SIGTERM during
    // the start ends the server cleanly once it has started.
    let stops = std::sync::Arc::new(Stops::default());
    watch_stop_signals(stops.clone());
    // Go's app.Run: the configuration is checked (every problem reported,
    // exit 1), then the log is set up from -log-level and -log-format.
    let cfg = match session_config(&a) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            return ExitCode::FAILURE;
        }
    };
    // The status window's monitor taps the log from the start: its WARN and
    // ERROR lines are kept for the window (Go: `mon.LogHandler`).
    let mon = std::sync::Arc::new(monitor::Monitor::new(monitor::Options {
        version: meta::VERSION.into(),
        commit: meta::COMMIT.into(),
        data_dir: a.data_dir.clone(),
        ..Default::default()
    }));
    let log: Log = mon.log_tap(slog::Logger::stderr(&a.log_level, &a.log_format).into_log());
    // The integration suite's transport knobs: read only with
    // NEO_TEST_KNOBS=1, and loud then (docs/rust-port/server.md).
    let knobs = match testknobs::read(&env) {
        Ok(k) => k,
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            return ExitCode::FAILURE;
        }
    };
    if !knobs.ignored.is_empty() {
        log(&format!(
            "{}test knobs ignored: {} is not 1 vars={:?}",
            slog::WARN,
            testknobs::ENABLE,
            knobs.ignored.join(" ")
        ));
    }
    if !knobs.applied.is_empty() {
        log(&format!(
            "{}test knobs in effect: transport limits differ from production; never enable {} on a real server vars={:?}",
            slog::WARN,
            testknobs::ENABLE,
            knobs.applied.join(" ")
        ));
    }
    // Like Go's: the data directory is created if needed and neo.db is opened
    // (and migrated) before the server listens, so a bad or too-new database
    // stops the start. The store closes, checkpointing the WAL, on exit.
    let data_dir = std::path::Path::new(&a.data_dir);
    let store = std::fs::create_dir_all(data_dir)
        .map_err(|e| format!("-data-dir: {}", gopath::path_error("mkdir", data_dir, &e)))
        .and_then(|()| store::Store::open_dir(data_dir).map_err(|e| e.to_string()));
    let store = match store {
        Ok(s) => s,
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            return ExitCode::FAILURE;
        }
    };
    let store = std::sync::Arc::new(store);
    // Go's videoTranscoder, the first step of building the backend.
    let transcoder = match neo_server::transcode::resolve(
        &a.video_transcode,
        &a.ffmpeg,
        cfg.video_transcode_max,
        std::env::var("PATH").ok().as_deref(),
        &log,
    ) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("mumble-neo: start backend: {e}");
            return ExitCode::FAILURE;
        }
    };
    // Channels, ACLs and bans are loaded from the store, and the admin
    // bootstrap token is armed, before anything listens.
    let cfg_camera_transcode_max = cfg.camera_transcode_max;
    let mut sopts = session::Options::new(cfg, store.clone(), meta::VERSION);
    sopts.log = log.clone();
    sopts.monitor = Some(mon.clone());
    if transcoder.is_none() && a.video_transcode == "auto" {
        sopts.transcode_off = Some(a.ffmpeg.clone());
    }
    // Go: transcode.Factory(path, transcode.WithLogger(log)) and the caps.
    sopts.transcode = transcoder.map(|(path, max)| {
        let opts = neo_server::transcode::Options {
            log: Some(log.clone()),
            ..Default::default()
        };
        neo_server::video::Transcoding::new(
            neo_server::transcode::factory(path, opts),
            max as usize,
            cfg_camera_transcode_max as usize,
            log.clone(),
        )
    });
    sopts.voice_tap = match neo_server::voice::tap_from_env() {
        Ok(t) => t,
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            return ExitCode::FAILURE;
        }
    };
    let sessions = match session::Manager::start(sopts) {
        Ok(m) => m,
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            return ExitCode::FAILURE;
        }
    };
    // At the stop signal, before any listener stops: every QUIC and relay
    // session is closed with 205 at once, before any roster removals. Go
    // closes the classic gateway first, so a classic departure may race
    // ahead of transport closure. Keep full shutdown distinct from a
    // member leaving: a web viewer can then follow a share after restart.
    {
        let s = sessions.clone();
        stops.on_fire(Box::new(move || s.close_connections()));
    }
    // Expired uploads every minute, unused blobs every hour (Go: RunBlobGC).
    sessions.spawn_blob_gc(std::time::Duration::from_secs(3600));
    let assets = if a.web_dir.is_empty() {
        assets::Assets::Embedded
    } else {
        match assets::Assets::dir(&a.web_dir) {
            Ok(x) => x,
            Err(e) => {
                eprintln!("mumble-neo: {e}");
                return ExitCode::FAILURE;
            }
        }
    };
    let tls = match setup_certs(&a, data_dir, &log) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            return ExitCode::FAILURE;
        }
    };
    watch_hup(tls.files.clone(), log.clone());
    mon.set_certs(cert_info(&tls));
    let listener = match server::bind(&a.listen) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            return ExitCode::FAILURE;
        }
    };
    // HTTP/3 + WebTransport on the UDP port with the TCP listener's number.
    let udp = match listener.local_addr() {
        Ok(addr) => addr,
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            return ExitCode::FAILURE;
        }
    };
    // The classic Mumble gateway's TCP and UDP sockets, on one port, bound
    // before anything serves (Go: listenBoth in run.go).
    let classic_sockets = if a.classic {
        match classic::gateway::listen_both("-mumble-classic-listen", &a.classic_listen) {
            Ok(s) => Some(s),
            Err(e) => {
                eprintln!("mumble-neo: {e}");
                return ExitCode::FAILURE;
            }
        }
    } else {
        None
    };
    let plain = if a.http_listen.is_empty() {
        None
    } else {
        match server::bind(&a.http_listen) {
            Ok(l) => Some(l),
            Err(e) => {
                eprintln!("mumble-neo: -http-listen: {e}");
                return ExitCode::FAILURE;
            }
        }
    };
    let mut opts = web_options(&a, &store, assets);
    let c = tls.quic.clone();
    opts.certs = Some(Box::new(move || (c.hashes(), c.not_after())));
    opts.relay = true;
    // Every answer, the relay's too, advertises HTTP/3 on the same port (Go `AltSvc`).
    let alt_svc = format!("h3=\":{}\"; ma=86400", udp.port());
    opts.alt_svc = Some(alt_svc.clone());
    let m = sessions.clone();
    opts.sessions = Some(Box::new(move || m.sessions()));
    let handler = std::sync::Arc::new(web::Handler::new(opts));
    if !handler.ui_build().is_empty() {
        log(&format!(
            "web client ui_build={:?} web_dir={:?}",
            handler.ui_build(),
            a.web_dir
        ));
    }
    // One admission state for WebTransport and the relay: the per-IP rate and
    // the cap on sessions in their handshake count both together.
    let admission = std::sync::Arc::new(origin::Admission::new(
        origin::OriginPolicy::new(&a.allowed_origins, a.allow_any_origin),
        knobs.connect_rate.unwrap_or(quic::DEFAULT_CONNECT_RATE),
        knobs.connect_burst.unwrap_or(quic::DEFAULT_CONNECT_BURST),
        knobs
            .max_unauthenticated
            .unwrap_or(quic::DEFAULT_MAX_UNAUTH),
    ));
    let mut qopts = quic::Options::new(udp, tls.quic.clone(), sessions.quic_handler());
    qopts.admission = Some(admission.clone());
    if let Some(d) = knobs.idle_timeout {
        qopts.idle_timeout = d;
    }
    if let Some(d) = knobs.keep_alive {
        qopts.keep_alive = d;
    }
    qopts.log = log.clone();
    qopts.http = Some(std::sync::Arc::new(quic::WebH3(handler.clone())));
    let mut ropts = relay::Options::new(admission, sessions.relay_handler());
    ropts.log = log.clone();
    ropts.alt_svc = Some(alt_svc);
    if let Some(d) = knobs.idle_timeout {
        ropts.timing.idle_timeout = d;
    }
    if let Some(d) = knobs.keep_alive {
        ropts.timing.ping_interval = d;
    }
    ropts.trusted_proxies = match relay::parse_trusted_proxies(&a.trusted_proxies) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("mumble-neo: -trusted-proxies: {e}");
            return ExitCode::FAILURE;
        }
    };
    let relay = relay::Relay::new(ropts);
    if a.allow_any_origin {
        log(&format!(
            "{}-allow-any-origin: any web page may open WebTransport sessions to this server; use only for development",
            slog::WARN
        ));
    }
    let quic = match quic::Server::start(qopts) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            return ExitCode::FAILURE;
        }
    };
    let tcp_tls = match certs::tcp_tls_config(tls.tcp.clone(), &tls.protocols) {
        Ok(cfg) => std::sync::Arc::new(cfg),
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            return ExitCode::FAILURE;
        }
    };
    let tcp_stop = std::sync::Arc::new(tokio::sync::Notify::new());
    stops.add(tcp_stop.clone());
    if let Some(l) = plain {
        let stop = std::sync::Arc::new(tokio::sync::Notify::new());
        stops.add(stop.clone());
        if let Ok(addr) = l.local_addr() {
            log(&format!("plain HTTP for a reverse proxy listen={addr}"));
        }
        let (h, r, lg) = (handler.clone(), relay.clone(), log.clone());
        std::thread::spawn(move || {
            if let Err(e) = server::serve_plain_until(l, h, Some(r), stop) {
                lg(&format!(
                    "{}listener failed err={:?}",
                    slog::ERROR,
                    format!("http: {e}")
                ));
            }
        });
    }
    if let Some(acme) = &tls.acme {
        if !a.acme_http_listen.is_empty() {
            let l = match server::bind(&a.acme_http_listen) {
                Ok(l) => l,
                Err(e) => {
                    eprintln!("mumble-neo: acme http-01: {e}");
                    return ExitCode::FAILURE;
                }
            };
            let stop = std::sync::Arc::new(tokio::sync::Notify::new());
            stops.add(stop.clone());
            let (h, lg) = (std::sync::Arc::new(acme.http01()), log.clone());
            std::thread::spawn(move || {
                if let Err(e) = server::serve_plain_until(l, h, None, stop) {
                    lg(&format!(
                        "{}listener failed err={:?}",
                        slog::ERROR,
                        format!("acme http-01: {e}")
                    ));
                }
            });
        }
        // The TCP listener is bound: TLS-ALPN-01 connections wait in its
        // backlog until the accept loop below runs.
        acme.start();
    }
    let mut classic_thread = None;
    if let Some((cln, cudp)) = classic_sockets {
        let gw = match classic_gateway(&a, &tls, &sessions, &store, &knobs, &log) {
            Ok(g) => g,
            Err(e) => {
                eprintln!("mumble-neo: {e}");
                return ExitCode::FAILURE;
            }
        };
        let port = cln.local_addr().map(|x| x.port()).unwrap_or(0);
        let stop = std::sync::Arc::new(tokio::sync::Notify::new());
        stops.add(stop.clone());
        let tcp = tcp_stop.clone();
        let s = stop.clone();
        let lg = log.clone();
        classic_thread = Some((
            stop,
            std::thread::spawn(move || {
                if let Err(e) = gw.serve_until(cln, cudp, s) {
                    lg(&format!(
                        "{}listener failed; shutting down err={:?}",
                        slog::ERROR,
                        format!("mumble classic: {e}")
                    ));
                    tcp.notify_one();
                }
            }),
        ));
        log(&format!(
            "{}classic Mumble clients accepted: their audio, and the audio of every channel they are in, is decrypted by this server (not end-to-end encrypted); -mumble-classic=false turns them off listen={:?} port={port}",
            slog::WARN,
            a.classic_listen
        ));
    }
    // Go's logListening.
    log(&format!(
        "mumble-neo listening (HTTPS on tcp, HTTP/3 + WebTransport on udp) listen={:?} port={} tls={} urls={:?}",
        a.listen,
        udp.port(),
        tls.mode,
        format!("[{}]", listening_urls(&a.listen, udp.port()).join(" "))
    ));
    let result = server::serve_until_with(listener, handler, Some(relay), tcp_stop, tcp_tls);
    log("shutting down");
    // The classic clients go first (their neo sessions end with them), as
    // in Go.
    if let Some((stop, t)) = classic_thread {
        stop.notify_one();
        let _ = t.join();
    }
    // Then the transports close (the sessions' connections were closed with
    // 205 at the signal, the relay's listener when serve_until_with
    // returned), and only then does the state remove the sessions, as Go's
    // app.run does (tsrv.Shutdown before the backend closes).
    quic.shutdown();
    sessions.shutdown();
    if let Err(e) = store.close() {
        log(&format!(
            "{}backend close err={:?}",
            slog::WARN,
            e.to_string()
        ));
    }
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            ExitCode::FAILURE
        }
    }
}

/// The URLs the server can be opened at (Go: `logListening`): the `-listen`
/// host, or with an unspecified one the loopback address and the address
/// the default route leaves from (Go lists every IPv4 interface address;
/// the standard library cannot enumerate them).
fn listening_urls(listen: &str, port: u16) -> Vec<String> {
    let (host, _) = cli::split_host_port_go(listen).unwrap_or_default();
    let unspecified = host.is_empty()
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_unspecified());
    let hosts: Vec<String> = if unspecified {
        let mut h = vec!["127.0.0.1".to_string()];
        // A UDP "connect" picks the route and sends nothing.
        let routed = std::net::UdpSocket::bind("0.0.0.0:0").ok().and_then(|s| {
            s.connect("192.0.2.1:9").ok()?;
            s.local_addr().ok()
        });
        if let Some(addr) = routed
            && !addr.ip().is_unspecified()
            && !h.contains(&addr.ip().to_string())
        {
            h.push(addr.ip().to_string());
        }
        h
    } else {
        vec![host]
    };
    hosts
        .iter()
        .map(|h| {
            if h.contains(':') {
                format!("https://[{h}]:{port}")
            } else {
                format!("https://{h}:{port}")
            }
        })
        .collect()
}
