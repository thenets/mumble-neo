# The Android app

The native phone client in this tree runs on Android 10 (API 29) or
later on arm64 and x86-64. It follows the [iPhone app](ios.md) and uses
Jetpack Compose, Rust [libneo](libneo.md), Opus, RNNoise and VP9. The
[parity and upgrade checklist](android-native-plan.md) governs the single
in-place switch. Test builds use a separate debug package.

## Installing

The APK is published on [dist.thenets.org/mumble-neo/](https://dist.thenets.org/mumble-neo/)
([release.md](release.md)); from then on the app updates itself
([Updates](#updates)). CI's tag workflow also attaches it to each `v*`
release as `mumble-neo-<version>.apk`, with a `.sha256` beside it
([Releasing](#releasing)). It is not in an app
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

## Upgrading from the WebView app

Install the update over the existing app. **Keep the app installed and
do not clear its data.** Your previous servers, certificate pins and
update preferences stay on the device. Enter passwords and tokens again.
The old page's theme, device selections and other web settings do not
transfer. Existing files in Downloads remain where they are.

1. Check the server address on Join. Use its original host and port,
   including when the address is no longer in Recents.
2. For a registered account, choose **Recover previous account** and
   confirm the server. Check the account name and choose **Link account**.
   Linking replaces the previous session. Repeat for each registered server.
3. If you have another connected device, you can instead generate a link
   code there and enter it under **Advanced**. If you have neither an old
   key nor another linked device, contact the server operator.

The old key is non-exportable and belongs to one HTTPS origin. Only the
recovery flow opens a WebView. It uses a local document with network loads
blocked to ask WebCrypto for signatures. A short-lived native connection
uses the old identity to request a one-time code. The client redeems the
code with its Android Keystore key and checks the registered user ID.
The old key stays in place. The new fingerprint may need new grants
where the server uses fingerprint-specific permissions.

## Joining a call

Enter your name and server, then choose **Join**. A `mumble-neo://` link
fills the form. Switching away from an active call requires confirmation.
Tap a channel to move, tap a member for their actions or hold a row for
more options. Chat supports channel, subtree and direct messages. The
voice dock stays with you across Chat, Cameras and Settings. Back at Home
puts the call in the background.

### Certificates

For a self-signed server, compare the displayed SHA-256 fingerprint with
one obtained from its operator. Accepting it saves the HTTPS pin for
that address. If it changes, stop and verify why before forgetting the
old pin and joining again. Discovery supplies the rotating QUIC hashes.
The client can also use the WebSocket relay.

### Background voice

The foreground service owns the call, audio devices, wake locks and
notification. Allow microphone access for speaking. With permission
denied you can still listen. On Android 13 and later, allow notifications
to see the ongoing call status and unread count. Use the dock for mute,
deafen, push-to-talk and voice targets. The mic does not have a global
push-to-talk shortcut. Confirm disconnect to leave the call.

### Camera

Tap the camera control to start or stop sending. Hold it for device and
quality options. Tap a tile to enlarge it. Moving to the background stops
local capture and pauses remote subscriptions after a grace period.
Return and tap to resume sending. Android uses Camera2 and libvpx.

### Phone scope

Use the server's browser client to view screen shares, exchange file
attachments, save downloads, record calls or use the full admin and ACL
tools. The previous Android shell could expose those web features. The
phone client has a smaller moderation menu. Positional audio, global
shortcuts and a tablet-specific layout are outside this milestone.

## Where data lives

Recents and pins retain their original ConfigStore format. Native settings
use private app preferences. Android Keystore holds the installation's
signing key and a separate encryption key for saved passwords and tokens.
Downloaded avatar and comment blobs use a bounded cache with SHA-256
verification. Clearing app data or uninstalling discards the local identity.

## Updates

The app updates itself from the manifests dist.thenets.org publishes per
channel ([release.md](release.md); the format and how a client checks it
are the dist repo's `docs/manifest.md`). It is distributed outside any
store, so the updater is the app's own, in the standard way for a
sideloaded app: it downloads the APK and hands it to Android's
`PackageInstaller`, and Android asks the user to confirm.

| Channel | Manifest |
|---|---|
| Stable (the default) | `https://dist.thenets.org/mumble-neo/stable/manifest.json` (+ `.sig`) |
| Beta | `https://dist.thenets.org/mumble-neo/beta/manifest.json` (beta also offers newer stable releases) |

- Open **Settings → Connection → Updates** in a call, or use the gear
  in Android’s **Settings → Apps → mumble-neo**. The dialog shows
  your channel, daily check preference, previous result and **Check now**.
- **When:** while the app is in the foreground, at most once a day (on
  resume, and re-evaluated hourly while it stays open), and on **Check
  now**. There is no background job: an app nobody opens has nothing to
  update for, and Android's background limits make a periodic job costly
  for no gain here.
- **What is checked**, in this order, before anything is installed:
  1. the manifest's ed25519 signature over its exact bytes, with the site's
     public key compiled into the app (`core/UpdateVerify.kt`); a mismatch
     is retried once after 3 s (a publish caught half-way), then refused;
  2. `schema` 1, `app` `mumble-neo`, the channel asked for, and a release
     `build` at least as high as the last verified build for that channel;
  3. the APK: platform `android`, kind `apk`, the device's arch first,
     else `universal`; an https URL; its `android.package` must be this
     app's (`org.thenets.mumbleneo`), else the whole manifest is refused;
  4. newer when its `android.version_code` is greater than the installed
     versionCode;
  5. after the download: the byte count, the SHA-256 and the file's own
     ed25519 signature. Any mismatch deletes the file and installs nothing.
     The bytes are hashed once more as they are streamed into the install
     session.

  Android then checks the APK's signing certificate itself: an update
  installs only over an app signed with the same key ([signing](#signing)).
- **A channel with nothing on it** answers 404 (Stable, until something is
  promoted to it): the automatic check stays quiet (a log line), and the
  dialog says "No releases on the Stable channel yet."
- **A call is never cut.** An update found by the automatic check while
  you are connecting, connected or reconnecting is held, and
  offered when the call ends. **Check now** offers it at once, and the
  offer then says that installing disconnects you from the server: Android
  replaces the running app, which cannot resume the session (the same rule
  as the macOS app and, in spirit, the web client's
  `web/src/update/decide.ts`). **Skip this version** stops the automatic
  check offering that versionCode; **Check now** still shows it.
- **Installing:** the first time, Android's per-app **Install unknown apps**
  permission is needed: the app explains, opens that screen, and goes on
  when you come back with **Allow from this source** on. The download goes
  to the app's cache (`cache/updates/`), resumes a partial file with an
  HTTP Range request, and older downloads there are removed. Android then
  shows "Do you want to update this app?"; after **Update** the app closes
  and is replaced. Android does not reopen it, so a notification
  "mumble-neo updated" (tap to open) appears, when notifications are
  allowed.
- **Off in debug builds** (`make android`) and in every test: nothing
  touches the network. A debug build is turned on, and pointed elsewhere,
  only by launch extras, which a release build ignores:

  | Extra | |
  |---|---|
  | `neo.updater` (boolean) | `true` runs the updater in a debug build |
  | `neo.update_base` | the site's base URL instead of `https://dist.thenets.org` (http allowed: a debug build may use plain http to `10.0.2.2`, `127.0.0.1` and `localhost` only, through a debug-only network security config) |
  | `neo.update_key` | the base64 public key to trust instead of the site's (a throwaway `dist keygen` key) |

  The dialog then names the override.

**Permission:** `REQUEST_INSTALL_PACKAGES`, needed to hand an APK to
`PackageInstaller` at all; Android still asks the user for each install (the
app does not declare `UPDATE_PACKAGES_WITHOUT_USER_ACTION`, and sets
`USER_ACTION_REQUIRED`). The session's status comes back to a receiver that
is not exported (`UpdateReceiver`) through a mutable `PendingIntent`
(required from API 35); Android's confirmation is launched only while the
app is in front, as the platform recommends. No `FileProvider` is
involved: a session streams the bytes.

**Ed25519:** the platform has it only from API 33, and the app supports 29.
The app uses BouncyCastle's low-level `org.bouncycastle.math.ec.rfc8032.Ed25519`
(`bcprov-jdk18on`): the best-known Java implementation, maintained, and
strict where it matters (it refuses a non-canonical S, as Go's
`crypto/ed25519`, dist's own verifier, does). R8 keeps only that class and
what it uses; its jar's Java resources are not packaged, and a rule in
`proguard-rules.pro` drops its no-op "crypto services constraints" check.
**Tests:** the decisions are plain Kotlin with JVM tests (`core/Update*.kt`,
`src/test/.../Update*Test.kt`): RFC 8032 vectors; a manifest, signature and
small artifact made with the real `dist` tool and a throwaway key
(`src/test/resources/update/`); the real beta manifest of 0.1.0 checked
with the site key; tampering, a non-canonical S, wrong schema, app,
channel, package or URL scheme; artifact choice; the check and the
resumable download against a local HTTP server (404, a bad signature
retried once, Range honoured and ignored, a corrupt or oversized file);
the daily schedule; holding during a call; skipping.

### Testing an update (emulator, debug builds)

Two debug builds share the machine's debug key, so the newer one installs
over the older. A throwaway dist key signs a local site; the site's own key
is never used:

```sh
export ANDROID_HOME=~/Library/Android/sdk JAVA_HOME="$(/usr/libexec/java_home)"
android/scripts/gradle.sh -PneoVersion=0.1.0 assembleDebug && cp android/app/build/outputs/apk/debug/app-debug.apk /tmp/upd/old.apk
android/scripts/gradle.sh -PneoVersion=0.2.0 assembleDebug && cp android/app/build/outputs/apk/debug/app-debug.apk /tmp/upd/mumble-neo-0.2.0.apk
dist keygen --key /tmp/upd/test.key
# app.toml: dist.toml's [[artifact]] for the APK, with [android] package = "org.thenets.mumbleneo.debug"
dist publish --config /dev/null --key /tmp/upd/test.key --app-config /tmp/upd/app.toml \
  --version 0.2.0 --build 2 --channel beta --remote /tmp/upd/site --base-url http://10.0.2.2:8765 \
  /tmp/upd/mumble-neo-0.2.0.apk
(cd /tmp/upd/site && python3 -m http.server 8765 --bind 127.0.0.1) &
emulator -avd <avd> -no-window -no-audio -no-snapshot &
adb install /tmp/upd/old.apk
adb shell am start -n org.thenets.mumbleneo.debug/org.thenets.mumbleneo.MainActivity \
  --ez neo.updater true --es neo.update_base http://10.0.2.2:8765 \
  --es neo.update_key "$(dist pubkey --key /tmp/upd/test.key)"
```

Then Updates → Beta → Check now → Install → allow the source → Update; `adb
shell dumpsys package org.thenets.mumbleneo.debug | grep versionCode` shows
2000. Done this way on an Android 16 (API 36) emulator: 0.1.0 → 0.2.0 →
0.3.0 (the second time through the App info gear, with the "updated"
notification opening 0.3.0); a manifest checked against the wrong key was
refused, and an APK changed on the server after publishing was refused on
its SHA-256 and deleted. Not exercised on a device yet: holding an update
during a real call (unit-tested), a release-key update, and the flow on
Android 10-12.

## Building from source

Install rustup, a C/C++ build environment, make, curl and unzip. The
Linux bootstrap can provision a JDK and SDK. On macOS set `JAVA_HOME`
and `ANDROID_HOME` to an existing JDK 21+ and Android SDK. The SDK
script checks platform 37.0, build tools 37.0.0, NDK 28.2.13676358 and
Rust 1.98.0 with both Android targets. Install adb and emulator images
separately for device tests.

```sh
make android-sdk
make android          # debug APK and JVM tests
make android-test     # JVM tests
make android-lint     # debug and release
make android-apk      # signed APK in android/dist/
```

The debug package is `org.thenets.mumbleneo.debug`. See
[screenshots](screenshots.md) for deterministic scenarios. The debug
transport reads test commands from the debug app's private directory.
Release builds exclude the transport and fake screens.

### Verification on dedicated emulators

Use two booted Android emulators with adb on PATH, user 0, Node,
Playwright and Chromium installed. The suite installs the debug APK,
stops test sessions, and runs against a disposable server. The emulator
host alias must reach the server over TCP and UDP.

```sh
make server
ANDROID_SERIAL=emulator-5554 make android-ui
ANDROID_SERIALS=emulator-5554,emulator-5556 make android-e2e
```

For an upgrade test, first install the old debug APK on a dedicated
emulator, register its WebView account on a test server and leave that
server last in Recents. Record the registered ID and old fingerprint.
Set `ANDROID_HOME`, choose a higher version and use the same debug signer.
The example values below are fixture inputs.

```sh
ANDROID_SERIAL=emulator-5554 make android-upgrade ANDROID_VERSION=1.2.3 \
  LEGACY_ADDRESS=10.0.2.2:8443 LEGACY_ID=1 LEGACY_NAME=Alice \
  LEGACY_FINGERPRINT="$OLD_FINGERPRINT"
```

The runner checks the prefilled server, drives the confirmation dialogs,
then force-stops the native app and rejoins without a code. Preserve the
server data until you check that both keys have the same user ID.
Before publication repeat with the real release signer, both supported
ABIs, API 29 and a current device. Include routing, lock-screen audio,
real cameras, interruptions, accessibility and the updater in that pass.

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
image ([CI](ci.md#releases-on-github)):

```sh
git tag v1.2.3
git push origin v1.2.3
```

`.github/workflows/android-release.yml` builds the APK with the tag's
version (versionName `1.2.3`, versionCode `1002003`: major × 1000000 +
minor × 1000 + patch) and attaches the APK under both arm64 and x86_64 manifest names with checksums
to the `v1.2.3` GitHub release. A pre-release tag (`v1.3.0-rc.1`) gets the same
versionCode as its final release, which therefore installs over it. The
project key comes from the Actions secrets `ANDROID_KEYSTORE_BASE64`
(`base64 -w0 mumble-neo.jks`), `ANDROID_KEYSTORE_PASSWORD`,
`ANDROID_KEY_ALIAS` and optionally `ANDROID_KEY_PASSWORD`. Tagged builds
stop if the keystore is missing. A manual run without a tag produces a
debug-signed artifact for testing.

The version in the tree is `neoVersion` in `android/gradle.properties`, used
by local builds; `make android-apk ANDROID_VERSION=1.2.3` overrides it.
