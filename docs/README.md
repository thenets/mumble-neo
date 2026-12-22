# mumble-neo documentation

mumble-neo is an independent project, not affiliated with or endorsed by the
Mumble project or its developers.

- **[Features](features.md)**: everything the server and the apps do.
- **[Deploying mumble-neo](deployment.md)**: the binary, the container,
  compose, why there is no reverse proxy in front, certificates, firewall
  (TCP **and** UDP), the first admin, backups.
- **[Configuration reference](configuration.md)**: every flag and its
  `MUMBLE_NEO_*` environment variable, with defaults.
- **[Architecture](architecture.md)**: how the server, the web client and the
  native apps fit together, and the layout of the repository.
- **[Development](development.md)**: building from source, running it, and
  every test target.
- **[Wire protocol](protocol.md)**: the WebTransport session, stream kinds,
  framing, handshake, sync, datagram layouts, close codes, blobs,
  `/api/v1/info` and permission bits. `proto/neo/v1/neo.proto` is the schema.
- **[End-to-end encrypted audio](e2ee.md)**: the threat model, keys,
  rekeying, frame encryption, and what the server can and cannot see.
- **[Classic Mumble clients](mumble-classic.md)**: stock Mumble clients on
  port 64738, what works, identity, Opus normalisation, and why their audio
  is not end-to-end encrypted.
- [The Tauri desktop app](desktop-tauri.md): a thin shell around the
  server's page in Tauri 2 (macOS first, in progress): its status, building,
  test mode.
- [The native macOS app](macos.md): SwiftUI over libneo (the Go
  protocol core as a C library, [libneo.md](libneo.md)), in progress:
  building, data, certificates, architecture, test mode, the VM suite.
- [The native iPhone app](ios.md): the Mac app's Swift package on iOS,
  simulator only so far and not distributed: building, the screens, the
  audio session, the camera, data, test mode and the simulator suite, what
  is not there yet.
- **[The Android app](android.md)** covers installation, account recovery,
  certificates, voice, chat, cameras, builds and testing. The
  [native Android plan](android-native-plan.md) tracks iPhone parity and
  the remaining checks before the single in-place release.
- [CI and the container image](ci.md): what the workflows run (on the
  maintainer's Forgejo mirror), publishing, releases, the desktop installers
  and the Android APK.
- [Licensing and third-party notices](licensing.md): how the notices each
  artefact ships are generated (`make notices`), what to do when adding a
  dependency or vendored file, and what the native packages still need.
- [Screenshots](screenshots.md): the demo scene and the capture scripts
  behind the pictures on the download page.
- [Examples](examples/): a compose file.
- Server internals: [`server/internal/state/README.md`](../server/internal/state/README.md)
  (the state actor's helper API for handler authors).
