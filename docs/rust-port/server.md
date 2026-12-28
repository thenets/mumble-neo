# The Rust server (`core/neo-server`)

First step of the port: a binary named `mumble-neo` that answers `-version`
and `GET /healthz` over HTTPS with the bytes the Go server sends. Nothing else
works yet. The Go server stays the default and is unchanged.

## What it does

- `-version` prints `mumble-neo <version> (<commit>)`; the values are the
  build-time `MUMBLE_NEO_VERSION` and `MUMBLE_NEO_COMMIT` (defaults `dev`,
  `unknown`, like Go's).
- `-listen` (default `:8443`) and `-data-dir`, also from `MUMBLE_NEO_<NAME>`;
  the command line wins. `-data-dir` is read and not used yet.
- HTTPS with a self-signed certificate made at every start; `GET`/`HEAD`
  `/healthz` with Go's JSON, `405` with `Allow` for other methods, `404`
  `{"error":"not found"}` for anything else. HTTP/1.1, one request per
  connection, no HTTP/2, no HTTP/3, no WebTransport.
- `-healthcheck` probes `/healthz` the way Go's does (certificate not
  verified), prints `ok`, exit 0, or exit 1.
- The Go flags the harnesses pass (`-mumble-classic`, `-log-level`, ...) are
  accepted and ignored with a line on stderr; any other flag exits 2.

## Choosing the binary

`scripts/rust-port/server-bin.sh` is the one place that maps a choice to a
path: `SERVER_BIN=<path>`, else `SERVER_IMPL=rust` (`core/target/release/mumble-neo`),
else Go (`server/bin/mumble-neo`). With neither variable set the answer is the
Go binary. `server-bin.sh --build` builds the chosen one; the Rust build takes
the version and commit from the Go binary so both print the same.

Wiring the harnesses (`web/integration/run.sh` and the rest of
`inventory.md` section 4) to this script is a later step.

## The parity command

`scripts/rust-port/parity.sh` starts the reference (Go) and the candidate
(Rust) and compares, case by case, what they print and answer. It reports,
and exits 0, unless `PARITY_STRICT=1`.

| Run | Result |
| --- | --- |
| Go vs Go (`PARITY_CAND_BIN=server/bin/mumble-neo`) | 12 of 12 pass |
| Go vs Rust (default) | 10 of 12 pass |

Not passing yet, on purpose, because the Rust server does not serve them:

- `api-info`: `GET /api/v1/info` (Go: 200 JSON; Rust: 404).
- `spa-root`: `GET /` (Go: the embedded web client; Rust: 404).

Passing: `version`, `version-double-dash`, `unknown-flag`, `healthcheck-up`,
`healthcheck-down`, `healthz-get`, `healthz-head`, `healthz-post`,
`healthz-query`, `api-unknown`. Normalised before comparing: `uptime_s`, the
certificate hashes and the port in `/api/v1/info`.

## Tests

`cd core && cargo test -p neo-server`: flag parsing, the exact `/healthz`
bytes, JSON escaping, the date header, and a real TLS round trip of the
server and the probe on an ephemeral port.
