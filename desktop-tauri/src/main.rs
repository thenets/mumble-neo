//! Mumble Neo desktop, the Tauri app: a thin shell around the web client that every
//! mumble-neo server serves, like the Electron app in desktop/ and on the same model
//! (docs/desktop.md). It bundles no web client. It asks which server to use, then
//! loads https://<server>/, so the UI is always the one that server serves.
//!
//!   - main.rs     the window, the server picker, opening a server
//!   - address.rs  server addresses, as desktop/src/address.ts
//!   - store.rs    the app's settings file, as desktop/src/store.ts
//!   - bridge.rs   window.neoDesktop: push-to-talk, badge, tray, Switch server
//!   - walls.rs    certificate trust on first use, navigation and permissions
//!   - toolbar.rs  window.neoNativeChrome: the command bar as a native macOS toolbar
//!   - dev.rs      debug builds: MUMBLE_NEO_DESKTOP_DEV_URL, a local server as the chosen one
//!
//! The picker is desktop/ own page (desktop/out/static/picker.html), served from the
//! app; an init script gives it window.neoPicker, which maps onto the commands here.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod address;
mod bridge;
mod dev; // toolbar: debug-only helpers
#[cfg(target_os = "macos")]
mod cookie_macos; // bridge
mod menu; // bridge
mod ptt; // bridge
mod store;
mod testmode; // test mode: the smoke suite's record (MUMBLE_NEO_DESKTOP_TEST_RECORD)
mod toolbar; // toolbar: window.neoNativeChrome
#[cfg(target_os = "macos")]
mod toolbar_macos; // toolbar
mod tray; // bridge
mod trust; // walls
#[cfg(target_os = "macos")]
mod trust_macos; // walls
mod walls;

use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime, Webview, WebviewUrl, WebviewWindowBuilder};
use url::Url;

use crate::store::Store;

pub const MAIN: &str = "main";
const PICKER_PAGE: &str = "picker.html";

/// What the app knows beyond the settings file.
pub struct AppState {
    pub store: Store,
    /// The chosen server's address; None while the picker shows.
    pub chosen: Mutex<Option<String>>,
    /// A message for the picker to show (a refused certificate, a bad link).
    pub notice: Mutex<Option<Notice>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Notice {
    pub kind: &'static str,
    pub text: String,
}

/// What the picker page shows (desktop/src/ipc.ts PickerState).
#[derive(Debug, Serialize)]
struct PickerState {
    servers: Vec<PickerServer>,
    last: Option<String>,
    notice: Option<Notice>,
    version: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PickerServer {
    address: String,
    last_used: u64,
    pinned: bool,
}

#[derive(Debug, Serialize)]
struct OpenResult {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    address: Option<String>,
}

/// Whether a URL is one of the app's own pages, as opposed to a server's.
pub fn is_app_url(url: &Url) -> bool {
    // tauri://localhost on macOS and Linux, http(s)://tauri.localhost on Windows.
    url.scheme() == "tauri" || url.host_str() == Some("tauri.localhost")
}

fn is_picker(webview: &Webview<impl Runtime>) -> bool {
    webview
        .url()
        .is_ok_and(|url| is_app_url(&url) && url.path().ends_with(PICKER_PAGE))
}

#[tauri::command]
fn picker_state(app: AppHandle, webview: Webview) -> Option<PickerState> {
    if !is_picker(&webview) {
        return None;
    }
    let state = app.state::<AppState>();
    let config = state.store.get();
    Some(PickerState {
        servers: config
            .servers
            .iter()
            .map(|s| PickerServer {
                address: s.address.clone(),
                last_used: s.last_used,
                pinned: config.pins.contains_key(&s.address),
            })
            .collect(),
        last: config.last.clone(),
        notice: state.notice.lock().unwrap().clone(),
        version: app.package_info().version.to_string(),
    })
}

#[tauri::command]
fn picker_open(app: AppHandle, webview: Webview, address: String) -> OpenResult {
    if !is_picker(&webview) {
        return OpenResult {
            ok: false,
            error: Some("not allowed here".into()),
            address: None,
        };
    }
    match open_server(&app, &address) {
        Ok(address) => OpenResult {
            ok: true,
            error: None,
            address: Some(address),
        },
        Err(error) => OpenResult {
            ok: false,
            error: Some(error),
            address: None,
        },
    }
}

#[tauri::command]
fn picker_forget(app: AppHandle, webview: Webview, address: String) -> bool {
    if !is_picker(&webview) {
        return false;
    }
    app.state::<AppState>().store.forget_server(&address);
    true
}

/// Opens a server in the main window. Returns the normalised address.
pub fn open_server<R: Runtime>(app: &AppHandle<R>, input: &str) -> Result<String, String> {
    let address = address::normalize(input)
        .ok_or_else(|| format!("{input:?} is not a server address (host or host:port)."))?;
    walls::before_open(app, &address)?;
    let state = app.state::<AppState>();
    state.store.touch_server(&address);
    *state.chosen.lock().unwrap() = Some(address.clone());
    *state.notice.lock().unwrap() = None;
    bridge::on_server_chosen(app, &address::origin_of(&address));
    let window = app.get_webview_window(MAIN).ok_or("the window is gone")?;
    window
        .navigate(address::page_of(&address))
        .map_err(|err| err.to_string())?;
    // Test mode: record it (testmode.rs; nothing outside the smoke suite).
    testmode::server_opened(&address);
    Ok(address)
}

/// Back to the server picker, optionally with a message above the form.
pub fn show_picker<R: Runtime>(app: &AppHandle<R>, notice: Option<Notice>) {
    let state = app.state::<AppState>();
    *state.chosen.lock().unwrap() = None;
    // Test mode: record it, with the notice (testmode.rs).
    testmode::picker(notice.as_ref());
    *state.notice.lock().unwrap() = notice;
    state.store.update(|c| c.last = None);
    bridge::on_picker(app);
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.navigate(picker_url());
    }
}

fn picker_url() -> Url {
    let base = if cfg!(windows) {
        "http://tauri.localhost/"
    } else {
        "tauri://localhost/"
    };
    Url::parse(base).unwrap().join(PICKER_PAGE).unwrap()
}

/// Gives the bundled picker window.neoPicker, on the picker page only.
const PICKER_SHIM: &str = r#"
(() => {
  const app = location.protocol === 'tauri:' || location.hostname === 'tauri.localhost'
  if (!app || !/\/picker\.html$/.test(location.pathname)) return
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args)
  window.neoPicker = Object.freeze({
    state: () => invoke('picker_state'),
    open: (address) => invoke('picker_open', { address: String(address) }),
    forget: (address) => invoke('picker_forget', { address: String(address) }),
  })
})();
"#;

fn main() {
    tauri::Builder::default()
        // bridge: one instance (first, so a second launch exits early), mumble-neo:// links, window.neoDesktop
        .plugin(tauri_plugin_single_instance::init(bridge::second_instance))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(bridge::plugin())
        // window.neoNativeChrome (toolbar.rs): self-contained, its own commands and init script.
        .plugin(toolbar::init())
        .invoke_handler(tauri::generate_handler![picker_state, picker_open, picker_forget])
        .setup(|app| {
            // Test mode: MUMBLE_NEO_DESKTOP_USER_DATA may replace the settings directory (testmode.rs).
            let dir = match testmode::config_dir() {
                Some(dir) => dir,
                None => app.path().app_config_dir()?,
            };
            testmode::setup(app.handle(), &dir);
            app.manage(AppState {
                store: Store::load(&dir),
                chosen: Mutex::new(None),
                notice: Mutex::new(None),
            });

            let handle = app.handle().clone();
            let navigation = handle.clone();
            let builder = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App(PICKER_PAGE.into()))
                .title("Mumble Neo")
                .inner_size(1200.0, 800.0)
                .min_inner_size(400.0, 500.0)
                .initialization_script(PICKER_SHIM)
                .initialization_script(bridge::init_script())
                .on_new_window(walls::on_new_window) // walls: window.open opens no window
                // Without a download handler wry cancels every download, so the web
                // client's saves (<a download>: recordings, files, photos) did nothing
                // (COMPAT.md). Allow them; wry saves to ~/Downloads, never overwriting.
                .on_download(|_, _| true)
                // Test mode only (empty and no-ops otherwise): the page reports back
                // through its title, and page loads are recorded (testmode.rs).
                .initialization_script(testmode::init_script())
                .on_page_load(testmode::on_page_load)
                .on_document_title_changed(testmode::on_title)
                .on_navigation(move |url| {
                    if is_app_url(url) {
                        return true;
                    }
                    let chosen = navigation
                        .state::<AppState>()
                        .chosen
                        .lock()
                        .unwrap()
                        .as_deref()
                        .map(address::origin_of);
                    walls::allow_navigation(&navigation, chosen.as_deref(), url)
                });
            // DEBUG BUILDS ONLY, for compatibility testing (COMPAT.md): an extra
            // init script from a file, e.g. one that forwards console output.
            #[cfg(debug_assertions)]
            let builder = match std::env::var("MUMBLE_NEO_DESKTOP_DEV_INIT") {
                Ok(path) => builder.initialization_script(std::fs::read_to_string(path)?),
                Err(_) => builder,
            };
            builder.build()?;

            walls::setup(&handle);
            bridge::setup(&handle);

            // Debug builds: a local dev server as the chosen one (dev.rs).
            if dev::open(&handle) {
                return Ok(());
            }
            // MUMBLE_NEO_DESKTOP_SERVER, then a mumble-neo:// link, then the last server.
            let args: Vec<String> = std::env::args().collect();
            let start = std::env::var("MUMBLE_NEO_DESKTOP_SERVER")
                .ok()
                .filter(|s| !s.is_empty())
                .or_else(|| address::deep_link_in(&args))
                .or_else(|| handle.state::<AppState>().store.get().last);
            if let Some(server) = start
                && let Err(text) = open_server(&handle, &server)
            {
                show_picker(&handle, Some(Notice { kind: "error", text }));
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("the app failed to start");
}
