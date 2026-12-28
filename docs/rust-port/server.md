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
- HTTPS with a self-signed certificate made at every start. HTTP/1.1, one
  request per connection, no HTTP/2, no HTTP/3, no WebTransport.
- The HTTP API and the web client, as `server/internal/web` does them (see
  "HTTP and the web client" below): `/healthz`, `/api/v1/info`, a JSON 404
  for other `/api/...` paths, and the single-page app for everything else.
- `-data-dir` is opened and migrated at start (see `storage.md`);
  `store_ok` in `/healthz` follows it, and `-server-name` / `-max-users` in
  `/api/v1/info` follow what an admin stored in the config table.
- Also read: `-server-name`, `-max-users`, `-server-password` (only whether
  it is set shows, as `passwordRequired`), `-public-url`, `-web-dir`.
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
| Go vs Rust (default, built with Go's version and commit) | 11 of 12 pass |

Not passing yet, on purpose, because the Rust server has no QUIC and no
WebSocket relay: `api-info` differs in the two keys that describe them, the
`relay` object and `webtransport.certNotAfter`. Everything else of that body
is the same, `certHashes` is empty. `spa-root` (the embedded `index.html`,
headers and all) passes. Normalised before comparing: `uptime_s`, the
certificate hashes and the port in `/api/v1/info`. A binary built without the
Go build's `MUMBLE_NEO_VERSION` / `MUMBLE_NEO_COMMIT` differs in the version
cases, as it should (`server-bin.sh --build` sets them).

## HTTP and the web client

Code: `src/web.rs` (routing, `/healthz`, `/api/v1/info`, the app, the
`net/http` behaviours), `src/assets.rs` (where the files come from),
`build.rs` (the embedding), `src/server.rs` (TLS and request parsing).

- **The files.** The binary embeds everything under `server/web/dist`, the
  directory `make server` fills from `web/dist` (or the one `NEO_WEB_DIST`
  names at build time), as Go's `//go:embed all:dist` does. A checkout that
  has not built the frontend embeds nothing and serves the same "not built"
  page as Go. `-web-dir` serves a directory instead; it must hold
  `index.html`, else the server does not start.
- **The app.** A file of the build; `index.html` for a path without an
  extension (a client route); a plain 404 for a missing asset, so a stale
  tab never gets HTML for an old bundle. Every app response carries the
  content security policy, `X-Content-Type-Options` and `Referrer-Policy` of
  Go; `assets/` is `immutable`, the rest `no-cache`; text and WebAssembly
  over 1 KiB are gzipped (best compression, once per file) for a client that
  accepts it, with `Vary`.
- **`net/http` behaviours kept:** `Content-Type` from Go's built-in
  extension table, else from the first 512 bytes (`.map`, `.woff2` and
  `.bin` have no entry in Go's table); `Last-Modified`, `If-Modified-Since`
  and `If-Unmodified-Since` for `-web-dir` files (an embedded file has no
  modification time, in Go either); `Range` (one range) and `If-Range`
  (`416` says `invalid range` or `invalid range: failed to overlap`, with
  `Content-Range: bytes */size`); `412` keeps the headers set so far;
  **`307`** (not 301) for a path that is not clean (`/a/../b`, `//x`) and for
  `/api`, with a body only for GET, a `Content-Type` for GET and HEAD, and
  only `Location` for other methods; `400` for a bad `%` escape (no
  `Content-Length`, as Go's own); `HEAD` as `GET` without the body; no
  `Content-Length` on `204`, `304` and the redirect to a HEAD.
- **A deliberate difference.** A gzipped file's `Content-Type` comes from the
  file. Go sniffs the compressed bytes when the extension is not in its table,
  so a `.txt` or `.map` that is gzipped goes out as `application/x-gzip` beside
  `Content-Encoding: gzip` in the Go image (distroless, no mime database): a
  browser asking for `/THIRD_PARTY_NOTICES.txt` with `Accept-Encoding: gzip`
  is offered a download. The Rust server sends `text/plain; charset=utf-8`.
- **`/api/v1/info`.** Go's fields in Go's order: `name`, `version`,
  `protocol`, `webtransport` (`url` from `-public-url` or the `Host`
  header, `certHashes`), `passwordRequired`, `maxUsers`, and `ui`, the build
  id from `ui-build.json` (read once; absent when missing, malformed, over 64
  characters or with a character outside `[0-9A-Za-z_-]`). CORS `*`, `OPTIONS`
  answers `204`.
- **Not there yet** (nothing in the server provides them): the relay
  (`relay` in `info`, `/neo/v1/ws`), WebTransport (`certNotAfter`, the real
  `certHashes`, `/neo/v1`), `Alt-Svc: h3`, several byte ranges in one
  request (Go sends `multipart/byteranges`; Rust sends the whole file),
  `sessions` other than 0.

## The web parity command

`scripts/rust-port/web-parity.sh` writes a fixture web client (index, hashed
assets, wasm, woff2, source map, notices, a build id, a 10-byte file with
fixed times), starts the Go and the Rust server on it with `-web-dir`, and
sends 80 requests to both: the health and info endpoints with every method,
routes, files, missing assets, path cleaning, bad escapes, gzip and its
`q` values, ranges, and the conditional headers. It compares the status, every
header but `Date` and `Connection`, and the body. It reads no build output of
the real client and runs no browser.

Result with the Rust binary built with Go's version and commit: 78 pass, 1
pending (`relay-path`: Go's relay answers `/neo/v1/ws`, Rust has none yet),
0 differ. Not compared, and listed by the script: `Alt-Svc`, the `relay` and
`certNotAfter` keys of `/api/v1/info` and the length that depends on them, the
bytes and length of a gzip (Go's and Rust's compressors differ; the
decompressed body is compared), and the type of a gzipped `.txt` / `.map`
(the deliberate difference above).

What the web client needs from the server, from `web/src`: `GET /api/v1/info`
(`contracts/api.ts`, `net/info.ts`, the update check in `update/controller.ts`,
the server info dialog), `GET /healthz` (the admin overview), the app and its
hashed assets under `/assets/` (the wasm must be `application/wasm`),
`/THIRD_PARTY_NOTICES.txt`, and the relay and WebTransport endpoints to join a
server. The first three are served and compared. **The client cannot join a
Rust server yet**, because `info` carries no `relay` and there is no QUIC.
Browser behaviour is **unverified**: no browser test was run.

## Tests

`cd core && cargo test -p neo-server`: flag parsing, the cases of Go's
`handler_test.go` (health, info, build id, the app, security headers, gzip),
the `net/http` behaviours above, the embedded build against the file on disk,
a real TLS round trip of the server and the probe on an ephemeral port, and
the store tests (`storage.md`).
