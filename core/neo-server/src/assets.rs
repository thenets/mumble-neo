//! The web client's files: embedded in the binary (what `build.rs` found in
//! `server/web/dist`; Go: `server/web/embed.go`) or read from a directory
//! (`-web-dir`; Go: `os.DirFS`).

use std::borrow::Cow;
use std::path::PathBuf;
use std::time::SystemTime;

mod embedded {
    include!(concat!(env!("OUT_DIR"), "/embedded_dist.rs"));
}

/// One file: its bytes and, for a directory, its modification time (an
/// embedded file has none, as in Go's `embed.FS`).
pub struct File {
    pub data: Cow<'static, [u8]>,
    pub modified: Option<SystemTime>,
}

pub enum Assets {
    /// What was compiled in; empty when the frontend was not built.
    Embedded,
    Dir(PathBuf),
    /// Files given in memory (tests).
    Memory(Vec<(String, Vec<u8>)>),
}

impl Assets {
    /// `-web-dir`: the directory must hold `index.html` (Go checks the same).
    pub fn dir(path: &str) -> Result<Assets, String> {
        let dir = PathBuf::from(path);
        std::fs::metadata(dir.join("index.html"))
            .map_err(|e| format!("-web-dir: {e}"))
            .map(|_| Assets::Dir(dir))
    }

    /// The file `name` (relative, `/`-separated, already cleaned), if it is a
    /// regular file.
    pub fn file(&self, name: &str) -> Option<File> {
        match self {
            Assets::Embedded => embedded::FILES
                .iter()
                .find(|(n, _)| *n == name)
                .map(|(_, d)| File {
                    data: Cow::Borrowed(*d),
                    modified: None,
                }),
            Assets::Memory(files) => files.iter().find(|(n, _)| n == name).map(|(_, d)| File {
                data: Cow::Owned(d.clone()),
                modified: None,
            }),
            Assets::Dir(root) => {
                // `name` came through `clean`, so it has no `..` and no
                // leading slash; refuse anything odd all the same.
                if name.split('/').any(|c| c.is_empty() || c == "..") {
                    return None;
                }
                let path = root.join(name);
                let md = std::fs::metadata(&path).ok()?;
                if !md.is_file() {
                    return None;
                }
                Some(File {
                    data: Cow::Owned(std::fs::read(&path).ok()?),
                    modified: md.modified().ok(),
                })
            }
        }
    }

    /// Whether the frontend is there (an `index.html`); Go serves its "not
    /// built" page otherwise.
    pub fn built(&self) -> bool {
        self.file("index.html").is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_directory_serves_its_files_and_nothing_outside() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("index.html"), "x").unwrap();
        std::fs::create_dir(d.path().join("assets")).unwrap();
        std::fs::write(d.path().join("assets/a.js"), "y").unwrap();
        let a = Assets::dir(d.path().to_str().unwrap()).unwrap();
        assert_eq!(&*a.file("assets/a.js").unwrap().data, b"y");
        assert!(a.file("assets/a.js").unwrap().modified.is_some());
        assert!(a.file("assets").is_none(), "a directory is not a file");
        assert!(a.file("../x").is_none());
        assert!(a.file("assets//a.js").is_none());
        assert!(a.file("nope").is_none());
    }

    #[test]
    fn web_dir_needs_an_index() {
        let d = tempfile::tempdir().unwrap();
        let e = Assets::dir(d.path().to_str().unwrap()).err().unwrap();
        assert!(e.starts_with("-web-dir: "), "{e}");
    }
}
