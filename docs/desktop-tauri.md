# The desktop app, Tauri

`desktop-tauri/` is a second desktop app: the same thin shell as the Electron
app in `desktop/` ([the desktop app](desktop.md)), built with
[Tauri 2](https://tauri.app). It carries no copy of the web client either. It
asks which server to use, then loads `https://<server>/` in its window, so the
UI is the one that server serves and updates.

It is macOS first. The code is written to port to Linux (WebKitGTK) and
Windows (WebView2) later; a CI workflow builds it on Linux.

## Why a second one

The model stays the same; what changes is the engine underneath. Electron
ships a whole Chromium with every copy of the app. Tauri uses the web view
the system already has (WKWebView on macOS) and a small Rust program around
it. The macOS bundle is about 4 MB (`Mumble Neo.app` 3.9 MB, the dmg 3 MB),
where the Electron app, with Chromium inside, is well over 200 MB, and it
starts faster and uses less memory.

What that costs: the page runs in Safari's engine, not Chromium's, so what
the web client can do in the app is what it can do in Safari (WebTransport,
Opus encoding, screen sharing all depend on the macOS version). Until that is
settled for every feature, the Electron app stays the one to install.

## Status

| Feature | Status |
|---|---|
| Server picker (desktop/'s page), recent servers, Forget | done |
| Opening a server: `MUMBLE_NEO_DESKTOP_SERVER`, the last server on launch | done |
| Settings file (same shape as the Electron app's) | done |
| `make desktop-tauri`, `-run`, `-dist` (ad-hoc signed `.app` and `.dmg`), `-test` | done |
| Smoke suite (test mode, picker, opening a server, clean quit) | done |
| Linux build in CI (cargo test + build): workflow written, not yet run on the runner (needs over 2 GB of memory) | in progress |
| Trust on first use for a self-signed certificate, covering the page, its fetches, the WebSocket relay and HTTP/3; the rotating QUIC certificate accepted through `/api/v1/info` (walls.rs, trust_macos.rs). macOS only; Linux and Windows get the pre-navigation check alone | done (macOS) |
| Navigation walls (other links to the system browser, except a server opened earlier in the run, whose loads are dropped; no `window.open` windows), microphone and camera only for the chosen origin (walls.rs). Notifications are denied everywhere, and screen capture uses WebKit's own prompt with no hook | done, with those gaps |
| `window.neoDesktop`: global push-to-talk (hold), dock badge, tray status and menu, Switch server (bridge.rs); checked on screen in the macOS test VM | done |
| App menu, one instance, `mumble-neo://` links (bridge.rs). On macOS a launch's link comes as an event just after setup (about 20 ms in the test VM), so the last server opens only after 400 ms and not at all once a link came; a late load from a server opened before is dropped, never sent to the system browser (launch.rs, walls.rs) | done |
| macOS: the command bar as a native toolbar (Liquid Glass on macOS 26), the sidebars on the translucent sidebar material (`window.neoNativeChrome`, toolbar.rs; see below) | done |
| Smoke suite: the certificate trusted and pinned once, the server's page loads to its join screen, `window.neoDesktop` there | done |
| Smoke suite: joining and connecting, the bridge's calls, a changed certificate | not yet |
| Camera video: the web client's own, VP9 through WebCodecs; the walls grant the camera to the chosen origin; a camera probe in the smoke suite (see [Camera video](#camera-video)) | done in code; to be verified in the macOS test VM |
| Screen-share picker | not yet |
| Window size and position remembered | done |
| Linux and Windows packages, release workflow | not yet |
| Notarised (Developer ID) macOS build | not yet |

## Building and running

Requirements: Rust (install it with [rustup](https://rustup.rs); `make` finds
cargo on PATH or in `~/.cargo/bin`), Node 24 and npm (for the picker page and
the Tauri CLI), Xcode's command-line tools on macOS. On Linux, the WebKitGTK
4.1 dev packages:

```sh
sudo apt-get install libwebkit2gtk-4.1-dev libsoup-3.0-dev librsvg2-dev \
  libayatana-appindicator3-dev libssl-dev build-essential pkg-config
```

```sh
make desktop-tauri                                # the picker page, then a debug build (target/debug)
make desktop-tauri-run DESKTOP_SERVER=host:port   # run it on that server (empty: the picker or the last one)
make desktop-tauri-dist                           # macOS: Mumble Neo.app and the .dmg, in desktop-tauri/target/release/bundle/
make desktop-tauri-test                           # cargo test, then the smoke suite (make server first)
```

The picker page is `desktop/`'s own (`desktop/static/picker.html` and
`src/picker.ts`). `make desktop` builds it into `desktop/out/static`, which is
the Tauri app's `frontendDist`, and `make desktop-tauri-assets` adds the logo
there (`static/icons/`, where `../icons/icon.png` lands under
`tauri://localhost/`); every target above runs both first.

`desktop-tauri-dist` runs the Tauri CLI (`@tauri-apps/cli`, pinned in the
Makefile as `TAURI_CLI`) with a release build. `DESKTOP_TAURI_TARGETS` is
passed to it, e.g. `--bundles app` or `--target universal-apple-darwin`. The
bundle is signed ad hoc (`signingIdentity: "-"` in `tauri.conf.json`, no
hardened runtime, as the Electron build), which Apple silicon needs to run it
at all; it is not notarised, so Gatekeeper warns on first open as it does for
the Electron app ([installing on macOS](desktop.md#macos)).

## Native window chrome on macOS

On macOS the app gives the chosen server's page a second, optional capability
beside `window.neoDesktop`: `window.neoNativeChrome` (contract in
`web/src/desktop/nativeChrome.ts`, native side in `src/toolbar.rs` and
`src/toolbar_macos.rs`). The page publishes its command bar as a JSON model
(items with an SF Symbol, menus with their entries and check states, the
window title, its theme), the app draws an NSToolbar in a unified title bar
from it, and sends picks back for the page to run. The page then hides its own
command bar, keeps the conversation window maximized (no Restore button), and
leaves its two sidebars transparent over an NSVisualEffectView with the
sidebar material, which goes flat when the window is inactive. Drawers in
narrow windows stay opaque. Linux, Windows, the Electron and Android apps and
browsers are unchanged.

Debug builds only (`src/dev.rs`), for trying it by hand:
`MUMBLE_NEO_DESKTOP_DEV_URL` opens a URL as the chosen server (a loopback
`http://` server), `_DEV_EVAL` runs JavaScript after each load of the page,
`_DEV_ACTION="open:server@4,settings@10"` fires toolbar actions through
AppKit, `_DEV_FRAME="x,y,w,h"` places the window, and `_DEV_NO_CHROME=1`
turns the capability off.

## Where data lives

The app's settings are one file, `mumble-neo-desktop.json`, with the same
shape as the Electron app's (remembered servers, the last one, pinned
certificate fingerprints), in the app's config directory:

| System | Directory |
|---|---|
| macOS | `~/Library/Application Support/org.thenets.mumbleneo.tauri` |
| Linux | `~/.config/org.thenets.mumbleneo.tauri` |
| Windows | `%APPDATA%\org.thenets.mumbleneo.tauri` |

The web view's own storage (each server's identity key and the web client's
settings, per origin) is kept by the system web view, not in that file: on
macOS under `~/Library/WebKit/` and `~/Library/Caches/` in a directory named
after the app. It is separate from the Electron app's, so each app has its own
identity keys.

## Camera video

The app adds nothing to camera video. The web client's camera works as it
does in a browser: `getUserMedia` for the camera, VP9 (`vp09.00.10.08`, the
only codec the protocol allows) encoded and decoded with WebCodecs, the
viewers drawn on an OffscreenCanvas in the engine worker. What the shell
provides is the permission:

- `Info.plist` has `NSCameraUsageDescription` (and
  `NSMicrophoneUsageDescription`). Without them macOS refuses the web view the
  devices outright. macOS asks the user once, on the first camera use (TCC).
- `trust_macos.rs` answers WebKit's
  `requestMediaCapturePermissionForOrigin` for the camera as for the
  microphone: granted for the chosen server's origin, denied for every other
  one. Each answer goes to stderr and to the test record as
  `trust media-capture origin=… kind=… granted=…` (kind 0 is the camera, 1
  the microphone, 2 both).
- No entitlements are needed: the bundle is neither sandboxed nor built with
  the hardened runtime. A notarised build with the hardened runtime will need
  `com.apple.security.device.camera` and
  `com.apple.security.device.audio-input`.

WebKit encodes VP9 in software (libvpx, in the web content process) on every
Mac. It decodes VP9 with VideoToolbox where the Mac has a VP9 hardware
decoder, and in software elsewhere. A WebKit without WebCodecs video, or with
WebRTC turned off (Lockdown Mode turns WebCodecs off), makes the client show
the camera button disabled with the reason. No fallback codec exists: the
protocol has VP9 only. The sources and details are in
[`desktop-tauri/COMPAT.md`](../desktop-tauri/COMPAT.md#camera-video).

**Checking it.** The smoke suite runs `desktop-tauri/test/camera-probe.js` on
the server's page in step 2 (test mode, `MUMBLE_NEO_DESKTOP_TEST_CAMERA=1`).
The probe checks `VideoEncoder` and `VideoDecoder.isConfigSupported` for the
client's configurations, then encodes 15 VP9 frames, decodes them, and checks
the colours. Then it opens the camera with `getUserMedia({video})` and
encodes one of its frames. If the machine has no camera (the Tart VM), the
getUserMedia step passes with a note. `DESKTOP_TAURI_CAMERA=codecs` skips it,
and `=0` skips the whole probe. The probe's full report is printed as
`camera probe: {…}`, with the hardware and software hints as information.

```sh
# in the macOS test VM, from the repo
make server
DESKTOP_TAURI_GATE=1 make desktop-tauri-test
```

By hand, in a debug build: open Web Inspector on the server's page
(right-click, Inspect Element), paste `desktop-tauri/test/camera-probe.js`
into the console, and run `await neoCameraProbe()`.

**Switching the microphone and the speaker.** The switching is the web
client's (its browser suite covers it in Chromium); what is the app's is the
web view and the media-capture delegate above, which a reopened microphone
may go through each time. The smoke suite runs
`desktop-tauri/test/audio-probe.js` after the camera probe
(`MUMBLE_NEO_DESKTOP_TEST_AUDIO=1`): it stops and reopens the microphone round
the device list by id and back to the default, several rounds, then opens
several back-to-back and keeps the last, and checks that every open gives a
live track on the device asked for, that nothing else is left live, and that
the delegate granted only the chosen origin. For the speaker it reports, as
information, whether the web view has `setSinkId` (on `AudioContext` or only
on `<audio>`; without it the client offers only Default), how many speakers
it lists, and what `setSinkId` answers outside a user gesture (WebKit refuses
it there; the client tries again on the next click). A machine with no
microphone passes with a note; `DESKTOP_TAURI_AUDIO=0` skips the probe. By
hand: paste the file into Web Inspector's console and run
`await neoAudioProbe()`.

## The smoke suite and test mode

`make desktop-tauri-test` runs `cargo test` (addresses, the settings file),
then `desktop-tauri/test/smoke.mjs` against a server that
`web/integration/run.sh` starts on a free port (`DESKTOP_TAURI_TEST_PORT` pins
one). Playwright cannot drive WKWebView, so the app has a test mode
(`src/testmode.rs`), on only when `MUMBLE_NEO_DESKTOP_TEST_RECORD` names a
file:

- the app appends what happens to that file as JSON lines: page loads, the
  picker shown, servers opened, title changes;
- a test-only init script reports the page's state (location, title, the join
  form, `window.neoDesktop`) through `document.title`, the one channel a
  server's page has back to the app (its CSP and Tauri's IPC refuse the rest);
- `MUMBLE_NEO_DESKTOP_USER_DATA` replaces the settings directory, so each run
  starts as a first launch;
- trust events (`trust.rs`: the question, the answer, each challenge) go into
  the record too; the suite answers the question with
  `MUMBLE_NEO_DESKTOP_TOFU=yes`, which only debug builds honour;
- `MUMBLE_NEO_DESKTOP_TEST_CAMERA=1` (or `codecs`) runs the camera probe on a
  server's page and adds its result to the page report as `camera`;
  `MUMBLE_NEO_DESKTOP_TEST_AUDIO=1` the microphone switching probe after it,
  as `audio`;
- `quit` on stdin (or stdin closing) quits the app cleanly.

It checks that the picker shows with no server; that
`MUMBLE_NEO_DESKTOP_SERVER` opens the server and remembers it, its self-signed
certificate is asked about once and pinned, and the web client reaches its
join screen with `window.neoDesktop` (and no `window.neoPicker`), where camera
video's needs hold ([Camera video](#camera-video)); that a
relaunch goes straight to it with no second question; and that every quit
exits 0. `DESKTOP_TAURI_APP` runs it against another build, but a release
build asks the trust question in a real dialog, which nothing here clicks.

**The login keychain on macOS.** WebKit keeps the key that encrypts WebCrypto
keys in IndexedDB in the login keychain (item "mumble-neo-desktop WebCrypto
Master Key", or "Mumble Neo …" for the bundle), and the item's ACL names the
binary that created it. An ad-hoc signed binary changes identity with every
build, so each new build is asked for the keychain password, and the page's
scripts wait on the answer: the page stops before its load event and the
suite's join-screen checks fail (the suite says so). Answer with **Always
Allow** once for that binary, then re-run without rebuilding
(`E2E_TARGET=../../desktop-tauri/test/smoke.mjs web/integration/run.sh`;
`make desktop-tauri-test` relinks first). Users of a release hit the same
prompt after every update until the app has a stable signing identity.

This is why the suite never runs on a developer's Mac by itself: on macOS the
gate skips it unless `DESKTOP_TAURI_GATE=1` (set in the test VM).

The gate runs it as `desktop-tauri`, and `scripts/affected.mjs` selects it for
changes under `desktop-tauri/` and to the picker page in `desktop/`. On a host
without cargo, on macOS without `DESKTOP_TAURI_GATE=1`, or on Linux without
WebKitGTK or a display, the gate prints
`desktop-tauri: SKIPPED: <why>` and passes (`desktop-tauri/scripts/toolchain.sh`).

## CI

`.forgejo/workflows/desktop-tauri.yaml` runs on changes to `desktop-tauri/`
and the picker page: in the Playwright image on the `docker` runner it
installs the WebKitGTK dev packages and Rust, then runs `make desktop-tauri`
and `cargo test`. It packages nothing (a `.app` needs a macOS runner) and
does not run the smoke suite yet.
