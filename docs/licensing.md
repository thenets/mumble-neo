# Licensing and third-party notices

mumble-neo is BSD-3-Clause ([LICENSE](../LICENSE)). The binaries it ships
also contain other people's code, and most of those licences (MIT, BSD,
ISC, Apache-2.0, OFL) require their notice to travel with the binary. This
page says how those notices are made, where they ship, and what to do when
you add a dependency or a vendored file.

## How the notices are made

`make notices` regenerates the notices of every shipped artefact: the
production server's two files in `licenses/server/` (from the locked
`neo-server` dependency trees and the web bundle's npm lockfile and vendored
assets), and, through `make notices-native`, the native clients' files:
`licenses/native/THIRD_PARTY_NOTICES.txt` (the vendored libopus and libvpx),
`licenses/apple/SWIFT_NOTICES.txt`, `licenses/apple/SPARKLE_NOTICES.txt` and
the Rust libneo crate report `licenses/core/RUST_NOTICES.txt`. The native
targets need no npm install.

Every native client (macOS, iPhone, Apple Watch, Windows, Linux) runs the
Rust libneo (`core/neo-ffi`), so its crates come from `core/Cargo.lock`. No
shipped artefact compiles Go: the Go server and `server/cmd/libneo` stay in
the repository as a reference only, and `scripts/notices.mjs` refuses a `go`
input in the manifest.

| Part | Taken from |
|---|---|
| Rust server | `scripts/rust-notices.py server` collects normal dependencies from `core/Cargo.lock` for the supported targets, crate and standard-library licence texts, and the upstream licence for libopus bundled by `opusic-sys`. |
| npm packages | the production entries of the lockfile (`web/package-lock.json`, everything not marked `dev`), with their licence files from `node_modules`. |
| Vendored code and data | the hand-maintained list in `licenses/THIRD_PARTY.json` (`components`): name, version, source URL, licence, the licence files and where the component lives. |
| Rust crates in `df_bg.wasm` | `web/vendor/deepfilter/CRATES-LICENSES.txt`, which `scripts/build-deepfilter-wasm.sh` writes from that build's `cargo tree` (wasm32, `--features wasm`, normal dependencies) and the crates' own licence files; `--licences-only` rewrites just this file. It needs docker, and the work directory must be one docker can mount (on macOS with Colima, a `TMPDIR` under your home). |
| The project | `LICENSE`, first. |

The output is sorted and carries no timestamp or local path, so running it
twice gives the same bytes, and a diff of `licenses/` shows exactly which
component or licence changed. Licence texts are copied verbatim.

Cargo reports come from the locked runtime dependency trees of the server,
Rust client core and Tauri. Run `python3 scripts/rust-notices.py core` and
`python3 scripts/rust-notices.py desktop-tauri` when the corresponding Cargo
dependencies change. Add `--check` to either command to regenerate its
report in memory and compare it with the tracked copy. The reports list
crate versions and upstream source locations, including for the MPL crates,
with identical licence texts grouped together. The packaging steps copy
the tracked reports and do not need a local Cargo cache.

Android generates its report from the resolved runtime artifacts of each
APK variant, reading embedded licence texts and notices. `licenses/android/`
contains versioned fallbacks for packages whose artifacts omit them.
The asset also includes the Rust dependency report and the Opus,
RNNoise and libvpx license and patent notices.
The .NET publish target uses the release's `MumbleNeo.deps.json` and its
NuGet restore to collect legal files from the runtime pack and packages.
`licenses/dotnet/` supplies versioned fallbacks for packages whose NuGet
archives omit them. Windows App SDK terms and notices come directly from the
restored SDK packages, including WebView2.

Two checks keep it honest:

- **Staleness.** `make notices-check` (the `notices` gate suite; CI's proto
  job) fails when `make notices` would change the committed files, and when
  a component's licence file, version (`version_from`) or claimed path does
  not match the tree. `make notices-native-check` runs just the native part. `make
  test-changed` selects it when the manifest, `licenses/`, a vendored
  directory, `LICENSE`, or a dependency lockfile changes. The check needs
  `web/node_modules` and the locked Cargo dependency metadata. Cargo may fetch
  missing crates to read their licences.
- **The bundle.** `web/build/notices.ts` fails the Vite build when the
  bundle (page or workers) contains an npm package the notices do not list,
  for example a devDependency that app code imports.

The generator also fails on a licence outside `allowed_licences`, on one it
cannot recognise, on a package with no licence file, and on a directory under
`web/vendor/` that no component lists.

## Where they ship

| Artefact | Notices | Where |
|---|---|---|
| Server binary and the web client it embeds | `licenses/server/THIRD_PARTY_NOTICES.txt` and `licenses/server/RUST_NOTICES.txt` | Vite emits both together at `/THIRD_PARTY_NOTICES.txt`, linked from **Server info** in the web client |
| Container image | both reports and `LICENSE` | `/usr/share/doc/mumble-neo/` |
| Container image's FFmpeg | `COPYING.LGPLv2.1`, `LICENSE.md`, `SOURCE`, `copyright.libvpx`, `copyright.glibc` and matching source archive | `/usr/share/doc/ffmpeg/`, generated by the same build stages that produce the shipped executable |
| Windows ZIP | `THIRD_PARTY_NOTICES.txt`, `NATIVE_NOTICES.txt`, `RUST_NOTICES.txt`, the Microsoft, .NET runtime and NuGet texts | `licenses/` next to `MumbleNeo.exe` |
| Linux AppImage | native, Rust libneo, .NET runtime and NuGet notices, Debian copyright files, AppImage runtime notices and `SOURCES.txt` | `usr/share/doc/` inside the AppImage |
| Linux Flatpak | native, Rust libneo, .NET runtime and NuGet notices | `/app/share/licenses/org.thenets.MumbleNeo/` |
| macOS DMG | `THIRD_PARTY_NOTICES.txt` and `Credits.rtf` covering the native libraries, SwiftProtobuf, Sparkle and the Rust libneo crates | `Contents/Resources/` in the app, shown in the standard About panel |
| iPhone and Apple Watch | native, SwiftProtobuf and Rust crate notices | app bundle, with a **Third-party notices** entry in iPhone Settings |
| Android APK | `THIRD_PARTY_NOTICES.txt` | APK asset, opened as **Third-party notices** in Settings |
| Tauri desktop package | `THIRD_PARTY_NOTICES.txt` | app resources, covering the locked Cargo graph across macOS, Windows and Linux |

An AppImage build creates a sibling
`MumbleNeo-<version>-<arch>-sources.tar.xz` for release distribution. It
contains the exact Debian source packages for the bundled libraries and
data, including Adwaita, along with the pinned AppImage runtime build
recipe and its libfuse and squashfuse sources. Keep the sibling archive
with each AppImage.

The FFmpeg source archive includes the verified original tarball, the
exact Debian libvpx and glibc source packages, and the build configuration
from the image. It can also be exported from the Dockerfile using
`docker buildx build --target ffmpeg-sources --output type=local,dest=dist .`.

## Adding a dependency or a vendored file

- **A Rust server crate or an npm package.** Add it as usual, then `make notices`
  and commit `licenses/` with the change. An npm package the client imports
  goes in `dependencies`, not `devDependencies`, or the build refuses it.
- **A package without a licence file, or with one the generator cannot
  name.** Read its licence, put upstream's text in `licenses/texts/` (named
  with the version), and add an entry to `overrides` in
  `licenses/THIRD_PARTY.json` with the version, the SPDX licence and the
  files. Overrides are pinned to a version: an upgrade fails until someone
  looks again.
- **Vendored code, data, fonts or a prebuilt binary.** Keep upstream's
  licence file next to it, add a `components` entry (name, exact version or
  commit, source URL, licence, `files`, `paths`, `ships_in`, and `where` it
  ends up), then `make notices`. Never paraphrase a licence or write a
  copyright line yourself; copy upstream's file.
- **Code ported from another project.** Keep its copyright notice in the
  file header and list the project as a component (Mumble's entry shows
  how).
- **A licence outside `allowed_licences`** (LGPL, GPL, MPL, anything
  unusual) needs a decision before it ships: what the licence asks of a
  binary distribution (source offer, relinking, file-level notices) and how
  this project meets it. Add it to the list only then.

The audit recorded three gaps in upstream information. The original
DeepFilterNet WASM lockfile is incomplete, the Mumble protocol files
record a fetch date rather than a commit, and some upstream Cargo crates
omit their licence files. The corresponding notice entries record the
available versions, source locations and licence texts.
