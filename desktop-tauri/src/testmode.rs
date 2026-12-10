//! Test mode, for the smoke suite (desktop-tauri/test/smoke.mjs); the counterpart of
//! desktop/src/testmode.ts. Playwright cannot drive WKWebView, so the app writes down
//! what happened instead: with MUMBLE_NEO_DESKTOP_TEST_RECORD naming a file, every event
//! is appended to it as one JSON line ({"kind": …, "at": <ms since the epoch>, …}).
//! Without that variable nothing here does anything, and the hooks cost one check.
//!
//! What is recorded:
//!
//!   started        the app is up (pid, version, the settings directory)
//!   page-load      the main window started or finished loading a URL
//!   picker-shown   the bundled server picker finished loading
//!   picker         show_picker() ran, with the notice it carries (a refusal, say)
//!   server-opened  open_server() navigated the window to a server's page
//!   title          the page's document.title changed
//!   page           a report from the page itself (see REPORT_SCRIPT)
//!   quit           the suite asked the app to quit (stdin: "quit", or closed)
//!
//! With MUMBLE_NEO_DESKTOP_TEST_CAMERA=1 (or =codecs, which skips getUserMedia) a
//! server's page also runs test/camera-probe.js after its load event: VP9
//! encoder and decoder support, a real VP9 round trip, and the camera opened. The
//! result rides on the page report as "camera".
//!
//! With MUMBLE_NEO_DESKTOP_TEST_AUDIO=1 a server's page also runs
//! test/audio-probe.js (after the camera probe, when that runs too): the
//! microphone stopped and opened again many times, round the device list and
//! back-to-back, as a device switch does underneath, and what the web view offers
//! for choosing a speaker (setSinkId). The result rides on the page report as
//! "audio".
//!
//! The page reports through its title. A server's page is a remote origin: Tauri's
//! IPC refuses it any command without a capability for it (an app ACL manifest,
//! which bridge.rs owns), and the server's Content-Security-Policy (connect-src
//! 'self' https: wss:) keeps it from fetching a custom scheme. So a test-only init
//! script sets document.title to a marker carrying a JSON report for a moment,
//! then puts the real title back; the title-changed handler picks the marker out.
//!
//! In test mode MUMBLE_NEO_DESKTOP_USER_DATA, when set, replaces the settings
//! directory, so the suite starts from a first launch without touching the real
//! settings (the web view's own storage still lives where WKWebView keeps it).
//!
//! The app quits cleanly (AppHandle::exit) when its stdin reads "quit" or closes,
//! so a suite that dies leaves no app behind. Run test mode by hand with a terminal
//! (or a pipe) on stdin, not </dev/null.

use std::fs::{File, OpenOptions};
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};
use tauri::webview::{PageLoadEvent, PageLoadPayload};
use tauri::{AppHandle, Runtime, WebviewWindow};

pub const RECORD_ENV: &str = "MUMBLE_NEO_DESKTOP_TEST_RECORD";
pub const USER_DATA_ENV: &str = "MUMBLE_NEO_DESKTOP_USER_DATA";
pub const CAMERA_ENV: &str = "MUMBLE_NEO_DESKTOP_TEST_CAMERA";
pub const AUDIO_ENV: &str = "MUMBLE_NEO_DESKTOP_TEST_AUDIO";

/// The camera probe (see the module comment), put ahead of the report script.
const CAMERA_PROBE: &str = include_str!("../test/camera-probe.js");

/// The microphone and speaker switching probe (see the module comment), likewise.
const AUDIO_PROBE: &str = include_str!("../test/audio-probe.js");

/// The start of a title that is a report, not the page's own title.
const MARKER: &str = "\u{2063}neotest:";

/// After MARKER, the start of one part of a report too long for one title:
/// "<i>/<n>:<text>", parts in order (see REPORT_SCRIPT's send).
const PART: &str = "\u{2064}";

fn sink() -> Option<&'static Mutex<File>> {
    static SINK: OnceLock<Option<Mutex<File>>> = OnceLock::new();
    SINK.get_or_init(|| {
        let path = std::env::var_os(RECORD_ENV).filter(|p| !p.is_empty())?;
        match OpenOptions::new().create(true).append(true).open(&path) {
            Ok(file) => Some(Mutex::new(file)),
            Err(err) => {
                eprintln!("mumble-neo: test mode: cannot open {path:?}: {err}");
                None
            }
        }
    })
    .as_ref()
}

/// Whether the app runs under the smoke suite.
pub fn active() -> bool {
    sink().is_some()
}

/// Appends one event to the record file; `fields` (a JSON object) is merged in.
pub fn record(kind: &str, fields: Value) {
    let Some(sink) = sink() else { return };
    let at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64);
    let mut line = Map::new();
    line.insert("kind".into(), kind.into());
    line.insert("at".into(), at.into());
    if let Value::Object(fields) = fields {
        line.extend(fields);
    }
    let mut file = sink.lock().unwrap();
    let _ = writeln!(file, "{}", Value::Object(line));
    let _ = file.flush();
}

/// open_server() navigated the window to `address`.
pub fn server_opened(address: &str) {
    record(
        "server-opened",
        json!({ "address": address, "origin": crate::address::origin_of(address) }),
    );
}

/// show_picker() ran, with this notice for the picker.
pub fn picker(notice: Option<&crate::Notice>) {
    record("picker", json!({ "notice": notice }));
}

/// The settings directory the suite asked for, in test mode only.
pub fn config_dir() -> Option<PathBuf> {
    if !active() {
        return None;
    }
    std::env::var_os(USER_DATA_ENV)
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
}

/// Once, at startup: records the start and listens for "quit" on stdin.
pub fn setup<R: Runtime>(app: &AppHandle<R>, config_dir: &std::path::Path) {
    if !active() {
        return;
    }
    record(
        "started",
        json!({
            "pid": std::process::id(),
            "version": app.package_info().version.to_string(),
            "configDir": config_dir.to_string_lossy(),
        }),
    );
    let app = app.clone();
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        let mut lines = stdin.lock().lines();
        let why = loop {
            match lines.next() {
                Some(Ok(line)) if line.trim() == "quit" => break "asked",
                Some(Ok(_)) => continue,
                _ => break "stdin closed",
            }
        };
        record("quit", json!({ "why": why }));
        app.exit(0);
    });
}

/// The main window's page-load handler (WebviewWindowBuilder::on_page_load).
pub fn on_page_load<R: Runtime>(_window: WebviewWindow<R>, payload: PageLoadPayload<'_>) {
    if !active() {
        return;
    }
    let url = payload.url();
    let picker = crate::is_app_url(url) && url.path().ends_with(crate::PICKER_PAGE);
    let event = match payload.event() {
        PageLoadEvent::Started => "started",
        PageLoadEvent::Finished => "finished",
    };
    record(
        "page-load",
        json!({ "event": event, "url": url.as_str(), "picker": picker }),
    );
    if picker && event == "finished" {
        record("picker-shown", json!({ "url": url.as_str() }));
    }
}

/// The main window's title handler (WebviewWindowBuilder::on_document_title_changed).
/// Should another module need that handler, it calls this from its own.
pub fn on_title<R: Runtime>(window: WebviewWindow<R>, title: String) {
    if !active() {
        return;
    }
    let url = window.url().map(|u| u.to_string()).unwrap_or_default();
    match title.strip_prefix(MARKER) {
        Some(report) => {
            static PARTS: Mutex<String> = Mutex::new(String::new());
            let joined;
            let report = match report.strip_prefix(PART) {
                Some(part) => match join_part(&mut PARTS.lock().unwrap(), part) {
                    Some(whole) => {
                        joined = whole;
                        joined.as_str()
                    }
                    None => return,
                },
                None => report,
            };
            let report = serde_json::from_str::<Value>(report)
                .unwrap_or_else(|_| json!({ "unparsed": report }));
            record("page", json!({ "url": url, "report": report }));
        }
        // Putting the real title back after a report is no change.
        None => {
            static LAST: Mutex<Option<String>> = Mutex::new(None);
            let mut last = LAST.lock().unwrap();
            if last.as_deref() != Some(title.as_str()) {
                record("title", json!({ "url": url, "title": &title }));
                *last = Some(title);
            }
        }
    }
}

/// Adds one part ("<i>/<n>:<text>") to `pending`; the whole report once part n of n
/// is in. A part out of order starts over (part 1) or is dropped.
fn join_part(pending: &mut String, part: &str) -> Option<String> {
    let (head, text) = part.split_once(':')?;
    let (i, n) = head.split_once('/')?;
    let (i, n): (usize, usize) = (i.parse().ok()?, n.parse().ok()?);
    if i == 1 {
        pending.clear();
    } else if pending.is_empty() {
        return None;
    }
    pending.push_str(text);
    (i == n).then(|| std::mem::take(pending))
}

/// The test-only init script (empty outside test mode): on every page, reports the
/// page's state through its title (see the module comment) whenever it changes,
/// for up to a minute.
pub fn init_script() -> String {
    if !active() {
        return String::new();
    }
    let camera = camera_mode(std::env::var(CAMERA_ENV).ok().as_deref());
    let audio = audio_mode(std::env::var(AUDIO_ENV).ok().as_deref());
    let script = REPORT_SCRIPT
        .replace("__MARKER__", MARKER)
        .replace("__PART__", PART)
        .replace("__CAMERA__", camera)
        .replace("__AUDIO__", audio);
    with_probes(&script, !camera.is_empty(), !audio.is_empty())
}

/// The probes asked for, ahead of the report script. The semicolons matter: a probe
/// ends in a function expression and the report script starts with "(", so joined
/// bare the report would become a call of the probe and never run.
fn with_probes(script: &str, camera: bool, audio: bool) -> String {
    let mut out = String::new();
    for (on, probe) in [(camera, CAMERA_PROBE), (audio, AUDIO_PROBE)] {
        if on {
            out.push_str(probe);
            out.push_str(";\n");
        }
    }
    out.push_str(script);
    out
}

/// MUMBLE_NEO_DESKTOP_TEST_AUDIO's value as the report script reads it: "1" (run
/// the probe) or "" (no probe).
fn audio_mode(value: Option<&str>) -> &'static str {
    match value {
        Some("1") => "1",
        _ => "",
    }
}

/// MUMBLE_NEO_DESKTOP_TEST_CAMERA's value as the report script reads it: "full",
/// "codecs" (no getUserMedia) or "" (no probe).
fn camera_mode(value: Option<&str>) -> &'static str {
    match value {
        Some("1") => "full",
        Some("codecs") => "codecs",
        _ => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_report_comes_back_whole_from_its_parts() {
        let mut pending = String::new();
        assert_eq!(join_part(&mut pending, "1/3:{\"a\":"), None);
        assert_eq!(join_part(&mut pending, "2/3:\"x:y"), None);
        assert_eq!(
            join_part(&mut pending, "3/3:\"}").as_deref(),
            Some("{\"a\":\"x:y\"}")
        );
        assert!(pending.is_empty());
        // A part without its first is dropped; a new part 1 starts over.
        assert_eq!(join_part(&mut pending, "2/2:tail"), None);
        assert_eq!(join_part(&mut pending, "1/2:{"), None);
        assert_eq!(join_part(&mut pending, "1/1:{}").as_deref(), Some("{}"));
    }

    #[test]
    fn the_report_script_splits_with_the_apps_part_marker() {
        assert!(REPORT_SCRIPT.contains("'__PART__'"));
    }

    #[test]
    fn camera_mode_values() {
        assert_eq!(camera_mode(Some("1")), "full");
        assert_eq!(camera_mode(Some("codecs")), "codecs");
        assert_eq!(camera_mode(Some("0")), "");
        assert_eq!(camera_mode(None), "");
    }

    #[test]
    fn the_probes_and_the_report_are_separate_statements() {
        for (camera, audio) in [(true, false), (false, true), (true, true)] {
            let joined = with_probes(REPORT_SCRIPT, camera, audio);
            let boundary = joined.find("\n(() => {").expect("the report script's IIFE");
            assert!(joined[..boundary].trim_end().ends_with(';'));
            assert_eq!(joined.contains(CAMERA_PROBE), camera);
            assert_eq!(joined.contains(AUDIO_PROBE), audio);
            if camera && audio {
                // Two function expressions in a row need the semicolon between them too.
                let between = joined.find(AUDIO_PROBE).unwrap();
                assert!(joined[..between].trim_end().ends_with(';'));
            }
        }
        assert_eq!(with_probes(REPORT_SCRIPT, false, false), REPORT_SCRIPT);
    }

    #[test]
    fn camera_probe_defines_its_entry_point() {
        assert!(CAMERA_PROBE.contains("window.neoCameraProbe = async function"));
        assert!(REPORT_SCRIPT.contains("'__CAMERA__'"));
    }

    #[test]
    fn audio_mode_values() {
        assert_eq!(audio_mode(Some("1")), "1");
        assert_eq!(audio_mode(Some("0")), "");
        assert_eq!(audio_mode(None), "");
    }

    #[test]
    fn audio_probe_defines_its_entry_point() {
        assert!(AUDIO_PROBE.contains("window.neoAudioProbe = async function"));
        assert!(REPORT_SCRIPT.contains("'__AUDIO__'"));
    }
}

const REPORT_SCRIPT: &str = r#"
(() => {
  if (window.top !== window) return
  const MARKER = '__MARKER__'
  const CAMERA = '__CAMERA__'
  const AUDIO = '__AUDIO__'
  const PART = '__PART__', PART_SIZE = 600
  let last = '', real = null, busy = false, queue = [], camera = null, audio = null
  const state = (why) => ({
    why,
    href: location.href,
    origin: location.origin,
    title: real ?? document.title,
    readyState: document.readyState,
    joinForm: !!document.querySelector('#display-name'),
    workspace: !!document.querySelector('.workspace'),
    pickerForm: !!document.querySelector('#address'),
    phase: (window.__mumbleNeo && window.__mumbleNeo.phase) || null,
    neoDesktop: typeof window.neoDesktop,
    neoPicker: typeof window.neoPicker,
    brokenImages: Array.from(document.images).filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.getAttribute('src')),
    camera,
    audio,
  })
  // One marker at a time: set it, give the title-changed handler a moment, restore.
  const pump = () => {
    if (busy || !queue.length) return
    busy = true
    real = document.title
    document.title = MARKER + queue.shift()
    setTimeout(() => {
      document.title = real
      real = null
      setTimeout(() => { busy = false; pump() }, 100)
    }, 150)
  }
  // WKWebView cuts a title at about a thousand characters, so a longer report goes
  // in numbered parts the app joins. A newer whole report replaces a waiting one.
  const send = (r) => {
    const text = JSON.stringify(r)
    queue = queue.filter((q) => q.startsWith(PART))
    if (text.length <= PART_SIZE) queue.push(text)
    else {
      const n = Math.ceil(text.length / PART_SIZE)
      for (let i = 0; i < n; i++) queue.push(`${PART}${i + 1}/${n}:${text.slice(i * PART_SIZE, (i + 1) * PART_SIZE)}`)
    }
    pump()
  }
  const report = (why) => {
    const r = state(why)
    const key = JSON.stringify({ ...r, why: '' })
    if (key === last) return
    last = key
    send(r)
  }
  addEventListener('DOMContentLoaded', () => report('domcontentloaded'))
  addEventListener('load', () => {
    report('load')
    // A server's page only (it has the bridge; the picker does not). One probe at
    // a time: the camera's, then the microphone's.
    const server = typeof window.neoDesktop === 'object'
    let next = Promise.resolve()
    if (CAMERA && server && typeof window.neoCameraProbe === 'function') {
      next = next
        .then(() => window.neoCameraProbe({ getUserMedia: CAMERA === 'full' }))
        .then((r) => { camera = r }, (e) => { camera = { error: String((e && e.message) || e) } })
        .then(() => report('camera'))
    }
    if (AUDIO && server && typeof window.neoAudioProbe === 'function') {
      next = next
        .then(() => window.neoAudioProbe())
        .then((r) => { audio = r }, (e) => { audio = { error: String((e && e.message) || e) } })
        .then(() => report('audio'))
    }
  })
  let n = 0
  const tick = setInterval(() => {
    if (document.readyState !== 'loading') report('tick')
    if (++n >= 60) clearInterval(tick)
  }, 1000)
})();
"#;
