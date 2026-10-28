/**
 * Screen sharing over constrained links: what each viewer actually sees when
 * one person shares a big, busy screen and the viewers sit behind links of
 * different speeds.
 *
 * One sharer (A) shares a synthetic 2560x1440 "screen" (setDisplaySource: a
 * canvas with scrolling fine text, a busy terminal pane and moving shapes,
 * so every frame costs real bits). A joins the server directly. Every viewer
 * joins through its own netimpair proxy (server/cmd/netimpair): the page,
 * /api/v1/info and the WebTransport session all go through it, because the
 * viewer opens the page at the proxy's address and the server derives the
 * session URL from the Host it was asked on. The QUIC certificate is trusted
 * through the serverCertificateHashes /api/v1/info publishes, as always (the
 * hash does not depend on the address). The proxy shapes the downlink with a
 * real bottleneck (a FIFO at the tier's rate, a bounded queue, tail drop) and
 * adds the latency both ways. The suite checks each viewer's transport is
 * QUIC: a viewer that fell back to the WebSocket relay would ride TCP, which
 * the proxy does not shape (NET_SHAPE_TCP=1 shapes it too, slowing page loads).
 *
 * Per viewer, over NET_WINDOW ms after NET_WARMUP ms: frames drawn per second,
 * freezes (gaps of 1 s or more between drawn frames), the longest one, GOP
 * streams lost (resets), keyframes received, seconds spent waiting for a
 * keyframe, the received video bitrate, the decoded resolution, and the
 * proxy's own counters (bytes through, tail drops, the longest queue wait).
 * A readable table goes to stdout and the whole result as JSON to
 * NET_RESULTS (default: a temp file, printed).
 *
 * Assertions (NET_REPORT_ONLY=1 turns them into warnings): every viewer's
 * longest freeze after the warm-up is under NET_MAX_FREEZE_MS (2000); every
 * viewer draws at least its tier's minimum fps; the unlimited viewer decodes
 * the full resolution.
 *
 * Knobs (environment):
 *   NET_TIERS        downlinks, comma separated (default
 *                    "unlimited,6M,2M,800k,400k"; k/M suffixes, 0 = unlimited)
 *   NET_MIN_FPS      minimum fps per tier, same order (default by rate: 20 at
 *                    6M and above or unlimited, 10 at 2M, 5 below; in quality
 *                    mode, which sends at most 5 fps: 4, 3 and 2)
 *   NET_MODES        share modes to measure, in order (default "fast,quality")
 *   NET_LATENCY      one-way latency on every viewer's link (default 30ms)
 *   NET_JITTER, NET_LOSS, NET_QUEUE (default 250ms), NET_UP (viewer uplink,
 *                    default unlimited), NET_SHAPE_TCP=1
 *   NET_WARMUP       ms after the share reaches a viewer before measuring (5000)
 *   NET_WINDOW       ms measured (30000)
 *   NET_SCREEN       the shared screen's size (default 2560x1440)
 *   NET_MAX_FREEZE_MS  the freeze bound (2000)
 *   NET_REPORT_ONLY  1: report, never fail on the numbers
 *   NET_RESULTS      where the JSON goes
 *   NETIMPAIR        the proxy binary (default server/bin/netimpair; make netimpair)
 *
 * Usage: make e2e-screenshare-net   (builds the proxy, then
 *        E2E_TARGET=screenshare-net-e2e.mjs web/integration/run.sh)
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { Harness, parseArgs, RUN, sleep } from './harness.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const args = parseArgs()
const env = process.env

const REPORT_ONLY = env.NET_REPORT_ONLY === '1'
const WARMUP = Number(env.NET_WARMUP ?? 5000)
const WINDOW = Number(env.NET_WINDOW ?? 30000)
const MAX_FREEZE = Number(env.NET_MAX_FREEZE_MS ?? 2000)
const FREEZE_MS = 1000
const MODES = (env.NET_MODES ?? 'fast,quality').split(',').map((s) => s.trim()).filter(Boolean)
const [SW, SH] = (env.NET_SCREEN ?? '2560x1440').split('x').map(Number)
const LATENCY = env.NET_LATENCY ?? '30ms'
const BIN = env.NETIMPAIR || resolve(here, '../../server/bin/netimpair')
const RESULTS = env.NET_RESULTS || join(mkdtempSync(join(tmpdir(), 'mumble-neo-screenshare-net-')), 'results.json')

/** "6M" -> 6000000; "unlimited"/"0" -> 0. */
function parseRate(s) {
  const m = /^\s*([\d.]+)\s*([kKmMgG]?)\s*$/.exec(s)
  if (!m) {
    if (/^\s*(unlimited|none|)\s*$/i.test(s)) return 0
    throw new Error(`bad rate ${s}`)
  }
  return Math.round(Number(m[1]) * { '': 1, k: 1e3, m: 1e6, g: 1e9 }[m[2].toLowerCase()])
}
const rateName = (bps) => (bps <= 0 ? 'unlimited' : bps >= 1e6 ? `${bps / 1e6}M` : `${bps / 1e3}k`)

const TIERS = (env.NET_TIERS ?? 'unlimited,6M,2M,800k,400k').split(',').map((s, i) => ({ i, rate: parseRate(s), name: rateName(parseRate(s)) }))
const MIN_FPS_OVERRIDE = env.NET_MIN_FPS ? env.NET_MIN_FPS.split(',').map(Number) : null
function minFps(tier, mode) {
  if (MIN_FPS_OVERRIDE && Number.isFinite(MIN_FPS_OVERRIDE[tier.i])) return MIN_FPS_OVERRIDE[tier.i]
  const fast = tier.rate === 0 || tier.rate >= 6e6 ? 20 : tier.rate >= 2e6 ? 10 : 5
  return mode === 'quality' ? { 20: 4, 10: 3, 5: 2 }[fast] : fast
}

// ─── the proxies ─────────────────────────────────────────────────────────────

const procs = []
process.on('exit', () => {
  for (const p of procs) p.kill('SIGKILL')
})

/** Start one netimpair in front of target, listening on host; resolves { addr, stats() }. */
function startProxy(target, host, down) {
  const flags = ['-target', target, '-listen', `${host}:0`, '-latency', LATENCY, '-down', String(down), '-stats', '500ms']
  if (env.NET_JITTER) flags.push('-jitter', env.NET_JITTER)
  if (env.NET_LOSS) flags.push('-loss', env.NET_LOSS)
  if (env.NET_QUEUE) flags.push('-queue', env.NET_QUEUE)
  if (env.NET_UP) flags.push('-up', String(parseRate(env.NET_UP)))
  if (env.NET_SHAPE_TCP === '1') flags.push('-shape-tcp')
  const child = spawn(BIN, flags, { stdio: ['ignore', 'pipe', 'pipe'] })
  procs.push(child)
  let last = null
  let stderr = ''
  child.stderr.on('data', (d) => (stderr += d))
  return new Promise((ok, fail) => {
    const lines = createInterface({ input: child.stdout })
    lines.on('line', (line) => {
      if (line.startsWith('listening ')) ok({ addr: line.slice('listening '.length).trim(), stats: () => last, describe: () => stderr.trim() })
      else if (line.startsWith('{')) last = JSON.parse(line)
    })
    child.on('exit', (code) => fail(new Error(`netimpair exited (${code}): ${stderr}`)))
    setTimeout(() => fail(new Error(`netimpair did not start: ${stderr}`)), 10000)
  })
}

// ─── the shared screen ───────────────────────────────────────────────────────

/** Runs in A's page: a 2560x1440 canvas that changes everywhere, every frame. */
function busyScreen({ w, h }) {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const g = c.getContext('2d')
  const words = 'const share = await engine.startShare({ mode, audio }); if (!share.ok) throw new Error(share.error.message); frames.push(encoder.encode(frame, { keyFrame }));'.split(' ')
  let seed = 7
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
  const lines = Array.from({ length: 400 }, (_, i) => `${String(i + 1).padStart(4)}  ${Array.from({ length: 24 }, () => words[Math.floor(rnd() * words.length)]).join(' ')}`)
  const term = Array.from({ length: 60 }, () => Array.from({ length: 70 }, () => String.fromCharCode(33 + Math.floor(rnd() * 90))).join(''))
  let t = 0
  const draw = () => {
    // Editor pane: fine text scrolling 3 px a frame.
    g.fillStyle = '#1e1f22'
    g.fillRect(0, 0, w * 0.6, h)
    g.font = '13px monospace'
    const lh = 16
    const scroll = (t * 3) % (lines.length * lh)
    const top = Math.floor(scroll / lh)
    for (let r = 0; r < Math.ceil(h / lh) + 1; r++) {
      const line = lines[(top + r) % lines.length]
      g.fillStyle = r % 7 === 0 ? '#c792ea' : r % 3 === 0 ? '#82aaff' : '#d4d4d4'
      g.fillText(line, 8, r * lh - (scroll % lh) + 12)
    }
    // Terminal pane: about a tenth of its characters change every frame.
    g.fillStyle = '#000'
    g.fillRect(w * 0.6, 0, w * 0.4, h * 0.55)
    g.font = '12px monospace'
    for (let r = 0; r < term.length; r++) {
      if (rnd() < 0.5) {
        const row = term[r].split('')
        for (let k = 0; k < 7; k++) row[Math.floor(rnd() * row.length)] = String.fromCharCode(33 + Math.floor(rnd() * 90))
        term[r] = row.join('')
      }
      g.fillStyle = r % 2 ? '#33ff66' : '#a0ffa0'
      g.fillText(term[r], w * 0.6 + 8, 14 + r * 13)
    }
    // Animation pane: gradient sweep and moving shapes, plus the frame counter.
    const y0 = h * 0.55
    const grad = g.createLinearGradient(w * 0.6 + ((t * 7) % 600), y0, w, h)
    grad.addColorStop(0, `hsl(${t % 360},70%,45%)`)
    grad.addColorStop(1, `hsl(${(t * 3 + 180) % 360},70%,35%)`)
    g.fillStyle = grad
    g.fillRect(w * 0.6, y0, w * 0.4, h - y0)
    for (let k = 0; k < 24; k++) {
      const a = t / 20 + k
      g.fillStyle = `hsl(${(k * 15 + t) % 360},80%,60%)`
      g.beginPath()
      g.arc(w * 0.8 + Math.cos(a * 1.3) * w * 0.17, y0 + (h - y0) / 2 + Math.sin(a) * (h - y0) * 0.4, 18 + (k % 5) * 6, 0, Math.PI * 2)
      g.fill()
    }
    g.fillStyle = '#fff'
    g.font = 'bold 48px sans-serif'
    g.fillText(`frame ${t}`, w * 0.62, h - 30)
    t++
  }
  draw()
  window.__shareSourceTimer = setInterval(draw, 33)
  window.__mumbleNeo.share.setDisplaySource(c, { fps: 30, audio: false })
}

// ─── the run ─────────────────────────────────────────────────────────────────

async function main() {
  if (!existsSync(BIN)) {
    console.error(`SKIP: ${BIN} does not exist; run: make netimpair`)
    process.exit(2)
  }
  const h = new Harness({ ...args, voices: [] })
  await h.requireServer()
  const url = new URL(h.url)
  // The server listens on every address (run.sh: 0.0.0.0); the proxies listen
  // on the address the browsers use, so the viewers' origin is the proxy's.
  const target = `127.0.0.1:${url.port || 443}`
  const host = url.hostname
  console.log(`screen sharing over constrained links against ${h.url}: ${SW}x${SH}, modes ${MODES.join(', ')}, latency ${LATENCY}, tiers ${TIERS.map((t) => t.name).join(', ')}`)
  console.log(`  warm-up ${WARMUP} ms, window ${WINDOW} ms${REPORT_ONLY ? ', report only' : ''}`)

  const users = (p) => p.page.evaluate(() => (window.mumbleNeo?.getUsers() ?? []).map((u) => ({ ...u })))
  const sessionOf = async (p, name) => (await users(p)).find((u) => u.name === name)?.session ?? null
  const share = (p) =>
    p.page.evaluate(() => {
      const s = window.__mumbleNeo?.share
      return s ? JSON.parse(JSON.stringify({ local: s.local, outgoing: s.outgoing, viewers: s.viewers, incoming: s.incoming })) : null
    })
  const until = async (f, within = 10000, every = 200) => {
    const deadline = Date.now() + within
    for (;;) {
      const v = await f()
      if (v || Date.now() > deadline) return v
      await sleep(every)
    }
  }
  /** A threshold that fails the run, or only warns with NET_REPORT_ONLY. */
  const assert = (label, ok, detail) => {
    if (REPORT_ONLY && !ok) {
      console.log(`   WARN ${label}${detail ? `  ${detail}` : ''}`)
      return false
    }
    return h.check(label, ok, detail)
  }

  // A, direct; mic refused everywhere so no voice competes with the video.
  const aName = `sharer${RUN}`
  const a = await h.join({ name: aName, micDenied: true })
  await h.connected(a)

  const viewers = []
  for (const tier of TIERS) {
    const proxy = await startProxy(target, host, tier.rate)
    const viaUrl = `https://${proxy.addr}/`
    const p = await h.join({ name: `v${tier.name}${RUN}`, micDenied: true, query: viaUrl })
    const ok = await h.connected(p)
    h.check(`viewer ${tier.name} joins through its proxy (${proxy.addr})`, ok && new URL(p.page.url()).host === proxy.addr, p.page.url())
    viewers.push({ tier, proxy, p })
  }
  for (const v of viewers) {
    await h.statsFlowing(v.p)
    const t = (await v.p.stats())?.transport
    h.check(`viewer ${v.tier.name} is on QUIC (through the shaped UDP path, not the relay)`, t === 'quic', `transport ${t}`)
  }
  await h.seesAll(a, viewers.map((v) => v.p.name))

  await a.page.evaluate(busyScreen, { w: SW, h: SH })

  const results = { started: new Date().toISOString(), url: h.url, screen: `${SW}x${SH}`, latency: LATENCY, warmupMs: WARMUP, windowMs: WINDOW, reportOnly: REPORT_ONLY, modes: [] }
  let aS = null
  let live = false

  for (const mode of MODES) {
    console.log(`\n  ${mode}: A shares ${SW}x${SH}`)
    if (!live) {
      await a.page.locator('[data-share-toggle]').click()
      const panel = a.page.locator('.share-panel')
      await panel.waitFor({ timeout: 5000 })
      await panel.locator('fieldset.share-mode label', { hasText: mode === 'quality' ? 'High quality' : 'Fast' }).click()
      const box = panel.locator('input[type=checkbox]')
      if (await box.count()) await box.uncheck().catch(() => undefined)
      await panel.locator('[data-share-primary]').click()
      live = Boolean(await until(async () => (await share(a))?.local?.phase === 'live', 15000))
      h.check(`A goes live in ${mode}`, live, JSON.stringify((await share(a))?.local))
      if (!live) break
      aS = await sessionOf(viewers[0].p, aName)
      for (const v of viewers) {
        const badge = v.p.page.locator(`.members [data-member-session="${aS}"] .live-badge`)
        await until(async () => (await badge.count()) === 1, 10000)
        await badge.click().catch(() => undefined)
      }
    } else {
      // The mode switch of a live share: the viewers follow the restarted share.
      const before = (await share(a))?.local?.shareId
      await a.page.locator('[data-share-mode]').click()
      const panel = a.page.locator('.share-panel[data-share-panel="live"]')
      await panel.waitFor({ timeout: 5000 })
      await panel.locator('label', { hasText: mode === 'quality' ? 'High quality' : 'Fast' }).click()
      const l = await until(async () => {
        const x = (await share(a))?.local
        return x?.phase === 'live' && x.mode === mode && x.shareId !== before ? x : null
      }, 15000, 100)
      await panel.locator('[data-share-primary]').click().catch(() => undefined)
      h.check(`A switches to ${mode}`, Boolean(l))
      if (!l) break
    }
    // The warm-up starts once each viewer has drawn a frame of this share.
    const firstFrame = await Promise.all(
      viewers.map(async (v) => {
        const t0 = Date.now()
        const f0 = (await share(v.p))?.viewers?.[aS]?.framesRendered ?? 0
        const got = await until(async () => ((await share(v.p))?.viewers?.[aS]?.framesRendered ?? 0) > f0, 30000, 100)
        return got ? Date.now() - t0 : null
      }),
    )
    viewers.forEach((v, i) => console.log(`   viewer ${v.tier.name}: first frame of the ${mode} share after ${firstFrame[i] ?? 'never (30 s)'}${firstFrame[i] != null ? ' ms' : ''}`))
    await sleep(WARMUP)

    // The share's own size: the capture fitted into the server's limits
    // (-max-video-width/-height, 1920x1080 by default), not the capture's.
    const local = (await share(a))?.local
    const shareW = local?.width ?? SW
    const shareH = local?.height ?? SH
    const res = await measure(viewers, a, aS, share)
    res.mode = mode
    res.capture = `${SW}x${SH}`
    res.share = `${shareW}x${shareH}`
    res.viewers.forEach((r, i) => (r.firstFrameMs = firstFrame[i]))
    results.modes.push(res)
    printTable(res)

    for (const r of res.viewers) {
      const tier = TIERS[r.tierIndex]
      const want = minFps(tier, mode)
      assert(`${mode}, ${r.tier}: longest freeze under ${MAX_FREEZE} ms`, r.longestFreezeMs < MAX_FREEZE, `${r.longestFreezeMs} ms (${r.freezes} freezes)`)
      assert(`${mode}, ${r.tier}: at least ${want} fps`, r.fps >= want, `${r.fps.toFixed(1)} fps`)
      if (tier.rate === 0) {
        assert(`${mode}, ${r.tier}: the share's full resolution, ${shareW}x${shareH}`, r.width === shareW && r.height === shareH, `${r.width}x${r.height}`)
      }
    }
  }

  writeFileSync(RESULTS, JSON.stringify(results, null, 2))
  console.log(`\n  results: ${RESULTS}`)
  await h.finish(`every viewer behind a constrained link got a watchable share (${TIERS.map((t) => t.name).join(', ')}).`)
}

/** One measurement window over every viewer (and A's encoder), polled once a second. */
async function measure(viewers, a, aS, share) {
  const snap = async (v) => {
    const s = await share(v.p)
    return { at: Date.now(), dbg: s?.viewers?.[aS] ?? null, inc: s?.incoming?.[aS] ?? null, proxy: v.proxy.stats() }
  }
  const start = await Promise.all(viewers.map(snap))
  const aStart = (await share(a))?.outgoing ?? null
  const t0 = Date.now()
  const per = viewers.map(() => ({ gaps: new Map(), waitingKey: 0, samples: 0, sizes: new Map(), rates: [], fps: [] }))
  let aOut = []
  while (Date.now() - t0 < WINDOW) {
    await sleep(1000)
    const snaps = await Promise.all(viewers.map(snap))
    snaps.forEach((s, i) => {
      const acc = per[i]
      acc.samples++
      if (s.dbg?.waitingKey) acc.waitingKey++
      for (const [end, gap] of s.dbg?.renderGaps ?? []) acc.gaps.set(end, gap)
      if (s.inc) {
        const k = `${s.inc.width}x${s.inc.height}`
        acc.sizes.set(k, (acc.sizes.get(k) ?? 0) + 1)
        acc.rates.push(s.inc.bitrate)
        acc.fps.push(s.inc.fps)
      }
    })
    const o = (await share(a))?.outgoing
    if (o) aOut.push(o)
  }
  const end = await Promise.all(viewers.map(snap))
  const t1 = Date.now()
  const secs = (t1 - t0) / 1000

  const rows = viewers.map((v, i) => {
    const s0 = start[i]
    const s1 = end[i]
    const acc = per[i]
    // Freezes: gaps that ended inside the window (the part inside it), and
    // one still running at its end.
    const freezes = []
    for (const [endAt, gap] of acc.gaps) {
      if (endAt <= t0 || endAt > t1) continue
      const inside = Math.min(gap, endAt - t0)
      if (inside >= FREEZE_MS) freezes.push(inside)
    }
    const lastAt = s1.dbg?.lastRenderAt ?? 0
    // As of when the viewer's debug snapshot was taken (it is published
    // about once a second, so it may be that old when read).
    const ongoing = (s1.dbg?.sampledAt || s1.at) - Math.max(lastAt, t0)
    if (ongoing >= FREEZE_MS) freezes.push(ongoing)
    const frames = (s1.dbg?.framesRendered ?? 0) - (s0.dbg?.framesRendered ?? 0)
    const bytes = (s1.dbg?.bytesReceived ?? 0) - (s0.dbg?.bytesReceived ?? 0)
    const size = [...acc.sizes.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? '0x0'
    const [w, hgt] = size.split('x').map(Number)
    const pd = (k) => (s1.proxy?.Down?.[k] ?? 0) - (s0.proxy?.Down?.[k] ?? 0)
    return {
      tier: v.tier.name,
      tierIndex: v.tier.i,
      downBitsPerSec: v.tier.rate,
      fps: frames / secs,
      frames,
      freezes: freezes.length,
      longestFreezeMs: Math.round(Math.max(0, ...freezes)),
      freezeMs: Math.round(freezes.reduce((x, y) => x + y, 0)),
      streamsLost: (s1.dbg?.streamsLost ?? 0) - (s0.dbg?.streamsLost ?? 0),
      streams: (s1.dbg?.streams ?? 0) - (s0.dbg?.streams ?? 0),
      keyframes: (s1.inc?.keyframes ?? 0) - (s0.inc?.keyframes ?? 0),
      waitingKeySec: acc.waitingKey,
      videoKbps: (bytes * 8) / secs / 1000,
      width: w,
      height: hgt,
      sizes: Object.fromEntries(acc.sizes),
      decoderErrors: (s1.dbg?.decoderErrors ?? 0) - (s0.dbg?.decoderErrors ?? 0),
      dropped: (s1.inc?.dropped ?? 0) - (s0.inc?.dropped ?? 0),
      lateDrops: (s1.dbg?.lateDrops ?? 0) - (s0.dbg?.lateDrops ?? 0),
      proxy: {
        downKbps: (pd('bytes') * 8) / secs / 1000,
        tailDropped: pd('tailDropped'),
        passed: pd('passed'),
        maxQueueDelayMs: Math.round((s1.proxy?.Down?.maxQueueDelayNs ?? 0) / 1e6),
      },
      gapsMs: [...acc.gaps.entries()].filter(([e]) => e > t0 && e <= t1).map(([, g]) => g),
    }
  })
  const avg = (xs) => (xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : 0)
  const aEnd = aOut.at(-1) ?? null
  const sharer = aEnd
    ? {
        width: aEnd.width,
        height: aEnd.height,
        fps: avg(aOut.map((o) => o.fps)),
        kbps: avg(aOut.map((o) => o.bitrate)) / 1000,
        targetKbps: aEnd.targetBitrate / 1000,
        keyframes: aEnd.keyframes - (aStart?.keyframes ?? 0),
        dropped: aEnd.dropped - (aStart?.dropped ?? 0),
        superseded: aEnd.superseded - (aStart?.superseded ?? 0),
        bytesPerFrame: avg(aOut.map((o) => o.bytesPerFrame)),
      }
    : null
  return { windowSec: secs, sharer, viewers: rows }
}

function printTable(res) {
  const s = res.sharer
  if (s) {
    console.log(`\n   sharer: ${s.width}x${s.height}, ${s.fps.toFixed(1)} fps, ${s.kbps.toFixed(0)} kbit/s (target ${s.targetKbps.toFixed(0)}), ${s.bytesPerFrame.toFixed(0)} B/frame, ${s.keyframes} keyframes, ${s.dropped} dropped, ${s.superseded} GOPs superseded in ${res.windowSec.toFixed(1)} s`)
  }
  const head = ['tier', 'fps', 'freezes', 'longest ms', 'frozen ms', 'resets', 'keyframes', 'wait key s', 'video kbit/s', 'link kbit/s', 'tail drops', 'max queue ms', 'resolution']
  const rows = res.viewers.map((r) => [
    r.tier,
    r.fps.toFixed(1),
    String(r.freezes),
    String(r.longestFreezeMs),
    String(r.freezeMs),
    String(r.streamsLost),
    String(r.keyframes),
    String(r.waitingKeySec),
    r.videoKbps.toFixed(0),
    r.downBitsPerSec ? r.proxy.downKbps.toFixed(0) : '-',
    r.downBitsPerSec ? String(r.proxy.tailDropped) : '-',
    r.downBitsPerSec ? String(r.proxy.maxQueueDelayMs) : '-',
    `${r.width}x${r.height}`,
  ])
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)))
  const line = (cells) => '   ' + cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ')
  console.log(`\n   ${res.mode} mode, ${res.capture} captured, shared at ${res.share}, ${res.windowSec.toFixed(1)} s window:`)
  console.log(line(head))
  console.log('   ' + widths.map((w) => '-'.repeat(w)).join('  '))
  for (const r of rows) console.log(line(r))
  console.log('')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
