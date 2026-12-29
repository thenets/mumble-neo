use std::process::ExitCode;

use neo_server::{
    acme, admin, assets, certs, classic, cli, config, meta, origin, quic, relay, server, session,
    state, store, web,
};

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
            "tls: classic Mumble certificate files {} (not after {})",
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

type Log = std::sync::Arc<dyn Fn(&str) + Send + Sync>;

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
        let dir = data_dir.join("acme");
        let mut o = acme::Options::new(a.acme_domains.clone(), dir.clone());
        o.email = a.acme_email.clone();
        o.directory = a.acme_directory.clone();
        o.http01 = !a.acme_http_listen.is_empty();
        o.log = log.clone();
        let src = acme::Acme::new(o)?;
        log(&format!(
            "tls: ACME for {} (cache {})",
            a.acme_domains.join(","),
            dir.display()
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
            "tls: certificate files {} (not after {})",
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
    let tcp = server::dev_source(&data_dir.join("tls"), &cert_hosts(a))?;
    let quic = certs::Rotating::new(certs::RotatingOptions {
        hosts: cert_hosts(a),
        ..Default::default()
    })?;
    Ok(Tls {
        mode: "dev",
        tcp,
        quic,
        protocols: certs::TCP_PROTOCOLS.to_vec(),
        files: None,
        acme: None,
    })
}

/// SIGINT and SIGTERM stop the listeners (the caller then closes the
/// sessions and the store); with `-tls-cert`, SIGHUP reloads the files, a
/// failed reload keeping the previous certificate (Go: `run.go`).
fn watch_signals(
    stops: Vec<std::sync::Arc<tokio::sync::Notify>>,
    files: Option<std::sync::Arc<certs::FileSource>>,
    log: Log,
) {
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
                    // Without -tls-cert SIGHUP keeps its default action, as
                    // in Go.
                    let mut hup = match &files {
                        Some(_) => signal(SignalKind::hangup()).ok(),
                        None => None,
                    };
                    loop {
                        tokio::select! {
                            _ = term.recv() => break,
                            _ = int.recv() => break,
                            Some(()) = async {
                                match hup.as_mut() {
                                    Some(h) => h.recv().await,
                                    None => std::future::pending().await,
                                }
                            } => {
                                if let Some(f) = &files {
                                    match f.reload() {
                                        Ok(()) => log(&format!(
                                            "SIGHUP: tls certificate reloaded (not after {})",
                                            certs::rfc3339(f.not_after_time())
                                        )),
                                        Err(e) => log(&format!(
                                            "SIGHUP: tls certificate reload failed; keeping the previous one: {e}"
                                        )),
                                    }
                                }
                            }
                        }
                    }
                }
                #[cfg(not(unix))]
                {
                    let _ = files;
                    let _ = tokio::signal::ctrl_c().await;
                }
                for s in &stops {
                    s.notify_one();
                }
            });
        });
}

/// The configuration the session layer reads: Go's defaults, then the flags
/// (`-server-name`, `-max-users`, `-server-password` and the rest of
/// `config::FLAGS`), then checked as Go's `Validate` and `CheckSettings` do.
fn session_config(a: &cli::Args) -> Result<config::Config, String> {
    let mut cfg = config::Config::default();
    cfg.server_name = a.server_name.clone();
    cfg.max_users = a.max_users;
    cfg.server_password = a.server_password.clone();
    for (name, value) in &a.session {
        cfg.set_flag(name, value)?;
    }
    cfg.validate()?;
    cfg.check_settings()?;
    Ok(cfg)
}

fn main() -> ExitCode {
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
    let a = match cli::parse(&args, &env) {
        Ok(a) => a,
        Err(e) => {
            // Go's flag package: message and usage to stderr, exit 2.
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    if a.help {
        // Go's flag package (ExitOnError): the usage to stderr, exit 0.
        eprint!("{}", cli::usage());
        return ExitCode::SUCCESS;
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
    // Like Go's: the data directory is created if needed and neo.db is opened
    // (and migrated) before the server listens, so a bad or too-new database
    // stops the start. The store closes, checkpointing the WAL, on exit.
    let data_dir = std::path::Path::new(&a.data_dir);
    let store = std::fs::create_dir_all(data_dir)
        .map_err(|e| format!("create {}: {e}", data_dir.display()))
        .and_then(|()| store::Store::open_dir(data_dir).map_err(|e| e.to_string()));
    let store = match store {
        Ok(s) => s,
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            return ExitCode::FAILURE;
        }
    };
    let store = std::sync::Arc::new(store);
    let log: std::sync::Arc<dyn Fn(&str) + Send + Sync> =
        std::sync::Arc::new(|line| eprintln!("mumble-neo: {line}"));
    // Channels, ACLs and bans are loaded from the store, and the admin
    // bootstrap token is armed, before anything listens.
    let cfg = match session_config(&a) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            return ExitCode::from(2);
        }
    };
    let mut sopts = session::Options::new(cfg, store.clone(), meta::VERSION);
    sopts.log = log.clone();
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
        eprintln!("mumble-neo: web client ui_build={}", handler.ui_build());
    }
    // One admission state for WebTransport and the relay: the per-IP rate and
    // the cap on sessions in their handshake count both together.
    let admission = std::sync::Arc::new(origin::Admission::new(
        origin::OriginPolicy::new(&a.allowed_origins, a.allow_any_origin),
        quic::DEFAULT_CONNECT_RATE,
        quic::DEFAULT_CONNECT_BURST,
        quic::DEFAULT_MAX_UNAUTH,
    ));
    let mut qopts = quic::Options::new(udp, tls.quic.clone(), sessions.quic_handler());
    qopts.admission = Some(admission.clone());
    qopts.log = log.clone();
    qopts.http = Some(std::sync::Arc::new(quic::WebH3(handler.clone())));
    let mut ropts = relay::Options::new(admission, sessions.relay_handler());
    ropts.log = log.clone();
    ropts.alt_svc = Some(alt_svc);
    // Validated by cli::parse already.
    ropts.trusted_proxies = relay::parse_trusted_proxies(&a.trusted_proxies).unwrap_or_default();
    let relay = relay::Relay::new(ropts);
    if a.allow_any_origin {
        eprintln!(
            "mumble-neo: -allow-any-origin: any web page may open WebTransport sessions to this server; use only for development"
        );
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
    let mut stops = vec![tcp_stop.clone()];
    if let Some(l) = plain {
        let stop = std::sync::Arc::new(tokio::sync::Notify::new());
        stops.push(stop.clone());
        if let Ok(addr) = l.local_addr() {
            eprintln!("mumble-neo: plain HTTP for a reverse proxy on {addr}");
        }
        let (h, r) = (handler.clone(), relay.clone());
        std::thread::spawn(move || {
            if let Err(e) = server::serve_plain_until(l, h, Some(r), stop) {
                eprintln!("mumble-neo: http: {e}");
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
            stops.push(stop.clone());
            let h = std::sync::Arc::new(acme.http01());
            std::thread::spawn(move || {
                if let Err(e) = server::serve_plain_until(l, h, None, stop) {
                    eprintln!("mumble-neo: acme http-01: {e}");
                }
            });
        }
        // The TCP listener is bound: TLS-ALPN-01 connections wait in its
        // backlog until the accept loop below runs.
        acme.start();
    }
    let mut classic_thread = None;
    if let Some((cln, cudp)) = classic_sockets {
        let gw = match classic_gateway(&a, &tls, &sessions, &store, &log) {
            Ok(g) => g,
            Err(e) => {
                eprintln!("mumble-neo: {e}");
                return ExitCode::FAILURE;
            }
        };
        let port = cln.local_addr().map(|x| x.port()).unwrap_or(0);
        let stop = std::sync::Arc::new(tokio::sync::Notify::new());
        stops.push(stop.clone());
        let tcp = tcp_stop.clone();
        let s = stop.clone();
        classic_thread = Some((
            stop,
            std::thread::spawn(move || {
                if let Err(e) = gw.serve_until(cln, cudp, s) {
                    eprintln!("mumble-neo: listener failed; shutting down: mumble classic: {e}");
                    tcp.notify_one();
                }
            }),
        ));
        eprintln!(
            "mumble-neo: classic Mumble clients accepted: their audio, and the audio of every channel they are in, is decrypted by this server (not end-to-end encrypted); -mumble-classic=false turns them off listen={} port={port}",
            a.classic_listen
        );
    }
    watch_signals(stops, tls.files.clone(), log);
    eprintln!(
        "mumble-neo (rust) {} listening on https://{} (tls {})",
        meta::version_line(meta::VERSION, meta::COMMIT),
        a.listen,
        tls.mode
    );
    for f in &a.ignored {
        eprintln!("mumble-neo: flag {f} is not implemented yet and is ignored");
    }
    let result = server::serve_until_with(listener, handler, Some(relay), tcp_stop, tcp_tls);
    eprintln!("mumble-neo: shutting down");
    // The classic clients go first (their neo sessions end with them), as
    // in Go.
    if let Some((stop, t)) = classic_thread {
        stop.notify_one();
        let _ = t.join();
    }
    sessions.shutdown();
    quic.shutdown();
    if let Err(e) = store.close() {
        eprintln!("mumble-neo: close store: {e}");
    }
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            ExitCode::FAILURE
        }
    }
}
