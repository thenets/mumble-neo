# The native iPhone app

`ios/` is **Mumble Neo for iPhone**: a native SwiftUI client, bundle id
`org.thenets.mumbleneo.ios`, iOS 18 and later, iPhone only (no iPad
layout). Like the [Mac app](macos.md), it does not show the server's web
page: it speaks mumble-neo's protocol itself through libneo, the server's Go
protocol stack built as a C library ([libneo.md](libneo.md)), and talks to
web users over end-to-end encrypted voice, on QUIC and on the WebSocket
relay.

Almost all of it is the Mac app's code. `ios/` is an xcodegen project with
one app target that links the library products of the SwiftPM package in
`macos/`: NeoKit (the engine, the model, settings, stores), NeoAudio (the
voice pipeline), NeoVideo (camera video), NeoLive (the live wiring), NeoUI
(the views) and NeoTestMode (test mode). LibNeo.xcframework and
NeoVpx.xcframework gain iOS slices next to the macOS one. What `ios/Sources`
adds is the phone's own screens, navigation and audio UI
([Architecture](#architecture)).

The scope is the Mac app's milestone 1: joining, the channel tree, chat,
voice (Opus, echo cancellation, the gate), whisper and shout, TOFU
certificates, restore after a reconnect, avatars and comments, identity and
link codes, and camera video. Screen sharing, attachments, moderation, ACLs
and admin, server status, recording and positional audio are later
milestones, as on the Mac. It has run only on the iOS simulator so far, and
it is not distributed ([Not there yet](#not-there-yet)).

## Building and running

Needs a Mac with Xcode and its iOS platform (an iOS simulator runtime), Go
(libneo) and xcodegen (`brew install xcodegen`). `ios/scripts/toolchain.sh`
says what is missing.

```sh
make ios         # the iOS slices of the xcframeworks, the Xcode project, a debug build for the simulator
make ios-run     # build, boot the simulator, install and launch the app (its stdout on this terminal)
make ios-test    # the package's platform-neutral tests, then the app's own, on the simulator
make ios-e2e     # the end-to-end suite on two simulators (below)
make ios-icons   # regenerate the app icons and the join screen's logo from design/icons/art.mjs (committed)
```

- **The xcframeworks:** `make ios-libneo` (`IOS=1 macos/scripts/libneo-rs.sh`,
  the Rust core; see [libneo](libneo.md))
  and `make ios-vpx` (`IOS=1 macos/scripts/vpx.sh`) add the `ios-arm64`
  (devices) and `ios-arm64-simulator` slices to
  `macos/build/libneo-rs/LibNeo.xcframework` and
  `macos/Frameworks/NeoVpx.xcframework`, keeping a current macOS slice. There are arm64 slices only, so there is no Intel
  simulator. `make ios` runs both.
- **The project:** `make ios-project` generates `ios/MumbleNeo.xcodeproj`
  from `ios/project.yml` on every build (git-ignored, never edited by hand)
  and copies `macos/Package.resolved` into it, so the app and the Mac app
  build against the same pinned swift-protobuf. The packages are cloned once
  into `ios/build/SourcePackages`; everything else xcodebuild writes goes to
  `ios/build/` too.
- **The version** comes from `ios/scripts/version.sh`, computed as
  `macos/scripts/bundle.sh` does: `NEO_VERSION` or the newest tag
  (`CFBundleShortVersionString`), `NEO_BUILD` or the commit count
  (`CFBundleVersion`).
- **The simulator** is the one named `IOS_SIM` (default `mumble-neo-ios`).
  `ios/scripts/sim.sh` creates it when it is missing (the newest iPhone Pro
  device type on the newest iOS runtime) and prints its UDID. Parallel work
  gives each lane its own: `IOS_SIM=mumble-neo-ios-2 make ios-test`.
- **`IOS_ENV`** is the app's environment for `make ios-run`, one
  `NAME=value` per word, handed over as `SIMCTL_CHILD_<NAME>`:
  `make ios-run IOS_ENV="NEO_FAKE=default NEO_SCREEN=chat"`.
- **`ios-test`** runs one shared scheme per test target of the package
  (`macos/.swiftpm/xcode/xcshareddata/xcschemes`; the list is
  `IOS_TEST_SCHEMES`: `NeoKitTests NeoAudioTests NeoUITests NeoVideoTests
  NeoLiveTests NeoTestModeTests`), then the app's own tests (`ios/Tests`:
  the launch switches, the dock's plan, navigation) in the generated
  project's `MumbleNeo` scheme. `IOS_APP_TESTS=0` skips the app's;
  `make ios-test IOS_TEST_SCHEMES=` runs them alone. Each scheme's log is
  `ios/build/test-<scheme>.log`.

Simulator builds are unsigned. A build for a device is signed
automatically by the team in `IOS_TEAM_ID` (`DEVELOPMENT_TEAM` in
`ios/project.yml`; no team is written in the repository):

```sh
make ios-install IOS_TEAM_ID=TEAMID IOS_DEVICE="My iPhone"
```

It builds the `MumbleNeo` scheme for `generic/platform=iOS` with automatic
provisioning, then installs the app with `xcrun devicectl` on the paired
iPhone `IOS_DEVICE` (a name or identifier from `xcrun devicectl list
devices`), over USB or Wi-Fi. Xcode asks Apple for the provisioning profile
of the bundle id, so it needs either an Apple ID of that team in Xcode
(Settings → Accounts) or an App Store Connect API key (`IOS_ASC_KEY`, the
`.p8` file, with `IOS_ASC_KEY_ID` and `IOS_ASC_ISSUER`). The phone must be
in Developer Mode and unlocked.

### Launch switches

Each is an environment variable (on the simulator,
`SIMCTL_CHILD_<NAME>`, which `IOS_ENV` sets), or a launch argument of the
same name (`xcrun simctl launch <udid> org.thenets.mumbleneo.ios -NEO_FAKE
quiet`). The list is also at the top of `ios/Sources/App/LaunchOptions.swift`.

| Switch | What it does |
|---|---|
| `NEO_FAKE=<scenario>` | Run on FakeEngine: `join`, `default`, `quiet`, `reconnecting`, `classic`, `name-taken`, `tofu`, `cameras` (`1` is `default`). Without it the app runs on the live engine. |
| `NEO_EPHEMERAL=1` | Keep settings, recent servers, pins, passwords and the identity key in memory only (no Keychain). Implied by `NEO_FAKE` and by test mode. |
| `NEO_IDENTITY_FILE=path` | Keep the identity key in this file instead of the Keychain (a path inside the app's container). |
| `NEO_APPEARANCE=light\|dark` | Force the colour scheme. |
| `NEO_SCREEN=<screen>` | Once joined, open a screen: `chat`, `dm` (a direct conversation with Alice), `settings`, `settings:<pane>`, `cameras`, `member` (Alice's card) or `member:<session>`. |
| `NEO_SETTINGS=1\|<pane>` | macOS's name for `NEO_SCREEN=settings` (or that pane). |
| `NEO_DIALOG=<kind>` | Open a dialog once joined (the kinds macOS's `NEO_DIALOG` takes). |
| `NEO_MIC_MODE=vad\|ptt\|ptt-mute` | Start in this transmit mode. |
| `NEO_ORIENTATION=landscape` | Turn to landscape at launch (a headless simulator has no rotate command). |
| `NEO_AUTOJOIN=1` | Press Join at launch in the scenarios that stay on the join screen (`tofu`: the certificate sheet; `name-taken`: the refusal under the name). |
| `NEO_DOCK=expanded` | Open the voice dock's audio details once joined. |
| `NEO_DEMO_VOICE=1`, `NEO_DEMO_CHAT=1` | Seed voice targets (the whisper control shows) or a conversation, for screenshots on FakeEngine. |
| `NEO_TEST_CAMERA=synthetic\|device\|off` | The camera: the synthetic test pattern (the default in test mode), AVFoundation's cameras (the default otherwise), or none (receive only). |
| `NEO_TEST_*` | Test mode ([below](#test-mode-and-the-end-to-end-suite)). |

## The screens

- **Join:** the phone's own form (server, name, password with Remember
  password, and under Advanced the admin token or account link code), with
  the recent servers under it (tap to fill the form, swipe to forget). It
  stays up through the connection, so a refusal (wrong password, name
  taken, unreachable) comes back with everything still typed in and the
  error under the field it concerns. An untrusted certificate asks in a
  sheet ([Certificates](#certificates)).
- **Home:** the channel tree with the people in each channel; your channel
  is highlighted and the talking rings are live. Tap a channel to move
  there, a person for their card. A Chat row on top (with its unread count)
  leads to the chat, and a Cameras row while someone in your channel has a
  camera on. The toolbar has Settings, the cameras and the chat. A long
  press opens the channel and user menus, filtered by your permissions
  (NeoUI's `Menus`, as on the Mac; moderation and admin entries say they
  come later).
- **A person's card** (a sheet): who they are, their comment and state, what
  you hear of them (local volume and mute), and Message, Whisper and Info.
  Your own card edits your comment and avatar.
- **Chat:** chips for the conversations (your channel's, and the direct
  ones, with their unread counts) and a button to message anyone online;
  the shared transcript and composer, with the voice dock under it. The
  composer grows to five lines and has a Send button; mention suggestions
  for the `@word` at the end of the text show in a strip above it.
- **Settings:** a list of the Mac's settings panes, each pushed as its own
  form: Profile, Voice, Playback, Video, Text & Chat, Appearance, Identity,
  Tokens, Connection, Diagnostics. There is no key recording: Shortcuts is
  not there (the phone has the talk button), nor Voice's push-to-talk key,
  nor the voice targets editor's key field. Text & Chat's send key is
  Return, or the Send button (Return for a new line). Connection has no
  Updates section.
- **Cameras:** the grid, full screen, your preview first, then your
  channel's cameras; tap one to enlarge it, the others in a strip beside it
  (under it in portrait). The toolbar's camera button turns yours on or off
  (hold it for front or back camera and the quality).
- **The voice dock**, at the bottom of every screen of a call: mute,
  deafen, the press-and-hold talk button in the two push-to-talk modes (the
  level in voice activity), a press-and-hold whisper button when voice
  targets exist (with a picker), and disconnect behind a confirmation.
  Above them: your channel (only the voice icon in the root channel, whose
  name is the home screen's title), the audio route's name, the transport
  and round trip, and the speaker/earpiece toggle on the built-in route; a
  long channel name keeps its room, the route's name and then the transport
  giving way. Swiped up (or its grabber tapped), the dock shows the audio
  details: the microphone, the system's route picker for the output,
  noise suppression and echo cancellation, the iOS microphone mode
  (Standard, Voice Isolation, Wide Spectrum; the system's picker, while
  voice processing runs) and a link to Settings › Voice. Swiped down, it
  folds them away. Notices go
  on top of it: listen only, with a button to the app's page in the
  Settings app, when the microphone is refused; "Audio was interrupted.
  Tap to resume." after an interruption the system did not end by itself.
  While the keyboard is up it folds to one row; in landscape it is one row
  too.

Leaving the foreground lets go of a held talk or whisper button.

## Audio

The pipeline (engine graph, voice processing, gate, Opus, playout, mixer) is
NeoAudio's, the same as on the Mac. What differs is behind the `AudioPlatform`
seam: `macos/Sources/NeoAudio/AudioSession.swift` is the iOS side,
`AudioPlatform.swift` the shared types and the decision table for the
session's notifications.

- **The session:** category `playAndRecord`, mode `.default`, with
  Bluetooth HFP (a headset's microphone) and A2DP (stereo output when the
  input is not the headset) allowed. Mode `.voiceChat` is not used: it
  turns the system's voice processing on for the whole session whatever the
  settings say, so "echo cancellation off" would be impossible. With
  `.default` the engine enables voice processing itself exactly when echo
  cancellation or noise suppression is on, the same code as on the Mac.
- **Formats:** 48 kHz and a 10 ms I/O buffer are preferred; the hardware
  may give something else (a Bluetooth HFP route runs at 16 kHz), and the
  engine reads the real formats.
- **Activation:** before each engine build; released with
  `notifyOthersOnDeactivation` when the audio stops, so other apps' audio
  comes back.
- **Devices:** the inputs are the session's (built-in, headset,
  Bluetooth), chosen by UID in Settings › Voice or the dock's details; a stored input that is
  not connected falls back to the system's choice with a note. Outputs
  cannot be chosen by the app on iOS: the route decides (the system's
  route picker, in the dock's details, changes it), and the app's own
  choice is loudspeaker (the default) or earpiece, on the built-in route
  only. That
  choice is not saved.
- **Route changes** rebuild the engine only when the route's ports or the
  chosen input moved (the same signature check as the Mac's device
  listener); the app's own category change never does.
- **Interruptions** (a call, Siri, an alarm) suspend the engine. When the
  system ends one with its "should resume" hint, the audio resumes by
  itself; otherwise the dock offers to resume. A media-services reset
  rebuilds the engine.
- **Background:** `UIBackgroundModes: audio` keeps the voice going with
  the screen locked or another app in front; nothing stops the audio when
  the app leaves the foreground.
- **The microphone permission** is asked when the audio first starts, at
  the first join; until it is answered, and if it is refused, the call goes
  on listen only. Coming back to the app with the permission granted in the
  Settings app opens the microphone.

## Camera

`AVCameraDevices` (NeoVideo) on the iPhone lists the front and back cameras
(and a USB camera where the device takes one), the front one first and by
default. The send loop, VP9 and the viewers are the Mac's
([macos.md](macos.md#camera-video)).

- **Orientation** is fixed when the camera opens: held upright the phone
  sends portrait (720x1280), held sideways landscape. Later turns that keep
  that shape (upside down, the other landscape side) are followed; a turn
  to the other shape is not, and the picture stays as it was until the
  camera is turned off and on again. The core plans its layers from the
  size, and the encoders are made for it.
- **An interruption** (the app going to the background, another app using
  the camera, the phone too hot) turns the camera off with a message saying
  why.
- **In the background** the app also stops receiving others' cameras (10 s
  after it leaves, as a hidden window does on the Mac), and starts again
  when it comes back.
- **Permission:** `NSCameraUsageDescription`; asked the first time a camera
  opens.

## Where data lives

- **Settings, recent servers, local volumes, TOFU pins:** the app's
  `UserDefaults`, one JSON blob per key, the same keys and settings schema
  as the Mac app ([macos.md](macos.md#where-data-lives)).
- **The identity key:** the Keychain, a generic password with service
  `org.thenets.mumbleneo.ios.identity`.
- **Remembered passwords:** the Keychain, service
  `org.thenets.mumbleneo.ios.password`, one item per server.
- **Avatars and long comments** (blobs, by SHA-256): `Library/Caches/blobs`
  in the app's container, which is not backed up and which the system may
  purge (memory only with `NEO_EPHEMERAL` and in test mode).

The names come from `ClientIdentity` (NeoKit), which also gives the client
name the server sees, "Mumble Neo for iPhone", and the OS string ("iOS
18.1.0"). Identities are per app, as on the Mac: a web or Mac identity
cannot be moved here; link the account with a link code (create it in the
other client, enter it under Advanced on the join form; see
[macos.md](macos.md#identity-encryption-details-server-and-user-info)).

## Certificates

The policy is the Mac app's, unchanged: a certificate the system verifies
is accepted silently, a self-signed one is shown with its fingerprint once
and pinned on a yes, a changed one is refused loudly
([macos.md](macos.md#certificates-tofu)). The question is NeoUI's
`TofuSheet`, as a sheet over the join screen. Pins are kept with the live
engine; a fake run keeps them in memory.

## Architecture

```
ios/Sources   the app target: App/ (entry, AppContext, EngineFactory, LaunchOptions, PhoneNavigation, RootView),
              Join/, Call/ (home, voice dock, member sheet, cameras), Chat/, Settings/, Audio/ (PhoneAudio, DockDetails),
              Shared/, TestMode/ (PhoneTestModeHost)
──────────── the SwiftPM package in macos/ (library products) ────────────
NeoTestMode   test mode's words, shared with the Mac app
NeoUI         SwiftUI views, with phone layouts where the Mac's do not fit
NeoLive       LiveStack: the voice port, AudioBridge, CameraBridge
NeoVideo      AVFoundation capture, VP9 (libvpx), send loop, viewers
NeoKit        Engine, LiveEngine, FakeEngine, AppModel, settings, stores, ClientIdentity
NeoAudio      AVAudioEngine, gate, Opus, playout, mixer; AudioPlatform (AVAudioSession on iOS)
COpus, NeoProto, NeoVpx
──────────── C ABI: libneo.h (LibNeo.xcframework, iOS slices) ────────────
```

NeoApp (the macOS executable: AppKit, the toolbar, the key monitor, global
hot keys, notifications, Sparkle) is not used. The iPhone app has its own
counterparts of the small parts of it that it needs: `LaunchOptions`,
`EngineFactory` and `AppContext` (the live stack or FakeEngine, the stores,
the blob cache), and a copy of the transmit keys binding for test mode.

The platform seams in the shared code:

- **`AudioPlatform`** (NeoAudio): the macOS side is the CoreAudio HAL
  (`Devices.swift`), the iOS side AVAudioSession (`AudioSession.swift`).
  `AudioController` adds the microphone permission, interruptions and the
  speaker choice on iOS ([Audio](#audio)); `PhoneAudio`
  (`ios/Sources/Audio/PhoneAudio.swift`) shows them.
- **`ClientIdentity`** (NeoKit): the client name, the OS string, the
  Keychain services and the blob cache's folder per platform. The macOS
  values are frozen (existing installs find their keys under them).
- **`TestModeHost`** (NeoTestMode): what test mode needs from the app
  around it (the window id, focus, quitting). The Mac's is
  `NeoApp/TestModeHost.swift`, the iPhone's `PhoneTestModeHost`.
- **`openNeoSettings`** (NeoUI's `Platform.swift`): what opens Settings.
  On the Mac, SwiftUI's Settings scene; the iPhone app sets it to push its
  own settings screen.

## Test mode and the end-to-end suite

Test mode is the Mac app's (`NeoTestMode`, [macos.md](macos.md#test-mode)):
the same variables, `neotest` lines and commands, with the default name
`iphone-<pid>`. It implies `NEO_EPHEMERAL`, uses the synthetic camera, and
with `NEO_TEST_TONE_HZ` never opens the microphone (no permission prompt).
On the simulator:

- **The environment** goes through `SIMCTL_CHILD_<NAME>` (simctl hands it to
  the app without the prefix).
- **The lines** come back on the stdout of `xcrun simctl launch --console`.
- **The commands:** the simulator gives an app no stdin, so they go
  through a FIFO named by `NEO_TEST_STDIN`, in the `tmp/` folder of the
  app's data container.
- **`NEO_TEST_SILENT=1`** sends silence to the speaker after the recording's
  tap: the run plays nothing through the Mac's speakers, and
  `NEO_TEST_RECORD` still has what the app hears.
- **No window ids:** `neotest window id=main`; screenshots are of the whole
  simulator screen (`xcrun simctl io <udid> screenshot`).
- **`quit`** leaves the server and exits with 0 (an iPhone app has no
  terminate). Chat cues, notifications and the badge are reported, not
  played or posted.

`make ios-e2e` builds the app (and the server if it is missing), boots two
simulators, `IOS_SIM` and `IOS_SIM-2` (a simulator runs one instance of an
app, and the camera and identity steps run two), installs the app on both
and runs `ios/test/e2e-voice.mjs` through `web/integration/run.sh`. The
steps are the Mac suite's, from `web/integration/native-e2e.mjs`, in the
same order ([macos.md](macos.md#the-end-to-end-suite)): voice both ways
over QUIC with the ciphertext checks, chat, whisper and shout, a server
restart, the relay, identity, avatars and comments, push to talk with mute
and deafen, and camera video. The transport is `IosSimulator` in
`native-e2e.mjs`; the only difference in the steps is that the relay
step's app is quit after its step, so two simulators are enough. It takes
about two and a half minutes. `IOS_E2E_PORT` picks the server's port
(default: a free one). Screenshots land in `.gate/logs/ios-e2e/`
(and `ios-lane3-1`, `ios-lane3-5`, `ios-camera`).

To drive it by hand, with two booted simulators that have the app:

```sh
IOS_SIM_IDS=<udid>,<udid> E2E_TARGET=../../ios/test/e2e-voice.mjs web/integration/run.sh
```

In the gate, `ios-unit` (`make ios-test`) and `ios-e2e` are part of
`make gate` on a Mac with the toolchain; elsewhere (Linux, a Mac without the
iOS platform or xcodegen) each passes with a SKIPPED line saying what is
missing. Both hold `macos/build/xcframeworks.lock`, as `macos-unit` does,
so they never rewrite the xcframeworks at the same time. Changes under
`ios/` select them in `make test-changed` (`scripts/affected.mjs`). CI does
not run them (it has no Mac, [ci.md](ci.md)).

## Not there yet

- **Never run on a real iPhone.** Everything above was checked on the
  simulator only. Untested on a device: microphone capture and the
  permission prompt, Bluetooth and wired headset routes, the speaker and
  earpiece switch, real interruptions (a call, Siri), background audio
  under real suspension, Keychain persistence, the real cameras and
  rotation.
- **Not distributed.** An iPhone app cannot be sideloaded from the download
  site the way the Android APK is; it needs TestFlight or the App Store,
  and neither is set up. So it is not on dist.thenets.org, and there is no
  self-update (the store would do it).
- **No iPad layout**; iPhone only.
- **No push notifications and no CallKit:** the call does not show in the
  system's call UI, and nothing reaches you while the app is not running.
  Chat cues (the message beep, the join and leave chimes), local
  notifications for mentions and direct messages, and the app icon badge
  are not there either (the Mac's come from NeoApp); in test mode they are
  only reported.
- **No `mumble-neo://` links.**
- **Third-party notices** are not bundled in the app yet
  ([licensing.md](licensing.md#what-the-other-artefacts-still-need)).
- **The composer:** with Return to send, Shift-Return on a hardware keyboard
  sends too (there is no way to type a new line then); mention suggestions
  are only for the last word of the text; there is no Up/Down through what
  you sent before.
- **Screen sharing, attachments, moderation and admin, recording** and the
  rest of the Mac's later milestones: the same scope as the Mac app.
