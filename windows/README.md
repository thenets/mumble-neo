# Mumble Neo for Windows

A native Windows 11 client: WinUI 3 and C# on .NET 9, over the same Go
protocol core as the macOS app (`server/cmd/libneo`, see `docs/libneo.md`).
The VM it is built and tested in is described in `docs/windows.md`.

## Prerequisites (host)

- .NET 9 SDK (`brew install dotnet@9`, or `dotnet-install.sh --channel 9.0`
  into `~/.dotnet`)
- zig (`brew install zig`): the C compiler for the cross-built DLLs
- Go, and on a Mac the Xcode command line tools (for the host dylibs)
- `llvm-readobj` (Homebrew `llvm`, keg-only is fine) to check DLL exports

`windows/scripts/toolchain.sh` prints what is missing.

## Make targets

| Target | What it does |
|---|---|
| `make windows-native` | `libneo.dll` + `opus.dll` (and `.lib` import libraries) for win-arm64 and win-x64, and `libneo.dylib` + `libopus.dylib` for the host, into `windows/native/<rid>/`; checks the exports |
| `make windows-test` | host libraries and `windows/native/mumble-neo-server` (the server the `Category=Server` tests of Neo.Native.Tests and Neo.Live.Tests start; they skip without it, or use `NEO_SERVER_BIN`), then `dotnet test windows/Portable.slnf` |
| `make windows` | syncs the tree into the VM (`C:\neo\$WINDOWS_LANE`) and runs `dotnet publish -r win-arm64` of the app there |
| `make windows-dist` | `scripts/publish.ps1` in the VM: self-contained zips per RID, copied back to `windows/dist/` |
| `make windows-e2e` | the end-to-end suite (not implemented yet) |

In `make gate`: `windows-unit` (`make windows-test`; skipped without the
toolchain) and `windows-e2e` (skipped unless `WINDOWS_GATE=1` and the VM
answers `windows/vm/ssh.sh true`).

## Layout

```
MumbleNeo.sln, Portable.slnf     the whole solution; the host-buildable subset
Directory.Build.props            shared settings (nullable, warnings as errors)
Directory.Packages.props         NuGet versions (central package management)
src/Neo.Proto      net9.0        C# from proto/neo/v1 and proto/libneo/v1, generated at build time (Grpc.Tools)
src/Neo.Native     net9.0        LibraryImport bindings of libneo and opus, and the library resolver
src/Neo.Core       net9.0        the port of NeoKit
src/Neo.Audio      net9.0        the port of NeoAudio's DSP
src/Neo.Live       net9.0        the live stack (NeoLive): AudioBridge, LiveVoicePort, LiveStack
src/Neo.Platform   net9.0-windows10.0.22621.0   WASAPI, hotkeys, credentials, identity key
src/Neo.App        WinUI 3, unpackaged, self-contained Windows App SDK (MumbleNeo.exe)
tests/*            xUnit; Neo.Platform.Tests runs only on Windows (see docs/windows.md)
tools/Neo.Platform.Spike   console harness proving each Neo.Platform piece in the VM (evidence in .evidence/, ignored)
scripts/           native.sh, toolchain.sh, publish.ps1, neo_opus_ctl.c
native/<rid>/      build output of native.sh (gitignored)
```

The native libraries are found, in order, through `NEO_NATIVE_DIR`, next to
the executable, and in the nearest `windows/native/<rid>/` above it. libneo is
never unloaded (a Go runtime cannot be). `opus.dll` is libopus 1.5.2 from
`macos/Sources/COpus` with the Mac's `config.h`, plus `neo_opus_ctl.c`:
non-variadic `opus_*_ctl` wrappers, since C# cannot call variadic functions
portably.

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
