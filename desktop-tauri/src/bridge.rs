//! window.neoDesktop and the desktop features behind it (desktop/src/bridge.d.ts):
//! global push-to-talk, the unread badge, the tray status, Switch server, plus the
//! app menu, one instance and mumble-neo:// links.
//!
//! SKELETON: to be filled in. main.rs calls these hooks at the right moments.

use tauri::{AppHandle, Runtime};

/// Once, at startup, after the main window exists.
pub fn setup<R: Runtime>(_app: &AppHandle<R>) {}

/// A server was chosen and is about to load: `origin` is https://host[:port].
pub fn on_server_chosen<R: Runtime>(_app: &AppHandle<R>, _origin: &str) {}

/// The picker is showing again; no server is chosen.
pub fn on_picker<R: Runtime>(_app: &AppHandle<R>) {}

/// JavaScript run in every page before its own scripts. It must expose
/// window.neoDesktop on the chosen server's origin only.
pub fn init_script() -> String {
    String::new()
}
