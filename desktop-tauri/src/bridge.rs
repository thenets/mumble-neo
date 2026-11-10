//! window.neoDesktop and the desktop features behind it (desktop/src/bridge.d.ts):
//! global push-to-talk (ptt.rs), the unread badge and the tray status (tray.rs),
//! Switch server, plus the app menu (menu.rs), close-to-tray, window bounds, one
//! instance and mumble-neo:// links.
//!
//! # Who may call what
//!
//! The bridge's commands live in an inline plugin, `neo-bridge` (build.rs declares
//! its commands, so Tauri generates its permissions). Tauri's ACL refuses every
//! plugin command to a page no capability names, and a remote page in particular.
//! When a server is chosen, `on_server_chosen` adds a runtime capability for that
//! one origin (`https://host:port/*`, window `main`, `neo-bridge:default` and
//! nothing else). Every command then checks again that the calling webview is the
//! main window showing the chosen origin (`from_server`), as the Electron app's
//! fromServer does: a capability granted to an earlier server stays in the ACL
//! (Tauri has no way to remove one), and this check is what shuts it out.
//!
//! # Where window.neoDesktop exists
//!
//! The init script runs on every page, and the web client reads the bridge once,
//! synchronously, as it starts (web/src/desktop/bridge.ts), so the script must
//! know the chosen origin before the page's own scripts run, without a round trip.
//! Before the window loads a server, `on_server_chosen` sets a cookie on that
//! server's host whose name holds a random per-launch secret and whose value is
//! the chosen origin. The script defines the bridge only on an https page whose
//! cookies hold that name with its own origin as the value. Cookies are per host,
//! so no other site sees it; the value carries the port, which cookies ignore; a
//! site cannot forge the cookie without the secret. Returning to the picker
//! deletes it. Even a page that got the object would be refused by the ACL and by
//! `from_server`.

use std::collections::HashSet;
use std::hash::{BuildHasher, Hasher};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};

use tauri::ipc::{CapabilityBuilder, Channel};
use tauri::plugin::{Builder as PluginBuilder, TauriPlugin};
use tauri::utils::acl::RemoteUrlPattern;
use tauri::webview::Cookie;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, RunEvent, Runtime, Webview, WindowEvent};
use tauri_plugin_deep_link::DeepLinkExt;
use url::Url;

use crate::ptt::{Ptt, PttResult};
use crate::store::Bounds;
use crate::tray::{self, Status};
use crate::{AppState, MAIN, Notice};

pub const PLUGIN: &str = "neo-bridge";

/// What only the bridge knows.
#[derive(Default)]
struct BridgeState {
    /// The page's push-to-talk channel (its `subscribe` call); None until it subscribes.
    channel: Mutex<Option<Channel<bool>>>,
    /// The origin the bridge cookie is set for.
    cookie_origin: Mutex<Option<String>>,
    /// Origins that were given the bridge capability (it cannot be taken back).
    granted: Mutex<HashSet<String>>,
}

static QUITTING: AtomicBool = AtomicBool::new(false);

/// 128 random bits, hex, once per launch: the bridge cookie's name.
static SECRET: LazyLock<String> = LazyLock::new(|| {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    (0..2)
        .map(|_| {
            // RandomState is seeded from the OS's random source.
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u128(nanos);
            format!("{:016x}", h.finish())
        })
        .collect()
});

fn cookie_name() -> String {
    format!("neo-desktop-{}", *SECRET)
}

/// Whether `url` is on `origin` ("https://host[:port]").
pub fn same_origin(url: &Url, origin: &str) -> bool {
    url.scheme() == "https" && url.origin().ascii_serialization() == origin
}

/// The chosen server's origin, if one is open.
pub fn chosen_origin<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    let state = app.state::<AppState>();
    let chosen = state.chosen.lock().unwrap();
    chosen.as_deref().map(crate::address::origin_of)
}

/// Whether a command comes from the main window showing the chosen server.
pub fn from_server<R: Runtime>(app: &AppHandle<R>, webview: &Webview<R>) -> bool {
    let Some(origin) = chosen_origin(app) else { return false };
    webview.label() == MAIN && webview.url().is_ok_and(|url| same_origin(&url, &origin))
}

/// The remote-URL pattern that grants `origin` the bridge, if Tauri can parse it.
/// (Tauri panics on a pattern it cannot parse, so it is checked here first.)
pub fn capability_url(origin: &str) -> Option<String> {
    let url = format!("{origin}/*");
    RemoteUrlPattern::from_str(&url).ok()?;
    Some(url)
}

// --- the commands ------------------------------------------------------------------

#[tauri::command]
fn subscribe<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, on_event: Channel<bool>) -> bool {
    if !from_server(&app, &webview) {
        return false;
    }
    *app.state::<BridgeState>().channel.lock().unwrap() = Some(on_event);
    true
}

#[tauri::command]
fn set_ptt_key<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, accelerator: Option<String>) -> PttResult {
    if !from_server(&app, &webview) {
        return PttResult { ok: false, mode: None, error: Some("not allowed from this page".into()) };
    }
    let r = app.state::<Ptt>().set(&app, accelerator.as_deref(), emit_ptt);
    let keep = if r.ok { accelerator.filter(|a| !a.trim().is_empty()) } else { None };
    app.state::<AppState>().store.update(|c| c.ptt_key = keep);
    r
}

#[tauri::command]
fn set_badge<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, count: f64) {
    if from_server(&app, &webview) {
        tray::set_badge(&app, tray::badge_count(count));
    }
}

#[tauri::command]
fn set_status<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, status: Status) {
    if from_server(&app, &webview) {
        tray::set_status(&app, status);
    }
}

#[tauri::command]
fn switch_server<R: Runtime>(app: AppHandle<R>, webview: Webview<R>) {
    if from_server(&app, &webview) {
        crate::show_picker(&app, None);
    }
}

/// A push-to-talk press or release, to the page if it is still the chosen server's.
fn emit_ptt<R: Runtime>(app: &AppHandle<R>, down: bool) {
    let Some(origin) = chosen_origin(app) else { return };
    let Some(w) = app.get_webview_window(MAIN) else { return };
    if !w.url().is_ok_and(|url| same_origin(&url, &origin)) {
        return;
    }
    if let Some(channel) = app.state::<BridgeState>().channel.lock().unwrap().as_ref() {
        let _ = channel.send(down);
    }
}

/// The bridge's commands as a plugin; main.rs registers it.
pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    PluginBuilder::new(PLUGIN)
        .invoke_handler(tauri::generate_handler![subscribe, set_ptt_key, set_badge, set_status, switch_server])
        .setup(|app, _| {
            app.manage(BridgeState::default());
            app.manage(Ptt::default());
            Ok(())
        })
        .on_event(|app, event| match event {
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => show_window(app),
            RunEvent::Exit => {
                QUITTING.store(true, Ordering::SeqCst);
            }
            _ => {}
        })
        .build()
}

/// The single-instance callback: a second launch brings this window forward (a
/// mumble-neo:// link in its arguments goes through the deep-link plugin first).
pub fn second_instance<R: Runtime>(app: &AppHandle<R>, _args: Vec<String>, _cwd: String) {
    show_window(app);
}

// --- the hooks main.rs calls -----------------------------------------------------------

/// Once, at startup, after the main window exists.
pub fn setup<R: Runtime>(app: &AppHandle<R>) {
    if let Err(err) = app.plugin(tauri_plugin_global_shortcut::Builder::new().build()) {
        eprintln!("mumble-neo: no global shortcuts: {err}");
    }
    if let Err(err) = crate::menu::install(app) {
        eprintln!("mumble-neo: no app menu: {err}");
    }
    tray::install(app);
    restore_bounds(app);

    if let Some(w) = app.get_webview_window(MAIN) {
        let handle = app.clone();
        let window = w.clone();
        w.on_window_event(move |event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                save_bounds(&handle);
                if !QUITTING.load(Ordering::SeqCst) && tray::keeps_running(&handle) {
                    api.prevent_close();
                    let _ = window.hide();
                    tray::refresh(&handle);
                } else {
                    shutdown(&handle);
                }
            }
            WindowEvent::Focused(_) => tray::refresh(&handle),
            _ => {}
        });
    }

    // mumble-neo:// links: the bundle registers the scheme on macOS and in the
    // installers; an AppImage, a zip or a dev build registers it here.
    #[cfg(any(target_os = "linux", windows))]
    if let Err(err) = app.deep_link().register_all() {
        eprintln!("mumble-neo: cannot register mumble-neo:// links: {err}");
    }
    let handle = app.clone();
    app.deep_link().on_open_url(move |event| {
        let Some(url) = event.urls().into_iter().find(|u| u.scheme() == crate::address::SCHEME) else {
            return;
        };
        crate::launch::link_seen();
        // Outside the event loop's handler: the trust question may ask (launch.rs).
        let handle2 = handle.clone();
        crate::launch::later(&handle, std::time::Duration::ZERO, move || {
            if let Err(text) = crate::open_server(&handle2, url.as_str()) {
                crate::show_picker(&handle2, Some(Notice { kind: "error", text }));
            }
            show_window(&handle2);
        });
    });
}

/// A server was chosen and is about to load: `origin` is https://host[:port].
pub fn on_server_chosen<R: Runtime>(app: &AppHandle<R>, origin: &str) {
    leave_server(app);
    grant(app, origin);
    set_cookie(app, origin);
    let address = origin.strip_prefix("https://").unwrap_or(origin);
    tray::set_server(app, Some(address));
    crate::menu::set_server_open(app, true);
    // The key the page last set, until it sets its own.
    if let Some(key) = app.state::<AppState>().store.get().ptt_key {
        let r = app.state::<Ptt>().set(app, Some(&key), emit_ptt);
        if !r.ok {
            eprintln!("mumble-neo: the saved push-to-talk key {key:?}: {}", r.error.unwrap_or_default());
        }
    }
}

/// The picker is showing again; no server is chosen.
pub fn on_picker<R: Runtime>(app: &AppHandle<R>) {
    leave_server(app);
    tray::set_server(app, None);
    crate::menu::set_server_open(app, false);
}

/// What a server's page set up ends with it (Electron's leaveServer).
fn leave_server<R: Runtime>(app: &AppHandle<R>) {
    if let Some(ptt) = app.try_state::<Ptt>() {
        ptt.set(app, None, emit_ptt);
    }
    if let Some(b) = app.try_state::<BridgeState>() {
        b.channel.lock().unwrap().take();
    }
    tray::set_badge(app, 0);
    delete_cookie(app);
}

fn grant<R: Runtime>(app: &AppHandle<R>, origin: &str) {
    let b = app.state::<BridgeState>();
    let mut granted = b.granted.lock().unwrap();
    if granted.contains(origin) {
        return;
    }
    let Some(url) = capability_url(origin) else {
        eprintln!("mumble-neo: cannot grant the bridge to {origin}");
        return;
    };
    let capability = CapabilityBuilder::new(format!("neo-server-{}", granted.len()))
        .remote(url)
        .local(false)
        .window(MAIN)
        .permission(format!("{PLUGIN}:default"));
    match app.add_capability(capability) {
        Ok(()) => {
            granted.insert(origin.to_owned());
        }
        Err(err) => eprintln!("mumble-neo: cannot grant the bridge to {origin}: {err}"),
    }
}

fn bridge_cookie(origin: &str) -> Option<Cookie<'static>> {
    let host = Url::parse(origin).ok()?.host_str()?.trim_matches(['[', ']']).to_owned();
    Some(
        Cookie::build((cookie_name(), encode(origin)))
            .domain(host)
            .path("/")
            .secure(true)
            .same_site(tauri::webview::cookie::SameSite::Strict)
            .build(),
    )
}

fn set_cookie<R: Runtime>(app: &AppHandle<R>, origin: &str) {
    let (Some(w), Some(cookie)) = (app.get_webview_window(MAIN), bridge_cookie(origin)) else { return };
    match write_cookie(&w, cookie, false) {
        Ok(()) => *app.state::<BridgeState>().cookie_origin.lock().unwrap() = Some(origin.to_owned()),
        Err(err) => eprintln!("mumble-neo: cannot set the bridge cookie: {err}"),
    }
}

fn delete_cookie<R: Runtime>(app: &AppHandle<R>) {
    let Some(b) = app.try_state::<BridgeState>() else { return };
    let Some(origin) = b.cookie_origin.lock().unwrap().take() else { return };
    if let (Some(w), Some(cookie)) = (app.get_webview_window(MAIN), bridge_cookie(&origin)) {
        let _ = write_cookie(&w, cookie, true);
    }
}

/// On macOS, straight to WKHTTPCookieStore without waiting (cookie_macos.rs: Tauri's
/// set_cookie runs a nested run loop, which deadlocks on an Apple event). The
/// with_webview message is queued ahead of the navigation that follows, like
/// set_cookie's.
#[cfg(target_os = "macos")]
fn write_cookie<R: Runtime>(w: &tauri::WebviewWindow<R>, cookie: Cookie<'static>, delete: bool) -> tauri::Result<()> {
    let (name, value) = (cookie.name().to_owned(), cookie.value().to_owned());
    let host = cookie.domain().unwrap_or_default().to_owned();
    w.with_webview(move |pv| unsafe { crate::cookie_macos::apply(pv.inner(), &name, &value, &host, delete) })
}

#[cfg(not(target_os = "macos"))]
fn write_cookie<R: Runtime>(w: &tauri::WebviewWindow<R>, cookie: Cookie<'static>, delete: bool) -> tauri::Result<()> {
    if delete { w.delete_cookie(cookie) } else { w.set_cookie(cookie) }
}

/// Percent-encodes everything but letters and digits (decodeURIComponent reads it).
fn encode(s: &str) -> String {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

// --- the window ----------------------------------------------------------------------

pub fn show_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    tray::refresh(app);
}

pub fn hide_window<R: Runtime>(app: &AppHandle<R>) {
    save_bounds(app);
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.hide();
    }
    tray::refresh(app);
}

/// Really quits (menu Quit, tray Quit).
pub fn quit<R: Runtime>(app: &AppHandle<R>) {
    QUITTING.store(true, Ordering::SeqCst);
    save_bounds(app);
    shutdown(app);
    app.exit(0);
}

fn shutdown<R: Runtime>(app: &AppHandle<R>) {
    if let Some(ptt) = app.try_state::<Ptt>() {
        ptt.set(app, None, emit_ptt);
    }
    tray::destroy(app);
}

/// Whether a window at `b` would show at least 100×50 of itself on one of `screens`
/// (x, y, width, height, all logical).
pub fn on_screen(b: &Bounds, screens: &[(f64, f64, f64, f64)]) -> bool {
    b.width >= 100.0
        && b.height >= 100.0
        && screens.iter().any(|&(x, y, w, h)| {
            let dx = (b.x + b.width).min(x + w) - b.x.max(x);
            let dy = (b.y + b.height).min(y + h) - b.y.max(y);
            dx >= 100.0 && dy >= 50.0
        })
}

fn restore_bounds<R: Runtime>(app: &AppHandle<R>) {
    let Some(b) = app.state::<AppState>().store.get().bounds else { return };
    let Some(w) = app.get_webview_window(MAIN) else { return };
    let screens: Vec<_> = w
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let s = m.scale_factor();
            let p = m.position().to_logical::<f64>(s);
            let z = m.size().to_logical::<f64>(s);
            (p.x, p.y, z.width, z.height)
        })
        .collect();
    if !on_screen(&b, &screens) {
        return;
    }
    let _ = w.set_size(LogicalSize::new(b.width, b.height));
    let _ = w.set_position(LogicalPosition::new(b.x, b.y));
    if b.maximized {
        let _ = w.maximize();
    }
}

fn save_bounds<R: Runtime>(app: &AppHandle<R>) {
    let Some(w) = app.get_webview_window(MAIN) else { return };
    if !w.is_visible().unwrap_or(false) || w.is_minimized().unwrap_or(false) {
        return;
    }
    let maximized = w.is_maximized().unwrap_or(false);
    let (Ok(scale), Ok(pos), Ok(size)) = (w.scale_factor(), w.outer_position(), w.inner_size()) else { return };
    let pos = pos.to_logical::<f64>(scale);
    let size = size.to_logical::<f64>(scale);
    let now = Bounds { x: pos.x, y: pos.y, width: size.width, height: size.height, maximized };
    app.state::<AppState>().store.update(|c| c.bounds = Some(next_bounds(c.bounds.take(), now)));
}

/// The bounds to keep: the window's frame, except that a maximized (zoomed) window
/// keeps the frame it had before, when there is one, to go back to on unzoom.
/// (A window the screen is too small for comes up zoomed, with no frame before.)
pub fn next_bounds(previous: Option<Bounds>, now: Bounds) -> Bounds {
    match previous {
        Some(prev) if now.maximized => Bounds { maximized: true, ..prev },
        _ => now,
    }
}

// --- the page side ---------------------------------------------------------------------

/// JavaScript run in every page before its own scripts. It exposes
/// window.neoDesktop on the chosen server's origin only (see the module docs).
pub fn init_script() -> String {
    let platform = if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(windows) {
        "win32"
    } else {
        "linux"
    };
    BRIDGE_JS
        .replace("__NAME__", &serde_json::to_string(&cookie_name()).unwrap())
        .replace("__VERSION__", &serde_json::to_string(env!("CARGO_PKG_VERSION")).unwrap())
        .replace("__PLATFORM__", &serde_json::to_string(platform).unwrap())
        .replace("__PLUGIN__", &serde_json::to_string(PLUGIN).unwrap())
}

const BRIDGE_JS: &str = r#"
(() => {
  if (location.protocol !== 'https:' || window.top !== window) return
  const name = __NAME__ + '='
  const entry = document.cookie.split(';').map((c) => c.trim()).find((c) => c.startsWith(name))
  if (!entry) return
  let origin = ''
  try { origin = decodeURIComponent(entry.slice(name.length)) } catch { return }
  if (origin !== location.origin) return
  const internals = window.__TAURI_INTERNALS__
  if (!internals || typeof internals.invoke !== 'function') return

  const invoke = (cmd, args) => internals.invoke('plugin:' + __PLUGIN__ + '|' + cmd, args)
  const listeners = new Set()
  const id = internals.transformCallback((m) => {
    const down = Boolean(m && m.message)
    for (const cb of [...listeners]) {
      try { cb(down) } catch (e) { console.error(e) }
    }
  })
  invoke('subscribe', { onEvent: '__CHANNEL__:' + id }).catch(() => undefined)

  const bridge = Object.freeze({
    version: __VERSION__,
    platform: __PLATFORM__,
    onPushToTalk(cb) {
      if (typeof cb !== 'function') throw new TypeError('onPushToTalk takes a function')
      const own = (down) => cb(down)
      listeners.add(own)
      return () => { listeners.delete(own) }
    },
    setPushToTalkKey(accelerator) {
      if (accelerator !== null && typeof accelerator !== 'string') {
        return Promise.resolve({ ok: false, error: 'the key must be a string or null' })
      }
      return invoke('set_ptt_key', { accelerator })
    },
    setBadge(count) {
      invoke('set_badge', { count: Number(count) || 0 }).catch(() => undefined)
    },
    setStatus(s) {
      invoke('set_status', {
        status: {
          connected: Boolean(s && s.connected),
          muted: Boolean(s && s.muted),
          deafened: Boolean(s && s.deafened),
          talking: Boolean(s && s.talking),
        },
      }).catch(() => undefined)
    },
    switchServer() {
      invoke('switch_server').catch(() => undefined)
    },
  })
  Object.defineProperty(window, 'neoDesktop', { value: bridge, enumerable: true })
})();
"#;

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn only_the_chosen_origin_is_the_server() {
        let o = "https://voice.example.com:8443";
        assert!(same_origin(&u("https://voice.example.com:8443/"), o));
        assert!(same_origin(&u("https://VOICE.example.com:8443/x?y#z"), o));
        assert!(!same_origin(&u("https://voice.example.com:8444/"), o));
        assert!(!same_origin(&u("https://voice.example.com/"), o));
        assert!(!same_origin(&u("http://voice.example.com:8443/"), o));
        assert!(!same_origin(&u("https://evil.example.com:8443/"), o));
        assert!(!same_origin(&u("https://voice.example.com.evil.com:8443/"), o));
        assert!(!same_origin(&u("tauri://localhost/picker.html"), o));
        // The default port: origin_of("host") has none, and neither does the URL's origin.
        assert!(same_origin(&u("https://voice.example.com:443/"), "https://voice.example.com"));
        assert!(same_origin(&u("https://[::1]:8443/"), "https://[::1]:8443"));
    }

    #[test]
    fn the_capability_pattern_matches_the_origin_and_nothing_else() {
        let p = RemoteUrlPattern::from_str(&capability_url("https://127.0.0.1:18443").unwrap()).unwrap();
        assert!(p.test(&u("https://127.0.0.1:18443/")));
        assert!(p.test(&u("https://127.0.0.1:18443/a/b?c#d")));
        assert!(!p.test(&u("https://127.0.0.1:18444/")));
        assert!(!p.test(&u("http://127.0.0.1:18443/")));
        let p = RemoteUrlPattern::from_str(&capability_url("https://voice.example.com").unwrap()).unwrap();
        assert!(p.test(&u("https://voice.example.com/")));
        assert!(!p.test(&u("https://voice.example.com:8443/")));
        assert!(!p.test(&u("https://x.voice.example.com/")));
    }

    #[test]
    fn the_cookie_carries_the_origin_for_the_script_to_compare() {
        assert_eq!(encode("https://a.b:1"), "https%3A%2F%2Fa%2Eb%3A1");
        let c = bridge_cookie("https://[::1]:8443").unwrap();
        assert_eq!(c.domain(), Some("::1"));
        assert!(cookie_name().starts_with("neo-desktop-") && cookie_name().len() == 12 + 32);
        let script = init_script();
        assert!(script.contains(&cookie_name()));
        assert!(!script.contains("__NAME__") && !script.contains("__PLATFORM__"));
    }

    #[test]
    fn bounds_must_show_on_a_screen() {
        let screens = [(0.0, 0.0, 1440.0, 900.0)];
        let b = |x, y, width, height| Bounds { x, y, width, height, maximized: false };
        assert!(on_screen(&b(100.0, 100.0, 800.0, 600.0), &screens));
        assert!(!on_screen(&b(5000.0, 100.0, 800.0, 600.0), &screens));
        assert!(!on_screen(&b(1400.0, 100.0, 800.0, 600.0), &screens)); // 40 px showing
        assert!(!on_screen(&b(100.0, 100.0, 50.0, 600.0), &screens));
        assert!(on_screen(&b(-300.0, -20.0, 800.0, 600.0), &screens));
    }

    #[test]
    fn a_zoomed_window_keeps_its_frame_from_before_or_saves_its_own() {
        let b = |x, maximized| Bounds { x, y: 30.0, width: 800.0, height: 600.0, maximized };
        // First quit while zoomed (the default size did not fit the screen): saved anyway.
        let first = next_bounds(None, b(0.0, true));
        assert!(first.maximized && first.x == 0.0);
        // Zoomed after a normal frame: the normal frame stays, marked maximized.
        let kept = next_bounds(Some(b(120.0, false)), b(0.0, true));
        assert!(kept.maximized && kept.x == 120.0);
        // Normal again: the new frame.
        let normal = next_bounds(Some(kept), b(200.0, false));
        assert!(!normal.maximized && normal.x == 200.0);
    }
}
