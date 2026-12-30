# libneo and the native client C ABI

The macOS, iPhone, watchOS, Windows, Linux and Android protocol apps use
**libneo**, the Rust client core in [`core/`](../core/Cargo.toml).
Their debug and release builds all
compile it from the Rust sources and the protocol schemas in `proto/`.
App builds, packages and app tests use the Rust library. The Go library in
`server/cmd/libneo` is kept for reference comparisons in `make rust-interop`.

## The contract

Everything an app needs to call libneo is checked in under
[`core/neo-ffi/include`](../core/neo-ffi/include):

- [`libneo.h`](../core/neo-ffi/include/libneo.h): the functions, the
  callback and frame structs and the constants (result codes, event kinds,
  log levels, voice flags, targets and contexts, camera flags and limits).
- [`module.modulemap`](../core/neo-ffi/include/module.modulemap): the
  Clang module `LibNeo` that Swift imports (`import LibNeo`).
- [`proto/libneo/v1/libneo.proto`](../proto/libneo/v1/libneo.proto): the
  payloads of the byte buffers. Swift gets them from `NeoProto`, C# from
  `Neo.Proto` and Kotlin from the Android build's generated code.
- This page: what each one means.

The watch slices add the private host transport of
[`core/neo-ffi/watch_host.h`](../core/neo-ffi/watch_host.h)
(`neo_watch_client_new`, `neo_watch_complete`; see [watchOS](watchos.md)).

Two checks keep the header equal to the Rust exports:

- `core/interop/check-signatures.sh` generates the declarations with
  cbindgen (`core/neo-ffi/cbindgen.toml`) and compares every function,
  typedef and struct field with `libneo.h` through Clang's AST. It needs
  `cbindgen` 0.29.4 (`cargo install cbindgen --locked --version 0.29.4`);
  CI installs it.
- `core/neo-ffi/scripts/abi-check.sh` compiles
  [`core/neo-ffi/tests/abi_check.c`](../core/neo-ffi/tests/abi_check.c)
  against `libneo.h`, links it with the Rust shared library and runs it:
  every prototype links with its exact type, the constants and the struct
  layouts are the ones the Swift and C# bindings copy, and a client that is
  not connected answers as this page says. `dotnet/scripts/native.sh` runs
  it against the library it stages for the host.

The ABI is the one the Go library had: the same symbols, signatures,
struct layouts, constants, events and protobuf payloads, so the apps'
bindings, their settings, identity keys and certificate pins carry over
unchanged.

## Building

Install stable Rust (rustup) with rustfmt and Clippy. The
[platform build instructions](../core/scripts/README.md) list the Rust
targets of each platform, the pinned watchOS nightly and the .NET
toolchains.

| App | Build | libneo comes from |
|---|---|---|
| macOS | `make macos`, `make macos-test`, `make macos-dist` | `macos/scripts/libneo-rs.sh`: `macos/build/libneo-rs/LibNeo.xcframework`, arm64 (plus x86_64 with `UNIVERSAL=1`, as `macos-dist` sets) |
| iPhone | `make ios`, `make ios-test`, `make ios-e2e`. For a Release build, run `make ios-libneo ios-project` and select Release in the generated `ios/MumbleNeo.xcodeproj`. | the same script with `IOS=1` adds the iOS device and simulator slices |
| watchOS | `make watch`, `make watch-test`, `make watch-e2e`. For a Release build with the watch companion, run `make watch-project` and select Release in `ios/MumbleNeoCompanion.xcodeproj`. | the same script with `IOS=1 WATCH=1` adds arm64 and arm64_32 watchOS and the arm64 watch simulator, built with the nightly in `core/watch/rust-toolchain.toml` (`-Z build-std`) and without the `native` feature |
| Windows, Linux (.NET) | `make dotnet-native`, `make dotnet-test`, `make windows`, `make linux`. For packages, use `make windows-dist` or `make linux-dist`. | `dotnet/scripts/native.sh` calls `dotnet/scripts/libneo-rs.sh <rid>` and stages `libneo.dll` / `.so` / `.dylib` in `dotnet/native/<rid>/`, with the shared header and module map in its `include/` directory. The Windows DLLs use the `*-windows-gnullvm` targets linked by zig. Cross-Linux builds use zig with glibc 2.34. |
| Android | `make android` (debug APK and JVM tests), `make android-apk` (release APK) | `android/scripts/native.sh` builds the JNI adapter [`core/neo-android`](../core/neo-android/src/lib.rs) over neo-ffi for arm64-v8a and x86_64 |

`macos/Package.swift` always takes the framework from
`macos/build/libneo-rs/`; each run of `libneo-rs.sh` builds every slice it
was asked for, so a framework never mixes archives of different sources.
The archives need Security, CoreFoundation and libiconv from the system,
which `NeoKit` links.

Self-contained Windows and Linux publishes require the `rust` marker in
`dotnet/native/<rid>/libneo-core.txt` and include `RUST_NOTICES.txt`. Restage
libraries left by an older checkout with `dotnet/scripts/native.sh <rid>`.
On macOS, provide a JDK 21+ and a complete host Android SDK before running
`make android-sdk`. See [Android build requirements](android.md#building-from-source).

```sh
make rust-core                 # fmt, Clippy, tests, licenses, cbindgen and ABI checks
core/neo-ffi/scripts/abi-check.sh

# Apple (Xcode, rustup targets: core/scripts/README.md)
make macos-test
make ios-test ios-e2e
make watch-test watch-e2e

# .NET (dotnet 9, zig)
make dotnet-test
```

## Inside the Rust core

The [Rust workspace](../core/Cargo.toml) generates prost types from the
shared schemas in `neo-proto`. `neo-wire` encodes frames, `neo-e2ee` owns
the key state and `neo-transport` races WebTransport against the relay
after a 2.5 second head start. `neo-client` runs the handshake, sync,
reconnect, media and transfers. `neo-ffi` owns handles and the ordered
4096-event dispatcher. The host retains the signing key and persists
certificate pins. It restores its session state after reconnect.

`rust-core` checks formatting, Clippy, unit tests, encryption vectors,
the dependency license inventory, the cbindgen declarations against
`libneo.h` and the C ABI check. [Interop tests](../core/interop/README.md)
(`make rust-interop`, which builds the Go reference library) link both
archives to the same C fixtures: Go and Rust peers exchange voice, blobs
and VP9 camera frames over QUIC, forced relay and automatic relay fallback
with UDP blocked. A server restart exercises reconnect and camera
restoration on each path. Separate live tests check pin rejection, session
replacement and exact close codes. A [Chromium peer](../core/interop/web/README.md)
exercises encrypted audio in both directions. Include Rust interop when
changing the protocol, server or web implementation.

The [local wtransport patch](../core/vendor/wtransport/PATCH.md) reads
close capsules across HTTP/3 DATA frames. Stream errors carry application
codes through both transports. A camera bandwidth stop reduces the rate
once for that group of pictures. Supersession leaves the rate unchanged.

Watch slices build without the native sockets feature. The
[watch client](watchos.md) uses `neo_watch_client_new` to supply
URLSession discovery and WebSocket callbacks. The regular C constructor
and desktop exports stay unchanged.

## Responsibilities

- **libneo** owns all networking, all end-to-end encryption state, voice
  sealing and framing, blobs, and request ids.
- **Swift and C#** own audio and Opus, the UI and all UI state (the roster is
  rebuilt from forwarded `ServerMessage`s), settings, the identity key, the
  TOFU pins, voice-target resolution, and restoring its own session state
  after a reconnect.

The contract is [above](#the-contract): `libneo.h`, `libneo.proto` and
this page.

## Rules

- **Buffers.**
  - Every input is a pointer and a length, and the core copies it before
    the call returns.
  - A buffer passed to a callback is valid only during that call: copy what
    you keep.
- **`on_event`.**
  - It runs on one dispatcher thread per client, in order. Behind it is a
    queue of 4096 events.
  - These events are **never dropped**: `STATUS`, `SERVER_MESSAGE`, a
    blob's `header` event and its last `done` or `error` event. When the
    queue is full, the network tasks wait, so a slow app pushes back on
    the server rather than losing roster updates.
  - These events **may be dropped** when the queue is full: `STATS`, `LOG`
    and blob `progress`. The count is in `Stats.events_dropped`, and a WARN
    `LOG` reports it once the queue drains.
- **`on_voice`.**
  - It may run on several threads at once: the datagram reader, each
    fallback stream reader, and the control reader when it releases frames
    that were held for their key.
- **`sign`.**
  - It runs on a core worker thread, twice per connection attempt: first the
    handshake transcript, then the E2EE agreement key.
  - It must answer promptly and never wait on the main thread.
  - Return 0 and 64 bytes of r‖s (CryptoKit's
    `P256.Signing.ECDSASignature.rawRepresentation`). Any other return fails
    the attempt with `error_code` `"sign-failed"` (fatal).
- **Callbacks.**
  - They must never block, and never call back into libneo (in particular
    never `neo_client_free`).
  - The core holds no lock of its own state while calling them.
  - Plan for Swift: events go into an `AsyncStream` consumed on the main
    actor; voice goes into a lock-protected inbox.
- **Real-time threads.** Never call libneo from a Core Audio thread: the
  render and IO procs must not call `neo_send_voice`. A TX thread does.
- **Panics.** A Rust panic behind any function is caught at the boundary.
  The call returns `NEO_EPANIC`, and a `LOG` event at ERROR carries the
  message and backtrace.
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

Returns `"libneo <version> (protocol 2, Rust <os>/<arch>)"`. The string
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
| `client_name` | `Hello.client_name`. Empty means `"Mumble Neo for Mac"`. The Swift apps always set it (`ClientIdentity`: `"Mumble Neo for Mac"`, `"Mumble Neo for iPhone"`). |
| `client_version`, `os` | Sent in Hello. They show in other users' `UserStats`. |
| `capabilities` | Hello capabilities. `e2ee-audio-v1` is always added. `screen-share-v2` is always removed: the core cannot carry screen sharing yet. `camera-v1` is removed too, and added back only as `camera` below says. |
| `identity_spki` | The 91-byte DER SPKI of the P-256 identity (CryptoKit `derRepresentation`). Required to connect. The private key never leaves Swift. |
| `log_level` | The lowest `LOG` level delivered. Default INFO. |
| `camera` | Opt in to camera video ([Camera video](#camera-video)). `camera-v1` goes in Hello only when this is set and `neo_camera_set_callbacks` registered the camera callbacks before `neo_connect`. |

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
It waits for the connection's tasks. A `STATUS PHASE_IDLE` follows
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
  - `NEO_EINVAL`: no body, a Hello or Authenticate (the core runs the
    handshake), or a `CameraStart`, `CameraStop` or `CameraWatch` (the
    core owns the camera: use `neo_camera_*`).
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
- neither are the replies to the core's own requests: its pings' `Pong`,
  the `Result`s of its key distributions, and the replies to the camera's
  `CameraStart`, `CameraStop` and `CameraWatch` (they come back as `CAMERA`
  events instead);
- nor is a `KeyframeRequest` for our own camera's `share_id`: the core's
  camera sender handles it.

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
| `camera_send` | Our camera while it runs (absent otherwise): share id, ladder step of steps, frame rate taken and targeted, bitrate sent, superseded GOPs, and per layer its size, fps, bitrate, target and configured bitrate, paused, and counters (keyframes, frames encoded, dropped, GOPs, bucket skips, `0x14` resets, encoder-queue drops, frames that failed validation, encode time). |
| `camera_view` | One entry per watched camera: layer received and its size, fps and bitrate over the last second, frames, keyframes, rejected, dropped, resets, layer switches, the playout delay `present_mono_ns` adds and late frames, and GOPs given up because `on_camera_frame` fell behind (`queue_drops`). |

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

### CAMERA (`libneo.v1.CameraEvent`)

The camera's state and the watched cameras. Never dropped (the network
waits for room), except the `stopped` event of `neo_camera_stop` itself
(`LOCAL`), which is posted without waiting so the caller never blocks on
its own event queue.

| Event | Meaning |
|---|---|
| `started` | The server accepted a `CameraStart`: the share id, ladder step, size, fps, layers and temporal layers that orders follow from now on. `restart` is set when a live camera started again (replace, preset, a size step, a re-declared frame rate); viewers keep watching. |
| `stopped` | The camera is off: release the device and the encoders. `reason`: `LOCAL` (`neo_camera_stop`), `SERVER_ENDED` (a channel move, an admin mute, `camera_enabled` off, losing Camera), `REFUSED` (the server refused a `CameraStart`; `code` says why, e.g. `CODE_CONFLICT` over `max_cameras_per_channel`, or `CODE_UNIMPLEMENTED` when cameras are off after a reconnect), `INVALID_GOPS` (the strike rule), `DISCONNECTED` (`neo_disconnect`, or the connection failed for good). |
| `watch_refused` | The server refused to subscribe to a camera (`CODE_NOT_FOUND`, `CODE_INVALID_ARGUMENT`). It is set aside until its camera changes, it stops being wanted, or you change channel. |
| `viewer` | A watched camera's viewer started (create a decoder), changed (its camera restarted: new share id or layers; a reset frame comes first when what was decoded is void), or `ended` (free the decoder; no frame of it follows). `unsupported` is set when the core will not deliver it (a codec or size outside the server's limits). Viewers end with their session; their `ended` events are posted unless the connection is being stopped. |

## Camera video

The host owns the camera device, the VP9 encoder and decoder, and drawing.
The core owns everything else, with the web client's numbers
(`core/neo-client/src/camera` ports `web/src/video/cameraPlan.ts`,
`cameraRate.ts`, `cameraWatch.ts`, `playout.ts` and the camera parts of
`encoder.ts` and `viewers.ts`; docs/protocol.md section 12 is the wire
contract):

- the capability `camera-v1`, `CameraStart` / `CameraStop` /
  `CameraWatch` (`neo_send` refuses them) and `KeyframeRequest`;
- the send policy: presets, the adaptation ladder (bitrate first, 30 -> 24
  fps in place, then the size, 15 fps only at 360p), a copy of the server's
  bucket, the keyframe policy (4 s top layer, 2 s small layer, requests at
  most 1/s per layer, waiting and banking), overshoot correction, the
  top-layer pause, one GOP per `0x05` stream, at most two open per layer;
- the viewer side: the wanted set, viewer caps, batched `CameraWatch`,
  `0x15` streams validated (VP9 frame checks) and ordered, a media timeline
  and presentation times;
- stats, and the relay path (everything above works the same over the
  WebSocket relay).

### Turning it on

1. `ClientConfig.camera = true`, and `neo_camera_set_callbacks(h, &cb)`
   before `neo_connect` (it returns `NEO_ESTATE` while a connection runs).
   `cb.size = sizeof(neo_camera_callbacks)`; `cb.ctx` may differ from
   `neo_callbacks.ctx` and must stay valid until `neo_client_free` returns.
2. Once `CONNECTED`, `ServerConfig.camera.enabled` says whether the server
   has cameras.

### Sending

`neo_camera_start(h, CameraStartOptions)` takes the capture the host opened
(its size in its orientation and fps), the send preset, the encoder's
temporal layers (3 for VP9 L1T3, 1 otherwise) and optionally the VP9 level
(`vp09.00.<level>.08`, default 10). It returns at once; a `started` event
follows the server's `CameraStarted` (or `stopped` with `REFUSED`). Ask the
device for what the preset wants (docs/protocol.md section 12, *Send
quality presets*: 1280x720 at 30 fps for Auto, 640x360 at 15 fps for Very
low).

Then, for every captured frame, on any one thread at a time:

```c
neo_camera_order o;
int64_t tok = neo_camera_frame(h, capture_mono_ns, &o);
if (tok > 0)
	for (int i = 0; i < o.n_layers; i++)
		if (o.layers[i].encode) {
			/* scale to o.layers[i].width x height, encode
			 * (a keyframe when o.layers[i].keyframe), then: */
			neo_camera_submit(h, (uint32_t)tok, i, flags, temporal, data, len);
		}
```

- `tok == 0`: skip the frame. The core paces frames to the step's rate (a
  frame up to 15% early is taken) and skips layers whose encoder is
  behind, whose stream budget is used up, or that the bucket cannot
  afford.
- `o.config_gen` changed: reconfigure the encoders with `o.fps` and each
  layer's `bitrate` (the core already applied the 85% headroom and the
  overshoot correction).
- A layer's size changes only after a `started` event (a new
  `CameraStart`): recreate that encoder. `n_layers` is 0 while a restart
  waits for the server.
- A `paused` layer encodes nothing; it resumes with a keyframe.
- `neo_camera_submit` flags: `NEO_CAMERA_KEYFRAME` for a keyframe,
  `NEO_CAMERA_SKIPPED` when the encoder produced nothing with its
  bitstream intact, `NEO_CAMERA_FAILED` when it failed (recreate it; the
  next frame of that layer is ordered as a keyframe). `temporal` is the
  frame's temporal layer id (0 on a keyframe). Returns `NEO_OK`,
  `NEO_EWAIT` (dropped: a token from before a restart or older than 1 s, a
  paused layer, a failed stream), `NEO_EINVAL` (fails VP9 validation, as
  the server would reject it; the next frame of the layer is a keyframe)
  or `NEO_ESTATE` (off). Every frame is validated before it is framed, so
  an encoder bug never earns the server's strike.
- Neither call blocks: frames are written by a task per stream,
  through a queue bounded by the stream budget, with a 3 s write deadline.

Restarts (a new share id each; viewers keep watching, with their caps):
`neo_camera_replace` (another capture), `neo_camera_set_quality` (another
preset) start again at the top of the new ladder; the adaptation starts
again by itself on a size step, and 5 s after a frame rate changed in place
(to declare it). Each comes as a `started` event with `restart` set.

`neo_camera_stop` ends the camera (`stopped`, `LOCAL`). After any
`stopped` event, release the device; `neo_camera_frame` answers
`NEO_ESTATE` until the next start.

**Reconnect.** The camera outlives the session: while `RECONNECTING` its
sender is gone (`neo_camera_frame` returns 0), and after `CONNECTED` the
core starts it again by itself, from the step and rates it had (a
`started` event, without `restart`). Keep the device open across a
reconnect unless you called `neo_camera_stop`; a `stopped` event always
means release it (`DISCONNECTED` after `neo_disconnect` or `FAILED`).

### Watching

`neo_camera_watch(h, CameraWatchSet)` replaces the whole wanted set: each
camera (by session id) with a viewer preset and the size of the tile it is
drawn in (device pixels; 0 x 0 before it is measured), or an explicit
`neo.v1.CameraViewCap`. Auto takes `max_short_side` from the tile and the
camera's shape (180 for a picture of 120 px or less, else rounded up to
360, 540 or 720, 10% slack, no limit above); the other presets are
docs/protocol.md section 12's table. At most `NEO_CAMERA_MAX_WATCHED` (25)
cameras; the rest of the set is ignored.

- The core subscribes only to wanted cameras that are live in your
  channel (never yours), one `CameraWatch` at a time, at most every
  250 ms, unsubscribes first, at most 64 entries a message. A refused
  camera is a `watch_refused` event.
- A `viewer` event (started) comes before the camera's first frame: create
  its decoder then. `ended` when it stops being watched, its camera ends,
  or its user leaves your channel.
- Session ids change with every session, so the wanted set belongs to the
  session: send it again after every `CONNECTED` (as voice targets).

`on_camera_frame(ctx, const neo_video_frame *f)` hands over each sender's
frames in order:

- the first frame of a sender, and the first after a reset, is a keyframe;
- `width` x `height` is the frame's layer size: a layer switch arrives as a
  keyframe of the other size;
- `timestamp_us` is monotonic per sender across GOPs and layers;
- `present_mono_ns` is when to show it, on the `recv_mono_ns` clock
  (`CLOCK_UPTIME_RAW` on macOS, `CLOCK_MONOTONIC` on Linux, QPC on
  Windows): an adaptive playout delay evens out frames the network
  bunched. 0 means as soon as decoded (cameras declared under 15 fps);
- `reset` (no data): flush the decoder; the next frame is a keyframe. It
  comes after an invalid frame, a stream the server reset, a camera that
  restarted with another size, `neo_camera_decoder_reset`, or frames that
  piled up because `on_camera_frame` was slow.

Call `neo_camera_decoder_reset(h, session)` when a decode fails: the core
gives the GOP up (`0x12`, which also steps that camera down for you) and
resumes at the next keyframe.

### Threading

- `neo_camera_frame` and `neo_camera_submit` may be called from the
  capture and encoder threads (any thread, never two at once for the
  same frame token); they never block on the network.
- `on_camera_frame` runs on one task per watched sender: in order per
  sender, concurrently across senders. It must not block: each sender has a
  queue of 64 frames (4 MiB); when it overflows the GOP is given up and a
  reset follows.
- `neo_client_free` waits for `on_camera_frame` calls in flight; none runs
  after it returns.

### What the host must implement

1. **The camera device and its permission.** Open it at the preset's
   capture (`CameraStartOptions` says what you got), and release it on
   every `stopped` event.
2. **A VP9 profile 0 encoder** (8-bit 4:2:0) able to do L1T3, or one
   temporal layer: set `temporal_layers` to 3 or 1 to match. Real-time
   mode, variable bitrate.
3. **Two encoder instances** for the two layers of a simulcast step (the
   top size and half of it); a step of one layer uses one.
4. **Honour every order:** encode / keyframe per layer, `bitrate` and
   `fps` when `config_gen` changes, nothing on a `paused` layer, then
   `neo_camera_submit` each output with its flags and temporal id.
5. **Recreate an encoder** when its layer's size changes (after a
   `started` event).
6. **Release the device and the encoders** on a `stopped` event; keep them
   across `RECONNECTING`.
7. **One VP9 decoder per watched sender**, created on the `viewer` started
   event and freed on `ended`; reconfigure it on a keyframe of another
   size.
8. **Flush the decoder on a reset frame.**
9. **Present at `present_mono_ns`** (0: at once), on the `recv_mono_ns`
   clock.
10. **Call `neo_camera_decoder_reset`** on a decode error.
11. **The local preview** is drawn from the capture, mirrored; it is never
    round-tripped through the server.
12. **Send the wanted set again after every `CONNECTED`**, and whenever
    the cameras shown, their tiles or the viewer preset change.
13. **Tile sizes for the Auto cap:** give each want its tile's size in
    device pixels, so a small tile asks for a small layer.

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

The core runs `core/neo-e2ee` (`client`), the same state machine as the
web client's `web/src/e2ee/e2ee.ts`:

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

- `make rust-core` (`core/scripts/test.sh`): rustfmt, Clippy (also for
  the watch build without the `native` feature), the workspace's unit
  tests, the license inventory, the cbindgen comparison with `libneo.h`
  and the C ABI check. The live client checks in `core/neo-client/tests`
  (transports, reconnect, fatal codes, TOFU, blobs, E2EE voice and camera
  video against a server) run under `make rust-interop`.
- `core/neo-ffi/scripts/abi-check.sh` alone builds the host's shared
  library and runs `core/neo-ffi/tests/abi_check.c` (see
  [The contract](#the-contract)); with a directory argument it checks a
  library already staged there.
- The apps' own suites exercise libneo through their bindings against a
  real server and web clients: `make macos-test` (and the VM suite
  `make macos-e2e`), `make ios-test` and `make ios-e2e` (two simulators),
  `make watch-test` and `make watch-e2e` (paired simulators),
  `make dotnet-test` (`Neo.Native.Tests` against a real server; the
  Windows and Linux VM suites need `WINDOWS_GATE=1` / `LINUX_GATE=1`) and
  the Android suites.
- To run the app suites against a local Rust server, build the web app and
  the server, then select that binary for the test harness:

  ```sh
  make web
  SERVER_IMPL=rust NEO_WEB_DIST="$PWD/web/dist" scripts/rust-port/server-bin.sh --build
  SERVER_IMPL=rust make ios-e2e
  SERVER_IMPL=rust make watch-e2e
  SERVER_IMPL=rust make dotnet-test
  ```

  You can also set `NEO_SERVER_BIN` to the absolute path of a prebuilt
  server executable. The macOS, Android, Windows and Linux end-to-end
  targets, including `linux-e2e-package`, use the same server selection.
  The application suites exercise the selected server using the Rust client
  core built for each platform.
- Run the macOS app end-to-end suite in the `mumble-neo-mac` Tart VM with
  `MACOS_GATE=1`. When the suite owns a server inside the guest, put `TMPDIR`
  on the guest's local filesystem. `web/integration/run.sh` creates its
  server data directory there. With `TMPDIR` on a Tart share, the SQLite
  health query returned HTTP 503 with `store_ok:false` before the app
  started. The executable and read-only inputs can still come from a share.
- `make rust-interop` compares the Rust core with the Go reference library
  (`server/cmd/libneo`) peer to peer, and the Rust client with Chromium.
