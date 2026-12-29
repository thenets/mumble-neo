//! Paths and path errors as Go's `path/filepath` and `os` write them, so the
//! messages that name a file read the same as the Go server's: Go's
//! `filepath.Join` cleans its result (`./data` + `neo.db` is `data/neo.db`,
//! not `./data/neo.db`), and an `*os.PathError` is `op path: reason`.

use std::path::{Path, PathBuf};

/// Go's `filepath.Clean` (slash separated): one slash between elements, no
/// `.` elements, `..` cancelling the element before it (and dropped at the
/// root), "." for an empty result.
pub fn clean(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let rooted = path.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for p in path.split('/') {
        match p {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|l| *l != "..") {
                    parts.pop();
                } else if !rooted {
                    parts.push("..");
                }
            }
            p => parts.push(p),
        }
    }
    let body = parts.join("/");
    match (rooted, body.is_empty()) {
        (true, _) => format!("/{body}"),
        (false, true) => ".".into(),
        (false, false) => body,
    }
}

/// Go's `filepath.Join`: the non-empty elements joined by `/` and cleaned;
/// "" when every element is empty.
pub fn join(elems: &[&str]) -> String {
    let parts: Vec<&str> = elems.iter().copied().filter(|e| !e.is_empty()).collect();
    if parts.is_empty() {
        return String::new();
    }
    clean(&parts.join("/"))
}

/// [`join`] of a directory and a name, as a `PathBuf`.
pub fn join_path(dir: &Path, name: &str) -> PathBuf {
    PathBuf::from(join(&[&dir.to_string_lossy(), name]))
}

/// An `std::io::Error` as Go prints an `*os.PathError`: `op path: reason`,
/// the reason in lower case without the error number.
pub fn path_error(op: &str, path: &Path, e: &std::io::Error) -> String {
    let mut why = e.to_string();
    if let Some(i) = why.find(" (os error ") {
        why.truncate(i);
    }
    let mut chars = why.chars();
    let why = match chars.next() {
        Some(c) => c.to_lowercase().chain(chars).collect(),
        None => why,
    };
    format!("{op} {}: {why}", path.display())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The cases of Go's `filepath.Clean` and `Join` tests (path_test.go).
    #[test]
    fn clean_and_join_like_go() {
        for (input, want) in [
            ("abc", "abc"),
            ("abc/def", "abc/def"),
            ("a/b/c", "a/b/c"),
            (".", "."),
            ("..", ".."),
            ("../..", "../.."),
            ("../../abc", "../../abc"),
            ("/abc", "/abc"),
            ("/", "/"),
            ("", "."),
            ("abc/", "abc"),
            ("abc/def/", "abc/def"),
            ("a/b/c/", "a/b/c"),
            ("./", "."),
            ("../", ".."),
            ("../../", "../.."),
            ("/abc/", "/abc"),
            ("abc//def//ghi", "abc/def/ghi"),
            ("//abc", "/abc"),
            ("///abc", "/abc"),
            ("//abc//", "/abc"),
            ("abc//", "abc"),
            ("abc/./def", "abc/def"),
            ("/./abc/def", "/abc/def"),
            ("abc/.", "abc"),
            ("abc/def/ghi/../jkl", "abc/def/jkl"),
            ("abc/def/../ghi/../jkl", "abc/jkl"),
            ("abc/def/..", "abc"),
            ("abc/def/../..", "."),
            ("/abc/def/../..", "/"),
            ("abc/def/../../..", ".."),
            ("/abc/def/../../..", "/"),
            ("abc/def/../../../ghi/jkl/../../../mno", "../../mno"),
            ("/../abc", "/abc"),
            ("abc/./../def", "def"),
            ("abc//./../def", "def"),
            ("abc/../../././../def", "../../def"),
            ("./data", "data"),
        ] {
            assert_eq!(clean(input), want, "Clean({input:?})");
        }
        for (elems, want) in [
            (&["a", "b", "c"][..], "a/b/c"),
            (&["a", "b/c"], "a/b/c"),
            (&["a/b", "c"], "a/b/c"),
            (&["a/b", "/c"], "a/b/c"),
            (&["a/b", "../../../xyz"], "../xyz"),
            (&["", ""], ""),
            (&["a", ""], "a"),
            (&["", "a"], "a"),
            (&["/", "a"], "/a"),
            (&["/", "a/b"], "/a/b"),
            (&["/", ""], "/"),
            (&["./data", "neo.db"], "data/neo.db"),
            (&["data/", "neo.db"], "data/neo.db"),
        ] {
            assert_eq!(join(elems), want, "Join({elems:?})");
        }
        assert_eq!(
            join_path(Path::new("./data/"), "neo.db"),
            PathBuf::from("data/neo.db")
        );
    }

    #[test]
    fn path_errors_read_like_go() {
        let err = std::fs::metadata("/nonexistent-neo-test/x").unwrap_err();
        assert_eq!(
            path_error("stat", Path::new("/nonexistent-neo-test/x"), &err),
            "stat /nonexistent-neo-test/x: no such file or directory"
        );
    }
}
