//! window.neoNativeChrome: the conversation's command bar as a native macOS
//! toolbar (Liquid Glass on macOS 26), and the sidebars on the window's
//! translucent sidebar material. The contract and the page's side are in
//! web/src/desktop/nativeChrome.ts. Separate from window.neoDesktop
//! (bridge.rs): an optional capability only this app has, only on macOS.
//!
//! The page owns the model and native only draws it: the page publishes the
//! toolbar (set_toolbar) whenever it changes, native builds the NSToolbar and
//! its menus from it (toolbar_macos.rs) and sends the user's picks back
//! (eval of a dispatch the init script defined), and the page runs them.
//!
//! The walls: a self-contained inline plugin ("native-chrome", build.rs).
//!   - Its init script runs on every page but only asks (`hello`); the object
//!     is defined once the app answers yes, which it does on the chosen
//!     server's origin only. The page handles it arriving after first render.
//!   - Remote pages reach the commands only through a capability added at
//!     runtime for the chosen origin, on navigation to it, and every command
//!     checks the caller's origin against AppState.chosen again.
//!   - Elsewhere (Linux, Windows) the init script is empty, so the page never
//!     sees the object and nothing changes.

use std::collections::HashSet;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{AppHandle, Manager, Runtime, Webview};
use url::Url;

use crate::{AppState, MAIN};

pub const PLUGIN: &str = "native-chrome";

/// What the page publishes (nativeChrome.ts NativeToolbarModel).
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Model {
    pub rev: f64,
    #[serde(default)]
    pub title: String,
    /// "light" or "dark": the page's theme, for the title bar and the sidebar material.
    #[serde(default)]
    pub appearance: String,
    #[serde(default)]
    pub items: Vec<Item>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Item {
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub symbol: String,
    pub kind: ItemKind,
    #[serde(default = "yes")]
    pub visible: bool,
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub entries: Vec<Entry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ItemKind {
    Menu,
    Button,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Entry {
    pub id: String,
    pub kind: EntryKind,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub hint: String,
    #[serde(default)]
    pub checked: bool,
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default)]
    pub entries: Vec<Entry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    Item,
    Radio,
    Checkbox,
    Separator,
    Note,
}

fn yes() -> bool {
    true
}

/// What native sends the page (nativeChrome.ts NativeChromeAction).
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Action {
    Select {
        rev: f64,
        item: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        entry: Option<String>,
    },
    Open {
        rev: f64,
        item: String,
    },
}

const MAX_ITEMS: usize = 16;
const MAX_ENTRIES: usize = 200;
const MAX_TEXT: usize = 200;
const MAX_DEPTH: usize = 4;

fn clip(s: &mut String) {
    if s.chars().count() > MAX_TEXT {
        *s = s.chars().take(MAX_TEXT).collect();
    }
}

fn clip_entries(entries: &mut Vec<Entry>, depth: usize) {
    entries.truncate(if depth >= MAX_DEPTH { 0 } else { MAX_ENTRIES });
    for e in entries {
        clip(&mut e.id);
        clip(&mut e.label);
        clip(&mut e.hint);
        clip_entries(&mut e.entries, depth + 1);
    }
}

impl Model {
    /// Bounded: a page cannot make native build an endless menu.
    fn clipped(mut self) -> Self {
        clip(&mut self.title);
        self.items.truncate(MAX_ITEMS);
        let mut seen = HashSet::new();
        self.items.retain(|i| !i.id.is_empty() && seen.insert(i.id.clone()));
        for i in &mut self.items {
            clip(&mut i.id);
            clip(&mut i.label);
            clip(&mut i.symbol);
            clip_entries(&mut i.entries, 0);
        }
        self
    }
}

/// The chosen server's origin ("https://host[:port]"), if a server is chosen.
pub fn chosen_origin<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    if let Some(origin) = crate::dev::origin() {
        return Some(origin);
    }
    let state = app.try_state::<AppState>()?;
    let chosen = state.chosen.lock().unwrap().clone();
    chosen.as_deref().map(crate::address::origin_of)
}

fn origin_of_url(url: &Url) -> String {
    url.origin().ascii_serialization()
}

/// Whether this webview is the main window showing the chosen server's page.
fn is_chosen<R: Runtime>(webview: &Webview<R>) -> bool {
    if webview.label() != MAIN {
        return false;
    }
    let Ok(url) = webview.url() else {
        return false;
    };
    chosen_origin(webview.app_handle()).is_some_and(|o| o == origin_of_url(&url))
}

/// Origins already given the capability (they cannot be taken back at runtime;
/// the commands' own origin check is what keeps an old one out).
struct Granted(Mutex<HashSet<String>>);

/// Lets the chosen origin reach this plugin's commands, once per origin.
fn grant<R: Runtime>(app: &AppHandle<R>, origin: &str) {
    let Some(granted) = app.try_state::<Granted>() else {
        return;
    };
    if !granted.0.lock().unwrap().insert(origin.to_owned()) {
        return;
    }
    let n = granted.0.lock().unwrap().len();
    let capability = tauri::ipc::CapabilityBuilder::new(format!("native-chrome-{n}"))
        .remote(format!("{origin}/*"))
        .window(MAIN)
        .permission(format!("{PLUGIN}:default"));
    if let Err(err) = app.add_capability(capability) {
        eprintln!("native chrome: no capability for {origin}: {err}");
    }
}

/// The page asks whether it has native chrome: yes on the chosen origin, on macOS.
#[tauri::command]
fn hello<R: Runtime>(webview: Webview<R>) -> bool {
    cfg!(target_os = "macos") && !crate::dev::chrome_off() && is_chosen(&webview)
}

/// The page publishes its toolbar (an empty one removes it).
#[tauri::command]
fn set_toolbar<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, model: Model) -> bool {
    if !is_chosen(&webview) {
        return false;
    }
    let model = model.clipped();
    if cfg!(debug_assertions) {
        let shown: Vec<&str> = model.items.iter().filter(|i| i.visible).map(|i| i.id.as_str()).collect();
        eprintln!("native chrome: rev {} {:?} {:?} {shown:?}", model.rev, model.title, model.appearance);
    }
    let title = if model.title.is_empty() {
        "Mumble Neo".to_owned()
    } else {
        model.title.clone()
    };
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.set_title(&title);
    }
    apply(&app, Some(model));
    crate::dev::apply_frame(&app);
    #[cfg(target_os = "macos")]
    schedule_dev_actions(&app);
    true
}

/// Debug: the toolbar actions MUMBLE_NEO_DESKTOP_DEV_ACTION asks for, once
/// (dev.rs): "target@seconds,…", timed from the first publish.
#[cfg(target_os = "macos")]
fn schedule_dev_actions<R: Runtime>(app: &AppHandle<R>) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static STARTED: AtomicBool = AtomicBool::new(false);
    let Some(spec) = crate::dev::action() else {
        return;
    };
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let start = std::time::Instant::now();
        for step in spec.split(',') {
            let (target, at) = step.trim().split_once('@').unwrap_or((step.trim(), "3"));
            let at = std::time::Duration::from_secs_f64(at.parse().unwrap_or(3.0));
            std::thread::sleep(at.saturating_sub(start.elapsed()));
            eprintln!("native chrome (dev): {target}");
            let target = target.to_owned();
            let _ = app.run_on_main_thread(move || crate::toolbar_macos::perform(&target, 4.0));
        }
    });
}

/// Draws the model (None: no toolbar, back to the plain window).
fn apply<R: Runtime>(app: &AppHandle<R>, model: Option<Model>) {
    #[cfg(target_os = "macos")]
    {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let Some(window) = handle.get_webview_window(MAIN) else {
                return;
            };
            let Ok(ns_window) = window.ns_window() else {
                return;
            };
            let send = handle.clone();
            crate::toolbar_macos::apply(ns_window, model, Box::new(move |action| dispatch(&send, &action)));
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, model);
}

/// Sends a pick to the page, if the chosen server's page is still showing.
pub fn dispatch<R: Runtime>(app: &AppHandle<R>, action: &Action) {
    let Some(window) = app.get_webview_window(MAIN) else {
        return;
    };
    let webview: &Webview<R> = window.as_ref();
    if !is_chosen(webview) {
        return;
    }
    let Ok(json) = serde_json::to_string(action) else {
        return;
    };
    let _ = webview.eval(format!(
        "window.__neoNativeChromeDispatch && window.__neoNativeChromeDispatch({json})"
    ));
}

/// Defines window.neoNativeChrome on the chosen origin, once the app says yes.
#[cfg(target_os = "macos")]
const INIT_SCRIPT: &str = r#"
(() => {
  if (location.protocol !== 'https:' && location.protocol !== 'http:') return
  if (location.hostname === 'tauri.localhost' || 'neoNativeChrome' in window) return
  const start = () => {
    const internals = window.__TAURI_INTERNALS__
    if (!internals || typeof internals.invoke !== 'function') return
    const invoke = (cmd, args) => internals.invoke('plugin:native-chrome|' + cmd, args)
    invoke('hello').then((ok) => {
      if (ok !== true || 'neoNativeChrome' in window) return
      const listeners = new Set()
      Object.defineProperty(window, '__neoNativeChromeDispatch', {
        value: (action) => {
          for (const cb of listeners) {
            try { cb(action) } catch (e) { console.error(e) }
          }
        },
      })
      Object.defineProperty(window, 'neoNativeChrome', {
        enumerable: true,
        value: Object.freeze({
          version: 1,
          platform: 'darwin',
          setToolbar: (model) => { invoke('set_toolbar', { model }).catch(() => {}) },
          onAction: (cb) => {
            listeners.add(cb)
            return () => { listeners.delete(cb) }
          },
        }),
      })
      window.dispatchEvent(new Event('neonativechrome'))
    }, () => {})
  }
  if (window.__TAURI_INTERNALS__) start()
  else document.addEventListener('DOMContentLoaded', start, { once: true })
})();
"#;

#[cfg(not(target_os = "macos"))]
const INIT_SCRIPT: &str = "";

/// The plugin: main.rs adds it with `.plugin(toolbar::init())`.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new(PLUGIN)
        .invoke_handler(tauri::generate_handler![hello, set_toolbar])
        .js_init_script(INIT_SCRIPT)
        .setup(|app, _api| {
            app.manage(Granted(Mutex::new(HashSet::new())));
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Finished
                && let Some(js) = crate::dev::eval()
                && is_chosen(webview)
            {
                let _ = webview.eval(js);
            }
        })
        .on_navigation(|webview, url| {
            if webview.label() != MAIN {
                return true;
            }
            let app = webview.app_handle();
            match chosen_origin(app) {
                Some(origin) if origin == origin_of_url(url) => grant(app, &origin),
                // Leaving the server (the picker, or elsewhere): no toolbar.
                _ => apply(app, None),
            }
            true
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_page_model_and_bounds_it() {
        let json = serde_json::json!({
            "rev": 3,
            "title": "Lobby",
            "items": [
                { "id": "server", "label": "Server", "symbol": "server.rack", "kind": "menu", "visible": true, "enabled": true,
                  "entries": [
                    { "id": "e0", "kind": "note", "label": "Hold a key" },
                    { "id": "e1", "kind": "radio", "label": "Your channel", "hint": "normal talk", "checked": true, "enabled": true },
                    { "id": "e2", "kind": "separator" }
                  ] },
                { "id": "server", "label": "dup", "symbol": "x", "kind": "button" },
                { "id": "settings", "label": "Settings", "symbol": "gearshape", "kind": "button", "visible": true, "enabled": false }
            ]
        });
        let m: Model = serde_json::from_value(json).unwrap();
        let m = m.clipped();
        assert_eq!(m.items.len(), 2);
        assert_eq!(m.items[0].entries[1].kind, EntryKind::Radio);
        assert!(m.items[0].entries[1].checked);
        assert!(!m.items[1].enabled);
        assert_eq!(m.items[1].kind, ItemKind::Button);
    }

    #[test]
    fn serializes_actions_as_the_page_reads_them() {
        let a = Action::Select { rev: 2.0, item: "server".into(), entry: Some("e3".into()) };
        assert_eq!(serde_json::to_string(&a).unwrap(), r#"{"type":"select","rev":2.0,"item":"server","entry":"e3"}"#);
        let b = Action::Open { rev: 2.0, item: "whisper".into() };
        assert_eq!(serde_json::to_string(&b).unwrap(), r#"{"type":"open","rev":2.0,"item":"whisper"}"#);
    }
}
