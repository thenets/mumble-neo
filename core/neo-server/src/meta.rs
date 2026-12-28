//! Version and commit, set at build time like the Go server's
//! `-ldflags "-X main.version=... -X main.commit=..."`:
//! `MUMBLE_NEO_VERSION=v1 MUMBLE_NEO_COMMIT=abc cargo build`. The defaults are
//! the Go server's ("dev", "unknown").

pub const VERSION: &str = match option_env!("MUMBLE_NEO_VERSION") {
    Some(v) => v,
    None => "dev",
};
pub const COMMIT: &str = match option_env!("MUMBLE_NEO_COMMIT") {
    Some(v) => v,
    None => "unknown",
};

/// What `-version` prints, without the newline: `mumble-neo <version> (<commit>)`.
pub fn version_line(version: &str, commit: &str) -> String {
    format!("mumble-neo {version} ({commit})")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_line_matches_go() {
        assert_eq!(
            version_line("v0.1.5", "f6b9fe6"),
            "mumble-neo v0.1.5 (f6b9fe6)"
        );
        assert_eq!(version_line("dev", "unknown"), "mumble-neo dev (unknown)");
    }
}
