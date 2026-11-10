//! Debug builds only: MUMBLE_NEO_DESKTOP_DEV_URL opens that URL as the chosen
//! server, for trying the app against a local plain-HTTP server
//! (http://127.0.0.1:21080/, a secure context in WebKit). address::normalize
//! only accepts https, on purpose; this bypasses it, and only in debug.
//!
//! MUMBLE_NEO_DESKTOP_DEV_ACTION (debug builds): a native toolbar
//! action to fire a few seconds after the page published its toolbar, as if
//! the user had picked it ("settings", or "server/e3"), since a test can't
//! click a native menu. toolbar_macos.rs runs it through the same path a
//! real pick takes.
//!
//! MUMBLE_NEO_DESKTOP_DEV_EVAL (debug builds): JavaScript run in
//! the chosen page each time it finishes loading (to join without typing).
//! MUMBLE_NEO_DESKTOP_DEV_NO_CHROME=1: no native chrome (the page as before).

use tauri::{AppHandle, Manager, Runtime};
use url::Url;

use crate::{AppState, MAIN};

fn dev_url() -> Option<Url> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let raw = std::env::var("MUMBLE_NEO_DESKTOP_DEV_URL").ok()?;
    let url = Url::parse(raw.trim()).ok()?;
    matches!(url.scheme(), "http" | "https").then_some(url)
}

/// The dev URL's origin, when one is set (debug builds).
pub fn origin() -> Option<String> {
    dev_url().map(|u| u.origin().ascii_serialization())
}

/// The action to fire (debug builds).
pub fn action() -> Option<String> {
    if !cfg!(debug_assertions) {
        return None;
    }
    std::env::var("MUMBLE_NEO_DESKTOP_DEV_ACTION").ok().filter(|s| !s.is_empty())
}

/// Opens the dev URL as the chosen server. Returns whether it did.
pub fn open<R: Runtime>(app: &AppHandle<R>) -> bool {
    let Some(url) = dev_url() else {
        return false;
    };
    let address = match url.port() {
        Some(port) => format!("{}:{port}", url.host_str().unwrap_or_default()),
        None => url.host_str().unwrap_or_default().to_owned(),
    };
    *app.state::<AppState>().chosen.lock().unwrap() = Some(address);
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.navigate(url);
    }
    true
}

/// JavaScript to run in the chosen page after each load (debug builds).
pub fn eval() -> Option<String> {
    if !cfg!(debug_assertions) {
        return None;
    }
    std::env::var("MUMBLE_NEO_DESKTOP_DEV_EVAL").ok().filter(|s| !s.is_empty())
}

/// Whether native chrome is turned off (debug builds).
pub fn chrome_off() -> bool {
    cfg!(debug_assertions) && std::env::var("MUMBLE_NEO_DESKTOP_DEV_NO_CHROME").is_ok_and(|v| v == "1")
}

/// MUMBLE_NEO_DESKTOP_DEV_FRAME="x,y,w,h" (debug builds, logical points): moves
/// and sizes the window once, when the page first publishes its toolbar, so a
/// screenshot shows the desktop around and behind it.
pub fn apply_frame<R: Runtime>(app: &AppHandle<R>) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static DONE: AtomicBool = AtomicBool::new(false);
    if !cfg!(debug_assertions) || DONE.swap(true, Ordering::SeqCst) {
        return;
    }
    let Ok(raw) = std::env::var("MUMBLE_NEO_DESKTOP_DEV_FRAME") else {
        return;
    };
    let v: Vec<f64> = raw.split(',').filter_map(|s| s.trim().parse().ok()).collect();
    let [x, y, w, h] = v[..] else {
        return;
    };
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.set_size(tauri::LogicalSize::new(w, h));
        let _ = window.set_position(tauri::LogicalPosition::new(x, y));
    }
}
