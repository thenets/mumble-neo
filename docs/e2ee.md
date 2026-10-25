# End-to-end encrypted audio

Every audio frame mumble-neo carries (channel voice, whispers and shouts,
listeners, loopback and screen share audio) is encrypted by the client that
speaks and decrypted by the clients that hear it. The server keeps routing
it exactly as before (channels, links, listeners, voice targets, ACLs, mute,
suppress, deafen, bandwidth), but it relays ciphertext it cannot decrypt and
cannot alter undetected. This page is the design; [`protocol.md`](protocol.md)
has the wire details (sections 3, 5, 9 and 11).

The design was reviewed before it was built; section 12 records what the
reviews found and what was decided.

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
  clients holding the sender's key for that stream and audience. The server
  never holds one.
- **Integrity and origin**: a frame the server (or the network) forged,
  modified, or attributed to another sender fails authentication and is
  dropped. So does a sender key the server forged, swapped or relabelled.
- **Replay**: a frame replayed under the same key is dropped; a key message
  replayed after a newer key for the same stream is ignored; frames under a
  key that has been replaced are accepted for 2 s only.
- **Audience changes**: a session that leaves an audience (moves away,
  stops listening, is dropped from a whisper target, disconnects) is never
  given a key the sender makes after its roster showed the departure; a
  session that joins is never given a key made before. Section 5 has the
  exact guarantee.
- **Forward secrecy per connection**: the key-agreement keys are ephemeral
  (one per connection, non-extractable, never stored), so a later theft of
  an identity key does not decrypt recorded key messages or audio.

**Not protected** (stated so nobody assumes otherwise):

- **The web client itself.** The server serves the JavaScript bundle. A
  malicious server operator can ship a modified client that leaks keys or
  audio. E2EE protects against a compromised *relay* (server process, host,
  database, a proxy, the network), not against whoever controls the code the
  browser runs. A deployment that needs the stronger property must serve the
  client from a trusted origin or pin its build (the `ui` build id of
  `protocol.md` section 1) and verify it out of band. Every browser-delivered
  E2EE product has this limit.
- **An active server without fingerprint verification.** Who is in a channel,
  who listens, which channels are linked, which session a voice target names
  and which fingerprint belongs to a session all come from the server. Keys
  are encrypted only to agreement keys signed by the fingerprint the roster
  shows, so a server that substitutes its own key for a user's must also
  show a different fingerprint for that user; but nothing stops it showing
  each victim a fingerprint of its own for "alice" unless users compare
  fingerprints out of band (the UI shows them). Likewise it can add a
  recipient (a "ghost", or a real user, or a whole linked channel) only by
  making it appear in the sender's roster, which is visible but easy to
  miss. **Against an active server this design protects only users who
  verify fingerprints and watch who can hear them.** Pinning fingerprints of
  registered users and showing "who can hear you" are follow-ups (section
  11).
- **Permission-narrowed audiences.** The key goes to a superset of the
  server's routing audience (section 4): users the ACL excludes from a
  group-filtered shout, users without Whisper or Speak, deafened users. They
  never get those frames from an honest server, but they hold the key, so
  against those users confidentiality rests on honest routing. A
  group-filtered whisper is not cryptographically private from the rest of
  the channel.
- **Senders are not authenticated against other recipients.** A sender key
  is symmetric: every member of an audience holds it and could forge frames
  "from" the sender to the other members (with the server's help to
  deliver them). The server alone cannot.
- **Delay.** The server can hold authentic frames and deliver them later
  (within the 256-frame replay window, and within 2 s of the key being
  replaced); they play as if new.
- **Context labels.** Whether a frame is shown as a whisper, a shout or a
  listen is the server's `context` byte. The recipient checks it against
  the key's stream (a target-0 key never shows as a whisper), but within
  streams 1-30 the server can relabel a shout as a whisper.
- **Positions between plugin contexts.** Any key holder can open a sealed
  position; that positions are not delivered across plugin contexts still
  rests on the server stripping them, as before.
- **Metadata.** The server still sees and decides: who is connected and
  their identity fingerprints; channels, links, listens, voice target
  definitions, plugin contexts and identities (in the clear on the control
  channel); who speaks, when (talk spurts, terminators, `seq`), to which
  target, to whom it routes; frame sizes and timing; key ids and counters
  (how often a sender rekeys, how many frames a key carried); and every
  key distribution's recipient list, which shows who the sender's roster
  includes, permission-excluded users too. Positional frames are marked as
  positional. Frame sizes would leak speech content with variable bitrate
  Opus; encoders ask for **constant bitrate** to blunt that (section 6.4).
- **Denial of service.** The server can drop, delay, misroute or refuse
  anything, including key messages. Clients degrade to silence, never to
  plaintext.
- **Text chat, comments, avatars, screen share video** are not end-to-end
  encrypted by this design.
- **Endpoint compromise** (malware, XSS in the client) is out of scope.
- **Classic Mumble clients.** A stock Mumble client cannot do any of this,
  so it connects through a bridge inside the server, which does end-to-end
  encryption on its behalf: the bridge holds that user's agreement key and
  sender keys and decrypts and encrypts their audio in the server process.
  Audio **to or from a classic user** is therefore readable by the server,
  and so is every stream whose audience includes one: with a classic user
  in your channel (or listening to it, linked to it, or in your whisper
  target), the server can hear what you say there. Audio among neo clients
  only, in audiences without a classic user, stays end-to-end encrypted.
  The server marks those sessions (`UserState.bridged`), and the web client
  shows a "Classic" badge on the user, a warning on the channel when one is
  in your audience or among the people you hear, and the bridged users in
  the encryption details. An honest server's flag is what that warning
  rests on: a malicious server can hide it, but it can already add ghosts
  (above). The admin can turn classic clients off (`-mumble-classic=false`).
  The gateway itself is described in [mumble-classic.md](mumble-classic.md).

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

A client verifies a peer's `E2eeKey` the first time it needs it (the peer
enters one of its audiences, or sends it a key):

1. `identity_spki` is 91 bytes and `SHA-256(identity_spki)`, hex, equals
   `UserState.fingerprint` of that session (the fingerprint the UI shows);
2. the signature verifies under `identity_spki` over `key_transcript` built
   with the client's own `server_id` and that fingerprint;
3. `dh_public` imports as a P-256 point, and is neither the client's own
   nor one another live session announced (a server replaying an old
   announcement under a ghost session is refused).

A peer that fails is never sent a key and its keys are never accepted. A
later `UserState` for the same session carrying a different `E2eeKey` **or
a different fingerprint** taints the session for good: what the UI shows
may no longer be what was verified, so it is never sent or given keys
again, its keys are dropped, and every stream it was in gets a new key at
its next frame. Binding the fingerprint into the transcript prevents
duplicate-signature key substitution (presenting someone's signed `DH` under
another identity key); binding `server_id` prevents replaying it on another
server. The announcement is deliberately not bound to the handshake
challenge: the server chooses that, so it would not stop a malicious server,
and other clients could not check it.

### 2.2 Pairwise wrap keys

For a sender A and a recipient B, both sides can compute

```
z        = ECDH(A.DH, B.DH)                               ; 32 bytes (x coordinate)
W(A→B)   = HKDF-SHA256(ikm = z, salt = "",
                       info = "mumble-neo/1 e2ee wrap\x00" || A.dh_public || B.dh_public,
                       L = 32)                            ; AES-256-GCM key, non-extractable
```

The order of the public keys makes `W(A→B)` and `W(B→A)` different. Each
client derives `W` once per peer per connection, when first needed, and
caches the `CryptoKey`. A valid AES-GCM tag under `W(A→B)` proves the
message came from A (or from B itself): only the holders of the two `DH`
private keys can compute `z`. This is static-static Diffie-Hellman with
implicit authentication, so key messages need no per-message signature. Its
known limits, acceptable with keys that live one connection: whoever learns
B's `DH` private key can impersonate anyone to B (key-compromise
impersonation), and there is no forward secrecy within a connection.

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
for every key the client makes, across all its streams (never 0, never
reused within a connection). Both sides derive the frame key:

```
FK = HKDF-SHA256(ikm = SK, salt = "",
                 info = "mumble-neo/1 e2ee frame\x00" || u32 sender_session || u8 stream || u32 key_id,
                 L = 32)                               ; AES-256-GCM, non-extractable
```

Binding the sender, stream and key id into the derivation means a key can
only ever decrypt the frames it was made for, even if a key message were
presented under another sender or stream. The sender keeps the raw bytes
of each stream's current key inside the `E2ee` object (to answer key
requests, section 5.4) and drops them when the key is replaced.

### 2.4 Key distribution

```
wrapped = nonce(12, random) || AES-256-GCM(W(A→B), nonce, SK, aad)    ; 60 bytes
aad     = "mumble-neo/1 e2ee sender-key\x00" || u32 A.session || u32 B.session
       || u8 stream || u32 key_id
```

The sender sends `E2eeSenderKeys{stream, key_id, entries[{session,
wrapped}]}` for each new key, one entry per audience member, in chunks of at
most 1024 entries (several messages with the same stream and key id). An
empty audience sends nothing. The server checks the shape, then gives each
listed, connected recipient its own entry as `E2eeSenderKey{sender,
stream, key_id, wrapped}`. A recipient:

- queues key messages from a sender whose `E2eeKey` it is still verifying,
  and drops them if the verification fails;
- unwraps with `W(sender→self)` and the aad rebuilt from the message, its
  own session and the claimed sender; a failure drops the message;
- accepts the key only if its key id is **greater** than every key id
  already accepted from that sender for that stream (an old key replayed is
  ignored, and so is a duplicate);
- keeps at most **4 keys per (sender, stream)**: the newest, plus older ones
  for **2 s** after the newer one arrived (frames still in flight), and
  forgets all of a sender's keys when the sender leaves.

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
plaintext). A terminator's Opus is empty, so its body is 24 bytes. A body
is 24 to 8 + 1275 + 16 = 1299 bytes.

### 3.2 Nonces never repeat

`counter` is per key: the sender starts it at 0 for every new key and takes
the next value synchronously, before any asynchronous encryption, for every
frame it seals, including each of a terminator's two copies. A key is
replaced before its counter would wrap (2^32 frames, 994 days of speech at
50 frames/s). The nonce's domain byte separates the audio (0) from the
position (1) of the same frame. Every key is fresh randomness, and its key
id is never reused within a connection, so (key, nonce) is unique.

### 3.3 What the aad binds

The aad binds everything a recipient acts on that is outside the
ciphertext: the datagram type (voice vs share audio), the terminator flag,
the sender (the s→c sender field, which the c→s sender knows as its own
session), `seq` (so the server cannot reorder the jitter buffer's view), and
the key id and counter. It does **not** bind:

- `target` / `context`: the server rewrites one into the other. Instead the
  recipient checks that the context fits the key's stream (stream 0:
  normal or listen; 1–30: shout, whisper or listen; 31: loopback, and only
  from itself; share audio: datagram type 2 only) and drops a frame that
  does not.
- the position: the server removes it when sender and recipient are not in
  the same plugin context (as today). The position is sealed on its own
  under the same frame key, nonce domain 1 and the same aad, so it cannot be
  read, altered, or moved to another frame; it can only be dropped.

### 3.4 Receiving

For each frame: parse; look up `(sender, key_id)`; check the context; check
the replay window; decrypt the body (and the position, if present; a
position that fails drops the frame); accept the counter into the replay
window only after the tag verified; check that a terminator's plaintext is
empty and anything else is one 20 ms Opus packet (the TOC rule the server
used to enforce, section 8); then hand it to the jitter buffer, the talking
indicator and positional audio. A frame that fails anything is dropped and
counted; it never lights a talking indicator.

**Replay window**: per key, the highest counter accepted plus a 256-frame
bitmap below it (about 5 s of speech). A counter already accepted, or 256 or
more below the highest, is dropped. Reordering within the window is fine
(the jitter buffer reorders by seq anyway).

**Frames before their key** (key messages ride the control stream through
the state actor, frames ride datagrams straight through the router, so a
frame can overtake its key): a frame whose key id is unknown is **held**,
at most 64 frames (1.3 s) per sender and 2 s each, unless that key id was
accepted and has since been forgotten (then it is dropped). Key ids are
shared by a sender's streams and keys of different streams can arrive in
any order, so "unknown" cannot be judged against the newest id. When the
key arrives the held frames are opened in arrival order; otherwise they
expire. A sender whose frames keep arriving under unknown key ids for
500 ms is sent a key request (section 5.4).

### 3.5 Cost

Measured in Chrome for Testing 153 (Playwright) on the development box, in
a Worker: one AES-256-GCM encrypt plus one decrypt of a 120-byte frame
through `crypto.subtle` took < 0.1 ms at the median and 0.1 ms at p99 (2000
frames), 200 concurrent encrypts 1 ms in all, an ECDH derivation 0.06 ms
and a P-256 key generation 0.1 ms. A 20 ms frame budget makes that
negligible, so the design uses WebCrypto AES-GCM rather than a JavaScript
cipher. Calls are asynchronous; nothing relies on them completing in order
(nonces are taken synchronously, the replay window and the jitter buffer
tolerate reordering, and the encoder still spaces a terminator's two copies
20 ms apart).

Wire overhead per frame: 8 (key id, counter) + 16 (tag) = 24 bytes, plus 16
on a positional frame (12 bytes of position were already there). At 50
frames/s that is 9.6 kbit/s. The encoder's bandwidth budget
(`PACKET_OVERHEAD_BYTES`) grows from 80 to 104 bytes per frame, which also
covers what the server charges a positional frame (body + 4 + 28 + its 40),
and the default `-max-bandwidth` from 72000 to 82000 bit/s, so the default
voice bitrate stays at 40 kbit/s (likewise `-max-share-audio-bandwidth`, from
128000 to 138000, keeps share audio at 96 kbit/s).

## 4. Audiences

The server resolves the audience at routing time with information a client
does not have (ACL Speak and Whisper permissions, group membership). The
sender instead computes, from its own roster (the `ChannelState` and
`UserState` stream it already receives), a **superset** of everyone the
server could route the stream to, and gives the key to every session in it
whose `E2eeKey` verified. The server then delivers frames to a subset of the
key holders (section 1 says what that costs). The reviews checked the rules
below against `server/internal/voice/build.go`; deafness, Speak, Whisper and
group filters only ever shrink the server's set.

Recipients are always other sessions; the sender never wraps for itself.

Bridged sessions (classic Mumble clients, `UserState.bridged`, section 1)
are ordinary recipients: their agreement key is signed by the identity the
roster shows like anyone's, so senders wrap for them by the same rules. That
key, and the sender keys it unwraps, are held by the server's bridge, so the
server can read every stream whose audience contains one. Clients do not
leave them out (that would silence the classic user); they warn instead.

### 4.1 Stream 0 (target 0)

Your channel `C` and its transitive link closure `L(C)` (links are
undirected). The audience is every session whose channel is in `L(C)`, plus
every session listening to any channel in `L(C)`.

### 4.2 Streams 1–30 (voice targets)

For target *n*, the union over the entries of its definition of:

- each listed session that is online;
- for a channel entry: the channel, or its link closure if `links`, plus
  the channel's own descendants if `children` (not the descendants of linked
  channels, as in the router); every session in those channels and every
  session listening to them. The `group` filter and Whisper are ignored.

The definition used is the **latest one sent**, from the moment the
`VoiceTargetSet` is sent (so a narrowing takes effect at once, and a widening
does not wait a round trip for the server's `Result`); if the server refuses
it, the client goes back to the previous accepted definition. Definitions
name session ids, so they are forgotten on every reconnect (the server
forgets them too; `state/bind.ts` re-sends them).

### 4.3 Stream 32 (share audio)

Only sessions in your channel can watch your share (a move ends the share
and its watches), and the server sends share audio only to the share's
viewers; the client does not know the viewer list, so the audience is every
session in your channel.

### 4.4 Loopback

Stream 31's key is created locally and never distributed; loopback frames
come back from the server with `context = 31` and `sender = self` and are
opened with it. A frame claiming to be from yourself is accepted only that
way.

## 5. Rekeying

### 5.1 Rule

For every stream, **any change to its audience** (a session added or
removed, or a member's verification completing) makes the stream **dirty**.
The next time the stream seals a frame, it first makes a **new** sender key
for the current audience and distributes it. There is no ratchet or reuse:
a joiner always gets a key made after it joined, a leaver never gets one
made after it left.

Rekeying is **lazy**: a stream that is not sending makes no keys, so the
cost of a membership change falls only on the clients that are talking,
and a channel of mostly silent users costs nothing.

### 5.2 Timing

The roster update and the audience recomputation happen synchronously when
a delta is processed. Then:

- **A removal retires the stream's key at once.** No frame is sealed under
  it again. The next frame makes the new key; frames sealed until its frame
  key is derived (a few milliseconds) wait for it; none is ever sent under
  the old key or in clear.
- **Only additions: make before break.** The next frame makes and
  distributes the new key but frames keep being sealed under the old key
  until the server's `Result` for the distribution comes back (the actor
  enqueues the fan-out before it replies), then switch. Existing listeners
  so get the new key before frames that need it; the joiner, which has no
  key yet, waits about a round trip either way.
- **No key yet** (the stream's first frame): the new key is used at once and
  recipients hold the first frames until it arrives.
- **Coalescing**: a stream makes at most one key per 100 ms. Changes inside
  that interval are folded into the next key; after a removal, frames wait
  for it (at most 100 ms) rather than use the retired key. One member
  toggling a listen therefore costs a talking sender at most ten small
  messages a second, inside the server's limit (section 7).

**Guarantee.** A session removed from a stream's audience in the sender's
roster receives no sender key created after that roster update, and so can
decrypt no frame sealed after it. A session added receives only keys
created after it was added, and so can decrypt no frame sealed before. The
sender's roster lags the server's by the one-way delay of the delta, so for
that long a leaver may still be sent frames (an honest router has already
stopped), and a joiner, or a whole channel after the sender's own move, gets
frames it cannot decrypt (about one round trip of the sender's speech is
lost to it).

### 5.3 Cost

A join or leave in a channel of *N* costs every *talking* sender in it one
`E2eeSenderKeys` of *N* entries (60 bytes each) and *N* AES-GCM encryptions
with cached pairwise keys. Clients without an encoder (listen-only) never
make keys.

### 5.4 Reconnects, loss and key requests

- There is no resume: a reconnect is a new session id and a new `DH` key,
  so every peer sees a leave and a join; the reconnecting client starts from
  nothing (new keys for all its streams, all received keys dropped).
- Key messages ride the reliable control stream, so they are lost only with
  the session, or when the server refuses a distribution (rate limit: the
  client retries the stream's then-current key after a second).
- **Key requests.** A recipient that keeps receiving frames from a sender
  under key ids it does not know (500 ms after the first) sends
  `E2eeKeyRequest{session: sender}`, at most once per sender per 2 s. The
  server relays it to the sender as `E2eeKeyRequest{session: requester}`.
  The sender re-wraps the **current** key of every stream whose current
  audience contains the requester (it is entitled to them already; nothing
  new is disclosed), at most once per requester per second and ten answers
  per second in all (so requests cannot spend the sender's key message
  budget on the server). This recovers
  from a key message lost to a race (for example a key that arrived while
  the sender's agreement key was not yet verified and the verification then
  succeeded late, or a refused distribution).
- A recipient that still never gets a key hears silence from that sender for
  that stream; it never falls back to plaintext. The debug hook counts
  frames dropped for a missing key so a test can see it.

## 6. Where it hooks in

### 6.1 Web client

New module `web/src/e2ee/`:

- `crypto.ts`: transcripts, key derivation, wrap/unwrap, frame seal/open,
  the replay window. Pure functions over `SubtleCrypto`.
- `roster.ts`: the users/channels/listens/voice-target model and the
  audience computation of section 4.
- `e2ee.ts`: the `E2ee` class the engine owns: the connection's `DH` key,
  verified peers and their wrap keys, the sender's streams, received keys,
  held frames, key requests, stats.

In the engine Worker (`engine/core.ts`, `engine/share.ts`):

```
VoiceEncoder.onPacket --> E2ee.seal(stream, frame) --> NetSession.sendVoice / sendShareAudio
NetSession 'voice' / 'shareAudio' --> E2ee.open(frame) --> jitter buffer, talking, positions
NetSession 'sync' / 'message' --> E2ee roster (and E2eeSenderKey, E2eeKeyRequest)
E2ee --> NetSession.request(E2eeSenderKeys / E2eeKeyRequest)
NetSession attempt, after ServerHello --> E2ee.newConnection(identity, server_id) --> Authenticate.e2ee_key
```

Decryption sits before everything that consumes audio: the jitter buffer,
packet loss concealment, playback processing (RNNoise / auto-enhance on
playback), priority ducking, the local recording (which records the
decrypted, mixed output) and the speaking indicators are unchanged and see
only frames that authenticated.

Secrets never leave the `E2ee` object: no key, wrapped key or `z` is
logged, put in `EngineStats`, the `window.__mumbleNeo` hook (which never
holds a reference to the object either) or an error message. The hook gets
counters only (section 9).

### 6.2 Server

- `Authenticate` verification (section 2.1) and `UserState.e2ee_key`.
- `E2eeSenderKeys` → `E2eeSenderKey` fan-out and `E2eeKeyRequest` relay in
  the state actor (so they are ordered with the roster deltas around them),
  with limits (section 7).
- The voice router and share audio relay no longer read the payload: the
  Opus TOC check (`ErrBadOpus`) becomes a length check on the body (24 to
  1299 bytes) and the position becomes 28 opaque bytes (`wire.PositionSize`,
  `MaxRelayBody`, the share audio relay's buffer). Nothing else on the
  server reads audio (`voicestats` reads only `seq`).

- Bridged sessions: the classic Mumble bridge serves each classic client as
  an ordinary session over an in-memory transport session that implements
  `transport.Bridged`; the session layer passes that to the state actor as
  `Join.Bridged`, which publishes it as `UserState.bridged` (snapshot and
  join, never settable by a client message). To the router, the state actor
  and the other clients, the bridge is a key recipient and sender like any
  other; it simply holds its keys in the server process.

### 6.3 Go test client

`server/internal/e2ee` implements the primitives in Go; `neoclient` (the
integration suite's peer) announces an agreement key, and the integration
suite uses the primitives to prove that the server routes ciphertext it
cannot read and that the two implementations agree. Shared test vectors
(`server/internal/e2ee/testdata/vectors.json`) pin the transcripts,
derivations and frame encodings for both. `voiceprobe` frames still prove
the router relays bodies byte for byte; they no longer pretend to be Opus.

`server/internal/e2ee/client` is the client side in Go: a port of the `E2ee`
class (agreement key, on-demand peer verification, roster and audiences,
lazy rekeying, received keys, held frames, key requests, stats) with
synchronous calls, an injectable clock and the messages to send handed to
a callback. It is what a server-side bridge for classic Mumble clients
runs on each classic user's behalf, and `neoclient` uses it when
`Options.E2ee` is set, so the integration suite rekeys through the real
server (`test/integration/e2ee_client_test.go`). Being synchronous, it
never waits: verification completes in the call that needs it, and where
the web client's `seal` would wait for a key (after a removal, inside the
coalescing interval) `Seal` returns `ErrWait` and the frame is not sent.
Its tests port `web/src/e2ee/*.test.ts` and check it against the shared
vectors in both directions.

### 6.4 Constant bitrate

Voice and share audio encoders ask WebCodecs for `bitrateMode:
'constant'`, so a frame's size says less about what was said (variable
bitrate Opus under encryption is known to leak phrases through packet
lengths). The client checks `AudioEncoder.isConfigSupported` and, where the
browser refuses constant bitrate, falls back to variable bitrate with a
console warning rather than refusing to talk (section 12, D10). Talk spurt
timing still leaks who speaks when.

## 7. Protocol changes

`proto/neo/v1/neo.proto`, documented in `protocol.md`. The session's
protocol major version becomes **2** (`Hello.proto_major`,
`ServerHello.proto_major`): an old client gets `WRONG_VERSION` ("the server
speaks a different protocol version"), not a confusing signature error.
`/api/v1/info` keeps `"protocol": 1`: an old cached page parses that before
its auto-update check (`ui`), and would refuse a 2 instead of reloading
itself into the new client.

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
message E2eeKeyRequest {          // ClientMessage.key_request = 91, reply Result;
  uint32 session = 1;             // ServerMessage.key_request = 91 (the requester)
}
```

Server rules for `E2eeSenderKeys`: `stream` in 0–30 or 32, `key_id` > 0,
1 to 1024 entries, each `wrapped` exactly 60 bytes, no duplicate session,
not the sender (`CODE_INVALID_ARGUMENT`). Entries for sessions that are not
online are skipped silently (they may have just left). It is limited by
**entries**, 2048 per second with a burst of 8192 per session, and by
messages, 20 per second with a burst of 64 (`CODE_RATE_LIMITED`).
`E2eeKeyRequest` names an online session other than yourself
(`CODE_NOT_FOUND` / `CODE_INVALID_ARGUMENT`) and is limited to 5 per second,
burst 20.

There is no negotiation and no unencrypted mode. The `Hello` capability
`"e2ee-audio-v1"` is sent by clients for diagnostics only.

## 8. Server features, unchanged

- **Mute, suppress, deafen, priority speaker**: routing and roster state;
  the server enforces them without reading audio.
- **Bandwidth limit**: charged on the body length as before; encoders
  budget the overhead.
- **Frame validation**: the server can no longer check that a payload is
  one 20 ms Opus packet. It checks the body length; recipients check the
  TOC after decryption and drop anything that is not one 20 ms packet. A
  sender could only harm its own audience's playback of itself, which it
  can do anyway by sending noise.
- **Voice statistics** (`UserStats` loss) read `seq`, still in the clear.
- **Recording** is client-side (`state/recording.ts`, the mixed output);
  there is no server-side recording or audio processing to adapt.
- **Fallback stream and relay** carry the same bodies unchanged.

## 9. Observability

`EngineStats.e2ee` (and the debug hook) carries counters only: keys sent,
received, rejected; key requests sent and answered; frames sealed, opened,
failed authentication, replayed, wrong context, dropped for a missing key,
held; rekeys; and per stream the current key id and audience size. Never key
bytes.

## 10. Tests

- Crypto unit tests (TS and Go, shared vectors): round trip; wrong key,
  sender, stream, key id, seq, terminator flag, aad, position rejected;
  nonces unique across frames, terminators and positions; replay window;
  agreement key signature failures (wrong server id, fingerprint, key,
  signature, compressed or off-curve point); key message tampering by a
  "server" (swapped sender, recipient, stream, key id, wrapped bytes, a key
  wrapped by a third party); old key replay.
- Roster/audience unit tests mirroring the router's rules; `E2ee` state
  machine tests (rekey on leave and join, make before break, coalescing,
  held frames, key requests, queued keys during verification).
- Server: Authenticate refuses a missing or bad key; `UserState.e2ee_key`
  in snapshot and join; `E2eeSenderKeys` validation, fan-out, rate limit;
  key request relay; the router relays bodies byte for byte without a TOC
  check.
- Integration (Go, neoclient): two peers exchange keys and voice through
  the real server; the server's view of the frames is not the plaintext.
- Browser suites: voice, relay, default voice, screen share audio, plus a
  server-side capture of forwarded bodies that a real Opus decoder cannot
  turn into the speaker's tone, and rekey checks (a leaver stops hearing,
  a joiner hears, listeners and whispers work).

## 11. Open risks and follow-ups

The "Not protected" list of section 1. Follow-ups, in order of value:
trust-on-first-use pinning of fingerprints per registered user (warn on
change); a "who can hear you" view (audience sizes per stream and who comes
in through links or listens); sender timestamps to bound delay attacks;
padding inside the ciphertext where constant bitrate is not available;
per-frame sender signatures if recipient forgery matters; encrypting text
chat.

## 12. Review decisions

Two independent reviews (a cryptographic/protocol one and a systems/
operations one) read the first draft against the code. Their findings and
the decisions taken:

| # | Finding | Decision |
| --- | --- | --- |
| D1 | Eager rekeying of every stream on every roster change costs N² wraps per change, even from silent clients, and a member toggling listens could push talkers over the key message limit, leaving them with a retired key and no new one. | **Lazy rekeying** (section 5.1): only a stream that seals a frame makes keys; coalesced to one key per stream per 100 ms; limit by entries, not just messages (section 7). |
| D2 | A key message that is lost (arriving during the recipient's verification of the sender, refused by the rate limit) has no recovery: silence until the next membership change. | Key messages are **queued** while their sender is being verified, and a **key request** (section 5.4) re-sends the current key to an entitled requester. |
| D3 | Rekeying mid-spurt makes every existing listener hold, then burst, frames under the new key, because keys travel slower than datagrams. | **Make before break** for additions (section 5.2); removals still switch at once (the glitch is the price of the leaver guarantee). |
| D4 | "Hold only key ids above the newest seen" is wrong when key ids are shared across streams. | Hold **any unknown** key id, bounded; drop only ids accepted and forgotten (section 3.4). |
| D5 | Voice target changes apply on the server before the client learns the `Result`: a round trip of whispers lost after every edit, and a narrowing kept the dropped recipient in the key audience. | The audience follows the **latest definition sent**, reverting on refusal (section 4.2). The sender's own moves and admin moves keep a one-round-trip gap (section 5.2). |
| D6 | Refusing old clients with `BAD_SIGNATURE` tells them their identity is wrong. | **Session protocol major 2** (section 7); `/api/v1/info` stays at 1 so old pages still auto-update. |
| D7 | The threat model overstated protection against an active server (no fingerprint pinning), did not say a superset audience leaves ACL-narrowed whispers resting on honest routing, and omitted delays, context relabelling, positions across plugin contexts, and metadata (plugin context, key ids and counters, distribution lists). | Section 1 rewritten to say all of it. Server-published audiences (to narrow the superset) were considered and not done: a malicious server chooses routing anyway, and it adds a message per routing change. |
| D8 | The server can delay authentic frames and deliver them later, also under a replaced key kept indefinitely. | Replaced keys are accepted for **2 s** only (section 2.4); the remaining delay window is stated in section 1; sender timestamps are a follow-up. |
| D9 | An old announcement can be replayed under a ghost session. | Clients refuse a `dh_public` already announced by another live session or equal to their own (section 2.1). Binding the challenge was rejected: the server picks it and peers cannot check it. |
| D10 | Constant bitrate may be silently ignored by a browser. | The client checks `isConfigSupported`; where constant bitrate is refused it warns and uses variable bitrate rather than refusing voice (section 6.4); padding is a follow-up. |
| D11 | Positional frames near `max_bandwidth`: server charges body + overhead, the client budgeted 80 bytes. | `PACKET_OVERHEAD_BYTES` 104, default `-max-bandwidth` 82000 (section 3.5). |
| D12 | Hazards: own-session frames, key id 0, non-empty terminators, non-canonical SPKI, eager verification of every peer at sync. | Written into sections 2.1, 2.3, 3.4 and 4.4; peers are verified on demand. |
| D13 | 1024 entries can be less than an audience. | Chunking with the same key id (section 2.4). |
| D14 | "HPKE Auth mode" was a loose comparison. | Reworded as static-static DH with its limits (section 2.2). |
| D15 | Per-frame sender signatures (recipient forgery), sender timestamps, fingerprint pinning, MLS, SFrame. | Not done in this version: listed as follow-ups (section 11). MLS was judged unnecessary for per-target audiences in WebCrypto; the frame format is close to SFrame (RFC 9605) but binds sender and `seq` too. |

### Implementation review

The implementation was reviewed by a cryptographic-implementation review,
an application security review and a code review of the branch. Their
findings, all fixed with a regression test first where they were
confirmed:

| # | Finding | Resolution |
| --- | --- | --- |
| R1 | A server could verify a session's key against one fingerprint, then change the fingerprint in a delta so the UI showed the real user's while keys went to its own (medium). | A changed fingerprint or agreement key taints the session (section 2.1). |
| R2 | Two keys of one stream that finished deriving out of order retired the newer one, silencing the stream until the next rekey (confirmed). | Only older ids retire; an overtaken key is installed already retired; a key id is spent only once its frame key exists. |
| R3 | A frame could be encrypted under a key retired while it waited for the frame key (a member left meanwhile), so a leaver could open a frame sealed after it left (confirmed). | Keys carry a retired flag; `seal` re-checks after every wait and takes the stream's new key; a frame retired during encryption is not sent. |
| R4 | Key requests from many sessions, or audience churn, could spend a talker's server budget. | Ten answers per second in all; the server's message limit is 20/s, burst 64 (which also bounds how many key frames one session can queue on another's control stream). |
| R5 | A failed WebCrypto call during peer verification could leave a stream waiting on a rejected promise until reconnect. | Verification never rejects; the pending key promise has a backstop. |
| R6 | Raw sender keys were not zeroed on retirement, reset or early rejection. | Zeroed (distributions wrap from a copy). |
| R7 | A key request answered during a reconnect could use the old connection's wrap key; answers followed the key's recipients rather than the current audience. | The connection is pinned before the wait; only requesters still in the audience are answered. |
| R8 | The held-frames counter leaked when a sender left; a terminator decrypting before its spurt's last frame re-lit the talking indicator. | Fixed (dropped frames count as `noKey`; stragglers within a second of a terminator do not light the indicator). |
| R9 | The server charged entry tokens for messages the message bucket then refused; the audience was recomputed on every frame. | Entries are charged only for allowed messages; audiences are cached against roster and voice target versions. |
| R10 | The test hook's environment variable shared the `MUMBLE_NEO_` prefix of real configuration. | Renamed `NEO_E2E_VOICE_TAP` (it records ciphertext and metadata the server already sees). |

Reviewers also confirmed as sound: the domain separation of every
transcript, label and HKDF info; the agreement key transcript against
duplicate-signature key substitution; directional wrap keys and the session
ids in the wrap aad against reflection and unknown key share; per-(sender,
stream) key id monotonicity against key replay; the frame key derivation
against key confusion across senders, streams and types; nonce uniqueness;
the aad's coverage; the audience supersets against `build.go`; share audio's
audience; session id uniqueness within a server run; message sizes.
