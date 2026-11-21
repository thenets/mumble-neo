# The Android app

The Android app (`android/`, Kotlin) runs mumble-neo on Android 10 (API 29)
and later. It follows the [desktop app](desktop.md)'s design: it is a thin
shell and carries no copy of the web client. It asks which server to use,
then loads `https://<server>/` in a WebView, so:

- the UI is the one that server serves, and it updates with the server
  exactly as in a browser ([deployment](deployment.md#updating));
- each server's identity key lives in the app's own WebView storage, one per
  server, as it would in a browser profile;
- a server needs nothing extra for the app.

What it adds to the web page:

- **Background voice**: while you are connected, a foreground service keeps
  the call going with the screen off or another app in front, with an
  ongoing notification ([below](#background-voice)).
- **Camera video**, front camera by default, turned off when the app goes
  to the background while the call goes on ([below](#camera)).
- **Trust on first use** for a self-signed certificate, as on the desktop
  ([below](#certificates)).
- **Switch server** (the page's own button) back to the server picker.
- **Saving files**: the photo viewer's Save, a local recording and chat
  attachments go to **Downloads/mumble-neo/**.

## Installing

The APK is attached to each release on
[GitHub](https://github.com/thenets/mumble-neo/releases) as
`mumble-neo-<version>.apk`, with a `.sha256` beside it. It is not in an app
store, so Android installs it as a sideloaded app:

1. Download the APK on the phone (or copy it there).
2. Open it from the browser's downloads or a file manager.
3. Android says it is not allowed to install unknown apps from that source:
   tap **Settings**, turn on **Allow from this source** for the browser or
   file manager you used, and go back. (On older Android versions this is
   **Settings → Security → Unknown sources**.)
4. Tap **Install**. Play Protect may warn about an app it has not seen:
   **More details → Install anyway**.

From a computer with adb: `adb install mumble-neo-<version>.apk`.

To check the download against the release first:

```sh
sha256sum -c mumble-neo-<version>.apk.sha256
```

**Updates** install over the old version only when both are signed with the
same key. Releases built with the project's key update each other in place;
an APK signed with a debug key ([signing](#signing)) does not, and Android
then refuses with "App not installed" or "package conflicts". Uninstalling
first works, but deletes the app's data, **identity keys included**
([where data lives](#where-data-lives)).

## First run: the server picker

The app opens on the server picker:

- Type the server as `host:port`, for example `voice.example.com:8443` or
  `192.168.1.10:8443`: the address you would open in a browser, without
  `https://`.
- Servers you have used are listed, most recent first; tap one to connect,
  or **Forget** it (which also forgets its pinned certificate; the identity
  the server knows you by stays).
- Next time, the app opens the last server straight away. The page's
  **Switch server** goes back to the picker.

`mumble-neo://host:port` links open the app on that server: put them in a
chat, a wiki or an invitation. The app only ever loads `https://` from them.

Your identity is per server and per app: the app does not share keys with
your browser or the desktop app. On a server where you registered elsewhere,
create a link code there and enter it on the app's join screen ("Admin token
or account link code").

The first time the page asks for the microphone, Android asks too
(**Allow** / **Only this time**); refusing leaves you listen-only. The
first time you press **Camera**, Android asks for the camera the same way;
refusing it costs only the camera ([Camera](#camera)). On
Android 13 and later the app also asks to post notifications: that is the
call notification, and refusing it only hides the notification (the call
still runs in the background).

## Certificates

A server whose certificate Android trusts (a public CA, Let's Encrypt through
`-acme-domains`) loads with no question.

A server with a self-signed certificate gets **trust on first use**, exactly
as in the desktop app ([desktop.md](desktop.md#certificates)):

1. The first connection shows the certificate's SHA-256 fingerprint and asks
   whether to trust it. Compare it with the server's own:

   ```sh
   openssl x509 -in <data-dir>/tls/cert.pem -noout -fingerprint -sha256
   ```

2. **Trust and connect** pins that fingerprint to that `host:port`. From then
   on the app connects without asking while the server presents the same
   certificate.
3. If the certificate ever changes, the app **refuses to connect**, shows the
   trusted and the presented fingerprints, and goes back to the picker. To
   accept a new certificate you know about, **Forget** the server and
   connect again.

Only the chosen server is ever asked about. A certificate error from any
other host is refused, as WebView does by default.

### What the pin covers, and what it does not

The pin is applied in WebView's `onReceivedSslError`, which Chromium calls
only when it would otherwise refuse a certificate. What happens to the rest
of the page's connections, from Chromium's code (`content/browser/ssl/
ssl_manager.cc`, `net/http/http_network_transaction.cc`):

- **The page and its requests** (fetches, pictures, `/api/v1/info`): once
  the app proceeds for the pinned certificate, WebView remembers that
  decision for the host and that certificate (its SSL host-state delegate),
  and every later request presenting the same certificate goes through
  without asking the app again. Before each server is opened the app clears
  those decisions (`clearSslPreferences`), so a forgotten pin is asked
  again.
- **The engine's worker** (a dedicated module worker) and **the WebSocket
  relay** (`wss://<server>/neo/v1/ws`): both belong to the page's document,
  so the same remembered decision covers them. A request with no document
  behind it (a service worker; the web client has none) would be refused.
- **WebTransport** (the voice session over QUIC): the page passes the QUIC
  certificate's hashes from `/api/v1/info` as `serverCertificateHashes`, and
  Chromium checks them itself; `onReceivedSslError` is not involved.
- **HTTP/3 for the page** (the desktop app's case, `desktop/src/certs.ts`):
  Chromium ignores a response's `Alt-Svc` when its certificate had an error,
  even one the app let through, so with a self-signed certificate WebView
  never tries the page over QUIC and never meets the rotating QUIC
  certificate there. The app still handles the case: a different
  certificate on a pinned server is accepted only when the server, reached
  over TLS with the pinned certificate, lists its SHA-256 among
  `/api/v1/info`'s `webtransport.certHashes`; anything else is a changed
  certificate.

## Background voice

While the page reports that you are connected, the app runs a foreground
service with an ongoing notification:

- the title is the server (`mumble-neo · voice.example.com:8443`);
- the text is the session: **Connected**, **Connected · Muted**,
  **Connected · Deafened**, **Connected · Talking**, or **Reconnecting…**,
  with the unread chat count after it (and as the launcher's badge where
  the launcher shows notification badges);
- tapping it brings the app back.

The service is a microphone one (or media playback when the microphone was
refused), holds a partial wake lock and a low-latency Wi-Fi lock, and keeps
the page's timers running: the app does not pause the WebView while a call
is up. Back inside the app goes back within the server's own pages and
otherwise sends the app behind; it never ends the call.

When the page reports it is no longer connected the service stays for 30
seconds, showing **Reconnecting…**: the page says so while it reconnects
after a network drop too, and a reconnect within that time keeps the call
going without a new notification. Leaving the server (Switch server) and
closing the app stop it at once.

Some phones' battery savers stop background apps regardless. If calls drop
with the screen off, set the app's battery use to **Unrestricted**
(**Settings → Apps → mumble-neo → Battery**).

## Camera

The page's **Camera** button works as in a browser, with what a phone
needs on top:

- **Permission.** The first press asks Android for the camera (**While
  using the app** / **Only this time** / **Don't allow**). The app grants
  the page the camera only on the chosen server's origin and only after
  Android's own permission. Refusing it shows "Camera access was denied" on
  the page and costs nothing else: the microphone is a separate
  permission, and the call goes on. Android does not ask again after a
  second refusal; turn it back on in **Settings → Apps → mumble-neo →
  Permissions → Camera**.
- **Front camera by default.** With **Default** chosen (Settings → Video →
  Camera), the page asks for the front camera. The back camera, or any
  other one, is in the Camera button's menu (the arrow beside it) and in
  Settings → Video. WebView names them as Android does (for example
  "camera2 1, facing front", "camera2 0, facing back"); choosing one while
  the camera is on switches to it.
- **Portrait and rotation.** Android's capture turns the frames upright,
  so a phone held upright sends a portrait picture (720×1280 at 720p).
  Rotating it while live changes the frames' shape: the encoder letterboxes
  the new shape at once and restarts the camera at the new size once it has
  held for a moment (the same path as a shared window that is resized), so
  viewers keep watching.
- **Foreground only.** When the app goes to the background (Home, another
  app in front, the screen off), the page turns your camera off, exactly as
  if you had pressed the button, and the call goes on with the microphone.
  Back in the app, press **Camera** again. Android's permission dialog and
  split screen do not count as the background. The page needs the server's
  matching web client for this (it is in the server's own page, so any
  server with camera video has it); on an older page the app's signal goes
  unheard, and the camera stops only when Android takes it from the
  background app.
- **No camera, no problem.** The app installs on devices without a camera;
  the page then has no camera to offer.

Sending needs WebCodecs' VP9 encoder in the WebView (see
[below](#what-the-webview-needs-to-support)); where it is missing the page
says it can show cameras but not send one. Watching others' cameras needs
only the decoder.

What is above comes from the code (the app's, the web client's and
Chromium's); the permission prompts, front/back switching, rotation, the
background behaviour and VP9 encoding have not yet been checked on a
device.

## What is not available on Android

- **Global push-to-talk.** Android lets no app see keys pressed in other
  apps. Push-to-talk works inside the app as on the web page; the page hides
  the system-wide key setting there.
- **Sharing your screen.** WebView has no `getDisplayMedia` (nor does Chrome
  on Android), so the page disables Share and says why. Watching others'
  shares works.
- **Opening a picture or attachment in another app.** "Open original" and
  attachment links are saved to Downloads instead: no other app can read the
  page's `blob:` URLs, and a browser would not trust a self-signed
  certificate.
- **Popups and other sites inside the app.** Links to other sites open in
  the system browser; nothing else is loaded in the app.

## What the WebView needs to support

The web client checks capabilities, not the browser's name
(`web/src/compat/probe.ts`). Android System WebView is Chromium, updated
through the Play Store, and per MDN's compatibility data it has what the
client uses from the same versions as Chrome:

| Feature | WebView | Without it |
|---|---|---|
| WebTransport with datagrams | 97+ | the client uses the WebSocket relay |
| `serverCertificateHashes` | 100+ | WebTransport to a self-signed QUIC certificate fails; the relay is used |
| WebCodecs `AudioEncoder` (Opus) | 94+ (Chromium's own libopus) | listen-only |
| WebCodecs `AudioDecoder` (Opus) | 94+ | not supported (the page says so) |
| AudioWorklet, IndexedDB, Web Crypto | yes | not supported |
| VP9 decode, OffscreenCanvas | yes | cannot watch screen shares or cameras |
| WebCodecs `VideoEncoder` (VP9), `MediaStreamTrackProcessor` | 94+ | can watch cameras, cannot send one |
| `getDisplayMedia` | no | cannot share the screen |

Those figures are MDN's (which mirrors Chrome's for WebView) and Chromium's
feature notes (WebTransport's local-network restrictions are listed as not
applying on WebView, which ships WebTransport itself); they have not been
checked on a device for this app. A WebView older than those, or one that
was never updated, may join over the relay or listen only. Keep **Android
System WebView** updated in the Play Store.

The bridge (`window.neoDesktop`, below) needs WebView's document-start
scripts and web message listeners (androidx.webkit), present in every
WebView from the last several years; without them the page works as in a
browser, without the notification.

## How it works

One activity: the picker (native views) or the WebView. The WebView is
locked down: JavaScript and DOM storage on, no file or content access, no
mixed content, no popups, top-level navigation only within the chosen
origin (other links go to the system browser), the microphone and the
camera granted only to the chosen origin and only after Android's own
permission, WebView debugging only in debug builds.

A page's media request is granted whole or not at all (`core/
MediaAccess.kt`): WebView takes no partial grant, so a request for audio
and video with the camera refused is denied, though the web client asks
for each on its own. Android is asked only for the permissions that are
missing, once per request, one dialog at a time; a request that comes in
while a dialog is up waits for it and is not asked again for what was just
refused. Any other resource (MIDI, protected media) is refused.

The page talks to the app through `window.neoDesktop`, the same contract as
the desktop app's (`desktop/src/bridge.d.ts`) with `platform: 'android'`:

| Call | On Android |
|---|---|
| `version`, `platform` | the app's version, `'android'` |
| `onPushToTalk(cb)` | returns the unsubscribe; never fires (no global keys) |
| `setPushToTalkKey(key)` | `{ ok: true }` for `null`; otherwise `{ ok: false, error: 'Global push-to-talk keys are not available on Android' }` |
| `setBadge(n)` | the unread count in the call notification |
| `setStatus(s)` | starts the service on connected, updates its text, stops it after the grace |
| `switchServer()` | back to the picker |
| `onBackground(cb)` | Android only (optional in the contract; the desktop app has none): `cb` runs when the app goes to the background (`onStop`), and the page turns the camera off; returns the unsubscribe |

It is a script the WebView runs at document start on the chosen origin only,
in the top frame only, posting JSON messages over a web message channel that
exists on that origin only; the app checks the sender's origin and frame on
every message and validates every argument (`android/app/src/main/kotlin/
org/thenets/mumbleneo/core/`). The same script saves files: a click on
`<a download>` (or `target=_blank`) whose URL is `blob:`, `data:` or the
server's own is fetched inside the page and handed to the app, which writes
it to Downloads through MediaStore.

## Where data lives

Everything is in the app's private storage: the remembered servers, the last
one and the pinned fingerprints (one preferences file), and the WebView's
storage (IndexedDB and local storage, which hold each server's identity key
and the web client's settings). Backups and device transfers exclude all of
it.

**Clear storage** in the app's settings, or uninstalling, resets the app
completely, **identity keys included**: on a server where you registered,
the account then belongs to a key nobody has. Link another device first.
Saved files in Downloads/mumble-neo stay.

## Building from source

Requirements: `make`, `curl`, `unzip` (or a JDK's `jar`), and about 1 GB of
disk for the toolchain. Nothing needs root:

```sh
make android-sdk     # Temurin JDK 21 + Android SDK under ~/.local/share/mumble-neo-android (once; idempotent)
make android         # debug APK (android/app/build/outputs/apk/debug/) + JVM unit tests
make android-test    # the JVM unit tests only
make android-lint    # Android lint, debug and release
make android-apk     # release APK -> android/dist/mumble-neo-<version>.apk
make android-icons   # regenerate the launcher icon from the desktop art (needs web/node_modules)
```

`make android-sdk` installs only what the build needs: the cmdline-tools,
one platform (`android-37.0`) and one build-tools (`37.0.0`); no emulator,
system images, NDK or platform-tools. It uses `JAVA_HOME` and
`ANDROID_HOME` instead when they are set and complete, and
`ANDROID_TOOLS_DIR=<dir>` puts the toolchain elsewhere. Gradle is the
committed wrapper (`android/gradlew`); versions are pinned in
`android/build.gradle.kts`, `android/app/build.gradle.kts` and
`android/scripts/sdk.sh`.

The debug build is `org.thenets.mumbleneo.debug`, so it installs beside the
release one. Its WebView can be inspected from desktop Chrome at
`chrome://inspect` over adb.

The unit tests cover the logic kept in plain Kotlin (`core/`): the pin
store and trust decisions, address and deep-link parsing, origin checks,
the bridge's argument validation, file names and accept lists, the
microphone and camera grants (origin, Android permission, partial and
refused answers, one dialog at a time), and the notification text with its
reconnect grace. The page's side of `onBackground` is checked in a browser
by `make theme-ui` (the Android bridge section). There is no instrumented test:
running the app needs a device or an emulator. `make gate` runs the unit
tests as the `android` suite, and skips them with a message when the JDK or
SDK is missing.

## Signing

A release APK is signed with the keystore named by the environment:

| Variable | |
|---|---|
| `ANDROID_KEYSTORE` | path to the keystore (`.jks` or `.p12`) |
| `ANDROID_KEYSTORE_PASSWORD` | its password |
| `ANDROID_KEY_ALIAS` | the key's alias |
| `ANDROID_KEY_PASSWORD` | the key's password (default: the keystore's) |

```sh
keytool -genkeypair -keystore mumble-neo.jks -alias mumble-neo \
  -keyalg RSA -keysize 4096 -validity 10000 -dname CN=mumble-neo
ANDROID_KEYSTORE=$PWD/mumble-neo.jks ANDROID_KEYSTORE_PASSWORD=… \
  ANDROID_KEY_ALIAS=mumble-neo make android-apk
```

Without `ANDROID_KEYSTORE` the release APK is signed with the machine's
debug key (`~/.android/debug.keystore`, created by the build), and the build
says so. It installs and runs, but it cannot update an APK signed with any
other key. Keep the release keystore and its passwords safe: losing it means
users must uninstall (and lose their identity keys) to move to a new one.

`apksigner verify --print-certs android/dist/mumble-neo-*.apk` (in the SDK's
`build-tools/37.0.0/`) shows which key signed an APK.

## Releasing

Pushing a `v*` tag releases the APK with the desktop installers and the
image ([CI](ci.md#the-android-app)):

```sh
git tag v1.2.3
git push origin v1.2.3
```

`.forgejo/workflows/android-release.yaml` builds the APK with the tag's
version (versionName `1.2.3`, versionCode `1002003`: major × 1000000 +
minor × 1000 + patch) and attaches `mumble-neo-1.2.3.apk` and its `.sha256`
to the `v1.2.3` release. A pre-release tag (`v1.3.0-rc.1`) gets the same
versionCode as its final release, which therefore installs over it. The
project key comes from the repository secrets `ANDROID_KEYSTORE_BASE64`
(`base64 -w0 mumble-neo.jks`), `ANDROID_KEYSTORE_PASSWORD`,
`ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`; without them the job signs
with a throwaway debug key and warns.

The version in the tree is `neoVersion` in `android/gradle.properties`, used
by local builds; `make android-apk ANDROID_VERSION=1.2.3` overrides it.
