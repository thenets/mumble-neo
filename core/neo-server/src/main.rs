use std::process::ExitCode;

use neo_server::{cli, meta, server, store};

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
    let result = server::serve(listener, meta::VERSION, meta::COMMIT);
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
