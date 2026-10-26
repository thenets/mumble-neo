# CI and the container image

`.forgejo/workflows/ci.yaml` runs on Forgejo Actions at github.com. It
checks every pull request and push, and publishes a multi-arch image
(linux/amd64 and linux/arm64) to Harbor:

```
quay.io/dednets/mumble-neo
```

## What runs when

| Event | Jobs | Published tags |
|---|---|---|
| Any pull request | web, go, proto, e2e | none |
| Push to `main` | web, go, proto, e2e; publish after web, go and proto | `latest`, short commit SHA |
| Tag `v1.2.3` | web, go, proto, e2e; publish after web, go and proto | `1.2.3`, short commit SHA |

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
- **publish**: runs only when web, go and proto pass. It logs in to Harbor, installs the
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
  other browser suite beside them, and screenshare gets one retry.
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
  deployment that followed `internal/mumble-neo:latest` (a deployment's
  a deployment) has to switch to `thenets/mumble-neo:latest`
  when its compose file is updated for the new server (8443/tcp + 8443/udp,
  no murmur; see [deployment.md](deployment.md)).

## One-time setup

### 1. A Harbor robot account

In Harbor (registry.example.com), open the `thenets` project → **Robot
Accounts** → **New Robot Account**, with **Push** and **Pull** on repositories.
Copy its name (it looks like `robot$example+ci`) and its secret. The project is
public, so pulling needs no account.

### 2. Repository secrets in Forgejo

In the repository on github.com: **Settings → Actions → Secrets**:

| Secret | Value |
|---|---|
| `REGISTRY_USERNAME` | the robot account's full name, `robot$example+…` |
| `REGISTRY_PASSWORD` | its secret |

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

CI publishes `quay.io/dednets/mumble-neo:1.2.3`. The version and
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
| `unauthorized` at login or push | `REGISTRY_USERNAME` must be the robot's full name including `robot$`; check the robot has Push on `thenets`. |
| `Cannot connect to the Docker daemon` | The job container has no docker socket; see [the runner](#3-a-runner). |
| Jobs stay queued | No online runner carries the `docker` label. |
| `multiple platforms feature is currently not supported for docker driver` | `make publish` needs a buildx builder (`docker buildx create --use`); the workflow creates one. |
| A test in `test/integration/impair_test.go` fails on a loaded runner | Those tests assert on timing through a lossy relay (≥ 85% of voice at 10% loss, idle timeout). Re-run before investigating; a repeat failure is real. |
