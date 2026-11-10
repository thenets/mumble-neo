//! The walls and trust: trust on first use for a self-signed page certificate
//! (desktop/src/certs.ts), top-level navigation only within the chosen origin
//! (other links open in the system browser), and permissions only for that origin.
//!
//! SKELETON: to be filled in. main.rs calls these hooks at the right moments.

use tauri::{AppHandle, Runtime};
use url::Url;

/// Once, at startup, after the main window exists.
pub fn setup<R: Runtime>(_app: &AppHandle<R>) {}

/// Before the window loads a server: may check (and pin) its certificate. An
/// Err is shown on the picker instead of opening the server.
pub fn before_open<R: Runtime>(_app: &AppHandle<R>, _address: &str) -> Result<(), String> {
    Ok(())
}

/// Whether the main window may navigate to `url`. `chosen` is the chosen
/// server's origin, if any. Called for every top-level navigation.
pub fn allow_navigation<R: Runtime>(_app: &AppHandle<R>, _chosen: Option<&str>, _url: &Url) -> bool {
    true
}
