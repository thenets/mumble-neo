# CI and the container image

`.forgejo/workflows/ci.yaml` runs on Forgejo Actions at github.com and
publishes the image to Harbor:

```
quay.io/dednets/mumble-neo
```

## What runs when

| Event | Jobs | Published tags |
|---|---|---|
| Any pull request | web, go, integration | none |
| Push to `main` | web, go, integration, then publish | `latest`, short commit SHA |
| Tag `v1.2.3` | web, go, integration, then publish | `1.2.3`, short commit SHA |

- **web**: `npm ci`, type check, production build.
- **go**: `make image-test`, which runs `go vet` and the unit tests inside the
  Dockerfile's Go toolchain.
- **integration**: `make image-integration`, the end-to-end Go suite against a
  real `mumble-server` 1.5 and libopus inside the image (about 5 minutes).
- **publish**: runs only when the other three pass. It logs in to Harbor and
  runs `make publish`.

This image is amd64 only. arm64 needs an arm64 runner and a multi-arch
manifest.

A second workflow, `.forgejo/workflows/image.yaml`, runs on every push to
`main` on a runner labelled `docker`. It runs the Dockerfile's `test` stage and
pushes `quay.io/dednets/mumble-neo` for amd64 and arm64 (the Go
toolchain cross-compiles; QEMU only assembles the arm64 image), tagged `latest`
and `<date>-<sha>`. That is the image a deployment pulls
(a deployment on w2, following `:latest`).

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

The jobs ask for `runs-on: [self-hosted, linux, x64]` and run inside
`catthehacker/ubuntu:act-latest` (Node, npm, make, git and the Docker CLI with
buildx, but no Go; Go runs inside the Dockerfile stages). The jobs build images,
so the job container must reach a Docker daemon. With `forgejo-runner`, in its
`config.yaml`:

```yaml
container:
  docker_host: automount   # mounts the host's docker socket into job containers
```

or mount `/var/run/docker.sock` through the runner's container options. The
runner must be amd64 and carry the three labels.

## Releasing

```sh
git tag v1.2.3
git push origin v1.2.3
```

CI publishes `quay.io/dednets/mumble-neo:1.2.3`. The version and
commit are baked into the binary: `docker run --rm
quay.io/dednets/mumble-neo:1.2.3 -version`.

## Building and pushing by hand

```sh
make image              # quay.io/dednets/mumble-neo:dev
make image-test         # vet + unit tests in the image toolchain
make image-integration  # the integration suite in the image
make publish            # build and push every tag in TAGS (needs docker login)
```

`IMAGE`, `TAGS` and `VERSION` can be overridden, for example
`make publish TAGS="latest 1.2.3"`.

## When publishing fails

| Symptom | Cause |
|---|---|
| `unauthorized` at login or push | `REGISTRY_USERNAME` must be the robot's full name including `robot$`; check the robot has Push on `thenets`. |
| `Cannot connect to the Docker daemon` | The job container has no docker socket; see [the runner](#3-a-runner). |
| Jobs stay queued | No online runner carries all of `self-hosted`, `linux`, `x64`. |
| integration times out | A heavily loaded runner; the suite's voice tests are timing-sensitive. Re-run before investigating. |
