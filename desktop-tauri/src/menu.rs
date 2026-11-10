//! The app menu (desktop/src/main.ts buildMenu): Switch Server and Quit (under the
//! app's name on macOS, File elsewhere), the standard Edit menu so copy and paste
//! work in the page, View and Window.

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, Runtime};

const SWITCH: &str = "app-switch-server";
const QUIT: &str = "app-quit";
const RELOAD: &str = "app-reload";

/// The Switch Server item, kept to enable it only while a server is open.
pub struct AppMenu<R: Runtime> {
    switch: MenuItem<R>,
}

pub fn install<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let switch = MenuItem::with_id(app, SWITCH, "Switch Server…", false, Some("CmdOrCtrl+Shift+S"))?;
    let quit_label = if cfg!(target_os = "macos") { "Quit Mumble Neo" } else { "Quit" };
    let quit = MenuItem::with_id(app, QUIT, quit_label, true, Some("CmdOrCtrl+Q"))?;
    let sep = || PredefinedMenuItem::separator(app);

    let first = if cfg!(target_os = "macos") {
        Submenu::with_items(
            app,
            "Mumble Neo",
            true,
            &[
                &PredefinedMenuItem::about(app, None, None)?,
                &sep()?,
                &switch,
                &sep()?,
                &PredefinedMenuItem::hide(app, None)?,
                &PredefinedMenuItem::hide_others(app, None)?,
                &PredefinedMenuItem::show_all(app, None)?,
                &sep()?,
                &quit,
            ],
        )?
    } else {
        Submenu::with_items(app, "&File", true, &[&switch, &sep()?, &quit])?
    };
    let edit = Submenu::with_items(
        app,
        "&Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &sep()?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        "&View",
        true,
        &[
            &MenuItem::with_id(app, RELOAD, "Reload", true, Some("CmdOrCtrl+R"))?,
            &sep()?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "&Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &sep()?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    let menu = Menu::with_items(app, &[&first, &edit, &view, &window])?;
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| match event.id().as_ref() {
        SWITCH => crate::show_picker(app, None),
        QUIT => crate::bridge::quit(app),
        RELOAD => {
            if let Some(w) = app.get_webview_window(crate::MAIN) {
                let _ = w.reload();
            }
        }
        _ => {}
    });
    app.manage(AppMenu { switch });
    Ok(())
}

/// Switch Server is only there to use while a server is open.
pub fn set_server_open<R: Runtime>(app: &AppHandle<R>, open: bool) {
    if let Some(m) = app.try_state::<AppMenu<R>>() {
        let _ = m.switch.set_enabled(open);
    }
}
