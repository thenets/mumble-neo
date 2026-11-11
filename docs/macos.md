# The native macOS app

`macos/` is **Mumble Neo for Mac**: a native client in SwiftUI (with AppKit
where macOS needs it), bundle id `org.thenets.mumbleneo.mac`, macOS 15 and
later. Unlike the desktop apps (`desktop/`, `desktop-tauri/`), it does not
show the server's web page: it speaks mumble-neo's protocol itself, through
the server's own Go protocol stack built as a C library (libneo,
[docs/libneo.md](libneo.md)). It talks to web users over end-to-end
encrypted voice, on QUIC and on the WebSocket relay.

It is milestone 1: joining, the channel tree, chat, voice (Opus, echo
cancellation, the gate), TOFU certificates, restore after a reconnect.
Screen sharing, attachments, moderation, ACLs and admin, server status,
recording and positional audio are later milestones.

## Building and running

Needs a Mac with Xcode and Go (`macos/scripts/toolchain.sh` says what is
missing).

```sh
make macos       # libneo xcframework, swift build, "macos/build/Mumble Neo.app" (ad hoc signed)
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
devices (the microphone prompt) and the Keychain (the identity key, with a
prompt per ad hoc signed rebuild). Use the `mumble-neo-mac` Tart VM, as for
the Tauri app ([desktop-tauri.md](desktop-tauri.md)); `make macos-test` is
safe on the host.

### Launch switches

Each is an environment variable, or a launch argument of the same name
(`-NEO_FAKE quiet`):

| Switch | What it does |
|---|---|
| `NEO_FAKE=<scenario>` | Run on FakeEngine: `join`, `default`, `quiet`, `reconnecting`, `classic`, `name-taken`, `tofu`. Without it the app runs on LiveEngine. |
| `NEO_EPHEMERAL=1` | Keep settings, recent servers, pins, passwords and the identity key in memory only (no Keychain). |
| `NEO_IDENTITY_FILE=path` | Keep the identity key in this file instead of the Keychain. |
| `NEO_DIALOG`, `NEO_SETTINGS`, `NEO_APPEARANCE`, `NEO_FRAME` | Open a dialog or a Settings pane, force light or dark, place the window (screenshots). |
| `NEO_TEST_*` | Test mode, below. |

## Where data lives

- **Settings, recent servers, local volumes, TOFU pins:** `UserDefaults`
  (`org.thenets.mumbleneo.mac`), one JSON blob per key (`mumble-neo:settings`
  holds the web client's settings shape, schema v12). A pin is the SHA-256 of
  the server's HTTPS certificate, per `host:port`; it is public, not a
  secret.
- **The identity key:** the Keychain, a generic password with service
  `org.thenets.mumbleneo.mac.identity`: the 32 raw bytes of a P-256 key.
  The private key never leaves Swift. Web identities cannot be moved here
  (WebCrypto keys are not extractable): link the account with a link code.
- **Remembered passwords:** the Keychain, service
  `org.thenets.mumbleneo.mac.password`, one item per server.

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
NeoApp    @main, AppDelegate, NSToolbar, status item, key monitor, TestMode, EngineFactory
NeoUI     SwiftUI views (sidebar, chat, voice dock, join, settings, dialogs)
NeoLive   LiveStack: LibNeoVoicePort (NeoAudio <-> libneo), AudioBridge (LiveAudio over AudioController)
NeoKit    Engine protocol, LiveEngine, FakeEngine, mapping, reducer and AppModel, settings,
          IdentityStore, TrustStore, PasswordStore, Restore, VoiceTargetSync, LibNeoClient
NeoAudio  AVAudioEngine (VPIO), gate, auto level, Opus, reorder, playout, PLC, mixer
COpus     libopus 1.5.2          NeoProto   swift-protobuf, generated
──────────── C ABI: libneo.h (LibNeo.xcframework, server/cmd/libneo) ────────────
```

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
- **The identity key** is an `IdentityKey` (Sendable): libneo's sign
  callback runs on a Go thread and signs with it directly (P1363 r‖s).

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
identity per launch, no Keychain).

| Variable | What it does |
|---|---|
| `NEO_TEST_JOIN=host:port[/channel]` | Join at launch, then that channel. |
| `NEO_TEST_NAME` | The name to join with (default `mac-<pid>`). |
| `NEO_TEST_TRANSPORT=quic\|relay` | Dial only that path. |
| `NEO_TEST_TOFU=accept` | Trust a new self-signed certificate (never a changed one). |
| `NEO_TEST_TONE_HZ` | A sine instead of the microphone. Capture stays off (no permission needed), and the gate is manual: automatic audio opens only on voiced frames, and a steady sine is not voiced. |
| `NEO_TEST_RECORD=path` | Write the mixed output to a float WAV. |

It reports on stdout, one `neotest <word> key=value …` line per event:
`started`, `window id=` (for `screencapture -l`), `status`, `untrusted`,
`trusted`, `connected session= transport= fallback=`, `channel`, `user`,
`left`, `talking session= name= on= context=`, `target`, `stats` (every 5 s),
`restore-failed`, `error`, `quit`. Lane 3.2 adds `ptt down= target=`, `mode
mode=` and `loopback on=`, answering the stdin commands `ptt down|up` (the
global key's path: real key events cannot be injected reliably into the VM),
`mode vad|ptt|ptt-mute` and `loopback on|off`. On stdin it takes `quit` (also when stdin
closes), `channel <name>`, `whisper <name>` / `whisper off`, `mute on|off`
and `deaf on|off`. Run it by hand with a pipe on stdin:

```sh
( sleep 30; echo quit ) | NEO_TEST_JOIN=127.0.0.1:8443 NEO_TEST_TOFU=accept NEO_TEST_TONE_HZ=1100 \
  "macos/build/Mumble Neo.app/Contents/MacOS/MumbleNeo"
```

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
5. **Voice controls** (lane 3.2): push to talk lets the web client hear the
   app only while `ptt down`; self-mute silences it and shows as muted;
   self-deafen silences both ways and shows as deafened.

Screenshots (`screencapture -l` of the app's window) land in
`.gate/logs/macos-e2e/`. To add a step: use `NativeApp` (launch with
`launch({ name, label, transport })`, `waitFor`/`next` on `neotest` events,
`send` a stdin command, `hears(freqs)` on the recording, `screenshot`), and
the harness's `join`, `hearPeer` and `checkServerSawCiphertext` for the web
side. A new app behaviour the suite needs is a new stdin command or stdout
word in `TestMode.swift`.

### In the VM

The suite was run in `mumble-neo-mac` from a copy of the tree in
`~/neo-mac` (tracked and untracked files, not ignored ones, unpacked with
tar), after `cd web && npm ci` and `make server` there; the VM has Go, Node
24, Xcode and Playwright's Chromium. Then:

```sh
tart exec mumble-neo-mac zsh -lc 'cd ~/neo-mac && MACOS_GATE=1 make macos-e2e'
```

## Known issues

- **VPIO refuses aggregate devices** (-10851): the engine falls back to the
  default device and notes it. Pick a real device by UID.
- **Without VPIO** (echo cancellation off), input and output share one
  device: choosing the output moves the input with it.
- **The VPIO input has 4 channels**; the voice is channel 0.
- **Ducking of other apps** is set to the minimum but unmeasured (needs
  real hardware).
- **The admin bootstrap token** of the join form is not sent yet: libneo's
  `ConnectOptions` has no field for `Authenticate.admin_bootstrap_token`.
- **Voice to a target before its VoiceTargetSet is lost.** libneo seals
  frames for a target whose definition it has not seen yet for an empty
  audience. `AppModel.syncVoiceTargetsNow` waits for the server's answer;
  latch a newly defined target only after it.
- **The suite's web listeners turn off per-voice noise removal**
  (`outputDenoise`): the app's test voice is a steady sine, which RNNoise
  removes within seconds, as it should.
- **Per-speaker stats** are empty in `EngineStats.speakers`; a 65th
  simultaneous speaker is dropped.
- **Ad hoc signatures and the Keychain:** each rebuild may be asked about
  the identity item again; a stable signing identity
  (`MACOS_SIGN_IDENTITY`) avoids it.
