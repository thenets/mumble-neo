# The web client in WKWebView (Tauri on macOS)

Can the web client that every mumble-neo server serves run inside the Tauri
shell's WKWebView instead of Chromium? **Yes.** On this Mac, voice works both
ways over **QUIC (WebTransport)** and over the **WebSocket relay**, with E2EE,
and screen sharing works both ways (sending and watching). The remaining gaps
belong to the shell, not to the web client: certificate trust (being built in
`walls.rs`), the WebCrypto keychain prompt on unsigned builds, and the screen
picker, which only a real click can open.

Tested 2026-11-10, branch `worktree-agent-a60ec924c5cf331eb`, on top of main
`4dbbdac` (+ `1615a13`).

| | |
|---|---|
| macOS | 26.6.2 (25G83) |
| WebKit | 21624.5.1.11.3 (Safari 26.6). The UA string is frozen at `AppleWebKit/605.1.15` and has no `Version/… Safari` |
| Tauri / wry | tauri 2.12.5, wry 0.57.2 |
| Peer | Playwright Chromium (web/node_modules), fake microphone playing the suites' "alice" fixture |

## How it was tested

The trust agent's work had not landed yet, so WKWebView refuses the server's
self-signed page certificate. No CA was added to the keychain, and `mkcert`
is not installed. Instead the test page is served on a **loopback `http://`
origin**, which WebKit treats as a secure context:

1. The server, on non-default ports, with its loopback plain-HTTP listener:
   `server/bin/mumble-neo -listen 127.0.0.1:20443 -http-listen 127.0.0.1:20080
   -mumble-classic-listen 127.0.0.1:20738 -data-dir <tmp> -trusted-proxies
   127.0.0.1 -allow-any-origin`.
2. `node compat/proxy.mjs`: `http://localhost:20081`, forwarding to `:20080`
   with `Host: 127.0.0.1:20443`. This makes `/api/v1/info` advertise the real
   WebTransport URL (`https://127.0.0.1:20443/neo/v1`, with the
   `certHashes`). The `-http-listen` listener exists for reverse proxies, so on
   its own it advertises its own port. The proxy also collects what
   `compat/devinit.js` POSTs to `/__log`.
3. The Tauri window, through two **debug-build-only** hooks in `main.rs`:
   `MUMBLE_NEO_DESKTOP_DEV_URL=http://localhost:20081/?address=http://localhost:20081#autojoin=tauri`
   opens that URL as is, and `MUMBLE_NEO_DESKTOP_DEV_INIT=compat/devinit.js`
   adds an init script. The script forwards the console, a feature report,
   `window.__mumbleNeo` (stats every 2 s) and AudioContext state, and fills in
   and submits the join form. Other `#` modes: `sharetest=send|watch`,
   `probe2`, `setsink`/`checksink`, `gdm`.
4. `node compat/peer.mjs` (`SHARE=send|watch`, `URL=…&transport=relay`): a
   Chromium peer in the same channel, which prints its own stats.

On this origin, WebTransport is checked through `serverCertificateHashes`, as
it would be from an https page. The relay is not, because the client accepts
only `wss:` relay URLs (`resolveRelayUrl`). For the relay run, `info.ts` was
patched locally to also accept `ws:`. The patch was reverted, never committed.

## API by API

Every row was checked in the Tauri window (feature report, or the real
client), not on paper.

| API | Used for | Status in WKWebView | Evidence |
|---|---|---|---|
| Secure context on `http://localhost` | everything below | OK | `isSecureContext: true` |
| WebTransport + `datagrams` | QUIC transport | **OK**, on the page and in workers | `WebTransport: function`, `datagrams in prototype`. The engine worker connected: `transport: "quic"`, `rttMs: 3` |
| `serverCertificateHashes` | QUIC to the server's self-signed certificate | **OK** | Connected to `https://127.0.0.1:20443` with **no** system trust: only the hashes from `/api/v1/info` |
| WebSocket | relay fallback | **OK** | Forced with `?transport=relay` (ws:// patch, see above): `transport: "relay"`, voice both ways, E2EE verified |
| Module Worker (`new Worker(url, {type:'module'})`) | the engine | OK | The engine ran in its worker. Blob workers are allowed too |
| IndexedDB | identity key | OK | Database created, `CryptoKey` stored by structured clone. The fingerprint stayed the same across relaunches (`e2ae4b7f…`) |
| WebCrypto ECDSA P-256, non-extractable | identity, signed handshake | OK, but see the **keychain prompt** below | `generateKey`, `sign` (64-byte signature), stored in IDB |
| WebCrypto ECDH P-256, X25519, AES, HKDF | E2EE | OK | `peersVerified: 1`, `framesOpened` rising, `authFailed: 0` on both sides |
| getUserMedia (microphone) | voice | OK | wry grants media capture by default, and macOS already allowed the microphone. `permissions.query({name:'microphone'})` → `granted`. Real built-in microphone: `framesEncoded` rising, the gate opened on room sound, and Chromium decoded it |
| enumerateDevices | device menus | OK, with labels | 2 inputs, 2 outputs ("Default - Alto-falantes", "Alto-falantes (MacBook Pro)") |
| AudioContext + AudioWorklet | capture and playout graph | OK | Created `suspended`, went `running` with no gesture, even on an auto-join at load. 44.1 kHz device (the client resamples), `baseLatency` 2.9 ms, `outputLatency` 15.8 ms |
| WebCodecs AudioEncoder (Opus) | sending voice | **OK** (not listen-only) | `isConfigSupported` true, also with the client's `opus` options |
| WebCodecs AudioDecoder (Opus) | hearing voice | **OK** | `framesDecoded` ~50/s per speaker, playout level ≈ −2 dB |
| AudioContext.setSinkId | output device (Chromium path) | **Missing** | `undefined`, so the client uses the `<audio>` element path, as on Firefox |
| HTMLMediaElement.setSinkId | output device (fallback path) | **Present, gesture-gated** | `NotAllowedError: A user gesture is required` outside a gesture. **Fixed in web/** (see below) |
| `<audio>` playing a MediaStreamAudioDestinationNode | output device fallback | OK | `play()` resolves with no gesture, `paused: false` |
| WebCodecs VideoEncoder VP9 | sending a screen share | **OK** | 1280×720 at 29.97 fps, `dropped: 0`, `sendJitterMs` 1.8. Chromium drew the picture (four colours, moving bar) |
| WebCodecs VideoDecoder VP9 | watching a share | **OK** | 30 fps, `decoderErrors: 0`, `paced: true`, `lateDrops: 0`. Pixels sampled from the viewer canvas: `[228,29,29] [29,200,29] [29,31,229] [227,219,28]` vs the sent `[230,30,30] [30,200,30] [30,30,230] [230,220,30]` |
| OffscreenCanvas / `transferControlToOffscreen` | share viewer in the worker | OK | as above |
| MediaStreamTrackProcessor | share frames | Worker only (not on the page) | The client checks the page, so it takes its `requestVideoFrameCallback` + hidden `<video>` path, which worked for the sent share above |
| requestVideoFrameCallback | share frames (fallback) | OK | as above |
| getDisplayMedia | screen picker | Present. **Not tested with a real click** | Needs a user gesture. Synthetic clicks have none, and real mouse events were not posted on a desktop shared with people. A call without a gesture never settled (15 s) |
| MediaRecorder | "record what you hear" | OK | `audio/mp4` and `audio/webm` supported. `recording.ts` names an mp4 `.m4a` |
| `<a download>` (blob:) | recordings, received files, photos | **Was broken in the shell, fixed in main.rs** | wry cancels every download when no download handler is set (`NSURLErrorDomain -999`). With `.on_download(\|_,_\| true)` the blob was saved |
| Notification | not used by the client (sounds only) | `requestPermission()` → `denied` | WKWebView has no notification UI. Native notifications would have to go through the bridge |
| Wake Lock | not used | `navigator.wakeLock` present | n/a |
| requestIdleCallback | Vista glass repaint | Missing | `useGlassLeak.ts` already falls back to `setTimeout` |
| navigator.clipboard, ResizeObserver, createImageBitmap, requestFullscreen, WebAssembly (RNNoise) | UI, denoise | OK | `rnnoise: true` in stats |

## What was fixed

- **web: setSinkId outside a gesture** (`web/src/audio/graph.ts`, test in
  `graph.test.ts`). Restoring a saved speaker choice while joining by itself
  on load called `HTMLMediaElement.setSinkId` without a gesture. WebKit
  rejected it, and the rejection also skipped `play()`. Now the element plays
  on the default device and the choice is applied on the next click or key.
  Other errors still reach the caller. Checked in the window: auto-join with a
  saved non-default output gives `paused: false`, no error, and the retry
  waits for a gesture. The gesture half is covered by the unit test only,
  because a synthetic event is not a gesture.
- **desktop-tauri: downloads** (`main.rs`, `.on_download(|_, _| true)`). wry
  saves to `~/Downloads/<name>` and never overwrites. When launched from a
  terminal, macOS privacy (TCC) may refuse the Downloads folder to that
  terminal's child process. With the destination redirected, the probe file
  was written.
- **desktop-tauri: debug-only test hooks** (`main.rs`):
  `MUMBLE_NEO_DESKTOP_DEV_URL` and `MUMBLE_NEO_DESKTOP_DEV_INIT`, compiled out
  of release builds.

## Remaining gaps

1. **Certificate trust for the page, `/api/v1/info` and the relay** (TCP TLS).
   WKWebView refuses the self-signed page certificate until `walls.rs` handles
   it (trust on first use, in the navigation delegate's
   authentication-challenge handler). QUIC does **not** need it:
   `serverCertificateHashes` works. The relay over `wss:` to a self-signed
   server goes through the same challenge handler, so it needs the trust too.
   WebSocket itself works.
2. **WebCrypto master key in the login keychain.** WebKit wraps
   non-extractable `CryptoKey`s stored in IndexedDB with a per-app key it keeps
   in the login keychain ("mumble-neo-desktop WebCrypto Master Key"). The item's
   access list names the binary that created it. After a rebuild with a
   different ad-hoc signature, macOS shows a password prompt *when the
   identity is loaded*, and the join waits on it. This was seen here after
   rebuilding the debug binary. Signed release builds with a stable Developer
   ID should only ask once, or never. Worth checking with the real bundle, and
   worth handling: if the user clicks Deny, the identity cannot be read (or a
   new one replaces it, which changes the fingerprint).
3. **Screen picker.** `getDisplayMedia` exists. The rest of the share pipeline
   (VP9 encode, frame capture, sending) is proven with the client's debug
   display source. What remains: a real click on Share screen in a bundled
   app, the macOS Screen Recording permission (TCC), and whether WKWebView's
   picker offers system audio. Probably not: **share audio** should be
   expected missing. The share panel also shows its "not very well supported
   outside Chromium" note in WKWebView, which this test does not bear out for
   video.
4. **MediaStreamTrackProcessor exists in WebKit workers only.** The page-side
   fallback works. Transferring the track to the engine worker would skip the
   hidden `<video>`, but that is an optimisation, not a fix.
5. **Background behaviour.** Audio kept flowing while the window was behind
   other windows. A **minimised** window and App Nap were not tested.
6. **Notifications** are denied in WKWebView. The client does not use them
   today, but any future use should go through `window.neoDesktop`.
7. `scripts/affected.mjs` has no rule for `desktop-tauri/`, so any change here
   selects the full gate.

## Camera video

Camera video is the web client's own (`web/src/engine/camera.ts`,
`engine/client.ts`, `video/`), so the question is the same one as above:
does WKWebView have what it needs? **Yes, on paper and by the screen-share
measurement above.** The camera-specific parts (a real camera, the macOS
camera permission) still need a run in the test VM. This section was written
2026-11-21 from the code and WebKit's sources. Nothing was launched on the
host.

**Measured 2026-11-21 in the test VM (`mumble-neo-mac`, macOS 26.6.2,
`DESKTOP_TAURI_GATE=1 make desktop-tauri-test`):** VideoEncoder takes
`vp09.00.10.08` at 360p and 720p, with L1T3 and either hardware preference;
VideoDecoder takes VP9; a 15-frame VP9 round trip at 640×360 encoded in
about 450 ms (keyframe first) and decoded every frame, colours within 26 per
channel. requestVideoFrameCallback and OffscreenCanvas are there,
MediaStreamTrackProcessor is not (the client's fallback covers it). The VM
has no camera (`OverconstrainedError`, no video inputs), so opening a real
camera is still unchecked: it needs a Mac with one.

### What the client uses, and how it degrades

- **Capture:** `getUserMedia({video: {deviceId | facingMode: ideal 'user',
  width/height ideal, frameRate ideal+max}, audio: false})`
  (`openCamera`). A missing device it falls back to the default.
  Frames come from `MediaStreamTrackProcessor` on the page, or else from a
  hidden `<video>` with `requestVideoFrameCallback`. WKWebView has the second
  one only, the path the screen share used above.
- **Encode:** WebCodecs `VideoEncoder`, `codec: 'vp09.00.10.08'`,
  `latencyMode: 'realtime'`, `hardwareAcceleration: 'no-preference'`, bitrate
  and framerate always set, up to 2 spatial layers (two encoders), temporal
  layers `L1T3` when `isConfigSupported` takes it, else none.
- **Decode:** WebCodecs `VideoDecoder` for VP9, drawn on an OffscreenCanvas in
  the engine worker.
- **Feature detection:** `probeCamera()` (`engine/client.ts`) asks
  `isConfigSupported` for VP9 decode (640×360) and encode (640×360, 500 kb/s,
  realtime), and checks getUserMedia, a frame source and OffscreenCanvas.
  The camera button is disabled with the reason when encoding is not
  possible ("This browser cannot encode VP9 video, so it can show cameras but
  not send one."). Each camera start asks `isConfigSupported` again for its
  ladder step, and stops with a message if it fails. So the UI already
  degrades gracefully, and nothing in `web/` had to change.
- **No other codec:** `CameraStart.codec` must match `vp09.00.<level>.08`
  (docs/protocol.md section 12), and viewers decode VP9 only. An H.264
  fallback would need protocol work: a codec choice in CameraStart and
  CameraInfo, a transcoding or capability rule for viewers, and the server's
  validation. Recorded here and not done, as asked.

### VP9 in WebKit on macOS

| Question | Answer | Confidence |
|---|---|---|
| `VideoEncoder` VP9 (`vp09.00.*`, 8-bit 4:2:0) | **Supported**, in **software** (libvpx through WebKit's `LibWebRTCVPXVideoEncoder`, in the web content process). WebKit sends only H.264 and HEVC to VideoToolbox in the GPU process. `prefer-hardware` does not change this. | High. WebKit's source, plus the screen-share run above (1280×720 at 30 fps, no drops, in this shell, macOS 26.6) |
| Temporal layers `L1T2` / `L1T3` | Accepted by WebKit's config parser and passed to libvpx | High (source). The probe reports it |
| `VideoDecoder` VP9 | **Supported.** VideoToolbox in the GPU process when the Mac has a VP9 hardware decoder, else libvpx in software (`LibWebRTCVPXVideoDecoder`). On macOS, `prefer-software` forces the software decoder | High (source, plus the screen-share viewer run above) |
| Since when | WebCodecs video shipped in Safari 16.4 (March 2023: macOS 13.3, and Safari 16.4 on 11 and 12). WKWebView uses the system WebKit, so the app's `minimumSystemVersion` 12.0 needs Safari 16.4 or later installed. Safari 17.4 fixed a realtime encoder that produced no frames when bitrate and framerate were missing. The client always sets both | Medium (release notes) |
| Off switches | VP8/VP9 WebCodecs need `WebRTCProvider::webRTCAvailable()`. Lockdown Mode turns WebCodecs off entirely (Safari 16.5 notes), and the client then fails its voice requirements too. VP9 profile 2 (10-bit) sits behind a WebRTC flag, but the client uses profile 0 | High (source, notes) |
| Cost | Software VP9 at the camera's sizes (360p to 720p, 30 fps or less) is light on Apple silicon. On Intel Macs the encoder is the CPU's to carry. The camera's rate controller (`video/cameraRate.ts`) steps down on encoder load, as in other browsers | Medium (no Intel measurement) |
| In the Tart VM | Virtualization.framework gives the guest no VP9 hardware decoder and, normally, no camera. Expect the software decoder, and getUserMedia to fail with `NotFoundError` (the probe notes it and passes) | Medium. To be confirmed by the probe |

### The shell's part

- **Permission:** `trust_macos.rs` `request_media_capture` grants every
  `WKMediaCaptureType` (camera, microphone, both) to the chosen origin and
  denies it elsewhere. The camera needs nothing beyond what the microphone
  has.
- **`Info.plist`:** `NSCameraUsageDescription` is present. macOS asks once,
  on first use.
- **Entitlements:** none needed today (no sandbox, `hardenedRuntime: false`).
  A hardened-runtime or notarised build needs `com.apple.security.device.camera`
  (and `com.apple.security.device.audio-input` for the microphone).

### Checking it in the VM

`desktop-tauri/test/camera-probe.js` asks the web view directly. The smoke
suite runs it through test mode (`MUMBLE_NEO_DESKTOP_TEST_CAMERA=1`), and it
can also be pasted into Web Inspector. It reports `isConfigSupported` for the
client's configurations (360p, 720p, L1T3, the acceleration hints, and H.264
for comparison). It then encodes 15 frames of four colours and a moving bar
with VP9, decodes them, and compares the colours. Last, it opens the camera
and encodes one of its frames. See docs/desktop-tauri.md, "Camera video".

### Sources

- WebKit, `Source/WebCore/platform/VideoEncoder.cpp`: `vp09.00` and `vp09.02` go to `LibWebRTCVPXVideoEncoder` under `USE(LIBWEBRTC) && PLATFORM(COCOA)`, gated by `WebRTCProvider::webRTCAvailable()`: <https://github.com/WebKit/WebKit/blob/main/Source/WebCore/platform/VideoEncoder.cpp>
- WebKit, `Source/WebCore/platform/VideoDecoder.cpp` (the same for decoding): <https://github.com/WebKit/WebKit/blob/main/Source/WebCore/platform/VideoDecoder.cpp>
- WebKit, `Source/WebKit/WebProcess/GPU/media/RemoteVideoCodecFactory.cpp`: an encoder type the GPU process does not know is created locally, and VP9 with `HardwareAcceleration::No` on macOS is decoded locally: <https://github.com/WebKit/WebKit/blob/main/Source/WebKit/WebProcess/GPU/media/RemoteVideoCodecFactory.cpp>
- WebKit, `Source/WebKit/WebProcess/GPU/webrtc/LibWebRTCCodecs.cpp`: `videoEncoderTypeFromWebCodec` lists only `avc1` and `hev1`/`hvc1`, and `videoCodecTypeFromWebCodec` maps `vp09.0` to the GPU process only when `isSupportingVP9HardwareDecoder()`: <https://github.com/WebKit/WebKit/blob/main/Source/WebKit/WebProcess/GPU/webrtc/LibWebRTCCodecs.cpp>
- WebKit, `Source/WebCore/Modules/webcodecs/WebCodecsVideoEncoder.cpp`: `isSupportedVP9EncoderCodec` (profile 0 8-bit 4:2:0, profile 2 behind `webRTCVP9Profile2CodecEnabled`), scalability modes L1T1, L1T2 and L1T3: <https://github.com/WebKit/WebKit/blob/main/Source/WebCore/Modules/webcodecs/WebCodecsVideoEncoder.cpp>
- WebKit commit "Add WebCodecs VP9 profile 2 support" (2023-11): <https://lists.webkit.org/pipermail/webkit-changes/2023-November/294245.html>
- Safari Technology Preview 157 (WebCodecs VideoEncoder and VideoDecoder added): <https://www.webkit.org/blog/13575/release-notes-for-safari-technology-preview-157>
- WebKit Features in Safari 16.4: <https://www.webkit.org/?p=13966>, and a summary dating the release (2023-03-28, macOS 11 to 13): <https://gigazine.net/gsc_news/en/20230328-webkit-safari-16-4>
- Safari 16.5 release notes (WebCodecs disabled in Lockdown Mode): <https://developer.apple.com/documentation/safari-release-notes/safari-16_5-release-notes>
- Safari 17.4 release notes (realtime VideoEncoder with no framerate or bitrate gave no frames): <https://developer.apple.com/documentation/safari-release-notes/safari-17_4-release-notes>
- WebKit bug 325884 (the software VP9 decoder and 4:4:4 or 12-bit streams, fixed 2026-10; it does not affect the client's 8-bit 4:2:0): <https://bugs.webkit.org/show_bug.cgi?id=325884>
- W3C VP9 WebCodecs Registration (support is optional for implementers): <https://www.w3.org/TR/webcodecs-vp9-codec-registration/>
