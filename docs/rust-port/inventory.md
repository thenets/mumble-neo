# Server-side inventory (Go reference)

Starting point of the Rust server port: what exists under `server/`, how it is
tested, and which server binary every make target, script and CI job starts and
how it finds it. Nothing here changes behaviour. Counts are `.go` files per
package (`src` / `test`; test = in-package + external `_test` package), from
`go list ./...` in `server/`.

## 1. Binaries (`server/cmd/`)

| Command | What it is | Notes |
| --- | --- | --- |
| `cmd/mumble-neo` | The server: flags/env -> `internal/app.Run`. 5 src, 2 test. | The binary every suite below starts. Also has admin actions (`mumble-neo admin channel ... -data-dir`), `-healthcheck`. |
| `cmd/netimpair` | Test proxy (latency, jitter, loss, bottleneck) in front of a server. 1 src, 1 test. | Built by `make netimpair` into `server/bin/netimpair`; not a server. |
| `cmd/libneo` | The protocol core as a C library for the native clients (`-buildmode=c-archive`). cgo, 1 test. | **Native client library: out of scope, never changed by the port.** |

## 2. Go packages (`server/internal/`) and their tests

| Package | Role | src / test |
| --- | --- | --- |
| `acl` | Permission engine (port of murmur's ACL/Group logic) | 2 / 5 |
| `app` | Runs a whole server: certs, HTTPS (TCP) + HTTP/3/WebTransport (UDP) on one port, session backend | 5 / 2 |
| `certs` | TLS certificates | 5 / 2 |
| `config` | Config struct: every flag, also `MUMBLE_NEO_<NAME>` env; defaults, validation | 2 / 2 |
| `e2ee` | End-to-end audio encryption scheme (docs/e2ee.md) | 1 / 2 |
| `e2ee/client` | Go client side of E2EE | 4 / 5 |
| `identity` | Client identity: handshake transcript, ECDSA P-256 verification | 1 / 2 |
| `libneo` | Pure-Go half of the native macOS client core (not server) | 23 / 5 |
| `libneo/camera` | libneo camera video policy (not server) | 7 / 7 |
| `libneo/lnpb` | Generated protobuf for libneo (not server) | 1 / 0 |
| `model` | Plain domain types shared by state, ACL, store, voice | 2 / 1 |
| `monitor` | Server status counters for the admin status window | 9 / 1 |
| `mumble/bridge` | Classic Mumble clients served via an in-server neo client | 7 / 5 |
| `mumble/classictest` | Minimal classic client for tests | 1 / 1 |
| `mumble/cryptstate` | Mumble UDP crypto, OCB2-AES128 | 2 / 1 |
| `mumble/mumblepb`, `mumblepb/udppb` | Generated protobuf (Mumble TCP/UDP), vendored | 2 / 0 each |
| `mumble/mumblewire` | Byte-level classic Mumble protocol | 6 / 1 |
| `neoclient` | Go WebTransport client behaving like the web client (tests/tooling) | 10 / 2 |
| `neoclient/internal/fakeserver` | Minimal fake server for testing neoclient | 1 / 0 |
| `neotest` | Starts a complete in-process server for integration tests (same `app.Run`) | 1 / 1 |
| `netimpair` | Network impairment library behind `cmd/netimpair` | 2 / 3 |
| `opus` | Opus helpers | 2 / 2 |
| `opusnorm` | Normalises classic Opus into one 20 ms packet per frame; libopus as WebAssembly under wazero (no cgo) | 4 / 4 |
| `opusprobe` | Test-only libopus decode check; **cgo** (`dl_cgo.go`, `-ldl`) with a `!cgo` stub | 1 / 1 |
| `pb` | Generated neo protobuf | 1 / 0 |
| `ratelimit` | Token buckets | 1 / 1 |
| `session` | One WebTransport session end to end (Hello, Authenticate, control stream) | 8 / 12 |
| `state` | Single-goroutine actor owning all server state | 28 / 19 |
| `store` | Persistence contract | 3 / 0 |
| `store/memstore` | In-memory store for tests | 1 / 1 |
| `store/sqlite` | Production store, `modernc.org/sqlite`, `<data-dir>/neo.db` | 1 / 1 |
| `store/storetest` | Behavioural contract suite every store implementation must pass | 1 / 0 |
| `transcode` | Transcoded screen-share layer | 3 / 1 |
| `transport` | HTTP/3 + WebTransport edge, Origin and per-IP rate checks | 6 / 4 |
| `transport/relaymux` | WebSocket relay fallback multiplexing | 4 / 3 |
| `video` | Screen share and camera hot path | 8 / 3 |
| `voice` | Voice hot path | 4 / 3 |
| `voiceprobe` | Synthetic frames standing in for E2EE audio (tests) | 1 / 1 |
| `vp9` | VP9 frame validation (golden vectors in `testdata`) | 2 / 3 |
| `web` | HTTP side: embedded SPA, `/healthz`, `/api/v1/info`, Alt-Svc | 2 / 1 |
| `wire` | Byte-level neo protocol: framing, datagram layouts, close codes | 7 / 3 |

Other Go packages under `server/`:

| Package | Role | src / test |
| --- | --- | --- |
| `web` | Embeds the built web client (`server/web/dist`) | 1 / 0 |
| `test/integration` | Real server in-process (`neotest`) against `neoclient` peers | 1 / 11 |
| `test/mumble-e2e` | Driver for one scenario of the real-Mumble-client e2e | 3 / 1 |
| `test/shots` | Populates a running server with the screenshot demo scene | 1 / 0 |
| `test/voicebench` | Voice load generator (talkers + listeners) against a running server over HTTP; used by `scripts/rust-port/baseline.sh`, which takes `SERVER_BIN` (default `server/bin/mumble-neo`). Not a test, not run by any gate suite | 1 / 0 |

## 3. The C shim

There is one C file that is part of the server: `server/internal/opusnorm/libopus/shim.c`.
It wraps the variadic ctl functions and out-pointer constructors of libopus 1.5
and is compiled together with libopus into `opus.wasm` (same directory) by
`scripts/build-opus-wasm.sh` (`make wasm-opus`, needs docker). The server
embeds `opus.wasm` and runs it under wazero, so the server itself stays
`CGO_ENABLED=0`. Its tests are those of `internal/opusnorm`
(`normaliser_test.go`, `codec_bench_test.go`, `bench_test.go`).

Other C in `server/` belongs to the native client library, not the server:
`cmd/libneo/libneo.h`, `cmd/libneo/testdata/smoke.c`, `cmd/libneo/testdata/abi_check.c`.
`internal/opusprobe/dl_cgo.go` has inline cgo (`dlopen` of the system libopus) for tests only.

## 4. Which server binary each target starts, and how it finds it

Every path below is hard-wired to **`server/bin/mumble-neo`** (the Go binary)
unless a different variable is listed. When this inventory was taken no
harness could be pointed at another binary except
`scripts/mumble-client-e2e/run.sh` (`MUMBLE_NEO_BIN`) and
`scripts/shots/scene.mjs` (`--server-bin`); since then
`scripts/rust-port/server-bin.sh` (`NEO_SERVER_BIN`) selects the binary for
the browser suites, and `neotest` starts it for the Go integration suite
(below).

### Build

| Target / script | What it does |
| --- | --- |
| `make server` | Builds the web client, then `cd server && CGO_ENABLED=0 go build -trimpath -ldflags ... -o bin/mumble-neo ./cmd/mumble-neo` (`Makefile` `BIN := server/bin/mumble-neo`) |
| `make run` | `make server`, then runs `server/bin/mumble-neo` in the foreground |
| `make dev` / `scripts/dev-restart.sh` | Rebuilds and restarts `$ROOT/server/bin/mumble-neo` in the background (`BIN=` fixed in the script) |
| `make image` | `docker build -t IMAGE:dev .`; the `Dockerfile` builds `./cmd/mumble-neo` into `/out/mumble-neo`, copies it to `/usr/local/bin/mumble-neo`, `ENTRYPOINT` and `HEALTHCHECK -healthcheck` use that path |
| `make dotnet-test` | Also builds `dotnet/native/mumble-neo-server` from `./cmd/mumble-neo` (Makefile line ~518) |
| `make netimpair` | Builds `server/bin/netimpair` (a proxy, not a server) |

### Go tests: no binary, the server runs in-process

| Target | Command | Server |
| --- | --- | --- |
At this branch's head (the rows of main before the port are in Git history):

| Target | Command | Server |
| --- | --- | --- |
| `make go-test`, gate `go` | `go vet ./internal/... ./cmd/mumble-neo ./test/...` + `go test ./internal/... ./cmd/mumble-neo` | none or in-process |
| `make go-integration`, gate `go-integration` (extra) | `cd server && go test -count=1 -p 1 ./test/integration/` | in-process, or the binary `NEO_SERVER_BIN` names |
| `make integration-race`, `make test-race` | `go test -race ./internal/... ./cmd/mumble-neo ./test/...` | in-process |
| `make integration`, gate `integration` (extra) | `cargo test -p neo-server` (the Rust server's own tests) | the Rust server, in-process and as a built binary |
| `make image-test` | builds the Rust image and smoke-tests it (`scripts/rust-port/image-smoke.py`) | the image |
| CI job `go` | `go vet` and `go test -race -count=1` over `./internal/... ./cmd/mumble-neo ./test/...` in `server/` | in-process |
| CI `rust-core` | the Go integration suite with `NEO_SERVER_BIN` = the Rust release binary, and the store and ACME round trips | the Rust binary |

`neotest` has a second backend for that now: with `NEO_SERVER_BIN` naming a
binary other than this tree's Go one, `neotest.Start` runs that binary as a
child process (`server/internal/neotest/binary.go`; the configuration as
flags, a fresh data directory, free ports, ready at `/healthz`, stopped with
SIGTERM), so the integration suite runs against the Rust server:

    cd server && NEO_SERVER_BIN=<rust binary> go test -count=1 -p 1 ./test/integration/ -run '^TestVoice'

Unset (or naming `server/bin/mumble-neo`), every target above runs Go
in-process, unchanged. The transport settings the tests change in-process
reach the binary as `NEO_TEST_*` variables, read only with `NEO_TEST_KNOBS=1`
(docs/rust-port/server.md, "Test-only transport knobs"). Four tests that read
the Go video relay's internals skip against a binary. Against the Rust
binary every test file passes, with those four skips; Go in-process passes
the same files.

### Browser suites (`web/integration/run.sh`)

`web/integration/run.sh` sets `binary="$root/server/bin/mumble-neo"` (no
override), exits 2 ("SKIP ... run: make server") if it is not executable, starts
it on a free port (`scripts/free-port.sh`) with a fresh `-data-dir`, `-log-level info -mumble-classic=false ${E2E_SERVER_ARGS}`,
and `NEO_E2E_VOICE_TAP`; it hands the suite `E2E_URL` and `E2E_SERVER_CTL` (a
stop / cont / kill / start control script that restarts the same binary). The
suite is picked with `E2E_TARGET`. `harness.mjs` reads `E2E_URL` and
`E2E_SERVER_CTL`, never a binary. `native-e2e.mjs:1487` runs
`server/bin/mumble-neo admin channel ...` directly.

| Make target | Suite (`E2E_TARGET`) |
| --- | --- |
| `e2e` | `../e2e.mjs` |
| `e2e-real` | default (`run.sh` default target) |
| `e2e-default` | `default-voice-e2e.mjs` |
| `e2e-devices` | `devices-e2e.mjs` |
| `e2e-e2ee` | `e2ee-e2e.mjs` |
| `e2e-reconnect` | `reconnect-e2e.mjs` (uses `E2E_SERVER_CTL`) |
| `e2e-admin` | `admin-e2e.mjs` |
| `e2e-server-status` | `server-status-e2e.mjs` |
| `e2e-admin-settings` | `admin-settings-e2e.mjs` |
| `e2e-avatar` | `avatar-e2e.mjs` |
| `e2e-transfers` | `transfers-e2e.mjs`, `E2E_SERVER_ARGS='-max-attachment-bytes 1048576'` |
| `e2e-screenshare` | `screenshare-e2e.mjs` |
| `e2e-camera` | `camera-e2e.mjs` |
| `e2e-screenshare-net` | `screenshare-net-e2e.mjs` (also needs `server/bin/netimpair`, `NETIMPAIR` overrides it) |
| `e2e-relay` | `relay-e2e.mjs` (Caddy in docker for scenarios 4 and 5) |
| `e2e-update` | `update-e2e.mjs` (rebuilds the web client; the server restarts with it) |
| `e2e-harness` | `harness-e2e.mjs` |
| `e2e-cert` | `cert-e2e.mjs` |
| `test-join`, `test-settings`, `test-status`, `test-unsupported` | `../join-test.mjs`, `../settings-test.mjs`, `../status-test.mjs`, `../unsupported-test.mjs` |
| `e2e-all` | Every suite of `E2E_ALL` (list: `make e2e-list`), one `run.sh` each; with `E2E_JOBS` > 1 it calls `GATE_BUILD=0 scripts/gate.sh e2e` |
| CI job "browser suites" | `make server`, then each suite through `run.sh` (shards), `e2e.mjs` too |

### Other suites that start the server themselves

| Target / script | Binary and how it is found |
| --- | --- |
| `make e2e-speaker`, `e2e-speaker-one` (`web/integration/speaker-e2e.sh`) | `"$root/server/bin/mumble-neo"` (no override), SKIP (exit 2) if missing or no docker; started with `-listen 0.0.0.0:<port> -data-dir ... -mumble-classic=false`; the recorder runs in a docker container built from `speaker.Dockerfile` |
| `make e2e-mumble` (`scripts/mumble-client-e2e/run.sh`) | `neo_bin="${MUMBLE_NEO_BIN:-$root/server/bin/mumble-neo}"`; `MUMBLE_E2E_SERVER=murmur\|neo` picks murmur (`MUMBLE_SERVER_BIN`, else `mumble-server`/`murmurd` on PATH) or neo; builds `test/mumble-e2e` with `go build` |
| `make rust-interop` -> `core/interop/live.sh` | `server/bin/mumble-neo -listen $NEO_TEST_SERVER -data-dir ...`, builds with `make server` first if missing (Makefile ~297); `core/interop/run.sh` builds `cmd/libneo` as a c-archive and runs `go test -overlay ... ./cmd/libneo`; `core/interop/web/run.sh` is the web leg |
| `make watch-e2e` (`ios/scripts/watch-e2e.sh`) | `server/bin/mumble-neo -listen ... -server-password ... -data-dir ...`; `make server` first if missing (Makefile ~432) |
| `make macos-e2e`, `ios-e2e` | `make server` if `server/bin/mumble-neo` is missing (Makefile ~355, ~496), then the app suite (`web/integration/native-e2e.mjs`) |
| `make windows-e2e`, `linux-e2e`, `linux-e2e-package` | `make server` if missing (Makefile ~571, ~632, ~655); the binary goes to the VM |
| `make android-e2e` | `make server` if missing (Makefile ~740); `native-e2e.mjs` |
| `make desktop-tauri-test` | needs `make server` run first (Makefile ~271) |
| Screenshots (`scripts/shots/run.sh`, `scene.mjs`) | `serverBin = flag('server-bin', ROOT/server/bin/mumble-neo)`; `macos.mjs` copies it to the VM at `server/bin/mumble-neo`; `test/shots` populates the running server |

### The gate (`scripts/gate.sh`, `make gate`)

`make gate` builds once (`make server`; `GATE_BUILD=0` skips it) and runs every
suite `JOBS` at a time. It starts no server itself: each suite does, through
the paths above. Entries and what they run:

| Gate suite(s) | Command | Server binary |
| --- | --- | --- |
| `go` | `make go-test` | in-process |
| `integration` (group `extra`, not in the default run) | `make integration`: `cargo test -p neo-server` | the Rust server |
| `go-integration` (group `extra`, not in the default run) | `make go-integration` | in-process (`neotest`), or `NEO_SERVER_BIN` |
| `public-guard`, `notices`, `vitest` | `make public-guard`, `make notices-check`, `cd web && npm test` | none |
| every `e2e` suite (the table above, `transfers`, `screenshare-net`, `relay`, ...) | `make <target>` | `server/bin/mumble-neo` via `run.sh` |
| `vista-lab`, `dialogs-lab`, `audio-lab`, `video-lab`, `screenshare-ui`, `camera-ui`, `avatar-ui`, `classic-ui`, `photo-viewer`, `theme-ui`, `transfers-ui`, `status-ui` | `make <target>` | none: Vite and a fake engine |
| `rust-core`, `rust-interop` | `make rust-core` (`core/scripts/test.sh`), `make rust-interop` | `rust-interop`: `server/bin/mumble-neo` |
| `desktop-tauri`, `macos-*`, `ios-*`, `watch-*`, `windows-*`, `linux-*`, `dotnet-unit`, `android*` | per platform; most skip without their toolchain or `*_GATE=1` | the e2e ones: `server/bin/mumble-neo` |

`make test-changed` / `scripts/affected.mjs` selects gate suites by what
changed; it knows `server/bin/mumble-neo` as the artifact of `./cmd/mumble-neo`
(`binary` set, `ALL_REAL`, `--prereqs` prints `server`).

### Image test and image

- `make image-test`: `docker build --target test .` runs `go vet ./... && go test -race -count=1 ./...` in the Dockerfile's toolchain stage. No separate server binary.
- `make image` / release: `Dockerfile` stage `build` produces `/out/mumble-neo` from `./cmd/mumble-neo`; the runtime image has `/usr/local/bin/mumble-neo` as `ENTRYPOINT` and `HEALTHCHECK`. Nothing in CI starts the built image as a server.

## 5. What this means for the port

- One binary name and path (`server/bin/mumble-neo`) is assumed by `run.sh`,
  `speaker-e2e.sh`, `core/interop/live.sh`, `ios/scripts/watch-e2e.sh`,
  `native-e2e.mjs`, `dev-restart.sh`, the `make ... || make server` guards and
  `scripts/shots`. Only `mumble-client-e2e/run.sh` and `shots/scene.mjs` have an
  override today.
- Go tests (`test/integration`, `neotest`) run the server as a library by
  default; `NEO_SERVER_BIN=<binary>` makes `neotest` start that binary instead
  (section 4, "Go tests"), which is how the integration suite (rate limits,
  admission, voice, relay, screen share, camera, settings, classic, e2ee,
  impairment) covers the Rust server.
- Behaviour is untouched by this file. The next steps add a server-binary
  selector to the harnesses, with Go as the default.
