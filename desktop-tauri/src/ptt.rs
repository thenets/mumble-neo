//! Global push-to-talk, with tauri-plugin-global-shortcut.
//!
//! The plugin reports both edges on every desktop it runs on (Carbon hot keys on
//! macOS, XGrabKey on X11, RegisterHotKey plus a key-state poll for the release on
//! Windows), so the key works in hold mode: down while held, up on release. It
//! sees no keys under a pure Wayland session (X11 only).
//!
//! The page sends accelerators in Electron's syntax ("F8", "CommandOrControl+Shift+T", as
//! web/src/desktop/accelerator.ts records them); `parse` turns one into the
//! plugin's Shortcut.

use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Runtime};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

/// What setPushToTalkKey answers (bridge.d.ts NeoDesktopPushToTalkResult).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PttResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl PttResult {
    fn off() -> Self {
        Self { ok: true, mode: None, error: None }
    }
    fn hold() -> Self {
        Self { ok: true, mode: Some("hold"), error: None }
    }
    fn failed(error: String) -> Self {
        Self { ok: false, mode: None, error: Some(error) }
    }
}

#[derive(Default)]
struct Current {
    accelerator: Option<String>,
    shortcut: Option<Shortcut>,
    down: bool,
}

/// The registered key, managed as app state.
#[derive(Default)]
pub struct Ptt {
    current: Mutex<Current>,
}

/// The accelerator syntax's modifier names (Electron's), lowercased.
fn modifier(part: &str, mac: bool) -> Option<Modifiers> {
    Some(match part {
        "commandorcontrol" | "cmdorctrl" | "commandorctrl" | "cmdorcontrol" => {
            if mac {
                Modifiers::SUPER
            } else {
                Modifiers::CONTROL
            }
        }
        "command" | "cmd" | "super" | "meta" => Modifiers::SUPER,
        "control" | "ctrl" => Modifiers::CONTROL,
        "alt" | "option" | "altgr" => Modifiers::ALT,
        "shift" => Modifiers::SHIFT,
        _ => return None,
    })
}

/// An accelerator key name (Electron's syntax, case-insensitive) as a key code, plus any modifier it
/// implies ("Plus" is Shift and "=").
fn key(name: &str) -> Option<(Code, Modifiers)> {
    use Code::*;
    let lower = name.to_ascii_lowercase();
    let none = Modifiers::empty();
    let letter = |c: char| -> Option<Code> {
        Some(match c {
            'a' => KeyA, 'b' => KeyB, 'c' => KeyC, 'd' => KeyD, 'e' => KeyE, 'f' => KeyF,
            'g' => KeyG, 'h' => KeyH, 'i' => KeyI, 'j' => KeyJ, 'k' => KeyK, 'l' => KeyL,
            'm' => KeyM, 'n' => KeyN, 'o' => KeyO, 'p' => KeyP, 'q' => KeyQ, 'r' => KeyR,
            's' => KeyS, 't' => KeyT, 'u' => KeyU, 'v' => KeyV, 'w' => KeyW, 'x' => KeyX,
            'y' => KeyY, 'z' => KeyZ,
            '0' => Digit0, '1' => Digit1, '2' => Digit2, '3' => Digit3, '4' => Digit4,
            '5' => Digit5, '6' => Digit6, '7' => Digit7, '8' => Digit8, '9' => Digit9,
            '-' => Minus, '=' => Equal, '[' => BracketLeft, ']' => BracketRight,
            '\\' => Backslash, ';' => Semicolon, '\'' => Quote, ',' => Comma,
            '.' => Period, '/' => Slash, '`' => Backquote,
            _ => return None,
        })
    };
    let mut chars = lower.chars();
    if let (Some(c), None) = (chars.next(), chars.next()) {
        return letter(c).map(|code| (code, none));
    }
    const F: [Code; 24] = [
        F1, F2, F3, F4, F5, F6, F7, F8, F9, F10, F11, F12, F13, F14, F15, F16, F17, F18, F19,
        F20, F21, F22, F23, F24,
    ];
    if let Some(n) = lower.strip_prefix('f').and_then(|n| n.parse::<usize>().ok())
        && (1..=24).contains(&n)
        && !lower[1..].starts_with('0')
    {
        return Some((F[n - 1], none));
    }
    const NUM: [Code; 10] = [
        Numpad0, Numpad1, Numpad2, Numpad3, Numpad4, Numpad5, Numpad6, Numpad7, Numpad8, Numpad9,
    ];
    if let Some(n) = lower.strip_prefix("num").and_then(|n| n.parse::<usize>().ok())
        && lower.len() == 4
    {
        return Some((NUM[n], none));
    }
    let code = match lower.as_str() {
        "plus" => return Some((Equal, Modifiers::SHIFT)),
        "space" => Space,
        "tab" => Tab,
        "capslock" => CapsLock,
        "numlock" => NumLock,
        "scrolllock" => ScrollLock,
        "backspace" => Backspace,
        "delete" => Delete,
        "insert" => Insert,
        "return" | "enter" => Enter,
        "up" => ArrowUp,
        "down" => ArrowDown,
        "left" => ArrowLeft,
        "right" => ArrowRight,
        "home" => Home,
        "end" => End,
        "pageup" => PageUp,
        "pagedown" => PageDown,
        "escape" | "esc" => Escape,
        "printscreen" => PrintScreen,
        "numdec" => NumpadDecimal,
        "numadd" => NumpadAdd,
        "numsub" => NumpadSubtract,
        "nummult" => NumpadMultiply,
        "numdiv" => NumpadDivide,
        "volumeup" => AudioVolumeUp,
        "volumedown" => AudioVolumeDown,
        "volumemute" => AudioVolumeMute,
        "medianexttrack" => MediaTrackNext,
        "mediaprevioustrack" => MediaTrackPrevious,
        "mediastop" => MediaStop,
        "mediaplaypause" => MediaPlayPause,
        _ => return None,
    };
    Some((code, none))
}

/// An accelerator (Electron's syntax) as the plugin's Shortcut: modifiers, then exactly one
/// key. `mac` decides what CommandOrControl means.
pub fn parse(accelerator: &str, mac: bool) -> Result<Shortcut, String> {
    let bad = || format!("\"{accelerator}\" is not a key the app understands");
    let parts: Vec<&str> = accelerator.split('+').map(str::trim).collect();
    let (last, mods) = parts.split_last().ok_or_else(bad)?;
    let mut modifiers = Modifiers::empty();
    for part in mods {
        modifiers |= modifier(&part.to_ascii_lowercase(), mac).ok_or_else(bad)?;
    }
    let (code, implied) = key(last).ok_or_else(bad)?;
    Ok(Shortcut::new(Some(modifiers | implied), code))
}

impl Ptt {
    /// Turns the key off: unregisters it and ends a press in progress.
    fn clear<R: Runtime>(&self, app: &AppHandle<R>, emit: &dyn Fn(bool)) {
        let (shortcut, was_down) = {
            let mut c = self.current.lock().unwrap();
            let s = c.shortcut.take();
            c.accelerator = None;
            (s, std::mem::take(&mut c.down))
        };
        if let Some(s) = shortcut {
            let _ = app.global_shortcut().unregister(s);
        }
        if was_down {
            emit(false);
        }
    }

    /// The bridge's setPushToTalkKey. `emit` delivers a press or a release to the page.
    pub fn set<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        accelerator: Option<&str>,
        emit: impl Fn(&AppHandle<R>, bool) + Send + Sync + Clone + 'static,
    ) -> PttResult {
        let handle = app.clone();
        let e = emit.clone();
        self.clear(app, &move |down| e(&handle, down));
        let Some(acc) = accelerator.map(str::trim).filter(|a| !a.is_empty()) else {
            return PttResult::off();
        };
        let shortcut = match parse(acc, cfg!(target_os = "macos")) {
            Ok(s) => s,
            Err(error) => return PttResult::failed(error),
        };
        let registered = app.global_shortcut().on_shortcut(shortcut, move |app, _, event| {
            let ptt = tauri::Manager::state::<Ptt>(app);
            let mut c = ptt.current.lock().unwrap();
            if c.shortcut != Some(shortcut) {
                return;
            }
            let down = event.state == ShortcutState::Pressed;
            if c.down == down {
                return; // a key repeat, or a release with no press
            }
            c.down = down;
            drop(c);
            emit(app, down);
        });
        if let Err(err) = registered {
            eprintln!("mumble-neo: push-to-talk {acc:?}: {err}");
            return PttResult::failed(format!(
                "\"{acc}\" could not be registered: another application may already use it"
            ));
        }
        let mut c = self.current.lock().unwrap();
        c.accelerator = Some(acc.to_owned());
        c.shortcut = Some(shortcut);
        PttResult::hold()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(m: Modifiers, c: Code) -> Shortcut {
        Shortcut::new(Some(m), c)
    }

    #[test]
    fn translates_the_keys_the_web_client_records() {
        let none = Modifiers::empty();
        assert_eq!(parse("F8", false), Ok(s(none, Code::F8)));
        assert_eq!(parse("F24", true), Ok(s(none, Code::F24)));
        assert_eq!(parse("Control+Shift+Space", false), Ok(s(Modifiers::CONTROL | Modifiers::SHIFT, Code::Space)));
        assert_eq!(parse("Command+F5", true), Ok(s(Modifiers::SUPER, Code::F5)));
        assert_eq!(parse("Super+A", false), Ok(s(Modifiers::SUPER, Code::KeyA)));
        assert_eq!(parse("Alt+num5", false), Ok(s(Modifiers::ALT, Code::Numpad5)));
        assert_eq!(parse("numadd", false), Ok(s(none, Code::NumpadAdd)));
        assert_eq!(parse("Control+`", false), Ok(s(Modifiers::CONTROL, Code::Backquote)));
        assert_eq!(parse("Control+\\", false), Ok(s(Modifiers::CONTROL, Code::Backslash)));
        assert_eq!(parse("Shift+Up", false), Ok(s(Modifiers::SHIFT, Code::ArrowUp)));
        assert_eq!(parse("Capslock", false), Ok(s(none, Code::CapsLock)));
        assert_eq!(parse("MediaNextTrack", false), Ok(s(none, Code::MediaTrackNext)));
        assert_eq!(parse("VolumeMute", false), Ok(s(none, Code::AudioVolumeMute)));
        assert_eq!(parse("Return", false), Ok(s(none, Code::Enter)));
        assert_eq!(parse("Control+Plus", false), Ok(s(Modifiers::CONTROL | Modifiers::SHIFT, Code::Equal)));
        assert_eq!(parse("option+meta+7", true), Ok(s(Modifiers::ALT | Modifiers::SUPER, Code::Digit7)));
    }

    #[test]
    fn command_or_control_follows_the_platform() {
        assert_eq!(parse("CommandOrControl+Shift+T", true), Ok(s(Modifiers::SUPER | Modifiers::SHIFT, Code::KeyT)));
        assert_eq!(parse("CmdOrCtrl+Shift+T", false), Ok(s(Modifiers::CONTROL | Modifiers::SHIFT, Code::KeyT)));
    }

    #[test]
    fn refuses_what_is_not_one_key() {
        for bad in ["", "Shift", "Control+", "A+B", "F0", "F25", "F08", "Hyper+A", "num10", "Control+Shift"] {
            assert!(parse(bad, false).is_err(), "{bad:?} should be refused");
        }
        assert_eq!(parse("Foo", false).unwrap_err(), "\"Foo\" is not a key the app understands");
    }
}
