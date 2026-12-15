# mumble-neo wire protocol (v2)

This is the human-readable contract between the mumble-neo server and its
clients. The message schema is [`proto/neo/v1/neo.proto`](../proto/neo/v1/neo.proto);
this page covers everything protobuf cannot express. The Go constants live in
`server/internal/wire`, `server/internal/identity` and `server/internal/model`;
the TypeScript ones in `web/src/net/`. If this page and the code disagree, one
of them is a bug: fix both in the same commit.

mumble-neo is **not** compatible with Mumble. It keeps Mumble's feature set and
permission numbers, nothing else.

All audio is **end-to-end encrypted** between clients; the server routes
frames it cannot read. [`e2ee.md`](e2ee.md) is the design (keys, rekeying,
threat model); this page has its wire format (sections 3, 4, 5, 9 and 11).
Session protocol version 2 is version 1 plus that encryption.

## 1. Endpoints

One server process listens on one port (default `8443`) on **both TCP and UDP**:

| Transport | Protocol | Serves |
| --- | --- | --- |
| TCP | HTTPS (HTTP/1.1, HTTP/2) | the web client (SPA), `GET /healthz`, `GET /api/v1/info`, `Alt-Svc: h3=":8443"`, and the WebSocket relay at `/neo/v1/ws` (§10) |
| UDP | HTTP/3 + WebTransport | the same HTTP routes, plus the WebTransport session at `/neo/v1` |

QUIC is the session's transport. The relay carries the same session over a
WebSocket on TCP, for clients that cannot reach UDP (§10).

### `GET /api/v1/info`

CORS `Access-Control-Allow-Origin: *`, `Cache-Control: no-store`. A client
fetches it before **every** connection attempt, because the development QUIC
certificate rotates.

```json
{
  "name": "mumble-neo",
  "version": "v0.9.0",
  "protocol": 1,
  "webtransport": {
    "url": "https://192.168.1.10:8443/neo/v1",
    "certHashes": ["<base64 SHA-256 of DER cert>", "<next>"],
    "certNotAfter": "2026-11-01T12:00:00Z"
  },
  "relay": {"url": "/neo/v1/ws"},
  "passwordRequired": false,
  "maxUsers": 100,
  "ui": "3f9c0a1b7d2e"
}
```

- `name` and `maxUsers` are the values in effect: an admin may change them
  while the server runs (§4, server settings).
- `url` is derived from the request's `Host` unless `-public-url` is set.
- `certHashes` lists the current and the next QUIC certificate when the server
  uses its self-signed development certificates; pass them as
  `new WebTransport(url, { serverCertificateHashes: [{algorithm: "sha-256", value}] })`.
  It is empty (`[]`) with a CA-issued certificate (`-tls-cert` or ACME).
- `protocol` is the info and transport layer's major version, still `1`
  (the session's own version, 2, is negotiated in `Hello`, section 3); a
  client that does not speak it must not connect. It stayed at 1 so that a
  cached page from before session version 2 still reaches its `ui`
  auto-update check (which runs after this one) and reloads.
- `relay.url` is where the WebSocket relay is (§10), **relative to the URL the
  info was fetched from**: resolve it with `new URL(relay.url, infoUrl)` and
  swap `https:` for `wss:`. It is always on the TCP origin that answered,
  never derived from `-public-url` (which names the QUIC address), so it
  works through a TCP-only reverse proxy. No `relay` key means the server has
  no relay.
- `ui` is the build id of the web client this server serves: a short hash
  over the built bundle, written by the build into `index.html`
  (`<meta name="neo-ui-build" content="…">`) and `ui-build.json` beside it,
  and read by the server once at startup. It is absent when the served client
  has none (not built, a development build). A page whose own meta id differs
  from the `ui` of its own origin is stale and reloads itself (the web
  client's auto-update, [`deployment.md`](deployment.md#updating)). Other
  clients ignore it; it says nothing about the protocol.

### `GET /healthz`

```json
{"status": "ok", "version": "v0.9.0", "commit": "abc1234", "sessions": 3, "uptime_s": 3600, "store_ok": true}
```

200 when healthy, 503 when the store is unreachable (`status: "degraded"`).

## 2. Session

The client opens `new WebTransport(info.webtransport.url, …)` (or the relay,
§10, which is checked the same way and shares the counters). The server
checks, before accepting the CONNECT:

1. **Origin**: same host as the request, one of `-allowed-origins`, or any with
   `-allow-any-origin`. Otherwise HTTP 403.
2. **Per-IP connection rate**: a token bucket per client address, 2 per
   second with a burst of 10, always on. Otherwise HTTP 429.
3. **Unauthenticated cap**: sessions still in the handshake, 100. Otherwise
   HTTP 503.

QUIC parameters: idle timeout 30 s, keepalive 10 s, datagrams enabled.

QUIC keepalives do not keep a session admitted on their own: a session that
sends **no control message for 60 s** is removed with
`REMOVE_REASON_TIMEOUT` (close `203`, message "no control traffic"). Clients
send a control `Ping` every few seconds. A QUIC idle timeout (the network
vanished) is also reported to the other clients as `REMOVE_REASON_TIMEOUT`.

### Stream kinds

Every stream starts with one **kind byte**:

| Kind | Opened by | Type | Carries |
| --- | --- | --- | --- |
| `0x00` | client | bidi | control: `ClientMessage` → / ← `ServerMessage`. Exactly one per session, and it must be the first stream. |
| `0x01` | client | bidi | blob fetch: `BlobGet` → ← `BlobHeader` + raw bytes + FIN |
| `0x02` | client | bidi | blob upload: `BlobPut` + raw bytes + FIN → ← `Result` + FIN |
| `0x03` | client | uni | voice fallback c→s (one at a time; a new one replaces the old) |
| `0x13` | server | uni | voice fallback s→c (one at a time; reopened after a failure) |
| `0x04` | client | uni | screen share video c→s: one GOP per stream (§9) |
| `0x14` | server | uni | screen share video s→c: one GOP of one share per stream (§9) |
| `0x05` | client | uni | camera video c→s: one GOP per stream, the `0x04` format (§12) |
| `0x15` | server | uni | camera video s→c: one GOP of one camera per stream, the `0x14` format (§12) |

At most **4** blob streams (fetch + upload) may be open at once; more are reset.
An unknown kind, or a kind on the wrong stream type, resets that stream. A
second control stream closes the session (`1` protocol error).

### Control framing

Control and blob streams carry **length-delimited protobuf**:

```
frame = uvarint(len(msg)) || msg      ; len(msg) <= 262144 (256 KiB)
```

Go: `protodelim` (`wire.Reader`, `wire.AppendFrame`). TypeScript:
`sizeDelimitedEncode` / `sizeDelimitedDecodeStream` from `@bufbuild/protobuf/wire`.
A frame over the limit closes the session with code `3`.

Every client message is a `ClientMessage{req, oneof msg}`; every server message
a `ServerMessage{req, state_version, oneof msg}`.

### Requests and replies

- `req` is chosen by the client (a counter is fine). `req = 0` means "no reply
  wanted"; a failing request with `req = 0` is dropped silently, so clients
  normally always set it.
- Requests with a **typed reply** answer with that message carrying the same
  `req` on success, and with `Result` on failure:

  | Request | Reply |
  | --- | --- |
  | `Ping` | `Pong` |
  | `PermissionQuery` | `PermissionInfo` |
  | `AclGet` | `AclState` |
  | `QueryUsers` | `QueryUsersResult` |
  | `BanListGet` | `BanList` |
  | `UserListGet` | `UserList` |
  | `KeyLinkCreate` | `KeyLinkCode` |
  | `KeyList` | `KeyListResult` |
  | `UserStatsGet` | `UserStats` |
  | `ServerStatusGet` | `ServerStatus` |
  | `ScreenShareStart` | `ScreenShareStarted` |
  | `CameraStart` | `CameraStarted` |

- Every other request answers `Result{code}` (`CODE_OK` on success).
  `ChannelCreate`'s OK carries `channel_id`, `RegisterUser`'s carries `session`.
- `CODE_PERMISSION_DENIED` carries the missing permission bit in `permission`
  and the channel in `channel_id`.
- `QueryUsers` resolves at most **64** ids and names in total (more is
  `CODE_INVALID_ARGUMENT`) and is rate limited to 2/s with a burst of 10
  (`CODE_RATE_LIMITED`).
- `AclSet` takes at most 512 entries, 256 groups and **4096 group members in
  total** (`add` plus `remove` over all groups); more is `CODE_INVALID_ARGUMENT`.
  User ids that are not registered are dropped.
- `ServerConfigSet` (server settings, §4) needs Write in the root channel;
  a bridged session (`UserState.bridged`) is refused. An out-of-range
  value, an unknown name in `reset_fields`, or a field both set and reset
  is `CODE_INVALID_ARGUMENT`, with a `message` that starts with the
  field's name; nothing is applied then.
- `RegisterUser` is `CODE_REGISTRATION_LIMIT` (with a `message` naming
  the number) once `ServerConfig.max_registered_users` accounts exist,
  whether you register yourself or an admin registers someone else. A
  client that does not know the code shows the `message`.
- `ServerStatusGet` (server status, §4) needs Write in the root channel
  (`CODE_PERMISSION_DENIED` otherwise; a bridged session is refused) and
  is rate limited to 2/s with a burst of 5 (`CODE_RATE_LIMITED`).
- State changes caused by a request arrive as ordinary deltas (with
  `req = 0`), to every affected client including the requester, typically
  **before** the `Result`.

## 3. Handshake

```
client                                   server
  | open stream 0x00                        |
  | Hello{proto_major:2,…}  (≤5 s)  ──────► |
  | ◄──────  ServerHello{challenge[32], server_id[16], password_required}
  | Authenticate{spki, signature, …} (≤10 s) ─► |
  | ◄──────  Reject{reason}  + close 100+reason      (failure)
  | ◄──────  ServerConfig, ChannelState…, UserState…, ServerSync   (success)
```

Missing deadlines → `Reject{REJECT_REASON_AUTH_TIMEOUT}` + close `108`.

After writing `Reject` the server waits up to 250 ms (or until the client
closes) before closing the session, so the frame is not lost to the close.
Clients must still treat the close code `100+reason` as authoritative when the
`Reject` frame never arrives.

### Identity and transcript

A client identity is an **ECDSA P-256** key pair (WebCrypto,
non-extractable, kept in IndexedDB `mumble-neo` / store `identity` / key
`default`). `Authenticate.public_key_spki` is the DER SubjectPublicKeyInfo;
the **fingerprint** is lowercase hex SHA-256 of those bytes. The server accepts
only the exact 91-byte encoding with an uncompressed point (what WebCrypto's
`exportKey('spki')` produces), so one key never yields two fingerprints.

The client signs this transcript with ECDSA P-256 / SHA-256:

```
transcript = "mumble-neo/1 auth\x00"          ; 18 ASCII bytes incl. the NUL
          || uvarint(len(authority))
          || authority                         ; host:port the client dialled
          || challenge                         ; 32 bytes from ServerHello
          || server_id                         ; 16 bytes from ServerHello
```

`authority` is the URL's host and port as dialled (e.g. `192.168.1.10:8443`).
The server compares it with the CONNECT `:authority` after normalising both
(host lower-cased, default port 443 added). The **signature is IEEE P1363**
`r || s`, 64 bytes, exactly what `crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"})`
returns; it is not ASN.1/DER.

Example: authority `h:1`, challenge `AA×32`, server_id `BB×16`:

```
6d756d626c652d6e656f2f312061757468 00 03 683a31 aaaa…(32) bbbb…(16)
```

### Admission checks, in order

1. signature (and key type `KEY_TYPE_ECDSA_P256_SHA256`), and the end-to-end
   encryption agreement key `Authenticate.e2ee_key` (required; section 11)
   → `BAD_SIGNATURE`
2. bans (address prefix or fingerprint) → `BANNED` (+ `ban_expires_unix`);
   an `-admin-fingerprints` superuser is never refused by a ban
3. `key_link_code` / `admin_bootstrap_token`, when given → `INVALID_LINK_CODE`
4. registered fingerprint → admitted under the registered name, **skips the password**
5. server password (unregistered only) → `WRONG_SERVER_PASSWORD`
6. `-registered-only` → `REGISTERED_ONLY`; an `-admin-fingerprints` superuser
   skips 5 and 6
7. username (`-username-regex`, not a registered user's name, not online) → `INVALID_USERNAME` / `USERNAME_IN_USE`
8. `-max-users` → `SERVER_FULL`

The same fingerprint already online is disconnected with
`REMOVE_REASON_REPLACED` (close `204`) and the new session proceeds.

`Kick{ban: true}` bans the target's fingerprint and address; when the target
is registered it also bans every other key of the account (fingerprint only)
and voids the account's pending key link codes.

### Bootstrap admin

On first start with an empty database the server logs a one-time
`admin_bootstrap_token` (or uses `-admin-token`). The first identity to
present it in `Authenticate.admin_bootstrap_token` is registered and added to
the root channel's `admin` group; the token is spent first, and if it cannot
be spent the admission fails with `INVALID_LINK_CODE`.
`-admin-fingerprints` grants immutable superuser rights (`PermAll`, cannot be
kicked, banned or edited). Bans never apply to a superuser's fingerprint or
address, and `BanListSet` refuses a new entry naming a superuser's
fingerprint with `CODE_ADMIN_PROTECTED`. An account holding a superuser's key
cannot be renamed or deleted (`UserListUpdate`) and none of its keys removed
(`KeyRemove`) except by a superuser, online or offline (`CODE_ADMIN_PROTECTED`).
`mumble-neo admin grant <fp>` is different: it registers the identity offline
and adds it to the root `admin` group, the same ordinary (editable, removable)
membership the bootstrap token gives.

## 4. Sync

After admission the server sends one atomic **snapshot**:

1. `ServerConfig`
2. every `ChannelState`, **parents before children** (all fields set; `links` complete)
3. every `UserState` (all fields set; `listening` complete; `e2ee_key`, the
   session's verified agreement key, section 11; `bridged`, below;
   `screen_share` and `camera` only while live, sections 9 and 12), the new
   user included
4. `ServerSync{session, welcome_text, root_permissions}` with `state_version = V`

Snapshot messages before `ServerSync` carry `state_version = 0`. Then only
**deltas**, each with a strictly increasing `state_version` (> V). Replies that
change no shared state (`Result`, `Pong`, `AclState`, `BanList`, `UserList`,
`UserStats`, …) carry `state_version = 0`. Clients only track the maximum and
never disconnect over a non-increasing version.
Deltas use proto3 `optional` presence: an unset field is unchanged. Lists
change through `links_add`/`links_remove` and `listening_add`/`listening_remove`.
`ChannelRemoved` arrives children first.

There is **no resume**. A reconnect gets a fresh snapshot, and the client
re-applies its own state: self-mute/deaf (`UserStateChange`), voice targets
(`VoiceTargetSet`), listens, tokens, and its last channel.

Long comments and channel descriptions (over `inline_text_threshold` bytes)
are sent as `comment_hash` / `description_hash` only; fetch the blob.

### Server settings

An admin (Write in root) changes server-wide settings while the server runs
with `ServerConfigSet`: `server_name`, `max_users`, `registered_only`,
`max_bandwidth`, `allow_recording`, `screen_share_enabled` (only
`ScreenShareConfig.enabled`; the other share limits stay as configured),
`text_message_length`, `max_attachment_bytes`, `max_avatar_bytes`,
`message_limit`, `message_burst`, `channel_nesting_limit`,
`welcome_text`, `camera_enabled` (only `CameraConfig.enabled`; the
other camera limits stay as configured) and `max_registered_users`. Each is `optional`: unset is unchanged. `reset_fields`
names settings (by those field names) that go back to the server's flag
value. The ranges are in `neo.proto`; the welcome text may be at most
`max_comment_length` bytes.

What an admin sets is stored and wins over the server's flags, across
restarts, until it is reset ([configuration.md](configuration.md#runtime-settings)).

On success the server sends **every** session the complete new
`ServerConfig` (the documented re-send of the snapshot's first message),
then the requester's `Result`. On that re-send `actor` is the admin's
session and `welcome_text` is set when the welcome text changed (`""`: there
is none now); in the snapshot neither is set, and `ServerSync.welcome_text`
carries the welcome text. A re-sent `ServerConfig` carries `state_version
0`: it is not a state delta. Clients replace their whole configuration
with it. A client that does not know `welcome_text` or `actor` ignores
them, so older clients keep working (they only miss the new welcome text
until they reconnect).

The new values hold at once, for every session:

- `max_users`, `registered_only`: checked at join; sessions already
  admitted stay.
- `max_bandwidth`: the voice limit of every sender from the next routed
  frame.
- `allow_recording`: checked when a client sets `UserState.recording`;
  one already recording is not stopped.
- `screen_share_enabled` off: every live share ends (`UserState.screen_share`
  with `share_id` 0, `actor` the admin) and video and share audio are
  refused; on: capable clients may share at once.
- `camera_enabled` off: every live camera ends (`UserState.camera` with
  `share_id` 0, `actor` the admin), `0x05` streams are reset and the
  camera requests are refused (`CODE_UNIMPLEMENTED`); screen shares are
  not touched. On: capable clients may start cameras at once.
- `text_message_length`, `channel_nesting_limit`: the next request (deeper
  existing channels stay).
- `max_attachment_bytes`, `max_avatar_bytes`: the next upload.
- `message_limit`, `message_burst`: each session's text bucket at its next
  text message; the tokens it holds stay, capped at the new burst.
- `server_name`, `max_users`: also `/api/v1/info`.
- `welcome_text`: in the `ServerSync` of every later join.
- `max_registered_users`: the next `RegisterUser`; accounts above a
  lowered number stay. `ServerConfig.max_registered_users` is `optional`
  and always set by servers that have it (`0` = no limit); a client that
  finds it unset is talking to an older server and hides the setting.

### Server status

An admin (Write in root) reads the server's health with `ServerStatusGet`,
replied to with `ServerStatus`: what the web client's **Server status**
window (a "task manager") shows. The server samples once a second into
ring buffers, so asking more often than that returns the same numbers; the
client asks every 1–2 s while its window is open and not at all otherwise.

- `overview`: users / `max_users`, channels, live shares and their viewers,
  transcoders running and the cap (`-video-transcode-max`, 0 when
  transcoding is off), the same for cameras (`cameras`, `camera_viewers`,
  `camera_transcoders`, `max_camera_transcoders`: `-camera-transcode-max`,
  0 when cameras get no transcoded layer), sessions by transport (QUIC,
  WebSocket relay, classic bridge).
- `load`: process CPU over the last second as a percent of all cores (-1
  where the platform does not report it), the load averages (-1 off
  Linux), Go heap, memory the runtime holds, resident set and system
  memory (0 when unknown), goroutines, GC cycles and pauses, the state
  actor's inbox, the data directory's disk space, and one-minute histories
  of CPU, heap and goroutines.
- `network`: payload bytes per second in and out (what the server reads
  and writes on the session's streams and datagrams; QUIC, TLS and IP
  overhead not included), in total, by kind (`voice`, `share-video`,
  `share-audio`, `control`, `blobs`, `camera-video`) and by carrier
  (`datagrams`, `streams`), each with totals and a one-minute history; the
  busiest sessions (at most 200) with their rates, voice, share and camera
  rates, frames
  that could not be sent, RTT, channel and transport; and
  `-uplink-bandwidth` when set.
- `shares`: each live share with its layers (and how many viewers each
  feeds), its viewers' current layer, target, temporal layer and
  bandwidth estimate, and the keyframe requests the relay asked for;
  `relay`: the relay's cumulative counters (§9). `cameras` and
  `camera_relay`: the same for live cameras (§12; `has_audio` and the
  audio counters are always 0).
- `problems`: what the server's probes found, active ones first: a stable
  `id`, a severity (info, warning, error), a title, what is happening now,
  what to do about it, first and last seen, a count and whether it still
  holds (resolved ones are kept for 30 minutes). The probes cover CPU,
  system load, memory use and steady memory or goroutine growth, outgoing
  traffic against `-uplink-bandwidth`, rate-limited requests, voice over
  `max_bandwidth` or dropped on the way out, clients on the WebSocket
  relay, TLS certificates expiring or self-signed, disk space, the
  database (a periodic read, logged store errors, SQLite busy/locked),
  screen shares (streams reset over bandwidth or congested, invalid video,
  viewers stepping down, transcoder failures, the transcoder cap,
  transcoding off for want of ffmpeg), failed logins, banned clients
  retrying, slow consumers removed, the system clock jumping, the state
  actor falling behind, and errors or warnings in the log.
- `log`: the last 100 WARN and ERROR lines the server logged (time, level,
  message, attributes), with the counts since start.

A client that does not know a field ignores it; new probes and kinds may
appear without a protocol change.

## 5. Voice datagrams

Voice and pings travel as **QUIC datagrams**. Multi-byte integers are big
endian. The audio itself is end-to-end encrypted (section 11): what follows
the header is a **body** the server cannot read, and a position is
**sealed** (28 opaque bytes; inside, three IEEE-754 float32 little endian: x
right, y up, z forward, metres).

Header byte: `type << 4 | flags`

| Type | Meaning |
| --- | --- |
| `0` | voice |
| `1` | ping |
| `2` | screen share audio (§9) |

| Flag | Bit | Meaning |
| --- | --- | --- |
| T | `0x1` | terminator: last frame of a talk spurt (payload may be empty) |
| P | `0x2` | a 28-byte sealed position follows the sequence number |
| — | `0x4`, `0x8` | reserved, must be 0 (datagram dropped otherwise) |

### Client → server voice

```
[hdr][target u8][seq u16][sealed position 28, if P][body …]
```

| target | Routed to |
| --- | --- |
| `0` | your channel, linked channels where you have Speak, and users listening to them |
| `1`–`30` | the `VoiceTargetSet` with that id (whisper / shout) |
| `31` | loopback: back to you only |

`VoiceTargetSet` limits: one message has at most 32 entries and 256 sessions
per entry. The server deduplicates sessions within an entry and identical
entries, then caps each session's **totals across all its targets 1–30** at
**32 entries, 64 whispered sessions and 4 distinct group filters**; a set that
would exceed one fails with `CODE_INVALID_ARGUMENT` and the old definition
stays. `VoiceTargetSet` is rate limited to 2/s with a burst of 32 (enough to
re-apply all 30 targets after a reconnect); excess requests get
`CODE_RATE_LIMITED`.

### Server → client voice

```
[hdr][context u8][uvarint sender session][seq u16][sealed position 28, if P][body …]
```

| context | Why you hear it |
| --- | --- |
| `0` | normal (same or linked channel) |
| `1` | shout (voice target with a channel) |
| `2` | whisper (voice target with sessions) |
| `3` | listen (you listen to the sender's channel) |
| `31` | loopback |

The position is forwarded only when sender and recipient set the same
`plugin_context`; otherwise P is cleared. Deafened recipients get nothing;
muted, self-muted, suppressed or admin-deafened senders are dropped. Self-deaf
only stops what you hear: it neither sets self-mute nor stops you talking.

### Sequence numbers

Every voice frame is **one 20 ms Opus packet**, encrypted. The server
cannot read it; it drops a body that is not 24 to 1299 bytes (an encrypted
frame's size, section 11), and recipients drop, after decrypting, a payload
whose duration (from its TOC, RFC 6716 §3.1) is anything but 20 ms. A packet
of two 10 ms frames or four 5 ms frames is still 20 ms and is accepted; a
10 ms, 40 ms or 60 ms packet is not. A terminator's payload is empty (its
body is the 24-byte minimum); recipients drop one that is not.

`seq` counts **10 ms units** of audio, so it always advances by **2** per
frame, and wraps at 16 bits. Both copies of a terminator carry the same
`seq` (the next value after the spurt's last frame). Compare with RFC 1982 serial arithmetic (`a` before `b` when
`int16(a - b) < 0`; a distance of exactly 32768 is neither before nor after).
A new talk spurt may start at any value.

### Ping

```
[0x10][client_time_us u64]        ; 9 bytes, echoed unchanged by the server
```

### Size and the fallback stream

A voice datagram is at most **min(1000, `ServerConfig.max_voice_datagram`,
the path's QUIC datagram limit)** bytes. A larger frame, a frame QUIC reports
as too large, or a client whose
`Hello.max_datagram_size` is 0, uses the **voice fallback streams**: the
client's uni stream `0x03`, the server's uni stream `0x13`, each a
sequence of

```
uvarint(len(body)) || body        ; body = exactly a datagram as above, ≤ 4096 bytes
```

Exact limits:

| | Limit |
| --- | --- |
| Opus payload | ≤ **1275** bytes (one 20 ms packet, RFC 6716's frame limit, TOC included) |
| encrypted body | 8 + Opus + 16: **24** to **1299** bytes; others are dropped |
| c→s datagram | ≤ 1 + 1 + 2 + 28 + 1299 = **1331** bytes |
| s→c datagram | ≤ 1 + 1 + 5 (sender varint) + 2 + 28 + 1299 = **1336** bytes |
| any body on a fallback stream | ≤ **4096** bytes; a reader may treat a larger length as a protocol error |

The server only relays bodies within the encrypted body limit, so every s→c body it
sends fits the 4096-byte fallback limit by construction.

Each side has **at most one fallback stream open at a time, and either side
may replace it**: open a new stream of the same kind whenever the previous one
ended, failed or was given up on. A new `0x03` makes the server stop reading
the previous one (STOP_SENDING, code 4). When a `0x13` write fails (the
client stopped or reset the stream, or a write stalls for 2 s) the server
resets it (code 4), drops queued voice, and opens a fresh `0x13` for the
next frame after a backoff (250 ms doubling to 5 s). Clients must therefore
accept any number of `0x13` streams over a session.

Senders drop (never queue) voice under backpressure. Closing the gate sends a
terminator twice, 20 ms apart; both copies carry the same `seq` and an empty
payload.

Bandwidth per sender is capped by `max_bandwidth` (bits/s); excess frames are
dropped.

## 6. Blobs

Avatars, long comments, long channel descriptions and text attachments are
content-addressed blobs (SHA-256 of the bytes).

- **Fetch** (stream `0x01`): client writes `BlobGet{hash}`. Server writes
  `BlobHeader{hash, size, mime, code}`; when `code = CODE_OK`, exactly `size`
  raw bytes follow, then FIN. The client may FIN its write side right after
  `BlobGet`; the server must not treat that as an abort.
- **Upload** (stream `0x02`): client writes `BlobPut{purpose, target_id, size,
  mime, sha256}`, then exactly `size` raw bytes, then FIN. The server verifies
  size limits (`max_avatar_bytes`, `max_comment_length`, `max_attachment_bytes`)
  and the hash, stores it, applies it (avatar/comment/description), and writes
  one `Result` (`hash` set on OK) followed by FIN.

  The server decides as much as it can from `BlobPut` alone and answers
  before reading the body (then stops reading with STOP_SENDING):

  - size limits and media type (`CODE_BLOB_TOO_LARGE` / `CODE_INVALID_ARGUMENT`);
  - permission: `AVATAR` / `COMMENT` only for yourself (`target_id` 0 or your
    session), `CHANNEL_DESCRIPTION` needs Write on `target_id`, `ATTACHMENT`
    needs TextMessage in your current channel (`CODE_PERMISSION_DENIED`,
    `CODE_NOT_FOUND`);
  - the per-session upload quota, `-blob-upload-bytes-per-minute` of declared
    size, and the server-wide limit on uploads in progress,
    `-blob-uploads-in-flight-bytes` (`CODE_RATE_LIMITED`; retry later).

  While the body arrives, an upload that brings less than 8 KiB/s over a 5 s
  window, once 10 s have passed, is aborted (`CODE_INVALID_ARGUMENT`).
  New content that would take the stored blobs past `-blob-store-max-bytes`
  is refused with `CODE_BLOB_TOO_LARGE`; content already stored is always
  accepted. An upload refused when applied (permissions changed meanwhile)
  is not kept if this upload created it and no other operation used it.

  An attachment is pending until it is included in an accepted message
  with at least one connected recipient. Pending uploads have five minutes
  to be used and share a server-wide byte and item limit. New pending content
  beyond that limit gets `CODE_RATE_LIMITED`. An expired attachment has to be
  uploaded again before it can be sent.

  Published blobs without another current reference (sent attachments,
  replaced avatars and comments) are deleted once not stored, used, or
  fetched for `-blob-gc-age` (default 6 h), so an attachment link in old
  chat history may answer `CODE_NOT_FOUND`.

  A guest's avatar is remembered by key fingerprint and set again when that
  key next joins, but only while the guest keeps coming back: it is
  forgotten after `-guest-avatar-retention` (default 30 days) without a
  visit, and when more than `-guest-avatar-max` guests have one, the least
  recently used are forgotten first. A forgotten avatar simply is not set
  on the next join.

  A registered account that has not connected for `-account-retention`
  (default 365 days) is deleted, with its keys, so its avatar and comment
  blobs are collected like any other unreferenced blob. Accounts online,
  named in an ACL (any group member, an admin among them, or a user entry)
  or holding an `-admin-fingerprints` key are never deleted this way. The
  key of a deleted account joins as a guest again.

## 7. Close codes

The server closes a session with a WebTransport application error code
(`WebTransport.closed` resolves with `{closeCode, reason}`):

| Code | Meaning |
| --- | --- |
| `0` | normal |
| `1` | protocol error (bad frame, wrong stream order, handshake message after auth) |
| `2` | internal server error |
| `3` | control frame over 256 KiB |
| `4` | reserved: server cannot serve sessions (never sent by the current server; clients treat it as final) |
| `100 + RejectReason` | handshake rejected (`101` wrong version … `111` invalid link code) |
| `200 + RemoveReason` | removed after admission: `200` left, `201` kicked, `202` banned, `203` timeout, `204` replaced, `205` shutdown, `206` slow consumer, `207` protocol error |

Clients treat `103` (wrong password), `106`/`202` (banned), `201` (kicked) and
`204` (replaced) as fatal: show the reason, do not auto-reconnect.

## 8. Permissions

Bit values are Mumble's (`ChanACL::Perm`):

| Permission | Bit | Notes |
| --- | --- | --- |
| Write | `0x1` | edit channel and its ACL |
| Traverse | `0x2` | see/pass through the channel |
| Enter | `0x4` | join the channel |
| Speak | `0x8` | talk in the channel (else suppressed) |
| MuteDeafen | `0x10` | mute/deafen/suppress/priority others |
| Move | `0x20` | move others |
| MakeChannel | `0x40` | create subchannels |
| LinkChannel | `0x80` | link channels |
| Whisper | `0x100` | whisper/shout into the channel |
| TextMessage | `0x200` | send text messages |
| MakeTempChannel | `0x400` | create temporary subchannels |
| Listen | `0x800` | listen to the channel |
| ScreenShare | `0x1000` | start a screen share in the channel (not a Mumble bit; implied by Write) |
| Camera | `0x2000` | send camera video in the channel (not a Mumble bit; implied by Write) |
| Kick | `0x10000` | root only |
| Ban | `0x20000` | root only |
| Register | `0x40000` | root only |
| SelfRegister | `0x80000` | root only |
| ResetUserContent | `0x100000` | root only |
| Cached | `0x8000000` | marks a `PermissionInfo` value; never granted |

Default for everyone before any ACL: Traverse | Enter | Speak | Whisper |
TextMessage | MakeTempChannel | Listen | ScreenShare | Camera (`0x3F0E`). Root-only bits are always
evaluated in the root channel. ACL evaluation and group membership follow
murmur's `ChanACL::hasPermission` and `Group::isMember`: group expressions
take the prefixes `!` (invert), `~` (evaluate in the ACL's channel), `#token`
and `$fingerprint`, and the special groups `all`, `auth`, `in`, `out`, `sub,a,b,c`.

When an ACL, group, token or registration changes, the server sends
`PermissionInfo{flush: true}`; clients drop every cached permission, then
record the mask it carries: the server always fills in your fresh root
mask (`channel_id` 0, `Cached` set). Other channels are unknown again
until you send `PermissionQuery`.

## 9. Screen sharing

A user shares their screen as **VP9** video (profile 0, 8-bit 4:2:0) on QUIC
uni streams, plus optional **Opus** share audio on datagram type 2. Only
clients that sent `Hello.capabilities` `"screen-share-v2"` may use any of it;
others (including `"screen-share-v1"`, retired) see `UserState.screen_share`
but are never sent video. Camera video (section 12) is the same pipeline
with its own capability, messages and stream kinds; nothing in this
section changes for it.

**Layers.** The sharer prepares the video so the server has little to do: it
encodes up to **2 layers** (simulcast: the full size and, for a large
screen, a smaller one), each with up to **3 temporal layers** (VP9 L1T3), and
paces itself to its own uplink. The server picks, **per viewer**, a layer and
how many temporal layers to forward, from its own estimate of that viewer's
bandwidth (see *Per-viewer adaptation*), and switches only at keyframes. When
the server runs with `-video-transcode`, it adds one more layer it encodes
itself from the smallest client layer: a low rung for viewers no client layer
fits, whose bitrate follows those viewers. That is the only decoding and
encoding the server does, at most one transcoder per share, started only
while a viewer needs it, in an `ffmpeg` child process (never in the server
process).

`ServerConfig.screen_share` carries the limits (`enabled`, `max_width`,
`max_height`, `max_fps`, `max_bitrate`, `max_frame_bytes`,
`max_audio_bitrate`, `max_shares_per_channel`, `transcode`). `max_bitrate`
is the whole share: all its client layers together.

### Control

| Request | Reply | Rules |
| --- | --- | --- |
| `ScreenShareStart{codec, coded_width, coded_height, framerate, has_audio, audio_channels, layers, temporal_layers}` | `ScreenShareStarted{share_id}` | needs ScreenShare in your channel; `codec` matches `vp09.00.<level>.08` (two-digit level); width/height even, 16..max; framerate 1..max_fps; `audio_channels` 0, 1 or 2 (`has_audio` needs > 0); `layers` empty (one layer: the coded size at `max_bitrate`) or 1..2 entries, `layers[0]` equal to the coded size, every later one even, ≥ 16 and strictly smaller in both width and height than the one before, bitrates > 0 and summing to at most `max_bitrate`, `transcoded` false; `temporal_layers` 0..3 (all `CODE_INVALID_ARGUMENT`); at most `max_shares_per_channel` shares in the channel (`CODE_CONFLICT`; your own share does not count). Starting again replaces your share: a new `share_id` in one delta, and its viewers keep watching. |
| `ScreenShareUpdate{has_audio}` | `Result` | turn share audio on/off; on needs `audio_channels > 0` (`CODE_INVALID_ARGUMENT`); not sharing is `CODE_NOT_FOUND`. While off, type-2 datagrams from you are dropped. |
| `ScreenShareStop{}` | `Result` | ends your share (`CODE_OK` also when not sharing). |
| `ScreenShareWatch{session, watch}` | `Result` | subscribe/unsubscribe to a share; you must be in the sharer's channel (`CODE_INVALID_ARGUMENT`); an unknown session or one not sharing is `CODE_NOT_FOUND`. Watching yourself is `CODE_INVALID_ARGUMENT`. Unwatching always succeeds. Watching again while subscribed is fine (and asks for a keyframe). |
| — | `KeyframeRequest{share_id, layer}` | server → sharer (also of a camera: `share_id` is then the camera's, section 12): encode a keyframe of that client layer soon (start a new GOP stream of it). At most 1/s per share and layer (later wishes are coalesced and sent when the second is up); sent when a viewer subscribes or is switched to the layer, when a viewer's queue overflows (`0x12`) and when the server could not open or write a viewer's stream, and (layer 0 or 1 being the transcoder's source) when the transcoder starts. Not sent for `0x11` (the keyframe is already there). |

Start, Stop, Update and Watch share a rate limit of 2/s, burst 10
(`CODE_RATE_LIMITED`). A client without the `"screen-share-v2"` capability
gets `CODE_INVALID_ARGUMENT` for all four; with `-screen-share` off they
are `CODE_UNIMPLEMENTED`.

`UserState.screen_share` (`ScreenShareInfo{share_id, codec, width, height,
framerate, has_audio, audio_channels, layers, temporal_layers}`) is set in the snapshot while a user
shares, and in deltas when a share starts or changes; a delta with
`share_id = 0` means the share ended. A share ends on `ScreenShareStop`, a
channel move, disconnect, losing ScreenShare in the channel, being muted
(or deafened) by an admin, or three invalid GOPs within 10 s. Self-mute does
not end it. A move or admin mute carries the end in the same delta as the
channel / mute change; on disconnect `UserRemoved` implies it. When the
strike rule ends a share the sharer also gets an unsolicited
`Result{CODE_INVALID_ARGUMENT}` (`req` 0). Subscriptions end when the share
ends or the viewer leaves the channel. `ScreenShareInfo.layers` always lists
every layer (an empty `ScreenShareStart.layers` is filled in as one), the
transcoded one last with `transcoded` set; its index is fixed for the life of
the share whether or not the transcoder is running.

### Share modes (client behaviour)

The wire carries no mode: a share's mode is visible only as its declared
`framerate`, and the server checks nothing but `1..max_fps` (it never relates
`ts_us` or the number of frames to it; the bandwidth limit is the only rate
it enforces). The web client offers two:

- **High quality** declares at most 5 fps (`min(5, max_fps)`), hints the
  encoder (and the capture track) `detail`, and may use all of
  `max_bitrate`, so each frame gets about six times the bits of a Fast one.
  Frames are encoded as the capture offers them, never faster than the
  target. Under congestion it lowers the bitrate first, then the frame rate
  (5, 3, 2, 1), and only then the resolution (a new `ScreenShareStart`).
  Nothing is sent while the screen is still.
- **Fast** declares 30 fps (`min(30, max_fps)`, and the capture's rate when it
  reports 10 fps or more) and hints `motion`. It encodes on a fixed frame
  clock: one frame every 1/30 s, the newest captured one, or the last one
  again when the screen did not change (a still screen is sent at 30 fps too:
  cheap VP9 inter frames), and `ts_us` is the clock's slot time, so frames are
  evenly spaced in both time and timestamp. A slot the encoder cannot take
  (queue or stream budget full) is lost, not caught up later. Under
  congestion it lowers the bitrate, then the resolution, never the frame
  rate.

In both modes the web client sends a second layer when the top one is
larger than 1280×720: the screen fitted into 1280×720, at a quarter of the
budget (the top layer gets the rest). Neither mode uses temporal layers
(`temporal_layers` 1): Chromium's VP9 L1T2/L1T3 encoders overshoot their
target two- to sevenfold on screen content, which no share budget absorbs,
so slow viewers get the small or the transcoded layer instead; the server
side of temporal layers stays for clients that can keep to a bitrate with
them. The sharer never goes over `max_bitrate`: it keeps a copy of the
server's bucket (95% of the rate, 75% of the burst) and skips a frame the
bucket cannot afford before encoding it, the small layer first served; a
keyframe waits (the GOP carrying on with inter frames) until the bucket can
afford it, after 2 s with inter frames only from what the bucket holds beyond
the keyframe, so it fills (until it is full); for a keyframe the server asked
for that fits the bucket, the inter frames leave it a growing part of the
bucket at once (the whole keyframe after 1.5 s), thinning out rather than
stopping. Each layer's configured bitrate is scaled by how far its
output overshoots. Under uplink congestion, or when the bucket lets through
under a third of the top layer's frames, the controller lowers the top layer
first, and at its floor pauses it altogether (it ends that layer's stream
with FIN and sends no frames until the link recovers) rather than starve the
small layer; the server moves that layer's viewers down at the next
keyframe. In a fast share, when a second or more of video stays backed up
in its streams for two seconds running (an uplink that fell far below the
share's rate), it pauses the top layer at once, without the steps (not in
high quality, whose keyframes alone are worth more than a second). A layer whose last
stream ended with FIN and no next one opened counts as paused after 300 ms.
Periodic keyframes come every 5 s on the top layer and every 2 s on the
small one, so a viewer the server moves down waits little.

Switching mode mid-share is a new `ScreenShareStart` (the replace rule above:
viewers keep watching). Viewers present the frames of a share declared at
15 fps or more on their timestamps, behind a small adaptive playout delay
(one frame interval to start, at most ~100 ms above the fastest recent
frame), so that frames a path delivered in bunches (above all the TCP relay
of section 10) are drawn evenly; a frame that is late when a newer one is due
is skipped. A new GOP's timestamps are placed on the declared frame grid
after the previous GOP's. Slower shares are drawn as soon as they are
decoded.

### Video streams

```
0x04 header: [0x04][share_id u32][layer u8][gop u32]
0x14 header: [0x14][uvarint sender session][share_id u32][layer u8][gop u32]
frame:       [uvarint n][flags u8][ts_us u32][vp9 n bytes]
```

Integers big endian. `layer` indexes `ScreenShareInfo.layers` (on `0x04`
only a client layer: below `len(ScreenShareStart.layers)`, else `0x10`).
`n` counts only the VP9 bytes (1..`max_frame_bytes`). Flags: `K` (`0x01`)
marks a keyframe; `T` (bits `0x06`, `flags >> 1 & 3`) is the frame's
temporal layer id, below the share's `temporal_layers` (0 when it has none)
and 0 on a keyframe; `0xF8` are reserved and must be 0. A frame of temporal
layer *t* may reference only frames of layers ≤ *t* (what VP9 L1T*n*
produces), so dropping every frame above some *t* leaves a decodable
stream. `ts_us` is the frame's time in microseconds since the GOP's
keyframe.

**One GOP per stream.** A sharer opens a new `0x04` for every keyframe of a
layer; the first frame must have `K` and be a VP9 keyframe, every later
frame on the stream must be an inter frame without `K`. Each layer has its
own GOP sequence: on `0x04` `gop` increases by at least 1 per stream of the
same share and layer. A sender has at most **2** open `0x04` streams per
layer (the finishing GOP and the next); more are reset with code `0x03`. A
client without the capability has its `0x04` streams reset with `0x13`.
`gop` is compared with the highest one a `0x04` header of the share and
layer announced, so open the next GOP's stream after the previous header
was sent. Once a newer GOP's keyframe of a layer is relayed, frames still
arriving for an older GOP of that layer are dropped. A `0x04` may stay open
without frames for as long as the screen does not change.

Each viewer stream carries one GOP of one layer. On `0x14` `gop` is the
server's own counter **per viewer and share**, increasing by at least 1 per
stream it opens to that viewer, whatever the layer: a viewer compares it to
know which stream is newer and needs nothing else. The server rebuilds every
`0x14` header and frame header from its own state (sender, share id, layer,
gop; flags `K` and `T`; `ts_us` copied); only the validated VP9 bytes are
relayed. A viewer must accept a new stream of another layer at any time: it
starts with a keyframe of that layer's size.

### Per-viewer adaptation

The server keeps, for each viewer of a share, the layer it sends and the
highest temporal layer it forwards, and an estimate of the viewer's
bandwidth: the rate at which the viewer's streams take bytes while frames
are waiting for it, measured only once such a backlog has lasted a couple
of round trips (before that, the writes fill QUIC's congestion window at
once and say nothing about the link), and how long the oldest queued frame
has waited (*queue delay*). A link with room is not measured, so an
estimate older than ~10 s no longer holds an up step back. A viewer's first stream starts at the largest layer whose
bitrate fits the estimate (the smallest client layer before one exists).

- **Down**, as soon as the queue delay passes ~400 ms or a keyframe does not
  fit the queue: first stop forwarding the highest temporal layer still
  sent (immediately, on the current stream), then, at the lowest, switch to
  the next smaller layer, at that layer's next keyframe (asked for). Below
  the smallest client layer comes the transcoded one, when the server has
  one. While such a switch waits for its keyframe there is no further step
  (the queue of the larger layer keeps the delay high meanwhile), unless
  the queue overflows.
- **Up**, after ~5 s with a short queue and an estimate (when fresh) at
  least 1.3 times what the next step needs: forward one more temporal layer, or switch to
  the next larger layer at its next keyframe (asked for). A step that went
  down again within 10 s waits twice as long before it is tried again (at
  most 60 s); further steps down meanwhile are the link getting worse and
  do not double it again. A step that held for 10 s brings the wait back
  to ~5 s, so the rungs of a recovery after failed probes follow ~10 s
  apart, not one backoff each.
- A layer that sent no frame for 3 s while another sends is treated as
  paused (after 300 ms when its last `0x04` ended with FIN and no next one
  opened; a reset does not count): its viewers switch to the largest layer
  that sends.

A switch keeps the current stream going until the target layer's keyframe
is relayed to the viewer; that stream then ends (FIN, or `0x11` when frames
of it were still queued, or, switching down, while one of its frames is
still being written) and the new one opens. Switching **up**, the larger
layer's keyframe goes out on its new stream *alongside* the current one,
whose frames keep coming, and the switch happens once that keyframe is
written (make before break; a viewer can receive both streams at once and
changes over at the new keyframe, as always). Its wait counts in the queue
delay, so a link that does not carry it within ~400 ms steps down, which
abandons the switch: that stream is reset with `0x11` and the viewer never
stopped seeing the smaller layer.

### Transcoded layer

With `-video-transcode` (`ServerConfig.screen_share.transcode`), every share
gets one transcoded layer, listed last: the smallest client layer fitted into
640×360 (its own size when that is smaller), VP9 profile 0 at 10 fps, one
temporal layer, a keyframe every 2 s. The server starts its transcoder, an
`ffmpeg` child process fed the source layer's frames as they are relayed,
when a viewer is switched onto the layer, and stops it 30 s after the last
viewer left it. Its bitrate is the slowest of its viewers' estimates times
0.7 (room for its keyframes and QUIC's own bytes), between 100 and 400
kbit/s; when that changes by more than half, or the running rate is more than
1.25 times it, at most every 10 s, the transcoder is restarted at the new
rate (the restart's
keyframe opens a new stream). Its output is validated like client video
(against the layer's size) before it is relayed. At most
`-video-transcode-max` transcoders run at once in the whole server; past
that, a viewer that needs one stays on the smallest client layer at the
lowest temporal layer.

The server resets a `0x04` stream (and stops relaying that GOP) when a frame
fails any check below (`0x10`), when the share id is not your live share or
the share ended (`0x13`), or when the share exceeds `max_bitrate` (`0x14`,
1 s burst, or one `max_frame_bytes` frame when that is more). Each invalid GOP (`0x10`) is a strike; three strikes in 10 s end
the share. The viewers' stream for that GOP is reset with the same code; a
sharer that resets its own `0x04` gets its viewers' stream reset with
`0x11` (on a disconnect `0x11` or `0x13`, whichever the server sees first),
and a `0x04` that ends with FIN ends theirs with FIN. A client should treat
every `0x14` reset as "this GOP is lost, wait for the next keyframe"; the
end of a share is only ever signalled by `UserState.screen_share`.

Stream reset codes (WebTransport stream error codes):

| Code | Meaning |
| --- | --- |
| `0x10` | invalid frame or header |
| `0x11` | superseded: a newer GOP started and this viewer was behind |
| `0x12` | congestion: viewer queue overflowed; wait for the next keyframe |
| `0x13` | share ended / not watching |
| `0x14` | over the video bandwidth limit |

Each viewer has its own byte-bounded queue (about 2 s at `max_bitrate`, at
least `max_frame_bytes`) drained by its own sender. A viewer behind on a GOP
when the next keyframe arrives gets the old stream reset (`0x11`) and the
new one opened; a queue overflow resets the stream (`0x12`), drops frames
until the next keyframe, steps the viewer down (above) and triggers a
`KeyframeRequest` for the layer it now needs. A viewer that
stops reading a `0x14` (STOP_SENDING) is treated the same way. A viewer
that subscribes mid-GOP gets its first stream at the next keyframe. A slow
viewer never slows the sharer or other viewers.

### Frame validation

Server and client run the same rules (`server/internal/vp9`,
`web/src/video/validate.ts`) and must agree on every test vector in
`server/internal/vp9/testdata/`:

- **Superframe** (VP9 spec Annex B): if the last byte is a superframe marker
  (`0b110xxxxx`), the index must repeat that byte at its start and hold 1..8
  non-zero frame sizes that sum exactly to the data before the index; each
  sub-frame is validated on its own. Only the first sub-frame may be a
  keyframe, at most one may be shown, and none may itself end in a
  marker-like byte (no nesting: libvpx pads every frame so it never does).
  A packet that ends in a marker-like byte without a valid index is
  rejected; it is never taken for a plain frame.
- **Uncompressed header** (spec section 6.2), read field by field to its end:
  frame_marker 2; profile 0; a `show_existing_frame` frame is exactly its one
  header byte; keyframes and intra-only frames carry sync code `49 83 42`;
  color space neither RGB nor reserved (6) (profile 0 is always 8-bit
  4:2:0); the frame size of keyframes, intra-only frames and inter frames
  that code it explicitly equals the coded size of the stream's layer; render
  size ≤ coded size; loop filter, quantizer, segmentation and tile fields
  present in full (`ref_frame_idx` and the tile log2 values are in range by
  construction: 3-bit slots, column bounds derived from the declared width);
  the trailing bits up to the byte boundary are zero;
  `header_size_in_bytes` is non-zero and leaves at least one byte of tile
  data.
- The validator is stateless. An inter frame that takes its size from a
  reference (`found_ref`) is taken to have the declared size: every size the
  decoder could have stored in a reference slot was checked against the
  declaration.
- A declared size outside 1..65536 matches nothing.
- **GOP**: the first frame on a stream must be marked `K` and its first (or
  only) frame must be a keyframe; later frames must be neither. `T` must be
  below the share's temporal layer count, and 0 on a keyframe. After the
  first failure the stream stays failed.

**Non-goal: proving the compressed data harmless.** VP9 tile data is
entropy-coded; no header parser can show it cannot trigger a decoder bug.
Only transcoding every layer on the server would, and that is ruled out for
performance; the transcoded layer is decoded in a child process for the same
reason.
The remaining risk is contained by the checks above, by browsers decoding in
a sandboxed process, and by the client using only `VideoDecoder` and an
`OffscreenCanvas` (never `<video>`, MSE or blob URLs). One consequence: a frame
that is not a superframe can carry a second frame after the end of its tile
data, and libvpx decodes it too; the header rules above cannot see where the
first frame's tile data ends, so they only hold for the first frame.

### Share audio (datagram type 2)

```
c→s: [0x20|flags][seq u16][body …]
s→c: [0x20|flags][uvarint sender session][seq u16][body …]
```

Flag T (`0x1`) ends a burst as for voice; `0x2`–`0x8` are reserved. Every
packet is one encrypted 20 ms Opus packet (same body limits and TOC rule as
voice, stream 32 of section 11), `seq` counts 10 ms
units. It never touches the voice router: no mute/whisper routing, no voice
bandwidth bucket. The server forwards it only to the share's subscribers,
only while `has_audio` is on, under `max_audio_bitrate`; full send queues
drop it. Bodies too big for a datagram use the voice fallback streams
(`0x03`/`0x13`) with the same type-2 body.

## 10. Relay (WebSocket fallback)

When QUIC cannot reach the server (UDP blocked, a TCP-only reverse proxy in
front, a browser without WebTransport), the client carries the same session
over one WebSocket on the page's TCP origin. Everything above the transport
(handshake, control, voice, blobs, screen sharing, camera video, close
codes) is unchanged:
the relay re-creates WebTransport's streams, datagrams and session close.
QUIC stays the preferred path; clients try it first on every connection.

### Endpoint and admission

`GET /neo/v1/ws` with a WebSocket upgrade (RFC 6455 over HTTP/1.1; HTTP/2
extended CONNECT is not offered). The client must offer the subprotocol
**`neo.v1`**; a request without it, or that is not a WebSocket upgrade, gets
HTTP 400. Then the checks of §2, in the same order and **sharing the same
counters** as WebTransport: Origin → 403, per-IP connection rate → 429,
unauthenticated cap → 503 (a relay session holds an unauthenticated slot
until its handshake completes, exactly like a WebTransport one).

The **client address** (bans, rate limits, `UserStats`) is the TCP peer,
unless the peer is one of `-trusted-proxies` (CIDRs or addresses, default
none): then it is the right-most `X-Forwarded-For` entry that is not itself a
trusted proxy (the left-most if all are; a malformed entry stops the walk).
Without `-trusted-proxies` the header is ignored, so it cannot be spoofed.
The **authority** signed into the handshake transcript (§3) is the upgrade
request's `Host`: the client signs the host of the `wss:` URL it dialled.
From a trusted proxy that sends `X-Forwarded-Host`, its right-most entry
stands in for `Host`, both here and in the Origin check (Caddy rewrites `Host`
to the upstream's address for an `https://` upstream and passes the client's
only in that header). Otherwise a reverse proxy must pass `Host` through
unchanged (nginx: `proxy_set_header Host $host`).

### Framing

Every WebSocket **binary** message is exactly one frame; a text message is a
protocol error. Messages are at most **70 000** bytes (larger: the
WebSocket is closed with status 1009). Integers are **uvarints** (unsigned
LEB128, the encoding of control framing: `encoding/binary`,
`web/src/net/varint.ts`), not QUIC's 2-bit-prefix varints.

```
frame = type:u8 body
0x00 DATAGRAM   body = the datagram (exactly what QUIC would carry)
0x01 OPEN       id:uvarint uni:u8           ; 0 = bidi, 1 = uni; the opener's first frame
0x02 DATA       id:uvarint bytes            ; 1..65536 bytes
0x03 FIN        id:uvarint                  ; the sender's write side is done
0x04 RESET      id:uvarint code:uvarint     ; the sender aborts its write side (CancelWrite)
0x05 STOP       id:uvarint code:uvarint     ; the receiver aborts its read side (CancelRead)
0x06 CLOSE      code:uvarint reason:utf8    ; session close, reason <= 1024 bytes
0x07 PING       token:u64 big-endian        ; either side; the peer echoes it as PONG
0x08 PONG       token:u64 big-endian
0x09 WINDOW     id:uvarint increment:uvarint ; more send credit for one stream
0x0a SESSION_WINDOW increment:uvarint       ; more send credit for the session
```

For example `RESET` of stream 300 with code 4 is `04 ac 02 04`, and
`WINDOW` of stream 2 by 256 KiB is `09 02 80 80 10`. A `WINDOW` or
`SESSION_WINDOW` increment is 1 to 2^53-1 (0 is malformed). Both
implementations test the same byte fixtures
(`server/internal/transport/relaymux/testdata/frames.json`).

Streams:

- Client-opened ids are even (0, 2, 4, …), server-opened odd (1, 3, …), and
  each side's are **consecutive**: a side's first stream is 0 (client) or 1
  (server), each next one its previous + 2. An `OPEN` with any other id
  (reused, decreasing, skipping ahead, wrong parity) is a protocol error. So
  every id below a side's next one was opened, and any frame for an id that
  was never opened is a protocol error; frames for a stream both sides have
  finished are ignored.
- The client's first stream (id 0) must be bidi, and its first data byte is
  the control kind `0x00`, exactly as on WebTransport. Kind bytes are just the
  first data byte of a stream, so every kind of §2 works unchanged. **The
  server opens only uni streams**; a server-opened bidi stream is a protocol
  error for the client.
- A uni stream carries `DATA`/`FIN`/`RESET` only from its opener and `STOP`
  only from the other side. `OPEN` may be followed by `DATA` at once.
- `RESET` discards the receiver's unread data; the receiver of `STOP` answers
  with `RESET` (same code), as QUIC does. `DATA` after `FIN` is a protocol
  error.
- The server accepts at most **100** live client-opened streams of each type
  (bidi, uni); one more is a protocol error (QUIC's MAX_STREAMS, fixed).

Flow control (credit, like QUIC's MAX_STREAM_DATA / MAX_DATA, but with
increments; datagrams are exempt):

- Every stream starts with **256 KiB** of send credit in each direction, and
  the session with **4 MiB**, shared by every stream's `DATA` in one
  direction. Both are fixed by the protocol, not negotiated.
- A sender never sends more `DATA` bytes on a stream than that stream's
  credit, nor more in all than the session's; out of credit, it waits (its
  writes block), it does not fail. `FIN`, `RESET` and every other frame need
  no credit.
- A receiver grants more as its **reader consumes**: once the reader has
  taken half a window since the last grant, it sends `WINDOW id increment`
  bringing the stream's credit back to 256 KiB ahead of what was read, and
  likewise `SESSION_WINDOW` for the session (4 MiB ahead of what was
  consumed). Bytes a receiver discards (stream reset, or `STOP`ped, and
  `DATA` still in flight for such a stream or a finished one) count as
  consumed for the session at once. No grants after `FIN` or for a stream the
  receiver is done with.
- `DATA` past a stream's or the session's credit is a protocol error (code
  `1`), as is a `WINDOW` that takes a credit past 2^53-1, a `WINDOW` for a
  stream the sender of it writes (a peer-opened uni stream), and one for an id
  never opened. A `WINDOW` for a finished stream is ignored.
- So a reader that pauses (a blob upload body waiting for its precheck, a
  video stream nobody reads) stalls only its stream, never the session, and
  the memory a peer can make the other side hold is bounded by the session
  credit (4 MiB), however many streams it opens.

Scheduling and datagrams:

- Senders write control-plane frames (`OPEN`, `RESET`, `STOP`, `CLOSE`, `PING`,
  `PONG`, `WINDOW`, `SESSION_WINDOW`) and `DATAGRAM`s first, then stream `DATA` round-robin in chunks of at
  most 16 KiB, so a blob or a screen share or camera GOP never holds voice or control
  back for long. A stream's `FIN` follows its last `DATA`.
- `DATAGRAM` is lossy by contract: a sender drops it (never queues it behind
  other data) when its outbound queue is backed up. The server (and the Go
  client) queues at most 128, dropping the **oldest** first, and drops any
  that waited more than **200 ms**, so what it sends is always the freshest
  voice; unread inbound datagrams also drop the oldest past 128. The browser
  drops when `WebSocket.bufferedAmount` is over 64 KiB, and hands stream
  data to the socket only while it holds under 32 KiB (in chunks of at most
  16 KiB), so datagrams always have room. Voice must never pile up latency on
  TCP. The Go ends set `TCP_NOTSENT_LOWAT` (32 KiB, best effort: Linux and
  macOS) on the relay's TCP connection, so bulk data does not sit in the
  kernel's send buffer ahead of voice either.
- The relay's datagram limit is **1200** bytes (what QUIC usually allows), so
  voice sizing and the fallback rules of §5 apply unchanged. A received
  `DATAGRAM` with more than 1200 bytes is dropped (not a protocol error).

Close and liveness:

- `CLOSE` ends the session like WebTransport's `CloseWithError`, with the
  close codes of §7 (`errorFromClose` works unchanged). After sending it the
  sender closes the WebSocket with status 1000. The server flushes queued
  stream data (up to 1 s) before its `CLOSE`, so a `Reject` reaches the client
  ahead of the close.
- A WebSocket that ends without `CLOSE` is a lost connection (retriable), like
  a WebTransport session that ends without a code.
- The server sends `PING` every 10 s; **no frame at all** from the peer for
  30 s closes the session (the QUIC idle timeout; reported as
  `REMOVE_REASON_TIMEOUT`). `RTT` in the stats is the smoothed `PING`→`PONG`
  time. A side owes only the PONG for the latest PING (earlier unanswered
  ones are not answered), so PINGs cannot pile up replies.
- A peer that does not take a WebSocket message for **15 s** (it stopped
  reading; its TCP window stays shut) is dropped as a lost connection. Its
  queued control frames are bounded too: past 65 536 the session closes with
  code `1`.
- The 60 s "no control traffic" rule of §2 and everything above the
  transport are unchanged.

## 11. End-to-end encrypted audio

The design, the threat model and the rekeying rules are in
[`e2ee.md`](e2ee.md); the Go and TypeScript implementations
(`server/internal/e2ee`, `web/src/e2ee/crypto.ts`) are pinned to
`server/internal/e2ee/testdata/vectors.json`. This section is the wire
contract.

### Agreement key

Each connection makes a fresh ECDH P-256 key and sends, in
`Authenticate.e2ee_key`, its public point (`dh_public`, 65 bytes
uncompressed) and the identity key's P1363 signature over

```
"mumble-neo/1 e2ee-key\x00" || server_id(16) || SHA-256(identity SPKI)(32) || dh_public(65)
```

The server refuses the join with `BAD_SIGNATURE` unless the point is valid
and the signature verifies under `public_key_spki`, then publishes
`E2eeKey{dh_public, signature, identity_spki}` in the session's `UserState`
(snapshot and join; never in a delta). Clients verify it themselves before
use (e2ee.md section 2.1).

### Bridged sessions

`UserState.bridged = true` marks a classic Mumble client connected through
the server's bridge. The bridge is an ordinary session that does everything
above on the classic user's behalf, so its agreement key and sender keys
are held by the server, and audio to or from that user (including every
stream whose audience contains it) is readable by the server. The server sets
the field in the snapshot and the join (`false` for everyone else; never in a
delta), and only for sessions the bridge created; no client message can set
it. Clients should show it on the user and warn when a bridged session is in
the audience of what they send or among what they hear (e2ee.md section 1).

### Sender keys

```
E2eeSenderKeys{stream, key_id, entries[{session, wrapped}]}   client → server, reply Result
E2eeSenderKey{sender, stream, key_id, wrapped}                server → each listed recipient
E2eeKeyRequest{session}                                       client → server (the sender asked), reply Result;
                                                              server → that sender (session = the requester)
```

| Field | Rule |
| --- | --- |
| `stream` | `0` target 0, `1`–`30` voice target *n*, `32` share audio (`31`, loopback, is never sent) |
| `key_id` | > 0, increasing per connection across all streams |
| `entries` | 1 to 1024, distinct sessions, not yourself; a larger audience takes several messages with the same `stream` and `key_id` |
| `wrapped` | exactly 60 bytes: `nonce(12) || AES-256-GCM(W(sender→recipient), sender key(32))` |

Anything else is `CODE_INVALID_ARGUMENT`. Entries for sessions not online
are skipped. Each recipient receives only its own entry, in order with the
roster deltas, and the sender's `Result` follows the fan-out.
`E2eeSenderKeys` is limited to 20 messages per second (burst 64) and 2048
entries per second (burst 8192); `E2eeKeyRequest` to 5 per second (burst
20); excess gets `CODE_RATE_LIMITED`. `E2eeKeyRequest` for an unknown
session is `CODE_NOT_FOUND`, for yourself `CODE_INVALID_ARGUMENT`.

### Frames

```
body       = key_id u32 || counter u32 || AES-256-GCM(FK, nonce(0), opus, aad)
sealed pos = AES-256-GCM(FK, nonce(1), x f32 LE || y f32 LE || z f32 LE, aad)     ; 28 bytes
nonce(d)   = u8 d || 0x000000 || u32 key_id || u32 counter
aad        = u8 (type << 4 | T) || u32 sender session || u16 seq || u32 key_id || u32 counter
FK         = HKDF-SHA256(sender key, salt "", "mumble-neo/1 e2ee frame\x00" || u32 sender || u8 stream || u32 key_id)
W(A→B)     = HKDF-SHA256(ECDH(A, B), salt "", "mumble-neo/1 e2ee wrap\x00" || A.dh_public || B.dh_public)
wrap aad   = "mumble-neo/1 e2ee sender-key\x00" || u32 sender || u32 recipient || u8 stream || u32 key_id
```

`type` is the datagram type (0 voice, 2 share audio); `counter` starts at 0
for each key and never repeats under it. The server reads none of this; it
only checks the body's length and forwards the body and the sealed position
unchanged (or drops the position between different plugin contexts).

## 12. Camera video

A user sends their webcam as **VP9** video (profile 0, 8-bit 4:2:0): a
second video, independent of a screen share, so a user may have both live
at once. There is no camera audio: voice is the audio. Camera video is the
pipeline of section 9 (client layers and temporal layers, the stream
format, frame validation, the bandwidth bucket, per-viewer adaptation, the
transcoded layer, keyframe requests, the strike rule, reset codes) with its
own capability, messages, stream kinds, limits and counters; this section
lists what differs, and section 9 holds for everything it does not
mention (read "camera" for "share" there).

Only clients that sent `Hello.capabilities` `"camera-v1"` may send or
watch cameras. The capability is independent of `"screen-share-v2"` (a
client may have either or both). Every client, whatever its capabilities,
sees `UserState.camera` (a client that does not know the field ignores
it), but camera video (`0x15`) goes only to `"camera-v1"` clients that
subscribed, so older clients (the native ones, older web builds) never get
anything new.

`ServerConfig.camera` carries the limits (`CameraConfig{enabled,
max_width, max_height, max_fps, max_bitrate, max_frame_bytes,
max_cameras_per_channel, transcode}`). A camera's coded size must fit
`max_width` × `max_height` in either orientation: its long side at most
`max_width`, its short side at most `max_height` (an upright 720×1280 phone
camera fits 1280×720). `max_bitrate` is the whole camera, all its client
layers together. Defaults: 1280×720, 30 fps, 2 Mbit/s, 256 KiB frames,
16 cameras per channel ([configuration.md](configuration.md#camera-video)).

### Control

| Request | Reply | Rules |
| --- | --- | --- |
| `CameraStart{codec, coded_width, coded_height, framerate, layers, temporal_layers}` | `CameraStarted{share_id}` | needs Camera in your channel; `codec` matches `vp09.00.<level>.08`; width/height even, short side ≥ 16, within `max_width` × `max_height` in either orientation; framerate 1..max_fps; `layers` and `temporal_layers` as for `ScreenShareStart` (empty: one layer of the coded size at `max_bitrate`; else 1..2 entries, `layers[0]` the coded size, every later one even, ≥ 16 and strictly smaller in both width and height than the one before, bitrates > 0 summing to at most `max_bitrate`, `transcoded` false; `temporal_layers` 0..3) (all `CODE_INVALID_ARGUMENT`); at most `max_cameras_per_channel` cameras in the channel (`CODE_CONFLICT`; your own camera does not count, screen shares never do). Starting again replaces your camera: a new `share_id` in one delta, and its viewers keep watching, with their caps. |
| `CameraStop{}` | `Result` | ends your camera (`CODE_OK` also when none is live); your screen share stays. |
| `CameraWatch{subscriptions}` | `Result` | subscribe to, unsubscribe from, or change the cap of several cameras at once; 1..64 `CameraSubscription{session, watch, cap}` entries, at most one per session, never your own (all `CODE_INVALID_ARGUMENT`). An entry with `watch` needs a session with a live camera (`CODE_NOT_FOUND`, also for an unknown session) in your channel (`CODE_INVALID_ARGUMENT`); one without `watch` always passes (also for a camera that is gone). **Every entry is checked before any is applied**: on a failure the `Result` has the first failing entry's code, its session in `Result.session`, and nothing changed. A `watch` entry for a camera you already watch replaces that subscription's cap (see *Viewer caps*); it asks for no keyframe and opens no stream unless the new cap moves you to another layer. A new subscription asks the camera's user for a keyframe of its smallest client layer. |
| — | `KeyframeRequest{share_id, layer}` | as in section 9, with the camera's `share_id`. |

`CameraStart` and `CameraStop` share a rate limit of 2/s, burst 10;
`CameraWatch` has its own, 5/s, burst 20 (a client joining a channel
subscribes to every camera there with one message; a grid resizing its
tiles sends new caps). Neither touches the screen share bucket. A client
without `"camera-v1"` gets `CODE_INVALID_ARGUMENT` for all three; with
`-camera` off they are `CODE_UNIMPLEMENTED`.

`UserState.camera` (`CameraInfo{share_id, codec, width, height, framerate,
layers, temporal_layers}`) is set in the snapshot while a user's camera is
live, and in deltas when it starts or changes; a delta with `share_id = 0`
means it ended. `layers` always lists every layer (an empty
`CameraStart.layers` is filled in as one), the transcoded one last with
`transcoded` set, its index fixed for the life of the camera. Camera ids
and screen share ids come from **one id space**: a camera's `share_id`
never equals a live screen share's, so `share_id` alone names a video (in
`KeyframeRequest`, in stream headers and on the client).

A camera ends on `CameraStop`, a channel move, disconnect, losing Camera in
the channel, being muted (or deafened) by an admin, an admin turning
`camera_enabled` off (`actor` the admin), or three invalid GOPs within 10 s
(the user also gets an unsolicited `Result{CODE_INVALID_ARGUMENT}`, `req`
0). These are the screen share's rules (an admin mute is moderation, and
silences a user's video as well as their voice); self-mute and self-deafen
do not end it. A move or admin mute carries the end in the same delta as
the channel / mute change, together with the screen share's end when
there is one; on disconnect `UserRemoved` implies it. Ending a screen share
never ends the camera, nor the other way round. Subscriptions end when the
camera ends or the viewer leaves the channel (or disconnects).

### Video streams

```
0x05 header: [0x05][share_id u32][layer u8][gop u32]
0x15 header: [0x15][uvarint sender session][share_id u32][layer u8][gop u32]
frame:       [uvarint n][flags u8][ts_us u32][vp9 n bytes]
```

Byte for byte the `0x04` / `0x14` format of section 9, with the same rules:
flags `K` and `T`, one GOP per stream, `gop` increasing per layer on
`0x05`, at most **2** open `0x05` streams per layer, the server's own `gop`
counter per viewer and camera on `0x15`, a new `0x15` of another layer at
any time, the reset codes `0x10`–`0x14` with the same meanings. A `0x05`
whose `share_id` is not your live camera (a screen share's id included) is
reset with `0x13`, as is a `0x04` naming a camera; a client without
`"camera-v1"`, or with `-camera` off, has every `0x05` reset with `0x13`.
A session may have at most 8 video streams open in all (`0x04` and `0x05`
together). Frames are validated against the camera's layer sizes and its
temporal layer count (section 9, *Frame validation*); the camera's
`max_bitrate` bucket (1 s burst, or one `max_frame_bytes` frame when that
is more) is its own, apart from the screen share's.

Each viewer has a byte-bounded queue per subscription (about 2 s at the
camera's `max_bitrate`, at least `max_frame_bytes`) and, over all its
queues (every camera it watches, and a screen share), at most twice the
largest single bound; a frame that does not fit either is a queue overflow
(`0x12`, step down, keyframe request), so a viewer of a 16-camera grid
holds about 1 MB at most, not 16 queues' worth.

### Per-viewer adaptation

The estimator, the queue delay, the thresholds and timers, the
make-before-break up switch and paused layers are those of section 9.
Three things differ.

**The ladder is ordered by frame rate.** Temporal layer *t* of a client
layer with *T* temporal layers runs at `framerate / 2^(T-1-t)` (L1T3 at 30
fps: 7.5, 15, 30 fps); the transcoded layer runs at 10 fps. On a layer with
a smaller one below it (a client layer, or the transcoded layer unless it
was refused lately), the server drops temporal layers only while the frame
rate left is at least **15 fps**, then switches to the smaller layer (with
as many temporal layers as the estimate fits, or only the lowest before
there is an estimate); it goes below 15 fps only on the smallest layer it
can reach. Up steps mirror that: one more temporal layer up to the layer's
top, then the next larger layer, only at a temporal layer of at least 15
fps (or that layer's top, when even that is slower). For a 30 fps L1T3
camera of 1280×720 and 640×360 the rungs are

```
720p 30 fps → 720p 15 fps → 360p 30 fps → 360p 15 fps → 360p 7.5 fps (→ transcoded)
```

where a screen share goes 720p 30 → 15 → 7.5 fps, then 360p. For camera
content (faces, gestures, lips moving with the voice) the frame rate
matters more than the size: below ~15 fps a talking head reads as a slide
show and loses lip sync, while half the resolution in a grid tile is
hardly seen. That is WebRTC's "maintain frame rate" choice for camera
content, where screen content (text) keeps its resolution.

**A viewer's subscriptions share its link.** All of one viewer's
forwarders (every camera it watches, and its screen share) go through one
connection, so the server coordinates them:

- a down step of any of them is congestion on that link: it restarts the
  calm period ("~5 s with a short queue") of every one of them;
- up steps are serialised: at most one per second for the whole viewer,
  so one probe's effect (a down step) shows before the next probe.

A viewer of a single video behaves exactly as in section 9. Limitation:
the bandwidth estimate stays per subscription. Each one measures the part
of the link its own streams get while frames wait, so with N videos
competing each reads about 1/N of the link: cautious (never above the
link), but the server does not divide a viewer's link between its cameras
by importance; caps are how a client says which tile matters.

**Viewer caps** bound the ladder (next).

### Viewer caps

Each subscription has a cap, `CameraViewCap{max_short_side, max_fps,
max_bitrate}` (0: no limit, per field; an unset cap is no cap), set by the
`CameraWatch` entry that subscribes and replaced whole by every later
`watch` entry for the same camera. It removes the top of that viewer's
ladder, whatever layers the camera offers:

- A **layer** is allowed when `min(width, height) ≤ max_short_side` and
  its lowest temporal layer's bitrate (the layer's bitrate times 50% for
  L1T3, 60% for L1T2, 100% for one temporal layer) is at most
  `max_bitrate`. The largest allowed layer is the top of the ladder; when
  none is allowed, only the smallest layer is (the transcoded one, when the
  camera has one).
- On each layer, **temporal layer** *t* is allowed when its frame rate (as
  above) is at most `max_fps` and its bitrate (50% / 70% / 100% of the
  layer's for L1T3, 60% / 100% for L1T2) is at most `max_bitrate`. The
  lowest temporal layer is always allowed.
- The cap is only a ceiling: the adaptation still steps down for the
  link, and never above the cap. A cap lowered while watching takes effect
  at once for temporal layers (on the current stream: the frames above
  stop), and for a layer that is no longer allowed at the allowed layer's
  next keyframe (a `KeyframeRequest` goes out; the current stream goes on
  until then, as for any down switch). A raised cap is reached by ordinary
  up steps (about 5 s per rung on a link with room).
- `max_bitrate` also bounds what the camera's transcoder is run at for
  this viewer (the slowest of its viewers' `0.7 × estimate` and caps).
- When the cap leaves only the transcoded layer and the server cannot run
  another transcoder, the viewer gets the smallest client layer at its
  lowest temporal layer.

The first stream of a new subscription is of the smallest client layer with
every temporal layer the cap allows (as in section 9), or of the largest
layer the cap allows when that is smaller.

### Transcoded layer

With `-camera-transcode` (`ServerConfig.camera.transcode`, which needs the
server's transcoder, `-video-transcode`), a camera whose smallest client
layer is larger than 320×180 gets one transcoded layer, listed last: that
layer fitted into 320×180 (180×320 upright), VP9 profile 0 at 10 fps, one
temporal layer, a keyframe every 2 s, its bitrate chosen from its viewers
as in section 9 (100–400 kbit/s, and the viewers' caps). A camera whose
smallest client layer is 320×180 or smaller gets none: its lowest temporal
layer already costs less than a transcoder could make. At most
`-camera-transcode-max` camera transcoders run at once in the whole server,
counted apart from `-video-transcode-max`, so cameras cannot take the
screen shares' transcoders.

### Client behaviour

The wire carries no quality mode; this is what the web client does
(`web/src/video/cameraPlan.ts`, `cameraRate.ts`, `cameraWatch.ts`,
`web/src/engine/camera.ts`). Other clients may tune the numbers.

**Capability.** The web client sends `"camera-v1"` when the browser can
decode VP9 off the main thread (`VideoDecoder` and `OffscreenCanvas`):
such a client can always watch; sending also needs `getUserMedia` and a VP9
`VideoEncoder`, or the camera button says why it is unavailable.

**Temporal layers: L1T3.** Measured in headless Chromium 153 (WebCodecs VP9,
`latencyMode` realtime, `bitrateMode` variable, `contentHint` motion) on
camera-like content (a synthetic talking head with sensor noise, and
Chromium's fake camera), 20 s per run at 720p (1.2 and 0.6 Mbit/s targets)
and 360p (450 and 200 kbit/s): L1T3 kept to 0.97–1.01× of its target in
every run, where one temporal layer ran 7–14% over on noisy content and
L1T2 1.18–1.20× over at 360p 200 kbit/s. On the noisy sources temporal
layer 0 carried 50–52% of the bitrate and layers 0–1 69–74%, close to the
50% / 70% the viewer caps assume (on content too easy for the target the
base layer carries less, 33–35%, which errs on the safe side). So cameras
declare `temporal_layers` 3 where `isConfigSupported` accepts `"L1T3"`, else
1; screen shares stay at 1 (section 9: their content is what overshoots).

**Sending: a ladder of operating points.** Each point is a size (by its
short side, in the capture's shape and orientation, never upscaled, within
`max_width` × `max_height` either way) and a frame rate, with a budget for
the whole camera; above 180p it sends two layers, its size and half of it,
the top layer getting 3/4 of the budget:

| Step | Size | fps | Budget | Layers (720p capture) |
| --- | --- | --- | --- | --- |
| 0 | 720p | 30 | 2.0 Mbit/s | 1280×720 1.5M + 640×360 500k |
| 1 | 720p | 24 | 1.6 Mbit/s | 1280×720 1.2M + 640×360 400k |
| 2 | 540p | 30 | 1.2 Mbit/s | 960×540 900k + 480×270 300k |
| 3 | 540p | 24 | 1.0 Mbit/s | 960×540 750k + 480×270 250k |
| 4 | 360p | 30 | 700 kbit/s | 640×360 525k + 320×180 175k |
| 5 | 360p | 24 | 560 kbit/s | 640×360 420k + 320×180 140k |
| 6 | 360p | 20 | 450 kbit/s | 640×360 338k + 320×180 112k |
| 7 | 360p | 15 | 350 kbit/s | 640×360 263k + 320×180 87k |
| 8 | 180p | 15 | 150 kbit/s | 320×180 150k (one layer) |

The order is "balanced" for faces: the frame rate stays at 24 fps or more
until the picture is down to 360p (below ~15 fps a talking head reads as a
slide show and loses lip sync, while a smaller picture in a grid tile is
hardly seen), and 15 fps is reached only at 360p. Budgets are capped by the
preset and `max_bitrate`; steps a small capture cannot fill (a 640×480
webcam has no 720p) are left out. Every encoder aims at 85% of its
declared layer bitrates, and keeps the screen share's bucket copy,
overshoot correction, keyframe waiting and banking, and top-layer pause
(section 9). Keyframes come every 4 s on the top layer and every 2 s on the
small one, and on `KeyframeRequest` (at most 1/s per layer). Frames are taken
on a frame clock at the step's rate, stamped on its grid.

**Dynamic adaptation.** Once a second the controller looks at the same
signals as a screen share's (frames dropped for the stream budget, bytes
backed up in the streams and their growth, the Pong's RTT and datagram
loss). Congested: the top layer's bitrate goes down 30% (50% when severe)
to a floor (55% of its ceiling, 30% at the last step); a second more at the
floor and the controller takes the next step. A step of the same size (30 ->
24 fps) is taken in place: the frame clock slows, nothing restarts, and
once it has held 5 s a new `CameraStart` declares the new frame rate; a step
to another size is a new `CameraStart` at once (viewers keep watching). At
the last step it pauses the top layer, then lowers the small layer. A
second or more of video backed up for two seconds running pauses the top
layer at once (the server moves its viewers to the small layer). Recovery,
on three clean seconds: the small layer's bitrate, a paused top layer after
its probe wait (8 s, doubling to 60 s when it has to pause again within
10 s), the top layer's bitrate back to its ceiling, then the step above once
the link has been clean for the up wait (8 s). Hysteresis: a step up that
comes down again within 10 s doubles the up wait (16, 32, 60 s at most); one
that holds 10 s brings it back to 8 s. A `0x14` reset of its own stream cuts
both layers at once (60% / 80%).

**Send quality presets** ("Camera quality", the most you send; changeable
while live, which starts the camera again at the top of the new ladder):

| Preset | Top of the ladder | Budget cap | Capture asked for |
| --- | --- | --- | --- |
| Auto (default) | 720p 30 fps (step 0) | 2 Mbit/s | 1280×720 at 30 fps |
| High | as Auto | 2 Mbit/s | as Auto |
| Mid | 540p 30 fps (step 2) | 1 Mbit/s | 960×540 at 30 fps |
| Low | 360p 30 fps (step 4) | 500 kbit/s | 640×360 at 30 fps |
| Very low | 180p 15 fps (step 8), one layer | 150 kbit/s | 640×360 at 15 fps |

Auto and High send the same; they differ as viewer presets. The adaptation
runs below every cap.

**Viewer quality presets** ("Incoming video quality") map to the
`CameraViewCap` of every subscription; changing it re-sends the watch
entries with the new caps:

| Preset | `max_short_side` | `max_fps` | `max_bitrate` |
| --- | --- | --- | --- |
| Auto (default) | from the tile (below) | 0 | 0 |
| High | 0 | 0 | 0 |
| Mid | 540 | 30 | 1 200 000 |
| Low | 360 | 15 | 500 000 |
| Very low | 180 | 8 | 150 000 |

Auto takes the short side the camera is drawn at in its tile (the tile's
size in CSS pixels, the camera's shape fitted into it, times
`devicePixelRatio`): 180 for a picture of 120 px or less, else that size
rounded up to the next of 360, 540, 720 (10% over a step still counts as
that step), or 0 above 720 (no limit). The steps are the layer sizes
cameras send, so a tile gets the smallest layer that is not upscaled much:
a grid tile 160–200 px high asks for 360 (the 640×360 layer at full frame
rate), not for the 180p layer that is often the server's transcoded one at
10 fps; an enlarged tile asks for more. A tile that has not reported its
size yet asks for 360. Since the steps are coarse, a resize sends a new cap
only when it crosses one.

**Watching.** The cameras of your channel show by themselves in a grid
above the chat (a setting turns that off; then a click on a user's camera
badge shows that one). The UI hands the engine the whole wanted set (camera
user -> cap): the cameras the grid shows whose tile is in view, none while
the page has been hidden for 10 s; it is debounced 250 ms and sent only when
it changed. The engine's planner diffs it against what the server has
applied and sends one `CameraWatch` at a time, at most every 250 ms (well
under 5/s), unsubscribes first, at most 64 entries per message; a viewer
entry (decoder) exists before its subscription goes out, so no stream is
missed. On a failure nothing is applied: the camera named in
`Result.session` (`CODE_NOT_FOUND`, or `CODE_INVALID_ARGUMENT` for one not in
your channel) is set aside and the batch goes again without it; it is tried
again when its camera changes (a new share id), when it stops being wanted,
or after you change channel. Rate limited: the same batch 1 s later.
`0x15` streams are read exactly like `0x14` (the same parser and validator,
a viewer manager of their own, one decoder per camera user, up to 25 at a
time, sizes checked against the limits in either orientation), drawn with
`VideoDecoder` into each tile's `OffscreenCanvas` (never a `<video>` for
remote data); the declared 30 fps cameras are paced by the playout of
section 9, which also presents a camera the server thinned to 15 or 7.5 fps
smoothly on its timestamps. A decoder error waits for the next keyframe.
Your own camera is shown from the local capture (mirrored), never
round-tripped.

**Ending.** The camera stops, and the device is released (camera light off),
on the button, the track ending (unplugged, revoked), the server ending it
(`UserState.camera` share id 0 for yourself: a move, an admin mute, losing
Camera, `camera_enabled` off), a refused restart, disconnecting for good,
and page hide/unload. A short reconnect keeps the capture and starts the
camera again on the new session, as a screen share does.

**Admin UI.** The ACL editor lists the Camera bit (`0x2000`; the default
mask is `0x3F0E`); the server settings dialog has `camera_enabled`; the
status window's Video tab lists cameras and the camera relay counters, the
overview their counts and transcoders, the sessions table camera rates, and
the traffic kinds `camera-video`.
