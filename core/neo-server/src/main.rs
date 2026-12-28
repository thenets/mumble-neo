use std::process::ExitCode;

use neo_server::{
    assets, certs, cli, config, meta, origin, quic, relay, server, session, store, web,
};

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
    let a = match cli::parse(&args, &env) {
        Ok(a) => a,
        Err(e) => {
            // Go's flag package: message and usage to stderr, exit 2.
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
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
    let certs = match certs::Rotating::new(certs::RotatingOptions {
        hosts: cert_hosts(&a),
        ..Default::default()
    }) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            return ExitCode::FAILURE;
        }
    };
    let mut opts = web_options(&a, &store, assets);
    let c = certs.clone();
    opts.certs = Some(Box::new(move || (c.hashes(), Some(c.not_after()))));
    opts.relay = true;
    let m = sessions.clone();
    opts.sessions = Some(Box::new(move || m.sessions()));
    let handler = std::sync::Arc::new(web::Handler::new(opts));
    if !handler.ui_build().is_empty() {
        eprintln!("mumble-neo: web client ui_build={}", handler.ui_build());
    }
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
    // One admission state for WebTransport and the relay: the per-IP rate and
    // the cap on sessions in their handshake count both together.
    let admission = std::sync::Arc::new(origin::Admission::new(
        origin::OriginPolicy::new(&a.allowed_origins, a.allow_any_origin),
        quic::DEFAULT_CONNECT_RATE,
        quic::DEFAULT_CONNECT_BURST,
        quic::DEFAULT_MAX_UNAUTH,
    ));
    let mut qopts = quic::Options::new(udp, certs, sessions.quic_handler());
    qopts.admission = Some(admission.clone());
    qopts.log = log.clone();
    let mut ropts = relay::Options::new(admission, sessions.relay_handler());
    ropts.log = log;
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
    eprintln!(
        "mumble-neo (rust) {} listening on https://{}",
        meta::version_line(meta::VERSION, meta::COMMIT),
        a.listen
    );
    for f in &a.ignored {
        eprintln!("mumble-neo: flag {f} is not implemented yet and is ignored");
    }
    let tcp_tls = match server::dev_tls_config(data_dir, &cert_hosts(&a)) {
        Ok(cfg) => cfg,
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            return ExitCode::FAILURE;
        }
    };
    let result = server::serve_until_with(
        listener,
        handler,
        Some(relay),
        std::sync::Arc::new(tokio::sync::Notify::new()),
        tcp_tls,
    );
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
