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

**Memory.** The Linux VM takes 6 GB; the Windows VM
(`mumble-neo-win`, UTM, 8 GB) and the Tart macOS VM (`mumble-neo-mac`) should
be stopped while Linux work runs: `utmctl stop mumble-neo-win`,
`tart stop mumble-neo-mac`. The cross-platform checks of the final gate swap
them in turn.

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
  and separate from the Windows VM's locks. The kernel releases it when the
  holder exits or dies; a waiter prints who holds it; `-w` gives up with exit
  75.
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

- **DNS.** The vmnet DHCP hands out 192.168.64.1 as the resolver, and on
  this host it refuses queries (the same happened in the macOS VM). Outbound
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
  `PortalVmTests.PreApprove` does exactly this. The stored accelerator wins
  over `preferred_trigger`. Two more ways, both used once by lane B:
  pressing the dialog's "Add" through AT-SPI (`Atspi` from Python, the
  button named "Add" in the app `gnome-control-center-global-shortcuts-provider`),
  and, to press the bound key without hardware, Mutter's
  `org.gnome.Mutter.RemoteDesktop` (CreateSession, Start,
  NotifyKeyboardKeysym), which the portal reports as Activated then
  Deactivated (the test does this with F11).
- **GNOME 48 quirks the portal code absorbs.** A session binds once ("Session
  already has bound shortcuts"), so a new plan closes the session and binds in
  a new one. A successful bind (approved in the dialog, or already approved) is
  answered with response 2 although
  the keys are grabbed and the shortcuts come back with their
  `trigger_description`; `GlobalShortcutsPortal` takes a response that carries
  shortcuts as bound. A held key repeats `Activated`; `HeldShortcuts` reports
  one press. The shell fires these grabs in its normal mode only: with the
  Activities overview open (a stray click on Activities, or the login
  overview), a bound key does nothing. Tests close it first by setting
  `org.gnome.Shell`'s `OverviewActive` to false (allowed over D-Bus).
- **Spikes in run-session units.** `run-session.sh` kills the unit's whole
  cgroup when its command exits, background children included: a script that
  starts the spike and returns ends it. Keep the script alive for as long as
  the spike must run (as lane B's evidence scripts did), or use `-d`.
