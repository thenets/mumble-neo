//! Which server opens at launch, and running work on the main thread outside
//! the event loop's handler.
//!
//! A cold launch from a mumble-neo:// link on macOS: the link does not
//! come in the arguments but as an open-URL Apple event ('GURL'), delivered after
//! the app's setup. Setup used to open the last server first; the link then
//! switched servers, and the last one's load, still in flight, reached the
//! navigation wall as a foreign origin and went to the system browser (a Safari
//! tab for the old server). Now:
//!
//!   - on macOS setup opens the last server only after a short wait, and not
//!     at all if a link came meanwhile (`plan`, `open_last`). Setup cannot tell
//!     a link launch from a plain one: the Apple event being handled then
//!     (NSAppleEventManager's currentAppleEvent) is none for both.
//!   - a stale load of a server this run opened before is dropped by the wall
//!     (walls.rs, Nav::Stale), not sent to the system browser, in case a link
//!     arrives later than that.
//!
//! The event loop's handler (tao, macOS) holds a lock while it runs, and an
//! Apple event (open-URL, reopen) delivered by a run loop nested inside it
//! re-enters it and deadlocks on that lock (c21f0ec, the bridge cookie). Setup,
//! an event handler and run_on_main_thread's closures all run inside it. The
//! trust question does not nest a run loop today: rfd shows a dialog with no
//! parent window through CFUserNotificationDisplayAlert, which blocks the main
//! thread without running it, so the launch's open-URL event waits until it is
//! answered (checked in the test VM). An NSAlert (runModal) would nest one. So
//! the opening of a server, which may ask, and the answers to the web view's
//! certificate challenges run from the main dispatch queue (`later`), outside
//! the handler, where an Apple event during a modal loop is handled normally.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Runtime};

/// How long the last server waits for a launch's link on macOS (the picker
/// shows meanwhile). The open-URL event comes within milliseconds of setup; a
/// later link still wins, and the wall drops the last server's stale load.
pub const LINK_WAIT: Duration = Duration::from_millis(400);

/// What setup opens.
#[derive(Debug, PartialEq, Eq)]
pub enum Start {
    /// Nothing: the picker (already in the window) stays, or a link is coming.
    Nothing,
    /// This server, now.
    Now(String),
    /// The last server, after LINK_WAIT, unless a link came meanwhile.
    Last(String),
}

/// `env`: MUMBLE_NEO_DESKTOP_SERVER; `arg_link`: a mumble-neo:// link in the
/// arguments (Linux, Windows); `last`: the settings' last server;
/// `links_as_events`: a launch's link comes as an event after setup (macOS).
pub fn plan(env: Option<String>, arg_link: Option<String>, last: Option<String>, links_as_events: bool) -> Start {
    START.get_or_init(Instant::now);
    if let Some(server) = env.filter(|s| !s.is_empty()).or(arg_link) {
        return Start::Now(server);
    }
    match last {
        Some(last) if links_as_events => Start::Last(last),
        Some(last) => Start::Now(last),
        None => Start::Nothing,
    }
}

static START: OnceLock<Instant> = OnceLock::new();

static LINK_SEEN: AtomicBool = AtomicBool::new(false);

/// A mumble-neo:// link came (the deep-link plugin's event).
pub fn link_seen() {
    if !LINK_SEEN.swap(true, Ordering::SeqCst)
        && let Some(start) = START.get()
    {
        eprintln!("mumble-neo: launch first link {} ms after setup", start.elapsed().as_millis());
    }
}

/// Whether the deferred last server should still open: no link came, and
/// nothing else was opened or chosen meanwhile.
pub fn open_last(link_seen: bool, chosen: Option<&str>) -> bool {
    !link_seen && chosen.is_none()
}

pub fn was_link_seen() -> bool {
    LINK_SEEN.load(Ordering::SeqCst)
}

/// Runs `f` on the main thread after `delay`, outside the event loop's handler
/// (macOS: the main dispatch queue; elsewhere run_on_main_thread).
pub fn later<R: Runtime>(app: &AppHandle<R>, delay: Duration, f: impl FnOnce() + Send + 'static) {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        macos::after(delay, Box::new(f));
    }
    #[cfg(not(target_os = "macos"))]
    {
        if delay.is_zero() {
            let _ = app.run_on_main_thread(f);
        } else {
            let app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(delay);
                let _ = app.run_on_main_thread(f);
            });
        }
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::c_void;
    use std::time::Duration;

    type Work = Box<dyn FnOnce() + Send>;

    #[repr(C)]
    struct DispatchQueue {
        _private: [u8; 0],
    }

    const DISPATCH_TIME_NOW: u64 = 0;

    unsafe extern "C" {
        // dispatch_get_main_queue() is a macro for &_dispatch_main_q.
        static _dispatch_main_q: DispatchQueue;
        fn dispatch_time(when: u64, delta: i64) -> u64;
        fn dispatch_after_f(
            when: u64,
            queue: *const DispatchQueue,
            context: *mut c_void,
            work: extern "C" fn(*mut c_void),
        );
    }

    extern "C" fn run(context: *mut c_void) {
        let work: Box<Work> = unsafe { Box::from_raw(context.cast()) };
        work();
    }

    pub fn after(delay: Duration, work: Work) {
        let context = Box::into_raw(Box::new(work)).cast::<c_void>();
        let nanos = i64::try_from(delay.as_nanos()).unwrap_or(i64::MAX);
        unsafe {
            let when = dispatch_time(DISPATCH_TIME_NOW, nanos);
            dispatch_after_f(when, &raw const _dispatch_main_q, context, run);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(x: &str) -> Option<String> {
        Some(x.to_owned())
    }

    #[test]
    fn on_macos_the_last_server_waits_for_a_launch_link() {
        assert_eq!(plan(None, None, s("old:1"), true), Start::Last("old:1".into()));
        assert_eq!(plan(None, None, None, true), Start::Nothing);
    }

    #[test]
    fn the_variable_and_a_link_in_the_arguments_open_at_once() {
        assert_eq!(plan(s("env:1"), s("link:2"), s("old:1"), true), Start::Now("env:1".into()));
        assert_eq!(plan(s(""), s("link:2"), s("old:1"), false), Start::Now("link:2".into()));
        assert_eq!(plan(None, None, s("old:1"), false), Start::Now("old:1".into()));
    }

    #[test]
    fn the_deferred_last_server_yields_to_a_link_or_a_choice() {
        assert!(open_last(false, None));
        assert!(!open_last(true, None), "a link came, even one that failed to open");
        assert!(!open_last(false, Some("link:2")));
    }
}
