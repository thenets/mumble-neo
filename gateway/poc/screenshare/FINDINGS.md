# Screen sharing PoC — findings

Everything below was measured in this repository against a real `murmur`
1.5.517 on the development server. Where it contradicts an earlier assumption,
that is called out.

Run it:

```sh
# terminal 1
make server

# terminal 2
cd gateway
go run ./poc/screenshare/relay/cmd/relay -listen 127.0.0.1:8090

# terminal 3 — the browser harness
cd gateway/poc/screenshare
npm install
node e2e/run.mjs
```

`node e2e/spike-codecs.mjs` reproduces the byte-budget measurements on their own.

---

## 1. It works

```
ok  viewer received a frame                    — webp 320x180 1182B seq=1
ok  frame is delivered as chunks that fit      — 1182 bytes in 2 chunks of <=989
ok  viewer decoded real pixels                 — 320x180 mean=[1,139,2] colours=72
ok  frame is not a flat fill                   — 72 distinct colours
ok  frames keep arriving                       — seq 8 -> 26
ok  relay completed frames                     — 14 completed, 0 abandoned
ok  sender messages track frames, not viewers  — 12 messages for ~6 frames
```

The pixels assertion is the one that matters. Counting frames only proves bytes
moved; drawing the viewer's `<img>` into a canvas and measuring the colour
signature proves the right *image* crossed a protobuf relay, was fragmented,
reassembled, and survived.

## 2. The 1000-byte limit is the whole feature

Mumble caps `PluginDataTransmission.data` at 1000 bytes, and that is a
`constexpr` in murmur (`src/MumbleConstants.h`), so no server can be asked for
more. Measured against a representative screen image (a chat client layout):

| Resolution | JPEG q0.3 | WebP q0.3 | Chunks |
|---|---|---|---|
| 256×144 | — | **986 B** | 1 |
| 320×180 | 2 124 B | 1 194 B | 2 |
| 480×270 | 3 577 B | 1 608 B | 2 |
| 640×360 | 5 262 B | 2 112 B | 3 |
| 854×480 | 7 317 B | 2 864 B | 4 |
| 1280×720 | 12 950 B | 4 638 B | 6 |

**JPEG cannot fit at any usable resolution.** Even 160×90 at quality 0.2 is
1080 bytes. WebP is two to three times smaller on screen content because it does
not spend bits on photographic detail a UI does not have, and it costs no
dependency: `canvas.toBlob` produces it and `<img>` decodes it.

> **Correction.** `docs/screen-sharing.md` originally claimed "480×270 at
> quality ~45 lands near 700 bytes". That was an unverified guess and it is wrong
> by roughly 2.6×. The real figure is 1 608 bytes, so it needs two chunks. The
> plan's framing — "measure, then decide on chunking" — was the right instinct;
> the answer is that chunking is **mandatory**.

## 3. Frame rate is governed by the rate limit, not the codec

Bytes per second is capped at roughly `pluginmessagelimit × 1000`, and frames per
second is that divided by the frame size:

| `pluginmessagelimit` | 320×180 (2 chunks) | 854×480 (4 chunks) | 1280×720 (6 chunks) |
|---|---|---|---|
| 4 (stock) | 2 fps | 1 fps | 0.7 fps |
| 20 | 10 fps | 5 fps | 3.3 fps |
| 40 | 20 fps | 10 fps | 6.6 fps |

At the stock limit this is a slideshow at any useful resolution. **The rate limit
is the knob to turn, and it is the single most important deployment decision for
this feature.** The codec matters far less.

## 4. Protocol facts confirmed against a live server

| Behaviour | Result |
|---|---|
| 1000-byte payload | delivered |
| 1001-byte payload | discarded, silently |
| Recipients must be named | empty list reaches **nobody** |
| `senderSession` | server-authoritative; spoofing fails |
| `dataID` absent | discarded |
| `dataID` present but empty | **relayed** |
| Message rate | token bucket, burst 15, `4/s` sustained, checked before fan-out |
| Bucket start | **empty**, fills by spending, so a full burst goes out cold |

The proto2 presence result is the subtle one: an empty-but-present `dataID` is
*set*, so murmur forwards it. Checking emptiness rather than presence would have
made the test pass for the wrong reason.

## 5. Fan-out is free for the sender

This was asserted from the source and is now measured. Adding three viewers did
not change the sender's message count:

```
before viewers:  26 messages
after 3 viewers: +12 messages for ~6 frames
```

If Mumble charged per receiver that would have been ~36. The token bucket is
consumed once per inbound message, before the relay loop, so a sharer with ten
watchers costs the same bandwidth as one. **This is a genuinely good property of
the protocol and the main reason to use it rather than a P2P mesh.**

## 6. Everything that fails does so silently

Three separate mechanisms drop data with no error to the user:

| Failure | Symptom |
|---|---|
| Over the server's message rate | frames vanish; server logs a warning, sender told nothing |
| Over the 1000-byte cap | message never delivered |
| No explicit recipients | message reaches nobody |

The PoC checks all three up front so they become errors. Two design choices fall
out of that:

- **Pace with murmur's exact arithmetic.** `internal/poc/screenshare/pacer` is a
  transcription of `LeakyBucket`, and its property test replays send schedules
  through an independent reimplementation of the server algorithm to prove the
  pacer never emits a frame the server would drop.
- **Send a frame all-or-nothing.** An early version sent chunk 0, got refused
  chunk 1, and left the receiver holding a partial frame forever. `AllowN`
  reserves the whole frame up front. Abandoned frames went from 7 to 0 and
  throughput roughly doubled.

## 7. The one thing that could not be validated here

**`getDisplayMedia` cannot produce a video source in this container.** Verified
across headless, headed under Xvfb, and a seven-flag matrix (`--ozone-platform=x11`,
`--use-gl=swiftshader`, `--disable-gpu`, `--headless=old`, the PipeWire capturer,
and combinations) — all fail with `NotReadableError: Could not start video source`.
See `e2e/spike-matrix.mjs`.

The API *is* present and reachable (it only appears with the full Chromium build
rather than the headless shell, and only on a secure context, so localhost over
HTTP rather than a `data:` URL). It works on a real desktop.

So the harness falls back to the browser's fake capture device. Everything
downstream of "we have a video track" — video element, canvas draw, WebP encode,
the byte budget, chunking, the relay, the receiver, pixel verification — is
byte-for-byte the same code. **Only the source of the track differs, and that
swap is a harness concern rather than a product one.**

What this leaves unproven: the actual screen-capture API call, window picking,
and any platform-specific behaviour. Those need a real desktop browser.

## 8. Other findings worth recording

- **A later viewer is served for free.** Because every frame is a complete
  standalone image, someone joining mid-share renders the very next frame with no
  handshake. Verified.
- **Plugin messages share the control channel's TCP connection** with chat and
  roster updates, so a frame burst adds head-of-line latency to control messages.
  Not a problem at these sizes, but it is the reason not to raise
  `pluginmessagelimit` carelessly.
- **The official screen-share plugin's source is gone** from `mumble-voip/`, so
  its framing constants and `dataID` values could not be recovered. Interop with
  desktop clients remains a separate decision and is not addressed here.

## 9. Recommendation

Build it, with three changes to `docs/screen-sharing.md`:

1. **Chunking is required, not optional.** Adopt the format in
   `poc/screenshare/payload` — frame sequence, chunk index, chunk count.
2. **Use WebP, not JPEG.** It is 2–3× smaller here and needs no dependency. Note
   that this diverges from the official plugin, which matters only if desktop
   interop is wanted.
3. **Make `pluginmessagelimit` a deployment knob, and say so prominently.** The
   feature is a slideshow at the stock value of 4 and a usable screen share at 20.

Chunking more coarsely is the remaining lever: at a fixed byte budget, chunk count
trades directly against frame rate. Six chunks per frame at 720p means one sixth
the frame rate of a single-chunk 320×180 stream for the same bandwidth. The PoC
does not explore adaptive chunk sizing, which is the obvious next experiment.
