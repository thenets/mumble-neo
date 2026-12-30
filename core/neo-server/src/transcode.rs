//! `-video-transcode`, `-ffmpeg` and `-video-transcode-max` (Go:
//! `app/transcode.go` and `transcode.Available`): whether this server could
//! add the transcoded screen share layer, decided at start exactly as Go
//! decides it. `off` skips it; otherwise `-ffmpeg` is looked up like Go's
//! `exec.LookPath` and probed for the libvpx-vp9 encoder and a VP9 decoder.
//! With `auto` a missing or unfit ffmpeg only turns transcoding off (an
//! INFO line); with `on` it stops the start with Go's message.
//!
//! The transcoder itself (Go: `transcode.Process`) is [`Process`]: one
//! ffmpeg child fed the share's smallest layer as IVF on stdin, read as IVF
//! on stdout ([`ivf`]), its output validated before the relay
//! (`video.rs`, "the transcoded layer") relays it as the extra rung.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::relay::go_quote;

pub mod ivf;
mod process;
#[cfg(all(test, unix))]
mod process_tests;

pub use process::{
    DEFAULT_GRACE, DEFAULT_KEYFRAME_INTERVAL, DEFAULT_QUEUE, DEFAULT_THREADS, ERR_CONFIG, Options,
    Process, PtsHook, Stats, args, factory, process_gone,
};

/// Go's `exec.LookPath`: a name with a slash is checked as a path, any other
/// is searched for in `$PATH` (`path_env`). The error is Go's `*exec.Error`.
pub fn look_path(file: &str, path_env: Option<&str>) -> Result<PathBuf, String> {
    let err = |why: String| Err(format!("exec: {}: {why}", go_quote(file)));
    if file.contains('/') {
        return match find_executable(Path::new(file)) {
            Ok(()) => Ok(PathBuf::from(file)),
            Err(e) => err(e),
        };
    }
    for dir in path_env.unwrap_or("").split(':') {
        // Go: an empty element means the current directory, which LookPath
        // refuses (ErrDot); skip it like an unusable one.
        if dir.is_empty() || dir == "." {
            continue;
        }
        let p = Path::new(dir).join(file);
        if find_executable(&p).is_ok() {
            return Ok(p);
        }
    }
    err("executable file not found in $PATH".into())
}

/// Go's `findExecutable`: a regular file with an execute bit.
fn find_executable(p: &Path) -> Result<(), String> {
    let md = std::fs::metadata(p).map_err(|e| crate::gopath::path_error("stat", p, &e))?;
    #[cfg(unix)]
    let exec = std::os::unix::fs::PermissionsExt::mode(&md.permissions()) & 0o111 != 0;
    #[cfg(not(unix))]
    let exec = true;
    if md.is_dir() || !exec {
        return Err("permission denied".into());
    }
    Ok(())
}

/// Go's `transcode.ErrNoFFmpeg` and `ErrNoVP9` texts.
pub const ERR_NO_FFMPEG: &str = "transcode: ffmpeg not found";
pub const ERR_NO_VP9: &str = "transcode: ffmpeg lacks the libvpx-vp9 encoder or a VP9 decoder";

/// A probe's answer: the resolved path and the decoder to use.
type Probe = Result<(PathBuf, String), String>;

fn probe_cache() -> &'static Mutex<HashMap<String, Probe>> {
    static CACHE: std::sync::OnceLock<Mutex<HashMap<String, Probe>>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Go's `transcode.Available`: whether `ffmpeg` (a name looked up in PATH,
/// or a path) resolves and lists the libvpx-vp9 encoder and a VP9 decoder;
/// Ok with the decoder it would use. Probed once per name.
pub fn available(ffmpeg: &str) -> Result<String, String> {
    probe(ffmpeg).map(|(_, dec)| dec)
}

/// [`available`] with the resolved path (Go `getProbe`).
fn probe(ffmpeg: &str) -> Probe {
    if let Some(r) = probe_cache().lock().unwrap().get(ffmpeg) {
        return r.clone();
    }
    let r = run_probe(ffmpeg);
    probe_cache()
        .lock()
        .unwrap()
        .insert(ffmpeg.to_string(), r.clone());
    r
}

fn run_probe(ffmpeg: &str) -> Probe {
    if ffmpeg.is_empty() {
        return Err(ERR_NO_FFMPEG.into());
    }
    let path = look_path(ffmpeg, std::env::var("PATH").ok().as_deref())
        .map_err(|e| format!("{ERR_NO_FFMPEG}: {e}"))?;
    let list = |kind: &str| -> Result<Vec<String>, String> {
        let out = std::process::Command::new(&path)
            .args(["-hide_banner", "-nostdin", "-loglevel", "error"])
            .arg(format!("-{kind}"))
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output()
            .map_err(|e| format!("{ERR_NO_FFMPEG}: {} -{kind}: {e}", path.display()))?;
        if !out.status.success() {
            return Err(format!(
                "{ERR_NO_FFMPEG}: {} -{kind}: {}",
                path.display(),
                out.status
            ));
        }
        // Lines look like " V....D libvpx-vp9  libvpx VP9 (codec vp9)".
        Ok(String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|l| {
                let mut f = l.split_whitespace();
                match (f.next(), f.next()) {
                    (Some(flags), Some(name)) if flags.starts_with('V') => Some(name.to_string()),
                    _ => None,
                }
            })
            .collect())
    };
    let enc = list("encoders")?;
    let dec = list("decoders")?;
    if !enc.iter().any(|n| n == "libvpx-vp9") {
        return Err(ERR_NO_VP9.into());
    }
    if dec.iter().any(|n| n == "vp9") {
        Ok((path, "vp9".into()))
    } else if dec.iter().any(|n| n == "libvpx-vp9") {
        Ok((path, "libvpx-vp9".into()))
    } else {
        Err(ERR_NO_VP9.into())
    }
}

/// Go's `videoTranscoder`: `Ok(Some((ffmpeg path, max)))` when transcoding
/// would be on, `Ok(None)` when it is off, `Err` when `-video-transcode on`
/// cannot have it (the start fails). Logs Go's lines on `log`.
pub fn resolve(
    mode: &str,
    ffmpeg: &str,
    max: u32,
    path_env: Option<&str>,
    log: &crate::slog::Log,
) -> Result<Option<(PathBuf, u32)>, String> {
    if mode == "off" {
        return Ok(None);
    }
    let path = match look_path(ffmpeg, path_env) {
        Ok(p) => p,
        Err(e) => {
            if mode == "on" {
                return Err(format!(
                    "-video-transcode on: ffmpeg {}: {e}",
                    go_quote(ffmpeg)
                ));
            }
            log(&format!(
                "screen share transcoding off: ffmpeg not found ffmpeg={ffmpeg:?}"
            ));
            return Ok(None);
        }
    };
    let p = path.to_string_lossy().into_owned();
    if let Err(e) = available(&p) {
        if mode == "on" {
            return Err(format!("-video-transcode on: {e}"));
        }
        log(&format!(
            "screen share transcoding off: ffmpeg cannot transcode VP9 ffmpeg={p:?} err={e:?}"
        ));
        return Ok(None);
    }
    log(&format!(
        "screen share transcoding on ffmpeg={p:?} max={max}"
    ));
    Ok(Some((path, max)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn capture() -> (crate::slog::Log, Arc<Mutex<Vec<String>>>) {
        let lines = Arc::new(Mutex::new(Vec::new()));
        let l = lines.clone();
        (
            Arc::new(move |s: &str| l.lock().unwrap().push(s.to_string())),
            lines,
        )
    }

    /// Go's `exec.LookPath` and its errors.
    #[test]
    fn look_path_like_go() {
        assert_eq!(
            look_path("no-such-ffmpeg-neo", Some("/nonexistent:/also-not")).unwrap_err(),
            "exec: \"no-such-ffmpeg-neo\": executable file not found in $PATH"
        );
        assert_eq!(
            look_path("/nonexistent/ffmpeg", None).unwrap_err(),
            "exec: \"/nonexistent/ffmpeg\": stat /nonexistent/ffmpeg: no such file or directory"
        );
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("ffmpeg");
        std::fs::write(&f, "not executable").unwrap();
        let fs = f.to_str().unwrap();
        assert_eq!(
            look_path(fs, None).unwrap_err(),
            format!("exec: {}: permission denied", go_quote(fs))
        );
        // Found in PATH: `sh` is in /bin on every Unix this runs on.
        assert_eq!(
            look_path("sh", Some("/nonexistent:/bin")).unwrap(),
            PathBuf::from("/bin/sh")
        );
    }

    /// TestAvailable: a missing binary, no name, and a binary that runs but
    /// is not ffmpeg are all refused.
    #[test]
    fn available_like_go() {
        assert!(
            available("/nonexistent/ffmpeg")
                .unwrap_err()
                .starts_with(ERR_NO_FFMPEG)
        );
        assert_eq!(available("").unwrap_err(), ERR_NO_FFMPEG);
        if let Ok(t) = look_path("true", std::env::var("PATH").ok().as_deref()) {
            assert!(
                available(t.to_str().unwrap()).is_err(),
                "{t:?} accepted as ffmpeg"
            );
        }
    }

    /// With a real ffmpeg (skipped when there is none): its encoders and
    /// decoders are read as Go reads them.
    #[test]
    fn a_real_ffmpeg_is_probed_like_go() {
        let Ok(path) = look_path("ffmpeg", std::env::var("PATH").ok().as_deref())
            .or_else(|_| look_path("/opt/homebrew/bin/ffmpeg", None))
        else {
            eprintln!("skipped: no ffmpeg");
            return;
        };
        let p = path.to_str().unwrap();
        match available(p) {
            Ok(dec) => assert!(dec == "vp9" || dec == "libvpx-vp9", "{dec}"),
            // An ffmpeg built without libvpx: Go refuses it the same way.
            Err(e) => assert_eq!(e, ERR_NO_VP9),
        }
        // Cached: the same answer again.
        assert_eq!(available(p), available(p));
    }

    /// `videoTranscoder`: off, auto without ffmpeg (an INFO line, no
    /// error), on without ffmpeg (Go's error).
    #[test]
    fn resolve_like_go() {
        let (log, lines) = capture();
        assert_eq!(
            resolve("off", "/nonexistent/ffmpeg", 4, None, &log),
            Ok(None)
        );
        assert!(lines.lock().unwrap().is_empty());
        assert_eq!(
            resolve("auto", "no-such-ffmpeg-neo", 4, Some("/nonexistent"), &log),
            Ok(None)
        );
        assert_eq!(
            lines.lock().unwrap().as_slice(),
            ["screen share transcoding off: ffmpeg not found ffmpeg=\"no-such-ffmpeg-neo\""]
        );
        assert_eq!(
            resolve("on", "no-such-ffmpeg-neo", 4, Some("/nonexistent"), &log).unwrap_err(),
            "-video-transcode on: ffmpeg \"no-such-ffmpeg-neo\": exec: \"no-such-ffmpeg-neo\": executable file not found in $PATH"
        );
        // A program that is not ffmpeg: auto turns transcoding off, on fails.
        if let Ok(t) = look_path("true", Some("/usr/bin:/bin")) {
            let t = t.to_str().unwrap();
            lines.lock().unwrap().clear();
            assert_eq!(resolve("auto", t, 4, None, &log), Ok(None));
            assert!(
                lines.lock().unwrap()[0]
                    .starts_with("screen share transcoding off: ffmpeg cannot transcode VP9")
            );
            assert!(
                resolve("on", t, 4, None, &log)
                    .unwrap_err()
                    .starts_with("-video-transcode on: transcode: ")
            );
        }
    }
}
