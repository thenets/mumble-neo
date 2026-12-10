# Licensing and third-party notices

mumble-neo is BSD-3-Clause ([LICENSE](../LICENSE)). The binaries it ships
also contain other people's code, and most of those licences (MIT, BSD,
ISC, Apache-2.0, OFL) require their notice to travel with the binary. This
page says how those notices are made, where they ship, and what to do when
you add a dependency or a vendored file.

## How the notices are made

`make notices` runs `scripts/notices.mjs`, which writes one plain-text
notices file per artefact into `licenses/`, from what the build actually
compiles in:

| Part | Taken from |
|---|---|
| Go modules | `go list -deps` over the artefact's packages (for the server, `./cmd/mumble-neo`) on every platform the manifest names; each module's `LICENSE*`, `COPYING*`, `NOTICE*`, `PATENTS*` and `AUTHORS*` from the module cache. Modules in the graph that are never compiled in are left out. |
| Go standard library | `licenses/texts/go-LICENSE` and `go-PATENTS`, upstream's files (GOROOT does not always hold them). The generator fails if the local toolchain's copy differs. |
| npm packages | the production entries of the lockfile (`web/package-lock.json`, everything not marked `dev`), with their licence files from `node_modules`. |
| Vendored code and data | the hand-maintained list in `licenses/THIRD_PARTY.json` (`components`): name, version, source URL, licence, the licence files and where the component lives. |
| Rust crates in `df_bg.wasm` | `web/vendor/deepfilter/CRATES-LICENSES.txt`, which `scripts/build-deepfilter-wasm.sh` writes from that build's `cargo tree` (wasm32, `--features wasm`, normal dependencies) and the crates' own licence files; `--licences-only` rewrites just this file. It needs docker, and the work directory must be one docker can mount (on macOS with Colima, a `TMPDIR` under your home). |
| The project | `LICENSE`, first. |

The output is sorted and carries no timestamp or local path, so running it
twice gives the same bytes, and a diff of `licenses/` shows exactly which
component or licence changed. Licence texts are copied verbatim.

Two checks keep it honest:

- **Staleness.** `make notices-check` (the `notices` gate suite; CI's proto
  job) fails when `make notices` would change the committed files. `make
  test-changed` selects it when the manifest, `licenses/`, a vendored
  directory, `LICENSE`, a Go file of the server binary, `go.mod` or the
  lockfile changes. It needs `web/node_modules` and the Go module cache: `go
  list` downloads a missing module, as a build would, and nothing else
  touches the network.
- **The bundle.** `web/build/notices.ts` fails the Vite build when the
  bundle (page or workers) contains an npm package the notices do not list,
  for example a devDependency that app code imports.

The generator also fails on a licence outside `allowed_licences`, on one it
cannot recognise, on a package with no licence file, and on a directory under
`web/vendor/` that no component lists.

## Where they ship

| Artefact | Notices | Where |
|---|---|---|
| Server binary and the web client it embeds | `licenses/server/THIRD_PARTY_NOTICES.txt` | served at `/THIRD_PARTY_NOTICES.txt` by every server (Vite emits it into `web/dist`), linked from **Server info** in the web client |
| Container image | the same file, and `LICENSE` | `/usr/share/doc/mumble-neo/` |
| Container image's ffmpeg | `COPYING.LGPLv2.1`, `LICENSE.md`, `SOURCE`, `copyright.libvpx`, `copyright.glibc` | `/usr/share/doc/ffmpeg/`, written by the Dockerfile's `ffmpeg` stage from the same values it builds with |

The ffmpeg notes are generated during the image build rather than tracked:
the version, checksum and configure flags live in the Dockerfile, and the
Debian package versions of libvpx and glibc (linked in statically) are only
known inside the build stage.

## Adding a dependency or a vendored file

- **A Go module or an npm package.** Add it as usual, then `make notices`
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

## What the other artefacts still need

The manifest is built so each package can add an artefact (an `artefacts`
entry with its own `output`, `go` packages and components) and copy its
file into its package. Still to do, from the licence audit:

- **libneo** (the Go core of the macOS, iPhone, Windows and Linux apps): an
  artefact over `./cmd/libneo` with `"cgo": true`.
- **Electron desktop app**: notices for `uiohook-napi` and `node-gyp-build`;
  libuiohook is LGPL-3.0-or-later and statically inside `uiohook-napi.node`,
  so ship its notice, the GPL-3.0 and LGPL-3.0 texts and its source (stop
  excluding `libuiohook/`, `src/` and `binding.gyp` in
  `electron-builder.yml`, or attach the npm tarball to each release), under
  `extraResources`.
- **Windows app**: the Windows App SDK's `license.txt` and `NOTICE.txt`
  (Microsoft's terms, passed on to users), WebView2's licence, the .NET
  runtime's `LICENSE.TXT` and `THIRD-PARTY-NOTICES.TXT`, the NuGet packages,
  libopus, libvpx (`LICENSE`, `PATENTS`) and libneo's modules; and drop the
  unused AI/ML DLLs.
- **Linux AppImage and Flatpak**: the same .NET, NuGet, libopus, libvpx and
  libneo notices, plus for the AppImage a `usr/share/doc/SOURCES.txt` of the
  Debian source packages it bundles (and those sources, or a written offer),
  the Adwaita icon theme's copyright file, and the AppImage runtime (libfuse,
  LGPL-2.1). The Flatpak puts its file in
  `/app/share/licenses/org.thenets.MumbleNeo/`.
- **Android app**: a licence report of the release classpath (AndroidX,
  Kotlin, BouncyCastle) in the APK's assets, opened from the app, for
  example with the `com.jaredsburrows.license` Gradle plugin.
- **macOS app**: `Contents/Resources/Credits.rtf` (AppKit's About panel
  shows it) with Sparkle's `LICENSE` and its external licences, libopus,
  libvpx and libneo's modules.
- **iPhone app**, before it is distributed: a notices file in the app
  bundle, shown from Settings, with libopus (COpus), libvpx (`LICENSE`,
  `PATENTS`), libneo's Go modules and swift-protobuf. No Sparkle: the app
  does not link it.
- **Tauri app**, before its first release: `cargo about` over the three
  targets, including the MPL-2.0 crates' source location.
- **The container image's ffmpeg source**: `SOURCE` points at ffmpeg.org
  and the Debian archive; the LGPL expects the source to be offered from the
  same place as the binary, so attach `ffmpeg-<version>.tar.xz` (and the
  Debian sources of libvpx and glibc) to each release, or add a written
  offer.
