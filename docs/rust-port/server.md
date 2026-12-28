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
  request per connection, no HTTP/2. HTTP/3 and WebTransport are on UDP
  (next section).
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

## HTTP/3 and WebTransport (`quic.rs`, `certs.rs`, `origin.rs`)

A QUIC endpoint on the UDP port with the TCP listener's number (the vendored
`wtransport`), as `server/internal/transport` does it:

- **Session path.** The WebTransport CONNECT at `/neo/v1` only; any other path
  is refused with 404. QUIC idle timeout 30 s, keepalive 10 s, datagrams on.
- **Before the upgrade**, in Go's order: the `Origin` (same host as the
  `:authority`, `-allowed-origins`, or anything with `-allow-any-origin`; no
  Origin at all passes) else 403; the per-IP rate (2/s, burst 10) else 429;
  at most 100 sessions still in their handshake else a refusal (**429 here,
  503 in Go**: the HTTP/3 layer cannot send 503).
- **Streams.** The first byte of every client stream is its kind, read within
  10 s. An unknown kind, a kind not valid for that direction, no byte in time,
  or no one accepting is reset with stream code 1, 1, 2 or 3 and never reaches
  the layer above. Server-opened uni streams are written with their kind byte.
- **Close.** `Session::close_with_error(code, msg)` (msg cut to 1024 bytes,
  only the first call counts); a handler that returns closes with 0, one that
  panics with 2 ("internal error"); shutdown closes every session with 205
  ("server shutting down").
- **Certificate.** `certs::Rotating`, the development source: ECDSA P-256,
  valid 13 days (`NotBefore` an hour back), a new one every 24 h, current and
  next both published. `/api/v1/info` then has `webtransport.certHashes`
  (base64 SHA-256 of the DER, current first) and `certNotAfter` (RFC 3339
  UTC). Certificates from files (`-tls-cert`) and ACME are **not ported**; the
  TCP listener keeps its own throwaway certificate.
- **Discovery.** `info` on TCP is how a page learns the URL and the hashes. No
  `Alt-Svc` is sent: `wtransport` answers only the WebTransport CONNECT, so
  plain HTTP/3 requests (the web client, `/api/v1/info` over h3) are **not
  served** and a browser following `h3=` would find nothing.
- **Sessions are not served yet.** The session layer is not ported: the
  server's handler closes every accepted session with code 4 ("this server
  cannot serve sessions yet"), which clients treat as final. The `Handler`
  (`quic::Handler`) is where it plugs in. The relay uses the same handler
  shape (`relay::Handler`) and closes with the same code.

## The WebSocket relay (`relay.rs`)

`GET /neo/v1/ws` with an RFC 6455 upgrade and subprotocol `neo.v1`
(docs/protocol.md §10), on the TCP/TLS port. `info` advertises it as
`"relay":{"url":"/neo/v1/ws"}`, right after `webtransport`.

- **Same mux as the client.** The frame codec and stream/flow-control state
  are `neo-transport`'s relay, now with a server role (`RelayServer`): the
  server opens odd, uni-only streams, accepts the client's even ones, caps
  each type at 100 live client streams, and uses 256 KiB / 4 MiB windows. A
  text message is a protocol error; a message over 70,000 bytes closes with
  WebSocket 1009.
- **Admission is shared with WebTransport.** One `origin::Admission` (origin
  policy, per-IP token bucket, unauthenticated-session cap) is built in `main`
  and handed to both listeners, so a client cannot double its budget by
  switching transports. Order: Origin 403, rate 429, cap 503 (WebTransport
  answers the cap with 429: its CONNECT layer has no 503).
- **Behind a proxy.** `-trusted-proxies` (env `MUMBLE_NEO_TRUSTED_PROXIES`,
  comma-separated IPs or CIDRs): the client address is the right-most
  untrusted `X-Forwarded-For` hop, the authority a trusted proxy's right-most
  `X-Forwarded-Host`. Otherwise the TCP peer and `Host`.
- **Stream demux** as for WebTransport: the first bidi stream must be the
  control stream (else close 1), a second one closes with 1, bad kinds are
  reset with codes 1/2/3.
- **The TCP listener is async now** (tokio, TLS by `tokio-rustls`), because
  the TLS stream must outlive the HTTP upgrade. Plain HTTP behaviour is
  unchanged (the parity tests still pass).
- **Sessions are not served yet**: the binary's handler closes with code 4.
- **Not covered end to end**: the server's 10 s PING / 30 s idle timeout and
  the stream-kind timeout over the relay (the client library always writes
  the kind byte at once); they are in the mux and unit-tested only.

Tests: `tests/relay.rs` (real `neo_transport::dial` in relay mode against an
in-process server: streams, datagrams, 4 MiB through the windows both ways,
bad kinds, close codes, shutdown, 400/403/429/503, shared cap and rate with a
real WebTransport listener) and `tests/relay_bin.rs` (the binary: `info`,
dial, the origin flag, a bad `-trusted-proxies`), plus the server-role tests in
`neo-transport`.

Tests: `core/neo-server/tests/quic.rs` (a real WebTransport client pinning
the certificate by hash against a listener per test: path, origin, rate, cap,
stream kinds, datagrams, close codes, shutdown, rotation) and `quic_bin.rs`
(the binary: `info` → hashes → session, and the origin flags). Run them with
`cargo test -p neo-server`; each test starts and stops its own server.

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
