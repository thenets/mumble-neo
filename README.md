# mumble-neo

An independent, Mumble-inspired voice chat: low-latency group voice in a
tree of channels, with Mumble's permission model and admin tools, served by
one Go binary. It is used from a web page, from native apps for macOS,
Windows and Linux (and an iPhone app in progress), or from an Android app
and a desktop shell that run the server's page.

mumble-neo is an independent project, not affiliated with or endorsed by the
Mumble project or its developers.

mumble-neo has **its own protocol, not Mumble's**. It keeps Mumble's feature
set, semantics and permission numbers, and nothing of its wire protocol: its
clients cannot connect to a Mumble server, and the server cannot connect to
one. Stock Mumble clients (1.3 to 1.5) can join a mumble-neo server through a
gateway built into the server, on by default on port 64738, with a few
features missing and with their audio decrypted by the server rather than
end-to-end encrypted ([docs/mumble-classic.md](docs/mumble-classic.md)).

Status: **in development** on the `main` branch. Builds of the apps are at
<https://dist.thenets.org/mumble-neo/>, and the apps check it for updates.

## How it works

```
browser (web client)                            mumble-neo (one Go binary, :8443)
  React UI ── main thread                         TCP  HTTPS: the web page, /healthz, /api/v1/info
  AudioContext + worklets ◄─ MessagePort ─►       UDP  HTTP/3 + WebTransport at /neo/v1
  engine worker                                        control stream (protobuf)
    WebTransport session ════════ QUIC ═════════►      voice datagrams (Opus)
    (fallback: WebSocket ──── TCP ─► /neo/v1/ws)       blob streams (avatars, comments, attachments)
    WebCodecs Opus encoder / decoders
                                                   state actor ─► voice router (lock-free hot path)
                                                   SQLite in <data-dir>/neo.db
```

- **One transport.** Everything rides one QUIC connection per browser, opened
  with WebTransport: a control stream (length-delimited protobuf), voice as
  QUIC datagrams (with a stream fallback), and short-lived streams for blobs.
  No WebRTC, no TURN.
- **A relay when UDP cannot get through.** If QUIC cannot reach the server
  (UDP blocked, a TCP-only reverse proxy, a browser without WebTransport),
  the client carries the same session over one WebSocket on the page's own
  HTTPS origin (`/neo/v1/ws`), which passes through any HTTPS proxy. QUIC is
  always tried first; the relay is a fallback, not a second protocol.
- **One server.** The Go server owns all state: channels, users, ACLs, groups,
  registrations, bans, blobs. A single actor goroutine applies every change
  and publishes an immutable routing snapshot; the voice path forwards Opus
  payloads from it without locks or decoding.
- **The web page is the reference client.** Opus is encoded and decoded
  with WebCodecs in a worker; playback runs in an AudioWorklet with an
  adaptive jitter buffer and packet loss concealment. The desktop shell and
  the Android app load that same page from the server. The native apps speak
  the same protocol through libneo, the server's Go stack built as a C
  library ([docs/libneo.md](docs/libneo.md)).
- **Identity is a key pair.** Each browser keeps a non-extractable ECDSA P-256
  key (WebCrypto, IndexedDB) and signs the handshake with it. There are no
  accounts or passwords to create; registering binds a name to the key, and a
  link code adds another device's key to the same account.

The wire contract is [docs/protocol.md](docs/protocol.md), with the schema in
[`proto/neo/v1/neo.proto`](proto/neo/v1/neo.proto).

## Features

- Channels in a tree; permanent and temporary channels; channel links;
  descriptions; user limits; drag-and-drop moves.
- Voice: voice activity or push-to-talk, per-user volume and local mute,
  priority speaker, whisper to users, shout to channels (with links and
  subchannels), listening to other channels, loopback test, positional audio
  (through the page's JavaScript API).
- Text chat to a channel, a channel tree or a person, with a Markdown subset
  and attachments.
- Video: screen sharing (with its audio) and camera video, both at once if
  you like, VP9 in WebCodecs over the same QUIC connection. Each sender
  adapts its bitrate, frame rate and size to its uplink and sends two layers;
  the server picks a layer and frame rate per viewer. Cameras of your channel
  show in a grid above the chat, each received at the size its tile needs;
  a quality preset caps what you send and what you receive
  ([protocol](docs/protocol.md#12-camera-video)).
- Mute, deafen and suppress (self and by an admin); kick and ban (by
  identity or address, with expiry); registration, registered-only servers,
  server password.
- Mumble's ACL model: per-channel ACLs and groups with inheritance, the same
  permission bits, `#token` and `$fingerprint` groups.
- Comments and avatars, user statistics, plugin data between clients.
- Automatic reconnection with state re-applied; a clear message instead of a
  join screen in browsers that cannot run it.
- Opening the page again joins the last server by itself when it took no
  password or the password is remembered (not after Disconnect, until the
  next join by hand).
- The web client updates itself: a page left open across a server upgrade
  reloads into the new build and joins the same channel again
  ([deployment](docs/deployment.md#updating)).
- A desktop app (Linux, macOS, Windows) with global push-to-talk, a tray
  icon with connection and mute status, an unread badge and a screen-share
  picker ([below](#desktop-app)).
- An Android app that keeps voice going with the screen off, with the same
  server picker and certificate pinning ([below](#android-app)).
- Native apps for macOS, Windows and Linux ([below](#native-macos-app)),
  and a native iPhone app on the Mac app's code, in progress and not yet
  distributed ([below](#native-iphone-app)).
- Stock Mumble clients can join through the built-in gateway
  ([docs/mumble-classic.md](docs/mumble-classic.md)).

## Quick start

Requirements: Go 1.27, Node 24 (npm), `make`, `curl`. On the machine that
will run the server:

```sh
make dev
```

This builds the web client and the server (`server/bin/mumble-neo`), starts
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

### UDP is the fast path

The session, voice included, is HTTP/3 over **UDP**. When UDP cannot reach
the server the client falls back to the WebSocket relay over the same TCP
port the page came from: it works, but voice then rides TCP, where one lost
packet delays everything behind it. Open the port for both protocols.

### Certificates

- **Development** (no TLS flags): the HTTPS page uses a self-signed
  certificate kept in `<data-dir>/tls` (accept it once). The QUIC listener
  uses a separate short-lived certificate (ECDSA, valid 13 days, rotated
  daily, never more than the browsers' 14-day limit). `/api/v1/info`
  publishes its SHA-256 hashes, and the client passes them as
  `serverCertificateHashes`, so WebTransport trusts it without another
  prompt.
- **Production**: `-tls-cert`/`-tls-key` (reloaded on SIGHUP or file change)
  or `-acme-domains voice.example.com` (Let's Encrypt, built in). Both
  listeners use it.

mumble-neo terminates TLS itself on TCP and UDP, so it does not go behind a
reverse proxy: give it its own port or host.
[docs/deployment.md](docs/deployment.md) covers the container, compose, ACME,
the firewall and backups; [docs/configuration.md](docs/configuration.md) lists
every flag (each also a `MUMBLE_NEO_*` environment variable).

### Browser support

WebTransport with datagrams, WebCodecs Opus and AudioWorklet: current Chrome,
Edge and other Chromium browsers, and Firefox. Safari is best effort. A
browser without WebTransport gets an explanation instead of the join screen;
one that cannot encode Opus can still join and listen.

## Desktop app

`desktop/` is an Electron app for Linux (AppImage, deb), Windows (installer,
zip) and macOS (dmg, zip; Intel and Apple silicon). It does not bundle the
web client: it asks for a server (`host:port`, remembered, the last one
reopened; `mumble-neo://host:port` links), then loads `https://<server>/`, so
the server keeps serving and updating the UI and each server's identity key
stays in the app's storage. A self-signed certificate is trusted on first
use: the app shows its SHA-256 fingerprint, pins it, and refuses the server
if it changes. On top of the page it adds global push-to-talk (hold to talk;
toggle only on Wayland, which lets no program see another's keys), a tray icon with
connection and mute status, an unread badge, a screen-share picker and
Switch server in its menus.

CI's tag workflow (`.github/workflows/desktop-release.yml`) builds unsigned
installers for a `v*` release and attaches them to its GitHub release, but no release has been tagged yet: the downloads on
<https://dist.thenets.org/mumble-neo/> are the native apps below. To build
from the tree:

```sh
make desktop-run DESKTOP_SERVER=192.168.1.10:8443   # run it against a server
make desktop-dist                                   # installers for this system, in desktop/dist/
```

[docs/desktop.md](docs/desktop.md) covers installing (Gatekeeper and
SmartScreen warnings), certificates and resetting a pin, push-to-talk
permissions, where data lives, building and releasing.
`desktop-tauri/` is the same shell in Tauri (macOS first, a 4 MB app; in
progress): [docs/desktop-tauri.md](docs/desktop-tauri.md).

## Native macOS app

`macos/` is **Mumble Neo for Mac**, a native SwiftUI client (macOS 15 and
later) rather than a web view: it speaks the protocol itself through the
server's Go stack built as a C library (libneo), with its own audio
pipeline (Opus, echo cancellation, the gate), and talks to web users over
end-to-end encrypted voice on QUIC or the relay. It is in progress
(milestone 1: channels, chat, voice, TOFU certificates, reconnects).

```sh
make macos       # build "macos/build/Mumble Neo.app"
make macos-test  # unit tests on the host
```

[docs/macos.md](docs/macos.md) covers building, where data lives,
certificates, the architecture, its test mode and the VM suite.

## Native iPhone app

`ios/` is **Mumble Neo for iPhone** (iOS 18 and later, iPhone only): an
xcodegen project over the Mac app's Swift package, with its own screens,
voice dock and audio session, and the same libneo, voice pipeline, camera
video and test mode. It runs on the iOS simulator; it has not been run on a
device yet and is not distributed (an iPhone app cannot be sideloaded from
the download site).

```sh
make ios       # build for the simulator (needs Xcode's iOS platform, Go and xcodegen)
make ios-run   # build, then launch it in the mumble-neo-ios simulator
make ios-test  # the package's tests and the app's own, on the simulator
make ios-e2e   # the end-to-end suite on two simulators
```

[docs/ios.md](docs/ios.md) covers building, the screens, audio, the camera,
where data lives, the architecture, test mode and what is not there yet.

## Native Windows app

`windows/` is **Mumble Neo for Windows**, a native WinUI 3 client (C# on
.NET 9, Windows 11, ARM64 and x64) with the Mac app's feature set: the same
libneo protocol stack (as `libneo.dll`), its own audio pipeline over WASAPI
with the system's echo cancellation, global push-to-talk, toasts, a tray
icon and a taskbar badge. Most of it (Neo.Core, Neo.Audio, Neo.Native,
Neo.Live) is portable and tested on the Mac host; the app is built and its
end-to-end suite runs in a Windows 11 ARM64 VM (`mumble-neo-win`, UTM) that
`windows/vm/` creates unattended.

```sh
make dotnet-test    # portable unit tests on the host (dotnet 9, zig)
make windows        # build the app in the VM (windows/vm/)
```

[docs/windows.md](docs/windows.md) covers the layout, the VM, test mode and
the VM suite.

## Native Linux app

`linux/` is **Mumble Neo for Linux**, a native GTK 4 + libadwaita client in
C# (Gir.Core), a port of the Windows app on the same portable .NET projects
(`dotnet/`) and libneo. It is packaged as an AppImage (which updates itself)
and a Flatpak, for x86_64 and aarch64, and is built and tested in a Fedora
ARM64 VM (`mumble-neo-linux`, Tart) that `linux/vm/` creates.

```sh
make linux          # build the app in the VM (linux/vm/)
make linux-dist     # AppImages and Flatpak bundles in linux/dist/
```

[docs/linux.md](docs/linux.md) covers the VM, audio, the app, packaging and
updates.

## Android app

`android/` is a native Kotlin app (Android 10 and later): the same design as
the desktop app, a server picker and then the server's own page in a
WebView, with trust on first use for a self-signed certificate. While you
are connected it runs a foreground service with an ongoing notification
(server, muted / deafened / talking, unread count), so voice keeps working
with the screen off or another app in front. Global push-to-talk and screen
sharing are not available on Android.

The APK is published on <https://dist.thenets.org/mumble-neo/>, with the
native apps, and updates itself from there. To build it (`make android-sdk`
installs a JDK and the Android SDK under `~/.local/share`):

```sh
make android        # debug APK + unit tests
make android-apk    # release APK in android/dist/
```

[docs/android.md](docs/android.md) covers installing (sideloading),
certificates, background voice, what the WebView can and cannot do, building,
signing and releasing.

## Testing

| Target | What it runs |
|---|---|
| `make test` | `go vet`, the Go unit tests, the web typecheck and vitest |
| `make test-race` | every Go test under the race detector, integration included |
| `make integration` / `integration-race` | the Go integration suite: the real server in-process (the same `app.Run` the binary runs, QUIC on loopback, sqlite in a temp dir) against Go WebTransport clients that sign like a browser |
| `make web-test` | web typecheck + vitest |
| `make image-test` | `go vet` + `go test -race ./...` inside the Dockerfile's toolchain (what CI runs) |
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
| `make desktop-test` | the desktop app (Electron, under xvfb) against a real server: smoke test |
| `make desktop-tauri-test` | the Tauri desktop app: `cargo test`, then its smoke test against a real server (the gate skips it without Rust) |
| `make macos-test` | the native macOS app's unit tests (Swift, on the host: no Keychain, no devices); `make macos-e2e` is its end-to-end suite, run only in the `mumble-neo-mac` test VM (`MACOS_GATE=1`) |
| `make ios-test` | the native iPhone app's tests on the iOS simulator: the shared Swift package's platform-neutral targets, then the app's own (the gate skips it without Xcode's iOS platform, Go and xcodegen) |
| `make ios-e2e` | the iPhone app's end-to-end suite on two iOS simulators against a real server and web clients, the Mac suite's steps (skipped like `ios-test`) |
| `make dotnet-test` | the native .NET clients' portable unit tests on the host (.NET 9, `dotnet/`: Neo.Core, Neo.Audio, Neo.Native and Neo.Live against a real server, Neo.Shell; alias `windows-test`); `make windows-e2e` is its end-to-end suite, the app in the `mumble-neo-win` VM against a host server and web client (`WINDOWS_GATE=1`) |
| `make android-test` | the Android app's JVM unit tests: certificate pins, addresses and deep links, origin checks, the bridge's arguments, the notification and its reconnect grace (needs `make android-sdk`; the gate skips it without the SDK) |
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

## Layout

```
proto/neo/v1/neo.proto        the wire schema (make proto regenerates Go and TS; committed)
proto/mumble/                 Mumble's own protos, for the classic client gateway
server/                       Go module github.com/thenets/mumble-neo/server
  cmd/mumble-neo/             flags and environment -> internal/app
  internal/app/               Run: certificates, HTTPS + HTTP/3 listeners, the backend
  internal/transport/         HTTP/3 + WebTransport server, Origin check, stream demux
  internal/session/           per-connection handshake, control/voice/blob streams
  internal/state/             the state actor: every command handler
  internal/voice/             immutable routing snapshot and the datagram router
  internal/acl/               permission engine (a port of murmur's ACL/group rules)
  internal/mumble/            the gateway for stock Mumble clients (wire format, OCB2, bridge)
  cmd/libneo/                 the protocol stack as a C library, for the native apps
  internal/store/             Store interface, sqlite and in-memory implementations
  internal/certs/             dev, rotating QUIC, file and ACME certificates
  internal/web/               the embedded SPA, /healthz, /api/v1/info
  internal/{wire,identity,model,config,pb,opus,ratelimit}/
  internal/{neoclient,neotest,netimpair,voiceprobe}/   test client, harness, impairment relay, probe frames
  test/integration/           the Go integration suite
  web/dist/                   the web build embedded by go:embed (filled by make server)
web/                          the web client (Vite, React, TypeScript)
  src/net/                    framing, datagrams, WebTransport session, identity, blobs
  src/audio/                  capture/playback worklets, jitter buffer, gate, codecs
  src/engine/                 the worker that wires net + audio
  src/state/ src/components/  UI state and React components
  integration/                browser end-to-end suites
desktop/                      the desktop app (Electron shell around the server's page; electron-builder)
desktop-tauri/                the same shell in Tauri 2 (Rust, the system web view; macOS first)
macos/                        the native macOS app (SwiftUI, Swift audio, libneo: server/cmd/libneo)
ios/                          the native iPhone app (an xcodegen project over macos/'s Swift package)
dotnet/                       the .NET projects the Windows and Linux apps share (core, audio, video, native bindings, updates)
windows/                      the native Windows app (WinUI 3, C# on .NET 9, WASAPI, libneo.dll); windows/vm/ its test VM
linux/                        the native Linux app (GTK 4 + libadwaita, C#); linux/vm/ its test VM
android/                      the Android app (Kotlin, the server's page in a WebView)
design/                       design system and prototypes
docs/                         deployment, configuration, protocol, CI, the apps, releases
scripts/dev-restart.sh        what make dev runs
```

## Contributing

Issues and pull requests are welcome: [CONTRIBUTING.md](CONTRIBUTING.md) says
how to build, which checks to run and where features land first. Report
security problems privately, as [SECURITY.md](SECURITY.md) describes.

## Acknowledgements

The feature set, the permission bits and the ACL/group semantics come from
[Mumble](https://github.com/mumble-voip/mumble) (BSD-3-Clause);
`server/internal/acl` is a port of murmur's `ACL.cpp` and `Group.cpp`, and
`server/internal/mumble/cryptstate` (the classic clients' UDP encryption) a
port of `CryptStateOCB2.cpp` and its tests (`TestCrypt.cpp`). Those files
keep The Mumble Developers' copyright notice; Mumble's licence is in
[proto/mumble/LICENSE](proto/mumble/LICENSE).

## License

BSD-3-Clause. See [LICENSE](LICENSE).
