use std::process::ExitCode;

use neo_server::{assets, cli, meta, server, store, web};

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
    let handler = std::sync::Arc::new(web::Handler::new(web_options(&a, &store, assets)));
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
    eprintln!(
        "mumble-neo (rust) {} listening on https://{}",
        meta::version_line(meta::VERSION, meta::COMMIT),
        a.listen
    );
    for f in &a.ignored {
        eprintln!("mumble-neo: flag {f} is not implemented yet and is ignored");
    }
    let result = server::serve(listener, handler);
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
