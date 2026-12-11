# CI and the container image

- **GitHub Actions** (`.github/workflows/`) runs the tests on every push to
  `main`, on every pull request (forks included) and by hand: the Go, web and
  protobuf checks, the browser suites, and the Android and Tauri checks
  when a change touches those apps ([below](#github-actions)), and builds
  the Android APK for every `v*` tag
  ([releases on GitHub](#releases-on-github)).
- **The container image**, `dist.thenets.org/mumble-neo`, is not built or
  pushed by anything in this repository. The image is built from `main` and
  from release tags after CI passes ([below](#the-container-image)).
- **`.forgejo/workflows/`** keeps the Forgejo release workflow for the
  Android APK, started on `v*` tags or by hand on a Forgejo runner, and the
  older per-app checks ([the Tauri desktop app](#the-tauri-desktop-app),
  [the Android app](#the-android-app)). The release workflow there stays
  until a tagged release has gone through its GitHub port.

## GitHub Actions

| Workflow | Runs on | Jobs |
|---|---|---|
| `public-guard.yml` | every push and pull request | nothing private in the tree or the new commits |
| `ci.yaml` (`CI`) | push to `main`, pull requests, by hand | go, web, proto, e2e-all (two shards) |
| `android.yml` | by hand only (`workflow_dispatch`) | debug APK, JVM unit tests, lint |
| `desktop-tauri.yml` | push to `main`, pull requests, when `desktop-tauri/` or the picker's logo in `design/icons/` changes | cargo test and a debug build on Linux |
| `android-release.yml` | `v*` tags, by hand; never pull requests | apk (unit tests, release APK), release ([below](#releases-on-github)) |

The file name `ci.yaml` and the workflow name `CI` are relied on outside this
repository: keep both. Every job runs on `ubuntu-latest`:

- **go**: `go vet ./...` and `go test -race -count=1 ./...` in `server/`
  (what `make image-test` runs in the Dockerfile's `test` stage), with Go
  from `actions/setup-go` at the version in `server/go.mod` and
  `GOTOOLCHAIN=local`. That includes the integration suite in
  `server/test/integration`: the real server in-process, real QUIC on
  loopback and sqlite in temp dirs, so no external service is needed.
- **web**: `npm ci`, type check, the vitest unit tests, production build,
  with Node 24 (the Dockerfile's `NODE_VERSION`).
- **proto**: `make proto-check` regenerates the Go and TypeScript code from
  `proto/neo/v1/neo.proto` and fails if it differs from what is committed;
  protoc 3.21.12 and protoc-gen-go v1.36.11 come from `scripts/tools/`
  (protoc's zip is checked against its SHA-256). Then `make notices-check`:
  the third-party notices in `licenses/` must match the Go modules compiled
  into the server and the web bundle's npm packages
  ([licensing.md](licensing.md)).
- **e2e-all**: `make server`, then the suites of `make e2e-all` through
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
- **android**: `make android-sdk` (Temurin JDK 21 and the SDK packages,
  digest-checked, cached), `make android`, `make android-lint`; reports kept
  as an artifact. The runner image's own JDK and SDK are not used.
- **desktop-tauri**: the WebKitGTK dev packages from apt and Rust stable
  through the runner's own rustup (which checks each component's SHA-256);
  no installer script is downloaded.

On a standard runner the CI run takes about 6 minutes: the go job (the race
detector over every package) and each e2e-all shard take 5-6 minutes, web
and proto under a minute.

### Which browser suites run

Every push and pull request gets every suite of `make e2e-all` except two:

- `screenshare` and `camera` measure frame pacing and frame rates (30 fps
  sent, 8-10+ fps drawn). On a standard GitHub-hosted runner (no GPU, few
  cores) Chromium draws 1-4 fps and both fail every time, the retry alone
  included, so they do not run by default: start `CI` by hand with
  `video_suites` to try them (for example on a larger runner), and run them
  in the local gate.

The lab and fake-engine pages (`vista-lab`, `theme-ui`, … `classic-ui`),
`e2e-transfers`, `e2e-screenshare-net` and the native clients (macOS,
iPhone, Windows, Linux, .NET) run only in the local gate (`make gate`);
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
at a time on its own runner. Each shard pays the Go setup and `make server`
(about 1-2 minutes), so 2-3 shards is the useful range; the e2e-all job
builds the web client again (`make server`), which the web job's `web/dist`
could replace as an artifact.

### Safe for forks

Every workflow has `permissions: contents: read`, uses no secrets and no
`pull_request_target`, checks out without keeping the token
(`persist-credentials: false`) and uses actions from GitHub's own `actions/`
organization, by major version in `ci.yaml`. A newer push to a pull request
cancels the run it supersedes (runs on `main` always finish), and every job
has a `timeout-minutes`. The release workflow never runs on pull requests;
its `release` job alone gets `contents: write`, and its (optional) secrets
are read only by the step that needs them, in `android-release.yml`'s apk
job.

### Releases on GitHub

`android-release.yml` runs on every pushed `v*` tag and by hand
(`workflow_dispatch`), never on pull requests. It is a port of the Forgejo
workflow of the same name ([the Android app](#the-android-app)), which
stays in `.forgejo/workflows/` until a tagged release has gone through this
one.

| Workflow | Job | Where | Builds |
|---|---|---|---|
| `android-release.yml` | apk | `ubuntu-latest` | `make android-test`, then `make android-apk ANDROID_VERSION=<tag without v>`, and the APK's `.sha256` |
| `android-release.yml` | release | `ubuntu-latest` | creates or finds the tag's release, uploads the APK and its `.sha256` |

- The apk job first checks the tag against
  `^v[0-9A-Za-z][0-9A-Za-z.+-]*$`, and hands its files to `release` as a
  workflow artifact.
- A `release` job creates the tag's release with `gh release create
  --verify-tag` when it does not exist (a pre-release when the tag has a
  `-`; when another run created it meanwhile, it looks again),
  then uploads through `.github/scripts/release-upload.sh`, which **never
  replaces a published asset**: a re-run uploads what is missing, skips a
  file whose asset has the same sha256, and fails, keeping the published
  one, on a file whose asset differs. dist.thenets.org may list the
  published bytes under its signature and redirect to them
  ([release.md](release.md#the-apk-from-the-github-release)), so a rebuilt
  file is a new tag. It uses the job's `GITHUB_TOKEN`; no `RELEASE_TOKEN` is
  needed.
- The APK is signed with the project's key when the Actions secrets
  `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`
  and `ANDROID_KEY_PASSWORD` are set (the keystore is written to
  `$RUNNER_TEMP` and deleted at the end of the job); without them, with the
  job's own debug key and a warning ([android.md](android.md#signing)).
- Started by hand without a tag, the workflow builds the selected ref and
  keeps its files as the run's artifacts, with no release. With the `tag`
  input it builds that tag and attaches to its release as a tag push does,
  which is how to redo a release whose upload failed.
- Runs for the same tag queue one after another; none is cancelled.

### Native releases on GitHub

`native-release.yml` builds the native apps' packages, the files `make
release-build` writes to `*/dist` and `dist.toml` claims, and attaches them
to the tag's release:

| Job | Where | Builds |
|---|---|---|
| macos | `xcode-27` (Xcode 27; the Swift of Xcode 26 crashes compiling NeoUI in release) | `make macos-dist`: `MumbleNeo-<v>.dmg`, universal |
| winlibs, windows | `ubuntu-24.04`, then `windows-latest` | `dotnet/scripts/native.sh win-arm64 win-x64` (zig), then `windows/scripts/publish.ps1`: `MumbleNeo-<v>-win-x64.zip` and `-win-arm64.zip`, self-contained, unsigned |
| linux | `ubuntu-24.04` and `ubuntu-24.04-arm` | `native.sh linux-<rid>`, then `linux/packaging/appimage/build.sh` (its Debian 13 container under podman, the runner's own arch): `MumbleNeo-<v>-x86_64.AppImage` and `-aarch64.AppImage` |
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
- Started by hand, it builds the given `tag` and keeps the files as workflow
  artifacts; `release: true` attaches them as a tag push does.
- Pull requests that touch the workflow or the packaging scripts build
  everything unsigned: no secret reaches them, and there is no release job.
- The Flatpak bundles stay manual (`make linux-dist`).

## The container image

The image is built from `main` and from release tags after CI passes, and is
pulled as:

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
make image-test   # go vet + every Go test under -race, in the image toolchain
```

`IMAGE`, `VERSION` and `COMMIT` can be overridden, for example
`make image IMAGE=registry.example.com/me/mumble-neo VERSION=1.2.3`.


## The Tauri desktop app

The Forgejo workflow in `.forgejo/workflows/`; on GitHub,
`desktop-tauri.yml` runs the same checks ([above](#github-actions)).

**`desktop-tauri.yaml`** checks the Tauri app ([desktop-tauri.md](desktop-tauri.md))
on pushes to `main` that touch `desktop-tauri/` or the picker's
logo in `design/icons/app-icons/`: in the Playwright image it installs the
WebKitGTK 4.1 dev packages and Rust (rustup), then runs `make desktop-tauri`
(the picker page and a debug build) and `cargo test`. It packages nothing and
runs no smoke test yet.

## Setting up CI on a Forgejo instance

What the workflows in `.forgejo/workflows/` expect, for whoever runs them.
No workflow there runs on pull requests: the jobs reach the host's Docker
socket, so they must never run code from a pull request nobody has reviewed.

### A runner

Every job asks for `runs-on: docker`. The
runner's job image must carry node and npm (the checkout action needs them),
git, make and the Docker CLI, and the job must reach a Docker daemon. Most
jobs set their own `container:` image and download toolchains and packages,
so the runner needs outbound HTTPS. With `forgejo-runner`, in its
`config.yaml`:

```yaml
container:
  docker_host: automount   # mounts the host's docker socket into job containers
```

## Releasing

```sh
git tag v1.2.3
git push origin v1.2.3
```

The image `dist.thenets.org/mumble-neo:1.2.3` follows once CI passes on the
tag ([the container image](#the-container-image)); android-release attaches
the APK to the `v1.2.3` release, on GitHub ([releases on
GitHub](#releases-on-github)) and, while it is kept, on Forgejo ([the
Android app](#the-android-app)). The native apps on
dist.thenets.org are released separately ([release.md](release.md)).

## When something fails

| Symptom | Cause |
|---|---|
| Forgejo: `Cannot connect to the Docker daemon` | The job container has no docker socket; see [the runner](#a-runner). |
| Forgejo: jobs stay queued | No online runner carries the `docker` label. |
| android-release.yml: `not a release tag` | The tag does not match `^v[0-9A-Za-z][0-9A-Za-z.+-]*$`; tag again as `v1.2.3` or `v1.2.3-rc.1`. |
| android-release.yml: the checkout cannot find `refs/tags/…` | A dispatch named a `tag` that is not pushed; push it first. |
| Forgejo android-release: `releases API answered 401` or `403` | The automatic token cannot write releases on this instance; create an access token with `write:repository` and store it as the `RELEASE_TOKEN` secret. |
| Forgejo android-release: an upload fails with `413` | A file is over the instance's attachment limit (`[attachment] MAX_SIZE` in Forgejo's `app.ini`). |
| go: a test in `test/integration/impair_test.go` fails on a loaded runner | Those tests assert on timing through a lossy relay (≥ 85% of voice at 10% loss, idle timeout). Re-run before investigating; a repeat failure is real. |

## The Android app

Two Forgejo workflows; on GitHub,
`android.yml` runs the checks when started by hand ([above](#github-actions)).

**`android.yaml`** runs on pushes to `main` that touch
`android/` (or the workflow itself), and by hand. One job, in the Playwright
image (for its node, which the actions need): `make android-sdk` (a Temurin
JDK 21 and the Android SDK, in user space), `make android` (debug APK and
the JVM unit tests) and `make android-lint`. The test and lint reports are
kept as the run's artifact. `actions/cache` keeps the toolchain and Gradle's
caches when the runner has a cache server.

**`android-release.yaml`** runs on `v*` tags and by hand (on GitHub,
`android-release.yml` is its port: [releases on
GitHub](#releases-on-github)):

| Job | Builds |
|---|---|
| apk | `make android-test`, then `make android-apk ANDROID_VERSION=<tag without v>`: the release APK (versionName from the tag, versionCode derived from it) and its `.sha256` |
| release | creates the tag's release if it does not exist yet (looking again if the create races another run), then uploads both files, replacing assets of the same name |

The APK is signed with the project's key when the repository secrets
`ANDROID_KEYSTORE_BASE64` (the keystore, base64-encoded),
`ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`
are set; without them, with the job's own debug key and a warning on the run
([android.md](android.md#signing)). Started by hand without a tag it keeps
the APK as the run's artifact; with the `tag` input it builds that tag and
attaches to its release.

CI does not run the app: there is no emulator on the runners (nor KVM for
one). What runs is the build, the unit tests and lint.
