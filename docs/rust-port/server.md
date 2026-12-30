# The Rust server (`core/neo-server`)

The port of the Go server (`server/internal`, `server/cmd/mumble-neo`): a
binary named `mumble-neo` with the Go server's flags, HTTP API, embedded web
client, WebTransport and WebSocket relay sessions, store and TLS modes. The
sections below say what each part does and what is not ported yet. The Go
server stays the reference.

## What it does

- `-version` prints `mumble-neo <version> (<commit>)`; the values are the
  build-time `MUMBLE_NEO_VERSION` and `MUMBLE_NEO_COMMIT` (defaults `dev`,
  `unknown`, like Go's).
- Go's whole command line: all 80 flags of `cmd/mumble-neo` and
  `internal/config`, with Go's defaults, parsing, messages and exit codes,
  each also from `MUMBLE_NEO_<NAME>` (see "Flags and environment" below).
- HTTPS with the certificate of the TLS mode (development pair, `-tls-cert`
  files or ACME; see "TLS, HTTP/2 and HTTP/3" below), HTTP/1.1 with
  keep-alive and HTTP/2. HTTP/3 and WebTransport are on UDP (next section).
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
- `mumble-neo admin grant|users|channel|settings ...` works offline on
  `<data-dir>/neo.db`, as Go's does (see "Offline administration" below).
- Classic Mumble clients on `-mumble-classic-listen` (default `:64738`, TLS
  on TCP and voice on UDP), on by default as in Go; see "The classic Mumble
  gateway" below.
- `-h` / `-help` prints Go's usage byte for byte (after the `Usage of`
  line) to stderr and exits 0.

## Flags and environment (`cli.rs`, `config.rs`, `slog.rs`, `transcode.rs`)

- **The flag set.** `cli::FLAGS` lists Go's 80 flags with Go's usage text,
  type and default. `tests/fixtures/go-usage.txt` is Go's `-h` output;
  `cli_usage.rs` `usage_matches_the_go_fixture` and
  `every_go_flag_has_the_same_default_and_env_name` compare the Rust binary
  with it, and Go's `cmd/mumble-neo/usage_fixture_test.go`
  (`TestUsageMatchesRustFixture`) fails when Go's `-h` stops matching it.
- **Parsing.** Go's `flag` rules: parsing stops at the first non-flag, `--`
  or `-`; booleans take a value only as `-x=v`; `uint32` flags are decimal
  only, `uint64` ones take Go's base prefixes and `_`; the error texts
  (`flag provided but not defined`, `invalid value ... for flag -x: parse
  error`, `bad flag syntax`) are Go's, followed by the usage, exit 2. Go has
  no `-name` or `-classic-listen` server flag (they are refused, as in Go;
  `-name` belongs to `admin`). Tests: `cli::tests`
  `the_command_line_parses_as_gos_flag_package`,
  `cli_usage.rs` `a_flag_error_prints_the_usage_and_exits_2`.
- **Environment.** Go's `env.go`: every flag but `-version` and
  `-healthcheck` reads `MUMBLE_NEO_<NAME>` (upper case, `-` as `_`) when it
  is not on the command line; an empty variable is unset; a bad value is
  `mumble-neo: invalid value "x" for MUMBLE_NEO_X (flag -x): ...`, exit 1; a
  `MUMBLE_NEO_*` variable matching no flag is a warning. Ported Go tests:
  `env_name_like_go` (`TestEnvName`), `env_fills_unset_flags`,
  `command_line_beats_env`, `empty_env_keeps_default`,
  `invalid_env_names_the_variable`, `action_flags_ignore_env`,
  `unknown_env_is_reported`, `every_flag_gets_env_for_free`
  (`TestLaterFlagsGetEnvForFree`), `usage_mentions_env`,
  `health_target_like_go` (`TestHealthURL`), `every_config_flag_has_env`;
  on the binary, `cli_usage.rs` `the_environment_is_read_like_go`.
- **Validation.** Go's `Config.Validate` in Go's order, every problem on its
  own line, `mumble-neo: ...`, exit 1 (TLS mode, addresses, URLs, origins,
  fingerprints, trusted proxies, limits, retention floors, camera and
  transcoding rules); negative durations are parsed and refused here, as in
  Go. Tests: `validate_rejects_like_go`, `defaults_validate_and_flags_apply`,
  `addresses_and_urls_read_like_go`, `limit_flags_reach_the_session_config`,
  `cli_usage.rs` `validation_reports_every_problem_with_exit_1`.
- **Logging.** `-log-level debug|info|warn|error` and `-log-format
  text|json` select Go's `slog` handlers: the same `time=... level=... msg=...
  key=value` text (quoting by Go's rules) or JSON records, on stderr. The
  server's lines carry Go's messages and attributes, and Go's debug lines
  (classic handshakes and rate limits, messages not bridged, transport
  sessions) are emitted at debug. Tests: `slog::tests`, `cli_usage.rs`
  `the_log_level_and_format_are_gos`,
  `debug_shows_the_classic_gateways_debug_lines`. Differences: times are UTC
  (Go uses local time; the image runs in UTC), and the `urls` attribute of
  the listening line lists loopback and the default-route address, not every
  interface.
- **`-max-attachment-bytes`** limits uploads as Go's `blob_server.go` does
  (the blob tests in `session.rs`) and is checked by Validate
  (`limit_flags_reach_the_session_config`).
- **Transcoding.** `-video-transcode off|auto|on`, `-ffmpeg`,
  `-video-transcode-max`, `-camera-transcode`, `-camera-transcode-max` are
  parsed and validated like Go's, and `-ffmpeg` is looked up and probed like
  Go's `transcode.Available` (an encoder `libvpx-vp9` and a `vp9` decoder):
  `auto` without a usable ffmpeg logs Go's line, `on` without one stops the
  start (`mumble-neo: start backend: -video-transcode on: ...`); with one
  it logs Go's `screen share transcoding on ffmpeg=... max=...`, and the
  relay gets the transcoded layer (see "Screen shares and cameras"). Tests:
  `transcode::tests` (`look_path_like_go`, `available_like_go`,
  `resolve_like_go`, and `a_real_ffmpeg_is_probed_like_go`, which skips
  without ffmpeg).
- **The transcoder** (`transcode/process.rs`, `transcode/ivf.rs`; Go
  `transcode.go`, `ivf.go`, `sysproc_*.go`) is Go's: one ffmpeg child fed
  IVF on stdin and read as IVF on stdout, with Go's command line (`args`,
  checked against Go's `TestArgs`), a never-blocking push with a queue of
  16 that drops up to the next source keyframe when ffmpeg is behind, the
  pts carried across GOPs by wall time, every output frame checked with
  the VP9 parser before it is emitted, the child in its own process group
  (and on Linux killed with the server, `PR_SET_PDEATHSIG`), and a close
  that ends stdin, waits 200 ms, SIGKILLs the group, reaps the child and
  joins its threads (an error only if ffmpeg had ended before). Its
  goroutines are threads. Differences: on Linux the children are spawned
  from one long-lived thread, since the parent-death signal follows the
  thread that forked rather than the process; `-ffmpeg` is resolved once
  and the child gets an empty environment, as in Go. Tests:
  `transcode::process_tests` ports `transcode_test.go` on a 3 s 640x360
  clip (Go: 8 s of 720p) transcoded to 320x180 at 10 fps: the output's
  count, pace, validity, keyframes and timestamps; a stopped ffmpeg
  (SIGSTOP) never blocks a push and output resumes after SIGCONT; closing
  a stopped one; garbage input; a crash; drops before the first keyframe;
  the first output's latency; `args`, a refused configuration and the IVF
  round trip. Each real-ffmpeg test checks that the child and its process
  group are gone after `close` and that every thread ended, runs one at a
  time, and skips when there is no usable ffmpeg.
- **`-uplink-bandwidth`** is read and reported as `ServerStatus.network
  .uplink_bits` (`session.rs`
  `the_status_reports_the_uplink_bandwidth_flag`), next to the traffic the
  monitor measures (see "The status monitor"), and the uplink probe
  compares the two like Go's.
- **Production defaults.** The defaults are Go's (the fixture test checks
  every one), and the image's `MUMBLE_NEO_LISTEN=0.0.0.0:8443` and
  `MUMBLE_NEO_DATA_DIR=/data`, its `-healthcheck` probe (which reads the same
  environment) and its ports (8443 and 64738, TCP and UDP, classic on) apply
  to this binary unchanged. The `Dockerfile` still builds the Go server.

## HTTP/3 and WebTransport (`quic.rs`, `certs.rs`, `origin.rs`)

A QUIC endpoint on the UDP port with the TCP listener's number (the vendored
`wtransport`), as `server/internal/transport` does it:

- **Session path.** The WebTransport CONNECT at `/neo/v1`; any other request
  (a plain `GET`, a CONNECT elsewhere) goes to the web handler, as Go's
  `serveHTTP` does. QUIC idle timeout 30 s, keepalive 10 s, datagrams on.
- **Before the upgrade**, in Go's order: 503 "server shutting down" while it
  stops; the `Origin` (same host as the `:authority`, `-allowed-origins`, or
  anything with `-allow-any-origin`; no Origin at all passes) else 403
  "origin not allowed"; the per-IP rate (2/s, burst 10) else 429 "too many
  connection attempts"; at most 100 sessions still in their handshake else
  503 "server busy". Bodies and headers are Go's `http.Error` (message and a
  newline, `text/plain; charset=utf-8`, `nosniff`).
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
  UTC). With `-tls-cert` or ACME the QUIC listener uses that source too
  (no hashes; `certNotAfter` from the file, or the last ACME certificate
  served).
- **Discovery.** `info` is how a page learns the URL and the hashes. Every
  web answer carries `Alt-Svc: h3=":PORT"; ma=86400` (the relay's refusals
  and its `101` too; not the `400` for an undecodable URL, which Go's
  `net/http` sends before any handler), and plain HTTP/3 requests (the web
  client, `/api/v1/info` over h3) are served there.
- **Sessions** (see "Sessions, authentication and state" below).
  `quic::Handler` and `relay::Handler` are filled by `session::Manager`; the
  handshake, admission, the join snapshot and every request listed there
  are served; a request kind the server does not know is answered
  `UNIMPLEMENTED` (or ignored when `req` is 0), as Go does. The parity of
  the whole server, area by area, with the run that shows it, is in
  `parity.md`.

## The WebSocket relay (`relay.rs`)

`GET /neo/v1/ws` with an RFC 6455 upgrade and subprotocol `neo.v1`
(docs/protocol.md §10), on the TCP/TLS port. `info` advertises it as
`"relay":{"url":"/neo/v1/ws"}`, right after `webtransport`.

- **Same mux as the client.** The frame codec and stream/flow-control state
  are `neo-transport`'s relay, now with a server role (`RelayServer`): the
  server opens odd, uni-only streams, accepts the client's even ones, caps
  each type at 100 live client streams, and uses 256 KiB / 4 MiB windows. A
  text message is a protocol error; a message over 70,000 bytes closes with
  WebSocket 1009 and Go's reason (`read limited at 70001 bytes`); an inbound
  datagram over 1200 bytes is dropped; a peer that takes no message for the
  write timeout (15 s, `RelayTiming::write_timeout`) is dropped.
- **Admission is shared with WebTransport.** One `origin::Admission` (origin
  policy, per-IP token bucket, unauthenticated-session cap) is built in `main`
  and handed to both listeners, so a client cannot double its budget by
  switching transports. Order: Origin 403, rate 429, cap 503 (WebTransport
  answers the same, with the same bodies), and only then the
  WebSocket version and key (400), as in Go: a malformed key costs a rate
  token and briefly a slot. The key must be base64 of 16 bytes and appear
  once. Details and the differential: `ws-handshake-parity.md`.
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
- **Sessions** use the same `session::Manager` as WebTransport, through
  `relay::Handler` (an adapter over the relay's streams).
- **Timeouts and limits end to end**: the 10 s PING / 30 s idle timeout, the
  stream-kind timeout, the write timeout, the datagram limit and 1009 are
  tested with raw WebSocket peers that speak the relay frames by hand
  (`tests/relay.rs`, module `timeouts`), the timings shortened through
  `relay::Options::timing`.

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

## TLS, HTTP/2 and HTTP/3 (`server.rs`, `certs.rs`, `acme.rs`, `main.rs`)

Go's `app/run.go` (`setupCerts`, the `http.Server`) and `internal/certs`.

- **TLS modes.** Chosen as Go's `TLSMode` does:
  - *dev* (no flag): the TCP certificate is the long-lived self-signed pair
    in `<data-dir>/tls/dev-cert.pem` and `dev-key.pem` (Go's place, so a
    moved data directory keeps it and a client's pin); QUIC uses the
    rotating source.
  - *files* (`-tls-cert`, `-tls-key`, given together): both listeners. The
    files are polled every 10 s (modification time and size) and read again
    on SIGHUP; a reload that fails is logged and the old pair stays. A key
    that is not the certificate's stops the start.
  - *acme* (`-acme-domains`, exclusive with `-tls-cert`; `-acme-email`,
    `-acme-directory`, default Let's Encrypt): both listeners, one
    certificate per domain. The cache in `<data-dir>/acme` (0700) is
    autocert's `DirCache` format: `acme_account+key` (`EC PRIVATE KEY`) and a
    file per domain (its `EC PRIVATE KEY`, then the chain), written 0600
    through a rename. TLS-ALPN-01 runs on the TCP listener (ALPN `h2`,
    `http/1.1`, `acme-tls/1`); with `-acme-http-listen` (say `:80`) HTTP-01
    is answered there and tried after TLS-ALPN-01, as autocert does, and any
    other request is redirected to HTTPS (302; 400 "Use HTTPS" for methods
    other than GET and HEAD). **Difference**: autocert gets a certificate
    during the first handshake that names the domain; here a thread gets
    them at start and renews each 30 days before it expires (autocert's
    `RenewBefore`), retrying after a failure from 1 minute up to an hour.
    rustls resolves certificates synchronously, so until the first one
    arrives a handshake for the domain fails (as in Go when issuance
    fails). The client is RFC 8555 (JWS ES256, nonces, badNonce retried),
    the CA checked against the system roots.
- **TCP listener.** TLS 1.2 and 1.3. ALPN `h2` is served by the `h2` crate
  (250 concurrent streams, Go's default; 1 MiB of headers; a GOAWAY after
  2 minutes idle); otherwise HTTP/1.1 with keep-alive, Go's limits: the
  handshake and each request head within 10 s (`ReadHeaderTimeout`), 2
  minutes between requests (`IdleTimeout`), 1 MiB (+4 KiB) of headers else
  431, 400 for a malformed request line, version, header line or a missing
  `Host`. A request body up to 256 KiB is skipped to keep the connection;
  a bigger or chunked one closes it after the answer. After a 400 or 431
  the server drains for half a second before it closes (Go's
  `closeWriteAndWait`), so the answer is not lost to a reset. The relay
  path over HTTP/2 answers 400 "WebSocket only" (it is HTTP/1.1 only).
- **`-http-listen`**: the same handler and relay in plain HTTP/1.1 on a
  loopback address only (anything else exits 2), for a TLS-terminating
  proxy on the same machine.
- **HTTP/3.** A local `wtransport` patch (`core/vendor/wtransport/PATCH.md`)
  hands requests other than CONNECT to the web handler (`quic::WebH3`: Host
  from `:authority`, `Date`, `Content-Length`, no body for HEAD), lets a
  refused CONNECT carry any status and a body, and keeps the connection of
  a refused request open up to 10 s so its answer is not lost to the close.
  wtransport takes one session request per QUIC connection (a browser opens
  one per session).
- **Signals.** SIGINT and SIGTERM first close every client connection with
  205 (`Manager::close_connections`, run by the stop signal itself), then
  stop the listeners; the QUIC endpoint closes, then the sessions and the
  store, exit 0. Closing the connections first is what Go's order gives
  (`tsrv.Shutdown` closes every QUIC and relay session before the state
  actor removes anyone), so no client hears the others removed before its
  own close; a client that did would drop them from its roster and, after
  the restart, see them come back under new session ids it does not follow
  (found by `screenshare-e2e` step 4 against the binary). SIGHUP is caught
  only with `-tls-cert` (otherwise its default action, as in Go).

Tests, each with its own servers: `tests/tls.rs` (HTTP/1.1 keep-alive,
pipelining, body skip, 431/400, the 10 s header timeout, HTTP/2 with 400
requests at once and the 250-stream setting, file certificates reloaded and
a bad reload kept), `tests/h3.rs` (a raw HTTP/3 client: `GET`/`HEAD` of the
web handler with `Alt-Svc`, the CONNECT refusals 403, 429 and 503 with Go's
bodies), `tests/acme.rs` (a mini ACME CA in the test: TLS-ALPN-01, the
HTTP-01 fallback, renewal, retries, autocert's cache files and a restart
from the cache), `tests/tls_bin.rs` (the binary: `-tls-cert` on both
listeners, SIGHUP, SIGTERM, `-http-listen`, the flag checks, the dev pair in
`<data-dir>/tls`). `scripts/rust-port/acme-cache-roundtrip.sh` moves an ACME
cache both ways: autocert serves the Rust server's cache, and the Rust
server serves a cache Go wrote, with no CA reachable.

## Sessions, authentication and state (`session.rs`, `state.rs`, `acl.rs`, `config.rs`)

Ports of `server/internal/session`, `state` (join path), `acl` and the parts
of `config` the join needs. Both transports feed one `session::Manager`.

- **Handshake.** Hello (5 s) → ServerHello (32-byte challenge, 16-byte server
  id, `password_required`, protocol 2) → Authenticate (10 s). The signature is
  ECDSA P-256 over `"mumble-neo/1 auth\0"` + authority + challenge + server
  id (normalised authority, then the raw one); the E2EE agreement key must be
  present and signed by the same identity. Failures are a `Reject` and the
  close code 100 + reason (wrong version 101, … bad signature 107, timeout
  108, registered-only 110, link code 111).
- **Admission order** (as in Go): bans (an `-admin-fingerprints` key is exempt)
  → registered-key lookup → link code / admin bootstrap token → server
  password (registered users skip it) → registered-only → username (sanitise,
  regex, not a registered name) → replacement of the same key/account (close
  204) → name in use → `max-users` → snapshot.
- **Snapshot.** `ServerConfig`, `ChannelState`s parents first, `UserState`s,
  `ServerSync` as one write; everyone else gets a `UserState` delta with a new
  `state_version` (the join itself is a delta, as in Go). A registered user
  returns to its last channel when `remember-channel` is on and Enter is allowed.
- **Permissions.** `acl.rs` is the murmur port: path walk, `inherit_acl`,
  group expressions (`! ~ # $`, `all auth strong in out sub`), root-only bits,
  superuser = all, and a per-session cache with a generation counter.
- **Settings.** Runtime settings stored in the `config` table win over flags;
  the session flags (`-username-regex`, `-remember-channel`, `-welcome-text`,
  limits, …) are accepted on the command line and as `MUMBLE_NEO_<NAME>`.
- **Admin bootstrap token.** Armed at start on an empty store (or from
  `-admin-token`), redeemed once: creates the account and key, joins the
  `admin` group at the root, deletes the token.
- **After the join:** `Ping` → `Pong` (with the link counters, see
  "Statistics" below); a malformed or empty message, or a
  Hello/Authenticate, removes the user with a protocol error (207); idle
  60 s → timeout (203); a full outbound queue → slow consumer.
- **Blob streams** (`session/blobs.rs`, `state/requests/blobs.rs`; Go:
  `session/blob_server.go`, `blobs.go`, `blob_limits.go`, `blob_gc.go`,
  `state/handle_blobs.go`, `blobs_support.go`), over WebTransport and the
  relay alike. After the join, client bidirectional streams of kind 0x01
  (fetch) and 0x02 (upload) are served, at most 4 at once per session (a
  fifth is reset with code 3); a second control stream closes the session
  with a protocol error. A fetch answers `BlobHeader` (`INVALID_ARGUMENT`
  for a hash that is not 32 bytes, `NOT_FOUND`, or `OK` and the content). An
  upload is checked in Go's order with Go's codes and messages: the header
  (purpose, 32-byte hash, non-empty, the size limit of its purpose →
  `BLOB_TOO_LARGE`, `mime.ParseMediaType` and the allowed types, UTF-8
  charset), then the state's permission check before any body byte
  (own avatar or comment; another user's needs ResetUserContent and can still
  only be cleared; Write for a description; TextMessage for an attachment),
  then the session's `-blob-upload-bytes-per-minute` bucket and the
  server-wide `-blob-uploads-in-flight-bytes`, then exactly `size` bytes and
  the FIN under the throughput floor (8 KiB/s after 10 s, checked every 5 s),
  the hash and `http.DetectContentType` (ported in full), and the store's
  `-blob-store-max-bytes` and pending limits. The state then sets the avatar
  (broadcast with the uploader as actor, persisted, remembered by key for a
  guest), the comment or the description (through the `UserStateChange` and
  `ChannelUpdate` paths), or records the attachment; a refused fresh upload
  is deleted again. Uploads of one hash are serialised. The garbage
  collection runs on its own thread: expired pending uploads every minute;
  every hour the account expiry (`-account-retention`, see "Security and
  recovery"), then unreferenced blobs unused for `-blob-gc-age` (6 h), after
  forgetting guest avatars unused for `-guest-avatar-retention` (30 days).
  The three durations are flags in Go's syntax (`720h`, `1h30m`) with Go's
  floors. Blob streams count both ways in the session's `blobs` traffic of
  the status window, like Go's. After the answer of a fetch, the client's
  send side is read to its FIN (up to 4 KiB, 10 s) instead of being dropped:
  quinn answers a dropped receive stream with STOP_SENDING, which made the
  browser's `writer.close()` reject and the attachment show as unavailable
  (found by `web/e2e.mjs` against the binary; Go's quic-go does not stop the
  stream).
  Tests: `tests/blobs.rs` (18, both transports for the avatar round trip, the
  refusals, the in-flight cap, the default collection age, and
  `a_fetch_leaves_the_clients_send_side_open_over_webtransport` /
  `_over_the_relay`).

- **Account administration** (`state/requests/accounts.rs`; Go:
  `handle_registration.go`, `registration_support.go`, `accounts.go`), with
  Go's checks, codes and messages: `RegisterUser` (SelfRegister for
  yourself, Register for another, `REGISTRATION_LIMIT` at
  `-max-registered-users`, the session's name, comment, avatar and key,
  `UserState{user_id}` to everyone, the Result carrying the session),
  `UserListGet` (Register; by id, with key counts; an online account shows
  its current channel and no last-seen time), `UserListUpdate` (Register;
  rename with the name rules and uniqueness against accounts and online
  users, or delete: keys, group memberships and user ACL entries go, the
  account's pending link codes are dropped, its online sessions become
  guests and every permission is re-evaluated), `KeyList` (own account, or
  any with Register) and `KeyRemove` (own key or any with Register; never
  the last key nor the key the caller is connected with; a session using
  the removed key becomes a guest). An account holding an
  `-admin-fingerprints` key, online or not, can be renamed, deleted or lose
  keys only by a superuser.
- **ACLs** (`state/requests/acls.rs`; Go: `handle_acl.go`, `acl_support.go`),
  with Go's checks, codes and messages: `AclGet` and `AclSet` need Write in
  the channel or in the root; `AclGet` answers the effective view (inherited
  entries and groups marked, inherited members listed). `AclSet` refuses a
  temporary channel (`TEMPORARY_CHANNEL`), checks the limits (512 entries,
  256 groups, 4096 members), group names and expressions, permission bits and
  duplicate groups, drops unknown user ids, keeps the editor's own Write and
  Traverse with a here-only entry (by user id, or `$fingerprint` for a
  guest) when the new ACL would take them away, stores the same rows as Go
  (`acl` and `acl_groups`, the channel's `inherit_acl`), and re-evaluates
  every session at once (permission flush, suppression, `can_enter`).
  `QueryUsers` resolves ids and names (case folded) in request order, at
  most 64 together, under its own bucket (2/s, burst 10).
- **Moderation** (`state/requests/bans.rs`; Go: `handle_bans.go`,
  `bans_support.go`): `Kick` (Kick, or Ban for a kick-ban; a protected
  superuser is `ADMIN_PROTECTED`; the target is removed `KICKED` (201) or
  `BANNED` (202) with the caller as actor). A kick-ban bans the key and the
  address (`/32` or `/128`) from the start of the current second, every
  other key of a registered account, and drops the account's link codes and
  its other sessions. `BanListGet` and `BanListSet` need Ban; the list is
  checked entry by entry (`ban N: …`), addresses are normalised to their
  prefix (4-in-6 to IPv4), fingerprints to lower case, an existing entry
  keeps its author, a new one is the caller's; a moderator cannot add a
  protected superuser's fingerprint; everyone the new list matches is
  removed, except the caller and protected superusers. The join enforces the
  same list.
- **Statistics** (`state/requests/stats.rs`, `session/link_stats.rs`; Go:
  `handle_stats.go`, `stats_support.go`, the session's datagram counters):
  `Ping` keeps the client's figures and answers `Pong` with the server's
  clock, the voice datagrams received and lost (sequence gaps, as Go
  counts them) and the round-trip time. `UserStatsGet` shows online and idle
  time; link statistics to yourself, a user in your channel or a holder of
  Ban or Register in the root; client details (key, client, OS, address)
  to yourself and those holders unless `stats_only`; anyone else needs
  Enter in the target's channel.
- **Runtime settings** (`state/requests/settings.rs`, `config.rs`; Go:
  `handle_settings.go`, `config/settings.go`): `ServerConfigSet` needs Write
  in the root and is refused to a bridged session. The new configuration is
  built whole and checked first (`INVALID_ARGUMENT` naming the field: a
  value out of range, an unknown reset name, a field both set and reset, a
  welcome text over `max_comment_length`), nothing applied on a refusal; an
  empty request is OK and sends nothing. The values set are stored and the
  reset ones deleted in one transaction, in the `config` table rows Go
  writes (flag name, flag syntax), and a reset puts the flag's value back
  (the welcome text re-reads `-welcome-text-file`). Then the change is in
  effect at once (joins, text, channel nesting, recording, the session's
  text bucket, voice routing for `max_bandwidth`); turning screen sharing or
  cameras off ends every live one; everyone gets the complete new
  `ServerConfig` (no state version, `actor` set, `welcome_text` only when it
  changed) before the requester's Result.
- **The status window** (`state/requests/status.rs`; Go: `handle_status.go`):
  `ServerStatusGet` needs Write in the root (never a bridged session), has
  its own bucket (2/s, burst 5), and answers `now_ms`, the overview (users,
  `max_users`, channels, sessions by transport, shares and cameras with
  their viewer counts) and each live share and camera by id (sharer, size,
  frame rate, layers with the viewers fed each, viewers with their layer,
  target and temporal ceiling from the relay, the keyframes asked for, its
  age), and each viewer's `estimate_bits` (the relay's bandwidth estimate,
  see "Screen shares and cameras"). The rest comes from the monitor.
  Both backends count overview users and sessions by transport from the
  same live roster. Traffic rates still describe the last sampled interval.
  The administrative overview and status window identify the backend from
  `/api/v1/info`. A missing or unrecognized identity displays as unknown.
  `state::requests::settings::tests::the_status_shows_a_viewers_bandwidth_estimate`
  reads that estimate through `ServerStatusGet`: 0 before any, then about
  2 Mbit/s for a viewer whose connection takes 2 Mbit/s and is fed a
  backlog (the paced link of `video::paced`). The classic cross test's
  `admin_status_shows_the_bridged_classic_sessions` reads the status and
  `UserStats` of real classic clients from a neo admin (see "The classic
  Mumble gateway").
- **The status monitor** (`monitor.rs` and `monitor/`; Go:
  `internal/monitor`). A thread samples every second (Go's `Interval`),
  keeps 60 samples of each history, the long ones every 10th sample (180),
  the event windows over 900 s, at most 200 sessions, the last 100 log
  lines, and runs Go's problem probes with Go's thresholds, hold (10 s),
  ids, texts and order; resolved problems stay 30 minutes, at most 50. It
  fills, like Go: `sample_interval_ms`, `uptime_secs`, `version`, `commit`;
  `load` (CPU percent from
  `getrusage`, cores, load averages, RSS, system memory, disk free and total
  under the data directory, with their histories); `network` (the total, the
  six kinds `voice`, `share-video`, `share-audio`, `control`, `blobs`,
  `camera-video`, the `datagrams` and `streams` carriers, and per session,
  busiest first: rates, totals, voice, share and camera rates, the frames
  dropped, the online time, the name, channel, transport and QUIC round
  trip); `relay` and `camera_relay` (frames, forwarded, invalid, over the
  bandwidth, wrong share, superseded, congested, steps down and up,
  switches, share audio relayed, dropped and failed); `problems`; the log
  tail (`log`, `log_warnings`, `log_errors`, tapped from `slog` with Go's
  attribute quoting and store-error rules). Per-session bytes are counted
  where they cross the session: the control stream, every datagram in and
  out (and the ones the sink drops), the voice fallback streams, video up
  and down streams and blob streams, on the relay, QUIC and classic paths.
  The rate-limit, voice-over-bandwidth, failed-auth, ban and slow-consumer
  events feed the event probes. An actor queue sample outside its capacity
  or the wire range is unavailable and does not trigger queue alarms.
  Differences from Go, where Rust has no
  Go runtime to read:
  - `heap_bytes` is the live bytes of a counting global allocator
    (`monitor/alloc.rs`, installed in `main.rs`; 0 in a binary without it),
    and the heap probe is "Large heap" ("The heap holds …").
  - `runtime_bytes` is the RSS (Go: memory obtained from the OS).
  - `goroutines` (and its history and the leak probe, "Threads keep
    growing") counts the process's threads.
  - `gc_cycles`, `gc_pause_max_us` and `gc_pause_p99_us` are 0: no GC.
  - `actor_queue` and `actor_queue_cap` are 0: the state is a lock, not an
    actor with a queue, so the queue probe never fires.
  - Load averages, RSS and system memory are read on macOS as well
    (`getloadavg`, `proc_pidinfo`, `hw.memsize`); Go only reads them on
    Linux (`/proc`, which the port reads the same way).
  - The overview's users and sessions by transport are counted from the
    state when the status is asked for, not from the last sample.
  - Transcoder counts, limits and the `transcode_*` relay counters come
    from the relay as in Go; the "transcoding is off" problem gives the
    reason the flags resolved to.
  - The store check runs every 10 samples on its own thread, with a 5 s
    limit (Go: a context deadline, whose message it keeps).

Differences from Go in the ported requests: the client
address in `UserStats` is always the transport's (Go leaves it out when it
does not parse), and a ban's `start_unix` far outside the representable
range saturates. One known difference: Go's RE2 `\w` is ASCII,
and the port compiles the regex with Unicode off to match, but non-ASCII
literals and `.` over multi-byte characters behave differently.

Tests: `tests/session.rs` (115 tests with the real client transport over the
relay: handshake, snapshot contents and versions, every reject code, bans,
registered users, bootstrap token, replacement, shutdown, ACL edits and
their effect, `#token` groups matched with Go's case folding, kicks, ban
lists, ping and user statistics, runtime settings, the status window with
real voice and share traffic counted per session and kind
(`the_status_counts_real_traffic_per_session_and_kind`), and the security
and recovery cases below), `monitor::tests` (Go's `monitor_test.go`: rates
and totals, histories, load, the log tap, every probe, the clock jump,
problem order, the sampler) and `monitor::sys::tests` (Go's `/proc`
parsing, and this process read on macOS or Linux), and
the unit tests in the modules (`state/requests/settings.rs` covers what the
session tests cannot reach: bridged sessions and the QUIC and classic
transports in the status and in `UserStats`).

## Security and recovery

Each Go behaviour (its test in `server/internal`) and the Rust test that
covers it. Unit tests are named `module::tests::name`; the others are in
`core/neo-server/tests/<file>.rs`.

**Identity and handshake**

- Transcript bytes, fingerprint, WebCrypto vectors (high-s signatures
  accepted, a changed transcript, DER or another authority refused), P1363
  shape, every `TestVerifyRejects` and `TestParsePublicKeyRejects` vector
  (empty, short, long, DER, zero r/s, r or s = n, s + n, swapped, another
  key; empty, garbage, P-384, off curve, zero point, compressed, trailing,
  truncated, raw point, wrong prefix), `TestNormalizeAuthority`:
  `identity.rs` (all six tests). The server calls exactly these
  `neo_e2ee` functions.
- Bad signature, the agreement key signed by another key, wrong key type,
  wrong protocol, Hello / Authenticate timeouts (`TestHelloTimeout`), first
  message not Hello: `session.rs` `a_bad_signature_is_rejected_and_nothing_joins`,
  `a_signature_over_the_raw_authority_is_accepted_too`,
  `the_wrong_protocol_version_is_rejected_at_hello`,
  `a_silent_client_is_timed_out_at_each_step`,
  `a_first_message_that_is_not_hello_closes_with_a_protocol_error`.
- Server password, registered-only, superusers exempt:
  `the_server_password_is_required_of_guests`,
  `an_admin_fingerprint_is_a_superuser_and_cannot_be_banned`.
- Same key again closes the old session with 204 (`TestReplacedClosesOldSession`):
  `the_server_is_full_at_max_users_and_a_replacement_does_not_count`,
  `at_capacity_a_replacement_is_admitted_and_everyone_else_is_told_why`
  (both transports).

**Rate limits and admission**

- Per session (`TestRateLimitedText`, `TestRateLimitedPing`,
  `TestRateLimitedVoiceTargetSet`, `TestRateLimitedQueryUsers`):
  `text_is_rate_limited_per_session_and_the_flood_bucket_covers_the_rest`,
  `ping_voice_targets_and_user_queries_have_their_own_buckets` (a few
  requests past each burst), and
  `rate_limited_requests_do_not_keep_a_session_alive_on_either_transport`.
- Token buckets (`TestBucketBurstAndRefill`, `TestBucketSetLimit`):
  `ratelimit::tests`. Per-IP buckets evict once full again, so memory does
  not grow with addresses (`TestKeyedSeparatesAndEvicts`):
  `origin::tests::limiter_burst_refill_and_sweep`.
- Origin, per-IP connect rate, the cap of 100 unauthenticated sessions,
  shared by both transports (`TestOriginRejected`, `TestConnectRateLimit`,
  `TestUnauthenticatedCap`, `TestRelayRefusals`): `quic.rs`
  `origin_policy_is_enforced_before_the_upgrade`,
  `per_ip_rate_limit_answers_429`,
  `unauthenticated_sessions_are_capped_until_they_authenticate`; `relay.rs`
  `bad_requests_and_the_origin_policy_get_the_documented_statuses`,
  `the_rate_limit_and_the_unauthenticated_cap_answer_429_and_503`,
  `webtransport_and_the_relay_count_against_the_same_cap_and_rate`.
- Client address behind a proxy (`TestClientAddr`): only a
  `-trusted-proxies` peer's `X-Forwarded-For` counts, right-most untrusted
  hop: `relay::tests::the_peer_is_the_client_unless_it_is_a_trusted_proxy`,
  `relay_bin.rs` `a_bad_trusted_proxies_value_stops_the_start_with_exit_2`.
  **Fixed in this step:** a hop with an IPv6 zone (`fe80::1%eth0`), which
  Go parses and bans by prefix (`TestBanForZonedAddress`), stopped the walk
  here, so the client got the proxy's address and escaped an address ban.
  The zone is now dropped:
  `relay::tests::a_zoned_hop_is_its_address_so_a_prefix_ban_still_applies`.

**Moderation and accounts** (`state/security_test.go`)

- `TestSuperuserCannotBeBanned`:
  `a_moderator_cannot_ban_a_superuser_but_may_keep_an_older_entry`,
  `kicks_need_kick_or_ban_and_spare_protected_superusers`.
- `TestSuperuserAccountProtected`:
  `a_protected_administrators_account_is_left_to_superusers`.
- `TestKickBanRegisteredBansAccount`:
  `kick_banning_a_registered_user_bans_every_key_and_drops_its_link_codes`.
- Batched store lookups, counted as Go's `countingStore` counts them: the
  store counts the statements of its per-item and batched lookups
  (`Store::queries`, `store::Query`, a relaxed atomic per kind; a batched
  lookup is one statement per 500 items).
  `TestForwardedAttachmentsBatchedExistence`:
  `forwarded_attachments_are_checked_with_one_batched_query` (16
  attachments, one `use_blobs` statement, no `get_blob`);
  `TestAclSetBatchedUserLookup`:
  `acl_set_resolves_its_user_ids_with_one_batched_query` (one `users_by_ids`
  statement, no per-id `user`, 4096 members in total) and
  `acl_set_input_is_checked_like_go_and_a_refusal_changes_nothing`;
  `TestUserListGetBatchedKeyCounts`:
  `user_list_get_counts_keys_with_one_query` (one `key_counts`, no
  `user_keys`).
- `TestBlobCheck`: `blobs.rs` `bad_uploads_are_refused_with_gos_codes_over_*`,
  `an_upload_the_state_refuses_is_answered_from_its_header_and_not_stored`,
  `another_users_avatar_can_only_be_cleared_even_by_an_admin`.

**Input limits**

- A control frame over 256 KiB is refused from its length prefix (close 3),
  in the handshake and after the join:
  `a_control_frame_over_256_kib_closes_the_session_with_3`. Malformed and
  empty messages: `an_empty_message_and_garbage_are_protocol_errors`.
- Names (control characters, 64 characters):
  `control_characters_are_stripped_and_the_name_is_cut_to_64`; text, comment,
  ACL, ban list and settings limits: the request tests named in the sections
  above.
- Relay framing (`TestParseFrameRejects`, `TestFrameFixtures`, stream
  numbers, the 101st stream, flow control): `neo-transport`'s relay tests
  (`matches_shared_wire_fixtures`,
  `rejects_frames_for_a_stream_that_was_never_opened`,
  `server_end_refuses_wrong_stream_numbers_and_a_101st_stream`, ...) and
  `relay.rs` `bad_stream_kinds_are_reset_and_stream_order_is_enforced`.
- Session idle timeouts (`TestIdleTimeout`, `TestRelayIdleTimeout`):
  `an_idle_session_is_removed_with_a_timeout`,
  `a_transport_that_times_out_is_a_timeout_the_others_see`.
- Relay transport limits, with raw WebSocket peers (`relay.rs`, module
  `timeouts`): an inbound datagram over 1200 bytes is dropped and the
  session goes on (`TestOversizeDatagramDropped`):
  `a_datagram_over_1200_bytes_is_dropped_and_the_session_goes_on`. A
  message over 70,000 bytes closes the WebSocket with 1009 and Go's reason
  (coder/websocket's `read limited at 70001 bytes`, `ws.SetReadLimit` in
  `transport/relay.go`):
  `a_message_over_70000_bytes_closes_the_websocket_with_1009_like_go`
  (**fixed in this step:** the reason was `message too big`). A peer that
  stops reading is dropped after the write timeout
  (`TestWriteTimeoutDropsPeer`; 15 s, now injectable as
  `RelayTiming::write_timeout`, as Go's `Config.WriteTimeout`):
  `a_peer_that_stops_reading_is_dropped_after_the_write_timeout`.

**Recovery**

- Store failures do not leave memory ahead of the database
  (`TestBootstrapSpendFailureRejects`,
  `TestChannelCreatorAdminGroupNotAppliedOnStoreFailure`):
  `a_bootstrap_token_that_cannot_be_spent_grants_nothing_until_the_store_works`,
  `a_creator_admin_group_the_store_refuses_is_not_applied_in_memory`. The
  failure is injected with an SQLite trigger the test adds to its own
  database (`inject_fault` in `session.rs`), so the server has no test hook
  and the schema is unchanged.
- Restart: what an admin changed (accounts and keys, channels, ACLs, bans,
  runtime settings) comes back from `neo.db`; key link codes, in memory
  only as in Go, do not:
  `a_restart_keeps_accounts_channels_acls_bans_and_settings_but_not_link_codes`;
  also `channels_acls_and_runtime_settings_come_from_the_store`,
  `stored_settings_win_at_start_and_one_that_no_longer_fits_is_ignored_and_kept`,
  `restart.rs`, and `blobs.rs`
  `a_guest_keeps_its_avatar_across_sessions_and_gc_keeps_the_blob`.
- Shutdown closes every session with 205 (`TestShutdownCloseCode`):
  `shutdown_removes_every_session_with_205`, `quic.rs`
  `shutdown_closes_sessions_with_the_shutdown_code`, `relay.rs`
  `session_facts_and_shutdown`, `tls_bin.rs` (SIGTERM). A session that
  arrives during shutdown is closed with 205 at once (`Manager::serve`).
  **Fixed in the parity step:** at a signal the state removed the users one
  by one while their connections were still open, so a client heard the
  others' `UserRemoved` before its own 205; now the connections close at
  the signal (`session.rs`
  `at_sigterm_no_client_hears_the_others_removed_before_its_own_close_like_go`,
  three clients, the binary, SIGTERM).
  `TestShutdownWhileServeStarts`, for the whole binary: `tls_bin.rs`
  `a_sigterm_while_the_server_is_starting_ends_it_cleanly_like_go` (the
  start held in its ffmpeg probe, SIGTERM there; the start finishes, the
  server shuts down, exit 0). **Fixed in this step:** SIGINT and SIGTERM
  were watched only once everything listened, so a signal during the start
  killed the process half started (no clean store close); they are now
  watched right after the command line, as Go's `signal.NotifyContext`, and
  a signal during the start is kept until each listener serves. SIGHUP
  (`-tls-cert`) is watched from the certificate setup, as in Go.
- Panics. A panic in a session's own code closes that session with 2 and
  nothing else (`quic.rs`
  `a_handler_that_returns_ends_the_session_normally_and_a_panic_is_internal`,
  `relay.rs` `a_handler_that_returns_closes_normally_and_one_that_panics_internally`).
  **Fixed in this step:** a panic while the state was locked poisoned its
  mutex, and every later session then panicked on the lock: the process
  stayed up, `/healthz` said ok, and no one could join. Go's state actor
  does not recover a panic, so its process exits (code 2) and a supervisor
  restarts it from the store; `Manager::lock` now does the same
  (`session::Options::state_panic`, default exit 2):
  `a_panic_with_the_state_locked_ends_the_process_with_exit_code_2` (in a
  child copy of the test binary).
- A session's end always removes its user. **Fixed in this step:** the user
  of a session whose task panicked outside the lock stayed listed until a
  later message to it failed. An admitted session is now a guard
  (`session::Admitted`): a normal end leaves with its reason, any other (a
  panic, the future dropped) removes the user at once (`Left`, "internal
  error", close code 2) and the others get `UserRemoved`. (Go's
  `conn.serve` defers the connection's close; its `leave` is a plain call
  after `readControl`, so a recovered panic there leaves the user to the
  next failed send, as the port did. The port now removes it in every
  case.) Tests (a test hook, `session::Options::control_hook`, panics the
  session's own task): `a_session_whose_task_panics_is_removed_at_once_and_the_others_are_told`
  (both transports); the transport lost under the relay (a proxy drops the
  TCP connection, no close): `a_session_whose_transport_drops_abruptly_is_removed_at_once`.
  The classic gateway: a connection is closed and untracked however its
  task ends (Go: `serveConn`'s deferred `c.close` and `g.untrack`), and the
  pipe's control stream fails a read once either end closed (Go's pipe is
  two relay multiplexers), so the bridged session ends at once
  (`classic::tests::a_classic_connection_whose_task_panics_is_removed_at_once`,
  with `classic::gateway::Options::message_hook`;
  `classic::tests::a_classic_connection_dropped_abruptly_is_removed_at_once`).
- Blob collection with the default age (`TestPruneBlobsDefaultAge`):
  `blobs.rs` `unreferenced_blobs_go_after_the_default_gc_age`.
- **Ported in this step:** account expiry (`-account-retention`, default
  `8760h`, 0 = never, at least `1h`; Go: `state/accounts.go`). Every hour,
  before the blob collection, accounts whose last use (key use, last seen,
  creation) is older than the retention are deleted with `delete_account`
  (keys, group memberships, user ACL entries, link codes; online sessions
  become guests), except accounts online, named in any ACL, or holding an
  `-admin-fingerprints` key; candidates are read without the lock and checked
  again under it, 64 per turn. `-blob-gc-age` and `-guest-avatar-retention`
  are flags now too. `TestAccountExpiry`, `TestAccountExpiryDisabled`:
  `accounts_unused_for_the_retention_are_deleted_and_the_kept_ones_stay`,
  `an_account_retention_of_zero_never_deletes`; the flags and their floors:
  `config::tests::durations_parse_like_go_and_the_retention_flags_are_checked`,
  `relay_bin.rs` `the_retention_flags_are_read_and_checked_like_go`. A
  negative duration is parsed and refused by the validation with the floor's
  message, exit 1, as in Go (`cli::tests` `validate_rejects_like_go`).

## Offline administration (`admin.rs`)

`mumble-neo admin <grant|users|channel|settings> ...` is Go's
`cmd/mumble-neo/admin.go`: the same subcommands, flags (`-data-dir`, which
falls back to `MUMBLE_NEO_DATA_DIR` and then `data`, `-name`, `-parent`,
`-reset`, read by Go's `flag` rules before or after the positional
argument), output (`text/tabwriter` columns, `%q` quoting) and errors (on
stderr as `mumble-neo: <error>`, exit 1; a flag error is followed by the
usage). `grant` creates the data directory and the database when needed,
registers the key (`-name` for a new account) and adds it to the root's
`admin` group; `users`, `channel` and `settings` need an existing database.
`settings` lists what `ServerConfigSet` stored and `-reset NAME,...|all`
forgets entries by flag or field name. They work on the same database as
Go's, so a running server (either one) must be restarted to see a change.
Paths are joined and cleaned as Go's `filepath.Join` does (`./data/` gives
`data/neo.db`; `gopath.rs`). Tests: the unit tests in `admin.rs` (Go's
`admin_test.go` cases with the exact output), `gopath::tests`, and
`tests/admin_bin.rs` (the built binary: stdout, stderr and exit codes;
`admin_paths_are_cleaned_like_go` matches the Go binary's output).

## Voice and video parity (`voice.rs`, `video.rs`)

Checked against the Go reference (`server/internal/voice`, `video`):

- **Routes follow every input at once.** The voice snapshot is rebuilt after
  a token change (`TokensSet`, like Go's `sessionPermsChanged`) and after a
  `plugin_context` change, so Whisper or Speak a token grants, `#token`
  group filters, and positions between equal contexts apply to the next
  frame.
- **Voice targets.** A channel target with links and children reaches the
  channel, its link closure and the channel's own descendants, not the
  descendants of the linked channels (Go `Builder.descendants`, murmur
  `allChildren`).
- **Viewers that leave.** Unwatch, a move out of the channel and the end of a
  share or camera stop the viewer's forwarder: its stream is reset with 0x13
  at once, also while a write is blocked on a slow connection, and the queued
  frames are dropped (Go `forwarder.stop`).
- **Viewer caps.** `CameraViewCap.max_fps` and `max_bitrate` bound the
  temporal layers of the layer a viewer gets (the declared bitrate times Go's
  `temporalShare`); a lower cap applies at once, queued frames included, and a
  higher cap allows the viewer to climb again. `max_short_side` and the base bitrate
  bound the layer (Go `applyCap`): a target above a lowered cap comes down
  at the allowed layer's keyframe; a raised cap is reached by up steps.
- **Layers.** A viewer starts on the smallest client layer. A frame waiting
  over 400 ms triggers a temporal step down or a switch to a smaller layer
  at its next keyframe. Cameras favor at least 15 fps when a smaller layer
  is available. Overflow or a failed write also drops the GOP (0x12). An
  up step waits for 5 s of calm, including queue delay no greater than
  150 ms. A failed probe backs off the next step. Forwarders for the same
  viewer share a queue budget and space probes at least 1 s apart. An upward
  spatial probe writes the new GOP's keyframe on a separate stream while the
  current GOP flows. It retires the old stream when the keyframe is written.
  A layer goes inactive after 3 s without frames or 300 ms without a new
  stream after FIN. `publish` defers keyframe requests until the next
  relayed frame so it can run under the state lock.
- **Bandwidth estimate.** Each viewer has Go's estimator (`adapt.go`): the
  forwarder times its writes; a run of back-to-back writes (broken when the
  viewer's queue goes empty or a write fails) counts once it has lasted the
  skip (100 ms, or twice the round trip when larger), when the send window
  is full and what is written is what the link carries. Writes are summed
  until 16 KiB, a sample is their bytes over their time (at least 100 µs,
  at most 10 Gbit/s), and the estimate is the average of the last one and
  the new one; a write of 2400 bytes or more that took under 100 µs restarts
  the run. A sample more than 1.3 times the estimate is rising and does not
  refresh it. An up step is held back while a fresh estimate (under 10 s)
  is below 1.3 times the next rung's bitrate. The estimate is the
  status window's `estimate_bits`; on a link that never fills the window
  (loopback) it stays 0, as in Go. Rust uses the transport's smoothed
  round-trip time, while Go uses its minimum.
- **The transcoded layer** (`video.rs`, Go `video/transcode.go`). With
  `-video-transcode` on and a usable ffmpeg the state lists, after a
  share's client layers, Go's transcoded layer (screen shares: the
  smallest layer fitted into 640x360, nominally 250 kbit/s; cameras with
  `-camera-transcode`: fitted into 320x180, or 180x320 upright, at
  150 kbit/s, only when smaller), at one temporal layer, and
  `ServerConfig` advertises `transcode`. In the relay it is the rung under
  the smallest client layer: a viewer steps down to it on congestion, or a
  cap only it meets puts the viewer there; its transcoder (fed the smallest
  client layer from the next keyframe, at 10 fps) starts with its first
  viewer, at 0.7 of the slowest viewer's estimate (at most its cap's
  bitrate), else the nominal rate, clamped to 100..400 kbit/s; it restarts
  at most every 10 s when that moved by more than half or it runs 1.25
  times above it, and stops 30 s after its last viewer left or at once
  when the share ends. Its output is checked (`vp9::Gop` at the layer's
  size) before it is relayed, a GOP per keyframe; nobody asks the sharer
  for keyframes of it, and a sharer's stream of it is invalid.
  `-video-transcode-max` and `-camera-transcode-max` cap the transcoders
  running at once per kind; a viewer refused one stays on the smallest
  client layer at its lowest temporal layer and does not step down to the
  transcoded one for 10 s. The counters (`transcode_starts`,
  `transcode_frames`, `transcode_invalid`, transcoders running) and the
  limits reach the status monitor as in Go. Differences: ffmpeg starts and
  stops run on the runtime's blocking threads, not inside the relay's
  calls as in Go (so `publish`, which runs under the state lock, never
  waits for ffmpeg), and the source keyframe is asked for once the start
  returns. Since closes are not
  synchronous, `Manager::shutdown` (`Relay::shutdown`) closes every
  transcoder and waits for them before it returns, so no ffmpeg child
  outlives the server.
- **Limits.** `-max-video-bandwidth`, `-max-video-frame-bytes`,
  `-max-video-width`, `-max-video-height`, `-max-video-fps`,
  `-max-screen-shares-per-channel`, `-max-share-audio-bandwidth` and the
  `-max-camera-*` / `-max-cameras-per-channel` flags (and their
  `MUMBLE_NEO_*` variables) are read and checked with Go's messages,
  advertised in `ServerConfig`, and enforced on live streams (0x14 over the
  bandwidth, 0x10 for a frame over the size, share audio dropped over its
  rate). The transcoding flags are read, checked and probed like Go's
  (see "Flags and environment").

Tests: `voice::tests`, `video::tests` (a viewer connection that blocks; the
layer ladder, switches, overflow, superseding keyframes, paused layers and
two viewers of one share with the relay counters per kind; the estimator
over a full window, an up step held back by a fresh estimate, and a viewer
behind a paced 2 Mbit/s link estimated at about its rate; with Go's fake
transcoder emitting real 320x180 frames: the layer listed only by a
transcoding relay, a capped viewer fed the transcoded layer and the
transcoder lingering then stopping after it left (Go
`TestTranscodedLayer`), a restart at a lower cap, the relay's cap
(`TestTranscodeCap`) and invalid output (`TestTranscodeInvalidOutput`)),
and in `tests/session.rs` the token and plugin context reroutes, the camera
caps, unwatch, stop and move over both transports, a server started with
tight limits over both transports, on a transcoding relay with no ffmpeg
an upright 720x1280 camera listing a 180x320 transcoded layer and, with
`-camera-transcode` off, a camera listing none and `ServerConfig` not
advertising it (Go `TestCameraTranscodedLayer`), and, with a real ffmpeg (skipped
without one), a 100 kbit/s camera viewer receiving ffmpeg's 320x180 frames
on the transcoded layer with the child gone after the camera stops, and
`Manager::shutdown` ending every ffmpeg child; `tests/relay_bin.rs` starts
the binary with every limit flag.

## The classic Mumble gateway (`classic/`, `main.rs`)

Go's `mumble/bridge` and its wiring in `app/classic.go` and `run.go` are
ported; `classic.md` has the module map, the differences from Go and the
cross test. In the binary:

- `-mumble-classic` (default true), `-mumble-classic-listen` (`:64738`),
  `-mumble-classic-tls-cert` / `-mumble-classic-tls-key` (given together;
  the pair is polled every 10 s and reloaded on change), each also from
  `MUMBLE_NEO_<NAME>`. With the gateway on, a listen address without a port
  and a cert without its key are errors (exit 1), as in Go; with it off they
  are not checked.
- Without the classic pair the gateway serves the HTTPS certificate (the
  development pair, `-tls-cert` files or ACME, a client with no SNI getting
  the first ACME domain's certificate).
- The TCP and UDP sockets are bound right after the main listener, so a
  busy port stops the start with an error. The gateway runs on its own
  thread and runtime; the warning Go logs ("classic Mumble clients accepted:
  … not end-to-end encrypted …") is logged at start.
- Each classic connection is an in-server neo session (`bridged` in the
  status and in `UserStats`; the cross test's
  `admin_status_shows_the_bridged_classic_sessions` has a neo admin read,
  with two real classic clients connected, two classic sessions in the
  overview, a status row of the classic transport with traffic for each, and
  the classic transport in `UserStats`, the same on Go and Rust), subject to
  every limit and rule of a browser
  session: the live max users and bandwidth, bans, the server password,
  ACLs. The Authority it shows is the first ACME domain or the public URL's
  host, with the classic port.
- At shutdown the gateway stops (10 s at most) before the sessions do. The
  stop signal itself has already closed every session's connection with
  205, the in-server ones of classic clients included (see "Signals"); in
  Go the gateway stops before the WebTransport sessions close, so there a
  browser can still hear the classic users leave. Either way no browser
  hears anyone removed before its own close.
- The harness tests in `tests/restart.rs`, `tests/tls_bin.rs` and
  `tests/relay_bin.rs` start the binary with `-mumble-classic=false`: the
  classic default port is the same for every run, and tests run side by
  side.

## Choosing the binary

`scripts/rust-port/server-bin.sh` is the one place that maps a choice to a
path: `NEO_SERVER_BIN=<path>`, else `SERVER_IMPL=rust` (`core/target/release/mumble-neo`,
or under `CARGO_TARGET_DIR`), else Go (`server/bin/mumble-neo`). With neither
variable set the answer is the Go binary. `server-bin.sh --build` builds the
chosen one. The Rust build is stamped as the Makefile stamps the Go one:
`git describe --tags --always --dirty` and the 7-digit commit of the tree
(`VERSION` / `COMMIT` or `MUMBLE_NEO_VERSION` / `MUMBLE_NEO_COMMIT` override
them), so `-version`, `/healthz` and `/api/v1/info` name the source the
binary was built from, and a Go and a Rust binary of one tree agree.
`NEO_WEB_DIST=<dir>` embeds a web build from elsewhere than `server/web/dist`.

The harnesses take the binary from this resolver (`scripts/lib/neo-server-bin.sh`):
`NEO_SERVER_BIN=<rust binary> E2E_TARGET=relay-e2e.mjs web/integration/run.sh`
runs a browser suite against the Rust server.

### The Go integration suite against a binary

`server/test/integration` runs against the binary `NEO_SERVER_BIN` names
when it is not this tree's Go binary:

    cd server && NEO_SERVER_BIN=<rust binary> go test -count=1 -p 1 ./test/integration/ -run '^TestRelay'

`neotest.Start` (`server/internal/neotest/binary.go`) then starts the binary
as a child in its own process group, for each test: the test's
`config.Config` as flags (every field that differs from `config.Default`,
through `config.RegisterFlags`), a fresh data directory, free 127.0.0.1 TCP
and UDP ports, `-log-level info`. It is ready when `/healthz` answers 200;
the URL and the QUIC certificate hashes come from `/api/v1/info`, the relay
certificate from the TLS handshake, the admin bootstrap token from the log.
`Restart` and `Kill` send SIGTERM (SIGKILL to the group after 15 s); a
binary that crashed or did not stop cleanly fails the test. `Sessions` reads
`/healthz`. Unset, the suite runs Go in-process as before.

Four tests read the Go video relay's internals (`Manager().Video()`) and
skip against a binary, saying "needs in-process Go internals":
`TestCameraGrid` and `TestScreenShareSharerLeaves` (the viewer and share
lists), `TestCameraViewerCap` and `TestScreenShareLayers` (a viewer's layer
state). What they deliver to clients is covered by the tests that run.

### Test-only transport knobs (`testknobs.rs`)

The Go tests change a few transport settings in-process
(`transport.Options`, the classic gateway's connect rate) that have no flag,
in Go or here. Every test client dials from 127.0.0.1, so the per-IP connect
rates must be lifted, and some tests shorten the idle timeout or tighten the
rate and the unauthenticated cap. The binary reads them from the
environment, and only when `NEO_TEST_KNOBS=1` is set too, so that a stray
variable cannot weaken a production server's limits:

| Variable | Replaces |
| --- | --- |
| `NEO_TEST_CONNECT_RATE`, `NEO_TEST_CONNECT_BURST` | new WebTransport and relay sessions per second per IP (2, burst 10) |
| `NEO_TEST_MAX_UNAUTHENTICATED` | sessions in their handshake (100) |
| `NEO_TEST_IDLE_TIMEOUT` | the QUIC and relay idle timeout (30 s; a Go duration) |
| `NEO_TEST_KEEP_ALIVE` | the QUIC keepalive and relay PING interval (10 s) |
| `NEO_TEST_CLASSIC_CONNECT_RATE`, `NEO_TEST_CLASSIC_CONNECT_BURST` | new classic TLS connections per second per IP (2, burst 10) |

With `NEO_TEST_KNOBS=1` each knob in effect is logged at WARN at the start
("test knobs in effect: ... never enable NEO_TEST_KNOBS on a real server");
a value that does not parse (or is 0) stops the start with exit 1. Without
it, set `NEO_TEST_*` variables change nothing and are named in a WARN line
("test knobs ignored"). Tests: `testknobs::tests` and
`relay_bin.rs` `the_test_knobs_act_only_when_enabled`.

### WebTransport wire details the Go suite found

Running the suite against the Rust binary found three differences from Go's
webtransport-go server, fixed in the vendored `wtransport`
(`core/vendor/wtransport/PATCH.md`) and in `quic.rs`:

- SETTINGS: the server now also sends `SETTINGS_WT_ENABLED`,
  `SETTINGS_WT_MAX_SESSIONS` (Safari needs it) and the
  `SETTINGS_WT_INITIAL_*` limits, and takes a CONNECT whose `:protocol` is
  draft 15's `webtransport-h3`; webtransport-go's client refused the server
  before.
- Closing a session sends a CLOSE_WEBTRANSPORT_SESSION capsule with the
  close code and reason (`Connection::close_session`), as Go does, instead
  of closing the QUIC connection with the code: clients, a browser's
  `WebTransport.closed` included, saw a connection error, not 205 "server
  shutting down" or the other `Remove` codes. The QUIC connection closes
  once the peer ended its side (at most 3 s later); the session itself ends
  at once, as Go's does: `quic::Session::closed` resolves and the session
  layer stops reading its control stream (`read_control`), so the admitted
  count drops before the client has read the capsule.
  `wtransport::Connection::closed` reports a capsule close as
  `ApplicationClosed` with its code and reason.
- Stream reset and STOP_SENDING codes are mapped into HTTP/3's WebTransport
  range (`quic::stream_error_code`), as webtransport-go and browsers do;
  raw codes (0x13 for a refused 0x05 stream) could not be read by them.

## The parity command

`scripts/rust-port/parity.sh` starts the reference (Go) and the candidate
(Rust) and compares, case by case, what they print and answer. It reports,
and exits 0, unless `PARITY_STRICT=1`.

| Run | Result |
| --- | --- |
| Go vs Go (`PARITY_CAND_BIN=server/bin/mumble-neo`) | 12 of 12 pass |
| Go vs Rust, both built from one tree (version from git) | 12 of 12 pass |

`api-info` matches key for key, including the explicit `backend` field
whose value identifies each binary. The comparison normalizes that value.
The `relay` and `certNotAfter` fields match under the parity rules, and
so does the build id of the embedded client (`ui`). `spa-root` (the embedded
`index.html`, headers and all) passes. Normalised before comparing:
`uptime_s`, the certificate hashes, the value of `certNotAfter` (each server
makes its own certificate) and the port in `/api/v1/info`. Binaries built
from different trees differ in the version cases, as they should.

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
  `Content-Range: bytes */size`); several ranges are a `206`
  `multipart/byteranges` body as Go's `mime/multipart` writes it (a random
  60-hex-digit boundary, each part's `Content-Range` and the file's
  `Content-Type`), and ranges that add up to more than the file are ignored
  (the whole file, `200`); `412` keeps the headers set so far;
  **`307`** (not 301) for a path that is not clean (`/a/../b`, `//x`) and for
  `/api`, with a body only for GET, a `Content-Type` for GET and HEAD, and
  only `Location` for other methods; `400` for a bad `%` escape (no
  `Content-Length`, as Go's own); `HEAD` as `GET` without the body; no
  `Content-Length` on `204`, `304` and the redirect to a HEAD.
- **A gzipped file has the file's type.** Go used to let `ServeContent`
  sniff the compressed bytes when the extension is not in its table, so a
  gzipped `.txt` or `.map` went out as `application/x-gzip` beside
  `Content-Encoding: gzip` in the Go image (distroless, no mime database),
  and a browser offered `/THIRD_PARTY_NOTICES.txt` as a download. Both
  servers now set the type of the uncompressed file first (Go: `serveFile`
  and `TestSPAGzipKeepsTheFileType`), so the answers are the same.
- **`/api/v1/info`.** Go's fields in Go's order: `name`, `version`, `backend` (`go` or `rust`),
  `protocol`, `webtransport` (`url` from `-public-url` or the `Host`
  header, `certHashes`, `certNotAfter`), `relay`, `passwordRequired`,
  `maxUsers`, and `ui`, the build id from `ui-build.json` (read once; absent
  when missing, malformed, over 64 characters or with a character outside
  `[0-9A-Za-z_-]`). CORS `*`, `OPTIONS` answers `204`. `/healthz` counts the
  live sessions of both transports in `sessions`.

## The web parity command

`scripts/rust-port/web-parity.sh` writes a fixture web client (index, hashed
assets, wasm, woff2, source map, notices, a build id, a 10-byte file with
fixed times), starts the Go and the Rust server on it with `-web-dir`, and
sends 94 requests to both: the health and info endpoints with every method,
routes, files, missing assets, path cleaning, bad escapes, gzip and its
`q` values, single and multiple ranges, the conditional headers, and the
relay's refusals and upgrade. It compares the status, every header but `Date`
and `Connection`, and the body. It reads no build output of the real client
and runs no browser.

Result, both binaries built from one tree: **94 of 94** identical. Normalised,
and listed by the script: the values of `certHashes` and `certNotAfter` and
the `Content-Length` of `/api/v1/info` (each server's certificate and port),
the port in `Alt-Svc`, the random multipart boundary (same length in both),
and the bytes of a gzip (the compressors differ; the decompressed body is
compared). `ws-handshake-parity.sh`: 62 of 62.

What the web client needs from the server, from `web/src`: `GET /api/v1/info`
(`contracts/api.ts`, `net/info.ts`, the update check in `update/controller.ts`,
the server info dialog), `GET /healthz` (the admin overview), the app and its
hashed assets under `/assets/` (the wasm must be `application/wasm`),
`/THIRD_PARTY_NOTICES.txt`, and the relay and WebTransport endpoints to join a
server. All are served and compared.

In a browser, against a fresh release binary with the real web build
embedded (`NEO_WEB_DIST`, no `-web-dir`):

- `scripts/rust-port/embedded-ui.test.mjs`: the page, its build id, every
  script and style (`200`, the right type), `/api/v1/info`, no console error
  or failed request: all 16 checks pass.
- `relay-e2e` (`web/integration/relay-e2e.mjs` through `run.sh`, Caddy in
  docker for scenarios 4 and 5): every check passes, all six scenarios:
  joins, voice, chat, the transport switches and recoveries, the avatar
  uploaded through Caddy and seen by the other browser (blob streams, see
  "Blob streams" under "Sessions" above), and the address check behind the
  proxy (the join line is Go's slog form, `msg="user joined" … addr=…`,
  which the suite reads).

## Tests

`cd core && cargo test -p neo-server`: flag parsing, the cases of Go's
`handler_test.go` (health, info, build id, the app, security headers, gzip),
the `net/http` behaviours above, the embedded build against the file on disk,
a real TLS round trip of the server and the probe on an ephemeral port, and
the store tests (`storage.md`). The classic gateway's tests are listed in
`classic.md`; `tests/classic_bin.rs` starts the binary and joins it as a
classic client.
