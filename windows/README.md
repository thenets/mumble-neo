# Mumble Neo for Windows

A native Windows 11 client: WinUI 3 and C# on .NET 9, over the same Go
protocol core as the macOS app (`server/cmd/libneo`, see `docs/libneo.md`).
The VM it is built and tested in is described in `docs/windows.md`. Most of
its code is shared with the Linux client and lives in `dotnet/` (the
portable projects and `Neo.Shell`); `windows/` holds only what is Windows:
`Neo.Platform` and the WinUI app.

## Prerequisites (host)

- .NET 9 SDK (`brew install dotnet@9`, or `dotnet-install.sh --channel 9.0`
  into `~/.dotnet`)
- zig (`brew install zig`): the C compiler for the cross-built libraries
- Go, and on a Mac the Xcode command line tools (for the host dylibs)
- `llvm-readobj` (Homebrew `llvm`, keg-only is fine) to check DLL exports

`dotnet/scripts/toolchain.sh` prints what is missing.

## Make targets

| Target | What it does |
|---|---|
| `make dotnet-native` (alias `windows-native`) | `libneo.dll` + `opus.dll` (and `.lib` import libraries) for win-arm64 and win-x64, `libneo.so` + `libopus.so` for linux-arm64 and linux-x64, and `libneo.dylib` + `libopus.dylib` for the host, into `dotnet/native/<rid>/`; checks the exports |
| `make dotnet-test` (alias `windows-test`) | host libraries and `dotnet/native/mumble-neo-server` (the server the `Category=Server` tests of Neo.Native.Tests and Neo.Live.Tests start; they skip without it, or use `NEO_SERVER_BIN`), then `dotnet test dotnet/Neo.sln` and `node --test windows/test/*.test.mjs` |
| `make windows` | syncs the tree into the VM (`C:\neo\$WINDOWS_LANE`) and runs `dotnet publish -r win-arm64` of the app there |
| `make windows-dist` | `scripts/publish.ps1` in the VM: self-contained zips per RID, copied back to `windows/dist/` |
| `make windows-e2e` | the end-to-end suite (`windows/test/e2e-voice.mjs`): server and web clients on the host, the app in the VM (`WINDOWS_GATE=1`; see `docs/windows.md`) |

In `make gate`: `dotnet-unit` (`make dotnet-test`; skipped without the
toolchain) and `windows-e2e` (skipped unless `WINDOWS_GATE=1` and the VM
answers `windows/vm/ssh.sh 'exit 0'`).

## Layout

```
dotnet/                          shared with the Linux client; portable (builds and tests on any host)
  Neo.sln                        the portable projects and their tests
  Directory.Build.props          shared settings (nullable, warnings as errors)
  Directory.Packages.props       NuGet versions (central package management)
  src/Neo.Proto      net9.0      C# from proto/neo/v1 and proto/libneo/v1, generated at build time (Grpc.Tools)
  src/Neo.Native     net9.0      LibraryImport bindings of libneo and opus, and the library resolver
  src/Neo.Core       net9.0      the port of NeoKit
  src/Neo.Audio      net9.0      the port of NeoAudio's DSP
  src/Neo.Live       net9.0      the live stack (NeoLive): AudioBridge, LiveVoicePort, LiveStack
  src/Neo.Shell      net9.0      the shells' UI-free code: Logic/, LaunchOptions, AppServices, EngineFactory,
                                 TestModeIO, TestModeCore, and the seams a platform fills (PlatformServices,
                                 ICuePlayer, IBadge)
  tests/*                        xUnit (Neo.Shell.Tests: the Logic)
  scripts/                       native.sh, toolchain.sh, neo_opus_ctl.c
  native/<rid>/                  build output of native.sh (gitignored)
windows/
  MumbleNeo.sln                  the whole solution (dotnet/'s projects in a "dotnet" folder)
  Directory.Build.props, Directory.Packages.props   import dotnet/'s, plus the WinUI packages
  src/Neo.Platform   net9.0-windows10.0.22621.0   WASAPI, hotkeys, credentials, identity key, taskbar badge
  src/Neo.App        WinUI 3, unpackaged, self-contained Windows App SDK (MumbleNeo.exe)
  tests/Neo.Platform.Tests       runs only on Windows (see docs/windows.md)
  tools/Neo.Platform.Spike       console harness proving each Neo.Platform piece in the VM (evidence in .evidence/, ignored)
  scripts/publish.ps1            the release zips
global.json                      (at the repository root) the .NET SDK, 9.0
```

The native libraries are found, in order, through `NEO_NATIVE_DIR`, next to
the executable, and in the nearest `dotnet/native/<rid>/` above it. libneo is
never unloaded (a Go runtime cannot be). `opus.dll` is libopus 1.5.2 from
`macos/Sources/COpus` with the Mac's `config.h`, plus `neo_opus_ctl.c`:
non-variadic `opus_*_ctl` wrappers, since C# cannot call variadic functions
portably.

## The app (src/Neo.App)

WinUI 3, with every window built in C# over `AppModel` (no x:Bind): views
derive from `View`, which refreshes once per dispatcher turn after the model
properties it watches change. `App.xaml` holds only resources (the brand
accent in place of `SystemAccentColor`, the channel tree's node template).
The pure parts (menus, transcript layout, composer keys and history, the key
recorder's outcomes, the join code) live in `dotnet/src/Neo.Shell/Logic` and
are tested on the host by `dotnet/tests/Neo.Shell.Tests`. Neo.App uses
Neo.Shell's namespace everywhere (a global using in Neo.App.csproj) and
hands it Windows' pieces: `PlatformServices` (WASAPI, the CNG key, the
Credential Manager, WIC: `App.Platform()`), `ICuePlayer` (`ChatSoundPlayer`,
PlaySound) and `IBadge` (`Neo.Platform`'s `TaskbarBadge`).

| | |
|---|---|
| `MainWindow`, `TitleBar` | Mica, custom title bar: Server and Whisper menus, Members, Settings |
| `JoinView` | join form, recent servers, admin token or link code |
| `ChannelSidebar`, `ChatView` (+ `Transcript`, `Composer`), `MemberPanel`, `VoiceDock` | the workspace |
| `Dialogs/` | ContentDialogs for each `DialogRoute`, and the TOFU question |
| `Settings/` | the Settings window: ten panes, `KeyRecorder` |
| `LineChart` | the user info charts |

Launch options (environment, as on the Mac's `LaunchOptions.swift`):
`NEO_FAKE=<scenario>` (join, default, quiet, reconnecting, classic,
name-taken, tofu), `NEO_DIALOG=<kind>`, `NEO_APPEARANCE=light|dark`,
`NEO_SETTINGS=<pane>`, `NEO_FRAME=x,y,w,h` / `NEO_SIZE=w,h`,
`NEO_EPHEMERAL=1` (implied by `NEO_FAKE`), `NEO_DATA_DIR` (default
`%LOCALAPPDATA%\Mumble Neo`), `NEO_AUTO_JOIN=1`, and the voice demo switches
`NEO_DEMO_VOICE`, `NEO_DEMO_WHISPER`, `NEO_VOLUME_POPOVER`;
`NEO_IDENTITY_FILE=path` (the identity key in a file, not CNG) and the test
mode's `NEO_TEST_*` (below, and `docs/windows.md`).

Without `NEO_FAKE` the app runs live (Neo.Shell's `EngineFactory.cs`, the Mac's
`EngineFactory`): `LiveStack` over `WasapiBackend`, the identity key from
CNG (memory when ephemeral), TOFU pins in the data directory (the TOFU
dialog asks), passwords in the Credential Manager (`FallbackSecrets`: memory
for the launch once a write is refused, as outside the user's own logon
session), `DiskBlobCache` with the WIC codec, recent servers and local
volumes in the data directory, and `Restore` inside `LiveEngine`. The voice
dock's and Settings' device lists are the stack's (`LiveAudioDevices`). If
the live stack cannot start, the app logs why and opens on the fake join
screen.

**Test mode** (Neo.Shell's `TestModeCore*.cs`, `TestModeIO.cs` and
`Logic/TestModeProtocol.cs`; Neo.App's `TestMode*.cs`): a port of the Mac's
`TestMode.swift` for the VM suite, with the same variables, `neotest` lines
and command words, plus `shot <path>` and `record-tail <seconds>`; commands
on stdin or over TCP (`NEO_TEST_CONTROL=tcp:<host>:<port>`). The words that
need only the model are shared (`TestModeCore`, a file per lane); `TestMode`
derives from it and adds what only the WinUI window and Windows can do
(shot, menus as drawn, the tray, toasts, SendInput), each lane in
`TestMode.<Lane>.cs` through a `Register*` partial method.

## The live session

`Neo.Core.LiveEngine` is the real `IEngine` (a port of NeoKit's
`LiveEngine`, `Restore` and `LiveAudio`): libneo's events become
`ConnectionStatus` and `ServerEvent`s, commands are matched to their replies,
and after every sync it re-applies your channel, self mute and deafen,
listening channels and comment. It is also the app's `IBlobSource` and
`IServerInfoProvider`. It handles the core's events and its timers on the
`SynchronizationContext` it is constructed on (the UI thread; `SerialContext`
where there is none), and must be used only from there.

`Neo.Live.LiveStack.Make` builds the whole stack, on the UI thread:

```csharp
var identity = IdentityStore.LoadOrCreate(keyStorage);   // must outlive the stack (libneo signs with it)
var stack = LiveStack.Make(identity, clientVersion, wasapiBackend, AudioController.Options.FromEnvironment());
var model = new AppModel(stack.Engine, settings, recents, storage, passwords, trust);  // TOFU, restore of targets
var blobs = new BlobStore(blobCache, stack.Engine, imageCodec);                        // the engine is the IBlobSource
// ... on exit
model.Dispose(); stack.Dispose();   // disconnects, closes libneo, stops audio
```
