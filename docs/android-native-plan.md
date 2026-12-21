# Native Android client plan

Replace the previous Android WebView client in **one in-place APK
update** after parity and migration tests pass. Keep the package
`org.thenets.mumbleneo`, signing identity, updater and Android 10 (API 29)
floor. Development builds can use the existing debug package. There is no
second public app, client selector or intermediate release to install.

Someone who knows the [iPhone app](ios.md) should be able to join, speak,
message, change settings and use cameras on Android with the same steps,
screen hierarchy, control positions, defaults and failure recovery. Use
Android Back, permissions, keyboard, accessibility and audio routing.
The reference is the phone UI in [ios/Sources](../ios/Sources/) and the
shared behavior in [macos/Sources](../macos/Sources/). Record the reference
revision with each set of comparison screenshots.

## What the user should see

| Surface | Behavior to match | Reference |
| --- | --- | --- |
| Join | Name, server, optional password with reveal and remember, Advanced token or link code, recent servers, swipe to forget. Keep the form through sync, focus the rejected field on failure. Show certificate questions over the form. | [JoinScreen](../ios/Sources/Join/JoinScreen.swift), [JoinCode](../macos/Sources/NeoUI/JoinCode.swift) |
| Home | Server title, settings and camera/chat actions, last message and unread badge, conditional cameras row, classic-client warning, indented channels, members and listeners. Tap to move or inspect. Long-press menus respect permissions and surface server refusals. | [HomeView](../ios/Sources/Call/HomeView.swift), [Menus](../macos/Sources/NeoUI/Menus.swift) |
| Member and self sheets | Avatar, comment, state, local volume/mute, Message, Whisper and Info. Edit your own avatar and comment. Support registration, fingerprint, linked keys and link codes. Show server, user and encryption details. | [MemberSheet](../ios/Sources/Call/MemberSheet.swift), [Dialogs](../macos/Sources/NeoUI/Dialogs.swift) |
| Chat | Channel, channel and below, and DMs. Conversation chips, per-conversation unread counts, online recipient picker, grouped Markdown transcript, mentions, five-line composer, Return/Send preference. Only mark the visible conversation read while chat is on top and the app is active. | [ChatScreen](../ios/Sources/Chat/ChatScreen.swift), [PhoneNavigation](../ios/Sources/App/PhoneNavigation.swift) |
| Voice dock | Keep it below every call screen, including settings and the composer. Preserve control order, status, notices, target picker and disconnect confirmation. Expand by tap or swipe for audio details. | [VoiceDock](../ios/Sources/Call/VoiceDock.swift), [DockPlan](../ios/Sources/Call/DockPlan.swift), [DockDetails](../ios/Sources/Audio/DockDetails.swift) |
| Cameras | Front camera first. Tap to toggle, hold to choose device or quality. Show mirrored preview first, then peers. Tap to enlarge, with other tiles below in portrait or beside in landscape. Include empty, denied and interrupted states. | [CamerasScreen](../ios/Sources/Call/CamerasScreen.swift), [CameraGrid](../macos/Sources/NeoKit/Camera/CameraGrid.swift) |
| Settings | Push Profile, Voice, Playback, Video, Text & Chat, Appearance, Identity, Tokens, Connection and Diagnostics in that order. Match visible controls, ranges, defaults and live effects. Include versions and notices. | [SettingsScreen](../ios/Sources/Settings/SettingsScreen.swift), [SettingsPane](../macos/Sources/NeoUI/SettingsView.swift), [Settings](../macos/Sources/NeoKit/Settings/Settings.swift) |

Follow [NeoUI colors and avatars](../macos/Sources/NeoUI/Theme.swift),
the grouped rows, spacing, badges, sheets and rounded dock. Check light,
dark and system themes, large text, reduced motion and TalkBack. Show
unread counts up to `99+`. Back dismisses the keyboard, sheet or current
screen first. At Home it backgrounds the call. Only confirmed disconnect
leaves it. A reconnect retains the call UI with a countdown and Retry Now.

Distinguish two short dock layouts. In landscape keep the controls and
drop the status row. With the keyboard open keep mute, deafen and talk
or level, hiding whisper and disconnect. Without the keyboard, a long
channel name takes priority over transport and then route text.

### Scope of the switch

Keep Android deep links, the ongoing call notification and unread count,
background voice, the app-info Updates entry and signed self-update. Use a
deep link to fill Join and confirm before leaving an existing call. Keep
automatic update offers on hold through connecting and reconnecting.

The iPhone milestone leaves out screen shares, attachments, recording,
positional audio and full moderation, ACL and admin dialogs. Preserve the
direct actions the iPhone menus already execute. Follow its later-milestone
messages for deferred dialogs. Wear OS, global shortcuts and a separate
tablet layout are outside this phone project.

The current server page can offer more than the phone
UI. Inventory actual losses, including watching shares, attachments,
Downloads, recording and admin tools. List each in the release notes with
its browser alternative. Resolve or explicitly accept any regressions
before shipping. Existing files in Downloads must remain untouched.

## Implementation

[Build and qualification instructions](android.md#building-from-source)
describe the Android implementation in this tree. The milestones below
are acceptance criteria. A working development APK does not establish
release readiness.

Keep the Android Gradle project. Use Kotlin and Jetpack Compose with a
single activity, a navigation stack, modal sheets and a shared call
scaffold. Match the Swift behavior through tests. Keep a single source
of call state across navigation, rotation and activity recreation.

| Owner | Responsibility |
| --- | --- |
| Compose and screen models | Render immutable state from Kotlin `StateFlow`, collect actions, manage focus, sheets, Back and keyboard insets. Never open a connection or microphone from a composable. |
| Kotlin session controller | Implement the [Engine](../macos/Sources/NeoKit/Engine.swift) operations with live and deterministic fake adapters. Reduce ordered events, correlate requests, own roster, chat, settings, permissions, blobs and reconnect intent. |
| Android service | Give [VoiceService](../android/app/src/main/kotlin/org/thenets/mumbleneo/VoiceService.kt) ownership of the live call and media lifetime. Bind the UI to it. Drive notices, locks and updater busy state from the same session. |
| Rust libneo and JNI | Reuse the native socket build of [neo-ffi](../core/neo-ffi/) and the [libneo contract](libneo.md) for discovery, QUIC, WebSocket fallback, authentication, encryption, reconnect, blobs and camera control. Generate Android protobuf types from [neo](../proto/neo/v1/neo.proto) and [libneo](../proto/libneo/v1/libneo.proto). |
| Android media | Capture and play audio, apply processing, gate, encode, buffer and mix. Capture, encode, decode and present video. Keep media frames off the Compose state stream. |

Rust is the Android backend on this branch. Other clients retain
their current defaults. Port the host logic in NeoKit, NeoAudio, NeoLive
and NeoVideo that the core does not supply. No protocol change is planned.

## Delivery order

Start with two short proofs, a live native connection and an upgrade
from the released app. Keep the release build unchanged during development.
The UI can progress against the fake engine as soon as the Kotlin contract
exists. Camera work can start once the media lifecycle and live call work.
Run each feature's tests as it lands, then repeat the complete suite on
the release candidate.

### 1. Prove the core on Android

Capture the reference Join, Home and reconnect screens first. Map the
iPhone accessibility identifiers to Compose test tags. Port the matching
[fake scenarios](../macos/Sources/NeoKit/Fake/FakeScenario.swift) and
make the same screens work with both engines. Start the Android test
transport here so every milestone can use the shared native suite.

Extend the existing [compile check](../core/scripts/check-android.sh) to
build and package a JNI library for `arm64-v8a` and `x86_64`. Pin the NDK
and Rust toolchain, wire Gradle inputs and link the Rust archive once.
Package the locked `rustls-platform-verifier` Android component, preserve
its JVM classes through R8 and initialize it with the application context
before discovery. Exercise the minified APK as well as debug.

Use an app identity in [Android Keystore](https://developer.android.com/privacy-and-security/keystore).
Supply P-256 SPKI and the required 64-byte P1363 signatures through the
[existing callback](../server/cmd/libneo/libneo.h). Test both handshake
and media key signing against the server. Fail visibly on key access
errors. Never silently replace an established key.

Copy borrowed callback buffers before returning. Serialize control events,
bound media queues, handle concurrent senders and keep callbacks independent
of the UI. Do not re-enter libneo from callbacks. Drain and free off the UI
thread before releasing JNI references. Ignore late work from old sessions.

**Exit** — A minimal native Join → Home → Disconnect works on a real server
on both ABIs. Verify public trust, first-use approval, saved pin, refusal of
a changed untrusted certificate, QUIC, forced relay, UDP-blocked fallback,
wrong-password retry and a repeat join after process restart. The same
identity returns. Repeat start/stop under callback load.

### 2. Prove the in-place upgrade

Build the old and new APKs with the same test signer and package, increasing
the versionCode. Prepare real data in the old app before installing over it.
Repeat with a release-signed candidate before publication.

- Preserve [ConfigStore](../android/app/src/main/kotlin/org/thenets/mumbleneo/ConfigStore.kt)
  server order, last address and HTTPS pins. Preserve updater preferences,
  skipped version and both channel build counters. Normalize addresses with
  the existing Android rules. Convert colon-separated pins to bytes and
  verify round trips. Never pin rotating QUIC certificates.
- Prefill the native form from the last server. Avoid automatically joining
  as a new guest on upgrade. Document which web-only preferences reset,
  including per-origin settings and remembered credentials. Do not import
  arbitrary web storage into the native settings store.
- The [web private key](../web/src/net/identity.ts) is non-exportable and
  scoped to an origin. A native install gets a new key, as on iPhone. For
  each registered server, use the existing one-time account link flow.
  Explain that joining replaces the old session and the device fingerprint
  changes. Any privileges assigned directly to the old fingerprint need
  separate review by the server operator.

**Proposed recovery for an Android-only account**

1. Offer **Recover previous account** from Join, including for a manually
   entered address that has fallen out of Recents. Confirm the server
   before proceeding. Never trigger recovery from a deep link alone.
2. Prototype a migration-only WebView using the original profile and exact
   HTTPS origin. Limit it to account recovery. Keep all normal screens and
   calls native. Use the existing trust rules, block other origins and
   disable media, downloads, popups and the desktop bridge. Verify that the
   old identity exists before trying to use it.
3. Authenticate with the stored identity in that context. Confirm the
   account, request a [one-time code](../server/internal/state/handle_registration.go)
   and end the recovery session. Redeem it with the native key on the same
   server. Keep codes out of logs, persisted settings and analytics.
   Never extract, delete or automatically revoke the old private key.
4. Mark recovery complete for that server only after native sync confirms
   the expected account. On failure leave it retryable. Also allow a code
   from another linked device through Advanced. If no usable key remains,
   explain that the server operator must help recover access.

The critical test is an upgrade **without any preparatory step** from a
phone that holds the only registered key. Prove this on device before
relying on the helper. A release with zero WebView code would instead
require linking another device before upgrading or operator assistance.

**Exit** — Test fresh install, guest, registered-only server, multiple
origins, changed pin, invalid and expired codes, cancellation, process
death during linking and an already-linked account. After successful
linking, verify the [same server user ID and new key](../server/internal/session/registration_test.go)
and a cold rejoin without a code. Retrying an interrupted migration must
check the existing native identity before asking for a new code.

### 3. Build the call UI and voice together

Port the [state reducer](../macos/Sources/NeoKit/State/Reducer.swift) and
[restore plan](../macos/Sources/NeoKit/Live/Restore.swift). Keep stable
identities across new session numbers. Restore mute/deafen, valid listens,
last channel, comment and resolved targets independently. One denied listen
must not drop mute. Clear stale talk indicators and held buttons on loss.

Use AudioRecord and AudioTrack with dedicated workers and pinned libopus.
Adapt actual route formats to the 48 kHz pipeline. Port [20 ms gate
decisions](../macos/Sources/NeoAudio/Gate.swift), pre-roll rules, end of
speech, per-speaker jitter buffers, loss handling, gain and mixing. Match
voice activity, push-to-talk, push-to-talk-and-mute, whisper and shout.
Stop the previous target before changing it. Release on touch cancellation,
focus loss, background, interruption and disconnect.

Start the appropriate [foreground service](https://developer.android.com/develop/background-work/services/fgs/service-types#microphone)
while visible. Support listen-only when permission is pending or denied,
including recovery after a Settings grant. Handle audio focus, interruptions,
speaker/earpiece, wired and Bluetooth routes. Expose available input,
output, echo cancellation and noise suppression controls truthfully.
Use Android route choices in place of Apple's system pickers. Stop locks,
media and notifications on terminal exit. Do not resurrect a call after
process death.

**Exit** — Two-way encrypted voice with Chromium passes over both transports
and after a server restart. Verify silence when muted or a hold ends,
deafen behavior, target isolation, channel changes, screen lock, notification
return and headset changes on a physical phone.

### 4. Complete conversations, profiles and settings

Implement the remaining rows of the screen table against the same live
and fake model. Match stable peer identity for DMs, unread focus rules,
permissions, local volume, voice target editing and hash-verified avatar
and comment caching. Keep server secrets protected separately from ordinary
preferences. Apply settings as edited and reload them after restart.

**Exit** — Verify every pane against the iPhone controls and the effect of
each edit. Exercise DMs across reconnect, mentions, denied actions, link
creation, account registration, avatar changes and long comments against
the web client. Confirm every call screen still exposes the right dock.

### 5. Add camera send and receive

Use Android Camera2 for capture and pinned libvpx for VP9. Implement the [host
camera contract](libneo.md#what-the-host-must-implement), including layer
orders, keyframes, per-sender decoder reset, presentation timing and watch
sets based on visible tile sizes. Match the iPhone orientation policy.
Stop capture on background or interruption. Pause subscriptions after
10 seconds hidden, restore viewers on return and require a tap to resume
local capture. Reapply desired subscriptions after reconnect.

**Exit** — Synthetic and real cameras send and receive with web peers.
Check switching, rotation, enlargement, quality, loss, reconnect, denied
permission and no camera. Verify voice continues during each transition.

### 6. Qualify and release once

- Port [dock and navigation tests](../ios/Tests/DockAndNavigationTests.swift)
  to JVM tests. Use all eight [fake scenarios](../ios/Sources/App/LaunchOptions.swift)
  in debug builds. Compare matched iPhone and Android screenshots for each
  screen, sheets, both themes, compact layouts and failure states. Check
  control order and behavior alongside the images.
- Add an ADB transport to [native-e2e](../web/integration/native-e2e.mjs).
  Mirror the [iPhone suite](../ios/test/e2e-voice.mjs) with two emulators,
  Chromium and the real server. Use an emulator-reachable TCP **and** UDP
  endpoint. Provide debug-only, app-private test commands, synthetic tone,
  silent playback, recorded mix, test camera and screenshots. Verify these
  hooks are absent from release.
- Keep `make android`, `android-test`, `android-lint` and `android-apk`.
  Add instrumented UI, upgrade and `android-e2e` targets. Wire the gate,
  affected-file selection and Android workflows to Android, Rust, ABI,
  schemas and shared harness changes. Require executed results on a
  provisioned runner for release.
- Test API 29 and a current Android version, physical arm64 and emulator
  coverage, [16 KB page compatibility](https://developer.android.com/guide/practices/page-sizes),
  and sustained camera plus voice for heat, audio dropouts and battery use.
  The old APK is ABI-independent. Before publishing, cover supported 32-bit
  installs or restrict distribution by ABI, including the old updater's
  [universal fallback](../dist.toml). Never offer an incompatible APK.
- Verify release signing, increasing versionCode, updater checks and
  installation, notices for all JVM and native dependencies, docs and
  [Android capture scripts](../scripts/shots/android.mjs). Replace the old
  client and its bridge only after the checks above pass. If rollout fails,
  stop promotion and issue a higher-version fix that preserves both data
  stores. Never require uninstalling or clearing storage to recover.
