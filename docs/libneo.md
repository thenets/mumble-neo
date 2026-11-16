# libneo: the C ABI of the native macOS client's protocol core

The native macOS app (`macos/`) does its networking through **libneo**:
mumble-neo's Go protocol stack built as a static C library
(`server/cmd/libneo`, `go build -buildmode=c-archive`) and shipped as
`macos/Frameworks/LibNeo.xcframework` (module `LibNeo`).

The split:

- **Go (libneo)** owns all networking, all end-to-end encryption state, voice
  sealing and framing, blobs, and request ids.
- **Swift** owns audio and Opus, the UI and all UI state (the roster is
  rebuilt from forwarded `ServerMessage`s), settings, the identity key, the
  TOFU pins, voice-target resolution, and restoring its own session state
  after a reconnect.

The contract has three parts:

- [`server/cmd/libneo/libneo.h`](../server/cmd/libneo/libneo.h): functions,
  callbacks, the voice frame struct and the constants.
- [`proto/libneo/v1/libneo.proto`](../proto/libneo/v1/libneo.proto): the
  payloads of the byte buffers. Swift gets them from `NeoProto`.
- This page: what each one means.

The implementation is in `server/internal/libneo`, which is pure Go and
unit-tested against an in-process server. `server/cmd/libneo` holds only the
cgo exports.

## Rules

- **Buffers.**
  - Every input is a pointer and a length, and Go copies it before the call
    returns.
  - A buffer passed to a callback is valid only during that call: copy what
    you keep.
- **`on_event`.**
  - It runs on one dispatcher thread per client, in order. Behind it is a
    queue of 4096 events.
  - These events are **never dropped**: `STATUS`, `SERVER_MESSAGE`, a
    blob's `header` event and its last `done` or `error` event. When the
    queue is full, the network goroutines wait, so a slow app pushes back on
    the server rather than losing roster updates.
  - These events **may be dropped** when the queue is full: `STATS`, `LOG`
    and blob `progress`. The count is in `Stats.events_dropped`, and a WARN
    `LOG` reports it once the queue drains.
- **`on_voice`.**
  - It may run on several threads at once: the datagram reader, each
    fallback stream reader, and the control reader when it releases frames
    that were held for their key.
- **`sign`.**
  - It runs on a Go thread, twice per connection attempt: first the
    handshake transcript, then the E2EE agreement key.
  - It must answer promptly and never wait on the main thread.
  - Return 0 and 64 bytes of r‖s (CryptoKit's
    `P256.Signing.ECDSASignature.rawRepresentation`). Any other return fails
    the attempt with `error_code` `"sign-failed"` (fatal).
- **Callbacks.**
  - They must never block, and never call back into libneo (in particular
    never `neo_client_free`).
  - Go holds no lock while calling them.
  - Plan for Swift: events go into an `AsyncStream` consumed on the main
    actor; voice goes into a lock-protected inbox.
- **Real-time threads.** Never call libneo from a Core Audio thread: the
  render and IO procs must not call `neo_send_voice`. A TX thread does.
- **Panics.** A Go panic behind any function is recovered. The call returns
  `NEO_EPANIC`, and a `LOG` event at ERROR carries the stack.
- **Lifetime.** `neo_client_free` waits until no callback is in flight.
  After it returns, no callback for that client ever runs again, so `ctx`
  may be released.

## Result codes

Negative values are errors. Functions that create something return the new
id (`> 0`).

| Code | Value | Meaning |
|---|---|---|
| `NEO_OK` | 0 | Success. |
| `NEO_EINVAL` | -1 | A null pointer, a bad length, a buffer that does not parse as the expected message, or an argument out of range. |
| `NEO_EBADHANDLE` | -2 | No live client has this handle. Handles are never reused. |
| `NEO_ENOTIMPL` | -3 | Reserved. No function returns it any more. |
| `NEO_EWAIT` | -4 | Dropped, not sent: a voice frame the transport or E2EE cannot take now, or a message when the control queue (1024) is full. |
| `NEO_ENOTSYNCED` | -5 | `neo_send_voice` with no connected session, or before E2EE has its connection. |
| `NEO_ESTATE` | -6 | The call does not fit the state: `neo_send` or `neo_blob_*` while not connected, or `neo_retry_now` while not reconnecting. |
| `NEO_EPANIC` | -7 | The core panicked; see the LOG event. |
| `NEO_ECLOSED` | -8 | The client is being freed. |

## Functions

### `const char *neo_version(void)`

Returns `"libneo <version> (protocol 2, go<ver> <os>/<arch>)"`. The string
has static storage: never free it.

### `neo_handle neo_client_new(const uint8_t *cfg_pb, size_t cfg_len, const neo_callbacks *cb)`

- `cfg_pb` is a `libneo.v1.ClientConfig`. An empty buffer is a valid, empty
  config.
- `cb` is copied. `cb->ctx` must stay valid until `neo_client_free`
  returns.
- The first event is always a `STATUS` in `PHASE_IDLE`.
- Returns the handle (`> 0`), or `NEO_EINVAL` for a null `cb` or a config
  that does not parse.

`ClientConfig` fields:

| Field | Meaning |
|---|---|
| `client_name` | `Hello.client_name`. Empty means `"Mumble Neo for Mac"`. |
| `client_version`, `os` | Sent in Hello. They show in other users' `UserStats`. |
| `capabilities` | Hello capabilities. `e2ee-audio-v1` is always added and `screen-share-v2` is always removed: the core cannot carry video yet. |
| `identity_spki` | The 91-byte DER SPKI of the P-256 identity (CryptoKit `derRepresentation`). Required to connect. The private key never leaves Swift. |
| `log_level` | The lowest `LOG` level delivered. Default INFO. |

### `int32_t neo_connect(neo_handle h, const uint8_t *opts_pb, size_t opts_len)`

`opts_pb` is a `libneo.v1.ConnectOptions`. The call is asynchronous and
returns at once.

- **Running connection.** A connection that is already running or
  reconnecting is stopped first (with no IDLE status) and replaced.
- **Errors.** `NEO_EINVAL` for:
  - no address;
  - a pin that is not 32 bytes;
  - `ClientConfig.identity_spki` that is not a canonical P-256 SPKI (a LOG
    event says so).

`ConnectOptions` fields:

| Field | Meaning |
|---|---|
| `address` | `host`, `host:port` or `https://host[:port]`. Without a port, both get `443`, as in a browser and desktop-tauri; a server on its own default port is given as `host:8443`. IPv6 is written `[::1]:8443`. |
| `username`, `password`, `tokens` | `Authenticate`. |
| `link_code` | `Authenticate.key_link_code`. The first successful join spends it, and reconnects don't send it again. |
| `admin_token` | `Authenticate.admin_bootstrap_token`, the server's one-time admin bootstrap token: it registers this identity into root's admin group. Spent like `link_code`: reconnects don't send it again. |
| `transport` | `TRANSPORT_AUTO` races QUIC against the relay. `TRANSPORT_QUIC` and `TRANSPORT_RELAY` dial only that path (the forced relay reports `fallback_reason` "forced"). |
| `pinned_cert_sha256` | TOFU pins: the SHA-256 of the HTTPS leaf certificate's DER, 32 bytes each. See [Trust](#trust-tofu). |
| `e2ee` | **Always true in the app.** Off only for tests: voice then goes unencrypted, which the server and peers refuse. |
| `auto_reconnect` | Reconnect after a non-fatal loss. When off, a loss after `CONNECTED` ends in `FAILED`. |

What one attempt does, in order:

1. **`STATUS CONNECTING`.** `GET https://<address>/api/v1/info` (8 s
   timeout, validated like the web client's `parseInfo`). This is fetched
   again on every attempt, because the dev QUIC certificate rotates.
2. **Dial.** Happy eyeballs, as `web/src/net/dial.ts` does it:
   - QUIC (WebTransport) starts at once, pinned by the info's `certHashes`
     under the browser rules (ECDSA, at most 14 days).
   - The relay (`wss://…/neo/v1/ws`, the same HTTPS trust as the info fetch)
     joins after 2.5 s, or at once if QUIC fails.
   - The first one ready wins, and a late loser is closed.
   - No `Origin` header is sent; the server accepts non-browser clients.
3. **`STATUS HANDSHAKING`** (`transport` and `fallback_reason` set). The
   core sends Hello and reads ServerHello. It forwards ServerHello as a
   `SERVER_MESSAGE`. Then it calls `sign` twice and sends Authenticate.
4. **`STATUS SYNCING`.** The snapshot arrives. Each message is forwarded as
   a `SERVER_MESSAGE`: ServerConfig, ChannelState…, UserState…, then
   ServerSync.
5. **`STATUS CONNECTED`** (`session` and `server.config` set). Pings (every
   5 s), `STATS` (every 1 s) and voice start.

### `int32_t neo_disconnect(neo_handle h)`

Closes the session (close code 0), stops reconnecting and cancels transfers.
It waits for the connection's goroutines. A `STATUS PHASE_IDLE` follows
unless the client was idle already. Always returns `NEO_OK`.

### `int32_t neo_retry_now(neo_handle h)`

In `PHASE_RECONNECTING`, skips the rest of the backoff and starts the next
attempt now. Call it when the network comes back (NWPathMonitor) or the
system wakes. In any other phase it returns `NEO_ESTATE`.

### `int32_t neo_client_free(neo_handle h)`

Disconnects, waits until no callback is in flight, and frees the client.
Queued events that were not delivered are discarded. The handle is invalid
afterwards, and a second free returns `NEO_EBADHANDLE`. Never call it from a
callback.

### `int64_t neo_send(neo_handle h, const uint8_t *client_msg_pb, size_t len)`

Sends one `neo.v1.ClientMessage` on the control stream.

- **Request id.** The core overwrites its `req` with a fresh id (`> 0`) and
  returns that id. The reply, if any, comes as a `SERVER_MESSAGE` with the
  same `req`: a `Result` or a typed reply such as `Pong` or `UserStats`.
- **No blocking.** It never blocks: the message is queued for the control
  writer.
- **Errors:**
  - `NEO_EINVAL`: no body, or a Hello or Authenticate (the core runs the
    handshake).
  - `NEO_ESTATE`: not connected.
  - `NEO_EWAIT`: the queue is full; nothing was sent.
- **`VoiceTargetSet`.** Sending one also makes that target's E2EE audience
  follow the new definition at once (docs/e2ee.md section 4.2), so a
  narrowing takes effect before the server answers. Its `Result` settles
  it: a refusal goes back to the previous definition. Resolve targets
  (sessions, channels) in Swift and send the `VoiceTargetSet` before sending
  voice to that target: until one has gone out in this session, voice to
  the target is refused with `NEO_EWAIT`.
- **After a reconnect.** Session ids change, and the server forgets voice
  targets, listening channels and self state. Re-send whatever Swift
  restores.

### `int32_t neo_send_voice(neo_handle h, uint8_t target, uint16_t seq, uint8_t flags, const float *pos, const uint8_t *opus, size_t opus_len)`

Seals one Opus frame under the target's E2EE stream key and queues it.

- **Arguments:**
  - `target`: 0 is your channel, 1–30 a `VoiceTargetSet` id, 31 loopback
    (the server echoes it to you alone, with context 31).
  - `seq`: in 10 ms units, +2 per 20 ms frame. It wraps.
  - `flags`: `NEO_VOICE_TERMINATOR` marks the last frame of a talk spurt.
    Send it with empty Opus, twice, as the web client does.
    `NEO_VOICE_POSITIONAL` means `pos` holds x, y, z.
  - `pos` must be non-null exactly when `NEO_VOICE_POSITIONAL` is set.
- **Opus.** It must be **one 20 ms packet**: recipients check the TOC after
  decrypting and drop anything else.
- **Positions.** They are sealed too. The server keeps them only between
  users in the same positional context (`UserStateChange.plugin_context`).
- **Sealing order.** Sealing happens on the calling thread, so call it from
  one TX thread in send order.
- **Sending.** The frame then goes as a datagram if it fits (1000 bytes, or
  the server's smaller `max_voice_datagram`). Otherwise it goes on the
  reliable 0x03 fallback stream.
- **Returns:**
  - `NEO_OK`: queued.
  - `NEO_EWAIT`: dropped. The 16-frame queue is full, or E2EE has no key it
    may use for this stream yet (just after someone left the audience), or
    the target (1–30) has had no `VoiceTargetSet` in this session (one with
    no targets counts: it is an explicit "nobody").
    Drop the frame and send the next one normally.
  - `NEO_ENOTSYNCED`: not connected.
  - `NEO_EINVAL`: bad arguments.
- **Speaking alone.** With nobody in the audience, frames are still sealed
  and sent.

### `int64_t neo_blob_get(neo_handle h, const uint8_t hash[32])`

Fetches a blob on a 0x01 stream. Returns a transfer id (`> 0`), or
`NEO_ESTATE` when not connected. See [BLOB](#blob-libneov1blobevent) for its
events. The bytes are checked against the hash. The largest blob accepted is
256 MiB.

### `int64_t neo_blob_put(neo_handle h, const uint8_t *put_pb, size_t put_len, const uint8_t *bytes, size_t bytes_len)`

Uploads `bytes` with a `libneo.v1.BlobPut` (`purpose`, `target_id`, `mime`).
The core computes the size and SHA-256. Returns a transfer id, `NEO_EINVAL`
(no bytes, or a bad `put`) or `NEO_ESTATE`. The server checks the purpose
against the MIME type: avatars and attachments must be images.

### `int32_t neo_blob_cancel(neo_handle h, int64_t transfer_id)`

Cancels a queued or running transfer. Its last event is an `error` with
`cancelled = true`. Returns `NEO_EINVAL` for an unknown or finished id.

At most **4 transfers** run at once. The others wait their turn and can be
cancelled while they wait. Every transfer ends with an error when its
session ends; nothing is retried.

### `int32_t neo_set_log_level(neo_handle h, int32_t level)`

Sets the lowest `NEO_LOG_*` level delivered (1 DEBUG to 4 ERROR). Returns
`NEO_EINVAL` for anything else.

### `int32_t neo_debug_echo(neo_handle h, const char *text)`

For tests: queues a `LOG` event `"echo: <text>"` at any log level.

## Events (`on_event(ctx, kind, pb, len)`)

### STATUS (`libneo.v1.Status`)

A STATUS is posted on every phase change and every failed attempt.

| Field | Meaning |
|---|---|
| `phase` | See the table below. |
| `attempt` | 1 for the first try after `neo_connect`, and +1 for each reconnect attempt. In `RECONNECTING` it is the number of the attempt to come. |
| `error`, `error_code` | Set on `FAILED` and `RECONNECTING`. `error` is a human message. `error_code` is the web client's ClientError code: `wrong-password`, `name-invalid`, `name-taken`, `banned`, `identity-rejected`, `registered-only`, `invalid-link-code`, `server-full`, `rate-limited`, `kicked`, `session-replaced`, `protocol-mismatch`, `protocol-error`, `unimplemented`, `unreachable`, `untrusted-cert`, `sign-failed` or `closed`. Use it to pick the join-form field to highlight, as `web/src/contracts/errors.ts` does. |
| `close_code` | The session close code (docs/protocol.md section 7): 100+RejectReason for a refused handshake (also when the `Reject` frame arrived), 200+RemoveReason for a removal, 0 otherwise. |
| `fatal` | True when retrying cannot help, so the core did not retry. |
| `ban_expires_unix` | For `banned` from a Reject: when the ban ends. 0 means permanent. |
| `transport`, `fallback_reason` | The path in use, or the last one tried, and why it is the relay. |
| `retry_in_ms` | In `RECONNECTING`: the backoff, `min(500·2^n, 15000)` ms ±20 %, where `n` counts failures since the last sync. |
| `session` | Our session id, once `CONNECTED`. |
| `server` | `ServerInfo`: from the info fetch on (with the QUIC `cert_hashes` and `cert_not_after_unix`, for display). `session_protocol` and `config` are added at `CONNECTED`. |
| `untrusted_cert` | Set when the attempt failed on the HTTPS certificate. See [Trust](#trust-tofu). |

The phases:

| Phase | Meaning |
|---|---|
| `IDLE` | Created, or after `neo_disconnect`. |
| `CONNECTING` | Info fetch and dial. |
| `HANDSHAKING` | Transport up. **Reset the roster here**: the `SERVER_MESSAGE`s that follow rebuild it, from ServerHello and the snapshot up to ServerSync. |
| `SYNCING` | Authenticate sent; the snapshot is arriving. |
| `CONNECTED` | Comes after the ServerSync `SERVER_MESSAGE`. Usable: send, voice, blobs. Re-apply your own state now (targets, listening, self mute). |
| `RECONNECTING` | Lost after a sync. The next attempt starts after `retry_in_ms`, or at once on `neo_retry_now`. |
| `FAILED` | The connection loop has stopped. This happens on any failure **before the first `CONNECTED`** of a `neo_connect` (as in the web client, the join screen shows it and the user retries), on a fatal error, or on any loss with `auto_reconnect` off. Nothing more happens until the next `neo_connect`. |

These are fatal, as in the web client:

- the reject reasons wrong version, invalid name, wrong password, name in
  use, banned, bad signature (`identity-rejected`), registered-only and bad
  link code;
- the remove reasons kicked, banned and replaced;
- close code 4;
- an untrusted certificate, a protocol mismatch, and a failing `sign`.

Everything else is retriable: server full, rate limited, timeouts, server
shutdown (205), lost connection, three unanswered pings.

### SERVER_MESSAGE (raw `neo.v1.ServerMessage`)

Every message from the server, in order, after the core has applied it to
its E2EE state. The exceptions:

- E2EE-internal messages (`E2eeSenderKey`, `E2eeKeyRequest`) are not
  forwarded;
- neither are the replies to the core's own requests: its pings' `Pong`, and
  the `Result`s of its key distributions.

Replies to your `neo_send` carry your `req`. Deltas carry `req` 0.

### STATS (`libneo.v1.Stats`)

Posted once a second while `CONNECTED`. The counters restart with each
connection.

| Field | Meaning |
|---|---|
| `transport` | The path in use. |
| `rtt_ms`, `rtt_var_ms` | Datagram ping RTT, smoothed as in RFC 6298. It falls back to the control RTT until a ping datagram comes back. On loopback it rounds to 0. |
| `control_rtt_ms` | The last control Ping/Pong. |
| `voice_sent` | Frames queued. |
| `voice_received` | Frames that arrived, before decryption. |
| `voice_dropped_send` | Frames refused with `NEO_EWAIT`. |
| `voice_undecryptable` | Frames dropped by E2EE (bad, replayed, unknown key) or unparseable. |
| `voice_via_stream` | Frames over the fallback streams, both directions. |
| `bytes_sent`, `bytes_received` | Approximate: control, voice and blob payloads. |
| `events_dropped` | Events dropped because the queue was full. |
| `connected_us` | Microseconds since `CONNECTED`. |
| `server_dgram_recv`, `server_dgram_lost` | The server's view of our datagrams, from the last Pong. |

### BLOB (`libneo.v1.BlobEvent`)

Every event carries `id` (the transfer id), `hash`, `mime` and `size` as far
as they are known. For a put, `hash` is the content's SHA-256 from the start
and the server's hash at `done`.

A get sends:

- one `header` (mime and size now known; never dropped);
- `progress{transferred}`, at most every 50 ms, plus 0 and the end (may be
  dropped);
- then `done{data}` (the verified bytes) or `error`.

A put sends:

- `progress`;
- then `done{}` or `error`.

`error` is `{code, message, cancelled}`:

- `code` is the server's (`CODE_NOT_FOUND`, `CODE_PERMISSION_DENIED`,
  `CODE_INVALID_ARGUMENT`, …), or `CODE_UNSPECIFIED` for a local or
  transport failure;
- `cancelled` is set after `neo_blob_cancel`;
- `message` is `"the connection was lost"` when the session ended.

`done` and `error` are always the last event of a transfer, and never
dropped.

### LOG (`libneo.v1.Log`)

`{level, message, subsystem, time_unix_us}`.

- Subsystems: `abi` (panics, queue overflow, the echo), `session` (attempt
  results, config problems) and `e2ee` (warnings such as a peer whose key
  changed mid-session).
- Key material is never logged.

## Voice in (`on_voice(ctx, const neo_voice_frame *f)`)

`on_voice` is called once per frame that decrypted. All pointers are valid
only during the call.

| Field | Meaning |
|---|---|
| `sender` | The sender's session id. |
| `context` | `NEO_CONTEXT_NORMAL` 0, `SHOUT` 1, `WHISPER` 2, `LISTEN` 3, `LOOPBACK` 31. |
| `flags` | `NEO_VOICE_TERMINATOR` (with empty Opus), `NEO_VOICE_POSITIONAL` (`pos` non-null). |
| `seq` | The sender's sequence number, in 10 ms units. |
| `pos` | x, y, z (metres; x right, y up, z forward), or NULL. |
| `opus`, `opus_len` | One decrypted 20 ms Opus packet. Empty for a terminator. |
| `recv_mono_ns` | The receive time on `CLOCK_UPTIME_RAW`: the clock behind `mach_absolute_time()` and `clock_gettime_nsec_np(CLOCK_UPTIME_RAW)`; on Windows, `QueryPerformanceCounter` in nanoseconds (WASAPI's QPC positions, .NET's `Stopwatch.GetTimestamp`). Compare it with the audio timestamps for playout. Frames that were held for their key carry the time they were released. |
| `via_stream` | 1 when it came on the 0x13 fallback stream. |

Frames that overtook their sender key are held by the E2EE client for up to
2 s and delivered when the key arrives, possibly out of order: the reorder
stage handles that. Frames that fail any check are dropped and counted in
`voice_undecryptable`.

## Trust (TOFU)

The policy is `desktop-tauri/src/trust.rs`'s.

- **The HTTPS certificate**, for the info fetch and the relay:
  - A certificate the system verifies for the host is accepted silently.
  - Otherwise, one whose SHA-256 is in `ConnectOptions.pinned_cert_sha256`
    is accepted.
  - Otherwise the attempt fails with `FAILED`, `fatal`,
    `error_code: "untrusted-cert"` and `untrusted_cert` set:
    - `sha256`: the hash to pin;
    - `der`: the certificate itself;
    - `subject`, `dns_names`, `ip_addresses` and `not_after_unix`, for
      display;
    - `reason`: `"self-signed"`, `"expired"`,
      `"issued by an unknown authority"`, …;
    - `pin_mismatch`.
- **Without pins** (`pin_mismatch = false`): ask the user, showing the
  fingerprint. On "trust", store the pin for the address and `neo_connect`
  again with it.
- **With pins** (`pin_mismatch = true`): the server presents a different
  certificate from the one the user trusted. Warn loudly and do not offer a
  one-click trust; the user must forget the server first, as `trust.rs`
  requires.
- **The QUIC certificate** is never pinned: it rotates. It is accepted when
  the info, fetched over the trusted HTTPS connection, lists its hash.
  Without `certHashes` (a CA certificate), the system verifies it.

## E2EE

The core runs `internal/e2ee/client`, the same state machine as the web
client's `web/src/e2ee/e2ee.ts`:

- a fresh agreement key per connection, announced in Authenticate and signed
  through `sign` (`AnnounceSigned`);
- peers verified against the roster;
- sender keys made, distributed and rotated lazily;
- held frames, and key requests.

Swift sees none of it: it gets plaintext Opus in `on_voice`, and its
`neo_send_voice` frames are sealed for the right audience. The safety
numbers and the encryption details dialog work from the forwarded
`UserState`s (fingerprint, `e2ee_key`).

## Testing

- `cd server && go test ./internal/libneo/...` runs the facade against
  `internal/neotest` and a `neoclient` peer with E2EE on. It covers:
  - QUIC, the forced relay, forced QUIC, and the fallback when QUIC is
    unreachable;
  - reconnect after a server restart, and `neo_retry_now`;
  - fatal codes;
  - TOFU;
  - a wrong signature;
  - blobs;
  - E2EE voice both ways on both transports, including positions,
    terminators and a whisper through a voice target;
  - free waiting for a callback in flight.

  Add `-race` for the race detector.
- `cd server && go test -run TestCSmoke -v ./cmd/libneo` (macOS, not with
  `-short`) builds the c-archive, compiles
  `server/cmd/libneo/testdata/smoke.c` against `libneo.h` and runs it
  against a test server. The C program uses the real ABI:
  - it signs with Security.framework, converting DER to r‖s as the app
    will;
  - it connects, reads events, sends, and frees while a callback is in
    flight.

  It runs inside the `go` gate suite on a Mac.
- `make macos-libneo` builds the xcframework, then compiles and runs
  `server/cmd/libneo/testdata/abi_check.c`. That checks every prototype
  links and checks the answers of a client that is not connected.
