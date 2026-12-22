# <img width="48" align="absmiddle" src="design/icons/icon.png" alt=""> Mumble Neo

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/shots/ios/hero-still.png">
  <img align="right" width="320" src="docs/shots/ios/hero.webp" alt="Mumble Neo on an iPhone: people talking in the Game night channel, then its chat">
</picture>

<!-- The badges stay first: they cannot wrap, so on a phone the text starts below the animation, not squeezed beside it. -->
[![Release](https://img.shields.io/github/v/release/thenets/mumble-neo)](https://github.com/thenets/mumble-neo/releases/latest)
[![CI](https://github.com/thenets/mumble-neo/actions/workflows/ci.yaml/badge.svg?branch=main)](https://github.com/thenets/mumble-neo/actions/workflows/ci.yaml)
[![License](https://img.shields.io/github/license/thenets/mumble-neo)](LICENSE)

Low-latency voice chat for small groups, on a server you run yourself.
People on any of these talk together:

<p>
  <a href="docs/macos.md"><img height="22" align="absmiddle" src="docs/shots/platforms/macos.svg" alt="">&nbsp;&nbsp;<b>macOS</b></a>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;
  <a href="docs/windows.md"><img height="22" align="absmiddle" src="docs/shots/platforms/windows.svg" alt="">&nbsp;&nbsp;<b>Windows</b></a>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;
  <a href="docs/linux.md"><img height="22" align="absmiddle" src="docs/shots/platforms/linux.svg" alt="">&nbsp;&nbsp;<b>Linux</b></a><br><br>
  <a href="docs/ios.md"><img height="22" align="absmiddle" src="docs/shots/platforms/iphone.svg" alt="">&nbsp;&nbsp;<b>iPhone</b></a>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;
  <a href="docs/android.md"><img height="22" align="absmiddle" src="docs/shots/platforms/android.svg" alt="">&nbsp;&nbsp;<b>Android</b></a>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;
  <a href="docs/deployment.md#browser-support"><img height="22" align="absmiddle" src="docs/shots/platforms/web.svg" alt="">&nbsp;&nbsp;<b>Web</b></a>
</p>

**[Download](https://dist.thenets.org/mumble-neo/) · [Run a server](#run-a-server) · [Documentation](docs/README.md) · [Contributing](CONTRIBUTING.md)**

- **Fast voice.** Opus over QUIC, with an automatic fallback when UDP is
  blocked.
- **Private.** Voice between Mumble Neo apps is end-to-end encrypted.
- **No accounts.** Pick a name and join. Each device holds its own key.
- **Cameras and screen sharing.** See your channel in a grid; share a
  screen, with its sound, from the browser.
- **Real permissions.** Channel trees, groups and per-channel access rules,
  modelled on Mumble.
- **One small server.** A single program or container, with the web app
  built in.

[See every feature](docs/features.md)

<br clear="both">

## Get the app

| App | Works on | Get it | Guide |
|---|---|---|---|
| <img height="16" src="docs/shots/platforms/web.svg" alt=""> **Web** | Current Chrome, Edge or Firefox | Open your server's address | [Browsers](docs/deployment.md#browser-support) |
| <img height="16" src="docs/shots/platforms/macos.svg" alt=""> **macOS** | macOS 15 or later | [Download](https://dist.thenets.org/mumble-neo/) | [macOS](docs/macos.md) |
| <img height="16" src="docs/shots/platforms/windows.svg" alt=""> **Windows** | Windows 11, x64 and ARM64 | [Download](https://dist.thenets.org/mumble-neo/) | [Windows](docs/windows.md) |
| <img height="16" src="docs/shots/platforms/linux.svg" alt=""> **Linux** | AppImage or Flatpak, x86_64 and aarch64 | [Download](https://dist.thenets.org/mumble-neo/) | [Linux](docs/linux.md) |
| <img height="16" src="docs/shots/platforms/android.svg" alt=""> **Android** | Android 10 or later | [Download the beta](https://dist.thenets.org/mumble-neo/) | [Android](docs/android.md) |
| <img height="16" src="docs/shots/platforms/iphone.svg" alt=""> **iPhone** | iOS 18 or later | In development: build from source | [iPhone](docs/ios.md) |

<p align="center">
  <img width="32%" src="docs/shots/macos/chat.png" alt="The macOS app showing a channel's chat">
  <img width="32%" src="docs/shots/windows/chat.png" alt="The Windows app showing a channel's chat">
  <img width="32%" src="docs/shots/linux/chat.png" alt="The Linux app showing a channel's chat">
  <br>
  <sub>macOS, Windows and Linux</sub>
</p>

## Run a server

```sh
docker run -d --name mumble-neo \
  -p 8443:8443/tcp -p 8443:8443/udp \
  -v mumble-neo:/data \
  dist.thenets.org/mumble-neo:latest
```

Open `https://<your server>:8443`, accept the certificate, pick a name and
join. Keep port 8443 open for both TCP and UDP: voice is fastest over UDP.

To become the admin, paste the token from `docker logs mumble-neo` on the
join screen. For a real domain and certificate, follow the
[deployment guide](docs/deployment.md).

## Documentation

- [Deployment](docs/deployment.md): certificates, firewall, updates, backups
- [Configuration](docs/configuration.md): every flag and environment variable
- [Architecture](docs/architecture.md): how the server, web app and native
  apps fit together
- [Encryption](docs/e2ee.md): what the server can and cannot see
- [Development](docs/development.md): building from source and running the tests

## Contributing

Issues and pull requests are welcome. Start with
[CONTRIBUTING.md](CONTRIBUTING.md), and report security problems privately, as
[SECURITY.md](SECURITY.md) describes.

## Relationship to Mumble

Mumble Neo is an independent project, not affiliated with or endorsed by the
Mumble project or its developers. It has its own protocol, so its apps cannot
connect to a Mumble server. Stock Mumble clients (1.3 to 1.5) can join a
Mumble Neo server through a [built-in gateway](docs/mumble-classic.md), with a
few features missing and without end-to-end encryption.

The feature set, the permission bits and the ACL/group semantics come from
[Mumble](https://github.com/mumble-voip/mumble) (BSD-3-Clause);
`server/internal/acl` is a port of murmur's `ACL.cpp` and `Group.cpp`, and
`server/internal/mumble/cryptstate` (the classic clients' UDP encryption) a
port of `CryptStateOCB2.cpp` and its tests (`TestCrypt.cpp`). Those files
keep The Mumble Developers' copyright notice; Mumble's licence is in
[proto/mumble/LICENSE](proto/mumble/LICENSE).

## License

BSD-3-Clause. See [LICENSE](LICENSE).
