//! Embeds the built web client, as `//go:embed all:dist` does for the Go
//! server (server/web/embed.go): every file under `server/web/dist` (what
//! `make server` copies there from `web/dist`), or under the directory
//! `NEO_WEB_DIST` names. A checkout that has not built the frontend has only
//! `.gitkeep` there, nothing is embedded, and the server serves its "not
//! built" page, as Go does.
//!
//! Writes `$OUT_DIR/embedded_dist.rs`: `pub static FILES: &[(&str, &[u8])]`,
//! names relative to the directory with `/` separators, sorted.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};

fn walk(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut ents: Vec<_> = rd.filter_map(|e| e.ok()).collect();
    ents.sort_by_key(|e| e.file_name());
    for e in ents {
        let p = e.path();
        // Follow symlinks like the Go copy of the tree would have.
        let Ok(md) = std::fs::metadata(&p) else {
            continue;
        };
        if md.is_dir() {
            walk(root, &p, out);
        } else if md.is_file() {
            let rel = p.strip_prefix(root).unwrap();
            let name: Vec<_> = rel.iter().map(|c| c.to_string_lossy()).collect();
            let name = name.join("/");
            if name != ".gitkeep" {
                out.push((name, p));
            }
        }
    }
}

fn main() {
    println!("cargo:rerun-if-env-changed=NEO_WEB_DIST");
    let manifest = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap());
    let dir = match std::env::var_os("NEO_WEB_DIST") {
        Some(d) if !d.is_empty() => PathBuf::from(d),
        _ => manifest.join("../../server/web/dist"),
    };
    println!("cargo:rerun-if-changed={}", dir.display());
    let mut files = Vec::new();
    // A dist without index.html is not a build (Go treats it the same).
    walk(&dir, &dir, &mut files);
    if !files.iter().any(|(n, _)| n == "index.html") {
        files.clear();
    }
    let mut src = String::from("pub static FILES: &[(&str, &[u8])] = &[\n");
    for (name, path) in &files {
        println!("cargo:rerun-if-changed={}", path.display());
        let abs = path.canonicalize().unwrap_or_else(|_| path.clone());
        writeln!(
            src,
            "    ({name:?}, include_bytes!({:?})),",
            abs.to_string_lossy()
        )
        .unwrap();
    }
    src.push_str("];\n");
    let out = PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("embedded_dist.rs");
    std::fs::write(out, src).unwrap();
}
