# End-to-end encrypted audio

Every audio frame mumble-neo carries (channel voice, whispers and shouts,
listeners, loopback and screen share audio) is encrypted by the client that
speaks and decrypted by the clients that hear it. The server keeps routing
it exactly as before (channels, links, listeners, voice targets, ACLs, mute,
suppress, deafen, bandwidth), but it relays ciphertext it cannot decrypt and
cannot alter undetected. This page is the design; [`protocol.md`](protocol.md)
has the wire details it changes (sections 3, 4, 5 and 9).

Status: **design, under review**. Section 12 records the review decisions.

## 1. Threat model

**Adversaries.**

- **The server**, honest-but-curious or malicious: the process, its host, its
  operator, its database, its logs, and anything it forwards to (backups,
  a debugger).
- **The network**: anyone on the path, including a TLS-terminating reverse
  proxy in front of the relay (Caddy in `relay-e2e`), which sees the relay's
  datagrams in the clear inside the WebSocket.

**Protected.**

- **Confidentiality of audio**: the Opus payload of every voice and share
  audio frame, and the position of positional audio, can be read only by
  clients holding the sender's current key for that audience. The server
  never holds one.
- **Integrity and origin**: a frame the server (or the network) forged,
  modified, or attributed to another sender fails authentication and is
  dropped. So does a key the server forged or swapped.
- **Replay**: a frame replayed under the same key is dropped; a key message
  replayed after a newer key is ignored.
- **Audience changes**: a session that leaves an audience (moves away,
  stops listening, is dropped from a whisper target, disconnects) never
  receives a key used after its departure was processed by the sender. A
  session that joins never receives a key used before its arrival was
  processed. See section 5 for the exact guarantee.
- **Forward secrecy per connection**: the key-agreement keys are ephemeral
  (one per connection, non-extractable, never stored), so a later theft of
  an identity key does not decrypt recorded key messages or audio.

**Not protected** (stated so nobody assumes otherwise):

- **The web client itself.** The server serves the JavaScript bundle. A
  malicious server operator can ship a modified client that leaks keys or
  audio. E2EE protects against a compromised *relay* (server process, host,
  database, a proxy, the network), not against whoever controls the code the
  browser runs. A deployment that needs the stronger property must serve the
  client from a trusted origin or pin its build (`ui` build id, section 1 of
  `protocol.md`) and verify it out of band. This is the same limit every
  browser-delivered E2EE product has.
- **Membership is server-asserted.** Who is in a channel, who listens, which
  session a voice target names, and which fingerprint belongs to a session
  all come from the server. A malicious server can make a sender include an
  extra recipient only by showing that recipient as a **visible user** in
  the sender's roster (a "ghost" must appear in the channel or as a
  listener, with a fingerprint). Users who need assurance compare
  fingerprints out of band (the UI shows them). Every key is encrypted to
  a key signed by the fingerprint the roster shows, so the server cannot
  substitute its own key for a real user's without changing that user's
  displayed fingerprint.
- **Senders are not authenticated against other recipients.** A sender key
  is symmetric: every member of an audience holds it and could forge frames
  "from" the sender to the other members (with the server's help to
  deliver them). The server alone cannot. Per-frame signatures would close
  this at ~50 ECDSA signatures per second per speaker; not done (section 12).
- **Metadata.** The server still sees and decides: who is connected and
  their identity fingerprints; channels, links, listens, voice target
  definitions and plugin contexts (all in the clear on the control
  channel); who speaks, when (talk spurts, terminators, seq), to which
  target, to whom it routes; frame sizes and timing; when keys change and
  to whom each key goes (number of wrapped keys per distribution).
  Positional frames are marked as positional. Frame sizes would leak speech
  content with variable bitrate Opus; voice and share audio are encoded at
  **constant bitrate** to blunt that (section 6.4).
- **Denial of service.** The server can drop, delay, misroute or refuse
  anything, including key messages. Clients degrade to silence, never to
  plaintext.
- **Text chat, comments, avatars, screen share video** are not end-to-end
  encrypted by this design.
- **Endpoint compromise** (malware, XSS in the client) is out of scope.

## 2. Keys

| Key | Who holds it | Lifetime | Use |
| --- | --- | --- | --- |
| Identity key `ID` (ECDSA P-256, existing) | the browser, non-extractable | until the user resets it | signs the handshake and the agreement key |
| Agreement key `DH` (ECDH P-256) | the client, non-extractable | **one connection** | pairwise key agreement |
| Pairwise wrap key `W(A→B)` (AES-256-GCM) | A and B | one connection pair | encrypts sender keys from A to B |
| Sender key `SK` (32 random bytes) | the sender and its audience | one **audience epoch** of one stream | derives the frame key |
| Frame key `FK` (AES-256-GCM) | same | same | encrypts frames |

The identity key is ECDSA and cannot do key agreement, hence the separate
agreement key, signed by the identity key.

### 2.1 Agreement key and its announcement

On every connection attempt the client generates a fresh `DH` pair
(`generateKey({name:'ECDH', namedCurve:'P-256'}, false, ['deriveBits'])`;
the private half is non-extractable) and, once `ServerHello` has given it
`server_id`, signs:

```
key_transcript = "mumble-neo/1 e2ee-key\x00"     ; 22 ASCII bytes incl. the NUL
              || server_id                         ; 16 bytes (ServerHello)
              || SHA-256(identity SPKI)            ; 32 bytes: the signer's fingerprint, raw
              || dh_public                         ; 65 bytes, uncompressed P-256 point
signature     = ECDSA-P256-SHA256(ID, key_transcript)   ; P1363 r||s, 64 bytes
```

`Authenticate` carries `e2ee_key {dh_public, signature}`. The server
verifies the signature with `Authenticate.public_key_spki` and that
`dh_public` is a valid point (refusing the join with `BAD_SIGNATURE`
otherwise: there is no unencrypted client), and publishes
`E2eeKey{dh_public, signature, identity_spki}` in that session's
`UserState` (snapshot and join delta; it never changes for a session).

Every client verifies every peer's `E2eeKey` before using it:

1. `SHA-256(identity_spki)`, hex, equals `UserState.fingerprint` of that
   session (the fingerprint the UI shows);
2. the signature verifies under `identity_spki` over `key_transcript` built
   with the client's own `server_id` and that fingerprint;
3. `dh_public` imports as a P-256 point.

A peer that fails is never sent a key and its keys are never accepted. A
later `UserState` for the same session carrying a different `E2eeKey` is
ignored (logged). Binding the fingerprint into the transcript prevents
duplicate-signature key substitution (presenting someone's signed `DH` under
another identity key); binding `server_id` prevents replaying it on another
server.

### 2.2 Pairwise wrap keys

For a sender A and a recipient B, both sides can compute

```
z        = ECDH(A.DH, B.DH)                               ; 32 bytes (x coordinate)
W(A→B)   = HKDF-SHA256(ikm = z, salt = "",
                       info = "mumble-neo/1 e2ee wrap\x00" || A.dh_public || B.dh_public,
                       L = 32)                            ; AES-256-GCM key, non-extractable
```

The order of the public keys makes `W(A→B)` and `W(B→A)` different. Each
client derives `W` once per peer per connection and caches the `CryptoKey`.
A valid AES-GCM tag under `W(A→B)` proves the message came from A (or from
B itself): only the holders of the two `DH` private keys can compute `z`.
This is implicit authentication in the manner of HPKE's Auth mode, so key
messages need no per-message signature (section 12, D2).

### 2.3 Sender keys and streams

A sender encrypts each **stream** under its own sender key:

| stream | Audio | Audience (who gets the key) |
| --- | --- | --- |
| `0` | voice to target 0 (your channel) | section 4.1 |
| `1`–`30` | voice to voice target *n* | section 4.2 |
| `31` | loopback | yourself only: the key never leaves the client |
| `32` | screen share audio | section 4.3 |

A sender key is 32 bytes from `crypto.getRandomValues`, identified by a
**key id**: a u32 that starts at 1 on every connection and increases by one
for every key the client makes, across all its streams (never reused within
a connection). From it both sides derive the frame key:

```
FK = HKDF-SHA256(ikm = SK, salt = "",
                 info = "mumble-neo/1 e2ee frame\x00" || u32 sender_session || u8 stream || u32 key_id,
                 L = 32)                               ; AES-256-GCM, non-extractable
```

Binding the sender, stream and key id into the derivation means a key can
only ever decrypt the frames it was made for, even if a key message were
presented under another sender or stream.

### 2.4 Key distribution

```
wrapped = nonce(12, random) || AES-256-GCM(W(A→B), nonce, SK, aad)    ; 60 bytes
aad     = "mumble-neo/1 e2ee sender-key\x00" || u32 A.session || u32 B.session
       || u8 stream || u32 key_id
```

The sender sends one `E2eeSenderKeys{stream, key_id, entries[{session,
wrapped}]}` per new key, one entry per audience member. The server checks
the shape, then gives each listed, connected recipient its own entry as
`E2eeSenderKey{sender, stream, key_id, wrapped}`. A recipient unwraps with
`W(sender→self)` and the aad rebuilt from the message, its own session and
the claimed sender; a failure drops the message. Then:

- the key id must be **greater** than every key id already accepted from
  that sender for that stream (a replayed or reordered old key is
  ignored);
- the recipient keeps at most **4 keys per (sender, stream)**, oldest
  evicted, and forgets all of a sender's keys when the sender leaves.

Random wrap nonces are safe: a pairwise key wraps at most a few thousand
keys per connection, far below the 2^32 bound for random 96-bit nonces.

## 3. Frames

### 3.1 Layout

The server-visible header is unchanged; what used to be the Opus payload is
now an encrypted **body**:

```
c→s voice:  [hdr][target u8][seq u16][sealed position 28, if P][body]
s→c voice:  [hdr][context u8][uvarint sender][seq u16][sealed position 28, if P][body]
c→s share:  [0x20|T][seq u16][body]
s→c share:  [0x20|T][uvarint sender][seq u16][body]

body        = key_id u32 || counter u32 || AES-256-GCM(FK, nonce(0), opus, aad)    ; 8 + len(opus) + 16
sealed pos  = AES-256-GCM(FK, nonce(1), x f32 LE || y f32 LE || z f32 LE, aad)       ; 12 + 16
nonce(d)    = u8 d || 0x000000 || u32 key_id || u32 counter                           ; 12 bytes
aad         = u8 (type << 4 | T) || u32 sender_session || u16 seq || u32 key_id || u32 counter
```

Integers big endian (positions stay little endian floats inside the
plaintext). A terminator's Opus is empty, so its body is 24 bytes. The
body is at least 24 and at most 8 + 1275 + 16 = 1299 bytes.

### 3.2 Nonces never repeat

`counter` is per key: the sender starts it at 0 for every new key and takes
the next value synchronously, before any asynchronous encryption, for every
frame it seals, including each of a terminator's two copies. A key is
retired before its counter would wrap (2^32 frames, 994 days of speech at
50 frames/s). The nonce's domain byte separates the audio (0) from the
position (1) of the same frame. Every key is fresh randomness, and its
key id is never reused within a connection, so (key, nonce) is unique.

### 3.3 What the aad binds

The aad binds everything a recipient acts on that is outside the
ciphertext: the datagram type (voice vs share audio), the terminator flag,
the sender (the s→c sender field, which the c→s sender knows as its own
session), `seq` (so the server cannot reorder the jitter buffer's view), and
the key id and counter. It does **not** bind:

- `target` / `context`: the server rewrites one into the other. Instead the
  recipient checks that the context fits the key's stream (stream 0:
  normal or listen; 1–30: shout, whisper or listen; 31: loopback; share
  audio: datagram type 2 only) and drops a frame that does not.
- the position: the server removes it when sender and recipient are not in
  the same plugin context (as today). The position is sealed on its own
  under the same frame key and nonce domain 1, with the same aad, so it
  cannot be read, altered, or moved to another frame; it can only be
  dropped.

### 3.4 Receiving

For each frame: parse; look up `(sender, key_id)`; check the context;
check the replay window; decrypt the body (and the position, if present;
a position that fails is dropped with the frame); accept the counter into
the replay window only after the tag verified; check the plaintext is a 20
ms Opus packet (the TOC rule the server used to enforce, now enforced by
recipients, section 8); then hand it to the jitter buffer, the talking
indicator and positional audio. A frame that fails anything is dropped and
counted; it never lights a talking indicator.

**Replay window**: per key, the highest counter accepted plus a 256-frame
bitmap below it (about 5 s of speech). A counter already accepted, or more
than 256 below the highest, is dropped. Reordering within the window is
fine (the jitter buffer reorders by seq anyway).

**Frames before their key** (the key message is on the reliable control
stream, the frame on a datagram, and a rekey may race them): a frame whose
key id is unknown but greater than every key id seen from that sender is
**held**, at most 64 frames (1.3 s) per sender and 2 s each; when the key
arrives they are decrypted in arrival order; when it does not, they expire.
A frame whose key id is below the sender's newest and unknown (evicted) is
dropped.

### 3.5 Cost

Measured in Chrome for Testing 153 (Playwright) on the development box, in the engine Worker:
one AES-256-GCM encrypt plus one decrypt of a 120-byte frame through
`crypto.subtle` took < 0.1 ms at the median and 0.1 ms at p99 (2000 frames),
200 concurrent encrypts 1 ms in all, an ECDH derivation 0.06 ms and a P-256
key generation 0.1 ms. A 20 ms frame budget makes that negligible, so the
design uses WebCrypto AES-GCM rather than a JavaScript cipher. Calls are
asynchronous; ordering does not matter for correctness (nonces are taken
synchronously, the replay window and the jitter buffer tolerate
reordering), and in practice results resolve in submission order.

Wire overhead per frame: 8 (key id, counter) + 16 (tag) = 24 bytes, plus 16
on a positional frame. At 50 frames/s that is 9.6 kbit/s, which the
encoder's bandwidth budget (`PACKET_OVERHEAD_BYTES`) now includes.

## 4. Audiences

The server resolves the audience at routing time with information a client
does not have (ACL Speak and Whisper permissions, group membership). The
sender instead computes, from its own roster (the `ChannelState` and
`UserState` stream it already receives), a **superset** of everyone the
server could route the stream to, and gives the key to every session in it
whose `E2eeKey` verified. The server then delivers frames to a subset of
the key holders. A member of the superset the server would not route to
(lacking a permission, deafened, filtered out by a group) holds a key it
gets no frames for; against a malicious server this is no weaker than a
server-computed audience, since such a server chooses the routing anyway.
Using the client's own view keeps the key decision out of the server's
hands except through the roster, and needs no new audience messages.

Recipients are always other sessions; the sender never wraps for itself.

### 4.1 Stream 0 (target 0)

Your channel `C` and its transitive link closure `L(C)` (links are
undirected, as in the router). The audience is every session whose channel
is in `L(C)`, plus every session listening to any channel in `L(C)`. (The
router additionally needs Speak in each linked channel and excludes
deafened recipients; the superset does not.)

### 4.2 Streams 1–30 (voice targets)

The client tracks the definitions of its `VoiceTargetSet`s that the server
accepted (a refused set leaves the old one, as on the server). For target
*n*, the union over its entries of:

- each listed session that is online;
- for a channel entry: the channel, or its link closure if `links`, plus
  all its descendants if `children`; every session in those channels and
  every session listening to them. The `group` filter and Whisper
  permission are ignored (superset).

Definitions name session ids, so they are forgotten on every reconnect
(the server forgets them too; `state/bind.ts` re-sends them).

### 4.3 Stream 32 (share audio)

Only sessions in your channel can watch your share, and the server sends
share audio only to the share's viewers; the client does not know the
viewer list, so the audience is every session in your channel. The stream
exists from the first share audio frame until the connection ends.

### 4.4 Loopback

Stream 31's key is created locally and never distributed; loopback frames
come back from the server with `context = 31` and `sender = self` and are
opened with it.

## 5. Rekeying

### 5.1 Rule

For every stream, **any change to its audience** (a session added or
removed) makes the next frame use a **new** sender key, distributed to the
new audience only. There is no ratchet or reuse: a joiner always gets a
key made after it joined, a leaver never gets one made after it left.

Triggers, all from roster deltas the client already receives: a user joins
or leaves the server, moves channel, starts or stops listening, a channel
link is added or removed, a channel moves or is removed, your own channel
changes, a voice target is redefined, a peer's `E2eeKey` finishes
verification.

### 5.2 Timing

- The roster update and the audience recomputation happen synchronously
  when the delta is processed. A **removal** retires the stream's key at
  once: from then on no frame is sealed under the old key (frames already
  being encrypted keep it; they were captured before the departure was
  known).
- **Additions** are coalesced for up to 20 ms (a sync snapshot, or a burst
  of joins, becomes one rekey). Until then the joiner simply holds no key.
- The new key is generated synchronously (`getRandomValues`), its frame key
  derived asynchronously; frames sealed meanwhile wait for it (a few
  milliseconds), they are never sent under the old key and never in
  clear.
- The distribution is sent as soon as the wraps are computed, before any
  frame under the new key, on the control stream.

**Guarantee.** A session removed from a stream's audience in the sender's
roster receives no sender key created after that roster update, and so can
decrypt no frame sealed after it. A session added receives only keys
created after it was added, and so can decrypt no frame sealed before. The
sender's roster lags the server's by the one-way delay of the delta, so a
leaver may still be sent (by an honest server: is not, the router has
already stopped) frames sealed during that lag; a joiner hears the sender
about one round trip after it joined.

### 5.3 Cost

A join or leave in a channel of *N* costs every sender in it one
`E2eeSenderKeys` of *N* entries (60 bytes each), so *N*² wrapped keys in
all; for *N* = 20, about 24 KB across the server, once per membership
change, and only symmetric crypto (pairwise keys are cached). Clients
without an encoder (listen-only) send no keys.

### 5.4 Reconnects and loss

- There is no resume: a reconnect is a new session id and a new `DH` key,
  so every peer sees a leave and a join and rekeys; the reconnecting
  client starts from nothing (new keys for all its streams, all received
  keys dropped).
- Key messages ride the reliable control stream, so they are lost only
  with the session. A distribution the server refuses (rate limit) is
  retried after a second with the stream's then-current key.
- A recipient that never gets a key (a superset bug, a refusal that never
  recovers) hears silence from that sender for that stream; it never
  falls back to plaintext. The debug hook counts frames dropped for a
  missing key so a test can see it.

## 6. Where it hooks in

### 6.1 Web client

New module `web/src/e2ee/`:

- `crypto.ts`: transcripts, key derivation, wrap/unwrap, frame seal/open,
  the replay window. Pure functions over `SubtleCrypto`.
- `roster.ts`: the users/channels/listens/voice-target model and the
  audience computation of section 4.
- `e2ee.ts`: the `E2ee` class the engine owns: the connection's `DH` key,
  verified peers and their wrap keys, the sender's streams, received keys,
  held frames, stats.

In the engine Worker (`engine/core.ts`, `engine/share.ts`):

```
VoiceEncoder.onPacket --> E2ee.seal(stream, frame) --> NetSession.sendVoice / sendShareAudio
NetSession 'voice' / 'shareAudio' --> E2ee.open(frame) --> jitter buffer, talking, positions
NetSession 'sync' / 'message' --> E2ee roster --> rekeys --> NetSession.request(E2eeSenderKeys)
NetSession 'message' E2eeSenderKey --> E2ee.acceptKey
NetSession attempt: after ServerHello --> E2ee.newConnection(identity, server_id) --> Authenticate.e2ee_key
```

Decryption sits before everything that consumes audio: the jitter buffer,
packet loss concealment, playback processing (RNNoise / auto-enhance on
playback), priority ducking, the local recording (which records the
decrypted, mixed output) and the speaking indicators are unchanged and see
only frames that authenticated.

Secrets never leave the `E2ee` object: no key, wrapped key or `z` is
logged, put in `EngineStats`, the `window.__mumbleNeo` hook or an error
message. The hook gets counters only (section 9).

### 6.2 Server

- `Authenticate` verification (section 2.1) and `UserState.e2ee_key`.
- `E2eeSenderKeys` → `E2eeSenderKey` fan-out in the state actor (so it is
  ordered with the roster deltas around it), with limits (section 7).
- The voice router and share audio relay no longer read the payload: the
  Opus TOC check (`ErrBadOpus`) becomes a length check on the body (24 to
  1299 bytes) and the position becomes 28 opaque bytes. Nothing else on
  the server reads audio (`voicestats` reads only `seq`).

### 6.3 Go test client

`neoclient` (the integration suite's peer) implements the same scheme in
Go, so the integration suite can prove that the server routes ciphertext
it cannot read and that two independent implementations agree. Shared
test vectors (`server/internal/e2ee/testdata/vectors.json`) pin the
transcripts, derivations and frame encodings for both.

### 6.4 Constant bitrate

Voice and share audio encoders request `bitrateMode: 'constant'`, so a
frame's size says nothing about what was said (variable bitrate Opus
under encryption is known to leak phrases through packet lengths). The
cost is a little quality at the same bitrate. Talk spurt timing still
leaks who speaks when.

## 7. Protocol changes

All in `proto/neo/v1/neo.proto`, documented in `protocol.md`:

```proto
message E2eeKey {
  bytes dh_public = 1;      // 65 bytes, uncompressed P-256
  bytes signature = 2;      // 64 bytes, P1363, over key_transcript
  bytes identity_spki = 3;  // server-filled in UserState; empty in Authenticate
}
// Authenticate.e2ee_key = 9 (required)
// UserState.e2ee_key    = 23 (snapshot and join delta)

message E2eeSenderKeys {          // ClientMessage.sender_keys = 90, reply Result
  message Entry { uint32 session = 1; bytes wrapped = 2; }
  uint32 stream = 1;              // 0..30 or 32 (31 is never sent)
  uint32 key_id = 2;              // > 0
  repeated Entry entries = 3;     // 1..1024, distinct, not yourself
}
message E2eeSenderKey {           // ServerMessage.sender_key = 90
  uint32 sender = 1;
  uint32 stream = 2;
  uint32 key_id = 3;
  bytes wrapped = 4;              // 60 bytes
}
```

Server rules for `E2eeSenderKeys`: `stream` in 0–30 or 32, `key_id` > 0,
1 to 1024 entries, each `wrapped` exactly 60 bytes, no duplicate session,
not the sender (`CODE_INVALID_ARGUMENT`). Entries for sessions that are
not online are skipped silently (they may have just left). Rate limit 10/s,
burst 64 per session (`CODE_RATE_LIMITED`), enough for a reconnect that
keys 32 streams at once.

**Versioning.** This is an incompatible change: the server refuses an
`Authenticate` without a valid `e2ee_key`, and the voice formats change.
mumble-neo is a fork with no compatibility constraint, so there is no
negotiation and no unencrypted mode; the `Hello` capability
`"e2ee-audio-v1"` is sent by clients for diagnostics only.

## 8. Server features, unchanged

- **Mute, suppress, deafen, priority speaker**: routing and roster state;
  the server enforces them without reading audio.
- **Bandwidth limit**: charged on the body length as before; encoders
  budget the 24-byte overhead.
- **Frame validation**: the server can no longer check that a payload is
  one 20 ms Opus packet. It checks the body length; recipients check the
  TOC after decryption and drop anything that is not 20 ms. A sender
  could only harm its own audience's playback of itself, which it can do
  anyway by sending noise.
- **Voice statistics** (`UserStats` loss) read `seq`, still in the clear.
- **Recording** is client-side (`state/recording.ts`, the mixed output);
  there is no server-side recording or audio processing to adapt.
- **Fallback stream and relay** carry the same bodies unchanged.

## 9. Observability

`EngineStats.e2ee` (and the debug hook) carries counters only: keys sent,
received, rejected; frames sealed, opened, failed authentication, replayed,
wrong context, dropped for a missing key, held; rekeys; and per stream the
current key id and audience size. Never key bytes.

## 10. Tests

- Crypto unit tests (TS and Go, shared vectors): round trip; wrong key,
  sender, stream, key id, seq, terminator flag, aad, position rejected;
  nonces unique across frames, terminators and positions; replay window;
  agreement key signature failures (wrong server id, fingerprint, key,
  signature, tampered point); key message tampering by a "server" (swapped
  sender, recipient, stream, key id, wrapped bytes); old key replay.
- Roster/audience unit tests mirroring the router's rules.
- Server: Authenticate refuses a missing or bad key; `UserState.e2ee_key`
  in snapshot and join; `E2eeSenderKeys` validation, fan-out, rate limit;
  the router relays bodies byte for byte without a TOC check.
- Integration (Go, neoclient): two peers exchange keys and voice through
  the real server; the server's view of the frames is not the plaintext.
- Browser suites: voice, relay, default voice, screen share audio, plus a
  server-side capture of forwarded bodies that a real Opus decoder cannot
  turn into the speaker's tone, and rekey checks (a leaver stops hearing,
  a joiner hears, listeners and whispers work).

## 11. Open risks

See section 1 "Not protected". Follow-ups: trust-on-first-use pinning of
fingerprints per registered user in the client, per-frame sender
signatures if recipient forgery matters, encrypting text chat.

## 12. Decisions

(Filled in after the design review.)
