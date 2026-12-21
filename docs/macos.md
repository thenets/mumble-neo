# The native macOS app

`macos/` is **Mumble Neo for Mac**: a native client in SwiftUI (with AppKit
where macOS needs it), bundle id `org.thenets.mumbleneo.mac`, macOS 15 and
later. Unlike the Tauri desktop app (`desktop-tauri/`), it does not
show the server's web page: it speaks mumble-neo's protocol itself, through
the server's own Go protocol stack built as a C library (libneo,
[docs/libneo.md](libneo.md)). It talks to web users over end-to-end
encrypted voice, on QUIC and on the WebSocket relay.

It is milestone 1: joining, the channel tree, chat, voice (Opus, echo
cancellation, the gate), TOFU certificates, restore after a reconnect, and
camera video ([below](#camera-video)). Screen sharing, attachments, moderation, ACLs and admin, server status,
recording and positional audio are later milestones.

The iPhone app ([ios.md](ios.md)) is built from the same SwiftPM package:
it links every library product here (NeoKit, NeoAudio, NeoVideo, NeoLive,
NeoUI, NeoTestMode) and only NeoApp, the macOS executable, and Sparkle
stay the Mac's. A change to the package is a change to both apps.

## Building and running

Needs a Mac with Xcode and Go (`macos/scripts/toolchain.sh` says what is
missing).

```sh
make macos       # libneo and libvpx xcframeworks, swift build, "macos/build/Mumble Neo.app" (ad hoc signed)
make macos-run   # build, then run it with its log on this terminal
make macos-dist  # universal (arm64 + x86_64) release build and a .dmg in macos/dist/
make macos-test  # swift test on the host (no Keychain, no devices)
make macos-e2e   # the end-to-end suite: only in the test VM (MACOS_GATE=1)
```

`make proto` regenerates `macos/Sources/NeoProto` (Swift protobuf) along
with the Go code; `make proto-swift-check` checks it is current. After a C
header is added to a target, run `macos/scripts/cache-guard.sh` before a
bare `swift build` (the make targets do): an incremental SwiftPM build keeps
a stale Clang module otherwise.

**Never run the app on a developer's Mac for testing.** It opens audio
devices (the microphone prompt), the camera (its prompt) and the Keychain
(the identity key, with a prompt per ad hoc signed rebuild). Use the `mumble-neo-mac` Tart VM, as for
the Tauri app ([desktop-tauri.md](desktop-tauri.md)); `make macos-test` is
safe on the host.

### Launch switches

Each is an environment variable, or a launch argument of the same name
(`-NEO_FAKE quiet`):

| Switch | What it does |
|---|---|
| `NEO_FAKE=<scenario>` | Run on FakeEngine: `join`, `default`, `quiet`, `reconnecting`, `classic`, `name-taken`, `tofu`, `cameras` (a Lobby full of synthetic cameras). Without it the app runs on LiveEngine. |
| `NEO_TEST_CAMERA=synthetic\|device\|off` | The camera: the synthetic test pattern (the default in test mode, and usable outside it), AVFoundation's cameras (the default otherwise), or none (receive only). |
| `NEO_EPHEMERAL=1` | Keep settings, recent servers, pins, passwords and the identity key in memory only (no Keychain). |
| `NEO_IDENTITY_FILE=path` | Keep the identity key in this file instead of the Keychain. |
| `NEO_DIALOG`, `NEO_SETTINGS`, `NEO_APPEARANCE`, `NEO_FRAME` | Open a dialog or a Settings pane, force light or dark, place the window (screenshots). |
| `NEO_TEST_*` | Test mode, below. |
| `NEO_UPDATER=1\|0` | Run the self-updater even in a debug build, test mode or a fake run; or never ([Updates](#updates)). |
| `NEO_UPDATE_FEED=<url>` | In Debug builds, check this http(s) appcast for an update test. Use `NEO_UPDATER=1` to enable the updater in Debug. |

## Where data lives

- **Settings, recent servers, local volumes, TOFU pins:** `UserDefaults`
  (`org.thenets.mumbleneo.mac`), one JSON blob per key (`mumble-neo:settings`
  holds the web client's settings shape, schema v13). A pin is the SHA-256 of
  the server's HTTPS certificate, per `host:port`; it is public, not a
  secret.
- **The identity key:** the Keychain, a generic password with service
  `org.thenets.mumbleneo.mac.identity`: the 32 raw bytes of a P-256 key.
  The private key never leaves Swift. Web identities cannot be moved here
  (WebCrypto keys are not extractable): link the account with a link code.
- **Remembered passwords:** the Keychain, service
  `org.thenets.mumbleneo.mac.password`, one item per server.
- **Updates:** `NeoUpdateChannel` (`stable` or `beta`) and Sparkle's own
  `SU*` keys (automatic checks, last check time, skipped version), all in
  the same `UserDefaults` domain.
<!-- lane 3.5: the blob cache -->
- **Avatars and long comments** (blobs, by SHA-256):
  `~/Library/Application Support/org.thenets.mumbleneo.mac/blobs/`, one file
  per blob named by its 64-hex hash, at most 64 MiB, least recently used
  evicted first (memory only with `NEO_EPHEMERAL` and in test mode). A file
  is checked against its name when read. Eviction deletes only regular files
  whose name is exactly a hash, directly in that folder (`CachePath.checked`):
  never a directory, a symlink or anything else found there.

## Certificates (TOFU)

The policy is the desktop apps' (`desktop-tauri/src/trust.rs`):

- a certificate the system verifies is accepted silently;
- a self-signed one is shown with its fingerprint the first time, and a
  yes pins it for the address;
- the pinned one is accepted silently from then on;
- a different one is refused with a loud warning. There is no one-click
  trust: the sheet offers to forget the old pin, and the next join asks
  about the new certificate;
- the server's rotating QUIC certificate is never pinned: libneo accepts it
  when `/api/v1/info`, fetched over the pinned HTTPS connection, lists it.

## Architecture

```
NeoApp    @main, AppDelegate, NSToolbar, status item, key monitor, EngineFactory, TestModeHost
NeoTestMode  test mode's words (TestMode*.swift), shared with the iPhone app
NeoUI     SwiftUI views (sidebar, chat, voice dock, join, settings, dialogs)
NeoLive   LiveStack: LibNeoVoicePort (NeoAudio <-> libneo), AudioBridge (LiveAudio over AudioController)
NeoVideo  camera video's media side: AVFoundation capture, VP9 (libvpx), send loop, viewers
NeoKit    Engine protocol, LiveEngine, FakeEngine, mapping, reducer and AppModel, settings,
          IdentityStore, TrustStore, PasswordStore, Restore, VoiceTargetSync, LibNeoClient
NeoAudio  AVAudioEngine (VPIO), gate, auto level, Opus, reorder, playout, PLC, mixer
COpus     libopus 1.5.2          NeoProto   swift-protobuf, generated
NeoVpx    libvpx 1.17.0 + dotnet/scripts/neo_vpx.c (NeoVpx.xcframework, macos/scripts/vpx.sh)
──────────── C ABI: libneo.h (LibNeo.xcframework, server/cmd/libneo) ────────────
```

Everything under NeoApp's line is shared with the iPhone app; the
platform differences sit behind a few seams (`AudioPlatform`,
`ClientIdentity`, `TestModeHost`, `openNeoSettings`;
[ios.md](ios.md#architecture)).

- **The Engine protocol** (`NeoKit/Engine.swift`) is everything below the UI,
  a port of `web/src/contracts/engine.ts`. `AppModel` binds it to the views.
  FakeEngine is the scripted one; LiveEngine the real one.
- **LiveEngine** (`NeoKit/Live/LiveEngine.swift`) works over `NeoCore`
  (LibNeoClient, or a fake in tests):
  - libneo's STATUS becomes `ConnectionStatus`; a failed attempt a
    `ClientError` (from the close code or the core's error code); an
    untrusted certificate an `.untrustedCert` event;
  - every forwarded `ServerMessage` either settles one of our requests (by
    req id, 10 s timeout) or goes through `SyncAssembler` (reset on
    HANDSHAKING) into `ServerEvent`s;
  - a mirror of the roster (the same Reducer) keeps the audio side bound
    (`LiveAudio`): own session, fingerprints, server mute and deafen,
    priority speakers, the bitrate from `max_bandwidth`;
  - after each sync, **Restore** re-sends what the server forgot: self mute
    and deafen, listening channels (only those with the same name and
    parent), your channel, your comment. Voice targets are re-sent by
    AppModel's `VoiceTargetSync` (bindings by fingerprint, resolved against
    the new roster).
- **Voice never crosses the main actor.** NeoAudio's TX thread calls
  `LibNeoVoicePort.sendVoice` → `neo_send_voice` (sealed on that thread, in
  order); libneo's `on_voice` goes to `LibNeoVoicePort.coreVoice` → the
  decode thread's lock-protected inbox. Core Audio threads never call libneo.
- **The audio engine never lives on the main actor.**
  `EngineHost` builds, rebuilds and stops it on its own serial queue. Device
  notifications (the HAL listener runs on that queue) and
  `AVAudioEngineConfigurationChange` (a `queue: nil` observer) only ask for a
  rebuild. Requests are debounced, so a burst becomes one rebuild, and run
  one at a time. A replaced engine's notifications are ignored, and a
  device-list change rebuilds only when the default or chosen devices moved.
  A failed rebuild is retried with a backoff, and a stopped engine's
  `AVAudioEngine` is destroyed only after a grace period (see Known issues).
  AVAudioEngine raises Objective-C exceptions for some failures. The engine
  is built inside `catchingObjC` (an `@try` in `NeoObjC`), so an exception
  becomes an error. The app sets `NSApplicationCrashOnExceptions`, so any
  other exception crashes where it is raised.
- **The identity key** is an `IdentityKey` (Sendable): libneo's sign
  callback runs on a Go thread and signs with it directly (P1363 r‖s).

<!-- lane 3.5: avatars and comments -->
### Avatars and comments

- **Blobs** (`NeoKit/Blobs/`): `BlobStore` (in the SwiftUI environment)
  loads a hash from memory, then the cache (`DiskBlobCache`), then the server
  through `LiveEngine.fetchBlob`, with at most 4 fetches in flight and one
  per hash; a failure is retried when asked for after 15 s or on the next
  connect, never in a loop. `Avatar` draws the picture by hash, with the
  initials on the user's colour as the placeholder.
- **Your avatar** (Server menu or your inspector card, *Change Avatar…*):
  choose or drop a picture, drag and zoom the round crop; `AvatarPipeline`
  (ImageIO; a port of the web's `avatarImage.ts`) fits it under the live
  `max_avatar_bytes` (WebP when ImageIO writes it, else JPEG, or PNG for
  transparency; quality, then size, stepped down) and uploads it with
  `putBlob` (purpose avatar). *Remove* sends `reset_avatar`.
- **Comments:** your editor has a Markdown preview and the byte count
  against `max_comment_length`; a comment longer than
  `inline_text_threshold` goes up as a comment blob. The inspector and the
  comment dialog fetch a comment that arrives as a hash; the hash wins over
  the inline text the roster still holds (a server announcing a long comment
  sends only its hash). Others' comments are read only, with *Reset comment*
  and *Reset avatar* for holders of Reset user content.
## Voice controls

<!-- lane 3.2 -->

- **Mic modes** (`micMode`): voice activity, push to talk, and push to talk
  and mute (no pre-roll). Settings > Voice, or the Mute button's menu; the
  voice dock shows a push-to-talk badge ("hold Space"), lit while held.
- **Keys** live in `NeoKit/Input/` as the web client stores them
  (KeyboardEvent.code, and an Electron accelerator for the global key), so a
  settings blob means the same keys on both. `TransmitKeys` is the port of
  `web/src/input/hotkeys.ts`: the push-to-talk key, held voice-target keys
  (the latest held wins, in any mic mode), M and D. `KeyCodes` maps macOS
  virtual key codes to KeyboardEvent codes (a shared table), `Accelerator`
  ports `accelerator.ts` and `ptt.rs`'s parse.
- **In the window** (`NeoApp/KeyMonitor.swift`, a local event monitor): the
  push-to-talk key (a modifier key such as Left Shift works), voice-target
  keys, M / D; ignored while a text view has focus; released when the window
  stops being key.
- **Everywhere** (`NeoApp/Hotkeys.swift`, Carbon `RegisterEventHotKey`, no
  Accessibility permission): the global push-to-talk key (`globalPttKey`),
  and the voice-target keys that do not type text on their own (F13, arrows,
  numpad; a letter stays window-only, since a hot key takes it from every
  app). A key another app holds is reported in Settings > Shortcuts.
- **Settings > Shortcuts** records keys (Esc cancels); while it listens,
  every hot key is off so it can record one of them.
- **Processing:** echo cancellation, noise suppression and AGC go to
  `AudioController`. macOS voice processing (VPIO) does echo cancellation
  and noise suppression together, with no switch for one alone: either
  setting turns it on, both off is the raw microphone; AGC is VPIO's.
- **Devices** are stored by UID and restored at launch; a saved device that
  is not connected shows as such, and the engine uses the default until it
  comes back.
- **Loopback test** (Settings > Diagnostics): voice to target 31, which the
  server sends back; the mic stays open while it is on, and leaving the pane
  ends it.
- **Status item:** idle, talking, muted or deafened, with the mic mode, mute,
  deafen, show, disconnect and quit.

## Test mode

For the VM suite (`macos/test/e2e-voice.mjs`), modelled on
`desktop-tauri/src/testmode.rs`. It implies `NEO_EPHEMERAL` (a fresh
identity per launch, no Keychain). The code is the `NeoTestMode` library,
shared with the iPhone app; `NeoApp/TestModeHost.swift` is the macOS part
(the window numbers, the chat desktop's focus, `NSApp.terminate`).

| Variable | What it does |
|---|---|
| `NEO_TEST_JOIN=host:port[/channel]` | Join at launch, then that channel. |
| `NEO_TEST_NAME` | The name to join with (default `mac-<pid>`). |
| `NEO_TEST_TRANSPORT=quic\|relay` | Dial only that path. |
| `NEO_TEST_TOFU=accept` | Trust a new self-signed certificate (never a changed one). |
| `NEO_TEST_TONE_HZ` | A sine instead of the microphone. Capture stays off (no permission needed), and the gate is manual: automatic audio opens only on voiced frames, and a steady sine is not voiced. |
| `NEO_TEST_RECORD=path` | Write the mixed output to a float WAV. |
| `NEO_TEST_SILENT=1` | Play nothing (zeros after the recording's tap); the iPhone suite sets it. |
| `NEO_TEST_STDIN=path` | Read the commands from this file (a FIFO) instead of stdin; the iPhone simulator gives an app no stdin. |

It reports on stdout, one `neotest <word> key=value …` line per event:
`started`, `window id=` (for `screencapture -l`), `status`, `untrusted`,
`trusted`, `connected session= transport= fallback=`, `channel`, `user`,
`left`, `talking session= name= on= context=`, `target`, `stats` (every 5 s),
`restore-failed`, `error`, `quit`. Lane 3.2 adds `ptt down= target=`, `mode
mode=` and `loopback on=`, answering the stdin commands `ptt down|up` (the
global key's path: real key events cannot be injected reliably into the VM),
`mode vad|ptt|ptt-mute` and `loopback on|off`. On stdin it takes `quit` (also when stdin
closes), `channel <name>`, `whisper <name>` / `whisper off`, `mute on|off`
and `deaf on|off`.
<!-- lane 3.5 --> Avatars and comments (`TestModeBlobs.swift`): `avatar <path>`
(centre crop, fit, upload), `avatar-dialog <path>`, `comment <text>` (`\n`
for a newline), `comment-dialog`, `inspect <name>`, `close-dialog`; it says
`avatar session= name= hash= bytes= decoded= cache=` once per user and
avatar loaded, `comment session= hash= bytes=` for a comment blob,
`avatar-uploaded hash= mime= px= bytes=` and `comment-saved via=inline|blob`. Run it by hand with a pipe on stdin:

<!-- lane 3.3: whisper, shout, listening, volumes -->
Also on stdin: `shout <channel>` / `shout off` (latch the voice target that
talks to that channel), `listen <channel>` / `unlisten <channel>`,
`volume <name> <0..2>`, `localmute <name> on|off`, `hold <id>` / `release
[id]` (a voice-target key down and up, through `AppModel.startWhisper`);
and on stdout `listening channels=<names|->`, `volume session= volume=
muted=`, `transmit target=`, `target id= channel=`.

**Whisper and shout.** `AppModel.startWhisper(target:)` / `stopWhisper()`
are what the voice-target hotkeys call; `setPushToTalk(_:)` is push to talk
through the same `TransmitArbiter` (a port of web `hotkeys.ts`), so
releasing one never cuts the other. The Whisper menu latches a target
(`whisperTarget`); "Whisper to <user>" (`whisperTo`) and `shoutTo` latch the
target that talks to exactly that user or channel, adding one if needed.
Local volumes are kept by fingerprint in `mumble-neo:local-volumes`
(coerced as the web does); users without an identity keep theirs for the
session. For screenshots on FakeEngine: `NEO_DEMO_VOICE=1` (sample targets,
listening, local volumes), `NEO_DEMO_WHISPER=<id>`,
`NEO_VOLUME_POPOVER=sidebar|inspector`.
<!-- end lane 3.3 -->

```sh
( sleep 30; echo quit ) | NEO_TEST_JOIN=127.0.0.1:8443 NEO_TEST_TOFU=accept NEO_TEST_TONE_HZ=1100 \
  "macos/build/Mumble Neo.app/Contents/MacOS/MumbleNeo"
```

**Camera video** (`NeoTestMode/TestModeCamera.swift`): the .NET clients' words
(docs/windows.md, "Camera video"): `camera on|off|state`, `camera quality
<q>`, `camera view <q>`, `camera device <id>|default`, `camera devices`,
`camera autoshow on|off`, `camera show|hide <name>`, `camera focus
<name>|off`, `camera tile <name> <w> <h> [scale] [hidden]`, `cameras`,
`camera frames`, `camera stats`; and on stdout `camera phase= share=
width= height= fps= quality= error=`, `camera-refused session= message=`,
`camera-frames session= frames= width= height= luma= mirrored=` (session 0
is your preview) then `camera-frames total=`, `camera-stats send_fps=
send_kbps= step= layers= view=`, `cameras grid= wanted= focus= blocker=`.
The camera is the synthetic test pattern unless `NEO_TEST_CAMERA=device`.

<!-- lane 3.4: identity, encryption, info, menus -->
## Identity, encryption details, server and user info

- **Identity** (Server menu or your own context menu, "Identity and linked
  devices…"; `NeoKit/Identity/IdentityModel.swift`, a port of the web's
  `IdentityDialog.tsx`): this Mac's fingerprint, registering yourself, a
  one-time link code for another device, and your account's keys (removing
  one asks twice; the last one cannot go).
- **Bringing a web account over:** WebCrypto keys cannot be exported, so
  create a link code in the web client (Identity and linked browsers), then
  enter it on the Mac's join form under Advanced ("Admin token or account
  link code"). It goes to libneo as `ConnectOptions.link_code`; the first
  join spends it, and the browser's session is replaced while both are
  online. The other way round works the same.
- **The admin bootstrap token** goes in the same field. It reaches the
  server as `ConnectOptions.admin_token` (libneo), which the first
  successful join spends: reconnects never send it again.
- **Encryption details** (`NeoKit/Info/EncryptionInfo.swift`, a port of
  `EncryptionDialog.tsx`): whether voice in your channel is end-to-end
  encrypted, every classic Mumble client on the server (your audience
  first, with how it reaches you), and this Mac's fingerprint. The Classic
  warning sheet (behind the chat's warning bar) lists who can hear you.
- **Server info** (`NeoKit/Info/ServerInfo.swift`): /api/v1/info as libneo
  fetched it for the connection (name, version, password, address, relay,
  the QUIC certificate's hashes and expiry, from `libneo.v1.ServerInfo`),
  the session's transport, and the server's limits.
- **User info** (`NeoKit/Info/UserInfo.swift`): UserStatsGet every 2 s, as
  the web dialog, plus Swift Charts of the last two minutes of ping, loss
  per interval and bandwidth.
- **Context menus** (`NeoUI/Menus.swift`, a port of `menus.ts`): filtered
  by the permissions the app knows, asking for a channel's permissions as
  the menu opens. Moderation and admin entries (kick, ban, ACL, channel
  editing, the ban and user lists) are shown where the web shows them but
  open nothing in M1: a toast says they come later.
- **Test mode** (`NeoTestMode/TestModeIdentity.swift`): `NEO_TEST_ADMIN_TOKEN`
  and `NEO_TEST_LINK_CODE` go into the join; stdin `register`, `linkcode`,
  `keys`, `admin` and `dialog <kind> [name]`; stdout `self`, `linkcode`,
  `keys`, `admin` and `dialog kind= window=`. The suite's identity step
  registers the app (the web side sees it registered), links a browser with
  the app's code, and joins a second app with the admin token.
<!-- end lane 3.4 -->

## The end-to-end suite

`make macos-e2e` (in the VM, with `MACOS_GATE=1`; the gate suite of the
same name) builds the app, and the server if it is missing, then runs
`macos/test/e2e-voice.mjs` through `web/integration/run.sh`, with the
browser harness (`harness.mjs`, `tap.mjs`, `e2ee-checks.mjs`):

1. **QUIC:** a headless Chromium web client and the app in Root. Each hears
   the other (tap.mjs on the web side; Goertzel on the app's recording, and
   its talking edge); the server relayed only ciphertext both ways; a
   screenshot of the live join.
2. **Whisper:** the app moves to another channel (the web user stops
   hearing it), then whispers to the web user (voice target by
   fingerprint), who hears it again.
3. **Server restart** while the app is in that channel and self-muted: it
   reconnects by itself, and Restore puts it back in the channel and muted;
   then voice flows both ways again.
4. **Relay** forced on both sides: the same hearing and ciphertext checks.
5. **Avatars and comments** (lane 3.5): a web user sets an avatar in the
   web UI; a new app instance fetches it by hash and decodes it; the app
   uploads an avatar, a short comment (inline) and a long one (a blob), and
   the web user sees all three. Screenshots in `.gate/logs/macos-lane3-5/`.
5. **Voice controls** (lane 3.2): push to talk lets the web client hear the
   app only while `ptt down`; self-mute silences it and shows as muted;
   self-deafen silences both ways and shows as deafened.
8. **Camera video** (`stepCamera`, behind `PLATFORM_CAPS.camera`): the
   app's synthetic camera goes live at 720p30 with both simulcast layers; a
   web client lists it, shows its badge and tile and draws it; the app shows
   its preview mirrored; the web client's camera (Chromium's fake device) is
   decoded by the app; a second app in dark appearance decodes both (libneo
   to libneo) and enlarges one; then both cameras go off and every grid
   clears. Screenshots in `.gate/logs/macos-camera/`.

Screenshots (`screencapture -l` of the app's window) land in
`.gate/logs/macos-e2e/`. The steps live in `web/integration/native-e2e.mjs`,
shared with the Windows suite (`docs/windows.md`); `macos/test/e2e-voice.mjs`
picks them and runs the app as a child process (`LocalProcess`). To add a
step: an `async (ctx) => …` there, using `ctx.launch({ name, label,
transport })` for a `NativeApp` (`waitFor`/`next` on `neotest` events, `send`
a command, `await hears(freqs)` / `heard` on the recording, `await
screenshot(name)`), and the harness's `join`, `hearPeer` and
`checkServerSawCiphertext` for the web side. A new app behaviour the suite
needs is a new command or `neotest` word in `TestMode.swift` (and
Neo.Shell's `TestModeCore*.cs`, or Windows' `TestMode*.cs` for what only the
Windows app can do).

### In the VM

The suite was run in `mumble-neo-mac` from a copy of the tree in
`~/neo-mac` (tracked and untracked files, not ignored ones, unpacked with
tar), after `cd web && npm ci` and `make server` there; the VM has Go, Node
24, Xcode and Playwright's Chromium. Then:

```sh
tart exec mumble-neo-mac zsh -lc 'cd ~/neo-mac && MACOS_GATE=1 make macos-e2e'
```

## Camera video

libneo carries camera video ([libneo.md](libneo.md), "Camera video": the
protocol, the send policy, the viewers' caps and timing); the app does the
device, VP9 and drawing. The web client is the behaviour reference
(`web/src/state/camera.ts`, `web/src/components/Camera.tsx`), and the
pieces are ports of the .NET clients' shared camera layer
([windows.md](windows.md), "Camera video").

| Where | What |
|---|---|
| `macos/scripts/vpx.sh` | `NeoVpx.xcframework`: libvpx v1.17.0 (the pinned tarball `dotnet/scripts/vpx-source.sh` shares with `native.sh`) with `dotnet/scripts/neo_vpx.c`, static. arm64 with Neon; `UNIVERSAL=1` adds x86_64 in portable C (no nasm needed). VideoToolbox has no VP9 encoder. `make macos-libneo` builds it; its headers sit in a `NeoVpx/` subfolder because SwiftPM copies every binary target's headers into one `include/`. |
| `NeoKit/Camera` | `CameraQuality` and the selectors (`Camera.swift`), `VideoFrame` (I420), `CameraFrameSink`, `MonoClock`, `SyntheticFrames`; `AppModel+Camera.swift` (your camera, the grid's state, the wanted set debounced 250 ms and sent again after every sync, nothing received after 10 s hidden, the settings a live camera follows); `CameraGrid.swift` (tiles, layout, letterboxing, the badge's label and action) |
| `NeoKit` | `CameraInfo` in the roster, `CameraConfig`, `Perm.camera`, `camera_enabled`; settings v13 (`cameraDeviceId`, `cameraQuality`, `cameraViewQuality`, `cameraAutoShow`, as the web's); the Engine's camera calls and events; `LibNeoClient`'s `neo_camera_*` and `on_camera_frame` (`ClientConfig.camera` registers the callbacks at creation); `LiveEngine+Camera.swift` (start, refusals, reconnects, the wanted set after every CONNECTED) over the `LiveCamera` seam; `FakeEngine+Camera.swift` (Alice and Carol have cameras, `NEO_FAKE=cameras`) |
| `NeoVideo` | `Codec.swift` (`VpxEncoder` / `VpxDecoder`: L1T3, error resilient so the base layer decodes alone, keyframes only when libneo orders them); `CameraSender` (the send loop: scale to each simulcast layer with vImage, `config_gen`, `NEO_CAMERA_SKIPPED` / `FAILED`, the preview copy at 15 fps); `CameraReceiver` (a thread per watched sender, resets, decode errors to `neo_camera_decoder_reset`, overflow after 16 frames, `present_mono_ns` pacing); `AVCameraDevices` (discovery, permission, the format nearest the preset's capture, NV12 sample buffers, released on stop, on disconnection and on a session error); `SyntheticCameraDevices`; `CameraBridge` (the `LiveCamera`). Compiled with `-O` even in debug builds. |
| `NeoUI/CameraViews.swift` | `CameraFrameStore` (the engine's sink: I420 to CGImage with vImage on each camera's thread, the newest picture per camera to the main thread), the camera grid above the chat (your preview first, mirrored, then your channel's cameras by name; a click enlarges one; each tile reports its size for libneo's Auto cap), the camera split button in the voice dock (device and quality menu), Settings > Video, the camera badge beside names |

- **Permission:** `NSCameraUsageDescription` in Info.plist and the
  `com.apple.security.device.camera` entitlement (the hardened runtime
  blocks the camera without it). macOS asks the first time the camera is
  turned on; a refusal is a toast pointing at System Settings.
- **Without a camera device** (`NEO_TEST_CAMERA=off`) the app still watches
  others' cameras; the button says why it is disabled.

<!-- lane 3.1: chat -->
## Chat

- **Conversations:** the chat header (`NeoUI/ChatHeader.swift`) has a tab
  for your channel's chat (channel and tree lines) and one per direct
  conversation: the people online you have exchanged direct lines with,
  and the one open. The pencil menu starts a direct message with anyone
  online; so do a double-click in the sidebar, the member inspector's
  Message button and the user menu. A direct conversation is keyed by the
  other person's identity fingerprint (`ChatPeer`), so its history and the
  open tab survive a reconnect, which renumbers every session. The chat
  itself lives as long as the web's: it survives reconnects and is cleared
  on going back to the join window.
- **Mentions:** a line mentions you when it has your name, with or without
  "@", not inside a longer word (the web's rule). The row is highlighted
  (Text & chat > Highlight mentions), and every `@name` of someone present
  is styled in the text; the composer completes `@names` (Tab, or as you
  type).
- **Unread** (`NeoKit/Chat/ChatInbox.swift`): a line from someone else is
  unread until its conversation is on screen in the focused main window.
  The counts show on the header's tabs, on channels and people in the
  sidebar, and as the dock badge (the total).
- **Away from the window** (the app inactive, or the main window neither
  key nor main, or minimised): a direct message or a mention posts a
  notification (`UNUserNotificationCenter`; permission is asked the first
  time; a click opens the conversation), and any message plays the message
  cue if Text & chat > Sound for new messages is on.
- **Cues** (`NeoKit/Chat/ChatSounds.swift`, a port of `web/src/components/beep.ts`):
  synthesised sine tones played with NSSound, never through the voice
  engine: the message beep (880 Hz), and the join and leave chimes when
  someone enters or leaves your channel (Sound when someone joins or leaves).
- **Test mode** (`NeoTestMode/TestModeChat.swift`) adds `chat scope= from= text=`,
  `sent`, `unread total= room= direct=`, `badge count=`, `notify kind= from=`
  and `sound kind=` on stdout, and `say <text>`, `dm <name> <text>` and
  `focus on|off|auto` (pretend the window has or lost focus) on stdin. It
  posts no notifications (an ad hoc signed app in the VM would be asked
  for permission): it only reports them. The suite's step 1b drives it
  against the web client; its screenshots go to `.gate/logs/macos-lane3-1/`.
<!-- /lane 3.1: chat -->

## Updates

Self-update is [Sparkle 2](https://sparkle-project.org) (SwiftPM, pinned in
`Package.resolved`), with its standard UI, against the appcasts
dist.thenets.org publishes per channel ([release.md](release.md)):

| Channel | Feed |
|---|---|
| Stable (the default) | `https://dist.thenets.org/mumble-neo/stable/appcast.xml` |
| Beta | `https://dist.thenets.org/mumble-neo/beta/appcast.xml` (beta also offers newer stable releases) |

- **Where:** "Check for Updates…" in the app menu; Settings › Connection ›
  Updates has the channel, the automatic-check toggle, the last check and
  the same button. The channel is a choice of URL, given to Sparkle through
  `feedURLString(for:)` (`NeoApp/Updater.swift`); appcast items carry no
  `sparkle:channel`. The decisions are pure and unit-tested in NeoKit
  (`NeoKit/Updates/Updates.swift`, `Tests/NeoKitTests/UpdatesTests.swift`).
- **Info.plist:** `SUFeedURL` (the stable feed), `SUPublicEDKey` (the site's
  ed25519 key; every enclosure carries a `sparkle:edSignature`),
  `SUEnableAutomaticChecks` (checks daily without asking first),
  `SUScheduledCheckInterval` 86400, `SUVerifyUpdateBeforeExtraction` and
  `SURequireSignedFeed`. A signed appcast authenticates the metadata shown
  by the updater. Signature failures remain blocking.
  `SUAutomaticallyUpdate` is unset: whether to download and install by
  itself is the user's choice in Sparkle's prompt.
- **`sparkle:version`** is the build number, the app's `CFBundleVersion`
  (`git rev-list --count HEAD`, set by `bundle.sh`); Sparkle compares that.
  The updater also saves the highest verified build offered for each channel
  and rejects a later offer below it.
- **A channel with nothing on it** answers 404. A scheduled check stays
  quiet (a log line on stderr). "Check for Updates…" asks the feed first (a
  HEAD request): on 404 or 410 it says "No releases on the Stable channel
  yet" instead of Sparkle's generic "update error"; anything else, a
  network failure included, goes to Sparkle's own check.
- **A live session is never cut** (the spirit of the web client's
  `web/src/update/decide.ts`; a relaunch cannot resume a session, so any
  session that is not idle counts). A scheduled update found while you are
  joining, connected or reconnecting is held (Sparkle's gentle reminders)
  and shown when the session ends; the menu item shows it at any time.
  Install and Relaunch during a session asks first ("Relaunch Now" or "When
  I Disconnect"); with "When I Disconnect", quitting instead installs the
  update without relaunching. An update the user let download by itself
  installs when the app quits. A scheduled update found while the app is in
  the background is put behind its windows (Sparkle's own choice); the menu
  item brings it to the front.
- **Off** in test mode (`NEO_TEST_JOIN`), on FakeEngine (`NEO_FAKE`), in
  debug builds (`make macos`) and outside an `.app` bundle: no updater
  object is made, so nothing checks the network or shows a prompt, and the
  menu item is not there. `NEO_UPDATER=1` turns it on anyway, `NEO_UPDATER=0`
  off. Debug builds can use `NEO_UPDATE_FEED` to select a local signed appcast.

### Embedding and signing

SwiftPM builds no app bundle, so `bundle.sh` does what Xcode's "Embed &
Sign" would:

- copies `Sparkle.framework` (from the SwiftPM build directory, with
  `ditto`) to `Contents/Frameworks`; the executable finds it through the
  rpath `@executable_path/../Frameworks` (`Package.swift`, NeoApp's linker
  settings);
- drops the framework's `XPCServices` (Installer, Downloader): they are only
  for sandboxed apps, and the app is not sandboxed;
- signs inside out, never `--deep`: `Autoupdate`, `Updater.app`, the
  framework, then the app, all with the hardened runtime and the same
  identity (`MACOS_SIGN_IDENTITY`, else ad hoc).

**Library validation.** The hardened runtime only maps a library signed by
Apple or with the process's Team ID. An ad hoc signature has no Team ID,
so an ad hoc app refuses its own ad hoc Sparkle.framework at launch (dyld:
"mapping process and mapped file (non-platform) have different Team IDs";
checked on a probe executable signed like the app). So **only an ad hoc
build** adds `com.apple.security.cs.disable-library-validation`, and only
to the app's main executable (a temporary copy of `NeoApp.entitlements`;
the file itself is unchanged). A build signed with an identity signs the
framework with the same Team ID and keeps library validation. Sparkle's
helpers (`Autoupdate`, `Updater.app`) link no non-system library and need no
entitlements.

### Developer ID and notarization

A release others download should be signed with a **Developer ID
Application** certificate and notarized; otherwise Gatekeeper refuses to
open it until the user allows it by hand in System Settings. Both are the
maintainer's (they need a paid Apple Developer Program membership), and a
fork uses its own:

```sh
# once: the notary credentials, an App Store Connect API key, into the keychain
xcrun notarytool store-credentials neo-notary --key AuthKey_XXXXXXXXXX.p8 --key-id XXXXXXXXXX --issuer <issuer uuid>

# each release
MACOS_SIGN_IDENTITY="Developer ID Application: Example Name (TEAMID)" \
MACOS_NOTARY_PROFILE=neo-notary make macos-dist
```

- With `MACOS_SIGN_IDENTITY`, `bundle.sh` signs with a secure timestamp
  (it needs the network) and `dmg.sh` signs the disk image too.
- With `MACOS_NOTARY_PROFILE`, `macos-dist` then runs `notarize.sh`: it
  uploads the image, waits for the verdict (printing Apple's log when it is
  refused), staples the ticket to the image, and asks Gatekeeper (`spctl`)
  about the image and the app in it. Instead of a profile, `MACOS_NOTARY_KEY`
  (the `.p8` file's path), `MACOS_NOTARY_KEY_ID` and `MACOS_NOTARY_ISSUER`
  pass the API key directly, as `native-release.yml` does on GitHub
  ([ci.md](ci.md#native-releases-on-github)).
- Stapling rewrites the image, so it happens inside `macos-dist`, before the
  release step hashes and signs the file for the update feed.
- The app needs no entitlement beyond the microphone and the camera: no
  JIT, no unsigned memory, and library validation stays on (the framework
  carries the same Team ID).
- Keep one certificate (one Team ID) across releases: macOS ties the
  microphone, camera and Keychain permissions to it.

**Ad hoc to ad hoc updates** pass Sparkle's checks: the archive is verified
with the EdDSA key before it is opened, and the new app's code signature
must be valid (not match the old one's). A later move to Developer ID is
allowed the same way. What an ad hoc app does lose on each update is its
microphone and camera permissions (they are tied to the code signature).

**From ad hoc to Developer ID** (checked in the VM on 2026-12-10: an ad hoc
0.0.1 updated itself to a Developer ID 0.0.2, which ran with library
validation on). The user is asked once more, because what macOS granted was
tied to the old signature:

- the Keychain asks for the login password to let the app read "Mumble Neo
  identity key" (and any remembered server password);
- the microphone and the camera are asked for again (expected for the same
  reason; not exercised in that test).

Later Developer ID releases share the Team ID and are not asked again. An
update installed by Sparkle carries no quarantine attribute, so Gatekeeper
does not check it; notarization matters for the downloaded image, where a
notarized build opens with the ordinary "downloaded from the Internet"
confirmation instead of being refused.

### Testing an update (in the VM only)

An old build and a newer one that trust a throwaway key, the newer one
published with that key to a local directory, and the old one pointed at
it. The site's own key never leaves the host; the Info.plist edit is for the
VM's scratch copy of the tree only:

```sh
dist keygen --key ~/updtest/test.key
/usr/libexec/PlistBuddy -c "Set :SUPublicEDKey $(dist pubkey --key ~/updtest/test.key)" macos/Resources/Info.plist
swift build --package-path macos -c debug
NEO_VERSION=0.0.1 NEO_BUILD=1 CONFIG=debug macos/scripts/bundle.sh
ditto "macos/build/Mumble Neo.app" "/Applications/Mumble Neo.app"
NEO_VERSION=0.0.2 NEO_BUILD=2 CONFIG=debug macos/scripts/bundle.sh
macos/scripts/dmg.sh 0.0.2
dist publish --config /dev/null --key ~/updtest/test.key --app-config dist.toml \
  --version 0.0.2 --channel beta --build 2 \
  --remote ~/updtest/site --base-url http://127.0.0.1:8765 macos/dist/MumbleNeo-0.0.2.dmg
macos/scripts/appcasts.swift --sign ~/updtest/test.key ~/updtest/site/mumble-neo/beta/appcast.xml
(cd ~/updtest/site && python3 -m http.server 8765 --bind 127.0.0.1) &
NEO_UPDATER=1 NEO_EPHEMERAL=1 NEO_UPDATE_FEED=http://127.0.0.1:8765/mumble-neo/beta/appcast.xml \
  "/Applications/Mumble Neo.app/Contents/MacOS/MumbleNeo"
```

"Check for Updates…" offers 0.0.2; Install Update downloads and checks it,
Install and Relaunch replaces the app, and About shows 0.0.2 (2). The
relaunched app does not inherit the launch environment: `NEO_EPHEMERAL` and
`NEO_UPDATE_FEED` are gone, so it uses the VM's real Keychain and defaults
(quit it, and put back the app and its defaults when the test is over). For the
session cases, run the old build in test mode with the updater forced on
(`NEO_UPDATER=1 NEO_TEST_JOIN=127.0.0.1:<port> NEO_TEST_TOFU=accept`, stdin
held open by a FIFO) against a local server: its first check finds 0.0.2
while connected and logs `update 0.0.2 held until the session ends`; Voice ›
Disconnect shows it. Done this way in `mumble-neo-mac` on 2026-12-09.

## Known issues

- **VPIO refuses aggregate devices** (-10851): the engine falls back to the
  default device and notes it. Pick a real device by UID.
- **Without VPIO** (echo cancellation off), input and output share one
  device: choosing the output moves the input with it.
- **The VPIO input has 4 channels**; the voice is channel 0.
- **A VPIO engine destroyed soon after VPIO posts a property change can
  crash** on the voice-processing unit's queue (`EXC_BAD_ACCESS` in
  `AVAudioIOUnit::IOUnitPropertyListener`, seen when changing the input
  device; a bare `AVAudioEngine` does it too in the VM). A start, a
  property set, a stop or a device change makes VPIO post one, and the
  notification reaches the `AVAudioIOUnit` being freed. Turning voice
  processing off at stop was tried and crashes the same way: it destroys
  that unit at once. So an `AudioEngine` stops its `AVAudioEngine` at once
  but hands it to `EngineGraveyard`, which releases it 1.5 s later, on every
  path (a failed start, a rebuild, the host stopping); the next engine does
  not wait, and nothing delays quitting.
- **Most rebuilds fail during a device switch** (VPIO refuses the devices
  while they move: `-10875`, a refused device). `EngineHost` retries a
  failed rebuild after 0.5, 1, 2 and 4 s, then gives up until the next
  change; a newer request or a stop supersedes the retry.
- **Ducking of other apps** is set to the minimum but unmeasured (needs
  real hardware).
- **Notifications** are only reported in test mode; a real notification and
  its permission prompt are unchecked (needs a signed build).
- **Global keys and the in-window key monitor** are covered by unit tests
  only: the end-to-end suite drives push to talk through stdin, since key
  events can't be injected reliably into the VM.
- **The suite's web listeners turn off per-voice noise removal**
  (`outputDenoise`): the app's test voice is a steady sine, which RNNoise
  removes within seconds, as it should.
- **Per-speaker stats** are empty in `EngineStats.speakers`; a 65th
  simultaneous speaker is dropped.
- **Camera video with a real camera** is unchecked: the VM has none, so
  the suite sends the synthetic test pattern. AVFoundation's device
  discovery, the permission prompt, format selection and unplugging are
  covered by neither the host tests (no devices on the host, by rule) nor
  the VM.
- **x86_64 VP9** is portable C (no nasm): about 16 ms per 720p frame under
  Rosetta against 3.9 ms on arm64 with Neon; an Intel Mac may send fewer
  frames at 720p (libneo's ladder steps down).
- **Ad hoc signatures and the Keychain:** each rebuild may be asked about
  the identity item again; a stable signing identity
  (`MACOS_SIGN_IDENTITY`) avoids it.
