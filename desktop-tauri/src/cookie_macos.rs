//! The bridge cookie on macOS, set and deleted without waiting (bridge.rs).
//!
//! Tauri's set_cookie (wry) waits for WKHTTPCookieStore's completion handler by
//! running the main run loop. Run from inside tao's event handler (the app's setup,
//! a command), that nested loop can deliver an Apple event, such as the "open this
//! mumble-neo:// URL" that launched the app; tao's handler is re-entered and the
//! app deadlocks on its own lock before the window ever shows. So on macOS the
//! cookie goes straight to the web view's cookie store with no completion handler.
//!
//! The store applies it before the page asks for it: setCookie goes from this
//! process to WebKit's network process at once, while the page's
//! document.cookie is read only after the navigation (queued after this) has
//! fetched the page over the network.

use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2_foundation::{
    NSDictionary, NSHTTPCookie, NSHTTPCookieDomain, NSHTTPCookieName, NSHTTPCookiePath, NSHTTPCookiePropertyKey,
    NSHTTPCookieSecure, NSHTTPCookieValue, NSString, ns_string,
};
use objc2_web_kit::WKWebView;

/// A secure, host-only, SameSite=Strict cookie for `host` on path /.
fn cookie(name: &str, value: &str, host: &str) -> Option<Retained<NSHTTPCookie>> {
    let name = NSString::from_str(name);
    let value = NSString::from_str(value);
    let domain = NSString::from_str(host);
    let keys: [&NSHTTPCookiePropertyKey; 6] = unsafe {
        [
            NSHTTPCookieName,
            NSHTTPCookieValue,
            NSHTTPCookiePath,
            NSHTTPCookieDomain,
            NSHTTPCookieSecure,
            ns_string!("SameSite"),
        ]
    };
    let values: [&AnyObject; 6] = [&name, &value, ns_string!("/"), &domain, ns_string!("TRUE"), ns_string!("strict")];
    let properties = NSDictionary::from_slices(&keys, &values);
    unsafe { NSHTTPCookie::cookieWithProperties(&properties) }
}

/// Sets (or, with `delete`, deletes) the cookie in the web view's cookie store.
/// `webview` is the WKWebView (PlatformWebview::inner); call on the main thread.
pub unsafe fn apply(webview: *mut std::ffi::c_void, name: &str, value: &str, host: &str, delete: bool) {
    let Some(cookie) = cookie(name, value, host) else {
        eprintln!("mumble-neo: the bridge cookie could not be made for {host}");
        return;
    };
    let webview: &WKWebView = unsafe { &*webview.cast() };
    let store = unsafe { webview.configuration().websiteDataStore().httpCookieStore() };
    if delete {
        unsafe { store.deleteCookie_completionHandler(&cookie, None) };
    } else {
        unsafe { store.setCookie_completionHandler(&cookie, None) };
    }
}
