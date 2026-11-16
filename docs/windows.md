# The native Windows client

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

The Tart VM `mumble-neo-mac` (the macOS suites) and this one do not fit in
the host's memory together: `tart stop mumble-neo-mac` before booting
Windows, and the other way round.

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
