use std::process::ExitCode;

use neo_server::{cli, meta, server};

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
    match server::serve(listener, meta::VERSION, meta::COMMIT) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("mumble-neo: {e}");
            ExitCode::FAILURE
        }
    }
}
