//! The WKWebView half of the walls (macOS): two delegate methods wry 0.57
//! does not give us, added to wry's own delegate classes at runtime.
//!
//!   - webView:didReceiveAuthenticationChallenge:completionHandler: on the
//!     navigation delegate. wry does not implement it, so WebKit's default
//!     handling refuses every self-signed certificate. Ours answers server
//!     trust challenges for the chosen server's host with trust.rs's policy:
//!     the platform verdict for a CA-verified certificate, the pinned one
//!     accepted, a vouched-for QUIC one accepted, anything else refused.
//!     WebKit routes the challenges of the page's subresources, fetches,
//!     workers and WebSockets to this same method (see docs in walls.rs).
//!   - webView:requestMediaCapturePermissionForOrigin:… on the UI delegate.
//!     wry's grants every origin when no handler is set, and Tauri's handler
//!     is not told the requesting origin; ours grants the chosen origin only.
//!
//! Both are installed with class_replaceMethod, and the delegates set again
//! afterwards: WebKit caches which methods a delegate responds to when it is
//! set.

use std::ffi::c_void;
use std::ptr::null_mut;

use block2::{Block, RcBlock};
use objc2::encode::{Encode, Encoding, RefEncode};
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{ClassType, ffi, msg_send, sel};
use objc2_foundation::{
    NSInteger, NSURLAuthenticationChallenge, NSURLAuthenticationMethodServerTrust, NSURLCredential,
};
use objc2_web_kit::{WKMediaCaptureType, WKPermissionDecision, WKSecurityOrigin};

use crate::trust::{self, Decision, Pending};

// NSURLSessionAuthChallengeDisposition
const USE_CREDENTIAL: NSInteger = 0;
const DEFAULT_HANDLING: NSInteger = 1;
const CANCEL: NSInteger = 2;

#[repr(transparent)]
#[derive(Clone, Copy)]
struct SecTrustRef(*mut c_void);

unsafe impl Encode for SecTrustRef {
    const ENCODING: Encoding = Encoding::Pointer(&Encoding::Struct("__SecTrust", &[]));
}
unsafe impl RefEncode for SecTrustRef {
    const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
}

#[link(name = "Security", kind = "framework")]
unsafe extern "C" {
    fn SecTrustEvaluateWithError(trust: *mut c_void, error: *mut *mut c_void) -> bool;
    fn SecTrustCopyCertificateChain(trust: *mut c_void) -> *const c_void;
    fn SecCertificateCopyData(cert: *const c_void) -> *const c_void;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFArrayGetCount(array: *const c_void) -> isize;
    fn CFArrayGetValueAtIndex(array: *const c_void, index: isize) -> *const c_void;
    fn CFDataGetLength(data: *const c_void) -> isize;
    fn CFDataGetBytePtr(data: *const c_void) -> *const u8;
    fn CFRetain(cf: *const c_void) -> *const c_void;
    fn CFRelease(cf: *const c_void);
}

type ChallengeHandler = Block<dyn Fn(NSInteger, *mut NSURLCredential)>;
type MediaHandler = Block<dyn Fn(WKPermissionDecision)>;

/// Things that live on the main thread but travel through a worker thread
/// untouched, to be used only back on the main thread.
struct MainOnly<T>(T);
unsafe impl<T> Send for MainOnly<T> {}

/// One challenge waiting for its answer: WebKit's completion handler and the
/// trust it is about (retained).
struct Waiter {
    handler: RcBlock<dyn Fn(NSInteger, *mut NSURLCredential)>,
    trust: SecTrustRef,
}

impl Waiter {
    fn answer(self, accept: bool) {
        if accept {
            let credential: Retained<NSURLCredential> =
                unsafe { msg_send![NSURLCredential::class(), credentialForTrust: self.trust] };
            self.handler
                .call((USE_CREDENTIAL, Retained::as_ptr(&credential) as *mut _));
        } else {
            self.handler.call((CANCEL, null_mut()));
        }
    }

    fn default_handling(self) {
        self.handler.call((DEFAULT_HANDLING, null_mut()));
    }
}

impl Drop for Waiter {
    fn drop(&mut self) {
        unsafe { CFRelease(self.trust.0) };
    }
}

thread_local! {
    static ASKING: std::cell::RefCell<Pending<Waiter>> = std::cell::RefCell::new(Pending::default());
}

/// Adds our methods to the delegates of this WKWebView. Main thread.
///
/// # Safety
/// `webview` is a live WKWebView whose delegates wry set.
pub unsafe fn install(webview: *mut c_void) {
    let wk = webview as *mut AnyObject;
    unsafe {
        let nav: Option<Retained<AnyObject>> = msg_send![wk, navigationDelegate];
        if let Some(nav) = nav {
            replace(
                ffi::object_getClass(&*nav),
                sel!(webView:didReceiveAuthenticationChallenge:completionHandler:),
                std::mem::transmute::<
                    unsafe extern "C-unwind" fn(
                        *mut AnyObject,
                        Sel,
                        *mut AnyObject,
                        *mut NSURLAuthenticationChallenge,
                        *mut ChallengeHandler,
                    ),
                    Imp,
                >(did_receive_challenge),
                c"v@:@@@?",
            );
            let _: () = msg_send![wk, setNavigationDelegate: &*nav];
        }
        let ui: Option<Retained<AnyObject>> = msg_send![wk, UIDelegate];
        if let Some(ui) = ui {
            replace(
                ffi::object_getClass(&*ui),
                sel!(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:),
                std::mem::transmute::<
                    unsafe extern "C-unwind" fn(
                        *mut AnyObject,
                        Sel,
                        *mut AnyObject,
                        *mut WKSecurityOrigin,
                        *mut AnyObject,
                        WKMediaCaptureType,
                        *mut MediaHandler,
                    ),
                    Imp,
                >(request_media_capture),
                c"v@:@@@q@?",
            );
            let _: () = msg_send![wk, setUIDelegate: &*ui];
        }
    }
    trust::record("installed the WKWebView delegate methods");
    #[cfg(debug_assertions)]
    unsafe {
        add_test_script(wk)
    };
}

/// MUMBLE_NEO_DESKTOP_TEST_SCRIPT=<file>: a script run in every page (main
/// frame, at document end), so a test can drive the page and report what the
/// walls let through. Debug builds only.
#[cfg(debug_assertions)]
unsafe fn add_test_script(wk: *mut AnyObject) {
    use objc2::class;
    use objc2::rc::Allocated;
    use objc2::runtime::Bool;
    use objc2_foundation::NSString;
    let Some(source) = std::env::var_os("MUMBLE_NEO_DESKTOP_TEST_SCRIPT")
        .and_then(|path| std::fs::read_to_string(path).ok())
    else {
        return;
    };
    unsafe {
        let script: Allocated<AnyObject> = msg_send![class!(WKUserScript), alloc];
        let script: Retained<AnyObject> = msg_send![
            script,
            initWithSource: &*NSString::from_str(&source),
            injectionTime: 1 as NSInteger, // WKUserScriptInjectionTimeAtDocumentEnd
            forMainFrameOnly: Bool::YES
        ];
        let config: Retained<AnyObject> = msg_send![wk, configuration];
        let controller: Retained<AnyObject> = msg_send![&*config, userContentController];
        let _: () = msg_send![&*controller, addUserScript: &*script];
    }
    trust::record("added the test script");
}

unsafe fn replace(class: *const AnyClass, sel: Sel, imp: Imp, types: &std::ffi::CStr) {
    unsafe { ffi::class_replaceMethod(class as *mut AnyClass, sel, imp, types.as_ptr()) };
}

unsafe extern "C-unwind" fn did_receive_challenge(
    _this: *mut AnyObject,
    _sel: Sel,
    _webview: *mut AnyObject,
    challenge: *mut NSURLAuthenticationChallenge,
    handler: *mut ChallengeHandler,
) {
    let (challenge, handler) = unsafe { (&*challenge, &*handler) };
    let default = || handler.call((DEFAULT_HANDLING, null_mut()));
    let space = challenge.protectionSpace();
    if !space
        .authenticationMethod()
        .isEqualToString(unsafe { NSURLAuthenticationMethodServerTrust })
    {
        return default();
    }
    let Some(app) = trust::host() else {
        return default();
    };
    // Only the chosen server's host; every other host gets WebKit's verdict.
    let host = space.host().to_string();
    let port = space.port();
    let Some(address) = app.chosen().filter(|a| {
        trust::hostname_of(a).as_deref() == Some(host.trim_start_matches('[').trim_end_matches(']'))
    }) else {
        return default();
    };
    let trust: SecTrustRef = unsafe { msg_send![&*space, serverTrust] };
    if trust.0.is_null() {
        return default();
    }
    unsafe { CFRetain(trust.0) };
    let waiter = MainOnly(Waiter {
        handler: handler.copy(),
        trust,
    });
    // SecTrustEvaluateWithError and the server's word on a QUIC certificate
    // may block on the network: off the main thread, answered back on it.
    std::thread::spawn(move || {
        let (ca_verified, fp) = evaluate(waiter.0.trust);
        let decision = match &fp {
            Some(fp) => trust::decide(ca_verified, app.pinned(&address).as_deref(), fp),
            None => Decision::Platform,
        };
        let fp = fp.unwrap_or_default();
        trust::record(&format!(
            "challenge host={host} port={port} fingerprint={fp} decision={decision:?}"
        ));
        let vouched = match &decision {
            Decision::Vouch { pinned } => trust::vouched(&address, pinned, &fp),
            _ => false,
        };
        app.run_on_main(Box::new(move || {
            let waiter = waiter;
            finish(address, fp, decision, vouched, waiter.0)
        }));
    });
}

fn finish(address: String, fp: String, decision: Decision, vouched: bool, waiter: Waiter) {
    let Some(app) = trust::host() else {
        return waiter.default_handling();
    };
    match decision {
        Decision::Platform => waiter.default_handling(),
        Decision::Accept => waiter.answer(true),
        Decision::Vouch { .. } if vouched => waiter.answer(true),
        Decision::Vouch { pinned } => {
            waiter.answer(false);
            trust::warn_refused(&address, &pinned, &fp);
            app.refused(&address, trust::refusal_message(&address, &pinned, &fp));
        }
        Decision::Ask => {
            // The probe in before_open asks first; this is the case it missed
            // (the server was unreachable then). One question for all the
            // connections that ask meanwhile; the dialog's modal loop can
            // bring more of them here.
            let key = format!("{address} {fp}");
            if !ASKING.with(|a| a.borrow_mut().join(&key, waiter)) {
                return;
            }
            let yes = trust::ask_and_pin(&address, &fp, "WebKit could not verify it")
                && app.chosen().as_deref() == Some(address.as_str());
            for w in ASKING.with(|a| a.borrow_mut().take(&key)) {
                w.answer(yes);
            }
            if !yes {
                app.refused(
                    &address,
                    format!("You did not trust the certificate of {address} ({fp})."),
                );
            }
        }
    }
}

/// The platform's verdict on a server trust, and its leaf certificate's fingerprint.
fn evaluate(trust: SecTrustRef) -> (bool, Option<String>) {
    unsafe {
        let ok = SecTrustEvaluateWithError(trust.0, null_mut());
        let chain = SecTrustCopyCertificateChain(trust.0);
        if chain.is_null() {
            return (ok, None);
        }
        let mut fp = None;
        if CFArrayGetCount(chain) > 0 {
            let data = SecCertificateCopyData(CFArrayGetValueAtIndex(chain, 0));
            if !data.is_null() {
                let bytes = std::slice::from_raw_parts(
                    CFDataGetBytePtr(data),
                    CFDataGetLength(data) as usize,
                );
                fp = Some(trust::fingerprint(bytes));
                CFRelease(data);
            }
        }
        CFRelease(chain);
        (ok, fp)
    }
}

unsafe extern "C-unwind" fn request_media_capture(
    _this: *mut AnyObject,
    _sel: Sel,
    _webview: *mut AnyObject,
    origin: *mut WKSecurityOrigin,
    _frame: *mut AnyObject,
    kind: WKMediaCaptureType,
    handler: *mut MediaHandler,
) {
    let (origin, handler) = unsafe { (&*origin, &*handler) };
    let (scheme, host, port) = unsafe {
        (
            origin.protocol().to_string(),
            origin.host().to_string(),
            origin.port(),
        )
    };
    let chosen = trust::host().and_then(|h| h.chosen());
    let grant = chosen
        .as_deref()
        .is_some_and(|a| crate::walls::is_chosen_origin(a, &scheme, &host, port as u16));
    trust::record(&format!(
        "media-capture origin={scheme}://{host}:{port} kind={} granted={grant}",
        kind.0
    ));
    handler.call((if grant {
        WKPermissionDecision::Grant
    } else {
        WKPermissionDecision::Deny
    },));
}
