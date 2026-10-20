#!/usr/bin/env node
// Headless check of the video lab (web/video-lab.html): serves the web app
// with Vite, opens the lab in Chromium, runs the screen share pipeline (canvas
// capture -> VP9 -> simulated uplink/relay -> validator -> decoder -> canvas)
// and asserts the picture, the frame rate, adaptation under a slow uplink,
// recovery after a GOP reset, and that injected malformed frames never reach
// VideoDecoder.decode().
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
  await page.evaluate(() => window.__videoLab.start({ width: 640, height: 360, fps: 30, bitrate: 1_500_000, bandwidth: 0, latencyMs: 0, jitterMs: 0 }))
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
    if (f.reshapes > 0 && f.viewer.framesRendered > 0 && f.width === 360) break
  }
  await sleep(1500)
  f = await state()
  // The longest pause in rendering around the restart (the viewer waits for the new share's keyframe).
  let gap = 0
  const times = f.renderTimes.filter((t) => t >= settleFrom - 100)
  for (let i = 1; i < times.length; i++) gap = Math.max(gap, times[i] - times[i - 1])
  const px3 = await page.evaluate((p) => window.__videoLab.sample(p), POINTS)
  console.log(`  after settling: share ${f.shareId} ${f.width}x${f.height}, reshapes ${f.reshapes}, longest render gap ${gap.toFixed(0)} ms`)
  check('settled shape shared again at its own size', f.reshapes === 1 && f.shareId !== e0.shareId && f.width === 360 && f.height === 640, `${f.shareId} ${f.width}x${f.height}`)
  check('output fills the new shape with the right colours', colourError(px3, quads) <= 40, `max error ${colourError(px3, quads)}`)
  check('rendering continued after the restart', renderFps(f, 1000) >= 15, renderFps(f, 1000).toFixed(1))
  check('the restart costs viewers under half a second', gap < 500, `${gap.toFixed(0)} ms`)
  check('no pipeline errors around the reshape', f.errors.length === 0 && f.viewer.decoderErrors === 0, f.errors.join('; '))
  await page.evaluate(() => window.__videoLab.stop())

  // Phase 6: letterbox cost at 1080p30: a 1920x1080 share whose source turns
  // 4:3 (1440x1080), with the restart off so every frame is drawn.
  await page.evaluate(() => window.__videoLab.start({ width: 1920, height: 1080, fps: 30, bitrate: 4_000_000, bandwidth: 0, latencyMs: 0, jitterMs: 0, reshape: false }))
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
