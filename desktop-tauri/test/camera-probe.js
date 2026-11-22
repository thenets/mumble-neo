// What camera video needs, asked of the web view itself. The web
// client's own check is probeCamera() in web/src/engine/client.ts; this asks
// the same questions with the same configurations, and goes further: it
// really encodes and decodes VP9, and opens the camera.
//
// Two ways to run it:
//   - test mode (src/testmode.rs) with MUMBLE_NEO_DESKTOP_TEST_CAMERA=1 (or
//     =codecs: everything but getUserMedia) runs it on a server's page after
//     its load event and reports the result through the page report
//     ("camera"); desktop-tauri/test/smoke.mjs checks it;
//   - by hand: open Web Inspector on a server's page in a debug build
//     (right-click, Inspect Element), paste this file into the console, then
//     run: await neoCameraProbe()   (or neoCameraProbe({ getUserMedia: false })).
//
// Plain script, no imports: testmode.rs embeds it with include_str!.
window.neoCameraProbe = async function neoCameraProbe(opts) {
  const askCamera = !opts || opts.getUserMedia !== false
  const CODEC = 'vp09.00.10.08' // VP9_CODEC in web/src/video/encoder.ts; the only codec the protocol allows
  const W = 640
  const H = 360
  const N = 15
  const err = (e) => ({ name: (e && e.name) || 'Error', message: String((e && e.message) || e) })
  const within = (p, ms, what) =>
    Promise.race([
      p,
      new Promise((_, reject) =>
        setTimeout(() => reject(Object.assign(new Error(`${what} did not settle within ${ms} ms`), { name: 'TimeoutError' })), ms),
      ),
    ])
  const has = (name) => typeof globalThis[name] === 'function'
  const supported = async (name, cfg) => {
    if (!has(name)) return 'missing'
    try {
      return (await within(globalThis[name].isConfigSupported(cfg), 5000, `${name}.isConfigSupported`)).supported === true
    } catch (e) {
      return err(e)
    }
  }
  const enc = (w, h, bitrate, extra) => ({ codec: CODEC, width: w, height: h, bitrate, framerate: 30, latencyMode: 'realtime', ...extra })

  const out = { codec: CODEC, secure: isSecureContext }
  out.api = {
    VideoEncoder: has('VideoEncoder'),
    VideoDecoder: has('VideoDecoder'),
    VideoFrame: has('VideoFrame'),
    // The client takes frames from MediaStreamTrackProcessor on the page, or
    // else from a hidden <video> with requestVideoFrameCallback.
    MediaStreamTrackProcessor: has('MediaStreamTrackProcessor'),
    requestVideoFrameCallback: typeof HTMLVideoElement !== 'undefined' && 'requestVideoFrameCallback' in HTMLVideoElement.prototype,
    offscreenCanvas: typeof HTMLCanvasElement !== 'undefined' && 'transferControlToOffscreen' in HTMLCanvasElement.prototype,
    getUserMedia: typeof (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) === 'function',
  }
  // isConfigSupported for what the client asks: its probe (640x360), the
  // ladder's 720p, with and without the camera's L1T3; the acceleration hints
  // (WebKit encodes VP9 in software whatever the hint); H.264 for comparison
  // only (the protocol has no H.264).
  out.encoder = {
    p360: await supported('VideoEncoder', enc(640, 360, 500_000)),
    p360L1T3: await supported('VideoEncoder', enc(640, 360, 500_000, { scalabilityMode: 'L1T3' })),
    p720: await supported('VideoEncoder', enc(1280, 720, 2_500_000)),
    p720L1T3: await supported('VideoEncoder', enc(1280, 720, 2_500_000, { scalabilityMode: 'L1T3' })),
    preferHardware: await supported('VideoEncoder', enc(640, 360, 500_000, { hardwareAcceleration: 'prefer-hardware' })),
    preferSoftware: await supported('VideoEncoder', enc(640, 360, 500_000, { hardwareAcceleration: 'prefer-software' })),
    h264: await supported('VideoEncoder', { ...enc(640, 360, 500_000), codec: 'avc1.42001f' }),
  }
  out.decoder = {
    vp9: await supported('VideoDecoder', { codec: CODEC, codedWidth: W, codedHeight: H }),
    preferHardware: await supported('VideoDecoder', { codec: CODEC, codedWidth: W, codedHeight: H, hardwareAcceleration: 'prefer-hardware' }),
    preferSoftware: await supported('VideoDecoder', { codec: CODEC, codedWidth: W, codedHeight: H, hardwareAcceleration: 'prefer-software' }),
  }

  // Four colours and a moving bar, as the screen-share check in COMPAT.md.
  const COLOURS = [
    [230, 30, 30],
    [30, 200, 30],
    [30, 30, 230],
    [230, 220, 30],
  ]
  const canvas = document.createElement('canvas')
  canvas.width = W
  canvas.height = H
  const g = canvas.getContext('2d', { willReadFrequently: true })
  const paint = (i) => {
    COLOURS.forEach(([r, gr, b], q) => {
      g.fillStyle = `rgb(${r},${gr},${b})`
      g.fillRect((q % 2) * (W / 2), Math.floor(q / 2) * (H / 2), W / 2, H / 2)
    })
    g.fillStyle = '#fff'
    g.fillRect((i * 37) % W, 0, 16, H)
  }
  // The middle of each quadrant, away from the bar's path near the edges.
  const sample = () => [
    [W / 4, H / 4],
    [(3 * W) / 4, H / 4],
    [W / 4, (3 * H) / 4],
    [(3 * W) / 4, (3 * H) / 4],
  ].map(([x, y]) => Array.from(g.getImageData(x + 40, y, 1, 1).data.slice(0, 3)))

  // A real VP9 round trip: N frames encoded, then decoded and drawn.
  out.roundTrip = await (async () => {
    if (!has('VideoEncoder') || !has('VideoDecoder') || !has('VideoFrame')) return { ok: false, error: 'WebCodecs video is missing' }
    const r = { ok: false, chunks: 0, keyFirst: false, bytes: 0, encodeMs: 0, decoded: 0, sent: COLOURS, got: null }
    let encoder = null
    let decoder = null
    try {
      const chunks = []
      let encodeError = null
      encoder = new VideoEncoder({ output: (c) => chunks.push(c), error: (e) => (encodeError = e) })
      encoder.configure(enc(W, H, 500_000))
      const t0 = performance.now()
      for (let i = 0; i < N; i++) {
        paint(i)
        const frame = new VideoFrame(canvas, { timestamp: i * 33_333, duration: 33_333 })
        encoder.encode(frame, { keyFrame: i === 0 })
        frame.close()
      }
      await within(encoder.flush(), 10_000, 'VideoEncoder.flush')
      r.encodeMs = Math.round(performance.now() - t0)
      if (encodeError) throw encodeError
      r.chunks = chunks.length
      r.keyFirst = chunks.length > 0 && chunks[0].type === 'key'
      r.bytes = chunks.reduce((n, c) => n + c.byteLength, 0)
      let decodeError = null
      let first = true
      decoder = new VideoDecoder({
        output: (f) => {
          r.decoded++
          if (first) {
            first = false
            g.clearRect(0, 0, W, H)
            g.drawImage(f, 0, 0, W, H)
            r.got = sample()
            r.decodedSize = [f.displayWidth, f.displayHeight]
          }
          f.close()
        },
        error: (e) => (decodeError = e),
      })
      decoder.configure({ codec: CODEC, codedWidth: W, codedHeight: H })
      for (const c of chunks) decoder.decode(c)
      await within(decoder.flush(), 10_000, 'VideoDecoder.flush')
      if (decodeError) throw decodeError
      // RGB -> limited-range YUV -> lossy VP9 -> RGB moves a channel by up to ~26
      // (WKWebView, macOS 26: green 200 came back 174). The four colours are far
      // apart, so each decoded one must be within 40 and nearest its own source.
      const dist = (a, b) => Math.max(...a.map((v, k) => Math.abs(v - b[k])))
      const nearest = (px) => COLOURS.reduce((best, c, k) => (dist(px, c) < dist(px, COLOURS[best]) ? k : best), 0)
      r.coloursMatch = Array.isArray(r.got) && r.got.every((px, q) => px && dist(px, COLOURS[q]) <= 40 && nearest(px) === q)
      // Realtime rate control may drop a frame; most of them must come out.
      r.ok = r.chunks >= Math.ceil(N / 2) && r.keyFirst && r.decoded === r.chunks && r.coloursMatch
    } catch (e) {
      r.error = err(e)
    } finally {
      for (const c of [encoder, decoder]) {
        try {
          if (c && c.state !== 'closed') c.close()
        } catch {}
      }
    }
    return r
  })()

  // The camera itself, as the client opens it (engine/client.ts openCamera):
  // a frame off it through a <video>, encoded as a VP9 keyframe.
  if (askCamera) {
    out.getUserMedia = await (async () => {
      if (!out.api.getUserMedia) return { ok: false, name: 'NotSupportedError', message: 'navigator.mediaDevices.getUserMedia is missing' }
      let cameras = null
      try {
        cameras = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput').length
      } catch {}
      let stream = null
      try {
        stream = await within(
          navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: 'user' }, width: { ideal: W }, height: { ideal: H }, frameRate: { ideal: 30, max: 30 } },
            audio: false,
          }),
          15_000,
          'getUserMedia (a camera permission prompt may be open)',
        )
        const track = stream.getVideoTracks()[0]
        const s = track.getSettings()
        const r = { ok: true, cameras, label: track.label, settings: { width: s.width, height: s.height, frameRate: s.frameRate } }
        try {
          const v = document.createElement('video')
          v.muted = true
          v.playsInline = true
          v.srcObject = stream
          await within(v.play(), 5000, 'video.play')
          await within(
            new Promise((res) => ('requestVideoFrameCallback' in v ? v.requestVideoFrameCallback(() => res()) : v.addEventListener('loadeddata', () => res(), { once: true }))),
            5000,
            'the first camera frame',
          )
          const frame = new VideoFrame(v, { timestamp: 0 })
          const fw = frame.displayWidth & ~1
          const fh = frame.displayHeight & ~1
          const chunks = []
          let e2 = null
          const ve = new VideoEncoder({ output: (c) => chunks.push(c), error: (e) => (e2 = e) })
          ve.configure(enc(fw, fh, 1_000_000))
          ve.encode(frame, { keyFrame: true })
          frame.close()
          await within(ve.flush(), 10_000, 'VideoEncoder.flush')
          ve.close()
          if (e2) throw e2
          r.frame = { width: fw, height: fh, key: chunks[0] ? chunks[0].type === 'key' : false, bytes: chunks[0] ? chunks[0].byteLength : 0 }
        } catch (e) {
          r.frame = { error: err(e) }
        }
        return r
      } catch (e) {
        return { ok: false, cameras, ...err(e) }
      } finally {
        if (stream) for (const t of stream.getTracks()) t.stop()
      }
    })()
  }
  return out
};
