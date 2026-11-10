//! The tray icon and the unread badge (desktop/src/tray.ts).
//!
//! The tray shows the session's state (window.neoDesktop.setStatus): a dot on the
//! icon for talking (green), muted (amber), deafened (red), and a grey icon while
//! not connected; the tooltip says the same in words. Its menu: show / hide the
//! window, the state, "Keep running in the tray when closed", Quit.
//!
//! The badge (setBadge) is the dock count on macOS and the launcher count on Linux
//! desktops with the Unity launcher API; on Windows, an overlay icon on the taskbar.

use std::sync::Mutex;

use serde::Deserialize;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Runtime};

use crate::AppState;

/// What the page reports (bridge.d.ts NeoDesktopStatus). Missing fields read as false.
#[derive(Debug, Clone, Copy, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct Status {
    pub connected: bool,
    pub muted: bool,
    pub deafened: bool,
    pub talking: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Offline,
    Idle,
    Talking,
    Muted,
    Deafened,
}

impl State {
    pub fn of(status: Option<&Status>) -> Self {
        match status {
            Some(s) if s.connected => {
                if s.deafened {
                    State::Deafened
                } else if s.muted {
                    State::Muted
                } else if s.talking {
                    State::Talking
                } else {
                    State::Idle
                }
            }
            _ => State::Offline,
        }
    }

    pub fn words(self) -> &'static str {
        match self {
            State::Offline => "not connected",
            State::Idle => "connected",
            State::Talking => "talking",
            State::Muted => "muted",
            State::Deafened => "deafened",
        }
    }

    /// The tray icon (icons/tray/tray-<state>@2x.png), as PNG bytes.
    pub fn icon(self) -> &'static [u8] {
        match self {
            State::Offline => include_bytes!("../icons/tray/tray-offline@2x.png"),
            State::Idle => include_bytes!("../icons/tray/tray-idle@2x.png"),
            State::Talking => include_bytes!("../icons/tray/tray-talking@2x.png"),
            State::Muted => include_bytes!("../icons/tray/tray-muted@2x.png"),
            State::Deafened => include_bytes!("../icons/tray/tray-deafened@2x.png"),
        }
    }
}

/// The tooltip: "Mumble Neo: muted (voice.example.com:8443)".
pub fn tooltip(state: State, server: Option<&str>) -> String {
    match server {
        Some(s) => format!("Mumble Neo: {} ({s})", state.words()),
        None => format!("Mumble Neo: {}", state.words()),
    }
}

/// A badge count from whatever number the page sent: whole, 0 or more.
pub fn badge_count(raw: f64) -> i64 {
    if raw.is_finite() && raw > 0.0 { raw.floor().min(1e9) as i64 } else { 0 }
}

#[derive(Default)]
struct Inner {
    status: Option<Status>,
    server: Option<String>,
    shown: Option<State>,
}

/// The tray, managed as app state. Absent when the desktop has no tray.
pub struct Tray<R: Runtime> {
    icon: Mutex<Option<TrayIcon<R>>>,
    inner: Mutex<Inner>,
}

const TOGGLE: &str = "tray-toggle";
const KEEP: &str = "tray-keep";
const QUIT: &str = "tray-quit";

pub fn install<R: Runtime>(app: &AppHandle<R>) {
    let built = TrayIconBuilder::with_id("main")
        .icon(Image::from_bytes(State::Offline.icon()).expect("a bundled PNG"))
        .tooltip(tooltip(State::Offline, None))
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_window(tray.app_handle());
            }
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            TOGGLE => toggle_window(app),
            KEEP => {
                let state = app.state::<AppState>();
                state.store.update(|c| c.close_to_tray = !c.close_to_tray);
                refresh(app);
            }
            QUIT => crate::bridge::quit(app),
            _ => {}
        })
        .build(app);
    let icon = match built {
        Ok(icon) => Some(icon),
        Err(err) => {
            // No tray on this desktop (no StatusNotifier host): the app works without it.
            eprintln!("mumble-neo: no tray icon: {err}");
            None
        }
    };
    app.manage(Tray {
        icon: Mutex::new(icon),
        inner: Mutex::new(Inner::default()),
    });
    refresh(app);
}

pub fn toggle_window<R: Runtime>(app: &AppHandle<R>) {
    let Some(w) = app.get_webview_window(crate::MAIN) else { return };
    if w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) {
        crate::bridge::hide_window(app);
    } else {
        crate::bridge::show_window(app);
    }
}

/// The server shown in the tooltip; None also forgets the status.
pub fn set_server<R: Runtime>(app: &AppHandle<R>, server: Option<&str>) {
    if let Some(t) = app.try_state::<Tray<R>>() {
        let mut i = t.inner.lock().unwrap();
        i.server = server.map(str::to_owned);
        i.status = None;
    }
    refresh(app);
}

pub fn set_status<R: Runtime>(app: &AppHandle<R>, status: Status) {
    if let Some(t) = app.try_state::<Tray<R>>() {
        t.inner.lock().unwrap().status = Some(status);
    }
    refresh(app);
}

/// Whether closing the window should hide it (there is a tray to bring it back).
pub fn keeps_running<R: Runtime>(app: &AppHandle<R>) -> bool {
    let has_tray = app
        .try_state::<Tray<R>>()
        .is_some_and(|t| t.icon.lock().unwrap().is_some());
    // macOS keeps the dock icon, which brings the window back, even without a tray.
    (has_tray || cfg!(target_os = "macos")) && app.state::<AppState>().store.get().close_to_tray
}

/// Redraws the icon, tooltip and menu from the current state.
pub fn refresh<R: Runtime>(app: &AppHandle<R>) {
    let Some(t) = app.try_state::<Tray<R>>() else { return };
    let (state, server, changed) = {
        let mut i = t.inner.lock().unwrap();
        let state = State::of(i.status.as_ref());
        let changed = i.shown != Some(state);
        i.shown = Some(state);
        (state, i.server.clone(), changed)
    };
    let guard = t.icon.lock().unwrap();
    let Some(icon) = guard.as_ref() else { return };
    if changed && let Ok(image) = Image::from_bytes(state.icon()) {
        let _ = icon.set_icon(Some(image));
    }
    let _ = icon.set_tooltip(Some(tooltip(state, server.as_deref())));
    if let Ok(menu) = build_menu(app, state, server.as_deref()) {
        let _ = icon.set_menu(Some(menu));
    }
}

fn build_menu<R: Runtime>(app: &AppHandle<R>, state: State, server: Option<&str>) -> tauri::Result<Menu<R>> {
    let visible = app
        .get_webview_window(crate::MAIN)
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false);
    let words = state.words();
    let mut label = words[..1].to_uppercase() + &words[1..];
    if let Some(s) = server {
        label.push_str(&format!(" ({s})"));
    }
    let keep = app.state::<AppState>().store.get().close_to_tray;
    Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, TOGGLE, if visible { "Hide Mumble Neo" } else { "Show Mumble Neo" }, true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "tray-state", label, false, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &CheckMenuItem::with_id(app, KEEP, "Keep running in the tray when closed", true, keep, None::<&str>)?,
            &MenuItem::with_id(app, QUIT, "Quit", true, None::<&str>)?,
        ],
    )
}

pub fn destroy<R: Runtime>(app: &AppHandle<R>) {
    if let Some(t) = app.try_state::<Tray<R>>() {
        t.icon.lock().unwrap().take();
    }
}

/// The unread count on the dock / launcher (overlay icon on Windows); 0 clears it.
pub fn set_badge<R: Runtime>(app: &AppHandle<R>, count: i64) {
    let Some(w) = app.get_webview_window(crate::MAIN) else { return };
    #[cfg(windows)]
    {
        let image = match count {
            0 => None,
            1 => Some(&include_bytes!("../icons/tray/badge-1.png")[..]),
            2 => Some(&include_bytes!("../icons/tray/badge-2.png")[..]),
            3 => Some(&include_bytes!("../icons/tray/badge-3.png")[..]),
            4 => Some(&include_bytes!("../icons/tray/badge-4.png")[..]),
            5 => Some(&include_bytes!("../icons/tray/badge-5.png")[..]),
            6 => Some(&include_bytes!("../icons/tray/badge-6.png")[..]),
            7 => Some(&include_bytes!("../icons/tray/badge-7.png")[..]),
            8 => Some(&include_bytes!("../icons/tray/badge-8.png")[..]),
            9 => Some(&include_bytes!("../icons/tray/badge-9.png")[..]),
            _ => Some(&include_bytes!("../icons/tray/badge-9plus.png")[..]),
        };
        let _ = w.set_overlay_icon(image.and_then(|b| Image::from_bytes(b).ok()));
    }
    #[cfg(not(windows))]
    {
        let _ = w.set_badge_count(if count > 0 { Some(count) } else { None });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn st(connected: bool, muted: bool, deafened: bool, talking: bool) -> Status {
        Status { connected, muted, deafened, talking }
    }

    #[test]
    fn the_icon_follows_the_status_with_deafened_over_muted_over_talking() {
        assert_eq!(State::of(None), State::Offline);
        assert_eq!(State::of(Some(&st(false, true, true, true))), State::Offline);
        assert_eq!(State::of(Some(&st(true, false, false, false))), State::Idle);
        assert_eq!(State::of(Some(&st(true, false, false, true))), State::Talking);
        assert_eq!(State::of(Some(&st(true, true, false, true))), State::Muted);
        assert_eq!(State::of(Some(&st(true, true, true, true))), State::Deafened);
        for s in [State::Offline, State::Idle, State::Talking, State::Muted, State::Deafened] {
            assert!(Image::from_bytes(s.icon()).is_ok());
        }
    }

    #[test]
    fn the_tooltip_names_the_state_and_server() {
        assert_eq!(tooltip(State::Muted, Some("a:1")), "Mumble Neo: muted (a:1)");
        assert_eq!(tooltip(State::Offline, None), "Mumble Neo: not connected");
    }

    #[test]
    fn badge_counts_are_whole_and_never_negative() {
        assert_eq!(badge_count(3.7), 3);
        assert_eq!(badge_count(-2.0), 0);
        assert_eq!(badge_count(f64::NAN), 0);
        assert_eq!(badge_count(f64::INFINITY), 0);
        assert_eq!(badge_count(0.0), 0);
    }

    #[test]
    fn a_partial_status_reads_missing_fields_as_false() {
        let s: Status = serde_json::from_str(r#"{"connected":true,"muted":1}"#).unwrap_or_default();
        assert_eq!(s, Status::default());
        let s: Status = serde_json::from_str(r#"{"connected":true}"#).unwrap();
        assert_eq!(State::of(Some(&s)), State::Idle);
    }
}
