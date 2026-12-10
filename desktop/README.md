# mumble-neo desktop

An Electron app for Linux, Windows and macOS: a thin shell around the web
client that every mumble-neo server serves.

The app bundles no web client. The Go server serves it and updates it
([deployment](../docs/deployment.md#updating)), and the client keeps its
identity key in IndexedDB per origin, so the window loads
`https://<host:port>/` from the chosen server in a persistent session
partition, where that key survives restarts as it would in a browser profile.

What the app adds to the page:

- **A server picker** on first run and on File > Switch Server: an address,
  the recent servers, Forget. The last server opens directly on the next
  launch. `mumble-neo://host:port` links open a server; there is one
  instance, and a second launch hands its link to the first.
- **Trust on first use** for a self-signed page certificate. The first time
  a server shows a certificate no authority vouches for, the app shows its
  SHA-256 fingerprint and asks; a yes pins it for that address. Later it is
  accepted silently, and a different one is refused with a warning (and the
  picker says so) until the server is forgotten. A certificate that
  verifies normally (ACME, a CA) is never asked about. The server's second,
  rotating QUIC certificate is not pinned: the app accepts it when
  `/api/v1/info`, fetched over the pinned connection, lists its hash, the
  same hashes the client passes to WebTransport as `serverCertificateHashes`.
  ([src/certs.ts](src/certs.ts))
- **`window.neoDesktop`** on the chosen server's origin only
  ([src/bridge.d.ts](src/bridge.d.ts)): global push-to-talk, the unread
  badge, the tray status, Switch server.
- **Global push-to-talk.** Hold to talk through a system keyboard hook
  ([uiohook-napi](https://github.com/SnosMe/uiohook-napi)) on Windows, macOS
  (after the Accessibility permission) and Linux on X11. Where the hook
  cannot run (Wayland, or no permission yet) it falls back to Electron's
  global shortcut, which only sees presses: each press toggles talking. On
  Wayland that goes through the GlobalShortcuts portal. `setPushToTalkKey`
  reports which mode is on. `MUMBLE_NEO_PTT=hold|toggle` forces one.
- **A screen-share picker** for `getDisplayMedia`: the screens and windows,
  with thumbnails, and "Share system audio" on Windows (Chromium's loopback
  capture is Windows only). On Wayland the desktop portal shows its own
  picker.
- **A tray icon** with the session's state (a dot for talking, muted,
  deafened; grey when not connected), show/hide, "Keep running in the tray
  when closed" (on by default) and Quit. The badge is the dock count on
  macOS, the launcher count on Linux desktops with the Unity launcher API,
  and an overlay icon on the Windows taskbar.
- **The walls.** Context isolation, sandboxed renderers, no Node in any
  page. Top-level navigation stays on the chosen origin: other links open
  in the system browser, and `window.open` opens no window. Permissions
  (microphone, camera, notifications, clipboard, fullscreen, screen capture,
  the speaker choice, persistent storage) only for the chosen origin; no
  USB, HID, serial or Bluetooth for anyone.

## Where things live

| | Linux | Windows | macOS |
|---|---|---|---|
| userData | `~/.config/mumble-neo` | `%APPDATA%\mumble-neo` | `~/Library/Application Support/mumble-neo` |

- `mumble-neo-desktop.json` in userData: the servers, the last one, the
  certificate pins, the window bounds, the push-to-talk key, close to tray.
- `Partitions/mumble-neo/` in userData: the web client's storage (its
  identity key, its settings), per server origin. Forgetting a server in
  the picker drops its pin and keeps this, so the server still knows you.

## Develop

Requirements: Node 20.19 or later (24 here) and npm. From the repo root:

```sh
make desktop                          # npm ci, typecheck, compile into desktop/out
make desktop-run DESKTOP_SERVER=192.168.1.10:8443   # run from source against that server
make desktop-run                      # the picker (or the last server)
make server && make desktop-test      # the smoke suite (below)
make desktop-icons                    # regenerate build/ icons (committed)
```

`desktop/` is its own npm package. `src/main.ts` is the main process,
`src/preload.ts` the bridge, `static/` the picker and the share picker;
`scripts/build.mjs` bundles them with esbuild into `out/`, which is what
electron-builder packages. Electron downloads its binary on first run.

## Package

```sh
make desktop-dist                                      # this OS's default targets
make desktop-dist DESKTOP_TARGETS="--linux --x64 --arm64"
make desktop-dist DESKTOP_TARGETS="--win --x64"        # needs wine (below)
make desktop-dist DESKTOP_TARGETS="--mac zip --x64 --arm64"
make desktop-dist DESKTOP_TARGETS="--mac --x64 --arm64"   # dmg + zip, on a Mac
```

`DESKTOP_TARGETS` goes to electron-builder as it is. The defaults
([electron-builder.yml](electron-builder.yml)): Linux AppImage and deb,
Windows NSIS installer and zip, macOS dmg and zip. Everything lands at the
top of `desktop/dist/`, named `mumble-neo-<version>-<os>-<arch>.<ext>`
(`-linux-x86_64.AppImage`, `-linux-amd64.deb`, `-win-x64.exe`,
`-win-x64.zip`, `-mac-arm64.zip`, …). The version is `package.json`'s; CI
sets it with `npm pkg set version=X.Y.Z` in `desktop/` before packaging.

The keyboard hook is the only native module. Its prebuilds are N-API (one
binary per OS and architecture, for any Node or Electron), unpacked from
the asar archive, and nothing is rebuilt, so any host can package for any
target (`npmRebuild: false`). Each package carries its own OS's prebuilds.

What each target needs, as tried on Linux x64 (Debian, Docker):

| Target | Built on Linux | Notes |
|---|---|---|
| Linux AppImage, deb (x64, arm64) | yes, natively | arm64 cross-packages from x64 too. Verified: the smoke suite passes against `dist/linux-unpacked` and the x64 AppImage (`APPIMAGE_EXTRACT_AND_RUN=1` without FUSE). The deb's desktop entry registers `x-scheme-handler/mumble-neo`. |
| Windows NSIS, zip (x64) | in `electronuserland/builder:wine` | NSIS and rcedit (the exe's icon and version) run under wine; that image has it. Verified it builds (Node 24 in the image); not run on Windows here. Unsigned: SmartScreen warns on first run. The installer is per user (no admin) and registers `mumble-neo://`. |
| macOS zip (x64, arm64) | yes | Unsigned off a Mac. Apple silicon runs no unsigned code, so with [rcodesign](https://github.com/indygreg/apple-platform-rs) on `PATH` (or `RCODESIGN=`) `scripts/after-pack.cjs` signs the bundle ad hoc before zipping; verified the signature (ADHOC) on Linux, not launched on a Mac. Without it the arm64 app is refused ("damaged"). |
| macOS dmg | no | Needs macOS (`hdiutil`, `sips`). On a Mac electron-builder signs ad hoc itself (`mac.identity: "-"`). |

Downloaded unsigned apps still meet Gatekeeper on macOS: right-click > Open
the first time, or `xattr -dr com.apple.quarantine /Applications/mumble-neo.app`.

The Windows build in Docker (from the repo root):

```sh
docker run --rm -v "$PWD/desktop:/project" -w /project electronuserland/builder:wine \
  bash -c 'npm ci && npm run typecheck && npm run build && npx electron-builder --win --x64 --publish never'
```

## Test

`make desktop-test` runs [test/smoke.mjs](test/smoke.mjs) through
`web/integration/run.sh`: a real server on a free port
(`DESKTOP_TEST_PORT=` pins one; `E2E_HOST=` the address, as for the browser
suites) with its own data directory, and the real app with a fresh userData
directory, under `xvfb-run` when there is no `DISPLAY` (an outer
`xvfb-run -a make desktop-test` is not wrapped again). It checks the picker,
trust on first use, the join screen, the bridge's shape on the server's
origin and its absence elsewhere, a real push-to-talk key hold (xdotool,
when installed), the badge and status, a join over WebTransport and over the
relay, blocked navigation and pop-ups, the share picker, the camera (below),
switching devices during the call (below), Switch server, a relaunch straight to the last server, and a changed
certificate refused.

The camera case uses Chromium's fake capture device
(`--use-fake-device-for-media-stream`, passed on the app's command line by
the test, as for the microphone; never `--use-fake-ui-for-media-stream`, so
the grant is the app's own permission handler). It checks that the Camera
button is enabled, that getUserMedia video is asked through the handler and
granted to the server's origin (and refused on the picker page), that
Settings > Video lists the camera by its label, that the camera goes live
and encodes, that a second client (Playwright's Chromium, on the same
server) decodes it, that turning it off ends the track, and that the app
decodes and draws that client's camera in turn.

The device case switches the microphone round Settings > Voice's list many
times, then several times back-to-back, during the call, and checks that
each reopen went through the app's permission handler (granted, the
server's origin), that the chosen device is the one live track and the
others ended, and that the call stays connected; then it takes every
speaker with `AudioContext.setSinkId` (the app's `speaker-selection`
grant) and picks each in Settings > Playback (where Chromium lists no
speaker besides the default it says so and skips that part). The answers
themselves (`src/permissions.ts`) have a unit test,
`test/permissions.test.mjs`, without Electron; `make desktop-test` runs it
with the test-mode one before the smoke suite.

- `DESKTOP_APP=/abs/path/to/dist/linux-unpacked/mumble-neo` runs it against
  a packaged build instead of `out/`. That build has to be a test build,
  `MUMBLE_NEO_DESKTOP_TEST_BUILD=1 make desktop-dist`: a packaged build
  ignores `MUMBLE_NEO_DESKTOP_TEST` otherwise (below), and the suite says so.
- As root (a CI container) it passes `--no-sandbox`, which the Chromium
  sandbox needs there; `DESKTOP_NO_SANDBOX=1` forces it.
- The app runs with `MUMBLE_NEO_DESKTOP_TEST=1`: it records the native
  dialogs it would show instead of blocking on them, and answers the
  certificate question with `MUMBLE_NEO_DESKTOP_TEST_TOFU` (accept, the
  default, or reject). Neither variable does anything in normal use, and a
  released build ignores them: test mode trusts any self-signed certificate,
  so it is on only when the app runs from source (`app.isPackaged` false) or
  in a package built with `MUMBLE_NEO_DESKTOP_TEST_BUILD=1`, which the
  release workflow never sets (`src/testmode.ts`, `scripts/build.mjs`).
  `test/testmode.test.mjs` checks that decision, without Electron; `make
  desktop-test` runs it before the smoke suite.

Other environment variables: `MUMBLE_NEO_DESKTOP_SERVER=host:port` (the
server to open at launch), `MUMBLE_NEO_DESKTOP_USER_DATA=dir` (another
profile).
