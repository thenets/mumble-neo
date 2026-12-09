# CI and the container image

`.forgejo/workflows/ci.yaml` runs on Forgejo Actions at github.com. It
checks every push to `main`, and publishes a multi-arch image
(linux/amd64 and linux/arm64) to quay.io:

```
quay.io/dednets/mumble-neo
```

Two more workflows cover the desktop app ([desktop.md](desktop.md)):
`desktop.yaml` checks changes to `desktop/`, and `desktop-release.yaml`
attaches the installers to each `v*` release ([below](#the-desktop-app)).
Two cover the Android app ([android.md](android.md)): `android.yaml` checks
changes to `android/`, and `android-release.yaml` attaches the APK to each
`v*` release ([below](#the-android-app)).

## What runs when

No workflow runs on pull requests. The jobs run on a self-hosted runner that
reaches the host's Docker socket, so a pull request from a fork could run
code on that host; the project lands work by pushing to `main` and does not
use pull requests. Run a workflow on another ref by hand (`workflow_dispatch`)
when needed.

| Event | Jobs | Published tags |
|---|---|---|
| Push to `main` | web, go, proto, e2e; publish after web, go and proto | `latest`, short commit SHA |
| Tag `v1.2.3` | web, go, proto, e2e; publish after web, go and proto | `1.2.3`, short commit SHA |
| Push to `main` touching `desktop/` | desktop: build, smoke | none |
| Tag `v1.2.3` | desktop-release: linux, windows, macos-zip (or macos); release after linux and windows | installers on the `v1.2.3` release |
| Push to `main` touching `android/` | android: build (debug APK, unit tests, lint) | none |
| Tag `v1.2.3` | android-release: apk, then release | `mumble-neo-1.2.3.apk` and its `.sha256` on the `v1.2.3` release |

- **web**: `npm ci`, type check, the vitest unit tests, production build.
- **go**: `make image-test`, which runs `go vet ./...` and `go test -race
  ./...` inside the Dockerfile's `test` stage. That includes the integration
  suite in `server/test/integration`: the real server in-process, real QUIC on
  loopback and sqlite in temp dirs, so no external service is needed. It runs
  as an unprivileged user.
- **proto**: `make proto-check` in the Playwright image (Ubuntu noble) with
  Go, `protoc-gen-go` and noble's `protoc` 3.21.12 installed: regenerates the
  Go and TypeScript code from `proto/neo/v1/neo.proto` and fails if it differs
  from what is committed.
- **e2e**: `make server && make e2e-all` in
  `mcr.microsoft.com/playwright:v1.63.0-noble` (Chromium for playwright
  1.63.0, the version `web/package-lock.json` pins) with Go installed in the
  job: every browser suite except `e2e-speaker`, each against a fresh server
  on loopback (`E2E_HOST=127.0.0.1`). `e2e-speaker` needs a PulseAudio
  container and stays local.
- **publish**: runs only when web, go and proto pass. It logs in to quay.io, installs the
  arm64 binfmt handler, and runs `make publish`, which builds both
  architectures with buildx and pushes every tag. The web and Go stages run on
  the build platform and cross-compile; QEMU is only needed to assemble the
  arm64 image.

### Why e2e does not gate publish

The e2e job has `continue-on-error: true` and is not in publish's `needs`.
The browser suites drive real Chromium audio (fake microphone, AudioWorklet,
WebCodecs) and WebTransport against a real server, and several assert on
timing (reconnect after a freeze, voice arriving within a window). On a shared
runner those are more likely to fail from load than from a regression the go
job's integration suite and the web job's unit tests did not already catch, so
a flaky run should not hold back an image. A failure still shows as a red job
on the run: treat it like the timing-sensitive integration tests below, re-run
once, and investigate a repeat failure. Once the suites have a clean record on
the runner, add `e2e` to publish's `needs` and drop `continue-on-error`.

### Running the browser suites side by side

Locally, `make gate` (scripts/gate.sh) runs the whole gate with `JOBS` (6)
suites at a time and `make e2e-all` runs the browser suites `E2E_JOBS` (6) at
a time: each suite already owns its server, port and data directory. The e2e
job sets `E2E_JOBS=1`, because nothing here says how big the runner is. On a
dev box with 24 cores and 12 GB the gate takes about 4 minutes at `JOBS=6`
against about 12 one after another; each suite in flight costs one to three
Chromium processes (300-500 MB each) and a few cores.

To use that in CI:

- **One job, in parallel**: once the runner is known to have spare cores and
  4 GB or more of free memory, set `E2E_JOBS` to 3-4 (or run
  `JOBS=4 GATE_BUILD=0 scripts/gate.sh e2e labs`, which also covers the lab
  pages, which CI does not run today). relay and screenshare still run with no
  other browser suite beside them; screenshare and camera (`make e2e-camera`,
  which counts decoded frame rates in a grid of three 720p cameras) get one
  retry alone.
- **Shards**: a matrix of jobs, each running `scripts/gate.sh <suite...>` on
  its own share of `scripts/gate.sh --list`, so the shards run on separate
  runners. Each shard pays the Go download and `make server` (about 1-2
  minutes), so 2-3 shards is the useful range.
- The e2e job builds the web client again (`make server`); the web job's
  `web/dist` could be passed along as an artifact.

### Changes from the gateway era

- The `integration` job (a real `mumble-server` and libopus in the image) is
  gone: there is no murmur any more, and the Go integration suite runs inside
  the `go` job.
- The separate `image.yaml` workflow, which pushed
  `quay.io/dednets/mumble-neo` for amd64 and arm64, is merged
  into this one; the multi-arch build now goes to `thenets/mumble-neo`. A
  deployment that followed `internal/mumble-neo:latest` has to switch to
  `thenets/mumble-neo:latest`
  when its compose file is updated for the new server (8443/tcp + 8443/udp,
  no murmur; see [deployment.md](deployment.md)).

## The desktop app

Two workflows, separate from `ci.yaml`, so the image never waits on them.

**`desktop.yaml`** runs on pushes to `main` that touch
`desktop/` (or the workflow itself), and by hand:

- **build**: `make desktop` (npm ci, typecheck, compile) in the Playwright
  image.
- **smoke**: `make server`, `make desktop`, then `xvfb-run -a make
  desktop-test`: the Playwright Electron smoke test, the app against a real
  server on loopback. It has `continue-on-error: true` for the same reason as
  e2e: a real server and a real Electron window on a shared runner, with no
  record there yet. Drop it once the job has a clean record.

**`desktop-release.yaml`** runs on `v*` tags and by hand:

| Job | Where | Builds |
|---|---|---|
| linux | `electronuserland/builder` | AppImage, deb (x64) |
| windows | `electronuserland/builder:wine` | NSIS installer, zip (x64); electron-builder runs rcedit and NSIS through wine |
| macos-zip | `electronuserland/builder` | macOS zips (x64, arm64), unsigned, best effort (`continue-on-error`); skipped once there is a macOS runner |
| macos | a runner labelled `macos` | dmg and zip (x64, arm64); only when the repository variable `DESKTOP_MACOS_RUNNER` is `true` |
| release | `docker` | after linux and windows pass: writes `SHA256SUMS.txt`, creates the tag's release if it does not exist (a pre-release when the tag has a `-`), and uploads every file, replacing an asset of the same name |

Each build job stamps the tag's version into `desktop/package.json` (in the
checkout only), runs `make desktop-dist DESKTOP_TARGETS="…"` and hands the
installers from `desktop/dist/` to the release job as a workflow artifact
(`actions/upload-artifact@v3`: GitHub's v4 does not run on Forgejo). The
release job talks to the Forgejo API with the job's automatic token, or with
the `RELEASE_TOKEN` secret when that is set.

Started by hand without a tag, the workflow builds the selected branch and
keeps the installers as the run's artifacts, with no release. With the `tag`
input it builds that tag and attaches to its release as a tag push does,
which is how to redo a release whose upload failed.

macOS dmgs need hdiutil, which exists only on macOS, and nothing is signed
on any system ([desktop.md](desktop.md#installing) tells users how to open
unsigned apps). To build dmgs, register a Forgejo runner on a Mac with the
label `macos` and the host executor, with node, npm, git and make installed; then
set `DESKTOP_MACOS_RUNNER` to `true` under **Settings → Actions →
Variables**.

**`desktop-tauri.yaml`** checks the Tauri app ([desktop-tauri.md](desktop-tauri.md))
on pushes to `main` that touch `desktop-tauri/` or the picker
page it takes from `desktop/`: in the Playwright image it installs the
WebKitGTK 4.1 dev packages and Rust (rustup), then runs `make desktop-tauri`
(the picker page and a debug build) and `cargo test`. It packages nothing and
runs no smoke test yet.

## One-time setup

### 1. The registry: quay.io

The image goes to `quay.io/dednets/mumble-neo`, pushed by the robot
`a robot account`. Its credential is already in Forgejo as two **user-level**
secrets, so nothing is set per
repository:

| Secret | Value |
|---|---|
| `QUAY_USERNAME` | `a robot account` |
| `QUAY_PASSWORD` | the robot's token |

Nothing is set up per repository on quay either: `dednets` is an organization
in which the robot may create repositories, so the first push creates one. A
repository created that way is private until it is made public in quay's
settings.

### 2. The mirror: Harbor

Until 2026-12 the image lived at `quay.io/dednets/mumble-neo`,
and a deployment still pulls it from there, so the publish job pushes the same
tags to it after the quay push. It uses the Harbor robot in the user-level
secrets `REGISTRY_USERNAME` (the full name, `robot$example+…`) and
`REGISTRY_PASSWORD`. When nothing pulls from Harbor any more, delete
`MIRROR_IMAGE` and the two mirror steps from `ci.yaml`.

### 3. A runner

Every job asks for `runs-on: docker`. The runner's job image must carry node
and npm (the checkout action and the web job need them), git, make and the
Docker CLI with buildx, and the job must reach a Docker daemon. The proto and
e2e jobs set their own `container:` image and download Go from go.dev and
packages from Ubuntu's mirrors, so the runner needs outbound HTTPS. With
`forgejo-runner`, in its `config.yaml`:

```yaml
container:
  docker_host: automount   # mounts the host's docker socket into job containers
```

`docker run --privileged` (for the binfmt handler) goes to the host daemon
through that socket.

## Releasing

```sh
git tag v1.2.3
git push origin v1.2.3
```

CI publishes `quay.io/dednets/mumble-neo:1.2.3`, and
desktop-release attaches the desktop installers to the `v1.2.3` release
([above](#the-desktop-app)). The version and
commit are baked into the binary:

```sh
docker run --rm quay.io/dednets/mumble-neo:1.2.3 -version
```

## Building and pushing by hand

```sh
make image        # quay.io/dednets/mumble-neo:dev, this machine's arch
make image-test   # go vet + every Go test under -race, in the image toolchain
make publish      # buildx amd64+arm64, push every tag in TAGS (needs docker login
                  # and a buildx builder: docker buildx create --use)
```

`IMAGE`, `TAGS`, `VERSION` and `PLATFORMS` can be overridden, for example
`make publish TAGS="latest 1.2.3" PLATFORMS=linux/amd64`.

## When something fails

| Symptom | Cause |
|---|---|
| `unauthorized` at login or push | On quay: the robot `a robot account` lost its token or its place in the organization; a login that succeeds does not prove it may push. On the mirror: `REGISTRY_USERNAME` must be the robot's full name including `robot$`, with Push on `thenets`. |
| `Cannot connect to the Docker daemon` | The job container has no docker socket; see [the runner](#3-a-runner). |
| Jobs stay queued | No online runner carries the `docker` label. |
| `multiple platforms feature is currently not supported for docker driver` | `make publish` needs a buildx builder (`docker buildx create --use`); the workflow creates one. |
| desktop-release: `releases API answered 401` or `403` | The automatic token cannot write releases on this instance; create an access token with `write:repository` and store it as the `RELEASE_TOKEN` secret. |
| desktop-release: an upload fails with `413` | An installer is over the instance's attachment limit (`[attachment] MAX_SIZE` in Forgejo's `app.ini`). |
| desktop-release: macos stays queued | `DESKTOP_MACOS_RUNNER` is `true` but no online runner carries the `macos` label. |
| desktop smoke: Electron exits at start | The job container runs as root, where Chromium needs `--no-sandbox`; the smoke test has to pass it. |
| A test in `test/integration/impair_test.go` fails on a loaded runner | Those tests assert on timing through a lossy relay (≥ 85% of voice at 10% loss, idle timeout). Re-run before investigating; a repeat failure is real. |

## The Android app

Two workflows, separate from `ci.yaml` and from the desktop ones.

**`android.yaml`** runs on pushes to `main` that touch
`android/` (or the workflow itself), and by hand. One job, in the Playwright
image (for its node, which the actions need): `make android-sdk` (a Temurin
JDK 21 and the Android SDK, in user space), `make android` (debug APK and
the JVM unit tests) and `make android-lint`. The test and lint reports are
kept as the run's artifact. `actions/cache` keeps the toolchain and Gradle's
caches when the runner has a cache server.

**`android-release.yaml`** runs on `v*` tags and by hand:

| Job | Builds |
|---|---|
| apk | `make android-test`, then `make android-apk ANDROID_VERSION=<tag without v>`: the release APK (versionName from the tag, versionCode derived from it) and its `.sha256` |
| release | creates the tag's release if neither this nor `desktop-release.yaml` has yet (looking again if the create races the other), then uploads both files, replacing assets of the same name |

The APK is signed with the project's key when the repository secrets
`ANDROID_KEYSTORE_BASE64` (the keystore, base64-encoded),
`ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`
are set; without them, with the job's own debug key and a warning on the run
([android.md](android.md#signing)). Started by hand, it behaves as
`desktop-release.yaml` does: artifacts only, or the given `tag`'s release.

CI does not run the app: there is no emulator on the runners (nor KVM for
one). What runs is the build, the unit tests and lint.
