# CI and the container image

CI runs in two places while it moves to GitHub:

- **GitHub Actions** (`.github/workflows/`) runs the build-and-test jobs on
  every push to `main`, on every pull request (forks included) and by hand:
  the Go, web and protobuf checks, the browser suites, and the Android,
  desktop and Tauri checks when a change touches those apps
  ([below](#github-actions)).
- **The maintainer's Forgejo runner** (`.forgejo/workflows/`) runs the same
  checks on pushes to `main`, and is still the only place that runs the jobs
  that need secrets: the container image publish, the desktop installers and
  the signed Android APK on `v*` tags. Those move to GitHub in a later step;
  until then the rest of this page, from [What runs when](#what-runs-when)
  on, describes the Forgejo workflows.

## GitHub Actions

| Workflow | Runs on | Jobs |
|---|---|---|
| `public-guard.yml` | every push and pull request | nothing private in the tree or the new commits |
| `ci.yml` | push to `main`, pull requests, by hand | go, web, proto, e2e (two shards) |
| `android.yml` | the same, when `android/` changes | debug APK, JVM unit tests, lint |
| `desktop.yml` | the same, when `desktop/` changes | build (typecheck, compile), smoke (Electron under xvfb, real server) |
| `desktop-tauri.yml` | the same, when `desktop-tauri/` or the picker page in `desktop/` changes | cargo test and a debug build on Linux |

Each job does what its Forgejo counterpart does, with the same tool versions,
on `ubuntu-latest`:

- **go**: `go vet ./...` and `go test -race -count=1 ./...` in `server/`
  (what `make image-test` runs in the Dockerfile's `test` stage), with Go
  from `actions/setup-go` at the version in `server/go.mod` and
  `GOTOOLCHAIN=local`.
- **web**: `npm ci`, type check, vitest, production build, with Node 24 (the
  Dockerfile's `NODE_VERSION`).
- **proto**: `make proto-check`; protoc 3.21.12 and protoc-gen-go v1.36.11
  come from `scripts/tools/` (protoc's zip is checked against its SHA-256).
- **e2e**: `make server`, then the suites of `make e2e-all` through
  `scripts/gate.sh`, one at a time (`JOBS=1`) on loopback
  (`E2E_HOST=127.0.0.1`), split in two shards that run side by side.
  Chromium is the one `web/package-lock.json` pins (`npx playwright install
  --with-deps chromium`, `~/.cache/ms-playwright` cached per version). On a
  failure the per-suite logs are kept as the run's artifact. Like the
  Forgejo job it is `continue-on-error`: a red e2e job does not fail the run.
  `scripts/gate.sh` gives a failed suite in `GATE_RETRY` one retry alone.
  Which suites run on which event: [below](#pull-requests-and-main).
- **android**: `make android-sdk` (Temurin JDK 21 and the SDK packages,
  digest-checked, cached), `make android`, `make android-lint`; reports kept
  as an artifact. The runner image's own JDK and SDK are not used.
- **desktop smoke**: `xvfb-run -a make desktop-test` with
  `DESKTOP_NO_SANDBOX=1`, since Ubuntu (24.04 on) does not let an
  unprivileged process create the user namespaces Chromium's sandbox needs.
  It also installs the Chromium of the playwright `desktop/package-lock.json`
  pins, for its camera case (the Forgejo job's image carries one).
  `continue-on-error`, as on Forgejo.
- **desktop-tauri**: the WebKitGTK dev packages from apt and Rust stable
  through the runner's own rustup (which checks each component's SHA-256);
  no installer script is downloaded.

### Pull requests and `main`

Every pull request gets go, web, proto and the browser suites of `make
e2e-all`, minus three:

- `relay` starts a Caddy container, which changes the host's network under
  every browser on it; it runs on pushes to `main` and by hand.
- `screenshare` and `camera` measure frame pacing and frame rates (30 fps
  sent, 8-10+ fps drawn). On a standard GitHub-hosted runner (no GPU, few
  cores) Chromium draws 1-4 fps and both fail every time, the retry alone
  included, so they do not run by default: start `ci` by hand with
  `video_suites` to try them (for example on a larger runner), and run them
  in the local gate. The Forgejo e2e job still runs them.

The lab and fake-engine pages (`vista-lab`, `theme-ui`, … `classic-ui`),
`e2e-transfers`, `e2e-screenshare-net` and the native clients (macOS,
Windows, Linux, .NET) run only in the local gate (`make gate`), as before;
`e2e-speaker` (a PulseAudio container) only by hand.

### Safe for forks

Every workflow has `permissions: contents: read`, uses no secrets and no
`pull_request_target`, checks out without keeping the token
(`persist-credentials: false`) and pins each action by commit SHA (the
version in a comment). A newer push to the same branch or pull request
cancels the run it supersedes, and every job has a `timeout-minutes`.

### What the release step will need

Porting the remaining Forgejo jobs needs repository secrets, so they must run
only on pushes to `main` and tags, never on `pull_request`:

- the image publish: the `PUSH_IMAGE` variable and `REGISTRY_USERNAME` /
  `REGISTRY_PASSWORD`, plus buildx and QEMU;
- desktop installers: none for the build, `contents: write` for the release
  upload (GitHub's own token instead of `RELEASE_TOKEN`); dmgs can use a
  `macos-latest` runner;
- the Android APK: `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
  `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`.

## What runs when

The Forgejo workflows. `ci.yaml` checks every push to `main`, and publishes a multi-arch image
(linux/amd64 and linux/arm64), pulled as:

```
dist.thenets.org/mumble-neo
```

That name only answers pulls: `dist.thenets.org` is a read-only proxy in front
of the registry that actually stores the image, so the storage can move
without the name changing. CI pushes to that registry, named by the
repository variable `PUSH_IMAGE` ([below](#registry-credentials)).

Two more workflows cover the desktop app ([desktop.md](desktop.md)):
`desktop.yaml` checks changes to `desktop/`, and `desktop-release.yaml`
attaches the installers to each `v*` release ([below](#the-desktop-app)).
Two cover the Android app ([android.md](android.md)): `android.yaml` checks
changes to `android/`, and `android-release.yaml` attaches the APK to each
`v*` release ([below](#the-android-app)).

No Forgejo workflow runs on pull requests. The jobs run on a self-hosted
runner that reaches the host's Docker socket, so they must never run code
from a pull request nobody has reviewed. Pull requests are checked on GitHub
([above](#github-actions)), then merged into `main`, whose push runs the
workflows on the mirror. Run a workflow on another
ref by hand (`workflow_dispatch`) when needed.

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
  from what is committed. Then `make notices-check`: the third-party notices
  in `licenses/` must match the Go modules compiled into the server and the
  web bundle's npm packages ([licensing.md](licensing.md)).
- **e2e**: `make server && make e2e-all` in
  `mcr.microsoft.com/playwright:v1.63.0-noble` (Chromium for playwright
  1.63.0, the version `web/package-lock.json` pins) with Go installed in the
  job: every browser suite except `e2e-speaker`, each against a fresh server
  on loopback (`E2E_HOST=127.0.0.1`). `e2e-speaker` needs a PulseAudio
  container and stays local.
- **publish**: runs only when web, go and proto pass. It logs in to the `PUSH_IMAGE` registry, installs the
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
workstation with many cores the gate takes about 4 minutes at `JOBS=6`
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
- The separate `image.yaml` workflow is merged into this one. A deployment
  of the gateway-era image switches to `dist.thenets.org/mumble-neo:latest`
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
unsigned apps). To build dmgs, register a runner on a Mac with the
label `macos` and the host executor, with node, npm, git and make installed; then
set `DESKTOP_MACOS_RUNNER` to `true` under **Settings → Actions →
Variables**.

**`desktop-tauri.yaml`** checks the Tauri app ([desktop-tauri.md](desktop-tauri.md))
on pushes to `main` that touch `desktop-tauri/` or the picker
page it takes from `desktop/`: in the Playwright image it installs the
WebKitGTK 4.1 dev packages and Rust (rustup), then runs `make desktop-tauri`
(the picker page and a debug build) and `cargo test`. It packages nothing and
runs no smoke test yet.

## Setting up CI on a Forgejo instance

What the workflows expect, for whoever runs them (a fork on another Forgejo,
or the maintainer's mirror).

### Registry credentials

The publish job pushes to the repository named by a repository variable, and
logs in to its registry (the part before the first `/`) with two secrets, the
name and token of an account that may push there:

| Name | Kind | Value |
|---|---|---|
| `PUSH_IMAGE` | variable | `registry/project/name`, the repository behind `dist.thenets.org/mumble-neo` |
| `REGISTRY_USERNAME` | secret | the account's name (a robot account) |
| `REGISTRY_PASSWORD` | secret | its token |

Without `PUSH_IMAGE` the publish job fails. A fork sets it to its own
repository; `IMAGE` in `ci.yaml` (the public name) is only printed.

### A runner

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
through that socket, which is why no workflow runs on pull requests.

## Releasing

```sh
git tag v1.2.3
git push origin v1.2.3
```

CI publishes `dist.thenets.org/mumble-neo:1.2.3`, and
desktop-release attaches the desktop installers to the `v1.2.3` release
([above](#the-desktop-app)). The version and
commit are baked into the binary:

```sh
docker run --rm dist.thenets.org/mumble-neo:1.2.3 -version
```

## Building and pushing by hand

```sh
make image        # dist.thenets.org/mumble-neo:dev, this machine's arch
make image-test   # go vet + every Go test under -race, in the image toolchain
make publish PUSH_IMAGE=registry.example.com/project/mumble-neo
                  # buildx amd64+arm64, push every tag in TAGS (needs docker login
                  # and a buildx builder: docker buildx create --use)
```

`make publish` has no default target repository: `dist.thenets.org` refuses
pushes, so `PUSH_IMAGE` is required. `IMAGE`, `TAGS`, `VERSION` and
`PLATFORMS` can be overridden, for example
`make publish PUSH_IMAGE=... TAGS="latest 1.2.3" PLATFORMS=linux/amd64`.

## When something fails

| Symptom | Cause |
|---|---|
| `unauthorized` at login or push | The robot account lost its token or its write permission on the repository; a login that succeeds does not prove it may push. For a Harbor robot, `REGISTRY_USERNAME` is the full name including `robot$`. |
| `Cannot connect to the Docker daemon` | The job container has no docker socket; see [the runner](#a-runner). |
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
