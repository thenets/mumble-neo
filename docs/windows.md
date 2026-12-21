# The native Windows client

`windows/` is **Mumble Neo for Windows**: a WinUI 3 app in C# on .NET 9
(unpackaged, self-contained, Windows 11, win-arm64 and win-x64) with the
feature set of the native Mac app ([macos.md](macos.md)). It speaks the
protocol through libneo, the server's Go stack built as a C library
([libneo.md](libneo.md)), here `libneo.dll`.

| Project | Target | What |
|---|---|---|
| `Neo.Proto` | net9.0 | C# for `proto/neo/v1` and `proto/libneo/v1`, generated at build time (Grpc.Tools); nothing checked in |
| `Neo.Native` | net9.0 | `LibraryImport` bindings of libneo, opus and neovpx (libvpx's VP9); `LibNeoClient` |
| `Neo.Core` | net9.0 | the port of NeoKit: domain, reducer, tree, commands, settings v13, Markdown, chat inbox, voice targets, keys (Windows virtual keys), identity and trust, blobs, `AppModel`, `FakeEngine`, `LiveEngine`, Restore |
| `Neo.Audio` | net9.0 | the port of NeoAudio: gate, auto level, jitter buffer, PLC, resampler, pipelines, mixer, opus; the `IAudioBackend` seam and a virtual device for tests |
| `Neo.Video` | net9.0 | camera video's media side: the codec seam (libvpx), the camera seam, the send loop, the viewers, `CameraBridge` (below, "Camera video") |
| `Neo.Live` | net9.0 | `LiveStack`: libneo voice to the audio pipeline (the Mac's NeoLive), and the camera bridge |
| `Neo.Shell` | net9.0 | the shell's UI-free code: `Logic/` (menus, transcript layout, composer, key router and recorder, tray model, test mode protocol), `LaunchOptions`, `AppServices` and `EngineFactory` (the OS pieces injected through `PlatformServices`), `TestModeIO`, `TestModeCore`, and the `ICuePlayer` and `IBadge` seams |
| `Neo.Update` | net9.0 | self-update, platform-neutral: the signed dist manifest, the verified download, zip staging, the policy and `Updater` (below, "Updates"); no libneo |
| `Neo.Platform` | net9.0-windows | WASAPI, the CNG identity key, Credential Manager, WIC, the keyboard hook, the taskbar badge, the cameras (below) |
| `Neo.App` | net9.0-windows, WinUI 3 | the app (`MumbleNeo.exe`), its test mode's Windows words |

The portable projects (the first eight) live in `dotnet/src`, shared with the
Linux client; Neo.Platform and Neo.App in `windows/src`.

The portable projects and their tests build and run on the Mac host
(`make dotnet-test`; they live in `dotnet/`, shared with the Linux client;
`dotnet/scripts/native.sh` builds libneo, opus and neovpx as host dylibs and,
with zig, as Windows DLLs and Linux shared objects). Neo.Platform and Neo.App build
only in the VM (`make windows`, `make windows-dist`).

**Where data lives:** `%LOCALAPPDATA%\Mumble Neo\` (settings, TOFU pins,
recent servers, local volumes as JSON in the web and Mac shapes; the blob
cache in `blobs\`); passwords in the Credential Manager; the identity key as
a non-exportable CNG key. `NEO_DATA_DIR`, `NEO_EPHEMERAL` and
`NEO_IDENTITY_FILE` override them for tests.

**Light and dark.** Windows fixes the application theme at launch (the
stored Appearance, else Windows' own); a later choice in Settings re-themes
each window's root element, which leaves three traps, handled in `Theme.cs`:

- A brush looked up in code (`Brand.Res`) must come from that theme's
  dictionary, found anywhere in XamlControlsResources' merged tree.
- A theme brush whose colour is a `{ThemeResource …}` (most of them) still
  resolves that colour for the application's theme. `Res` therefore builds
  the brush from the colour key, and `Brand.ThemeBrushes` gives a control its
  own per-theme copies (NavigationView's content layer in Settings).
- The system-drawn title bar (Settings) follows Windows, so `ApplyCaption`
  sets DWM's immersive dark mode on both windows.

**Stubbed, as on the Mac:** moderation and admin windows, screen share,
attachments, recording, positional audio.

**Not yet checked** (no hardware for it in the VM, or no human at it): the
system echo-cancellation APO on a real audio driver (the VM's sound card has
none, so the Voice Capture DSP fallback is what is tested); device hot-plug
and following the default device; global keys while another app is in
front; clicks by hand on toasts, the tray and the file picker; Classic
warnings with a real Classic client; any x64 build (everything ran on
win-arm64). There is no code-signing certificate yet: the zips are
unsigned, so SmartScreen warns (updates do not need one: they are checked
against the site's ed25519 key).

## Neo.Platform: the Windows services

`windows/src/Neo.Platform` implements the OS seams of the portable projects.
It is Windows only (net9.0-windows10.0.22621.0), but builds on the Mac host
(`EnableWindowsTargeting`).

| Seam (project) | Implementation | Notes |
|---|---|---|
| `IAudioBackend` (Neo.Audio) | `Audio.WasapiBackend` | MMDevice enumeration by endpoint ID, `IMMNotificationClient` → `Observe`, WASAPI shared mode, event-driven, own source-generated COM (`[GeneratedComInterface]`) |
| `IIdentityKeySource` (Neo.Core) | `Identity.CngIdentityKeySource` | persisted P-256 in the Microsoft Software KSP, non-exportable, `EcdsaIdentityKey` over `ECDsaCng` |
| `ISecretStore` (Neo.Core) | `Secrets.CredentialStore` | generic credentials `Mumble Neo:<account>` in the Credential Manager |
| `IImageCodec` (Neo.Core) | `Imaging.WicImageCodec` | WIC through Windows.Graphics.Imaging: EXIF orientation, Fant scaling, RGBA straight alpha; PNG/JPEG out, no WebP encoder |
| global keys (`GlobalKeyPlan`) | `Input.GlobalKeyHook` | `WH_KEYBOARD_LL` on its own thread, down/up, exact modifiers, pass-through; `Inject` and `InputInjection.SendKey` for tests |
| unread badge | `Shell.TaskbarBadge` | `ITaskbarList3.SetOverlayIcon` with a drawn count icon (`BadgeIcon`) |
| `ICameraDevices` (Neo.Video) | `Camera.WindowsCameraDevices` | Media Foundation through Windows.Media.Capture: `DeviceWatcher` list, `MediaCapture` + an NV12 `MediaFrameReader` (below, "Camera video") |

**Audio processing.** Voice processing on (EC or NS) opens the input in
`AudioCategory_Communications`, points the APO's echo reference at our output
(`IAcousticEchoCancellationControl`), and switches the effects
`IAudioEffectsManager` lists to match EC/NS/AGC. If the APO reports no
echo cancellation, the input is the Voice Capture DSP (`CLSID_CWMAudioAEC`,
DMO source mode, 16 kHz mono) instead. Processing off is RAW mode where the
endpoint supports it. `AudioEngineReport.Processing` names the path (`apo:
...`, `dsp: ...`, `raw`, `default`), `Notes` what fell back.
`NEO_AUDIO_PROCESSING=apo|dsp` forces one. Streams are float32 at the mix
rate (the engine resamples). The audio threads join MMCSS "Pro Audio", call
the audio client through raw vtable slots and allocate nothing (a test
checks it); starting a device sets `GCSettings.LatencyMode =
SustainedLowLatency`.

**Tests.** `windows/tests/Neo.Platform.Tests`, in the VM:

```sh
windows/vm/ssh.sh 'cd C:\neo\<lane>\windows; dotnet test tests/Neo.Platform.Tests'   # over SSH
```

Over SSH the Credential Manager tests skip and so do the desktop tests.

**Switching devices during a call** is guarded at three levels, since a
switch tears the whole device pair down and builds the next
(`AudioController.RebuildEngine`): on the host, `DeviceSwitchStressTests`
(Neo.Audio.Tests) drives the controller over fake threaded devices
(hundreds of switches with varied gaps, device-side changes and watcher
notifications from other threads, removals, a moving default, a device lost
while it starts) and checks one device pair at a time, each replaced one
disposed exactly once and never used after, the last pick in use and its
tone looping through; in the VM, `DeviceSwitchTests` (Neo.Platform.Tests,
over SSH, silent: output volume 0) does the same storm on the real WASAPI
endpoints and processing paths; and windows-e2e's `devices` step
(`WINDOWS_E2E_STEPS=devices`) switches during a real call in the app. The
VM has one endpoint each way, so the real switches there go between the
default and the same endpoint by ID.
All of them, plus the audible device tests (the port of the Mac's "Audio
engine (devices)" suite), run with `NEO_DEVICE_TESTS=1 NEO_DESKTOP_TESTS=1`
in neo's own session. Two traps there:

- **Credential Manager needs the user's own logon session.** An SSH key
  logon and `run-interactive.ps1`'s scheduled task (a separate logon, even
  with an interactive token) can read but not write `CRED_PERSIST_LOCAL_MACHINE`
  credentials: `CredWrite` fails with 1312 (`ERROR_NO_SUCH_LOGON_SESSION`).
  Have the task run `explorer.exe C:\path\x.cmd` instead: the running
  Explorer starts the `.cmd` with the user's real token (medium integrity),
  the way a user-started app runs.
- **UIPI and the taskbar.** `run-interactive.ps1` runs elevated; Explorer's
  "TaskbarButtonCreated" does not reach an elevated window unless it calls
  `TaskbarBadge.AllowTaskbarMessages(hwnd)` (Neo.App should, in case it is
  ever run as administrator). Also, the first `ShowWindow` of a process takes
  the hidden show state of its STARTUPINFO: call it twice.
- **`dotnet` under `run-interactive.ps1`** keeps the task waiting after the
  run while MSBuild and compiler servers linger: set
  `MSBUILDDISABLENODEREUSE=1`, `DOTNET_CLI_USE_MSBUILD_SERVER=0`,
  `UseSharedCompilation=false` in the command. The spike
`windows/tools/Neo.Platform.Spike` (`dotnet run --project ... -- all`) exercises
each piece and leaves a log, WAV recordings and PNGs in
`windows/.evidence/spike/` (ignored).

## Updates

The app updates itself from dist.thenets.org ([release.md](release.md)):
the zip the user unpacked is replaced in place by the newer one. There is no
installer and no code signing; what makes an update trustworthy is the site's
ed25519 signature over the manifest and over each file.

**Where the code is.** The platform-neutral part is `dotnet/src/Neo.Update`,
shared with the Linux client, with no Neo.Core or libneo dependency (so a
build whose libneo is broken can still update to one that works):

| File | What |
|---|---|
| `Signatures.cs` | the site key, ed25519 verification (BouncyCastle's managed RFC 8032; why, in the comment) |
| `Manifest.cs` | schema 1: verify the `.sig` over the exact bytes first, then parse; app and channel must match; artifact choice (platform, exact arch, then `universal`, then kind) |
| `UpdateClient.cs` | fetch (a bad signature is retried once, for a publish caught half-way), download to `.part` with a size cap, then size, SHA-256 and the file's own signature, else the file is deleted |
| `AppDirectory.cs` | the sibling folders and `ZipStaging` (below) |
| `Policy.cs` | the build stamp, the feed and its overrides, on/off (`UpdaterSwitch`), daily checks, when to show |
| `UpdatePrefs.cs` | channel, automatic checks, last check (JSON in the app's storage), and the helper's outcome file |
| `AppImage.cs` | the Linux AppImage's staged and backup siblings, and the environment a relaunch drops ([linux.md](linux.md#updates)) |
| `Updater.cs` | the state machine the shells drive; `IUpdateInstaller` and `ZipDirectoryInstaller`; how each platform applies (comment at the top) |

`Neo.Shell/AppUpdates.cs` wires it to the app model (a session in progress
holds the restart), `Logic/UpdateWords.cs` holds the words. Windows adds
`Neo.Platform/Updates` (the installer and its PowerShell helper) and
`Neo.App/Updates.cs` (the banner, the timer, "Check for Updates…").

**The build number.** Newer means a higher build, the commit count the
release is cut from (`RELEASE_BUILD`, `git rev-list --count HEAD`), never the
version string. It is stamped as the `NeoBuild` assembly metadata:
`dotnet/Directory.Build.props` takes `-p:NeoBuild=` or `NEO_BUILD`,
`publish.ps1 -Build`, and `make windows-dist` passes `$(RELEASE_BUILD)`. A
build stamped 0 is a development build.

**In the app.** Settings › Connection › Updates: the installed version and
build, the channel (Stable by default, or Beta), "Check automatically", the
last check, the status and Check now / Restart now. "Check for Updates…" is
also in the tray menu. A check runs 30 seconds after launch and then once a
day (the timer looks every 30 minutes). A found update is downloaded and
staged in the background, then the banner above the window offers
**Restart now** or **Later**. During a session it is held: no banner from a
scheduled check, and Restart now first says it will disconnect and offers
**When I disconnect**. The app never restarts by itself during a call.
A channel with nothing on it yet (Stable answers 404 today) is quiet on a
scheduled check and says "No releases yet" on a manual one.

**On or off.** Off in debug builds, in test mode and with the fake engine,
and when the app runs from a folder it cannot replace; `NEO_UPDATER=1` forces
it on and `NEO_UPDATER=0` off. Settings says why when it is off.
In Debug builds, `NEO_UPDATE_FEED` points it at another site (a base URL, then
`<base>/<channel>/manifest.json`, or a full `manifest.json` URL) and
`NEO_UPDATE_PUBKEY` chooses a test signing key. The updater keeps the
highest verified manifest build for each release channel and refuses a
manifest below that build.

**Staging and the swap.** Beside the app folder `<dir>\Mumble Neo`:

- `Mumble Neo.update-<build>`: the verified zip, extracted. Entry names are
  normalized (PowerShell 5's `Compress-Archive` writes backslashes) and a
  single top-level folder is flattened. Refused: rooted names, `:`, `..`,
  control characters, a trailing dot or space, symlinks, anything outside
  the folder, more than 4 GB or 50,000 entries, and a zip without
  `MumbleNeo.exe`.
- `Mumble Neo.old-<build>`: the old folder during the swap, kept until the
  new build says it is up.
- `Mumble Neo.failed-<build>`: a new folder that did not start.

Each carries a `.mumble-neo-update` marker, and only marked folders are
ever deleted (a leftover, at the next launch). The app folder holds no user
data (that is `%LOCALAPPDATA%\Mumble Neo`, the Credential Manager and the
CNG key), so nothing the user owns is touched. Before downloading, the app
probes that it can create folders beside itself and inside itself; if not
(Program Files, a read-only share), Settings says so and offers the
download page.

Restart now writes `apply-update.ps1` (embedded in Neo.Platform) to
`%TEMP%\mumble-neo-update\apply-<build>-<time>\`, starts it hidden with
Windows PowerShell 5.1, and quits. The helper:

1. waits for the app's process to exit (60 s);
2. renames the app folder to `.old-<build>` (retried for 10 s, for a virus
   scanner or an Explorer window holding it; if it still fails, nothing has
   changed);
3. renames `.update-<build>` to the app folder; on failure renames the old
   one back;
4. starts the new `MumbleNeo.exe` and waits up to 90 s for it to write the
   file named by `NEO_UPDATE_READY_FILE` (the end of `OnLaunched`). If it
   exits first, the new folder becomes `.failed-<build>`, the old one goes
   back, and the old app starts;
5. removes `.old-<build>`.

The outcome (ok, or the step that failed and why) goes to a JSON file named
by `NEO_UPDATE_RESULT`, which the relaunched app reads once: a banner says
"Updated" or "Update not installed … still at 0.0.1". The helper's log is
`apply.log` beside the script; folders older than a day are removed.
`NEO_UPDATE_TEST_FAIL=backup|swap|launch` makes a step fail on purpose.

**Tests.** On the host, `dotnet test dotnet/tests/Neo.Shell.Tests --filter
FullyQualifiedName~Updates`: signatures, including a vector made by the real
`dist` tool on a throwaway key (`Fixtures/vector/`) and the live beta
manifest (`Fixtures/real-beta/`); artifact choice; downloads (wrong size,
hash or signature, oversize, a hostile file name); zip staging (traversal,
rooted, symlink and device-like names); leftovers; the policy and the
updater's states. In the VM, `UpdateSwapTests` in Neo.Platform.Tests run the
real helper against a fake app: the swap, a held-open app folder, a
held-open staging folder, a forced swap failure, and a new build that exits.

**Trying it end to end (VM only).** Never with the real signing key or the
real remote: make a throwaway key and a local site.
Use the Debug configuration in the VM's scratch copy of `publish.ps1`
when building these test zips so the local feed and key overrides are available.

```sh
dist keygen --key "$tmp/e2e.key"                     # prints the public key
make windows-dist WINDOWS_LANE=<lane> VERSION=0.0.1 RELEASE_BUILD=1   # and again with 0.0.2 / 2
dist publish --key "$tmp/e2e.key" --app-config dist.toml --version 0.0.2 --build 2 \
  --channel beta --remote "$tmp/www" --base-url http://192.168.64.1:8765 MumbleNeo-0.0.2-win-arm64.zip
python3 -m http.server 8765 --bind 192.168.64.1 --directory "$tmp/www"
```

Unpack the 0.0.1 zip in the VM and start it from a `.cmd` (through
`explorer.exe`, see above) with `NEO_UPDATE_FEED=http://192.168.64.1:8765/mumble-neo`,
`NEO_UPDATE_PUBKEY=<the throwaway key>` and a `NEO_DATA_DIR` whose
`updates.json` says `"channel":"beta"`. Set `NEO_UPDATER=1` to enable the
updater in Debug. Flip a byte of the published zip to
see it refused.

## Voice controls (Neo.App)

- **Keys.** Every key the app acts on goes through `KeyRouter`
  (`Logic/KeyRouter.cs`, tested on the host), which binds Neo.Core's
  `TransmitKeys` to the model as the Mac's `makeTransmitKeys` does.
  In-window keys come from `WindowKeys.cs` (PreviewKeyDown/Up on the main
  window's content, handled events too): M and D, the push-to-talk key, the
  voice-target keys, ignored while a `TextBox`, `RichEditBox` or
  `PasswordBox` has focus; Ctrl+Shift+M and Ctrl+Shift+D (the Mac's ⇧⌘M,
  ⇧⌘D) work while typing too. Deactivating or hiding the window lets go of
  its keys. Global keys come from Neo.Platform's `GlobalKeyHook`
  (`GlobalKeys.cs`), watching `GlobalKeyPlan.Wanted`, planned again when the
  settings change and while the key recorder listens (nothing is watched
  then). The hook takes no key from other apps and cannot collide with
  another app, so the only failure is the hook being refused: the router
  then puts a reason for each global key into
  `TransmitKeys.RegistrationErrors`, which the Shortcuts pane shows. The
  whisper lane's API: `Keys.IsTransmitKey`, `WindowKeyDown/Up`, `GlobalKey`,
  `Keys.Target`.
- **Devices.** The dock's split-button menus and the Voice and Playback
  panes list the WASAPI endpoints (`LiveAudioDevices`): enumerated again when
  a menu or pane opens before a join, kept current by the controller's
  `IAudioBackend.Observe` while the audio runs (`AudioController.DevicesListChanged`
  redraws the panes). A pick switches live; "System default" follows the
  default endpoint; a chosen device that goes away falls back to the default
  with a note (Neo.Platform).
- **Diagnostics** shows the level, the microphone state, the loopback test
  (through `TransmitKeys.SetLoopback`, ended by leaving the pane or closing
  the window), the network numbers and the **audio engine report**: the
  devices and formats opened, the processing path (`apo: …`, `dsp: …`,
  `raw`), voice processing and AGC, and the notes of what fell back.
- **Tray.** `TrayIcon.cs` over H.NotifyIcon.WinUI, state and menu as data in
  `Logic/TrayModel.cs`: the shared app icons (`design/icons/app-icons/tray-*.png`,
  copied to `Assets\` and wrapped as ICOs at run time) for not connected,
  connected, talking, muted, deafened; the Mac status item's menu (state, mic
  mode, Mute, Deafen, Show, Disconnect, Quit) plus the Tauri app's "Keep
  running in the tray when closed" (on by default, kept in `desktop.json`
  beside the settings, not in the web schema). With it on, closing the main
  window hides it and the session goes on; a left click on the icon brings it
  back. No efficiency mode for the hidden process (it plays audio).

## Test mode

For the VM suite, a port of the Mac's (`docs/macos.md`, "Test mode"):
`dotnet/src/Neo.Shell/TestModeCore*.cs` (the words that need only the model,
shared with the Linux client) and `windows/src/Neo.App/TestMode*.cs` (the
Windows ones). It implies `NEO_EPHEMERAL` (a fresh
identity per launch, no Credential Manager, no saved settings).

| Variable | What it does |
|---|---|
| `NEO_TEST_JOIN=host:port[/channel]` | Join at launch, then that channel. |
| `NEO_TEST_NAME` | The name to join with (default `win-<pid>`). |
| `NEO_TEST_TRANSPORT=quic\|relay` | Dial only that path. |
| `NEO_TEST_TOFU=accept` | Trust a new self-signed certificate (never a changed one). |
| `NEO_TEST_TONE_HZ` | A sine instead of the microphone (no capture), through the manual gate: automatic audio opens only on voiced frames, and a steady sine is not voiced (the Mac's rule too). |
| `NEO_TEST_RECORD=path` | Write the mixed output to a float WAV. |
| `NEO_TEST_CONTROL=stdin\|tcp:<host>:<port>` | Where commands come from (default stdin). |
| `NEO_TEST_NOTIFY=post` | Post real chat toasts (test mode only reports them by default). |
| `NEO_TEST_AUDIO=virtual\|device` | Test mode uses Neo.Audio's virtual device on the real clock (no OS audio at all); `device` keeps WASAPI. `NEO_TEST_WAV` loops a WAV as the virtual microphone. |

It says the Mac's `neotest <word> k=v` lines (`started`, `window id=<HWND>`,
`status`, `untrusted`, `trusted`, `connected`, `channel`, `user`, `left`,
`talking`, `target`, `listening`, `volume`, `transmit`, `stats`,
`restore-failed`, `error`, `quit`) and takes the Mac's core commands
(`quit`, `channel`, `whisper`, `shout`, `listen`, `unlisten`, `volume`,
`localmute`, `hold`, `release`, `mute`, `deaf`), plus:

- `shot <path>`: a PNG of the app's own window (`PrintWindow` with
  `PW_RENDERFULLCONTENT`, encoded by WIC), answered by `neotest shot path=
  width= height= bytes=`.
- `record-tail <seconds>`: the end of the `NEO_TEST_RECORD` WAV as
  `neotest record-tail rate= data=<base64 float32>`, to the asker only: how
  a suite on another machine runs its Goertzel on what the app heard.
  `record-tail <seconds> s16` answers `format=s16` with 16-bit samples, half
  the bytes (the driver asks for it; an older app answers float32).
- `neotest control port=<n>` when listening on TCP.
- The control connection (once it died silently both ways while
  the app went on): the driver (RemoteTcp, LinuxVm too) sets TCP keepalive,
  pings with `health` when the line has been quiet for 2 s, and takes no
  answer within 3 s (or a close that is not a refusal) as a dead
  connection. It connects again, skips the history the app replays to a new
  client, and sends again the commands written since the last data
  received (but `say`, `dm` and the other words that would act twice),
  logging `control: reconnected after …`. A refused connect means the app
  has quit. `control-blackhole` (the connection goes dead both ways, kept
  open) and `control-reset` (an RST) try it on purpose.
- `health`: answered by TestModeIO on the reader thread, not on the
  UI thread, so it answers while that thread is stuck: `neotest health
  ui_ms=<how long the UI thread has owed the watchdog's turn> running=<the
  command it is in> running_ms= pending=<commands posted, not run> stalls=
  longest_ms= write_ms=<the oldest write to a client in progress> queued=
  tx_steps= decode_steps= renders= voice_in= voice_out=` (the audio threads'
  heartbeats and libneo's voice frames in and out).
- `neotest stall ui_ms= running= pending= [recovered=1] [dump=<path>]`: the
  watchdog (a heartbeat posted to the UI thread every 250 ms) saw it owed
  for 2 s; again every 5 s while it lasts, and once it ends. Past 5 s, once
  per process, `MiniDumpWriteDump` writes
  `%TEMP%\mumble-neo-stall-<pid>.dmp` (`dotnet-dump analyze`, `clrstack
  -all`). Lines to a TCP client go out on its own writer thread: a socket
  that stops draining no longer stops the UI thread. When a step of
  windows-e2e fails, the driver asks each app for `health` and fetches its
  stdout (every line it said), stderr, the tail of `%TEMP%\mumble-neo.log`
  and any stall dump into `.gate/logs/windows-e2e/diag/<step>/`.
- `shot-screen <path>` (lane 3): the screen over the window, BitBlt instead
  of PrintWindow. A `MenuFlyout` is drawn in a popup window of its own, so
  an open menu is not in `shot`; the window must be in front
  (`whisper-menu open` brings it forward). A screenshot taken by another
  process (`windows/vm/shot.sh`) takes the focus and closes the menu first.
- Voice controls (`TestMode.Voice.cs`): the Mac's `ptt down|up`, `mode
  vad|ptt|ptt-mute`, `loopback on|off`; `key down|up <code> [typing]` (a key
  through the router, as the main window feeds it; `Ctrl+Shift+KeyM` style
  chords too); `sendkey down|up|tap <code>…` (real key events through
  `SendInput`, which the global hook sees); `globalkey <accelerator>|off`;
  `keys`; `devices`, `device input|output <id>|default`, `processing
  ec= ns= agc=`, `audio-report`; `tray`, `tray-menu [x y]` (opens the
  tray's menu, for a desktop screenshot), `tray-pick <action>`; `window
  close|show|hide` (close is WM_CLOSE, as the X button); `open-settings
  <pane>`, `close-settings`; `theme system|light|dark` (the Appearance
  setting while running, `neotest theme value=`); `dock-menu
  input|output|off`. It says `neotest
  keys ptt= target= loopback= recording=` and `neotest tray state=` whenever
  they change, and `neotest hotkeys plan= hook= errors=` at start and when
  the global plan changes (the shared step 7 takes its key-path checks,
  `keyPaths`, when an app says `hotkeys`; Linux takes them too).
- Camera (`TestMode.Camera.cs`): `camera-tiles`, `camera-shot <path>`,
  `camera-menu`, beside the shared `camera …` words (below, "Camera video").

Over TCP (Neo.Shell's `TestModeIO.cs`) each client first gets every line said so far,
then the live ones; stdin is not read; when the last client disconnects,
the app quits (stdin closing does the same in stdin mode). The chat, voice
control, identity and avatar words of the Mac's Phase 3 lanes come with the
Windows lanes, each in its own `TestMode.<Lane>.cs` implementing a
`Register*` partial method (and `JoinOptions` for the identity lane).

Avatars and comments (`TestMode.Blobs.cs`, the Mac's `TestModeBlobs.swift`):
`avatar <path>` (centre crop, fit under `max_avatar_bytes`, upload: `neotest
avatar-uploaded hash= mime= px= bytes=`), `avatar-dialog <path>`, `comment
<text>` (`\n` for a newline; `neotest comment-saved via=inline|blob bytes=
[hash=]`), `comment-dialog`, `inspect <name>`, `close-dialog`; every user's
avatar and long comment is reported once loaded (`neotest avatar session=
name= hash= bytes= decoded=0|1 cache=0|1`, `neotest comment …`). Windows
adds `blobs`: `neotest blobs cache=disk|memory files= size= loaded= views=
pictures=`, then one `neotest shown session= name= views= pictures=` per
user (how many avatar views on screen show that user's picture). The blob
cache is `%LOCALAPPDATA%\Mumble Neo\blobs` (64 MB, least recently used out
first), in memory under `NEO_EPHEMERAL` and test mode, as on the Mac.

Chat (`TestMode.Chat.cs`, the Mac's `TestModeChat.swift`): `say <text>`,
`dm <name> <text>`, `focus on|off|auto`, and the lines `chat`, `sent`,
`unread total= room= direct=`, `badge count= shown=0|1` (the taskbar took
it), `notify kind=direct|mention from= line= posted=0|1`, `sound
kind=message|join|leave played=0|1` (PlaySound took it), `focus`. Windows
adds `notify post|report` (real toasts or not), `notify-open [conversation]`
(what a click does, without one), `toast-click` (finds the toast's window,
`Windows.UI.Core.CoreWindow` "New notification", and clicks it: Windows'
own activation path, answered by `neotest opened conversation= ok=`) and
`desktop-shot <path>` (the whole screen, for the toast and the taskbar).

## Chat on the desktop

`ChatDesktop.cs` is the Mac's `Notifications.swift`: the main window counts
as focused (what is on screen is read) while it is active, shown and not
minimised; `ChatInbox` (Neo.Core) decides what notifies (a direct line or a
mention while away) and when the message cue plays (the "Sound for new
messages" setting; join and leave by "Sound when someone joins or leaves").

- **Toasts**: `ChatNotifier.cs`, Windows App SDK `AppNotificationManager`,
  registered at startup (unpackaged: it writes the app's COM activator under
  HKCU for the exe) and unregistered on quit. A toast carries the
  conversation (`room` or `direct:<key>`, the Mac's thread id); a click while
  the app runs (in front, behind, minimised) opens it and brings the window
  forward, or toasts "They are no longer here.". A click after the app quit
  starts it with no session to open: that launch only logs it. The toast is
  muted; the app's own cue plays by the settings. **Not when elevated**:
  `AppNotificationManager.IsSupported()` is false in an elevated unpackaged
  process (run as administrator, or through `run-interactive.ps1`, whose
  task runs at the highest level unless `-Limited`); the app then posts
  none and logs why.
- **Cues**: `ChatSoundPlayer.cs`, Neo.Core's `ChatSounds` WAVs (the web's
  `beep.ts`) through winmm `PlaySound(SND_MEMORY | SND_ASYNC)` on the default
  output, outside the voice engine (never sent, never recorded).
- **Badge**: Neo.Platform's `TaskbarBadge`, the inbox's total unread as the
  taskbar button's overlay icon, none at 0 ("9+" above nine).

Identity (`TestMode.Identity.cs`, the Mac's `TestModeIdentity.swift`):
`NEO_TEST_ADMIN_TOKEN` and `NEO_TEST_LINK_CODE` go into the join; lines
`self`, `linkcode`, `keys`, `admin`, `dialog`; commands `register`,
`linkcode`, `keys`, `admin`, `dialog <kind> [name]`. Windows adds, for its
run of the identity step: `menu user|channel <name>` (opens that row's
context menu, as a right click would, inside the window so `shot` sees it,
and says its items as drawn: `items=Kick…:1,Ban…:0,…`) and `menu off`;
`press <label>` (a dialog's button, through its automation peer);
`serverinfo` and `userinfo <name>` (what the server and user info dialogs
show, from the live engine: the pinned hashes, three polls of UserStats).
The step checks the menus of an admin against a registered non-admin's, the
identity dialog's own link code, and a second app redeeming the admin's code
(`NEO_TEST_LINK_CODE`) and replacing its session.

```powershell
# by hand in the VM's desktop session (run-interactive.ps1), then talk to port 47600 from the host
$env:NEO_TEST_JOIN='192.168.64.1:8443'; $env:NEO_TEST_TOFU='accept'; $env:NEO_TEST_TONE_HZ='1100'
$env:NEO_TEST_CONTROL='tcp:0.0.0.0:47600'; & cmd.exe /c 'C:\neo\<lane>\windows\publish\win-arm64\MumbleNeo.exe'
```

## Camera video

The shared layer in `dotnet/` carries camera video end to end; this app adds
the camera devices (Media Foundation) and the drawing. libneo owns
the protocol and the send policy ([libneo.md](libneo.md), "Camera video");
`dotnet/` does the media side and the app state, shared with the Linux
client.

**What the shared layer does:**

| Where | What |
|---|---|
| `dotnet/scripts/native.sh` | `neovpx.dll`: libvpx v1.17.0 (fetched, SHA-256 pinned) cross-built with zig, Neon on win-arm64, portable C on win-x64, behind `dotnet/scripts/neo_vpx.c` (a small non-variadic VP9 API: L1T1..L1T3, keyframes only when forced, error-resilient with temporal layers so the base layer decodes alone) |
| `Neo.Native` | the `neo_camera_*` bindings, `LibNeoClient` camera calls (`ClientConfig.camera` registers the camera callbacks at creation), the `CAMERA` event, `MonoClock` (QPC here), the neovpx bindings |
| `Neo.Video` | the codec seam `IVideoEncoder` / `IVideoDecoder` / `IVideoCodecFactory` (libvpx: `VpxCodecFactory`); the camera seam `ICameraDevices` / `ICameraSource`; `CameraSender` (the send loop: per-layer encoders, scaling to each layer, `config_gen`, keyframes, `NEO_CAMERA_SKIPPED` / `FAILED`, the local preview); `CameraReceiver` (a decoder per watched sender, resets, decode errors to `neo_camera_decoder_reset`, waiting for `present_mono_ns`); `CameraBridge`, Neo.Core's `ILiveCamera` over all of it; `SyntheticCameraDevices` (a moving test pattern) |
| `Neo.Core` | `User.Camera`, `ServerConfig.Camera`, `Perm.Camera` (0x2000), `camera_enabled`; settings v13 (`cameraDeviceId`, `cameraQuality`, `cameraViewQuality`, `cameraAutoShow`, as the web's); `IEngine`'s camera calls (`StartCameraAsync`, `StopCamera`, `SetCameraQualityAsync`, `SetCameraDeviceAsync`, `SetCameraWatch`, `SetCameraSink`, `LocalCamera`, `CameraSupport`, the `LocalCamera` / `CameraStats` / `CameraWatchRefused` events); `LiveEngine`'s glue (start, refusals, reconnects, the wanted set sent again after every `CONNECTED`); `AppModel`'s camera state (`LocalCamera`, `OwnCamera`, `CameraBlocker`, `GridCameras`, `CameraShown`, `CameraFocus`, `ReportCameraTile`, `WindowHidden`: the wanted set debounced 250 ms, sent again after every sync, nothing received after 10 s hidden); `FakeEngine` cameras (Alice and Carol, `NEO_FAKE=cameras` fills the Lobby) with synthetic pictures |
| `Neo.Live` | `LiveStack` announces `camera-v1` when neovpx loads, and builds the bridge with `PlatformServices.CameraDevices` |
| `Neo.Shell` | `CameraGrid` (the tiles: your preview first, then your channel's cameras by name; the layout of 16:9 tiles, the enlarged one with the others in a row under it; letterboxing; the camera badge's label, tooltip and action), `CameraFrameStore` (`AppServices.CameraFrames`: the engine's sink, the newest picture per camera, `Updated` / `Ended` events, counters), test mode's camera words |

### Capture (Neo.Platform/Camera)

`WindowsCameras.Create()` is `PlatformServices.CameraDevices`: Media
Foundation through its WinRT face, `Windows.Media.Capture` (type-checked by
the compiler, and the frame reader converts MJPEG and YUY2 for us; an
`IMFSourceReader` by hand would need IMFAttributes' thirty-odd vtable slots
right with nothing to catch a slip but a crash).

- **List** (`WindowsCameraDevices`): the enabled video capture devices
  (`DeviceClass.VideoCapture`), kept current by a `DeviceWatcher` (a camera
  plugged in or out while the app runs is in the next menu); the id is the
  device interface path (`\\?\USB#VID_…`), the name made unique with
  " (2)" (`CameraLogic.UniqueNames`). The first `List` waits up to 2 s for
  the watcher's first pass. "" (System default) is the first camera on the
  front panel (a laptop's own), else the first listed
  (`CameraLogic.DefaultIndex`); a saved id that is not present fails with
  "The camera is not connected."
- **Open** (`WindowsCameraSource.Open`, on the bridge's worker thread): a
  `MediaCapture` (video only, `MemoryPreference.Cpu`, exclusive control so
  the format can be set), its colour source (record stream, else preview)
  set to the format nearest the preset's capture (`CameraLogic.PickFormat`:
  the preset's size at its rate, then that size at any rate, then the
  biggest smaller one keeping the rate, then the biggest smaller one, then
  the smallest bigger one; ties to the higher rate, then NV12 over YUY2 over
  MJPEG; H.264 and depth formats are skipped), and a `MediaFrameReader`
  asking for NV12 (`MediaEncodingSubtypes.Nv12`, `Realtime`). The reader is
  started in `Open`, so a camera that is denied, busy or gone fails there
  with a sentence; the size and rate reported are the format set.
- **Frames**: `FrameArrived` (a Media Foundation worker) takes the latest
  frame, locks its `SoftwareBitmap` and hands the two NV12 planes to the
  handler in place (`IMemoryBufferByteAccess` through the reference's native
  pointer, the plane descriptions' offsets and strides, bounded by the
  buffer: `CameraLogic.PlaneLength`), under a lock `Stop` takes, so no frame
  is delivered after `Stop` returns. A driver that hands out something else
  is converted with `SoftwareBitmap.Convert`. The capture time is the
  frame's `SystemRelativeTime` (QPC in 100 ns, the same clock as
  `MonoClock`), or 0 when it is missing or a second off (`CameraLogic.CaptureNs`).
- **Errors** (`CameraLogic.UserMessage`, `StartStatusMessage`): access
  denied (E_ACCESSDENIED, `UnauthorizedAccessException`, the stream
  `BlockedForPrivacy`) is "Camera access is turned off. Allow it in Windows
  Settings > Privacy & security > Camera (“Let desktop apps access your
  camera”)."; a sharing violation, `MF_E_HW_MFT_FAILED_START_STREAMING`,
  `MF_E_VIDEO_RECORDING_DEVICE_PREEMPTED` or the reader's
  `ExclusiveControlNotAvailable` is "in use by another app"; a removed or
  missing device "not connected"; anything else names the HRESULT.
  `MediaCapture.Failed` and the stream state `Shutdown` after the start are
  `OnCameraLost` (the engine turns the camera off with that sentence).
- `Stop` and `Dispose` stop the reader and release the device on the thread
  pool (the caller may be the UI thread), each bounded at 3 s.

### Drawing (Neo.App/CameraViews.cs)

- **The grid** (`CameraGridView`) above the chat, in a row of its own
  (`Workspace`) sized to 45% of the column, 62% with a camera enlarged, at
  least 160 px (`CameraGridView.GridHeight`, as Linux and the Mac; there is
  no splitter), collapsed while it has no tile. The tiles sit in a `Canvas`
  at `CameraGrid.Layout`'s places. A tile is a dark rounded `Border`: the
  picture (an `Image` over a `WriteableBitmap`, `Stretch.Uniform`: the
  letterboxing), a `ProgressRing` while your camera starts, the name in a
  pill, an accent border when enlarged. A click enlarges someone's camera, or
  goes back to the grid.
- **Pictures** (`CameraBitmaps`): on `CameraFrames.Updated` (a decoder's or
  the capture's thread) the newest frame is taken and converted there to
  BGRA (`VideoFrame.ToBgra`, BT.601) into a pooled buffer, posted once per
  dispatcher turn and copied into the tile's `WriteableBitmap`
  (`PixelBuffer`, `Invalidate`). Your preview is mirrored by the `Image`'s
  `ScaleTransform`. Older pictures are dropped, never queued; `Ended` clears
  the tile.
- **Reporting**: each other person's tile (size, `XamlRoot.RasterizationScale`)
  goes to `model.ReportCameraTile` on every layout, hidden when the grid is,
  null when the tile goes; `ChatDesktop` sets `model.WindowHidden` when the
  window is in the tray or minimised.
- **Controls**: the voice dock's camera `SplitButton` (toggles the camera,
  accent while on; while `CameraBlocker` says why not it stays enabled,
  dimmed, with the reason as its tooltip and as a toast on a click, since a
  disabled WinUI control shows no tooltip; the arrow opens the camera and
  "Camera quality" menu, `CameraMenu`); the camera badge beside names in the
  tree and the member list (`CameraBadges`: an icon, or a small button doing
  `CameraGrid.Act`); Settings > **Video**: camera (with "Saved camera (not
  connected)" for a saved one that is gone), camera quality, incoming video
  quality (each with its description), show cameras automatically.

**Packaging**: `neovpx.dll` (from `make dotnet-native`, for win-arm64 and
win-x64) goes next to the exe: Neo.App.csproj copies it when present, and
`windows/scripts/publish.ps1` requires it and checks it is in each publish
folder (a release without it would have cameras off: no `camera-v1`);
`windows/vm/sync.sh` sends it with the rest of `dotnet/native/win-*`.

### Test mode, e2e and tests

**Test mode.** With `NEO_TEST_JOIN` the camera is the synthetic test
pattern (`NEO_TEST_CAMERA=synthetic`, the default in test mode; `device` keeps
the OS cameras, `off` sends none). The words (`TestModeCore.Camera.cs`):

| Word | What |
|---|---|
| `camera on\|off` | Turn your camera on (Settings' device and quality) or off. Each change says `neotest camera phase=idle\|starting\|live share= width= height= fps= quality= error=`. |
| `camera state` | The same line now. |
| `camera quality <q>`, `camera view <q>` | "Camera quality" / "Incoming video quality" (`auto`, `high`, `mid`, `low`, `verylow`). |
| `camera device <id>\|default`, `camera devices` | Pick the camera; list them (`neotest camera-device id= name=`, then `neotest camera-devices count=`). |
| `camera autoshow on\|off`, `camera show\|hide <name>`, `camera focus <name>\|off` | The grid's choices. |
| `camera tile <name> <w> <h> [scale] [hidden]` | Report a tile as a drawn one would. |
| `cameras` | `neotest cameras grid= wanted= focus= blocker=` (the wanted set flushed first). |
| `camera frames` | `neotest camera-frames session= frames= width= height= luma= mirrored=` per camera with a picture (session 0 is your preview; `luma` the newest picture's sampled mean), then `total=`. |
| `camera stats` | `neotest camera-stats send_fps= send_kbps= step= layers= view=`. |
| line `neotest camera-refused session= message=` | The server refused to send a camera. |

The window adds (`TestMode.Camera.cs`, as the Linux app):

| Word | What |
|---|---|
| `camera-tiles` | The grid as drawn: `neotest camera-tile session= self= x= y= width= height= picture=<WxH\|-> mirrored= focused=` each, then `neotest camera-tiles count= grid=<WxH> visible=` |
| `camera-shot <path>` | A PNG of the camera grid alone (`RenderTargetBitmap`, answered like `shot`) |
| `camera-menu` | Open the dock's camera menu (`neotest camera-menu open=0\|1`; `shot-screen` draws it) |

**e2e.** `PLATFORM_CAPS.windows.camera` is on, and `camera` is in
`windows/test/e2e-voice.mjs`'s steps (`WINDOWS_E2E_STEPS=camera` alone):
`stepCamera` sends the app's synthetic camera to a web client and a second
app (dark), the web client's camera to the app, with grid screenshots in
`.gate/logs/windows-camera/`. The VM has no camera: the suite never needs
one.

**Tests on the host** (`make dotnet-test`): libvpx round trips (the L1T3
pattern, forced keyframes, the base layer alone, resets, bitrate), the send
loop and the viewers on a scripted core, the bridge with the synthetic
camera, the selectors and the app model's wanted set, FakeEngine's cameras,
LiveEngine's glue, the grid; and against a real server, a synthetic camera
from one libneo client decoded in another (`Neo.Native.Tests`
`CameraServerTests`) and the same through two `LiveStack`s
(`Neo.Live.Tests` `LiveCameraTests`).

**Tests of this app's part** (`Neo.Platform.Tests` `CameraTests`):
`CameraLogicTests` (format choice, frame rates, HRESULTs and start statuses
to sentences, capture times, plane bounds, names, the default camera) run on
any host; on Windows the device list and an unknown camera's sentence
(`WindowsFact`), and with `NEO_CAMERA_TESTS=1` a real camera delivering NV12
and nothing after `Stop` (`CameraFact`).

Checked in the VM (win-arm64): the app builds, `CameraTests` pass, and
`stepCamera` passes: the synthetic camera encoded by neovpx.dll and decoded
by a web client and a second app, the web client's camera decoded here, the
grid in light, dark and enlarged.

**Not yet checked:** a real camera (Media Foundation capture, MJPEG through
the frame reader's conversion, the privacy and in-use sentences, unplugging):
the VM has none, so `WindowsCameraSource` has only run as far as "no such
camera"; win-x64 and its portable-C VP9 speed (arm64 has Neon; the host
measured 2.9 ms per 720p frame at speed 8 with Neon).

## The end-to-end suite

`WINDOWS_GATE=1 make windows-e2e` (the gate suite of the same name) runs
`windows/test/e2e-voice.mjs`. The steps are shared with the Mac's suite in
`web/integration/native-e2e.mjs`: a `NativeApp` with two transports,
`LocalProcess` (the Mac: a child process) and `RemoteTcp` (Windows). The
target:

1. holds `windows/vm/lock.sh` for the whole run (`WINDOWS_LOCK_WAIT`, default
   3600 s);
2. builds the DLLs, syncs the tree into `C:\neo\$WINDOWS_E2E_LANE` (default
   `e2e`; `WINDOWS_SYNC_FLAGS=--dirty` adds uncommitted files) and publishes
   the app there;
3. runs the suite through `web/integration/run.sh` with
   `E2E_HOST=192.168.64.1` (`WINDOWS_E2E_HOST`): the server listens on
   0.0.0.0 on the host, the headless Chromium clients use that address, and
   the VM reaches it through the UTM shared network's gateway. The macOS
   firewall is off on this host; with it on, the server's first start would
   ask to accept incoming connections.

Each app instance starts in neo's desktop session through
`run-interactive.ps1 -NoWait -OutDir C:\neo\<lane>\run\<label>-<run>`
(`cmd /c` waits for the GUI app, so that folder's `exitcode.txt` is the
app's exit code), with `NEO_TEST_CONTROL=tcp:0.0.0.0:<port>`, a port in
47600-47699. The suite opens those ports in the VM's firewall once (rule
`neo-test-control`), stops leftover instances of the lane's exe and empties
its run folder. Screenshots are the app's `shot`, fetched with scp into
`.gate/logs/windows-e2e/`.

Launching an instance this way takes seconds, and much longer under a full
gate's load, so `NativeApp.waitFor`'s windows count from the app's first
line, not from the launch (the launch has its own cap, `NativeApp.LAUNCH_MS`,
150 s); otherwise a slow start ate the TOFU wait of step 1 while the app then
connected. `node --test windows/test/*.test.mjs` (in `make dotnet-test`)
checks this on the host.

Steps (the plan's numbers): **1** QUIC voice both ways with a web client,
ciphertext only on the server, a screenshot; **3** (`whisper`) from Side,
a whisper to a web client in Root (target 1 by fingerprint), a shout into
Root, a held target key (`hold`/`release`, the API the key router calls),
listening to Root, local volume 0 silencing a peer in the recording, and the
Windows screenshots of the Whisper menu, the voice targets editor and the
local volume popover (`TestMode.Whisper.cs`: `whisper-menu`, `targets-editor`,
`volume-popover`, `shot-screen`, plus `targets` and `priority`); **4** a server restart while
the app is in Side and self-muted (it reconnects, Restore puts it back,
voice flows again); **5** the relay forced on both sides; **2** chat
(`stepChat`, as the Mac) and **2b** `chat-desktop` (Windows only: a second
app instance started unelevated, `NEO_TEST_LIMITED=1` passing `-Limited` to
`run-interactive.ps1`, posts real toasts; the taskbar badge, a desktop
screenshot, a click on the toast); **3** whisper, shout, a held target,
listening and local volume; **6** avatars and comments; **identity**
(registering, link codes both ways, the admin token, the permission-filtered
context menus, the info dialogs on live data); **7** push to talk, mute and
deafen (`stepVoiceControls`, with the key checks Windows and Linux take:
typing, the window key, a real F13 through the hook or the portal). A new step goes into `STEPS` in
`windows/test/e2e-voice.mjs` once the app answers its words
(`WINDOWS_E2E_STEPS=quic,chat,close-alice,restart,relay` tries a list
without editing).

## Test VM

The Windows client is built and tested in a Windows 11 ARM64 virtual machine
on the Mac, **`mumble-neo-win`**, run by [UTM](https://mac.getutm.app)
(QEMU backend with Apple's hypervisor, so no emulation). Nothing about it is
done by hand: `windows/vm/` holds the scripts that download Windows, install
it unattended, provision the toolchain, and let agents drive the VM over SSH.

| | |
|---|---|
| Guest | Windows 11 Pro ARM64, English (US), from Microsoft's own ISO |
| Hardware | `virt` aarch64, 6 cores, 8 GB, UEFI, TPM 2.0, 100 GB NVMe (sparse), virtio-net, virtio-ramfb display (1280x800), Intel HDA sound (`intel-hda` + `hda-duplex`, inbox driver: endpoints "Speakers" and "Line In", for the WASAPI tests) |
| Network | UTM "shared" (macOS vmnet NAT, 192.168.64.0/24), fixed MAC `52:54:00:4e:45:4f` |
| Account | `neo`, local administrator, password `neo`, logged on automatically at boot |
| Access | OpenSSH server, key only, PowerShell as the shell; host key `~/.ssh/neo_winvm_ed25519` |
| Toolchain | .NET 9 SDK, Git, Go (the host's version), UTM guest tools, Developer Mode. No Visual Studio |
| Work dirs | `C:\neo\<lane>` per agent (Defender excludes `C:\neo`), `C:\neo\tmp`, `C:\neo\bin`, logs in `C:\neo\setup` |

Unless the host has memory for both, run either the Tart VM
`mumble-neo-mac` (the macOS suites) or this one: `tart stop mumble-neo-mac`
before booting Windows, and the other way round.

### Recreating it from zero

```sh
windows/vm/fetch-iso.sh   # ~9 GB into ~/Library/Caches/mumble-neo/winvm, hash-checked
windows/vm/create.sh      # VM + unattended install + SSH + provisioning, 30-60 min
windows/vm/smoke.sh       # optional: build and screenshot the WinUI sample
```

`create.sh --replace` deletes an existing `mumble-neo-win` first (its disk
too); `--no-provision` stops when SSH answers (then `windows/vm/provision.sh`).

What each step does:

- **`fetch-iso.sh`** asks Microsoft's software-download API for the
  Windows 11 ARM64 ISO (the flow Fido and Mido use: the edition id from
  microsoft.com/software-download/windows11arm64, a session registered with
  `vlscppe` and `ov-df`, then the SKU and a 24-hour link) and checks it against
  the SHA-256 that same page publishes. It also fetches virtio-win (the ARM64
  drivers: NetKVM for the NIC, viogpudo for the display) and the Win32-OpenSSH
  ARM64 MSI, both pinned with a SHA-256. A file that already verifies is not
  downloaded again. If Microsoft refuses the session ("Sentinel marked this
  request as rejected"), the script stops and names the path to save a
  browser download to; it never uses a mirror. The cache lives outside the
  repo, so it survives worktrees (`NEO_WINVM_CACHE` moves it).
- **`make-unattend-iso.sh`** (run by `create.sh`) packs `neo-unattend.iso`
  with `hdiutil makehybrid`: `autounattend.xml`, the drivers under
  `$WinPEDriver$`, and `neo\` (`firstlogon.ps1`, the host's public key, the
  OpenSSH MSI, the password for auto-logon).
- **`autounattend.xml`**: LabConfig bypasses (TPM, Secure Boot, RAM, CPU,
  storage; a safety net, the VM has a TPM), wipes disk 0 into EFI/MSR/Windows,
  installs Windows 11 Pro with Microsoft's generic install key, no dynamic
  update, `BypassNRO`, a local admin `neo` with auto-logon, every OOBE page
  hidden. The first logon runs `firstlogon.ps1` from the CD.
- **`firstlogon.ps1`**: virtio drivers, OpenSSH from the MSI (key only,
  `administrators_authorized_keys` with the Administrators+SYSTEM-only ACL
  sshd demands, PowerShell as `DefaultShell`), firewall rule, network profile
  Private, Defender exclusion for `C:\neo`, no sleep/hibernate/monitor-off,
  no lock screen or screen saver, auto-logon made permanent, UAC without
  prompts, no automatic Windows Update installs or reboots. Log:
  `C:\neo\setup\firstlogon.log`.
- **`create.sh`** makes the VM through UTM's AppleScript dictionary, then
  edits what AppleScript cannot set (TPM, RTC in local time, no directory
  share) in the bundle's `config.plist` and has UTM reload it. `--bundle`
  writes a whole `.utm` bundle instead, as a fallback. It starts the VM, gets
  the firmware past "Press any key to boot from CD" with UTM's `input
  keystroke`, waits for SSH, then provisions.
- **`provision.sh` / `provision.ps1`**: copies the in-VM helpers to
  `C:\neo\bin`, installs the .NET 9 SDK, Git for Windows, Go (the version
  `go version` prints on the host) and the UTM guest tools from their vendors'
  official downloads, each checked against the vendor's published hash
  (dotnet's release metadata, GitHub's asset digests, go.dev's JSON), turns on
  Developer Mode, and reboots once. Re-running it updates what is outdated.
  winget is not used: on a fresh install it appears only after the Store has
  updated App Installer for the logged-on user, and it is unreliable over SSH.

### Using it

The scripts find the VM's address themselves (below). Every agent works in
its own `C:\neo\<lane>`, and holds the lock for anything heavy or graphical.

```sh
windows/vm/ssh.sh 'dotnet --info; go version; git --version'   # run PowerShell
windows/vm/ssh.sh -f script.ps1 -Param value                    # copy a .ps1 over and run it
windows/vm/ssh.sh - < script.ps1                                # PowerShell from stdin
windows/vm/ssh.sh                                               # interactive shell
windows/vm/ssh.sh --raw <ssh args>                              # plain ssh

windows/vm/sync.sh <worktree> <lane> [--dirty]                  # git archive HEAD (+ uncommitted) -> C:\neo\<lane>
windows/vm/lock.sh [-w secs] [-n name] -- <command...>          # one agent at a time
windows/vm/ssh.sh -f windows/vm/run-interactive.ps1 -Command '& C:\neo\x\app.exe' [-TimeoutSec 60 | -NoWait]
windows/vm/shot.sh out.png                                      # screenshot of the VM desktop
windows/vm/console-shot.sh out.png                              # the UTM window, from the host (install debugging)
windows/vm/wait-ssh.sh [secs]                                   # wait until SSH answers
windows/vm/smoke.sh [out.png]                                   # sync + build + run + screenshot the sample
```

- **`ssh.sh`** sends the command as `powershell -EncodedCommand`, so quoting
  survives as written, and exits with the command's status (a native
  program's `$LASTEXITCODE`, or 1 if the last statement failed). The session
  is neo's, elevated. It has no desktop: windows it opens are invisible.
- **`sync.sh`** overlays: files deleted by earlier commits stay in the VM and
  `bin/`/`obj/` are kept, so builds stay incremental. `--dirty` adds modified
  and untracked, non-ignored files and removes files deleted since HEAD.
  Start over with
  `ssh.sh 'Remove-Item -Recurse -Force C:\neo\<lane>'`.
- **`run-interactive.ps1`** runs a command inside neo's desktop session,
  through a one-off scheduled task with an interactive token (LogonType
  Interactive, highest run level), in a hidden console. Without `-NoWait` it
  waits (default 600 s, exit 124 on timeout), then prints the command's
  stdout and stderr and exits with its code. `-NoWait` returns as soon as the
  task has started, leaving e.g. a GUI app up for `shot.sh`; its output stays
  in `C:\neo\tmp\ri-<id>`. A copy lives at `C:\neo\bin\run-interactive.ps1`
  for scripts already in the VM.
- **`lock.sh`** is `flock(2)` through perl (macOS has no `flock(1)`) on
  `~/Library/Caches/mumble-neo/winvm/<name>.lock`, shared by all worktrees.
  The kernel releases it when the holder exits or dies, so it never goes
  stale; a waiter prints who holds it. `-w` gives up with exit 75. A
  background process the command leaves behind inherits the lock: don't.
- **`shot.sh`** captures the whole virtual screen from inside the desktop
  session (a DPI-aware PowerShell `CopyFromScreen`) and copies the PNG back.
- **`smoke.sh`** is the end-to-end check: it builds `windows/vm/sample`, a
  WinUI 3 app whose window is built in code (`App.xaml` plus
  `App.xaml.cs`; `NeoSmoke.csproj`: `UseWinUI`, unpackaged,
  win-arm64, Windows App SDK self-contained, `Microsoft.WindowsAppSDK` +
  `Microsoft.Windows.SDK.BuildTools` from NuGet), with `dotnet build` only,
  runs it in the desktop, takes a screenshot (`windows/vm/evidence/`, ignored)
  and fails if the app is no longer running.

**Finding the VM.** UTM's shared network is macOS vmnet, whose DHCP server
(bootpd) writes every lease to `/var/db/dhcpd_leases`. The VM's NIC has a
fixed MAC, so `winvm_ip` in `windows/vm/lib.sh` takes the newest lease for
`52:54:00:4e:45:4f` (bootpd writes it as `1,52:54:0:4e:45:4f`).
`NEO_WINVM_IP` overrides it. The other settings (`NEO_WINVM_NAME`, `_KEY`,
`_CACHE`, `_MAC`, `_USER`) are at the top of `lib.sh`.

**Start, stop, snapshots** go through UTM: `utmctl start mumble-neo-win`,
`utmctl stop mumble-neo-win`, or AppleScript (`tell application "UTM" to
create snapshot virtual machine "mumble-neo-win" named "clean"`). After a
start, `wait-ssh.sh`.

### Gotchas

- **UTM's "What's New" sheet.** A fresh or updated UTM opens it at launch;
  while it is up, AppleScript `start` hangs until the AppleEvent times out,
  and UTM 5.0.7 crashed (a SwiftUI segfault) when it opened the VM window
  behind it, taking QEMU and the running install down. `create.sh` marks the
  notes as read (`ReleaseNotesLastVersion` in UTM's container preferences)
  before launching UTM.
- **"Press any key to boot from CD or DVD"** waits a few seconds and then
  falls through to the UEFI shell, where nothing happens. `create.sh` sends
  Enter once a second for a minute, then, in case the prompt was missed,
  types `FS0:\efi\boot\bootaa64.efi` into the shell. If an install still sits
  at `Shell>` (see `console-shot.sh`), do the same by hand.
- **The screen is black ("Display output is not active") during Setup.**
  Once WinPE takes over from the firmware's framebuffer, the virtio display
  stays dark until Windows' own display driver is up. The install is fine;
  watch the disk grow, or the DHCP lease (WinPE already has the network).
- **Drivers without drive letters.** `DriverPaths` in the answer file need
  fixed drive letters, and three USB CD drives get unpredictable ones in
  WinPE. The drivers sit in `$WinPEDriver$` at the root of
  `neo-unattend.iso` instead, which Setup searches on every drive and
  injects into both WinPE and the installed system.
- **UEFI cannot read neo-unattend.iso** (a plain ISO 9660 image without an El
  Torito image), so no `startup.nsh` trick; Windows Setup reads it fine.
- **AppleScript cannot set** the TPM or the RTC mode; `create.sh` edits
  `config.plist` in `~/Library/Containers/com.utmapp.UTM/Data/Documents/` and
  runs `reload configuration`. Removable drives (the ISOs) are UTM bookmarks
  in its preferences, not in `config.plist`.
- **The install is slow, ~40 minutes**, mostly Setup reading the ISO
  through QEMU's emulated USB CD drive at 2-9 MB/s with the guest nearly
  idle. Windows ARM64 has no inbox driver for faster media.
- **PowerShell over SSH**: `powershell -EncodedCommand` with redirected
  output writes `Write-Host`, warnings and errors to stderr as CLIXML
  (`#< CLIXML <Objs ...>`), even with `-OutputFormat Text`; `ssh.sh` decodes
  the base64 inside a plain `-Command` instead. And both PowerShells in the
  chain (sshd's `DefaultShell`, then the command's) turn any nonzero native
  exit code into 1 unless the command ends in `exit $LASTEXITCODE`, which
  `ssh.sh` adds.
- **cmd's `if` swallows `&&`**: `if not exist D mkdir D && tar ...` puts the
  tar inside the `if`, so it ran only the first time; `sync.sh` uses
  `(if not exist D mkdir D) & tar ...`.
- **Two displays.** The VirtIO GPU driver shows a second, 800x600 output
  next to the 1280x800 one; `provision.sh` runs `DisplaySwitch /internal` in
  the desktop session, and Windows keeps that across reboots.
- **The RTC is UTC.** QEMU's clock runs in UTC and the guest's time zone is
  UTC; `firstlogon.ps1` sets `RealTimeIsUniversal`. With the RTC in host
  local time the guest clock jumped hours at the first time sync.
- **A WinUI 3 app needs App.xaml**, even if every window is built in code:
  without it the XAML compiler generates no type metadata provider, and
  `XamlControlsResources` crashes the app at start (0xc000027b in
  Microsoft.UI.Xaml.dll). `windows/vm/sample` has the minimal pair.
- **Screenshots of the host's screen** are never needed: `console-shot.sh`
  captures only the VM's UTM window (`screencapture -l`), and `shot.sh` works
  inside Windows.
- **The user's ssh config offers a hardware key to every host**: the helpers
  pass `-i ~/.ssh/neo_winvm_ed25519 -o IdentitiesOnly=yes`, and do not pin
  the VM's host key (it changes with every reinstall).
