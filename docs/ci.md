# CI and the container image

GitHub Actions runs checks and builds release packages for `thenets/mumble-neo`.
The container image follows passing CI through an external build. The Forgejo
workflows were retired after GitHub shipped the Android APK and native
packages. [GitHub `v0.1.3` release](https://github.com/thenets/mumble-neo/releases/tag/v0.1.3)

## GitHub Actions

| Workflow | Runs on | Jobs |
|---|---|---|
| `public-guard.yml` | every push and pull request | nothing private in the tree or the new commits |
| `ci.yaml` (`CI`) | push to `main` or a `v*` tag, pull requests, by hand | Go reference, web, protobuf, Rust image smoke on amd64 and arm64, Rust browser suites |
| `android.yml` | relevant pushes to `main` and pull requests, or by hand | debug APK, JVM unit tests, lint |
| `desktop-tauri.yml` | relevant pushes to `main` and pull requests, or by hand | Cargo tests and a debug build on Linux |
| `rust-core.yml` | relevant pushes to `main` and pull requests, or by hand | Rust tests, Go and Chromium interoperability, platform library builds |
| `android-release.yml` | new `v*` tags or dispatch from `main` | Android unit tests, release APK and its checksum |
| `native-release.yml` | new `v*` tags, dispatch from `main`, or packaging pull requests | native packages and a checksum manifest on release runs |

The file name `ci.yaml` and the workflow name `CI` are relied on outside this
repository. Keep both.

- **go** runs vet and race tests for `server/internal`, `server/cmd/mumble-neo` and `server/test` (the integration suite against the in-process Go server).
- **server-image** builds the actual Rust image on native Linux amd64 and arm64
  runners. The smoke test checks the executable, version, commit, embedded UI and
  notices, FFmpeg, TLS health, and persisted data across a restart.
- **web**: `npm ci`, type check, the vitest unit tests, production build,
  with Node 24 (the Dockerfile's `NODE_VERSION`).
- **proto**: `make proto-check` regenerates the Go and TypeScript code from
  `proto/neo/v1/neo.proto` and fails if it differs from what is committed;
  protoc 3.21.12 and protoc-gen-go v1.36.11 come from `scripts/tools/`
  (protoc's zip is checked against its SHA-256). Then `make notices-check`:
  the third-party notices must match the server's locked Rust crates and the
  web bundle's npm packages
  ([licensing.md](licensing.md)).
- **e2e-all**: `make server` builds Rust, then the suites of `make e2e-all` run through
  `scripts/gate.sh`, one at a time (`JOBS=1`) on loopback
  (`E2E_HOST=127.0.0.1`), split in two shards that run side by side: shard 1
  runs `relay`, `update`, `harness` and `server-status`, shard 2 every other
  suite in `E2E_ALL` (so a new suite runs there without editing the
  workflow) and `web/e2e.mjs`. Chromium is the one `web/package-lock.json`
  pins (`npx playwright install --with-deps chromium`,
  `~/.cache/ms-playwright` cached per version). On a failure the per-suite
  logs are kept as the run's artifact. A red e2e-all job fails the run
  ([below](#e2e-all-blocks-the-run)).
  `scripts/gate.sh` gives a failed suite in `GATE_RETRY` one retry alone.

### Which browser suites run

Every run of `CI` includes the suites of `make e2e-all` except two.

- `screenshare` and `camera` measure frame pacing and frame rates (30 fps
  sent, 8-10+ fps drawn). On a standard GitHub-hosted runner (no GPU, few
  cores) Chromium draws 1-4 fps and both fail every time, the retry alone
  included, so they do not run by default: start `CI` by hand with
  `video_suites` to try them (for example on a larger runner), and run them
  in the local gate.

The lab and fake-engine pages (`vista-lab`, `theme-ui`, … `classic-ui`),
`e2e-transfers`, `e2e-screenshare-net` and the native client test suites
run in the local gate (`make gate`);
`e2e-speaker` (a PulseAudio container) only by hand. The iPhone suites
(`ios-unit`, `ios-e2e`) need a Mac with Xcode's iOS platform, Go and
xcodegen, and pass with a SKIPPED line elsewhere.

### e2e-all blocks the run

The browser suites drive real Chromium audio (fake microphone, AudioWorklet,
WebCodecs) and WebTransport against a real server, and several assert on
timing (reconnect after a freeze, voice arriving within a window). On a shared
runner one of them can fail from load. The job still fails the run, because
the image is only built from a green run on `main`: re-run a failed job once,
and investigate a repeat failure.

### Running the browser suites side by side

Locally, `make gate` (scripts/gate.sh) runs the whole gate with `JOBS` (6)
suites at a time and `make e2e-all` runs the browser suites `E2E_JOBS` (6) at
a time: each suite already owns its server, port and data directory. On a
workstation with many cores the gate takes about 4 minutes at `JOBS=6`
against about 12 one after another; each suite in flight costs one to three
Chromium processes (300-500 MB each) and a few cores.

CI uses shards instead: a standard runner has 4 cores, too few for two
Chromium suites with timing checks side by side, so each shard runs one suite
at a time on its own runner. Each shard pays the Rust setup and `make server`
(about 1-2 minutes), so 2-3 shards is the useful range; the e2e-all job
builds the web client again (`make server`), which the web job's `web/dist`
could replace as an artifact.

### Android and Tauri checks

`android.yml` uses `make android-sdk`, `make android` and `make android-lint`.
It verifies the Gradle wrapper JAR against Gradle's SHA-256, and the wrapper
configuration pins the distribution checksum. `android/scripts/sdk.sh`
verifies the Temurin JDK 21 and Android command-line tools against their
published digests. It also provisions the pinned NDK and Rust Android
targets. The workflow builds the debug APK, checks the emulator scripts,
and uploads JVM unit test and lint reports. Run the [Android device
checks](android.md#verification-on-dedicated-emulators) on provisioned
emulators before a release.

`desktop-tauri.yml` installs the WebKitGTK development packages from apt and
uses the hosted runner's rustup, which checks component digests. It builds the
picker and the Linux debug app with `make desktop-tauri` and runs `cargo test
--locked`.

### Rust core checks

`rust-core.yml` runs when the Rust workspace or the covered protocol,
interop, packaging or gate inputs change on a pull request, on `main` or on
a `ci/**` branch. It can also be started by hand.

| Job | What it verifies |
|---|---|
| `linux` | `make rust-core` checks the locked workspace and C ABI. `make rust-interop` runs a Rust client and Chromium against the Rust server and the Go reference, covering admission, post-join behavior and encrypted voice. The job also verifies screen-share rejection and classic behavior, runs the Go integration suite against the Rust binary, round-trips `neo.db` and the ACME cache between the two implementations, stages the Linux x64 .NET library and checks both Android targets. |
| `native` | Stages the .NET shared library for Linux arm64, Windows x64 and arm64, and macOS x64 and arm64. The Windows x64 job loads the DLL and resolves the C ABI symbols. |
| `apple` | Builds the Rust XCFramework with the pinned watchOS nightly and Apple's SDKs, builds and tests the iOS and watchOS simulator apps, and checks a macOS trial disk image on pull requests. |

### Safe for forks

Pull-request workflows use GitHub-hosted runners, read-only repository access
where needed, and no signing secrets. Checkouts use
`persist-credentials: false`. Every third-party action reference uses a full
commit SHA. Native packaging pull requests build with ad hoc macOS signing
and keep their packages as workflow artifacts. The external image build
consumes CI results independently.

### Releases on GitHub

Release runs use new `v*` tags in `thenets/mumble-neo`. Start a manual release
from `main` in that repository. Both workflows validate the tag and require
its commit to be part of `main` before using signing material. The release
jobs check that the tag still resolves to the built commit before creating
or finding its GitHub release. Limit creation, updates and deletion of `v*`
tags to release maintainers. GitHub reads the tag's workflow definition on a
tag push.

Only the publishing jobs receive `contents: write`. They create missing
releases with `gh release create --verify-tag` and upload with
`.github/scripts/release-upload.sh`. A rerun uploads missing assets, skips
identical assets, and fails if a published asset has different bytes. The
public updater can serve those bytes under its signature. Use a new tag for a
rebuilt asset. [Release publishing](release.md#the-apk-from-the-github-release)

`android-release.yml` runs unit tests, builds `mumble-neo-<version>.apk`, and
attaches both [64-bit manifest names](release.md#the-apk-from-the-github-release) and the checksum file. The tag must match
`^v[0-9A-Za-z][0-9A-Za-z.+-]*$`. Tags with a hyphen create a prerelease.

- A dispatch with no `tag` builds the selected `main` commit and keeps a
  debug-signed APK as a workflow artifact. Set `tag` to build that release
  and upload missing assets.
- Tagged builds require the project signing key configured through
  `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
  `ANDROID_KEY_ALIAS` and optionally `ANDROID_KEY_PASSWORD`. The temporary
  keystore is deleted after the build. See [Android signing](android.md#signing).
- Concurrency groups serialize runs for the same workflow and tag. An
  in-progress release run can finish when another is queued.

### Native releases on GitHub

`native-release.yml` builds the native apps' packages, the files `make
release-build` writes to `*/dist` and `dist.toml` claims, and attaches them
to the tag's release:

| Job | Where | Builds |
|---|---|---|
| macos | `xcode-27` (Xcode 27; the Swift of Xcode 26 crashes compiling NeoUI in release) | `make macos-dist`: `MumbleNeo-<v>.dmg`, universal |
| winlibs, windows | `ubuntu-24.04`, then `windows-latest` | `dotnet/scripts/native.sh win-arm64 win-x64` (zig), then `windows/scripts/publish.ps1`: `MumbleNeo-<v>-win-x64.zip` and `-win-arm64.zip`, self-contained, unsigned |
| linux | `ubuntu-24.04` and `ubuntu-24.04-arm` | `native.sh linux-<rid>`, then `linux/packaging/appimage/build.sh` (its Debian 13 container under podman, the runner's own arch): `MumbleNeo-<v>-x86_64.AppImage` and `-aarch64.AppImage`, each with its matching `MumbleNeo-<v>-<arch>-sources.tar.xz` |
| release | `ubuntu-latest` | `SHA256SUMS-native.txt`, the release created if missing, the files uploaded through `release-upload.sh` |

- The tag must be `v1.2.3` exactly. The version is the tag without its `v`;
  the build number is `git rev-list --count` at the tag's commit (the
  Makefile's `RELEASE_BUILD`, the macOS app's `CFBundleVersion`).
- The dmg is signed with the Developer ID certificate
  (`MACOS_CERTIFICATE_P12`, the `.p12` in base64, and `MACOS_CERTIFICATE_PASSWORD`) and
  notarized and stapled with the App Store Connect API key
  (`APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`; `notarize.sh`
  takes it in place of a keychain profile). Without the certificate it is
  signed ad hoc, with a warning.
- A dispatch from `main` builds the given `tag` and keeps the files as
  workflow artifacts. Set `release: true` to attach them to the tag.
- For the Windows and Linux cross-builds CI verifies the Zig 0.15.2
  archive against the SHA-256 published for the runner architecture.
- The Flatpak bundles stay manual (`make linux-dist`).

## The container image

An external workflow builds the image from `main` and release tags after CI
passes. Pull it by its registry name.

```
dist.thenets.org/mumble-neo
```

`latest` follows `main`, and `1.2.3` is the release tag `v1.2.3`. The version and commit are baked into the binary:

```sh
docker run --rm dist.thenets.org/mumble-neo:1.2.3 -version
```

To build it yourself:

```sh
make image        # dist.thenets.org/mumble-neo:dev, this machine's arch
make image-test   # build and smoke-test the Rust image on this architecture
```

`IMAGE`, `VERSION` and `COMMIT` can be overridden, for example
`make image IMAGE=registry.example.com/me/mumble-neo VERSION=1.2.3`.


## Releasing

Create the release tag on a commit already on `main` and push it to the
GitHub origin.

```sh
git tag v1.2.3
git push origin v1.2.3
```

The Android and native workflows attach their packages to the GitHub release.
The external image build publishes `dist.thenets.org/mumble-neo:1.2.3` after
CI passes for the release commit. Publishing the app update feeds on
`dist.thenets.org` is a separate step. [Release publishing](release.md)

## When something fails

| Symptom | Cause |
|---|---|
| Release workflow skips a manual run | Select `main` in the `thenets/mumble-neo` repository when dispatching it. |
| The build commit must be on main | The tag points to a commit outside the history of `main`. Tag the merged commit. |
| The release tag no longer points to the build commit | The tag changed between checkout and the release job. Check the tag and build a new release if its contents changed. |
| The release checkout cannot find `refs/tags/…` | The dispatch named a tag that has yet to be pushed to GitHub. |
| `not a native release tag` | Native releases require a tag in the form `v1.2.3`. |
| A Go test in `test/integration/impair_test.go` fails on a loaded runner | These tests assert on timing through a lossy relay. Rerun once and investigate a repeat failure. |
