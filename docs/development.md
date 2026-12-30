# Development

Building mumble-neo from source, running it, and testing it.
[CONTRIBUTING.md](../CONTRIBUTING.md) says which checks a pull request needs.

## The server and the web client

Build the server with Rust, a C compiler, CMake, Node 24 (npm), `make` and
`curl`. The Go reference and protobuf tools also need Go 1.27.

```sh
make dev
```

This builds the web client and the Rust server (`core/target/release/mumble-neo`), starts
it in the background on **0.0.0.0:8443, TCP and UDP**, waits until it answers
and prints something like:

```
==> open from the LAN (accept the self-signed certificate once):
    https://192.168.1.10:8443
==> admin bootstrap token (first start only; enter it once from the join screen):
    3f1c0b…
```

Open that URL from any machine on the LAN, accept the certificate warning
once, pick a name and join. Open it in a second browser or device to talk to
yourself. Run `make dev` again after a change: it rebuilds and restarts the
same instance. State lives in `server/data` (`make clean` keeps it); the log is
`server/data/mumble-neo.log`.

To become admin, open "Admin token or account link code" on the join screen
and paste the bootstrap token. That identity is registered into the root
`admin` group and the token is spent.

Other ways to run it:

```sh
make run                    # build, then run in the foreground on 0.0.0.0:8443
make web-dev                # Vite with hot reload on :5174 (UI work; see below)
docker run -p 8443:8443/tcp -p 8443:8443/udp -v mumble-neo:/data \
  dist.thenets.org/mumble-neo:latest
```

`make web-dev` listens on all interfaces (`0.0.0.0:5174`) and proxies `/api`
and `/healthz` to a server on :8443. Browsers only treat plain `http://` as a
secure context on the loopback address, so WebTransport (and the microphone)
work only when the browser runs on the same machine as Vite. When you develop
on a remote or headless box and browse from another machine on the LAN, open
`http://<that machine's LAN address>:5174/?fake=1` to drive the UI against the
fake engine, and use `make dev` (HTTPS on :8443) to test against the real
server.

## The apps

| App | Directory | Build | Unit tests | Guide |
|---|---|---|---|---|
| macOS | `macos/` | `make macos` | `make macos-test` | [macos.md](macos.md) |
| iPhone | `ios/` | `make ios`, `make ios-run` | `make ios-test` | [ios.md](ios.md) |
| Windows | `windows/`, `dotnet/` | `make windows` (in a VM) | `make dotnet-test` | [windows.md](windows.md) |
| Linux | `linux/`, `dotnet/` | `make linux` (in a VM) | `make dotnet-test` | [linux.md](linux.md) |
| Android | `android/` | `make android` | `make android-test` | [android.md](android.md) |
| Tauri shell | `desktop-tauri/` | see the guide | `make desktop-tauri-test` | [desktop-tauri.md](desktop-tauri.md) |

The native apps speak the protocol through libneo ([libneo.md](libneo.md)).
Each guide lists the tools its build needs.

## Testing

| Target | What it runs |
|---|---|
| `make test` | Rust server tests, web typecheck and Vitest |
| `make test-race` | the Go reference server tests under the race detector |
| `make integration` | Rust server tests, including the compiled executable over loopback and SQLite fixtures from the Go server |
| `make go-server` | build the Go reference binary at `server/bin/mumble-neo` for comparison |
| `make web-test` | web typecheck + vitest |
| `make image-test` | builds the production Rust image and smoke-tests it: health, the embedded web client and notices, FFmpeg, data kept across a restart (`scripts/rust-port/image-smoke.py`; CI's `server-image` job does the same per architecture) |
| `make e2e` | two real browsers join and voice crosses both ways (quick check) |
| `make e2e-real` | two real browsers hear each other, identified by session and frequency |
| `make e2e-default` | a first-time user on the default settings with a quiet microphone |
| `make e2e-devices` | the microphone and the speakers switched mid-call, through the footer menus and in back-to-back storms: the device chosen last is the one in use, no stream or capture node is left behind, and voice still flows both ways |
| `make e2e-reconnect` | the server freezes and restarts mid-call; voice comes back without a reload |
| `make e2e-update` | the server restarts with a new web build: open pages reload themselves (in a call, on the relay, on the join form), join the same channel again, and never loop on a stale `index.html` |
| `make e2e-admin` | bootstrap admin: create a channel, edit an ACL, kick, ban, unban through the dialogs |
| `make e2e-cert` | WebTransport trusts only the certificate hashes from `/api/v1/info` |
| `make e2e-speaker` | records a real audio output (PulseAudio in Docker) and proves what the speakers played |
| `make e2e-screenshare-net` | a 2560x1440 share watched through `netimpair` bottlenecks: fixed links per viewer (fps, freezes, resolution), then a viewer whose downlink changes mid-share (20M, 2M, 600k, 20M) and a sharer whose uplink drops and recovers, with a per-second timeline of layer, fps and bitrate (phases and thresholds: the suite's header) |
| `make e2e-camera` | camera video between real browsers on Chromium's fake camera: the Camera button, decoded tiles, camera and screen share live at once, sender and viewer quality presets, a client without `camera-v1`, a grid of several cameras, the camera ending on a channel move |
| `make camera-ui` | the camera UI against the fake engine: the button and its refusals, the grid, enlarging, badges, Settings > Video, the phone layout |
| `make test-join` | the join form: usable, refusals under the right field, usable again; joining again by itself on reload (Cancel, Disconnect, a password server, a phone) |
| `make test-settings` | settings sections, persistence and the responsive tiers |
| `make test-status` | the connection line under your name tells the truth |
| `make test-unsupported` | browsers without WebTransport or an Opus encoder are told so |
| `make e2e-all` | every browser suite above except `e2e-speaker`, each against a fresh server, `E2E_JOBS` (6) at a time (`E2E_JOBS=1`: one by one) |
| `make gate` | the whole gate at once: build once, then `go vet` + Go unit tests, vitest, every lab page and every browser suite, `JOBS` (6) at a time; prefixed live output, a log per suite in `.gate/logs/latest/`, a pass/fail + duration table, non-zero on any failure (`SUITES="e2e go theme-ui"` narrows it; `scripts/gate.sh --list`) |
| `make desktop-tauri-test` | the Tauri desktop app: `cargo test`, then its smoke test against a real server (the gate skips it without Rust) |
| `make macos-test` | the native macOS app's unit tests (Swift, on the host: no Keychain, no devices); `make macos-e2e` is its end-to-end suite, run only in the `mumble-neo-mac` test VM (`MACOS_GATE=1`) |
| `make ios-test` | the native iPhone app's tests on the iOS simulator: the shared Swift package's platform-neutral targets, then the app's own (the gate skips it without Xcode's iOS platform, Go and xcodegen) |
| `make ios-e2e` | the iPhone app's end-to-end suite on two iOS simulators against a real server and web clients, the Mac suite's steps (skipped like `ios-test`) |
| `make dotnet-test` | the native .NET clients' portable unit tests on the host (.NET 9, `dotnet/`: Neo.Core, Neo.Audio, Neo.Native and Neo.Live against a real server, Neo.Shell; alias `windows-test`); `make windows-e2e` is its end-to-end suite, the app in the `mumble-neo-win` VM against a host server and web client (`WINDOWS_GATE=1`) |
| `make android-test` | Android JVM tests for sessions, UI, media, identity, trust and updates |
| `make android-e2e` | Android, Chromium and a real server on two dedicated emulators (`ANDROID_SERIALS`) |
| `make audio-lab` / `dialogs-lab` | headless checks of the audio lab page (the voice pipeline looped back over a simulated network) and the dialogs lab page |

The browser suites (Playwright, Chromium) need `make server` first and
`web/node_modules` installed; each starts its own server on a free port with a
fresh data directory (`web/integration/run.sh`). Ports come from
`scripts/free-port.sh` (20000-32767, below the kernel's ephemeral range), so
suites can run side by side. Two are exceptions that `make gate` runs with no
other browser suite beside them: `relay` (its Caddy container changes the
host's network under every Chromium) and `screenshare` (it asserts on video
frame pacing). A failed `screenshare` gets one more try alone at the end.

The integration suite (`server/test/integration`) checks byte-exact voice
routing with synthetic "probe" frames for every path (normal, linked,
listen, whisper, shout, loopback, deafened, self-muted, the fallback stream),
the roster and channel lifecycle, persistence across a restart, and the
network through `netimpair`, a relay that drops, delays and reorders QUIC
packets: at 10% loss every control message and at least 85% of voice frames
arrive; reordering is recoverable from the sequence numbers; a cut network
ends the session with a timeout, and a short one is survived.
Feature suites (ACL, bans, registration, blobs, stats) live next to their
handlers. `server/internal/neotest` is the harness for writing more.
