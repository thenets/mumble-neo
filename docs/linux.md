# The native Linux client

A GTK 4 + libadwaita client in C# (Gir.Core), sharing the portable .NET
projects with the Windows client. It is built and tested in a Fedora VM on
the Mac; this page starts with that VM. The client itself is described as it
lands.

## Test VM

The Linux client is built and tested in a Fedora 42 ARM64 virtual machine,
**`mumble-neo-linux`**, run by [Tart](https://tart.run) (Apple's
Virtualization.framework, so no emulation). Nothing about it is done by hand:
`linux/vm/` holds the scripts that create it, provision the desktop and
toolchain, and let agents drive it over SSH.

| | |
|---|---|
| Guest | Fedora 42, from Cirrus Labs' image `ghcr.io/cirruslabs/fedora:42` (Cloud Edition plus the Tart guest agent), turned into Fedora Workstation: GNOME 48 on Wayland |
| Hardware | 4 CPUs, 6 GB, a 60 GB disk (btrfs, grown at boot), virtio-gpu display 1280x800, no audio device (`--no-audio`) |
| Network | Tart's NAT (macOS vmnet, 192.168.64.0/24); `tart ip mumble-neo-linux` finds the address. DNS: 1.1.1.1 and 9.9.9.9 (see Gotchas) |
| Accounts | `neo` (password `neo`, wheel, passwordless sudo), logged in automatically by GDM; the image's `admin`/`admin` still exists |
| Access | SSH as `neo`, key only; host key `~/Library/Caches/mumble-neo/linuxvm/id_ed25519` (made by `create.sh`) |
| Toolchain | .NET 9 SDK, Go, gcc, meson, `gtk4-devel`, `libadwaita-devel`, `libsecret-devel`, `webrtc-audio-processing-devel` (1.3), PipeWire with `pactl`, Node |
| Packaging | flatpak + flatpak-builder with Flathub's `org.gnome.Platform//48`, `org.gnome.Sdk//48`, `org.freedesktop.Sdk.Extension.dotnet9//24.08`; `appimagetool`, podman, `qemu-user-static` |
| Desktop | AppIndicator extension on, no screen lock, blanking, idle or suspend, no first-login wizard, the `neo-shot` screenshot extension |
| Work dirs | `~/neo/<lane>` per agent, `~/neo/tmp` (run-session logs) |

**Memory.** The Linux VM takes 6 GB and the Windows VM (`mumble-neo-win`,
UTM) 8 GB, besides the Tart macOS VM (`mumble-neo-mac`). Unless the host has
room for all of them, stop the other two while Linux work runs: `utmctl stop
mumble-neo-win`, `tart stop mumble-neo-mac`. The cross-platform checks of the
final gate swap them in turn.

### Recreating it from zero

```sh
linux/vm/create.sh      # clone + bootstrap + provision + reboot into GNOME, 15-30 min
linux/vm/smoke.sh       # optional: build, run and screenshot the hello app, natively and as a Flatpak
```

`create.sh --replace` deletes an existing `mumble-neo-linux` first (its disk
too); `--no-provision` stops once `neo` can log in over SSH (then
`linux/vm/provision.sh`).

What each step does:

- **`create.sh`** clones the image (`tart clone`, about 1 GB, cached by Tart
  under `~/.tart/cache`), sets 4 CPUs, 6 GB, 1280x800 and a 60 GB disk
  (`tart set`; the disk can only grow), and boots it headless (`start.sh`).
  Through `tart exec` (the image's guest agent, so no password and no
  `sshpass`) it runs `bootstrap.sh` as `admin`: it creates `neo`, gives it
  passwordless sudo and the host key, and makes sshd key-only. Then
  `provision.sh`.
- **`provision.sh`** sends the `neo-shot` extension and runs
  **`provision-guest.sh`** in the VM. That script is idempotent (re-run it
  any time; `NEO_UPDATE=1` also re-fetches appimagetool):
  - DNS: if the DHCP resolver does not answer, a `resolved.conf.d` drop-in
    with 1.1.1.1 and 9.9.9.9;
  - grows the root partition and btrfs to the disk (cloud-init normally has);
  - `dnf install @workstation-product-environment` and the tools above;
  - appimagetool from AppImage's `continuous` GitHub release, checked against
    GitHub's asset digest, into `/usr/local/bin`;
  - Flathub (system-wide) and the GNOME 48 runtime, SDK and dotnet9 extension
    (`//24.08`, the freedesktop base of GNOME 48);
  - the graphical target, GDM auto-login of `neo` on Wayland
    (`/etc/gdm/custom.conf`), `~/.config/gnome-initial-setup-done`;
  - system dconf defaults (`/etc/dconf/db/local.d/00-mumble-neo`): the
    AppIndicator and neo-shot extensions enabled, no lock, idle, blanking or
    sleep, no welcome tour, GNOME Software not downloading updates;
  - `neo-shot` into `/usr/share/gnome-shell/extensions/`.

  It prints `NEO_REBOOT_NEEDED` when the desktop setup changed; `provision.sh`
  then reboots the VM and waits for SSH and the GNOME session.

### Using it

The scripts find the VM themselves (`tart ip`; `NEO_LINUXVM_IP` overrides).
Every agent works in its own `~/neo/<lane>` and holds the lock for anything
heavy or graphical.

```sh
linux/vm/start.sh                                   # boot headless, wait for SSH + GNOME session
linux/vm/stop.sh                                    # clean shutdown (tart stop)
linux/vm/ssh.sh 'dotnet --info; go version'         # run bash as neo (login shell)
linux/vm/ssh.sh -f script.sh [args...]              # run a local script in the VM
linux/vm/ssh.sh - < script.sh                       # bash from stdin
linux/vm/ssh.sh                                     # interactive shell
linux/vm/ssh.sh --raw <ssh args>                    # plain ssh

linux/vm/sync.sh <worktree> <lane> [--dirty]        # git archive HEAD (+ uncommitted) -> ~/neo/<lane>
linux/vm/lock.sh [-w secs] [-n name] -- <command...>
linux/vm/run-session.sh [-d] [-t secs] [-u unit] [-C dir] [-e K=V] -- <command...>
linux/vm/run-session.sh --stop <unit>
linux/vm/shot.sh out.png                            # full-screen screenshot of the desktop
linux/vm/wait-ssh.sh [secs]   linux/vm/wait-session.sh [secs]
linux/vm/smoke.sh [out-dir]                         # sync + build + run + screenshot, native and Flatpak
```

- **`ssh.sh`** runs `bash -lc` as `neo`; the exit status is the command's.
  The SSH session has no display: use `run-session.sh` for anything with a
  window.
- **`sync.sh`** overlays the worktree's `HEAD` (and with `--dirty` the
  modified and untracked, non-ignored files) on `~/neo/<lane>`, sends the
  gitignored `dotnet/native/linux-*` libraries when they exist, then prunes
  `linux/` and `dotnet/` of files git no longer has. `bin/`, `obj/`,
  `.flatpak-builder/` and other build output are kept, so builds stay
  incremental. Start over with `ssh.sh 'rm -r ~/neo/<lane>'`.
- **`run-session.sh`** runs a command inside neo's GNOME session: a
  transient unit of neo's systemd user manager (`systemd-run --user`) with
  `WAYLAND_DISPLAY`, `DISPLAY`, `DBUS_SESSION_BUS_ADDRESS`,
  `XDG_RUNTIME_DIR` and `XDG_*` taken from `systemctl --user
  show-environment` (which gnome-session fills in). By default it waits and
  pipes the command's output back, with its exit status (`-t` kills it after
  that many seconds). `-d` returns at once and prints the unit name; output
  goes to `~/neo/tmp/<unit>.log`; `--stop <unit>` ends it. It exits 69 when
  no GNOME session is up.
- **`shot.sh`** captures the whole screen through **neo-shot**
  (`linux/vm/neo-shot@mumble-neo`), a GNOME Shell extension installed in this
  VM only. GNOME lets only allowlisted callers use
  `org.gnome.Shell.Screenshot`, and the screenshot portal asks the user, so
  nothing outside gnome-shell can take a silent capture. The extension runs
  inside the shell, calls `Shell.Screenshot` itself, and exports it on the
  session bus: `gdbus call --session --dest org.mumbleneo.Shot --object-path
  /org/mumbleneo/Shot --method org.mumbleneo.Shot.Screenshot /tmp/x.png`
  (also `ScreenshotArea(path, x, y, w, h)`). The PNG comes back over SSH.
  (The app's own test mode renders its window without any compositor API.)
- **`lock.sh`** is `flock(2)` through perl on
  `~/Library/Caches/mumble-neo/linuxvm/<name>.lock`, shared by all worktrees
  and separate from the Windows VM's locks. perl holds the lock and runs the
  command as its child (exit status passed back, TERM/INT/HUP passed on); the
  lock's fd is close-on-exec, so the command never holds it itself. (It used
  to exec the command with the fd inherited, and `lock.sh -- linux/vm/ssh.sh
  ...` then dropped the lock at once: ssh closes every inherited fd above 2
  when it starts.) The kernel releases it when the holder exits or dies; a
  waiter prints who holds it; `-w` gives up with exit 75.
- **`smoke.sh`** is the end-to-end check, under the lock. It builds
  `linux/vm/sample` (NeoSmoke: an `Adw.ApplicationWindow` with a header bar
  and a status page, built in code with **Gir.Core `GirCore.Adw-1` 0.8.1**)
  with the VM's dotnet, shows it in the session and takes
  `linux/vm/evidence/smoke-adwaita.png`. Then it builds the same app as a
  Flatpak (`org.thenets.NeoSmoke.yml`: `org.gnome.Platform//48`, the dotnet9
  SDK extension, a self-contained `dotnet publish`), installs it for `neo`,
  runs it, and takes `smoke-flatpak.png`. Either step fails if the app died
  before its screenshot.

**Start, stop, snapshots.** `start.sh` runs `tart run --no-graphics
--no-audio` in the background (log: `~/Library/Caches/mumble-neo/linuxvm/tart-run.log`);
to watch the desktop, `tart run mumble-neo-linux` opens a window instead
(stop the headless one first), or add `--vnc`. Tart has no snapshots; a copy
is `tart clone mumble-neo-linux mumble-neo-linux-clean` while stopped (APFS
clone, cheap).

### Gotchas

- **A VPN that takes the NAT subnet.** Tailscale accepting a peer's route
  for 192.168.64.0/24 sends the host's traffic for the VM into the tunnel:
  `ssh.sh` times out while `tart exec` and the guest's own traffic to the
  host still work. The fix is on the host (the route, or Tailscale's
  "use subnets"). Until then `NEO_LINUXVM_VIA_TART=1` makes `ssh.sh`,
  `sync.sh` and `shot.sh` reach sshd through the guest agent (`tart exec -i
  <vm> nc 127.0.0.1 22`); the e2e suite cannot run that way (the server's UDP
  replies to the guest and the TCP control ports still go into the tunnel).
- **DNS.** The vmnet DHCP hands out 192.168.64.1 as the resolver, and on
  some hosts it refuses queries (the same can happen in the macOS VM). Outbound
  traffic works; only DNS fails. Provisioning checks and then pins 1.1.1.1
  and 9.9.9.9 through systemd-resolved.
- **The image's `admin` user** (password `admin`) is kept; SSH no longer
  accepts passwords (`/etc/ssh/sshd_config.d/10-neo-keyonly.conf`), so it is
  reachable only through `tart exec` or the console.
- **Extensions are enabled by system dconf defaults.** If `neo` ever toggles
  extensions in the Extensions app, its user value wins over the default;
  `gnome-extensions enable neo-shot@mumble-neo` (in the session) puts it
  back.
- **The login overview.** GNOME opens the Activities overview at login, and a
  window opened then shows only as a thumbnail. neo-shot hides the overview
  once the shell's startup completes.
- **No GPU.** The virtio-gpu display has no 3D acceleration: GNOME and GTK
  render with llvmpipe. Inside the Flatpak, Mesa prints `ZINK: failed to
  choose pdev` and `egl: failed to create dri2 screen` before falling back to
  software rendering; harmless.
- **Gir.Core versions vs GNOME 48.** No Gir.Core release is generated against
  libadwaita 1.7 (GNOME 48): 0.6.3 binds 1.6, 0.7.0 binds 1.8 and 0.8.1 binds
  1.9 (it has `adw_sidebar_new`). Native symbols are resolved when first
  called, so a newer binding works on 1.7 as long as the code sticks to 1.7
  API; `Adw.ShortcutsDialog`, `Adw.WrapBox` (1.8) or `Adw.Sidebar` (1.9)
  would fail at run time on GNOME 48. NeoSmoke uses 0.8.1, the newest
  stable release, both on the VM's GNOME 48 and in the Flatpak runtime.

## Audio

`linux/src/Neo.Platform.Linux/Audio/` implements Neo.Audio's `IAudioBackend`
and Neo.Shell's `ICuePlayer` over **libpulse** (P/Invoke of `libpulse.so.0`,
the async API on a `pa_threaded_mainloop`). That one API covers PipeWire
(through pipewire-pulse), PulseAudio itself, and a Flatpak with
`--socket=pulseaudio`.

| | |
|---|---|
| `PulseBackend` | `Devices()`: sinks are outputs, sources are inputs, identified by name, which survives reboots and replugs; monitor sources are not listed. `DefaultDeviceId`, `ServerDescription` |
| `PulseObservation` | `Observe`: a sink or source that comes or goes, or a new default sink or source (volume changes don't count), coalesced over 150 ms; a sound server that goes away is reported, then reconnected every 2 s |
| `PulseDevice` | `Open`: a playback stream and a record stream on a connection of their own, float32 at 48 kHz (the server resamples), with the sink's channel count for playback and mono capture. 10 ms fragments, `ADJUST_LATENCY`, a playback target of 20 ms (`NEO_PULSE_LATENCY_MS`). A chosen device is held with `DONT_MOVE`, so `ConfigurationChanged` fires when it goes away; one that is gone falls back to the default, with a note. The default device follows the default |
| `PulseCuePlayer` | The chat cues on the default sink, each in a short stream (`media.role=event`); a new cue cuts off the one still playing |
| `WebRtcApm` | Echo cancellation (AEC3), noise suppression and AGC from `libneo_apm.so`, fed the playback mix as the far end |

**Voice processing.** When echo cancellation or noise suppression is on,
the capture runs through WebRTC's audio processing module. The report then
reads `webrtc: AEC on, NS on, AGC off`. Without the library, or with
`NEO_AUDIO_PROCESSING=off`, it reads `unavailable: ...` with
`VoiceProcessing` false, as Windows does when there's no APO or DSP. With
processing off it reads `raw`. The voice streams use `media.role=game`, not
`phone`, because `phone` makes PulseAudio's module-filter-apply stack its
own echo canceller on top of ours.

**libneo_apm.so** is `linux/native/neo_apm.cc`, a small C ABI over
**webrtc-audio-processing-1** (the library PipeWire's echo-cancel uses). It
is built on Linux, in the VM, by `linux/native/build.sh`, which needs a
C++17 compiler, pkg-config and `webrtc-audio-processing-devel`, and writes
`linux/native/out/<rid>/libneo_apm.so` (gitignored). `make linux` and
`make linux-test` run the build first. `Neo.Platform.Linux.csproj` copies
the library into every build and publish output that references it,
whenever it exists. At run time it is looked for in this order:

1. `NEO_APM_LIB`;
2. next to the executable, and in `runtimes/<rid>/native/`;
3. the nearest `linux/native/out/<rid>/` above the executable;
4. the loader's own search: `LD_LIBRARY_PATH`, the system path, and `/app/lib` in a Flatpak.

For packaging, `OUT=/app/lib linux/native/build.sh` puts the library in the
Flatpak prefix, after a webrtc-audio-processing module. An AppImage takes it
from the publish output, with `libwebrtc-audio-processing-1.so` bundled
beside it.

**Tests** (`linux/tests/Neo.Platform.Linux.Tests/Audio/`, `make
linux-test`) run in the VM against throwaway `module-null-sink`s. They cover:

- enumeration;
- change events, including that volume changes are ignored;
- the report and its fallbacks;
- a 1 kHz round trip through a sink's monitor;
- `ConfigurationChanged` on device loss;
- the cues;
- the module offline;
- a loopback with the monitor as the microphone, which measures how far
  echo cancellation attenuates the far end;
- switching devices mid-call (`DeviceSwitchStressTests`): the
  `AudioController` over `PulseBackend`, driven from one "UI" thread as the
  app does, with three null-sink outputs and three inputs (remap sources fed
  a tone each). Inputs and outputs are switched 60 rounds over, with gaps of
  0-200 ms and bursts posted back to back; then the input and the output in
  use are unloaded (back to the defaults, with a note); then the defaults are
  moved under an engine that follows them. After each phase the process has
  one playback and one record stream (`pactl -f json`), on the devices last
  chosen, the chosen input's tone (and no other) reaches the chosen output's
  monitor, the others are silent, and nothing threw or hung (15 s per call).

**The default in the shared VM.** WirePlumber keeps the configured default
(and a history of earlier ones, `~/.local/state/wireplumber/default-nodes`).
When the configured default names a sink that is gone (a test's, put back by
its cleanup, or one a cut-off run leaked), the next new sink becomes the
default by itself within about 100 ms; a `set-default-sink` to it then
changes nothing and no change is due. The change test once waited for one
and failed under the gate (the event itself arrives 155-170 ms after a
real change, idle or loaded); it now forces that state and moves the default
from a sink that exists. A test that switches the default must start from a
default it set itself.

Away from a sound server they skip, unless `NEO_REQUIRE_PULSE=1` is set,
which `make linux-test` does. Real hardware (an actual speaker and
microphone, Bluetooth) is not covered: the VM has no audio device.

## The app (Neo.Linux.App)

`linux/src/Neo.Linux.App` is the GTK 4 + libadwaita shell, `MumbleNeo`,
built in code with Gir.Core 0.8.1. It is a port of the Windows client's
`windows/src/Neo.App`, on the same shared code: Neo.Shell's
`AppServices`, `LaunchOptions`, `Menus`, `KeyRouter`, `KeyRecording`,
`TranscriptLayout` and the rest. So the `NEO_FAKE`, `NEO_DIALOG`,
`NEO_SETTINGS`, `NEO_APPEARANCE`, `NEO_SIZE` and `NEO_DEMO_*` variables work
as they do on Windows.

**Threading.** `Program` runs the `AdwApplication` with
`RunWithSynchronizationContext`, which installs Gir.Core's GLib
`SynchronizationContext` (it posts through `g_idle`). So `RealScheduler`,
`AppServices.After`, the live engine's events, `TestModeIO` and the views'
coalesced refresh (`View.Mark`) all post to the main loop unchanged.

**The platform seam.** `LinuxPlatform.Services(launch)` hands `AppServices`
its `PlatformServices`, and `LinuxPlatform.Desktop()` hands the windows their
`DesktopServices` (global keys, cues, badge, notifications):

| | Now |
|---|---|
| Audio | `PulseBackend` (with WebRTC processing when the settings ask); test mode takes Neo.Audio's virtual device instead (`EngineFactory.Backend`) |
| Identity key | `LinuxIdentityKeySource`: the Secret Service, else `$XDG_DATA_HOME/mumble-neo/identity-key.p8`; `NEO_IDENTITY_FILE` and ephemeral runs as on Windows |
| Passwords | `LibSecretStore` behind `AppServices`' `FallbackSecrets` |
| Image codec | `PixbufImageCodec` |
| Cues | `PulseCuePlayer` |
| Notifications | `GNotificationSink` (GNotification through the `Adw.Application`) and `ChatNotifications`; a click runs `app.open-conversation` |
| Badge | `LauncherEntryBadge` |
| Tray | `LinuxTray` over `StatusNotifierTray`, from `TrayModel` (icon `Assets/tray-<state>.png`, tooltip, menu); with it, closing the window hides it ("Keep running in the tray when closed") |
| Global keys | `GlobalShortcutsPortal.InstallAsync(app.Keys)` |

Every libsecret call has a 5 s timeout (`LinuxPlatform.SecretTimeout`),
and a store that failed once is not asked again that launch
(`OnceFailedSecrets`): a desktop with no login keyring (the VM) answers a
write to the default collection with a prompt nobody sees, so the app
falls back to memory and the key file instead of hanging. The badge, tray
and portal start asynchronously on D-Bus and land when ready
(`DesktopServices.Changed`); one the desktop refuses is logged and stays
null, and the app works without it.

With them the app runs the live engine as on Windows: Neo.Shell's
`EngineFactory` (libneo through Neo.Live, the identity key) and
`AppServices` (TOFU pins in `TrustStore`, remembered passwords, the blob
cache), and Neo.Core's `LiveEngine` with its `Restore` (after a reconnect,
your channel, mute and deafen, listening and voice targets are put back).
Avatars are drawn by GTK from the blob bytes (`Gdk.Texture`); the codec
decodes and fits pictures for the blob store and the avatar editor. The blob
cache (avatars, long comments, by hash) is `$XDG_CACHE_HOME/mumble-neo/blobs`
(`~/.cache` when unset; per app in a Flatpak), not the data directory: it
only holds what the server has (`PlatformServices.BlobCacheDirectory`;
Windows keeps it in `%LOCALAPPDATA%\Mumble Neo\blobs`). With `NEO_DATA_DIR`
it goes under that directory, as everything else of the run.

**The chat on the desktop.** `ChatDesktop` runs the model's chat effects:
the cues through `DesktopServices.Cues`, notifications through
`DesktopServices.Notifications`, the unread count on
`DesktopServices.Badge`. The main window's focus is what the
inbox counts as read (`MainWindow.UpdateFocus`; test mode can override it).

| Windows | Linux |
|---|---|
| `MainWindow`, `Workspace` | `AdwApplicationWindow` + `AdwToolbarView`. Two `AdwOverlaySplitView`s (channel tree, member panel) fold into overlays below 900 and 640 px |
| `TitleBar` | `AdwHeaderBar`: Server and Whisper `GtkMenuButton`s, Members, Settings, and a sidebar button |
| `MenuBuilder` flyouts | `MenuPopover`: a `GtkPopover` of flat buttons. `GtkPopoverMenu` cannot show a hint on the right or a danger colour. Context menus hang off the list, pointed at the click, so a refresh does not close them |
| `ChannelSidebar` (TreeView) | A `GtkListBox` of indented rows, rebuilt on each refresh. A channel's arrow collapses it |
| `Transcript` (ItemsRepeater) | A `GtkListView` over a `GtkStringList` of item indices, with Markdown and mentions as Pango markup (`PangoMarkup`) |
| `Composer` | A `GtkTextView` with a placeholder overlay and an @-completion popover |
| `VoiceDock` | `AdwSplitButton`s with device menus, plus a Cairo level meter |
| `DialogPresenter` | `AdwDialog`s in a `DialogFrame` (header, scrolling body, button row), one at a time |
| `SettingsWindow` | `AdwPreferencesDialog` with the eleven pages (Video among them), and `KeyRecorder` |
| `LineChart` | A `GtkDrawingArea` drawn with Cairo (`ChartScale` holds the arithmetic) |
| `Theme` | `AdwStyleManager.ColorScheme` (`Themes.Scheme`). A Settings change re-themes at once |
| `WindowKeys` | A capture-phase `GtkEventControllerKey` on the window. `GdkKeys` maps the hardware keycode (evdev + 8) to `KeyboardEvent.code` names. It stands down while an `AdwDialog` is up |

**The local volume popover** (`LocalVolumePopovers`) hangs off the list
(sidebar or member panel), pointed at the person's row, on the side away from
the list, as on Windows. The lists rebuild their rows on every refresh, and a
row just appended has no allocation: its bounds came back as (0, 0) and the
popover pointed at the list's top-left corner, over the header bar. It now
points only at a row that is laid out, a frame at a time (`PointAt`), and
follows the new row after each rebuild. The whisper step checks it with
`volume-popover-where` and takes a screenshot of the screen beside the
window's own (`caps.screenShots`).

**Dropped widgets are released (`GirLifetime`).** Gir.Core 0.8.1 (and
0.9.0-preview.1) keeps a widget's signal closures in its `ObjectHandle`.
When a widget GTK no longer holds is collected, the finalizer thread posts
the last unref to the main loop (which then destroys the handlers) and
invalidates the closures itself; the two race, and GLib aborts with
`invalid_closure_notify: assertion failed: (handler != NULL)` (the full
gate hit it under load; `linux/tools/NeoClosureRace` reproduces it in
under a minute). `GirLifetime.Release` disconnects, on the main thread,
every handler Gir.Core connected on a dropped widget, its subtree and their
event controllers (`g_signal_handlers_disconnect_matched` on the closures
in Gir.Core's private `ObjectHandle.closures`), which removes the closures'
invalidate notifiers: the finalizer's invalidation then has nothing to race
with. The wrappers stay with the GC (disposing them early let GTK run a
closure whose delegate was already collected). The app releases what it
drops: list rows (`Ui.RemoveRows`), rebuilt boxes (`GirLifetime.Clear`),
menu entries, closed context menus and popovers, closed dialogs, rebuilt
Settings groups. Released widgets no longer react to signals: release only
what is dropped.

**libadwaita version.** The VM has libadwaita 1.7, and Gir.Core binds 1.9
lazily. No Adw API newer than 1.7 is used.

**Tests.** `linux/tests/Neo.Linux.App.Tests` holds the pure logic and runs
on any host: key mapping, Pango markup, identicons, the theme, chart
scaling, the Settings wording.

**Screenshots** of each scenario, in light and dark, come from running the
app in the VM session (`run-session.sh` with `NEO_FAKE=<scenario>
NEO_APPEARANCE=light|dark`) and `shot.sh`.

## Test mode and the VM suite

**Test mode** is the Windows one on GTK: the same `NEO_TEST_*` variables,
`neotest` lines and command words. Neo.Shell's `TestModeCore` carries the
words that need only the model; `linux/src/Neo.Linux.App/TestMode*.cs` adds
the window's and the desktop's (each lane in its own file, as on Windows).
Control is stdin, or TCP with `NEO_TEST_CONTROL=tcp:<host>:<port>`. Test
mode is ephemeral and runs on Neo.Audio's virtual device, not PulseAudio.

| Word | On Linux |
|---|---|
| `shot <path>` | The main window drawn by GTK itself (`WindowShot`): a `GtkWidgetPaintable` of the window rendered by its own GSK renderer (`RenderTexture`) and saved as PNG. No compositor API, so it works under Wayland without a portal. AdwDialogs are inside the window, so they are in the shot. Open popovers (menus) are surfaces of their own: each is laid over at its `GdkPopup` position, drawn from its children (a popover's own paintable comes out empty). Right after the window's content is rebuilt it retries for a few frames |
| `shot-screen`, `menushot <path>` | The same, the line saying `layers=<n>` (popovers drawn) |
| `menu user\|channel <name>`, `menu off` | The channel tree's context menu, opened as a right click would (`ChannelSidebar.OpenMenu`); items as drawn. A menu dismissed by anything but `menu` says `menu-closed after_ms= active_at_open= active=`; one dismissed as it opened is opened again once, unless `NEO_TEST_MENU_RETRY=0` (that happened once, in a full gate; the causes tried in the VM did not close a menu: see `TestMode.Identity.cs`) |
| `press <label>` | The button reading `<label>`, in the open dialog first, then open popovers, then the window (`Gtk.Widget.Activate`) |
| `dock-menu`, `whisper-menu`, `open-settings`, `close-settings`, `window close\|show\|hide` | As on Windows |
| `sendkey down\|up\|tap <code>…` | Real key events, as Windows' `SendInput`: Mutter's RemoteDesktop virtual keyboard (`RemoteDesktopKeyboard`, `NotifyKeyboardKeycode` with the evdev code), through the compositor, so a GlobalShortcuts grab (a bound global key) sees them, else the focused window. One session for the run, so a key stays held from `down` to `up`; each press first closes the Activities overview (grabs fire only outside it). The line says `via=remote-desktop` |
| `sendkey window down\|up\|tap <code>…` | Into the window's own key handling instead (`WindowKeys.Inject`, no compositor); the line says `window=1` |
| `hotkeys` line | As on Windows, plus `bound=<slot:trigger,…\|->`: what the portal actually bound (its `trigger_description`), said again whenever that changes (`GlobalShortcutsPortal.BoundChanged`): the bind is answered in the background |
| `dialog-size` | The open dialog's sheet as allocated, the window's size, and the body's natural height: `neotest dialog-size width= height= window_width= window_height= content_height=` |
| `focus`, `notify`, `notify-open`, `badge`/`sound`/`notify` lines | `ChatDesktop`: `posted=1` when GNotification took it, `shown=1` when the LauncherEntry signal went out |
| `toast-click` | A stand-in for a click on the last notification that went out: `org.freedesktop.Application.ActivateAction("open-conversation", <target>)` on the app's own D-Bus object, by its unique name (from a `gdbus` process), so the activation comes back through GApplication |
| `toast-click real [x y]` | A real click on gnome-shell's banner (top centre of the primary monitor, or the point given): a pointer click through Mutter's `org.gnome.Mutter.RemoteDesktop` (a virtual pointer parked in the bottom-right corner, then moved relative to it; not the top-left, GNOME's hot corner, whose overview covers the banner; from one python3/Gio process, since the session lives with its D-Bus connection). gnome-shell then activates the notification itself, on the app id's bus name |
| `volume-popover-where` | Where the open local volume popover points and where its row is, in the list's coordinates (`pointing=x,y,w,h row=x,y,w,h`) |
| `desktop-shot <path>` | The whole screen through the VM's neo-shot extension (`org.mumbleneo.Shot`) |
| `tray`, `tray-menu`, `tray-pick` | The StatusNotifierItem's state (`created=1` once registered; said on every change), the menu it serves (`shown=0`: nothing opens the AppIndicator menu from here), a menu item run |
| `blobs` | As on Windows (`AvatarView.OnScreen`) |

**The VM suite**, `linux/test/e2e-voice.mjs`, is `windows/test/e2e-voice.mjs`
for Linux: the server and headless Chromium on the Mac host
(`web/integration/run.sh` with `E2E_HOST=192.168.64.1`, the Tart NAT's
gateway), the app in the VM's GNOME session, driven over TCP by
`web/integration/native-e2e.mjs`'s **`LinuxVm`** transport:

- each app instance is a transient user unit started by `run-session.sh`
  (`neo-e2e-<lane>-<label>`), with its own control port in 47700-47799
  (opened in firewalld's runtime config by the suite) and its files in
  `~/neo/<lane>/run`: `<label>.wav` (`NEO_TEST_RECORD`, read back through
  `record-tail`), `<label>.log` (its output), `<label>.exit` (its exit code);
- screenshots come from the app's `shot`, fetched by scp, into
  `.gate/logs/linux-e2e/` (and `linux-lane3-<n>/` for the lanes' steps);
- what a platform's test mode can do beyond the Mac's words is
  `PLATFORM_CAPS` in the driver (`drawnMenus`, `liveInfo`, `whisperShots`,
  `volumeShot`, `desktopChat`, `keyPaths`, and Linux's own `realToastClick`, `screenShots`, `dialogSize`
  `voiceDesktop` and `globalKey`), which replaced the steps' `prefix === 'windows'`
  branches; `linux/test/native-e2e.test.mjs` pins them on the host. Linux
  takes them all;
- the voice step's key paths (`keyPaths`) run on Linux as on Windows: Space
  through the key router, then F14 (`globalKey`; Windows uses F13) as the
  global push-to-talk key, bound
  through the GlobalShortcuts portal and pressed for real through Mutter's
  RemoteDesktop keyboard (`sendkey`); the web client hears the app only
  while F14 is held. `LinuxVmHost.reset` pre-approves it (keysym
  `XF86Launch5`) for
  `org.thenets.MumbleNeo` in dconf (as the "Add Keyboard Shortcuts"
  dialog would), so the bind asks nothing; the step waits for the
  `hotkeys` line's `bound=ptt:…` before pressing. Not F13: on the evdev
  keymap it types `XF86Tools`, which gnome-settings-daemon keeps for
  opening Settings (`control-center-static`), so the press opened
  Settings instead of reaching the portal;
- `voiceDesktop` adds the tray, devices, processing and loopback to the
  voice step: the tray icon's state follows mute and deafen, its dbusmenu
  Mute mutes the app (the web client sees it), the menu then reads Unmute;
  the device list, a picked input (voice still heard), a storm of 42
  input and output switches, mostly back to back (the app still up, the
  engine running with no error, voice heard both ways); the processing
  toggles with the engine still running and heard; the loopback test, in
  which the app hears its own tone. Test mode runs on the virtual device:
  real devices, hot-plug and WebRTC processing are the VM unit tests' (see
  Audio);
- `dialogSize`: the identity step checks that the user info dialog is as
  tall as its body or as the window allows.

```sh
LINUX_GATE=1 make linux-e2e                                   # all steps, lane ~/neo/e2e
LINUX_GATE=1 LINUX_E2E_LANE=me LINUX_SYNC_FLAGS=--dirty LINUX_E2E_STEPS=quic,restart,relay make linux-e2e
```

It holds `linux/vm/lock.sh` for the whole run (`LINUX_LOCKED=1` when the
caller already does), builds the app (Debug) in the VM first, and the
server on the host when it is missing. For the dev build it installs a
desktop entry for `org.thenets.MumbleNeo` in `~/.local/share/applications`
(gnome-shell shows notifications only from an app with one; the portal's
registry refuses an id without one). `E2E_VERBOSE=1` prints every
`neotest` line; `LINUX_E2E_ENV="K=V,…"` passes more environment to every
app instance.

**The packages.** `LINUX_E2E_APP=flatpak|appimage` runs the suite against
the installed Flatpak (`flatpak run --filesystem=<run dir> --env=…
org.thenets.MumbleNeo`: its sandbox does not inherit the unit's
environment, and the recording and shots go to the shared run folder) or
the AppImage in `~/neo/<lane>/packages/`, steps quic, chat and restart
unless `LINUX_E2E_STEPS` says otherwise, screenshots in
`.gate/logs/linux-<kind>-e2e/`. `make linux-e2e-package` installs the
package from `linux/dist` first:

```sh
make linux-flatpak linux-appimage
LINUX_GATE=1 make linux-e2e-package LINUX_E2E_PACKAGE=flatpak
LINUX_GATE=1 make linux-e2e-package LINUX_E2E_PACKAGE=appimage
```

**Popover stress.** `linux/test/stress-popovers.mjs` opens and closes the
volume popover and a context menu many times with shots
(`E2E_TARGET=../../linux/test/stress-popovers.mjs` through `run.sh`, as
`make linux-e2e` sets it up; `STRESS_ROUNDS`).

## Desktop services (Neo.Platform.Linux/Desktop, Identity)

The OS pieces besides audio, each behind the seam Neo.Shell or Neo.Core
defines, all by P/Invoke on system libraries or D-Bus (Tmds.DBus.Protocol):
the platform library has no UI toolkit dependency.
`LinuxDesktopServices.Secrets / IdentityKeys / ImageCodec` are the
`PlatformServices` factories.

| Service | Type | Seam | Unavailable when / how it says so |
|---|---|---|---|
| Passwords | `LibSecretStore` (libsecret `secret_password_*v_sync`; Secret portal inside a Flatpak) | `ISecretStore` (then `PasswordStore`) | no libsecret, no Secret Service, a dismissed unlock prompt: `DesktopServiceUnavailableException` with libsecret's message; `FallbackSecrets` keeps passwords for the launch |
| Identity key | `LinuxIdentityKeySource`: P-256 (.NET `ECDsa`), PKCS#8 in the Secret Service (`kind=identity`, `account=identity-key`), else `$XDG_DATA_HOME/mumble-neo/identity-key.p8` (0600) | `IIdentityKeySource` | Secret Service fails: the file (`Location`, `SecretServiceError` say which); a later launch with a Secret Service moves the file key in. Both fail: throws, `EngineFactory` uses a key for the launch. `NEO_IDENTITY_FILE` / `NEO_EPHEMERAL` never reach it (handled in `EngineFactory`, as on Windows and the Mac) |
| Avatars | `PixbufImageCodec` (libgdk_pixbuf: loader with `size-prepared` scaling, EXIF orientation, PNG / JPEG save) | `IImageCodec` | `Create()` throws without libgdk_pixbuf; the methods return null, as WIC's |
| Global keys | `GlobalShortcutsPortal` (XDG GlobalShortcuts portal; `HeldShortcuts`, `XdgShortcuts`) | `IGlobalKeySource` | no session bus, no portal, no GlobalShortcuts in it: `StartAsync` throws; dismissed or refused binding: `Failed`. `InstallAsync(router)` hands either to `KeyRouter.AttachGlobal(null, why)` |
| Tray | `StatusNotifierTray` (StatusNotifierItem + com.canonical.dbusmenu from `TrayModel.Menu`, `DbusMenuModel`, `TrayPixmap`) | events `Activated`, `MenuClicked(TrayAction)`, `MenuOpening` | no `org.kde.StatusNotifierWatcher` (stock GNOME without the AppIndicator extension): `StartAsync` throws; `RegistrationChanged` when the watcher goes and comes back (it re-registers) |
| Unread badge | `LauncherEntryBadge` (`com.canonical.Unity.LauncherEntry.Update`, `Query`) | `IBadge` | no session bus: `CreateAsync` throws; `SetCount` returns -1 when the signal could not be sent. Stock GNOME has no listener (nothing fails) |
| Notifications | `ChatNotifications` + `INotificationSink` / `DesktopNotification` | — | the sink (GNotification in the GTK shell) returns false |

**Notifications.** The GTK shell implements `INotificationSink` with
GNotification; `linux/tools/NeoDesktopSpike/GNotificationSink.cs` is a
working one over Gir.Core's Gio. A click (default action or the "Open"
button) runs the app action `app.open-conversation` with the string target
`ChatDesktopLogic.Thread(...)`; the shell registers it (`GNotificationSink.Install`)
and passes activations to `ChatNotifications.Activate`. gnome-shell drops
notifications from an app with no installed `<app id>.desktop`, so a dev run
needs one (the packages ship it).

**A click needs the app id on the bus.** gnome-shell activates a click with
`org.freedesktop.Application.ActivateAction` on the app id's well-known name,
`org.thenets.MumbleNeo`. The app used to run `NonUnique` always, so no process
owned that name and clicks went nowhere; the test word that stood in for a
click called the instance's unique name and hid it. Now the app is unique
(`AppInstance`): it owns the name, and a second launch brings the running
window forward (`NeoApp.Activate` presents it). Test and demo runs, which
start several instances, stay `NonUnique`, except the test instance that
posts real notifications (`NEO_TEST_NOTIFY=post`). The chat-desktop step
(`caps.realToastClick`) clicks the banner for real, through the compositor:
the direct message's banner opens the direct conversation, the mention's the
channel chat.

**App id.** The portal identifies a host (non-Flatpak) app through
`org.freedesktop.host.portal.Registry.Register`, which `GlobalShortcutsPortal`
calls first; it refuses an id without an installed `.desktop` file
("App info not found"), and GNOME then discards the bind ("invalid app_id").

**NeoDesktopSpike** (`linux/tools/NeoDesktopSpike`) shows each piece in the
session: `tray`, `badge`, `portal`, `secret`, `identity`, `image`, `notify`
(see its Program.cs). Tests: `Neo.Platform.Linux.Tests` runs the pure parts
anywhere (`dotnet test` on the host) and the rest in the VM session
(`[LinuxFact]`, `[SessionBusFact]`, `[DesktopFact]`).

### The VM's desktop for these tests

- **No login keyring.** Auto-login leaves no password to unlock a login
  keyring, and the VM has none, so the default collection does not exist:
  storing there makes GNOME Keyring prompt for a new keyring's password. The
  tests use the `session` collection (in memory, never prompts) and check that
  the default one either round-trips or fails within `LibSecretStore.Timeout`.
  A hand-written unencrypted `login.keyring` (GNOME Keyring's textual format)
  was tried: the daemon lists it but every call into it hangs, so it was
  dropped. Answering the creation prompt through AT-SPI (as for the shortcuts
  dialog below) is the likely way to get one, not done yet.
- **Global shortcuts without the dialog.** On GNOME 48 the first
  `BindShortcuts` of an app opens Settings' "Add Keyboard Shortcuts" dialog
  (gnome-control-center's GlobalShortcutsProvider, D-Bus activated); "Add"
  stores the binding in dconf, and later binds of the same shortcut ids ask
  nothing (xdg-desktop-portal-gnome grabs them through
  `org.gnome.Shell.GrabAccelerators` at once). A test pre-approves by writing
  what "Add" writes:

  ```sh
  dconf write /org/gnome/settings-daemon/global-shortcuts/applications "['org.thenets.MumbleNeo']"
  dconf write /org/gnome/settings-daemon/global-shortcuts/org.thenets.MumbleNeo/shortcuts \
    "[('ptt', {'shortcuts': <['F12']>, 'description': <'Push to talk'>})]"
  ```

  plus an installed `org.thenets.MumbleNeo.desktop` (the Registry needs it).
  The preferred trigger names the keysym the key actually types on the
  evdev keymap (`XdgShortcuts`): F13..F18 and F20..F23 are XF86 keys there
  (`XF86Tools`, `XF86Launch5`…, `XF86AudioMicMute`, the touchpad keys), so
  "F13" was a trigger no key produces. F13 itself (`XF86Tools`) opens
  Settings on stock GNOME and cannot be a global key.
  `PortalVmTests.PreApprove` does exactly this, and so does the VM suite
  (`LinuxVmHost.preApproveShortcuts`, `ptt` on `XF86Launch5`, the F14 key) for the app. The stored accelerator wins
  over `preferred_trigger`. Two more ways, both used once by lane B:
  pressing the dialog's "Add" through AT-SPI (`Atspi` from Python, the
  button named "Add" in the app `gnome-control-center-global-shortcuts-provider`),
  and, to press the bound key without hardware, Mutter's
  `org.gnome.Mutter.RemoteDesktop` (CreateSession, Start,
  NotifyKeyboardKeysym or NotifyKeyboardKeycode), which the portal reports
  as Activated then Deactivated. `RemoteDesktopKeyboard`
  (`Neo.Platform.Linux/Desktop/Shortcuts`) wraps it: the VM tests press F9
  by keysym and F14 by evdev code, test mode's `sendkey` uses it.
- **GNOME 48 quirks the portal code absorbs.** A session binds once ("Session
  already has bound shortcuts"), so a new plan closes the session and binds in
  a new one. A successful bind (approved in the dialog, or already approved) is
  answered with response 2 although
  the keys are grabbed and the shortcuts come back with their
  `trigger_description`; `GlobalShortcutsPortal` takes a response that carries
  shortcuts as bound. xdg-desktop-portal-gnome can restart while the app
  runs (seen in the VM suite): the session the app made at start is gone
  from it ("Tried to bind shortcuts on non-existing …/session/…"), and
  the bind answers 2 with nothing bound. `GlobalShortcutsPortal` then binds
  once more in a new session (`PortalVmTests.ABindSurvivesTheGnomePortalRestarting`
  restarts the service under it). The first press after a restart can
  still miss, so the suite presses up to three times. A held key repeats `Activated`; `HeldShortcuts` reports
  one press. The shell fires these grabs in its normal mode only: with the
  Activities overview open (a stray click on Activities, or the login
  overview), a bound key does nothing. Tests close it first by setting
  `org.gnome.Shell`'s `OverviewActive` to false (allowed over D-Bus).
- **Spikes in run-session units.** `run-session.sh` kills the unit's whole
  cgroup when its command exits, background children included: a script that
  starts the spike and returns ends it. Keep the script alive for as long as
  the spike must run (as lane B's evidence scripts did), or use `-d`.

## Camera video

Camera video on the shared layer in `dotnet/`, the same as for the
Windows client ([windows.md](windows.md), "Camera video", has the full list
and test mode's `camera` words): `libneovpx.so` (libvpx v1.17.0 cross-built
with zig by `dotnet/scripts/native.sh` against glibc 2.34: Neon on
linux-arm64, portable C on linux-x64) behind `dotnet/scripts/neo_vpx.c`;
Neo.Video's send loop, viewers and `CameraBridge`; Neo.Core's camera state and
FakeEngine's cameras (`NEO_FAKE=cameras`); Neo.Shell's `CameraGrid` and
`CameraFrameStore`. This app adds the camera devices and the drawing.

### Capture (Neo.Platform.Linux/Camera)

`LinuxCameras.Create()` is `PlatformServices.CameraDevices`; it picks:

| When | Backend | Ids |
|---|---|---|
| in a Flatpak (`/.flatpak-info`) | `GstCameraDevices(portal: true)`: the camera portal (`CameraPortal`: `AccessCamera`, then `OpenPipeWireRemote`'s fd) and GStreamer's `pipewiresrc fd=<fd>`; the list from `pipewiredeviceprovider` on a portal fd, only after the user allowed the camera this launch (the dialog comes when the camera is turned on, never to fill a menu) | `portal:<node serial>` |
| on the host, GStreamer present | `GstCameraDevices(portal: false)`: `gst_device_monitor` ("Video/Source"): PipeWire nodes (`pipewiresrc target-object=`) and V4L2 devices (`v4l2src device=`); a V4L2 device a PipeWire node stands for is listed once, as the node (PipeWire shares the camera, v4l2src would hold it alone) | `pw:<serial>`, `v4l2:/dev/videoN` |
| no GStreamer | `V4l2CameraDevices`: V4L2 directly (QUERYCAP, ENUM_FMT, S_FMT, S_PARM, four mmap buffers, poll + DQBUF on a thread); NV12 and I420 as they are, YUYV converted to I420; MJPEG-only cameras need GStreamer | `v4l2:/dev/videoN` |

`NEO_CAMERA_BACKEND=portal|gstreamer|v4l2` forces one (`portal` on the host
runs the Flatpak's flow outside the sandbox). "" (System default) is the
portal's default camera, else the first one listed.

**Why GStreamer, not libpipewire by P/Invoke.** A `pw_stream` needs SPA pods
built by hand for the format negotiation, MJPEG (how most USB cameras send
720p30) would need a decoder of its own, and V4L2 a second path. GStreamer
does all three with elements in the GNOME runtime and every desktop
distribution: the pipeline (`CameraLogic.Pipeline`) is the source, a
capsfilter preferring the preset's size and rate raw, then as MJPEG, then
smaller, then anything, `decodebin`, `videoconvert` to I420 and an `appsink`
pulled on the source's own thread (no GLib main loop). Each buffer goes to
the handler mapped, with `GstVideoMeta`'s strides when it has them
(GStreamer's default I420 layout otherwise). The bindings (`Gst.cs`) are
plain functions only: no variadic calls, two structs read at fixed offsets.
The first picture is waited for in `Open` (10 s), so the size and rate
reported are the capture's, and a busy or missing camera fails there with a
sentence (`CameraLogic.UserMessage`). A bus error later (unplugged) is
`OnCameraLost`. V4L2 buffers stamped CLOCK_MONOTONIC keep their capture time;
GStreamer's are given as 0 (now).

### Drawing (Neo.Linux.App/CameraViews.cs)

- **The grid** (`CameraGridView`) above the chat, in a vertical `GtkPaned`
  (the handle resizes it), hidden while it has no tile; 45% of the column
  (62% with a camera enlarged, at least 160 px: `CameraPixels.GridHeight`)
  when tiles appear or the focus changes. The tiles sit in a `GtkFixed` at
  `CameraGrid.Layout`'s places, over a `GtkDrawingArea` that only measures
  the space (`resize`). A tile is an overlay: a black rounded box of the
  tile's size, the picture (`GtkPicture`, `ContentFit.Contain`: the
  letterboxing), a spinner while your camera starts, the name in a pill. A
  click enlarges someone's camera, or goes back to the grid.
- **Pictures** (`CameraTextures`): on `CameraFrames.Updated` (a decoder's or
  the capture's thread) the newest frame is taken and converted there to
  BGRA (`CameraPixels.ToBgra`, BT.601, mirrored for your preview: GtkPicture
  cannot flip), then posted once per main-loop turn as a
  `GdkMemoryTexture` (B8G8R8A8_PREMULTIPLIED). Older pictures are dropped,
  never queued; each replaced texture's wrapper is disposed at once (a 720p
  texture is 3.6 MB the GC does not see). `Ended` clears the tile.
- **Reporting**: each tile's size (and the scale factor) goes to
  `model.ReportCameraTile` on every layout, hidden when the grid is, null when
  the tile goes; `MainWindow` sets `model.WindowHidden` from the window's
  `visible` and `suspended` (minimised).
- **Controls**: the voice dock's camera `AdwSplitButton` (toggles the camera,
  accent while on, insensitive with `CameraBlocker` as its tooltip; the arrow
  opens the camera and "Camera quality" menu); the camera badge beside names
  in the tree and the member list (`CameraBadges`: an icon, or a button doing
  `CameraGrid.Act`); Settings > **Video** (Neo.Shell's `SettingsPane.Video`):
  camera, camera quality, incoming video quality, show cameras automatically.

**Test mode** has the shared `camera` words (`camera frames` also says
`luma=` and `mirrored=`, from `CameraFrameStore`'s sampled luma) plus the
window's (`TestMode.Camera.cs`):

| Word | What |
|---|---|
| `camera-tiles` | The grid as drawn: `neotest camera-tile session= self= x= y= width= height= picture=<WxH\|-> mirrored= focused=` each, then `neotest camera-tiles count= grid=<WxH> visible=` |
| `camera-shot <path>` | A PNG of the camera grid alone (`WindowShot.SaveWidget`) |
| `camera-menu` | Open the dock's camera menu (then `shot` draws it) |

**e2e.** `PLATFORM_CAPS.linux.camera` is on: `stepCamera`
(`LINUX_E2E_STEPS=camera`) sends the app's synthetic camera to a web client
and a second app (dark), the web client's camera to the app, with grid
screenshots in `.gate/logs/linux-camera/`.

**Tests.** On any host: `Neo.Platform.Linux.Tests` `CameraLogicTests` (ids,
dedupe, pipelines, sentences, GStreamer's I420 layout, V4L2 ioctl numbers and
struct offsets, YUYV to I420) and `Neo.Linux.App.Tests` `CameraPixelsTests`.
In the VM, `CameraVmTests` against a real device: GStreamer over PipeWire,
`v4l2src`, V4L2 directly, and (in the session) the portal's PipeWire remote,
each delivering pictures. They skip without `/dev/video*`.

**A camera in the VM.** The kernel's `vivid` test driver (from
`kernel-modules-extra`, installed in the VM) gives `/dev/video0` with a
moving pattern, which WirePlumber also publishes as a PipeWire camera:

```sh
linux/vm/ssh.sh 'sudo modprobe vivid n_devs=1 node_types=0x1'   # not kept across reboots
```

The portal's permission for host apps (app id "") is stored in the VM
(`PermissionStore` `devices`/`camera` = `yes`, what "Allow" stores): without
it GNOME shows "Allow app to Use the Camera?", a gnome-shell dialog that
stays up over every lane's screenshots even after the request is closed
(Escape through Mutter's RemoteDesktop takes it down).

**Packaging.** `libneovpx.so` sits next to `libneo.so` and `libopus.so` in
both packages (the manifest copies the prebuilt one from
`dotnet/native/linux-<rid>/`, as it does libneo; Flathub would need a libvpx
module). The Flatpak needs no new permission: the camera portal hands over
a PipeWire remote that sees only the cameras, and GStreamer with
`pipewiresrc` is in the GNOME runtime. The AppImage does not bundle
GStreamer: the host's is used, else V4L2 directly. Without the library the
app runs with cameras off (no `camera-v1`).

**Not yet checked:** a real USB camera (MJPEG through `jpegdec`); the
Flatpak and the AppImage with a camera (built, not run with one); x86_64.

## Packaging

Two packages, both built in the VM and copied to `linux/dist/` on the host:
a **Flatpak** bundle (the main one: sandboxed, the GNOME runtime supplies
GTK and libadwaita) and an **AppImage** (one file, GTK 4 and libadwaita
bundled). Both carry the same desktop file, AppStream metainfo and icon
(`linux/packaging/`, icon from `design/icons/`), with the app id
`org.thenets.MumbleNeo`, the `Adw.Application` id in `Program.AppId` (so
the window matches its desktop entry on Wayland; a Flatpak id cannot contain
`-`, hence not `org.thenets.mumble-neo`).

```sh
make linux-flatpak     # linux/dist/MumbleNeo-<version>-aarch64.flatpak
make linux-appimage    # linux/dist/MumbleNeo-<version>-aarch64.AppImage
make linux-dist        # both, plus the x86_64 ones (built under qemu-user, not run)
```

Each runs `dotnet/scripts/native.sh` for the Linux rids on the host first,
then, under the VM lock, syncs to `~/neo/$(LINUX_LANE)` and runs the
package scripts there. `<version>` is `LINUX_VERSION` (default: `git
describe`, without a leading `v`). Both packages are stamped with the
release build (`RELEASE_BUILD`, as `NEO_BUILD`); the AppImage carries no
update information for other tools: see [Updates](#updates). State stays in `linux/packaging/build/`
in the VM (gitignored, kept by `sync.sh`), so rebuilds are incremental.

| | |
|---|---|
| `linux/packaging/org.thenets.MumbleNeo.yml` | flatpak-builder manifest |
| `linux/packaging/flatpak.sh [aarch64\|x86_64]` | builds it, exports a bundle (`FLATPAK_INSTALL=1` also installs it) |
| `linux/packaging/appimage/build.sh [aarch64\|x86_64]` | publish, then `container.sh` in podman |
| `linux/packaging/appimage/container.sh` | the AppDir and linuxdeploy, inside the container |
| `linux/packaging/appimage/AppRun` | the AppImage's entry point |
| `org.thenets.MumbleNeo.desktop`, `.metainfo.xml` | shared; the metainfo's `<release>` gets the version and date at build time |

### Flatpak

- **Runtime** `org.gnome.Platform//48` (GTK 4.18, libadwaita 1.7), SDK
  `org.gnome.Sdk//48` with the `org.freedesktop.Sdk.Extension.dotnet9`
  extension: the GNOME the VM runs. Flathub marks GNOME 48 (and
  freedesktop 24.08) end-of-life since March 2026, and `flatpak install`
  says so. Moving to a newer runtime is a one-line change plus a re-test:
  Gir.Core 0.8.1 binds libadwaita 1.9, so newer libadwaita only widens
  what the app may use (and the dotnet extension's branch follows the
  freedesktop base).
- **Modules:**
  1. `libneo_apm`: `OUT=/app/lib linux/native/build.sh`, so the loader
     finds it in `/app/lib`. **webrtc-audio-processing-1 needs no module:**
     the GNOME 48 runtime has it (1.3, from the freedesktop 24.08 base,
     abseil too): the SDK has the headers and `.pc`, the Platform
     `libwebrtc-audio-processing-1.so.3`. (A first version built 1.3 from
     its release tarball as a meson module; it found the SDK's abseil and
     only duplicated the runtime's library.) Should a later runtime drop
     it, that module comes back, from
     `https://freedesktop.org/software/pulseaudio/webrtc-audio-processing/`;
  2. the app: `dotnet publish -r linux-<rid> --self-contained` into
     `/app/lib/mumble-neo`, with `libneo.so` and `libopus.so` beside it, a
     `/app/bin/mumble-neo` launcher, the desktop file, metainfo and icons.
- **finish-args:** `--share=network --share=ipc --socket=wayland
  --socket=fallback-x11 --device=dri --socket=pulseaudio`, plus
  `--talk-name=org.kde.StatusNotifierWatcher` (tray) and
  `--talk-name=com.canonical.Unity` (launcher badge). Notifications,
  secrets and global shortcuts go through portals.
- **Install and run:**
  `flatpak install --user --bundle MumbleNeo-<version>-aarch64.flatpak`, then
  `flatpak run org.thenets.MumbleNeo` (`--env=NEO_FAKE=default` for the
  demo). The bundle names Flathub as its runtime repo, so a machine without
  GNOME 48 fetches it.
- **A local build, not a Flathub one.** The app module restores NuGet
  packages with network access (`build-args: --share=network`), and takes
  `libneo.so`/`libopus.so` prebuilt from `dotnet/native/linux-<rid>/`
  (zig on the Mac). For Flathub, a later step: offline NuGet sources
  (`flatpak-dotnet-generator.py` writes a `nuget-sources.json` from the
  project's restore), and libneo built from source in the manifest (the Go
  SDK extension plus vendored Go modules, and the vendored libopus with its
  `config.h`).
- **protoc.** `dotnet/scripts/protoc-args.sh` (the linux-arm64 Grpc.Tools
  protoc crash on response files) works inside flatpak-builder too: the
  project wires it in by OS and architecture, and the SDK has bash.

### AppImage

**Base: Debian 13 (trixie), not Ubuntu 24.04.** The app uses
`Adw.ToggleGroup`, which is libadwaita **1.7**; it also uses
`AdwOverlaySplitView` (1.4), `AdwDialog`, `AdwPreferencesDialog` (1.5),
`AdwSwitchRow` (1.4), `AdwBanner` (1.3). Ubuntu 24.04 has libadwaita 1.5 and
GTK 4.14, so it cannot run the app with its own libraries, and bundling a
newer libadwaita from source there would also mean a newer GTK (libadwaita
1.7 needs GTK ≥ 4.17), and with it newer pango, glib and the rest. Debian
13 ships libadwaita 1.7 and GTK 4.18, the versions of GNOME 48 that the
app is built and tested against. The price is the glibc floor: **glibc
2.41** (Debian 13+, Ubuntu 25.04+, Fedora 42+). Older systems use the
Flatpak.

How it is built (`appimage/build.sh`):

1. `dotnet publish -r linux-<rid> --self-contained` with the VM's .NET SDK
   (a cross-RID publish: the x86_64 one needs no emulated dotnet), plus
   `libneo.so` and `libopus.so`;
2. a podman container of the target arch (`docker.io/library/debian:trixie`;
   x86_64 under qemu-user) runs `container.sh`: it installs GTK 4,
   libadwaita, libpulse and `libwebrtc-audio-processing-dev`, builds
   `libneo_apm.so` against them into `usr/lib`, puts the publish in
   `opt/mumble-neo` (outside `usr/`, so linuxdeploy leaves the .NET and Go
   libraries alone), adds the Adwaita icon theme, and runs **linuxdeploy**
   with **linuxdeploy-plugin-gtk** (`DEPLOY_GTK_VERSION=4`). The script
   pins both tools and verifies their SHA-256 digests on every use,
   including copies from `linux/packaging/build/appimage/tools/`. The libraries the app opens by name (Gir.Core's
   GTK, libadwaita, graphene, cairo-gobject, pangocairo, harfbuzz-gobject;
   libpulse; libneo_apm) are passed as `--library`, so they and their
   dependencies are bundled; linuxdeploy's excludelist leaves out glibc,
   the GL/EGL drivers and a few core X11 and Wayland libraries, which come
   from the host. Debian's libadwaita links libappstream, which brings
   curl, gnutls, krb5 and ldap along: a good part of the size;
3. linuxdeploy wraps a custom AppRun in its own (which sources the hooks
   first), so the script puts ours back in place, copies the icon to the
   top level for `.DirIcon`, makes everything world-readable, and runs
   **appimagetool** with a pinned type 2 runtime. Both files are checked
   before use. The matching source archive is built alongside each AppImage
   and included in the release checksums.

**`AppRun`** sources linuxdeploy's hooks itself (schemas, pixbuf loaders,
`GTK_PATH`, `XDG_DATA_DIRS`). When `DISPLAY` is set, it tries X11
first and falls back to Wayland if it cannot open the X display. This
avoids a startup crash in the bundled GTK's Wayland DMA-BUF feedback
handling. Without `DISPLAY`, GTK chooses its backend. An explicit
`GDK_BACKEND` always wins. The launcher also removes the plugin's forced
`GTK_THEME` to preserve libadwaita dark mode unless the user set a theme.
It puts the bundled `usr/lib` first on
`LD_LIBRARY_PATH`, because Gir.Core and the P/Invokes `dlopen` by soname,
and execs `opt/mumble-neo/MumbleNeo`.

Run it with `chmod +x MumbleNeo-*.AppImage && ./MumbleNeo-*.AppImage`
(the type2 runtime needs `fusermount`; without FUSE,
`--appimage-extract-and-run`). ICU comes from the host (.NET probes the
installed version).

**X11.** Forced onto X11 (`GDK_BACKEND=x11`, as linuxdeploy's hook would
have it), the app in the VM's Xwayland seemed to stay at "Looking up the
server…" on `NEO_FAKE=default`. The app is not stuck: that run started
while GNOME's Activities overview was open (as it is at login), and
mutter does not let an Xwayland window draw new frames while it is only
shown in the overview, so the window kept its first frame. The model goes
on meanwhile (in a test-mode run in the overview the app connects, trusts
the certificate and sends and hears voice), and the window shows the
current state as soon as the overview closes. Out of the overview the
same AppImage joins at once on X11 too. A Wayland window is drawn in the
overview, which is one more reason AppRun keeps GTK's own backend choice.

### x86_64

`make linux-dist` builds both x86_64 packages in the arm64 VM, through
`qemu-user-static`'s binfmt handler (registered with the `F` flag, so it
works in containers and in flatpak-builder's sandbox): `flatpak.sh x86_64`
installs the x86_64 GNOME 48 runtime, SDK and dotnet9 extension for neo the
first time (about 1.5 GB), and the AppImage's container runs as `amd64`.
They are built, not run, like the Windows x64 build.

**No emulated dotnet.** The x86_64 .NET SDK under qemu-user fails
(`MSB4184: The expression "[MSBuild]::GetTargetFrameworkVersion(net6.0)"
cannot be evaluated`). So the app is always published by the VM's native
arm64 dotnet with `-r linux-x64` (a cross-RID publish, which .NET does
without help): `appimage/build.sh` always works that way, and `flatpak.sh`
does it for a cross build into `build/prebuilt-<arch>/`, a source the
manifest copies into `/app/lib/mumble-neo` instead of running `dotnet
publish` (the directory is empty for a native build, which publishes inside
flatpak-builder as usual). Only C/C++ (libneo_apm), apt and linuxdeploy run
emulated.

### Sizes and disk

| | aarch64 | x86_64 |
|---|---|---|
| Flatpak bundle (the app only; the runtime comes from Flathub) | 28 MB | 31 MB |
| AppImage | 65 MB | 68 MB |

Installed, the Flatpak's `/app/lib/mumble-neo` is about 105 MB (the
self-contained .NET runtime, Gir.Core, libneo). In the VM the packaging
state (`linux/packaging/build/`, both arches) takes about 1.5 GB, and neo's
user Flatpak installation (the x86_64 runtime, SDK and dotnet extension
for cross builds, plus the installed app) about 3.6 GB.

**Checked in the VM** (screenshots in light and dark on `NEO_FAKE=default`):
the aarch64 bundle installed with `flatpak install --user --bundle` and run
with `flatpak run`; the aarch64 AppImage run directly. Inside the sandbox,
`libneo_apm.so` loads by name from `/app/lib` (`neo_apm_abi` returns 1)
with the runtime's webrtc-audio-processing; from the AppImage it loads the
bundled one. (On FakeEngine there is no audio engine, so Settings ›
Diagnostics shows none; the live engine's report under the packages comes
with the package e2e runs.) `desktop-file-validate` and `appstreamcli
validate` pass; `flatpak-builder-lint` is not installed in the VM.

### What is unchecked

- the x86_64 packages running anywhere;
- other distributions than the VM's Fedora 42 (the AppImage on Debian,
  Ubuntu 25.04+, Arch; the Flatpak on KDE); host themes and input methods
  against the bundled GTK;
- a Flathub build (offline sources, libneo from source), and signing
  (bundles come from a local repo, AppImages are unsigned).

## Updates

The app updates itself from dist.thenets.org ([release.md](release.md)),
on the shared core the Windows app uses (`dotnet/src/Neo.Update`; its files
are listed in [windows.md](windows.md#updates)): the channel's signed
`manifest.json`, then the file, checked for size, SHA-256 and its own
ed25519 signature before anything is done with it. The updater tracks the
highest verified manifest build separately for Stable and Beta and refuses a
manifest below that build. What it can do depends on
how it was installed (`LinuxInstall.Detect` in
`linux/src/Neo.Platform.Linux/Updates/LinuxUpdateInstallers.cs`):

| Installed as | Detected by | What the updater does |
|---|---|---|
| AppImage | `$APPIMAGE` (set by the type2 runtime) naming a file | replaces the AppImage in place, with a rollback |
| Flatpak | `/.flatpak-info` (or `$FLATPAK_ID`) | checks, and says when a newer bundle is out; never installs |
| anything else (a development build, a publish run by hand) | neither | off ("This copy of Mumble Neo cannot update itself."); with `NEO_UPDATER=1` it checks and says it cannot install |

**The build number.** As on Windows, newer means a higher build
(`RELEASE_BUILD`, the commit count), stamped as `NeoBuild`.
`make linux-appimage`, `linux-flatpak` and `linux-dist` pass
`NEO_BUILD=$(RELEASE_BUILD)` to `appimage/build.sh` and `flatpak.sh`, which
publish with `-p:NeoBuild=` (the Flatpak manifest reads it from
`build/meta/build`, beside `build/meta/version`) and
`-p:InformationalVersion=<version>`. A build stamped 0 is a development
build. 0.1.0 (build 848) was built before this, so it is stamped 0 and has
no updater: its users update once by hand.

**In the app** (`Neo.Linux.App/Updates.cs`, `Logic/UpdateBar.cs`):
Settings › Connection › Updates has the installed version and build, the
channel (Stable by default, or Beta, as an `AdwToggleGroup`), "Check
automatically", the last check, the status, and Check now / Restart now /
Download page (when it cannot install); its footnote says what an update
replaces for this kind of install. "Check for Updates…" is also in the tray
menu. A check runs 30 seconds after launch and then once a day (a GLib
timer looks every 30 minutes). A found update is downloaded and staged in
the background, then a bar under the header bar offers **Restart now** or
**Later**. During a session it is held: no bar from a scheduled check, and
the bar says restarting disconnects you and offers **When I disconnect**.
"Restart now" in Settings during a session asks first (an `AdwAlertDialog`:
Cancel, When I Disconnect, Restart Now), since Settings covers the bar. The
app never restarts by itself during a call. A channel with nothing on it yet
(Stable answers 404 today) is quiet on a scheduled check and says "No
releases yet" on a manual one. The bar also says, once, how the last update
went (`NEO_UPDATE_RESULT`).

**On or off.** Off in debug builds, in test mode and with the fake engine;
`NEO_UPDATER=1` forces it on and `NEO_UPDATER=0` off. Debug builds read
`NEO_UPDATE_FEED` and `NEO_UPDATE_PUBKEY` for local update tests. Settings
says why when it is off. Test mode's `update` word says
what the updater and the bar say (`update check` is Check now).

### The AppImage

Beside the AppImage, in its own folder (`Neo.Update/AppImage.cs`):

- `.<name>.update-<build>`: the verified AppImage, copied there (`.part`
  first) and made executable. Staging refuses a file without the AppImage
  type 2 magic (ELF, then `AI\x02` at offset 8), and never overwrites a
  file of that name it did not make.
- `.<name>.old-<build>`: the AppImage as it was, a hard link to it (a copy
  on a filesystem without hard links), kept until the new build says it is
  up.

Hidden, so that a folder watcher that integrates every AppImage it sees
(appimaged, AppImageLauncher) does not list them. The updater deletes only
files of these names that are regular files and AppImages (the magic
stands in for the zip folders' marker file), at the next launch. The
AppImage's own name never changes, so a desktop entry, a symlink or Gear
Lever's entry keeps pointing at it (a symlinked `$APPIMAGE` is resolved and
the real file is replaced). Before downloading, the app probes that it can
create a file in the AppImage's folder; if not (a system folder, a
read-only mount), Settings and the bar say so and offer the download page.
No root is ever asked for.

Restart now writes `apply-update.sh` (embedded in Neo.Platform.Linux) to
`~/.cache/mumble-neo/update/apply-<build>-<time>/` and starts it with the
host's `/bin/sh` in a systemd user scope of its own (`systemd-run --user
--scope`, plus `setsid`), then waits up to 5 s for the helper to write
its `started` file, and only then quits. The scope matters when the app
itself runs as a user service (`systemd-run`, a unit, `run-session.sh` in
the VM): systemd stops every process of a service when its main process
exits, `setsid` or not, and the first VM run lost the helper that way.
Without a user manager it falls back to `setsid` alone (a session of its
own, so closing the terminal the app ran from does not end it). The helper's
environment is the app's minus everything that points into the running
AppImage's mount (`AppImageEnvironment`: `APPIMAGE`, `APPDIR`, `ARGV0`,
`OWD`, the bundled `usr/lib` on `LD_LIBRARY_PATH`, linuxdeploy's GTK hook
variables), which disappears when the app exits. The helper:

1. waits for the app's process to exit (60 s; a zombie counts as gone);
2. hard-links the AppImage to `.old-<build>` (or copies it); if that fails,
   nothing has changed and the old app starts again;
3. renames `.update-<build>` over the AppImage: one `rename(2)` in one
   directory, so the path is the old file or the new one at every moment,
   never missing; on failure the backup is removed and the old app starts;
4. starts the new AppImage and waits up to 90 s for it to write the file
   named by `NEO_UPDATE_READY_FILE` (right after its window is up). If it
   exits first, the backup is renamed back over it (the same atomic rename)
   and the old app starts. Still starting after 90 s: the backup stays;
5. removes `.old-<build>`.

The outcome (ok, or the step that failed and why) goes to `result.json`
beside the script, named by `NEO_UPDATE_RESULT` for the relaunched app;
the helper's log is `apply.log` and the new app's output `app.log` there;
folders older than a day are removed at a later launch.
`NEO_UPDATE_TEST_FAIL=backup|swap|launch` makes a step fail on purpose
(launch: the new build exits before it says it is up). User data is not in
the AppImage (`~/.local/share/mumble-neo`, the Secret Service,
`~/.cache/mumble-neo`), so an update touches nothing the user owns.

A new build that does not start is downloaded and offered again at the
next check, as on Windows; nothing remembers that it failed.

**No update information for other tools.** The AppImage carries no
`.upd_info` section (`appimagetool` runs without `-u`), so AppImageUpdate
and Gear Lever do not update it: `./MumbleNeo-*.AppImage
--appimage-updateinformation` prints nothing. Earlier builds embedded a
zsync URL on the download site. That was a second way to update, checked
only by TLS and zsync's own checksums, not by the release key, so it was
removed; the app's own updater, which trusts only the signed manifest, is
the one way an AppImage updates. Builds made before the change still carry
the stable-channel URL.

### The Flatpak

A Flatpak cannot replace itself: `/app` is read-only inside the sandbox,
and installing from inside would need `--talk-name=org.freedesktop.Flatpak`
(`flatpak-spawn --host flatpak install`), which defeats the sandbox.
`FlatpakUpdateInstaller` checks the channel for a newer `flatpak` artifact
of its arch and stops there (CannotInstall, before any download): the bar
says "Mumble Neo <version> is available" with the download page (also
after a scheduled check, once per build), Settings' footnote says a new
version comes as a new bundle from the download page, installed over this
one with `flatpak install --user --bundle`. The page opens through
`GtkUriLauncher` (the OpenURI portal inside the sandbox).

**The repository.** The download site also has a Flatpak repository, so a
Flatpak installed from it is updated by Flatpak itself (`flatpak update`,
GNOME Software, KDE Discover):

```sh
flatpak install --user https://dist.thenets.org/mumble-neo/stable/org.thenets.MumbleNeo.flatpakref
```

- The repository is `/mumble-neo/flatpak/repo/` (OSTree), with one branch
  per channel (`stable`, `beta`); each channel has its own `.flatpakref`,
  which adds the remote `mumble-neo` with the repository's OpenPGP key.
- Every commit and the summary are signed with that key, and Flatpak
  refuses anything else. It is a different key from the one that signs the
  manifests: Flatpak verifies OpenPGP, the app's own updater ed25519.
- The repository is rebuilt from the published `.flatpak` bundles on every
  release (`[flatpak] app_id` in `dist.toml`); a bundle is built for the
  branch `master`, and each channel's branch is a new commit of the same
  files, bound to that branch.
- A single-file bundle installed by hand has no repository behind it and
  does not update; the app's notice above is for those installs. An install
  from the repository gets the same notice until the app learns to tell the
  two apart.

Checked in the VM (aarch64) against a local site signed with the
repository key: the `.flatpakref` installed 0.1.0 from the `beta` branch
with signature checking on, `flatpak update` took it to 0.1.1 after the next
publish, and a promote gave the `stable` branch. Not checked: GNOME
Software or Discover doing the update, and x86_64.

### Testing

On the host: `dotnet test dotnet/tests/Neo.Shell.Tests --filter
FullyQualifiedName~AppImage` (names, the probe, staging, leftovers, the
relaunch environment, the Updater with an AppImage artifact and a tampered
one), `dotnet test linux/tests/Neo.Platform.Linux.Tests --filter
FullyQualifiedName~Updates` (the real `apply-update.sh` against fake
AppImages: the swap, a new build that exits, the test switch at each step,
an app that does not quit, the backup being a second name of the old file;
it runs on any Unix host), `dotnet test linux/tests/Neo.Linux.App.Tests
--filter FullyQualifiedName~UpdateBar` (the bar's buttons and what a check
says).

End to end, in the VM only, never with the real signing key or the real
remote: a throwaway key and a local site.
Use the Debug configuration in the scratch tree's AppImage build script
when building the test packages to enable feed and key overrides.

```sh
dist keygen --key "$tmp/e2e.key"                     # prints the public key
make linux-appimage LINUX_LANE=<lane> LINUX_VERSION=0.0.1 RELEASE_BUILD=1   # and again with 0.0.2 / 2
dist publish --key "$tmp/e2e.key" --app-config dist.toml --version 0.0.2 --build 2 \
  --channel stable --remote "$tmp/www" --base-url http://192.168.64.1:8765 linux/dist/MumbleNeo-0.0.2-aarch64.AppImage
python3 -m http.server 8765 --bind 192.168.64.1 --directory "$tmp/www"
```

Copy the 0.0.1 AppImage into the VM and start it in the session
(`run-session.sh`) with `NEO_UPDATE_FEED=http://192.168.64.1:8765/mumble-neo`,
`NEO_UPDATE_PUBKEY=<the throwaway key>` and `NEO_UPDATER=1`. Flip a byte of the
published AppImage to see it refused; `NEO_UPDATE_TEST_FAIL=launch` (in the
app's environment, which the helper inherits) shows the rollback.

**Checked in the VM** (aarch64, throwaway key, local site): 0.0.1 (build 1)
found 0.0.3 at the scheduled check during a call and held it; the bar,
Settings and the in-call confirm (Restart Now / When I Disconnect /
Cancel) showed; after When I Disconnect, disconnecting swapped the file
(new inode, the 0.0.3 SHA-256), the helper logged ready and removed the
backup, and the relaunched app reported `version=0.0.3 running=3` with the
"Updated" bar. A published AppImage with one byte flipped was refused
("SHA-256 does not match the signed manifest"), nothing staged. A 0.0.5
truncated after the AppImage header (it passes verification, the runtime
cannot mount it, exit 127) was swapped in, rolled back, and 0.0.3 came back
with "The new version did not start, so the previous one was put back".
A read-only folder gave "cannot update itself here" with the download
page; `FLATPAK_ID` set (the Flatpak's detection, on the AppImage) gave the
"available" notice from a scheduled check, with nothing downloaded.
