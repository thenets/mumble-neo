//! The walls and trust: trust on first use for a self-signed page certificate
//! (trust.rs, as desktop/src/certs.ts), top-level navigation only within the
//! chosen origin (other web links open in the system browser, window.open
//! opens no window; a load from a server opened earlier in the run is dropped),
//! and permissions only for that origin.
//!
//! How the trust reaches WKWebView (macOS, trust_macos.rs):
//!
//!   - before_open probes the server's certificate from Rust (rustls, with the
//!     platform verifier) and asks before the window navigates; a yes pins it.
//!   - the web view's own TLS goes through the navigation delegate's
//!     didReceiveAuthenticationChallenge, which wry does not implement; we add
//!     it to wry's delegate class at runtime. WebKit sends it the server trust
//!     challenges of the page, its fetches, its workers and its WebSockets
//!     (the wss:// relay), all for the page that owns them.
//!   - microphone and camera: requestMediaCapturePermissionForOrigin, which wry
//!     grants for every origin; ours grants the chosen origin only.
//!
//! What a run on macOS 26 showed (WebKit 605.1.15, a dev server on 127.0.0.1):
//!   - the WebSocket relay (wss://, ?transport=relay) asks the same delegate
//!     on its own TCP connection and connects once it is answered;
//!   - WKWebView follows the server's Alt-Svc and loads the page over HTTP/3,
//!     presenting the rotating QUIC certificate to the delegate: it is
//!     accepted because /api/v1/info, fetched over the pinned certificate,
//!     lists it (trust::vouched), as in certs.ts;
//!   - WebTransport exists and the client connects over it ("quic"); its
//!     serverCertificateHashes are checked by WebKit itself, not the delegate.
//!
//! Gaps: Notification.requestPermission() resolves "denied" (WebKit's answer
//! when the private _webView:requestNotificationPermissionForSecurityOrigin:
//! delegate method is missing), so notifications are off for every origin,
//! not only the others. getDisplayMedia is WebKit's own prompt and has no
//! public delegate hook; it is not walled here, and not tried (it needs a
//! user gesture).

use std::collections::HashSet;

use tauri::webview::{NewWindowFeatures, NewWindowResponse};
use tauri::{AppHandle, Manager, Runtime};
use url::Url;

use crate::trust::{self, Decision};
use crate::{AppState, Notice};

/// Once, at startup, after the main window exists.
pub fn setup<R: Runtime>(app: &AppHandle<R>) {
    trust::install_host(Box::new(AppHost(app.clone())));
    #[cfg(target_os = "macos")]
    if let Some(window) = app.get_webview_window(crate::MAIN) {
        let _ =
            window.with_webview(|webview| unsafe { crate::trust_macos::install(webview.inner()) });
    }
}

/// Before the window loads a server: checks (and pins) its certificate. An Err
/// is shown on the picker instead of opening the server.
pub fn before_open<R: Runtime>(app: &AppHandle<R>, address: &str) -> Result<(), String> {
    let probe = match trust::probe(address) {
        Ok(p) => p,
        Err(err) => {
            // Unreachable now: let the window try. The web view's own check
            // (trust_macos.rs) still applies the policy if it gets through.
            trust::record(&format!("probe-failed address={address} error={err:?}"));
            return Ok(());
        }
    };
    let pinned = app
        .state::<AppState>()
        .store
        .get()
        .pins
        .get(address)
        .cloned();
    let fp = &probe.fingerprint;
    match trust::decide(probe.ca_verified, pinned.as_deref(), fp) {
        Decision::Platform | Decision::Accept => Ok(()),
        // The page certificate is not the QUIC one: no vouching for it here.
        Decision::Vouch { pinned } => {
            trust::warn_refused(address, &pinned, fp);
            Err(trust::refusal_message(address, &pinned, fp))
        }
        Decision::Ask => {
            if trust::ask_and_pin(address, fp, &probe.why) {
                Ok(())
            } else {
                Err(format!(
                    "You did not trust the certificate of {address} ({fp})."
                ))
            }
        }
    }
}

/// What to do with a top-level navigation.
#[derive(Debug, PartialEq, Eq)]
pub enum Nav {
    Allow,
    /// Not in the window; in the system browser.
    External,
    Deny,
    /// A server this run opened before, no longer chosen: a load still in
    /// flight from it. Dropped, not sent to the system browser.
    Stale,
}

/// `opened`: the origins of the servers this run opened (chosen) before.
pub fn navigation(chosen: Option<&str>, opened: &HashSet<String>, url: &Url) -> Nav {
    let origin = url.origin().ascii_serialization();
    if chosen.is_some_and(|chosen| origin == chosen) {
        return Nav::Allow;
    }
    // A server opened before is a load the app started, not a link the user
    // followed: never the system browser (a link from one server's page to
    // another server opened in this run is dropped too).
    if opened.contains(&origin) {
        return Nav::Stale;
    }
    // wry asks for subframes too: an empty frame is harmless.
    if url.scheme() == "about" && matches!(url.path(), "blank" | "srcdoc") {
        return Nav::Allow;
    }
    if matches!(url.scheme(), "http" | "https" | "mailto") {
        return Nav::External;
    }
    Nav::Deny
}

/// Whether the main window may navigate to `url`. `chosen` is the chosen
/// server's origin, if any. Called for every navigation (wry: subframes too).
pub fn allow_navigation<R: Runtime>(app: &AppHandle<R>, chosen: Option<&str>, url: &Url) -> bool {
    let opened = app.state::<AppState>().opened.lock().unwrap().clone();
    match navigation(chosen, &opened, url) {
        Nav::Allow => true,
        Nav::External => {
            trust::record(&format!("navigation-blocked url={url}"));
            open_external(url);
            false
        }
        Nav::Deny => {
            trust::record(&format!("navigation-blocked url={url}"));
            false
        }
        Nav::Stale => {
            trust::record(&format!("navigation-stale url={url}"));
            false
        }
    }
}

/// window.open and target=_blank links: no window; web links in the system browser.
pub fn on_new_window<R: Runtime>(url: Url, _features: NewWindowFeatures) -> NewWindowResponse<R> {
    trust::record(&format!("window-open-blocked url={url}"));
    if matches!(url.scheme(), "http" | "https" | "mailto") {
        open_external(&url);
    }
    NewWindowResponse::Deny
}

fn open_external(url: &Url) {
    // The test mode records it and opens nothing.
    if trust::test_answer().is_some() {
        trust::record(&format!("open-external url={url}"));
        return;
    }
    if let Err(err) = tauri_plugin_opener::open_url(url.as_str(), None::<&str>) {
        eprintln!("mumble-neo: cannot open {url}: {err}");
    }
}

/// Whether a certificate challenge for `host`:`port` (any scheme: https, wss,
/// HTTP/3 on the same port; 0 is the default port) is the chosen server's.
pub fn is_chosen_server(address: &str, host: &str, port: u16) -> bool {
    is_chosen_origin(address, "https", host, port)
}

/// Whether an origin (scheme, host, port; port 0 is the scheme's default, as
/// WebKit's WKSecurityOrigin gives it) is the chosen server's.
pub fn is_chosen_origin(address: &str, scheme: &str, host: &str, port: u16) -> bool {
    let Ok(chosen) = Url::parse(&format!("https://{address}")) else {
        return false;
    };
    let want_port = chosen.port_or_known_default().unwrap_or(443);
    let port = if port == 0 { 443 } else { port };
    scheme == "https"
        && trust::hostname_of(address).as_deref()
            == Some(
                host.trim_start_matches('[')
                    .trim_end_matches(']')
                    .to_ascii_lowercase()
                    .as_str(),
            )
        && port == want_port
}

/// The app as trust.rs sees it.
struct AppHost<R: Runtime>(AppHandle<R>);

impl<R: Runtime> trust::Host for AppHost<R> {
    fn chosen(&self) -> Option<String> {
        self.0.state::<AppState>().chosen.lock().unwrap().clone()
    }

    fn pinned(&self, address: &str) -> Option<String> {
        self.0
            .state::<AppState>()
            .store
            .get()
            .pins
            .get(address)
            .cloned()
    }

    fn pin(&self, address: &str, fp: &str) {
        self.0.state::<AppState>().store.update(|c| {
            c.pins.insert(address.to_owned(), fp.to_owned());
        });
    }

    fn refused(&self, address: &str, message: String) {
        // Only while that server is still the chosen one.
        if self.chosen().as_deref() == Some(address) {
            trust::record(&format!("picker address={address}"));
            crate::show_picker(
                &self.0,
                Some(Notice {
                    kind: "error",
                    text: message,
                }),
            );
        }
    }

    fn run_on_main(&self, f: Box<dyn FnOnce() + Send>) {
        // Outside the event loop's handler: the answer may ask the trust
        // question, whose modal loop must not run inside it (launch.rs).
        crate::launch::later(&self.0, std::time::Duration::ZERO, f);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    fn none() -> HashSet<String> {
        HashSet::new()
    }

    #[test]
    fn a_stale_load_of_a_server_opened_before_is_dropped_not_sent_to_the_browser() {
        // Regression: the last server's load, still in flight when a link chose another.
        let opened: HashSet<String> = ["https://127.0.0.1:18601".to_owned(), "https://127.0.0.1:18602".to_owned()].into();
        let chosen = Some("https://127.0.0.1:18602");
        assert_eq!(navigation(chosen, &opened, &u("https://127.0.0.1:18601/")), Nav::Stale);
        assert_eq!(navigation(chosen, &opened, &u("https://127.0.0.1:18601/x?y")), Nav::Stale);
        // While the picker shows, too.
        assert_eq!(navigation(None, &opened, &u("https://127.0.0.1:18602/")), Nav::Stale);
        // The chosen one still loads, and other links still go to the browser.
        assert_eq!(navigation(chosen, &opened, &u("https://127.0.0.1:18602/")), Nav::Allow);
        assert_eq!(navigation(chosen, &opened, &u("https://example.com/")), Nav::External);
        assert_eq!(navigation(chosen, &opened, &u("http://127.0.0.1:18601/")), Nav::External);
    }

    #[test]
    fn navigation_stays_on_the_chosen_origin() {
        let chosen = Some("https://127.0.0.1:19443");
        assert_eq!(
            navigation(chosen, &none(), &u("https://127.0.0.1:19443/x?y")),
            Nav::Allow
        );
        assert_eq!(
            navigation(chosen, &none(), &u("https://127.0.0.1:19444/")),
            Nav::External
        );
        assert_eq!(
            navigation(chosen, &none(), &u("http://127.0.0.1:19443/")),
            Nav::External
        );
        assert_eq!(
            navigation(chosen, &none(), &u("https://example.com/")),
            Nav::External
        );
        assert_eq!(
            navigation(chosen, &none(), &u("mailto:a@example.com")),
            Nav::External
        );
        assert_eq!(navigation(chosen, &none(), &u("about:blank")), Nav::Allow);
        assert_eq!(navigation(chosen, &none(), &u("file:///etc/passwd")), Nav::Deny);
        assert_eq!(navigation(chosen, &none(), &u("javascript:alert(1)")), Nav::Deny);
        assert_eq!(navigation(chosen, &none(), &u("data:text/html,x")), Nav::Deny);
        assert_eq!(
            navigation(None, &none(), &u("https://127.0.0.1:19443/")),
            Nav::External
        );
        // The default port is dropped by both sides.
        assert_eq!(
            navigation(Some("https://a.example"), &none(), &u("https://A.example:443/")),
            Nav::Allow
        );
    }

    #[test]
    fn certificate_challenges_only_for_the_chosen_servers_host_and_port() {
        // Regression: another server on the same host (the last one, still loading)
        // was judged against the chosen one's pin and refused it.
        assert!(is_chosen_server("127.0.0.1:18602", "127.0.0.1", 18602));
        assert!(!is_chosen_server("127.0.0.1:18602", "127.0.0.1", 18601));
        assert!(!is_chosen_server("127.0.0.1:18602", "localhost", 18602));
        assert!(is_chosen_server("voice.example.com", "voice.example.com", 443));
        assert!(is_chosen_server("voice.example.com", "voice.example.com", 0));
        assert!(!is_chosen_server("voice.example.com", "voice.example.com", 8443));
        assert!(is_chosen_server("[::1]:8443", "::1", 8443));
        assert!(is_chosen_server("[::1]:8443", "[::1]", 8443));
    }

    #[test]
    fn permissions_only_for_the_chosen_origin() {
        assert!(is_chosen_origin(
            "127.0.0.1:19443",
            "https",
            "127.0.0.1",
            19443
        ));
        assert!(!is_chosen_origin(
            "127.0.0.1:19443",
            "https",
            "127.0.0.1",
            19444
        ));
        assert!(!is_chosen_origin(
            "127.0.0.1:19443",
            "http",
            "127.0.0.1",
            19443
        ));
        assert!(!is_chosen_origin(
            "127.0.0.1:19443",
            "https",
            "evil.example",
            19443
        ));
        assert!(is_chosen_origin(
            "voice.example.com",
            "https",
            "Voice.Example.com",
            0
        ));
        assert!(is_chosen_origin(
            "voice.example.com",
            "https",
            "voice.example.com",
            443
        ));
        assert!(is_chosen_origin("[::1]:8443", "https", "::1", 8443));
        assert!(!is_chosen_origin(
            "voice.example.com",
            "tauri",
            "localhost",
            0
        ));
    }
}
