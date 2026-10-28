#!/usr/bin/env node
// Headless check of the video lab (web/video-lab.html): serves the web app
// with Vite, opens the lab in Chromium, runs the screen share pipeline (canvas
// capture -> VP9 -> simulated uplink/relay -> validator -> decoder -> canvas)
// and asserts the picture, the frame rate, adaptation under a slow uplink,
// recovery after a GOP reset, that injected malformed frames never reach
// VideoDecoder.decode(), and the two share modes: Fast keeps an even 30 fps
// from the sender's frame clock through a jittery network and a bursty
// (TCP-like) one to evenly drawn frames on the viewer; High quality stays at
// or under 5 fps with several times the bytes per frame. Layers: a 1080p share
// goes out as two layers with three temporal layers; the viewer follows a
// layer switch both ways (decoder reconfigured), takes temporal layer 0
// alone at a quarter of the rate, and a slow uplink pauses layer 0 without a
// restart while the viewer goes on with layer 1.
//
//   node src/video/lab/lab-check.mjs            (from web/)
//   LAB_PORT=5312 node src/video/lab/lab-check.mjs
//
// The page is opened on 127.0.0.1 because WebCodecs needs a secure context,
// and plain http is only one on loopback. Vite binds 0.0.0.0 on a port in
// 5310-5319.

import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const webDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

function portFree(port) {
  return new Promise((ok) => {
    const s = createServer()
    s.unref()
    s.on('error', () => ok(false))
    s.listen(port, '0.0.0.0', () => s.close(() => ok(true)))
  })
}

async function pickPort() {
  if (process.env.LAB_PORT) return Number(process.env.LAB_PORT)
  for (let p = 5310; p <= 5319; p++) if (await portFree(p)) return p
  throw new Error('no free port in 5310-5319')
}

async function waitFor(url, ms) {
  const end = Date.now() + ms
  for (;;) {
    try {
      const r = await fetch(url)
      if (r.ok) return
    } catch {
      // not up yet
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${url}`)
    await new Promise((r) => setTimeout(r, 200))
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const failures = []
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === undefined ? '' : `: ${detail}`}`)
  if (!ok) failures.push(name)
}

const port = await pickPort()
const vite = spawn(resolve(webDir, 'node_modules/.bin/vite'), ['--host', '0.0.0.0', '--port', String(port), '--strictPort'], {
  cwd: webDir,
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: true,
})
const stopVite = () => {
  try {
    process.kill(-vite.pid, 'SIGTERM')
  } catch {
    // already gone
  }
}
process.on('exit', stopVite)
let viteLog = ''
vite.stdout.on('data', (d) => (viteLog += d))
vite.stderr.on('data', (d) => (viteLog += d))

const POINTS = [
  [0.25, 0.2],
  [0.75, 0.2],
  [0.25, 0.8],
  [0.75, 0.8],
]

/** Max channel distance between sampled pixels and the quadrant colours. */
function colourError(px, quads) {
  if (!px) return Infinity
  let worst = 0
  px.forEach((p, i) => {
    for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(p[c] - quads[i][c]))
  })
  return worst
}

let browser
try {
  const base = `http://127.0.0.1:${port}`
  await waitFor(`${base}/video-lab.html`, 30_000)
  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error') pageErrors.push(m.text())
  })
  await page.goto(`${base}/video-lab.html`)
  await page.waitForFunction(() => !!window.__videoLab)

  const caps = await page.evaluate(async () => ({
    encoder: typeof VideoEncoder !== 'undefined',
    decoder: typeof VideoDecoder !== 'undefined',
    vp9: typeof VideoEncoder !== 'undefined' && (await VideoEncoder.isConfigSupported({ codec: 'vp09.00.10.08', width: 640, height: 360 })).supported,
    offscreen: 'transferControlToOffscreen' in HTMLCanvasElement.prototype,
  }))
  check('WebCodecs VP9 and OffscreenCanvas available', caps.encoder && caps.decoder && caps.vp9 && caps.offscreen, JSON.stringify(caps))

  const state = () => page.evaluate(() => structuredClone(window.__videoLab.state()))
  const renderFps = (s, windowMs = 2000) => {
    const t = s.renderTimes
    if (t.length < 2) return 0
    const end = t[t.length - 1]
    return (t.filter((x) => end - x <= windowMs).length - 1) / (windowMs / 1000)
  }
  const quads = await page.evaluate(() => window.__videoLab.quads)

  // Phase 1: clean network.
  await page.evaluate(() => window.__videoLab.start({ width: 640, height: 360, fps: 30, bitrate: 1_500_000, bandwidth: 0, latencyMs: 0, jitterMs: 0, stallMs: 0, mode: 'fast' }))
  await sleep(4000)
  const a = await state()
  const px = await page.evaluate((p) => window.__videoLab.sample(p), POINTS)
  console.log('phase 1 (clean, 640x360 @ 30 fps, 1.5 Mbit/s):')
  console.log(`  capture ${a.capture}, encode ${a.encoder.fps.toFixed(1)} fps, ${(a.encoder.bitrate / 1000).toFixed(0)} kbit/s, render ${renderFps(a).toFixed(1)} fps, keyframes ${a.encoder.keyframes}, GOPs ${a.gops}`)
  check('frames captured and encoded', a.encoder.framesEncoded > 60, a.encoder.framesEncoded)
  check('frames decoded and rendered', a.viewer.framesRendered > 60, `${a.viewer.framesDecoded} / ${a.viewer.framesRendered}`)
  // Headless capture of a 30 fps canvas falls to a steady 20 fps when the
  // machine is busy, so the floor sits below that cadence, not on it.
  check('encode fps near the target', a.encoder.fps >= 18, a.encoder.fps.toFixed(1))
  check('render fps above 18', renderFps(a) >= 18, renderFps(a).toFixed(1))
  check('output shows the source colours', colourError(px, quads) <= 40, `${JSON.stringify(px)} max error ${colourError(px, quads)}`)
  check('nothing rejected on a clean run', a.viewer.rejected === 0 && a.viewer.decoderErrors === 0, JSON.stringify(a.viewer))

  // Phase 2: heavy content on a slow uplink with latency and jitter: the
  // encoder adapts and the video keeps flowing.
  await page.evaluate(() => window.__videoLab.set({ noise: true, bandwidth: 400_000, latencyMs: 80, jitterMs: 30 }))
  await sleep(12000)
  const b = await state()
  console.log('phase 2 (400 kbit/s uplink, 80 ms latency, 30 ms jitter):')
  console.log(`  encode ${b.encoder.fps.toFixed(1)} fps, ${(b.encoder.bitrate / 1000).toFixed(0)} kbit/s, target ${(b.encoder.targetBitrate / 1000).toFixed(0)} kbit/s @ ${b.encoder.targetFps} fps, dropped ${b.encoder.dropped}, render ${renderFps(b).toFixed(1)} fps, restarts ${b.restarts}`)
  check('bitrate lowered under backpressure', b.encoder.targetBitrate < 1_500_000 || b.restarts > 0, b.encoder.targetBitrate)
  check('video still flowing on the slow link', renderFps(b) >= 5 && b.viewer.framesRendered > a.viewer.framesRendered + 30, renderFps(b).toFixed(1))
  check('no decoder errors on the slow link', b.viewer.decoderErrors === 0, b.viewer.decoderErrors)
  check('fast mode holds its frame rate on the slow link (bitrate and size give way instead)', b.encoder.targetFps === 30 && b.framerate === 30, `${b.encoder.targetFps} fps target, ${b.framerate} declared`)

  // Phase 3: back to clean, then a GOP reset by the "server": recovery on the next keyframe.
  await page.evaluate(() => window.__videoLab.set({ noise: false, bandwidth: 0, latencyMs: 20, jitterMs: 0 }))
  await sleep(6000)
  const before = await state()
  await page.evaluate(() => window.__videoLab.resetGop())
  const resetAt = Date.now()
  let recovered = -1
  while (Date.now() - resetAt < 4000) {
    await sleep(50)
    const s = await state()
    if (s.viewer.framesRendered > before.viewer.framesRendered + 5 && s.encoder.keyframes > before.encoder.keyframes) {
      recovered = Date.now() - resetAt
      break
    }
  }
  check('recovers after a GOP reset', recovered >= 0 && recovered < 2500, `${recovered} ms`)
  await sleep(1500)
  const c = await state()
  check('render fps back up after the reset', renderFps(c, 1000) >= 15, renderFps(c, 1000).toFixed(1))

  // Phase 4: malformed frames injected on the receive path.
  const kinds = ['random', 'empty', 'profile1', 'wrong-size', 'truncated', 'delta-as-key', 'key-without-k']
  const results = {}
  for (const k of kinds) results[k] = await page.evaluate((k) => window.__videoLab.inject(k), k)
  console.log('phase 4 (injections):', JSON.stringify(results))
  for (const k of kinds) check(`injected ${k} rejected before decode()`, results[k]?.rejected === true && results[k]?.reachedDecode === false, JSON.stringify(results[k]))
  const control = await page.evaluate(() => window.__videoLab.inject('valid-key'))
  check('control: a valid keyframe injected does reach decode()', control?.rejected === false && control?.reachedDecode === true, JSON.stringify(control))
  await sleep(2500)
  const d = await state()
  check('no malformed injection reached decode()', d.viewer.injectedDecoded === 1, d.viewer.injectedDecoded)
  check('video flowing after the injections', renderFps(d, 1000) >= 15, renderFps(d, 1000).toFixed(1))
  const px2 = await page.evaluate((p) => window.__videoLab.sample(p), POINTS)
  check('output colours still right', colourError(px2, quads) <= 40, `max error ${colourError(px2, quads)}`)
  check('no pipeline errors', d.errors.length === 0, d.errors.join('; '))

  // Phase 5: the shared surface turns portrait mid-share (640x360 -> 360x640).
  // First the encoder pillarboxes it inside the declared 640x360 (same share,
  // no gap, picture at its own aspect between black bars); once the shape has
  // held for 2 s the share restarts at 360x640.
  const e0 = await state()
  await page.evaluate(() => window.__videoLab.reshape(360, 640))
  await sleep(1200)
  const e1 = await state()
  // Where the encoder puts a 360x640 source in 640x360 (letterboxRect): x 218..421.
  const rect = { x: 218 / 640, w: 203 / 640 }
  const into = (fx, fy) => [rect.x + fx * rect.w, fy]
  const boxed = await page.evaluate(
    (p) => window.__videoLab.sample(p),
    [...POINTS.map(([x, y]) => into(x, y)), [0.1, 0.2], [0.9, 0.8], [rect.x - 0.03, 0.2], [rect.x + rect.w + 0.03, 0.8], [rect.x + 0.03, 0.2], [rect.x + rect.w - 0.03, 0.8]],
  )
  const black = (p) => p && p[0] < 40 && p[1] < 40 && p[2] < 40
  const near = (p, q) => p && Math.max(...[0, 1, 2].map((c) => Math.abs(p[c] - q[c]))) <= 40
  console.log('phase 5 (source 640x360 -> 360x640):')
  console.log(`  letterboxed ${e1.encoder.letterboxed} frames, source ${e1.encoder.sourceWidth}x${e1.encoder.sourceHeight}, share ${e1.shareId} ${e1.width}x${e1.height}, samples ${JSON.stringify(boxed)}`)
  check('new shape letterboxed in the same share (no restart yet)', e1.shareId === e0.shareId && e1.encoder.letterboxed > 15, `${e1.shareId} vs ${e0.shareId}, ${e1.encoder.letterboxed} frames`)
  check('rendering continued while letterboxed', e1.viewer.framesRendered > e0.viewer.framesRendered + 20 && renderFps(e1, 1000) >= 15, `${e1.viewer.framesRendered - e0.viewer.framesRendered} frames, ${renderFps(e1, 1000).toFixed(1)} fps`)
  check('picture keeps its aspect: quadrant colours where the fitted rectangle puts them', colourError(boxed.slice(0, 4), quads) <= 40, `max error ${colourError(boxed.slice(0, 4), quads)}`)
  check('black bars left and right of the picture', black(boxed[4]) && black(boxed[5]) && black(boxed[6]) && black(boxed[7]), JSON.stringify(boxed.slice(4, 8)))
  check('picture reaches the edges of its rectangle', near(boxed[8], quads[0]) && near(boxed[9], quads[3]), JSON.stringify(boxed.slice(8)))
  const settleFrom = await page.evaluate(() => performance.now())
  let f
  for (let i = 0; i < 40; i++) {
    await sleep(100)
    f = await state()
    if (f.reshapes > 0 && f.viewer.framesRendered > 0 && f.width < f.height) break
  }
  await sleep(1500)
  f = await state()
  // The longest pause in rendering around the restart (the viewer waits for the new share's keyframe).
  let gap = 0
  const times = f.renderTimes.filter((t) => t >= settleFrom - 100)
  for (let i = 1; i < times.length; i++) gap = Math.max(gap, times[i] - times[i - 1])
  const px3 = await page.evaluate((p) => window.__videoLab.sample(p), POINTS)
  console.log(`  after settling: share ${f.shareId} ${f.width}x${f.height}, reshapes ${f.reshapes}, longest render gap ${gap.toFixed(0)} ms`)
  // At the resolution step the share is on: fast gives way in size, not fps, so
  // the slow link of phase 2 may have left it below 640x360.
  const k = e0.width / 640
  const want = [Math.floor((360 * k) / 2) * 2, Math.floor((640 * k) / 2) * 2]
  check('settled shape shared again at its own size', f.reshapes === 1 && f.shareId !== e0.shareId && f.width === want[0] && f.height === want[1], `${f.shareId} ${f.width}x${f.height}, want ${want.join('x')} (share was ${e0.width}x${e0.height})`)
  check('output fills the new shape with the right colours', colourError(px3, quads) <= 40, `max error ${colourError(px3, quads)}`)
  check('rendering continued after the restart', renderFps(f, 1000) >= 15, renderFps(f, 1000).toFixed(1))
  check('the restart costs viewers under half a second', gap < 500, `${gap.toFixed(0)} ms`)
  check('no pipeline errors around the reshape', f.errors.length === 0 && f.viewer.decoderErrors === 0, f.errors.join('; '))
  await page.evaluate(() => window.__videoLab.stop())

  // Phase 6: letterbox cost at 1080p30: a 1920x1080 share whose source turns
  // 4:3 (1440x1080), with the restart off so every frame is drawn.
  await page.evaluate(() => window.__videoLab.start({ width: 1920, height: 1080, fps: 30, bitrate: 4_000_000, bandwidth: 0, latencyMs: 0, jitterMs: 0, stallMs: 0, reshape: false, mode: 'fast' }))
  await sleep(3000)
  const g0 = await state()
  await sleep(4000)
  const g1 = await state()
  await page.evaluate(() => window.__videoLab.reshape(1440, 1080))
  await sleep(1000)
  const g2 = await state()
  await sleep(4000)
  const g3 = await state()
  const fpsOf = (a, b) => ((b.encoder.framesEncoded - a.encoder.framesEncoded) * 1000) / 4000
  const drawMs = (g3.encoder.letterboxMs - g2.encoder.letterboxMs) / Math.max(1, g3.encoder.letterboxed - g2.encoder.letterboxed)
  console.log('phase 6 (1920x1080 @ 30 fps, source 1440x1080 letterboxed):')
  console.log(`  pass-through ${fpsOf(g0, g1).toFixed(1)} fps; letterboxed ${fpsOf(g2, g3).toFixed(1)} fps, ${drawMs.toFixed(2)} ms per frame drawing (sync part), ${g3.encoder.letterboxed} frames`)
  check('1080p letterboxed frames encoded', g3.encoder.letterboxed - g2.encoder.letterboxed > 30, g3.encoder.letterboxed - g2.encoder.letterboxed)
  check('1080p letterbox keeps the frame rate within 20% of pass-through', fpsOf(g2, g3) >= fpsOf(g0, g1) * 0.8, `${fpsOf(g2, g3).toFixed(1)} vs ${fpsOf(g0, g1).toFixed(1)}`)
  check('no pipeline errors at 1080p', g3.errors.length === 0 && g3.viewer.decoderErrors === 0, g3.errors.join('; '))
  await page.evaluate(() => window.__videoLab.stop())

  // Phase 6b: layers. A 1920x1080 fast share is sent as 1920x1080 + 1280x720
  // (simulcast), here with three temporal layers asked for (the client's
  // default is none: they cost 2-3x on screen content); the simulated server moves the
  // viewer to layer 1 and back (a new stream of another size: the decoder is
  // reconfigured, the picture keeps its place), then forwards only temporal
  // layer 0 (7.5 fps), then a slow uplink makes the sharer pause layer 0.
  console.log('phase 6b (layers: 1920x1080 + 1280x720, L1T3):')
  await page.evaluate(() => window.__videoLab.start({ width: 1920, height: 1080, fps: 30, bitrate: 4_000_000, bandwidth: 0, latencyMs: 20, jitterMs: 0, stallMs: 0, noise: false, reshape: false, mode: 'fast', temporal: 3 }))
  await sleep(4000)
  const l0 = await state()
  console.log(`  declared ${l0.layers.join(' + ')}, ${l0.temporalLayers} temporal layers; layer kbit/s ${l0.encoder.layers.map((l) => (l.bitrate / 1000).toFixed(0)).join(' / ')}`)
  check('a 1080p share is sent as two layers', l0.layers.join(',') === '1920x1080,1280x720' && l0.encoder.layers.length === 2 && l0.encoder.layers.every((l) => l.fps >= 12), JSON.stringify(l0.encoder.layers))
  check('three temporal layers declared and sent', l0.temporalLayers === 3 && l0.viewer.maxTemporal === 2, `${l0.temporalLayers}, viewer saw T up to ${l0.viewer.maxTemporal}`)
  await page.evaluate(() => window.__videoLab.setLayer(1))
  let l1
  for (let i = 0; i < 40; i++) {
    await sleep(100)
    l1 = await state()
    if (l1.viewer.layer === 1) break
  }
  await sleep(1500)
  l1 = await state()
  const pxL1 = await page.evaluate((p) => window.__videoLab.sample(p), POINTS)
  console.log(`  on layer 1: viewer ${l1.viewer.layerWidth}x${l1.viewer.layerHeight}, ${l1.viewer.fps.toFixed(1)} fps, switches ${l1.viewer.layerSwitches}, reconfigures ${l1.viewer.reconfigures}`)
  check('the viewer switches to layer 1 at its keyframe (decoder reconfigured)', l1.viewer.layer === 1 && l1.viewer.layerWidth === 1280 && l1.viewer.reconfigures >= 1, JSON.stringify({ layer: l1.viewer.layer, r: l1.viewer.reconfigures }))
  check('layer 1 renders at full rate with the right colours', renderFps(l1, 1000) >= 12 && colourError(pxL1, quads) <= 40, `${renderFps(l1, 1000).toFixed(1)} fps, max error ${colourError(pxL1, quads)}`)
  await page.evaluate(() => window.__videoLab.setLayer(0))
  await sleep(2500)
  const l2 = await state()
  check('and back to layer 0', l2.viewer.layer === 0 && l2.viewer.layerSwitches >= 2 && renderFps(l2, 1000) >= 12, JSON.stringify({ layer: l2.viewer.layer, switches: l2.viewer.layerSwitches, fps: renderFps(l2, 1000) }))
  // Temporal layer 0 only, on the 720p layer: a quarter of the frames the layer encodes.
  await page.evaluate(() => window.__videoLab.setLayer(1))
  await sleep(2500)
  await page.evaluate(() => window.__videoLab.setTemporal(0))
  await sleep(3500)
  const l3 = await state()
  const t0fps = l3.encoder.layers[1].fps / 4
  console.log(`  temporal layer 0 only (layer ${l3.viewer.layer}, which encodes ${l3.encoder.layers[1].fps.toFixed(1)} fps): viewer ${l3.viewer.fps.toFixed(1)} fps, render ${l3.viewer.renderIntervalMs.toFixed(1)} ± ${l3.viewer.renderJitterMs.toFixed(1)} ms, playout ${l3.viewer.playoutDelayMs.toFixed(0)} ms, late drops ${l3.viewer.lateDrops - l2.viewer.lateDrops}`)
  check(
    'only temporal layer 0 forwarded: a quarter of the frames, all drawn, nothing skipped as late',
    l3.viewer.layer === 1 && l3.viewer.maxTemporal === 0 && Math.abs(l3.viewer.fps - t0fps) <= Math.max(1.5, t0fps * 0.3) && l3.viewer.lateDrops === l2.viewer.lateDrops,
    JSON.stringify({ fps: l3.viewer.fps, want: t0fps, t: l3.viewer.maxTemporal, lateDrops: l3.viewer.lateDrops - l2.viewer.lateDrops }),
  )
  await page.evaluate(() => window.__videoLab.setTemporal(2))
  await page.evaluate(() => window.__videoLab.setLayer(0))
  await sleep(2000)
  // Heavy content on a slow uplink: layer 0 gives way first, then pauses.
  await page.evaluate(() => window.__videoLab.set({ noise: true, bandwidth: 900_000 }))
  let l4
  for (let i = 0; i < 40; i++) {
    await sleep(1000)
    l4 = await state()
    if (l4.encoder.layers[0].paused && l4.viewer.layer === 1) break
  }
  await sleep(2000)
  l4 = await state()
  console.log(`  900 kbit/s uplink: layers ${l4.encoder.layers.map((l) => `${l.width}x${l.height} ${l.paused ? 'paused' : `${(l.targetBitrate / 1000).toFixed(0)} kbit/s`}`).join(', ')}; viewer on layer ${l4.viewer.layer}, render ${renderFps(l4, 1000).toFixed(1)} fps, restarts ${l4.restarts}`)
  check('a slow uplink pauses layer 0 (no restart) and the viewer goes on with layer 1', l4.encoder.layers[0].paused && l4.viewer.layer === 1 && l4.restarts === 0 && renderFps(l4, 1000) >= 5, JSON.stringify({ paused: l4.encoder.layers[0].paused, layer: l4.viewer.layer, restarts: l4.restarts }))
  check('no pipeline errors in the layer runs', l4.errors.length === 0 && l4.viewer.decoderErrors === 0 && l4.viewer.rejected === 0, l4.errors.join('; '))
  await page.evaluate(() => window.__videoLab.stop())

  // Phase 7: the two modes on the same impaired network (60 ms latency, 40 ms
  // jitter, in order) and the same expensive content (per-frame noise), 1280x720
  // at 2 Mbit/s each.
  const NET = { width: 1280, height: 720, fps: 30, bitrate: 2_000_000, bandwidth: 0, latencyMs: 60, jitterMs: 40, stallMs: 0, noise: true, reshape: false }
  const measure = async (label) => {
    await sleep(3000)
    const s0 = await state()
    await sleep(4000)
    const s1 = await state()
    const frames = s1.encoder.framesEncoded - s0.encoder.framesEncoded
    const rendered = s1.viewer.framesRendered - s0.viewer.framesRendered
    const m = {
      encodeFps: frames / 4,
      renderFps: rendered / 4,
      bytesPerFrame: s1.encoder.bytesPerFrame,
      send: `${s1.encoder.sendIntervalMs.toFixed(2)} ± ${s1.encoder.sendJitterMs.toFixed(2)} ms`,
      sendJitter: s1.encoder.sendJitterMs,
      arrival: `${s1.viewer.arrivalIntervalMs.toFixed(1)} ± ${s1.viewer.arrivalJitterMs.toFixed(1)} ms`,
      arrivalJitter: s1.viewer.arrivalJitterMs,
      render: `${s1.viewer.renderIntervalMs.toFixed(1)} ± ${s1.viewer.renderJitterMs.toFixed(1)} ms`,
      renderJitter: s1.viewer.renderJitterMs,
      playout: s1.viewer.paced ? `${s1.viewer.playoutDelayMs.toFixed(0)} ms, ${s1.viewer.lateDrops} late drops` : 'not paced',
      s: s1,
    }
    console.log(`  ${label}: encode ${m.encodeFps.toFixed(1)} fps, render ${m.renderFps.toFixed(1)} fps, ${m.bytesPerFrame.toFixed(0)} B/frame, send ${m.send}, arrival ${m.arrival}, render ${m.render}, playout ${m.playout}, declared ${s1.framerate} fps, target ${s1.encoder.targetFps} fps / ${(s1.encoder.targetBitrate / 1000).toFixed(0)} kbit/s, repeats ${s1.encoder.repeated}, missed slots ${s1.encoder.clockMissed}`)
    return m
  }
  console.log('phase 7 (modes, 1280x720 @ 2 Mbit/s, noisy content, 60 ms latency + 40 ms jitter):')
  await page.evaluate((o) => window.__videoLab.start({ ...o, mode: 'fast' }), NET)
  const fast = await measure('fast')
  await page.evaluate(() => window.__videoLab.stop())
  await page.evaluate((o) => window.__videoLab.start({ ...o, mode: 'quality' }), NET)
  const hq = await measure('high quality')
  await page.evaluate(() => window.__videoLab.stop())
  check('fast: declares 30 fps and encodes ~30 fps', fast.s.framerate === 30 && fast.encodeFps >= 28 && fast.encodeFps <= 31, `${fast.encodeFps.toFixed(1)} fps`)
  check('fast: the sender frame clock is even (interval stddev under 4 ms)', fast.sendJitter < 4, fast.send)
  check('fast: the viewer draws ~30 fps through the jittery network', fast.renderFps >= 27, `${fast.renderFps.toFixed(1)} fps`)
  check('fast: the viewer is paced, and its drawn intervals are even (stddev under 8 ms)', fast.s.viewer.paced && fast.renderJitter < 8, `render ${fast.render}`)
  check('fast: drawn intervals are evener than the arrivals', fast.renderJitter < fast.arrivalJitter, `arrival ${fast.arrival}, render ${fast.render}`)
  check('fast: the playout delay stays within 100 ms', fast.s.viewer.playoutDelayMs <= 100, fast.playout)
  check('high quality: declares 5 fps and never encodes faster', hq.s.framerate === 5 && hq.encodeFps <= 5.25 && hq.encodeFps >= 3.5, `${hq.encodeFps.toFixed(2)} fps`)
  check('high quality: the viewer draws as frames come (not paced)', hq.s.viewer.paced === false && hq.renderFps >= 3.5 && hq.renderFps <= 5.5, `${hq.renderFps.toFixed(1)} fps`)
  const ratio = hq.bytesPerFrame / Math.max(1, fast.bytesPerFrame)
  check('high quality: markedly more bytes per frame than fast (at least 3x)', ratio >= 3, `${hq.bytesPerFrame.toFixed(0)} vs ${fast.bytesPerFrame.toFixed(0)} B/frame (${ratio.toFixed(1)}x)`)
  check('no pipeline errors in the mode runs', fast.s.errors.length === 0 && hq.s.errors.length === 0, [...fast.s.errors, ...hq.s.errors].join('; '))

  // Phase 8: fast through a TCP-like path that stalls and delivers in bursts
  // every 100 ms (the WebSocket relay under load): the viewer evens it out.
  console.log('phase 8 (fast, bursts every 100 ms, 40 ms latency, clean content):')
  await page.evaluate(() =>
    window.__videoLab.start({ width: 1280, height: 720, fps: 30, bitrate: 2_000_000, bandwidth: 0, latencyMs: 40, jitterMs: 0, stallMs: 100, noise: false, reshape: false, mode: 'fast' }),
  )
  const burst = await measure('fast, bursty')
  await page.evaluate(() => window.__videoLab.stop())
  check('bursty: arrivals are bunched (the network did it)', burst.arrivalJitter > 15, burst.arrival)
  check('bursty: the viewer still draws ~30 fps', burst.renderFps >= 27, `${burst.renderFps.toFixed(1)} fps`)
  check('bursty: drawn intervals are even (stddev under 8 ms)', burst.renderJitter < 8, burst.render)
  check('bursty: the playout delay stays within 100 ms', burst.s.viewer.playoutDelayMs <= 100, burst.playout)
  check('bursty: the sender clock is unaffected', burst.sendJitter < 4, burst.send)

  check('no page errors', pageErrors.length === 0, pageErrors.join('; '))
} catch (e) {
  console.error(e)
  console.error(viteLog)
  failures.push('exception')
} finally {
  await browser?.close()
  stopVite()
}

if (failures.length) {
  console.log(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nall video lab checks passed')
process.exit(0)
