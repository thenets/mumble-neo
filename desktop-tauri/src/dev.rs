//! Debug builds only: MUMBLE_NEO_DESKTOP_DEV_URL opens that URL as the chosen
//! server, for trying the app against a local plain-HTTP server
//! (http://127.0.0.1:21080/, a secure context in WebKit). address::normalize
//! only accepts https, on purpose; this bypasses it, and only in debug.
//!
//! MUMBLE_NEO_DESKTOP_DEV_ACTION (debug, with the dev URL): a native toolbar
//! action to fire a few seconds after the page published its toolbar, as if
//! the user had picked it ("settings", or "server/e3"), since a test can't
//! click a native menu. toolbar_macos.rs runs it through the same path a
//! real pick takes.
//!
//! MUMBLE_NEO_DESKTOP_DEV_EVAL (debug, with the dev URL): JavaScript run in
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

/// The action to fire (debug builds, with a dev URL).
pub fn action() -> Option<String> {
    dev_url()?;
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

/// JavaScript to run in the chosen page after each load (debug, with a dev URL).
pub fn eval() -> Option<String> {
    dev_url()?;
    std::env::var("MUMBLE_NEO_DESKTOP_DEV_EVAL").ok().filter(|s| !s.is_empty())
}

/// Whether native chrome is turned off (debug, with a dev URL).
pub fn chrome_off() -> bool {
    dev_url().is_some() && std::env::var("MUMBLE_NEO_DESKTOP_DEV_NO_CHROME").is_ok_and(|v| v == "1")
}
