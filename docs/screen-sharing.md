# Screen sharing — implementation plan

**Status: superseded in part by measurement.** A working proof of concept now
exists at `gateway/poc/screenshare/`, and two claims in this document turned out
to be wrong. See [Findings](../gateway/poc/screenshare/FINDINGS.md) for the
measured numbers; the corrections are called out inline below.

The goal is to let a browser in mumble-neo share its screen into a Mumble
channel, so that other mumble-neo users can watch — and, if we choose to invest in
it, so that stock Mumble desktop clients running the official screen-share plugin
can watch too.

Scope is deliberately constrained to the **local server**. Section
[Why the local server](#why-the-local-server) explains what that does and does not
buy us, because the honest version is more interesting than the assumed one.

---

## How Mumble screen sharing actually works

Mumble has no first-class screen-share protocol. The official client ships a
plugin (`mumble-screen-share`) that rides on the **plugin message channel**, which
is a generic relay that exists so plugins can talk to each other without changing
the protocol.

A screen-share frame is therefore *not* audio and *not* RTP. It is a small opaque
payload handed to the server, which forwards it to explicitly named recipients.

### Verified facts

Every number and behaviour below was read out of the source at the version we pin,
`mumble-voip/mumble` **v1.5.901**, not from memory.

| Fact | Value | Source |
|---|---|---|
| Message | `PluginDataTransmission{senderSession, receiverSessions[], data, dataID}` | `src/Mumble.proto` |
| Control type id | `26` | `MUMBLE_ALL_TCP_MESSAGES`, `src/MumbleProtocol.h` |
| Max payload | **1000 bytes** | `MumbleConstants.h`, `MAX_DATA_LENGTH` |
| Max `dataID` | 100 bytes | `MumbleConstants.h`, `MAX_DATA_ID_LENGTH` |
| Sustained rate | **4 messages/second** per sender | `Meta.cpp`, `pluginmessagelimit` |
| Burst | 15 messages | `Meta.cpp`, `pluginmessageburst` |
| Rate limit applied | once per inbound message, **before** fan-out | `Server.cpp`, `msgPluginDataTransmission` |
| Recipients | **must be named explicitly**; an empty list reaches nobody | `Server.cpp` |
| `senderSession` | server overwrites it, so it cannot be spoofed | `Server.cpp` |
| Missing `data` or `dataID` | message dropped | `Server.cpp` |
| `plugin_identity` | conventional, stripped before broadcast, **not** required to send | `Messages.cpp` |

Two of these are better news than expected, and one is the whole ballgame:

**Fan-out is free for the sender.** The token bucket is consumed once per message
sent, not once per receiver. Sending one frame to ten people costs the sharer the
same one message. Screen sharing does not multiply the sender's bandwidth.

**The payload budget is brutal.** 1000 bytes at 4 messages/second is about
**32 kbit/s of actual payload**, with a 15-message burst. That number is the
single constraint that determines the codec, the resolution, and the frame rate.

### The budget, spelled out

| Configuration | Payable | Notes |
|---|---|---|
| Stock defaults | ~4 000 B/s (≈32 kbit/s), ~4 fps at 1 kB/frame | Watchable, choppy |
| `pluginmessagelimit=10` | ~10 000 B/s (≈80 kbit/s) | ~10 fps |
| `pluginmessagelimit=20` | ~20 000 B/s (≈160 kbit/s) | ~20 fps |

**The rate limit is the dominant knob, not the codec.** Measured frame rates with
chunking: at the stock `pluginmessagelimit=4`, 320×180 manages 2 fps and 854×480
manages 1 fps. At 20, the same frames reach 10 fps and 5 fps. The feature is a
slideshow at stock settings and usable once raised, which makes this the single
most important deployment decision for it.

`MAX_DATA_LENGTH` is a `constexpr`, so the byte budget is **not** configurable on
any server. The message *rate* is configurable, and that is the knob:

```ini
# server/murmur.ini
pluginmessagelimit=15
pluginmessageburst=20
```

> **Caveat worth verifying empirically.** In v1.5.901, `Server::init` re-reads the
> limit from a key spelled `mpluginessagelimit` — a typo — with the value it
> already had as the fallback. The correctly-spelled `pluginmessagelimit` still
> takes effect, because `Meta` reads it first and the typo'd read falls back to
> that. It works by accident. The typo is gone in `master`. Set the key and
> *measure* the resulting frame rate rather than trusting the code path.

---

## Why the local server

The mechanism is server-agnostic: every murmur from 1.3 to 1.5 relays plugin
messages. So it is **not true** that screen sharing is impossible against a public
server.

What is true is that against someone else's server you cannot make it work
reliably:

- You cannot raise `pluginmessagelimit`. If the operator left it at the default
  of 4, screen sharing is permanently, silently unusable.
- You cannot raise `MAX_DATA_LENGTH`, so the codec choice is fixed regardless.
- A busy or metered public server may drop the frames, and the server's rate
  limiter fails **silently** — it just does not forward.

Against a server we control, every one of those is a tuning decision, and the
failure mode is observable. For a proof of concept that is the right trade: the
feature becomes testable and tunable instead of best-effort.

---

## Architecture options

### A. Relay through Mumble (recommended)

```
browser A                 gateway                     murmur
  │ getDisplayMedia          │                            │
  │ canvas → JPEG  ──►  mumble client (plugin msg) ──► relay
  │                                              ──►  browser B ◄── mumble client ──┘
```

The gateway is an **opaque relay**. It never looks inside a plugin payload, which
is exactly the posture it already takes with Opus. If both browsers talk to the
same gateway this is a detour through the server, and that is fine: keeping the
gateway dumb is what lets a second transport, a different server, or a future
interoperability path slot in without redesign.

- **Pro:** the only option that could interoperate with desktop clients.
- **Pro:** consistent with the existing design; no new media stack in the gateway.
- **Con:** bandwidth passes through the server, and is subject to its rate limits.

### B. Gateway-private fan-out

The gateway sends frames directly to the other browser sessions behind it,
skipping Mumble entirely.

- **Pro:** no server dependency, no rate limit, no 1000-byte ceiling.
- **Con:** invisible to every Mumble client, including desktop ones.
- **Con:** only works between browsers sharing a gateway, so it is not
  interop-compatible with anything and does not scale past one gateway.

### Recommendation

**A**, given the local-server constraint. B is a strictly worse version of A that
also throws away interop, and if we later wanted it the routing decision is
localised to the gateway anyway.

---

## Codec: JPEG, and why it is not up for debate

A frame must be a **single self-contained payload under 1000 bytes**.

- **JPEG** qualifies, and is what the official plugin uses for precisely this
  reason. Low-resolution, low-quality screen content compresses well because it
  is mostly flat colour and text edges.
- **VP8 / H.264 / AV1 do not qualify.** They need chunking plus a reassembly
  buffer and a keyframe cadence, and at 1 kB/frame the reassembly cost would
  consume the entire rate budget before a single frame completed. The browser
  could decode them via WebCodecs, but the transport cannot afford them.

Encoding is `canvas.toBlob('image/jpeg', q)` — no codec dependency, no WASM, and
the same "let the platform do it" posture as the Opus passthrough.

The interesting engineering is not the codec, it is the **rate controller** and the
**chunk scheduler** (§P2). The PoC implements both: a pacer that is a literal
transcription of murmur's `LeakyBucket` with a property test proving it never
emits a message the server would drop, and an all-or-nothing frame send, because
sending some chunks and being refused the rest strands the receiver holding a
partial frame forever.

---

## Message design

Two layers, and it matters which is which.

**Mumble layer** — fixed, not ours: the `PluginDataTransmission` envelope, with
`dataID` set to a short discriminator string and `data` carrying our bytes.

**Payload layer** — ours, and deliberately simple:

```
uint8   version
uint16  sequence        monotonic; viewers drop anything older
uint16  width
uint16  height
bytes   jpeg
```

Fits comfortably inside 1000 bytes; a 480×270 JPEG at quality ~45 lands near 700
bytes, leaving room for the header.

**Recipient list.** The server forwards only to named `receiverSessions`, so the
sharer must know them. The browser already has the roster and the Mumble session
ids in it, so the sharer addresses everyone in its current channel. The gateway
does not need to track recipients separately — but it does need to make sure a
receiver's session id is current, since a stale id is silently undelivered.

**Drop policy.** Plugin messages are reliable *at the transport* (TCP) but the
*server* drops them when over rate. For video that is fine: **never queue more
than one pending frame, always replace it.** A late frame is worse than no frame,
and a queue turns a rate limit into growing latency.

---

## Changes required, by layer

### `gateway/internal/mumble` (Go)

- `SendPluginMessage(receivers []uint32, dataID string, data []byte) error`
- New event `PluginMessage{Sender uint32, Data []byte, DataID string}`, emitted
  from `handle()` for control type `26`, which currently falls through to the
  ignore branch.
- Optionally advertise `plugin_identity` in `UserState`. Not required to send,
  but it is how a client signals the capability, so it is worth setting once we
  know the upstream string.
- **Tests:** round-trip against the live server via `mumblectl`, mirroring how the
  Opus path was verified.

### `gateway/internal/hub` (Go)

- Relay `PluginMessage` between the browser's control channel and its Mumble
  session. Opaque in both directions.
- Track which sessions are watching, so a new viewer can be told who is sharing.
- Surface sharing state to the roster.

### Control channel: binary frames

**Our WebSocket is JSON-only today** (`WriteMessage(websocket.TextMessage, …)`).
Carrying ~1 kB frames as base64 JSON costs about 33% overhead for no reason.
gorilla/websocket already supports binary messages, so the change is small, but
it should be a deliberate decision rather than an accident:

- add a binary frame type for plugin payloads, keeping JSON for control; or
- route payloads over the transport's data channel, which is already binary.

The first is simpler and keeps one connection.

### `web/` (TypeScript)

- `getDisplayMedia()` — requires HTTPS (we have it) **and a user gesture**, so
  sharing must start from a click, never automatically.
- Capture loop: `<video>` from the track → draw to an offscreen `<canvas>` →
  `toBlob('image/jpeg', q)` → send. No `MediaRecorder`, because we need per-frame
  control over size and timing.
- Rate controller: keep the payload under budget by adjusting `q` first, then
  scale, and drop rather than queue when over the message rate.
- Viewer: `<img>` (or canvas) driven by incoming frames, with the sequence number
  dropping anything out of order.
- Presence: roster shows who is sharing.

---

## Phases

Each phase ends at something observable. P0 is the one that decides whether the
rest is worth doing.

### P0 — Protocol spike (do this first)

Extend `mumblectl` with `-share` and `-watch`: send a synthesised frame, print
received frames. Then confirm, against the local murmur:

1. A plugin message is accepted, relayed, and received.
2. A 1000-byte payload survives; a 1001-byte one is dropped by the server.
3. Raising `pluginmessagelimit` raises the sustainable frame rate.
4. Frames survive the round trip to a *different* user, not just the sender.

**Exit:** all four confirmed. If P0 fails, nothing else is worth building.

### P1 — One sharer, one viewer

Browser captures, encodes, sends; gateway relays; a second browser displays.
Video only, fixed quality, single viewer.

**Exit:** a second browser shows a recognisable, updating image.

### P2 — Fan-out, rate control, presence

- Multiple viewers addressed explicitly.
- Rate controller targeting the server's configured budget.
- Roster shows who is sharing; late viewers are told.
- Surface dropped frames rather than hiding them — silent degradation is the
  failure mode users cannot report.

**Exit:** three viewers, quality adapts, dropped frames visible in stats.

### P3 — Optional, and each item is a separate decision

- **Upstream interop.** Recover the official plugin's `dataID` values and framing so
  desktop clients can watch. Blocked on §Open questions.
- **Audio.** `getDisplayMedia` audio is tab or system audio, browser-dependent and
  awkward; Opus would have to ride the same 1000-byte budget. Recommend skipping.
- **Resolution/scale control in the UI.**

---

## Risks

| Risk | Severity | Mitigation |
|---|---|---|
| 1000 bytes is genuinely tight; quality will look bad | High, certain | Accept it. Rate controller over resolution. Interop requires the same ceiling, so there is no better option |
| Server drops silently when over rate | High | Pace to the configured budget; surface drop counts in the UI |
| Official plugin source is gone, so upstream framing is unavailable | Medium | Only blocks P3 interop. Recover from a client binary, a mirror, or ask the protocol list |
| Browser capture needs a gesture and HTTPS | Low | Share always starts from a click; we already require TLS off-localhost |
| Screen content is sensitive | Medium | Never auto-start; make sharing state visible to everyone in the channel |
| Frame queue turns rate limiting into latency | Medium | Replace-pending-frame policy, never queue |
| Client cannot frame-plugin messages | Low | Add a binary message type to the control channel |

---

## Open questions to resolve before implementing

1. **Do we want interoperability with desktop Mumble clients at all?**
   This is the decision that gates P3, and it determines whether we need to
   recover the official `dataID` constants at all. If the answer is no, we define
   our own and the problem disappears.
2. **What frame rate and resolution actually matter?** The budget allows a trade.
   15 fps at 480p is a guess; nobody has asked a user.
3. **Audio or no?** Recommendation: no, for the reasons above.
4. **Can a viewer who joins mid-share be served?** Today a frame is a complete
   standalone JPEG, so yes — the sharer just keeps sending. Cheap win, worth
   keeping in mind when choosing the payload format.

---

## What this plan deliberately does not cover

- Mobile browser screen sharing.
- Hardware encoding, or anything resembling an efficient video codec.
- Multi-monitor or window picking beyond what `getDisplayMedia` offers.
- Recording, transcoding, or server-side composition.
- Screen sharing *out* of a channel (the protocol is per-session, so this is
  possible but orthogonal).

---

## Reference material

- `mumble-voip/mumble` v1.5.901 — `src/Mumble.proto` (`PluginDataTransmission`),
  `src/MumbleConstants.h` (the 1000-byte limit), `src/murmur/Meta.cpp` (rate
  defaults), `src/murmur/Messages.cpp` (`msgPluginDataTransmission`, the relay and
  its validation), `src/MumbleProtocol.h` (control type ids).
- The plugin documentation under `docs/dev/plugins/` in the same repository.
- The official screen-share plugin's repository is **no longer present** under
  `mumble-voip/`, which is why the payload framing above is ours rather than a
  copy.