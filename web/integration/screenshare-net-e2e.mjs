/**
 * Screen sharing over constrained links: what each viewer actually sees when
 * one person shares a big, busy screen and the viewers sit behind links of
 * different speeds, and whether the share follows a link whose speed
 * changes while it runs.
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
 * Phases (NET_MODES, in order; default "fast,quality,change,uplink"):
 *
 *   fast, quality  Fixed links, one viewer per NET_TIERS rate. Per viewer,
 *       over NET_WINDOW ms after NET_WARMUP ms: frames drawn per second,
 *       freezes (gaps of 1 s or more between drawn frames), the longest one,
 *       GOP streams lost (resets), keyframes received, seconds spent waiting
 *       for a keyframe, the received video bitrate, the decoded resolution,
 *       and the proxy's own counters (bytes through, tail drops, the longest
 *       queue wait). Assertions: every viewer's longest freeze is under
 *       NET_MAX_FREEZE_MS (2000); every viewer draws at least its tier's
 *       minimum fps; the unlimited viewer decodes the full resolution.
 *
 *   change  Is the adaptation real time? A shares in fast mode; one viewer's
 *       downlink follows NET_CHANGE_SCHEDULE (default 20M for 15 s, 2M for
 *       20 s, 600k for 20 s, 20M for 40 s: the 30 s recovery budget plus
 *       time to measure fps once back), changed on the running proxy
 *       through its stdin control channel; a second viewer on an unlimited
 *       link is the control. The schedule starts once both decode the full
 *       size. Sampled every NET_SAMPLE_MS (250; the viewer's debug snapshot
 *       itself is refreshed about once a second, and carries the time of its
 *       last layer switch): the decoded layer, fps, kbit/s, layer switches
 *       and freezes. Assertions, per step: after a drop the viewer is on a
 *       layer that fits within NET_SETTLE_MS (6000: the server steps down
 *       once its queue for the viewer waits 400 ms, which at 2M, a 25%
 *       overload, takes 3.6-4.9 s with the switch; 600k: 2-3 s); after a
 *       rise back at the full resolution within NET_RECOVER_MS (30000: the
 *       server probes upwards and backs off after each failed probe, and the
 *       schedule provokes some at 2M and 600k, so it typically waits 20 s
 *       before trying again; the next rung follows once the first held 10 s;
 *       measured 13-25 s), and each step ends on its layer (the share's full
 *       size at 6M and above, the 1280x720 layer or lower from 1.2M, the
 *       640x360 transcoded rung below; NET_CHANGE_EXPECT overrides, heights
 *       per step); fps after settling meets the tier minimum for the step's
 *       rate; no freeze in the whole schedule reaches NET_CHANGE_MAX_FREEZE_MS
 *       (2500); the control stays at full resolution with no freeze of
 *       NET_CONTROL_MAX_FREEZE_MS (1000) or more.
 *
 *   uplink  The sharer's own link changes: a second sharer (S) joins through
 *       a proxy whose UP rate follows NET_UPLINK_SCHEDULE (default 10M for
 *       15 s, 1.5M for 25 s, 10M for 35 s: the low step carries the small
 *       layer, about 1.1 Mbit/s of this screen, but not both); the two
 *       viewers above (both unlimited now) watch S. Assertions: after the
 *       drop S pauses its top layer and the viewers decode 1280x720 or lower
 *       within NET_UPLINK_PAUSE_MS (15000: the sender notices after 2-3 s of
 *       backlog, then pauses at once or after stepping the top layer down);
 *       after the recovery the top layer runs again and the viewers are back
 *       at the full resolution within NET_UPLINK_RECOVER_MS (30000: the
 *       probe waits 8 s from the pause, then the server's calm period); each
 *       step ends in that state; no viewer freeze reaches
 *       NET_UPLINK_MAX_FREEZE_MS (3500: until the sender notices, the top
 *       layer arrives at a few fps; measured 2.1-3.0 s, 3.5-4.9 s before the
 *       sender paused at once on a severe backlog). NET_UPLINK_REPORT_ONLY=1
 *       reports this phase without failing on it.
 *
 * Both schedule phases print a timeline (one row a second: time, link,
 * layer, fps, kbit/s per viewer) and put every sample in the JSON results.
 * A readable table goes to stdout and the whole result as JSON to
 * NET_RESULTS (default: a temp file, printed). NET_REPORT_ONLY=1 turns every
 * threshold into a warning.
 *
 * Knobs (environment):
 *   NET_TIERS        downlinks, comma separated (default
 *                    "unlimited,6M,2M,800k,400k"; k/M suffixes, 0 = unlimited)
 *   NET_MIN_FPS      minimum fps per tier, same order (default by rate: 20 at
 *                    6M and above or unlimited, 10 at 2M, 5 below; in quality
 *                    mode, which sends at most 5 fps: 4, 3 and 2)
 *   NET_MODES        phases, in order (default "fast,quality,change,uplink")
 *   NET_LATENCY      one-way latency on every viewer's link (default 30ms)
 *   NET_JITTER, NET_LOSS, NET_QUEUE (default 250ms), NET_UP (viewer uplink,
 *                    default unlimited), NET_SHAPE_TCP=1
 *   NET_WARMUP       ms after the share reaches a viewer before measuring (5000)
 *   NET_WINDOW       ms measured in a fixed phase (30000)
 *   NET_SCREEN       the shared screen's size (default 2560x1440)
 *   NET_MAX_FREEZE_MS  the fixed phases' freeze bound (2000)
 *   NET_CHANGE_SCHEDULE  rate:seconds steps (default "20M:15,2M:20,600k:20,20M:40")
 *   NET_CHANGE_EXPECT    the layer height each step must end on, comma separated
 *   NET_UPLINK_SCHEDULE  rate:seconds steps of S's uplink (default "10M:15,1.5M:25,10M:35")
 *   NET_SAMPLE_MS, NET_SETTLE_MS, NET_RECOVER_MS, NET_CHANGE_MAX_FREEZE_MS,
 *   NET_CONTROL_MAX_FREEZE_MS, NET_UPLINK_PAUSE_MS, NET_UPLINK_RECOVER_MS,
 *   NET_UPLINK_MAX_FREEZE_MS,
 *   NET_UPLINK_REPORT_ONLY   (above)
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
const PHASES = ['fast', 'quality', 'change', 'uplink']
const MODES = (env.NET_MODES ?? PHASES.join(',')).split(',').map((s) => s.trim()).filter(Boolean)
const [SW, SH] = (env.NET_SCREEN ?? '2560x1440').split('x').map(Number)
const LATENCY = env.NET_LATENCY ?? '30ms'
const BIN = env.NETIMPAIR || resolve(here, '../../server/bin/netimpair')
const RESULTS = env.NET_RESULTS || join(mkdtempSync(join(tmpdir(), 'mumble-neo-screenshare-net-')), 'results.json')

const SAMPLE_MS = Number(env.NET_SAMPLE_MS ?? 250)
const SETTLE_MS = Number(env.NET_SETTLE_MS ?? 6000)
const RECOVER_MS = Number(env.NET_RECOVER_MS ?? 30000)
const CHANGE_MAX_FREEZE = Number(env.NET_CHANGE_MAX_FREEZE_MS ?? 2500)
const CONTROL_MAX_FREEZE = Number(env.NET_CONTROL_MAX_FREEZE_MS ?? 1000)
const UPLINK_PAUSE_MS = Number(env.NET_UPLINK_PAUSE_MS ?? 15000)
const UPLINK_RECOVER_MS = Number(env.NET_UPLINK_RECOVER_MS ?? 30000)
const UPLINK_MAX_FREEZE = Number(env.NET_UPLINK_MAX_FREEZE_MS ?? 3500)
const UPLINK_REPORT_ONLY = env.NET_UPLINK_REPORT_ONLY === '1'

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
/** "20M:15,2M:20" -> [{ rate, name, ms }]. */
function parseSchedule(s) {
  return s.split(',').map((x) => {
    const [r, sec] = x.split(':')
    const rate = parseRate(r)
    if (!(Number(sec) > 0)) throw new Error(`bad schedule step ${x} (want rate:seconds)`)
    return { rate, name: rateName(rate), ms: Number(sec) * 1000 }
  })
}
const CHANGE = parseSchedule(env.NET_CHANGE_SCHEDULE ?? '20M:15,2M:20,600k:20,20M:40')
const CHANGE_EXPECT = env.NET_CHANGE_EXPECT ? env.NET_CHANGE_EXPECT.split(',').map(Number) : null
const UPLINK = parseSchedule(env.NET_UPLINK_SCHEDULE ?? '10M:15,1.5M:25,10M:35')
/** A rate as a number to compare, unlimited the fastest. */
const speed = (bps) => (bps <= 0 ? Infinity : bps)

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

/**
 * Start one netimpair in front of target, listening on host; resolves
 * { addr, stats(), set(cmd), close() }. set writes a control command
 * ("down 600000", "up 1M") to its stdin and resolves with its answer.
 */
function startProxy(target, host, { down = 0, up } = {}) {
  const flags = ['-target', target, '-listen', `${host}:0`, '-latency', LATENCY, '-down', String(down), '-stats', '500ms']
  if (env.NET_JITTER) flags.push('-jitter', env.NET_JITTER)
  if (env.NET_LOSS) flags.push('-loss', env.NET_LOSS)
  if (env.NET_QUEUE) flags.push('-queue', env.NET_QUEUE)
  if (up !== undefined) flags.push('-up', String(up))
  else if (env.NET_UP) flags.push('-up', String(parseRate(env.NET_UP)))
  if (env.NET_SHAPE_TCP === '1') flags.push('-shape-tcp')
  const child = spawn(BIN, flags, { stdio: ['pipe', 'pipe', 'pipe'] })
  procs.push(child)
  let last = null
  let stderr = ''
  const answers = []
  child.stderr.on('data', (d) => (stderr += d))
  const set = (cmd) =>
    new Promise((ok, fail) => {
      answers.push({ ok, fail })
      child.stdin.write(`${cmd}\n`)
    }).then((answer) => {
      if (!answer.startsWith('ok')) throw new Error(`netimpair ${cmd}: ${answer}`)
      return answer
    })
  return new Promise((ok, fail) => {
    const lines = createInterface({ input: child.stdout })
    lines.on('line', (line) => {
      if (line.startsWith('listening ')) {
        ok({ addr: line.slice('listening '.length).trim(), stats: () => last, describe: () => stderr.trim(), set, close: () => child.kill() })
      } else if (line.startsWith('{')) last = JSON.parse(line)
      else if (line.startsWith('ok') || line.startsWith('error')) answers.shift()?.ok(line)
    })
    child.on('exit', (code) => {
      for (const a of answers.splice(0)) a.fail(new Error(`netimpair exited (${code})`))
      fail(new Error(`netimpair exited (${code}): ${stderr}`))
    })
    setTimeout(() => fail(new Error(`netimpair did not start: ${stderr}`)), 10000)
  })
}

// ─── the shared screen ───────────────────────────────────────────────────────

/** Runs in the sharer's page: a 2560x1440 canvas that changes everywhere, every frame. */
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

// ─── page helpers ────────────────────────────────────────────────────────────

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
/**
 * The transport p's stats report, once they report one. (Not
 * h.statsFlowing: that waits for voice datagrams both ways, and with the
 * microphone refused and nobody talking a lone viewer has none.)
 */
const transportOf = (p) =>
  p.page
    .waitForFunction(() => window.__mumbleNeo?.stats?.transport ?? null, null, { timeout: 15000 })
    .then((v) => v.jsonValue())
    .catch(() => null)
const modeLabel = (mode) => (mode === 'quality' ? 'High quality' : 'Fast')

/** Open the share panel, pick mode, start; true once live. */
async function goLive(p, mode) {
  await p.page.locator('[data-share-toggle]').click()
  const panel = p.page.locator('.share-panel')
  await panel.waitFor({ timeout: 5000 })
  await panel.locator('fieldset.share-mode label', { hasText: modeLabel(mode) }).click()
  const box = panel.locator('input[type=checkbox]')
  if (await box.count()) await box.uncheck().catch(() => undefined)
  await panel.locator('[data-share-primary]').click()
  return Boolean(await until(async () => (await share(p))?.local?.phase === 'live', 15000))
}

/** Stop p's share (the Share button toggles); true once idle. */
async function stopShare(p) {
  if ((await share(p))?.local?.phase !== 'live') return true
  await p.page.locator('[data-share-toggle]').click()
  return Boolean(await until(async () => (await share(p))?.local?.phase === 'idle', 5000))
}

/** Click the sharer's live badge in v's member list: v watches. */
async function watch(v, sharerSession) {
  const badge = v.page.locator(`.members [data-member-session="${sharerSession}"] .live-badge`)
  await until(async () => (await badge.count()) === 1, 10000)
  await badge.click().catch(() => undefined)
}

/** ms until v draws a frame of the sharer's share, or null after 30 s. */
async function firstFrame(v, sharerSession) {
  const t0 = Date.now()
  const f0 = (await share(v))?.viewers?.[sharerSession]?.framesRendered ?? 0
  const got = await until(async () => ((await share(v))?.viewers?.[sharerSession]?.framesRendered ?? 0) > f0, 30000, 100)
  return got ? Date.now() - t0 : null
}

// ─── the run ─────────────────────────────────────────────────────────────────

async function main() {
  if (!existsSync(BIN)) {
    console.error(`SKIP: ${BIN} does not exist; run: make netimpair`)
    process.exit(2)
  }
  const unknown = MODES.filter((m) => !PHASES.includes(m))
  if (unknown.length) throw new Error(`NET_MODES: unknown phase(s) ${unknown.join(', ')} (want ${PHASES.join(', ')})`)
  const h = new Harness({ ...args, voices: [] })
  await h.requireServer()
  const url = new URL(h.url)
  // The server listens on every address (run.sh: 0.0.0.0); the proxies listen
  // on the address the browsers use, so the viewers' origin is the proxy's.
  const target = `127.0.0.1:${url.port || 443}`
  const host = url.hostname
  const fixed = MODES.filter((m) => m === 'fast' || m === 'quality')
  console.log(`screen sharing over constrained links against ${h.url}: ${SW}x${SH}, phases ${MODES.join(', ')}, latency ${LATENCY}${fixed.length ? `, tiers ${TIERS.map((t) => t.name).join(', ')}` : ''}`)
  console.log(`  warm-up ${WARMUP} ms, window ${WINDOW} ms${REPORT_ONLY ? ', report only' : ''}`)

  /** A threshold that fails the run, or only warns with NET_REPORT_ONLY (or soft). */
  const assert = (label, ok, detail, soft = false) => {
    if ((REPORT_ONLY || soft) && !ok) {
      console.log(`   WARN ${label}${detail ? `  ${detail}` : ''}`)
      return false
    }
    return h.check(label, ok, detail)
  }

  // A, direct; mic refused everywhere so no voice competes with the video.
  const aName = `sharer${RUN}`
  const a = await h.join({ name: aName, micDenied: true })
  await h.connected(a)

  const results = { started: new Date().toISOString(), url: h.url, screen: `${SW}x${SH}`, latency: LATENCY, warmupMs: WARMUP, windowMs: WINDOW, reportOnly: REPORT_ONLY, modes: [] }
  const ctx = { h, a, aName, target, host, assert, results, viewers: null }
  // A's screen starts animating once its viewers are in, just before it goes
  // live (as before the change and uplink phases): with it drawing 2560x1440
  // at 30 fps through every viewer's join, high quality's layer 0 paused for
  // good in 2 of 5 runs (viewers on 720p), 0 of 4 started this way.
  let screen = false
  ctx.busyScreen = async () => {
    if (!screen) await a.page.evaluate(busyScreen, { w: SW, h: SH })
    screen = true
  }

  /** A viewer through its own proxy, joined and checked to be on QUIC. */
  ctx.addViewer = async (name, link) => {
    const proxy = await startProxy(target, host, link)
    const p = await h.join({ name, micDenied: true, query: `https://${proxy.addr}/` })
    const ok = await h.connected(p)
    h.check(`${name} joins through its proxy (${proxy.addr})`, ok && new URL(p.page.url()).host === proxy.addr, p.page.url())
    const t = await transportOf(p)
    h.check(`${name} is on QUIC (through the shaped UDP path, not the relay)`, t === 'quic', `transport ${t}`)
    return { proxy, p, name }
  }

  if (fixed.length) await runFixed(ctx, fixed)
  if (MODES.includes('change')) await runChange(ctx)
  if (MODES.includes('uplink')) await runUplink(ctx)

  writeFileSync(RESULTS, JSON.stringify(results, null, 2))
  console.log(`\n  results: ${RESULTS}`)
  await h.finish(`screen sharing held up over constrained and changing links (${MODES.join(', ')}).`)
}

/** The fixed-link phases: one viewer per tier, measured in each share mode. */
async function runFixed(ctx, modes) {
  const { h, a, aName, target, host, assert, results } = ctx
  const viewers = []
  for (const tier of TIERS) {
    const proxy = await startProxy(target, host, { down: tier.rate })
    const viaUrl = `https://${proxy.addr}/`
    const p = await h.join({ name: `v${tier.name}${RUN}`, micDenied: true, query: viaUrl })
    const ok = await h.connected(p)
    h.check(`viewer ${tier.name} joins through its proxy (${proxy.addr})`, ok && new URL(p.page.url()).host === proxy.addr, p.page.url())
    viewers.push({ tier, proxy, p })
  }
  for (const v of viewers) {
    const t = await transportOf(v.p)
    h.check(`viewer ${v.tier.name} is on QUIC (through the shaped UDP path, not the relay)`, t === 'quic', `transport ${t}`)
  }
  await h.seesAll(a, viewers.map((v) => v.p.name))

  let aS = null
  let live = false

  for (const mode of modes) {
    console.log(`\n  ${mode}: A shares ${SW}x${SH}`)
    if (!live) {
      await ctx.busyScreen()
      live = await goLive(a, mode)
      h.check(`A goes live in ${mode}`, live, JSON.stringify((await share(a))?.local))
      if (!live) break
      aS = await sessionOf(viewers[0].p, aName)
      for (const v of viewers) await watch(v.p, aS)
    } else {
      // The mode switch of a live share: the viewers follow the restarted share.
      const before = (await share(a))?.local?.shareId
      await a.page.locator('[data-share-mode]').click()
      const panel = a.page.locator('.share-panel[data-share-panel="live"]')
      await panel.waitFor({ timeout: 5000 })
      await panel.locator('label', { hasText: modeLabel(mode) }).click()
      const l = await until(async () => {
        const x = (await share(a))?.local
        return x?.phase === 'live' && x.mode === mode && x.shareId !== before ? x : null
      }, 15000, 100)
      await panel.locator('[data-share-primary]').click().catch(() => undefined)
      h.check(`A switches to ${mode}`, Boolean(l))
      if (!l) break
    }
    // The warm-up starts once each viewer has drawn a frame of this share.
    const first = await Promise.all(viewers.map((v) => firstFrame(v.p, aS)))
    viewers.forEach((v, i) => console.log(`   viewer ${v.tier.name}: first frame of the ${mode} share after ${first[i] ?? 'never (30 s)'}${first[i] != null ? ' ms' : ''}`))
    await sleep(WARMUP)

    // The share's own size: the capture fitted into the server's limits
    // (-max-video-width/-height, 1920x1080 by default), not the capture's.
    const local = (await share(a))?.local
    const shareW = local?.width ?? SW
    const shareH = local?.height ?? SH
    const res = await measure(viewers, a, aS)
    res.mode = mode
    res.capture = `${SW}x${SH}`
    res.share = `${shareW}x${shareH}`
    res.viewers.forEach((r, i) => (r.firstFrameMs = first[i]))
    results.modes.push(res)
    printTable(res)

    for (const r of res.viewers) {
      const tier = TIERS[r.tierIndex]
      const want = minFps(tier, mode)
      assert(`${mode}, ${r.tier}: longest freeze under ${MAX_FREEZE} ms`, r.longestFreezeMs < MAX_FREEZE, `${r.longestFreezeMs} ms (${r.freezes} freezes)`)
      assert(`${mode}, ${r.tier}: at least ${want} fps`, r.fps >= want, `${r.fps.toFixed(1)} fps`)
      if (tier.rate === 0) {
        // Why the top layer may be missing: its encoder not keeping up (cpu) or the cap.
        const top = res.sharer?.layers?.[0]
        const why = top ? `; sharer's ${top.size} layer ${top.fps.toFixed(1)} fps, ${top.queueDrops} encoder-busy drops (cpu), ${top.bucketSkips} over the cap` : ''
        assert(`${mode}, ${r.tier}: the share's full resolution, ${shareW}x${shareH}`, r.width === shareW && r.height === shareH, `${r.width}x${r.height}${why}`)
      }
    }
  }

  // The schedule phases bring their own two viewers; these five only load
  // the machine (each decodes the share) from here on.
  await stopShare(a)
  for (const v of viewers) {
    await v.p.close().catch(() => undefined)
    v.proxy.close()
  }
}

/** The schedule phases' viewers, joined once: a control (unlimited) and the mover. */
async function netViewers(ctx, moverDown) {
  if (!ctx.viewers) {
    const control = await ctx.addViewer(`ctl${RUN}`, { down: 0 })
    const mover = await ctx.addViewer(`mov${RUN}`, { down: moverDown })
    ctx.viewers = { control, mover }
  } else {
    await ctx.viewers.mover.proxy.set(`down ${moverDown}`)
  }
  return ctx.viewers
}

/** The change phase: one viewer's downlink follows CHANGE while A shares. */
async function runChange(ctx) {
  const { h, a, aName, assert, results } = ctx
  console.log(`\n  change: a viewer's downlink follows ${CHANGE.map((s) => `${s.name} ${s.ms / 1000} s`).join(' -> ')}; an unlimited viewer alongside as the control`)
  const { control, mover } = await netViewers(ctx, CHANGE[0].rate)
  await h.seesAll(a, [control.name, mover.name])
  await ctx.busyScreen()
  const live = await goLive(a, 'fast')
  h.check('change: A goes live in fast', live, JSON.stringify((await share(a))?.local))
  if (!live) return
  const aS = await sessionOf(mover.p, aName)
  const viewers = [mover, control]
  for (const v of viewers) await watch(v.p, aS)
  const first = await Promise.all(viewers.map((v) => firstFrame(v.p, aS)))
  viewers.forEach((v, i) => console.log(`   ${v.name}: first frame after ${first[i] ?? 'never (30 s)'}${first[i] != null ? ' ms' : ''}`))
  h.check('change: both viewers draw the share', first.every((f) => f != null))
  await sleep(WARMUP)

  const local = (await share(a))?.local
  const full = { w: local?.width ?? 0, h: local?.height ?? 0 }
  await onFullSize(viewers, aS, full)
  const run = await runSchedule({ steps: CHANGE, apply: (s) => mover.proxy.set(`down ${s.rate}`), viewers, sharer: a, sS: aS })
  const wantOf = (s, i) => (CHANGE_EXPECT && Number.isFinite(CHANGE_EXPECT[i]) ? CHANGE_EXPECT[i] : s.rate === 0 || s.rate >= 6e6 ? full.h : s.rate >= 1.2e6 ? Math.min(720, full.h) : Math.min(360, full.h))
  const budgetOf = (s, i) => (i === 0 ? s.ms : speed(s.rate) < speed(CHANGE[i - 1].rate) ? SETTLE_MS : RECOVER_MS)
  const steps = analyseSteps(run, 0, CHANGE, full, wantOf, budgetOf)
  const freeze = freezes(run, 0)
  const ctlFreeze = freezes(run, 1)
  const ctlSizes = sizesOf(run, 1)
  printTimeline('change', run, CHANGE, ['mover', 'control'])
  printSteps('mover', steps)

  results.change = { schedule: CHANGE, share: `${full.w}x${full.h}`, sampleMs: SAMPLE_MS, applied: run.applied, steps, freezes: freeze, control: { freezes: ctlFreeze, sizes: ctlSizes }, samples: run.samples }

  steps.forEach((r, i) => {
    const s = CHANGE[i]
    const what = r.wantH >= full.h ? `the full ${full.w}x${full.h}` : `${r.wantH}p or lower`
    if (i > 0) assert(`change, ${CHANGE[i - 1].name} -> ${s.name}: on ${what} within ${r.budgetMs} ms`, r.reachedMs != null && r.reachedMs <= r.budgetMs, r.reachedMs != null ? `after ${r.reachedMs} ms` : `never (${r.endSize} at the end)`)
    assert(`change, ${s.name}: ends on ${what}`, r.endOk, `ends on ${r.endSize}`)
    const want = minFps({ i: -1, rate: s.rate }, 'fast')
    assert(`change, ${s.name}: at least ${want} fps once settled`, r.fps != null && r.fps >= want, r.fps != null ? `${r.fps.toFixed(1)} fps over ${(r.fpsWindowMs / 1000).toFixed(1)} s` : 'no settled window')
  })
  assert(`change: no freeze of ${CHANGE_MAX_FREEZE} ms or more over the whole schedule`, freeze.longestMs < CHANGE_MAX_FREEZE, `longest ${freeze.longestMs} ms, ${freeze.count} of ${FREEZE_MS} ms or more`)
  assert(`change, control: the full ${full.w}x${full.h} throughout`, Object.keys(ctlSizes).length === 1 && ctlSizes[`${full.w}x${full.h}`] > 0, JSON.stringify(ctlSizes))
  assert(`change, control: no freeze of ${CONTROL_MAX_FREEZE} ms or more`, ctlFreeze.longestMs < CONTROL_MAX_FREEZE, `longest ${ctlFreeze.longestMs} ms`)
  await stopShare(a)
}

/** The uplink phase: a sharer whose own uplink follows UPLINK. */
async function runUplink(ctx) {
  const { h, a, target, host, results } = ctx
  const assert = (label, ok, detail) => ctx.assert(label, ok, detail, UPLINK_REPORT_ONLY)
  console.log(`\n  uplink: S's uplink follows ${UPLINK.map((s) => `${s.name} ${s.ms / 1000} s`).join(' -> ')}; two unlimited viewers watch${UPLINK_REPORT_ONLY ? ' (report only)' : ''}`)
  await stopShare(a)
  // A's busy canvas only costs CPU from here on.
  await a.page.evaluate(() => clearInterval(window.__shareSourceTimer)).catch(() => undefined)
  const { control, mover } = await netViewers(ctx, 0)
  const sName = `upsharer${RUN}`
  const sProxy = await startProxy(target, host, { down: 0, up: UPLINK[0].rate })
  const s = await h.join({ name: sName, micDenied: true, query: `https://${sProxy.addr}/` })
  await h.connected(s)
  const t = await transportOf(s)
  h.check(`uplink: S is on QUIC through its proxy (${sProxy.addr})`, t === 'quic', `transport ${t}`)
  await s.page.evaluate(busyScreen, { w: SW, h: SH })
  const live = await goLive(s, 'fast')
  h.check('uplink: S goes live in fast', live, JSON.stringify((await share(s))?.local))
  if (!live) return
  const sS = await sessionOf(control.p, sName)
  const viewers = [mover, control]
  for (const v of viewers) await watch(v.p, sS)
  const first = await Promise.all(viewers.map((v) => firstFrame(v.p, sS)))
  h.check("uplink: both viewers draw S's share", first.every((f) => f != null))
  await sleep(WARMUP)

  const local = (await share(s))?.local
  const full = { w: local?.width ?? 0, h: local?.height ?? 0 }
  await onFullSize(viewers, sS, full)
  const run = await runSchedule({ steps: UPLINK, apply: (st) => sProxy.set(`up ${st.rate}`), viewers, sharer: s, sS })
  // The top layer is expected to run at 6M and above, paused below.
  const topRuns = (st) => st.rate === 0 || st.rate >= 6e6
  const wantOf = (st) => (topRuns(st) ? full.h : Math.min(720, full.h))
  const budgetOf = (st, i) => (i === 0 ? st.ms : speed(st.rate) < speed(UPLINK[i - 1].rate) ? UPLINK_PAUSE_MS : UPLINK_RECOVER_MS)
  const per = viewers.map((_, k) => analyseSteps(run, k, UPLINK, full, wantOf, budgetOf))
  const fr = viewers.map((_, k) => freezes(run, k))
  const pause = UPLINK.map((st, i) => {
    const start = run.starts[i]
    const ss = run.samples.filter((x) => x.step === i && x.sharer)
    const hit = ss.find((x) => x.sharer.topPaused === !topRuns(st))
    return { rate: st.name, wantPaused: !topRuns(st), reachedMs: hit ? hit.t - start : null, endPaused: ss.at(-1)?.sharer.topPaused ?? null, budgetMs: budgetOf(st, i) }
  })
  printTimeline('uplink', run, UPLINK, ['mover', 'control'])
  per.forEach((steps, k) => printSteps(viewers[k].name, steps))
  console.log(`   S's top layer: ${pause.map((p) => `${p.rate}: ${p.wantPaused ? 'paused' : 'running'} after ${p.reachedMs ?? 'never'}${p.reachedMs != null ? ' ms' : ''}`).join(', ')}`)
  results.uplink = { schedule: UPLINK, share: `${full.w}x${full.h}`, reportOnly: UPLINK_REPORT_ONLY, applied: run.applied, topLayer: pause, viewers: viewers.map((v, k) => ({ name: v.name, steps: per[k], freezes: fr[k] })), samples: run.samples }

  UPLINK.forEach((st, i) => {
    if (i === 0) return
    const p = pause[i]
    const was = UPLINK[i - 1].name
    assert(`uplink, ${was} -> ${st.name}: S's top layer ${p.wantPaused ? 'pauses' : 'runs again'} within ${p.budgetMs} ms`, p.reachedMs != null && p.reachedMs <= p.budgetMs, p.reachedMs != null ? `after ${p.reachedMs} ms` : 'never')
    assert(`uplink, ${st.name}: S's top layer ends ${p.wantPaused ? 'paused' : 'running'}`, p.endPaused === p.wantPaused, `${p.endPaused ? 'paused' : 'running'} at the end`)
    per.forEach((steps, k) => {
      const r = steps[i]
      const what = r.wantH >= full.h ? `the full ${full.w}x${full.h}` : `${r.wantH}p or lower`
      assert(`uplink, ${was} -> ${st.name}: ${viewers[k].name} on ${what} within ${r.budgetMs} ms`, r.reachedMs != null && r.reachedMs <= r.budgetMs, r.reachedMs != null ? `after ${r.reachedMs} ms` : `never (${r.endSize} at the end)`)
      assert(`uplink, ${st.name}: ${viewers[k].name} ends on ${what}`, r.endOk, `ends on ${r.endSize}`)
    })
  })
  fr.forEach((f, k) => assert(`uplink, ${viewers[k].name}: no freeze of ${UPLINK_MAX_FREEZE} ms or more`, f.longestMs < UPLINK_MAX_FREEZE, `longest ${f.longestMs} ms, ${f.count} of ${FREEZE_MS} ms or more`))
  await stopShare(s)
  await s.close().catch(() => undefined)
  sProxy.close()
}

// ─── schedules ───────────────────────────────────────────────────────────────

/**
 * Wait (at most 20 s) until every viewer decodes the share's full size: a
 * viewer starts on the small layer and steps up after the server's calm
 * period, and the schedule starts from a settled share.
 */
async function onFullSize(viewers, sS, full) {
  const t0 = Date.now()
  const ok = await until(async () => {
    const all = await Promise.all(viewers.map((v) => share(v.p)))
    return all.every((s) => s?.viewers?.[sS]?.layerHeight === full.h)
  }, 20000, 250)
  console.log(`   ${ok ? 'every viewer on' : 'not every viewer reached'} the full ${full.w}x${full.h} ${ok ? 'after' : 'in'} ${Date.now() - t0} ms more; the schedule starts`)
}

/**
 * Run a link schedule: apply(step) at each step's start (step 0 is already
 * in force), and sample every viewer (and the sharer's encoder) every
 * SAMPLE_MS. Times are ms since the schedule started.
 */
async function runSchedule({ steps, apply, viewers, sharer, sS }) {
  const starts = []
  let total = 0
  for (const s of steps) {
    starts.push(total)
    total += s.ms
  }
  const t0 = Date.now()
  const applied = steps.map(() => null)
  applied[0] = 0
  const timers = steps.map((s, j) =>
    j === 0
      ? null
      : setTimeout(() => {
          apply(s)
            .then(() => (applied[j] = Date.now() - t0))
            .catch((e) => console.log(`   apply ${s.name}: ${e.message}`))
        }, starts[j]),
  )
  const pick = (s) => {
    const d = s?.viewers?.[sS]
    const inc = s?.incoming?.[sS]
    if (!d) return null
    return {
      at: d.sampledAt,
      layer: d.layer,
      lw: d.layerWidth,
      lh: d.layerHeight,
      frames: d.framesRendered,
      bytes: d.bytesReceived,
      switches: d.layerSwitches,
      since: d.layerSince ?? 0,
      lost: d.streamsLost,
      waitingKey: d.waitingKey,
      last: d.lastRenderAt,
      fps: inc?.fps ?? 0,
      kbps: Math.round((inc?.bitrate ?? 0) / 1000),
    }
  }
  const samples = []
  const gaps = viewers.map(() => new Map())
  for (let n = 0; ; n++) {
    const due = t0 + n * SAMPLE_MS
    if (due - t0 >= total) break
    await sleep(Math.max(0, due - Date.now()))
    const t = Date.now() - t0
    let step = steps.length - 1
    while (step > 0 && t < starts[step]) step--
    const [snaps, out] = await Promise.all([Promise.all(viewers.map((v) => share(v.p).catch(() => null))), share(sharer).catch(() => null)])
    snaps.forEach((s, k) => {
      for (const [end, gap] of s?.viewers?.[sS]?.renderGaps ?? []) gaps[k].set(end, gap)
    })
    const o = out?.outgoing
    samples.push({
      t,
      step,
      v: snaps.map(pick),
      sharer: o ? { fps: o.fps, kbps: Math.round(o.bitrate / 1000), topPaused: o.layers?.length > 1 ? Boolean(o.layers[0].paused) : false, layers: (o.layers ?? []).map((l) => ({ w: l.width, h: l.height, fps: l.fps, kbps: Math.round(l.bitrate / 1000), targetKbps: Math.round(l.targetBitrate / 1000), paused: l.paused, queueDrops: l.queueDrops ?? 0, bucketSkips: l.bucketSkips ?? 0, encodeMs: l.encodeMs ?? 0 })) } : null,
    })
  }
  for (const tm of timers) if (tm) clearTimeout(tm)
  return { t0, total, starts, applied, samples, gaps: gaps.map((g) => [...g.entries()]) }
}

/**
 * Per step, for viewer k: when it first reached the layer the step wants
 * (wantOf: a height; the full height means exactly it, lower means at most
 * it), the layer it ended on, and its fps and kbit/s once settled (from
 * reaching the layer, or SETTLE_MS into the step, to the step's end).
 */
function analyseSteps(run, k, steps, full, wantOf, budgetOf) {
  return steps.map((s, i) => {
    const start = run.starts[i]
    const ss = run.samples.filter((x) => x.step === i && x.v[k])
    const wantH = wantOf(s, i)
    const fits = (v) => v.lh > 0 && (wantH >= full.h ? v.lh >= full.h : v.lh <= wantH)
    const reached = ss.find((x) => fits(x.v[k]))
    const last = ss.at(-1)
    const from = reached ?? ss.find((x) => x.t >= start + SETTLE_MS)
    let fps = null
    let kbps = null
    let fpsWindowMs = 0
    if (from && last) {
      fpsWindowMs = last.v[k].at - from.v[k].at
      if (fpsWindowMs >= 2000) {
        fps = ((last.v[k].frames - from.v[k].frames) * 1000) / fpsWindowMs
        kbps = ((last.v[k].bytes - from.v[k].bytes) * 8) / fpsWindowMs
      }
    }
    return {
      rate: s.name,
      wantH,
      budgetMs: budgetOf(s, i),
      // When the viewer switched to that layer (its keyframe arrived), when
      // that was during the step; else as of the snapshot that showed it.
      reachedMs: reached ? Math.max(0, reachedAt(reached.v[k], run.t0 + start) - (run.t0 + start)) : null,
      endSize: last ? `${last.v[k].lw}x${last.v[k].lh}` : 'none',
      endOk: Boolean(last && fits(last.v[k])),
      switches: last && ss[0] ? last.v[k].switches - ss[0].v[k].switches : 0,
      fps,
      kbps,
      fpsWindowMs,
    }
  })
}

/**
 * When a viewer sample that shows the wanted layer got there: its last layer
 * switch (layerSince, wall clock) when that came after from; from itself
 * when the layer was already the one before.
 */
function reachedAt(v, from) {
  if (v.since >= from) return v.since
  return v.since > 0 || v.switches === 0 ? from : v.at
}

/** Viewer k's freezes (gaps of FREEZE_MS or more) inside the schedule, and one still running at its end. */
function freezes(run, k) {
  const t0 = run.t0
  const t1 = run.t0 + run.total
  const list = []
  for (const [end, gap] of run.gaps[k]) {
    if (end <= t0 || end > t1) continue
    const inside = Math.min(gap, end - t0)
    if (inside >= FREEZE_MS) list.push({ atMs: end - t0, ms: Math.round(inside) })
  }
  const last = run.samples.at(-1)?.v[k]
  if (last) {
    const ongoing = last.at - Math.max(last.last, t0)
    if (ongoing >= FREEZE_MS) list.push({ atMs: last.at - t0, ms: Math.round(ongoing), ongoing: true })
  }
  return { count: list.length, longestMs: Math.max(0, ...list.map((f) => f.ms)), list }
}

/** How many samples viewer k spent on each layer size. */
function sizesOf(run, k) {
  const out = {}
  for (const x of run.samples) {
    const v = x.v[k]
    if (!v || v.lh <= 0) continue
    const key = `${v.lw}x${v.lh}`
    out[key] = (out[key] ?? 0) + 1
  }
  return out
}

/** One row a second: time, link, and per viewer layer, fps, kbit/s (and the sharer's layers). */
function printTimeline(phase, run, steps, names) {
  const head = ['t s', 'link', ...names.flatMap((n) => [`${n} layer`, 'fps', 'kbit/s']), 'sharer kbit/s', 'top']
  const rows = []
  let next = 0
  for (const x of run.samples) {
    if (x.t < next) continue
    next = Math.floor(x.t / 1000) * 1000 + 1000
    rows.push([
      (x.t / 1000).toFixed(1),
      steps[x.step].name,
      ...x.v.flatMap((v) => (v ? [`${v.lw}x${v.lh}`, v.fps.toFixed(0), String(v.kbps)] : ['-', '-', '-'])),
      x.sharer ? String(x.sharer.kbps) : '-',
      x.sharer ? (x.sharer.topPaused ? 'paused' : 'on') : '-',
    ])
  }
  const widths = head.map((hd, i) => Math.max(hd.length, ...rows.map((r) => r[i].length)))
  const line = (cells) => '   ' + cells.map((c, i) => c.padStart(widths[i])).join('  ')
  console.log(`\n   ${phase} timeline (link changes at ${run.starts.map((s, i) => `${(s / 1000).toFixed(0)} s: ${steps[i].name}${run.applied[i] != null && i > 0 ? ` (applied +${run.applied[i] - s} ms)` : ''}`).join(', ')}):`)
  console.log(line(head))
  console.log('   ' + widths.map((w) => '-'.repeat(w)).join('  '))
  for (const r of rows) console.log(line(r))
}

function printSteps(name, steps) {
  console.log(`\n   ${name}:`)
  for (const r of steps) {
    const reached = r.reachedMs != null ? `${(r.reachedMs / 1000).toFixed(1)} s` : 'never'
    const fps = r.fps != null ? `${r.fps.toFixed(1)} fps, ${r.kbps.toFixed(0)} kbit/s settled` : 'no settled window'
    console.log(`     ${r.rate.padEnd(9)} wants ${r.wantH}p: reached after ${reached} (budget ${(r.budgetMs / 1000).toFixed(0)} s), ends on ${r.endSize}, ${r.switches} switches, ${fps}`)
  }
}

// ─── the fixed phases' measurement ───────────────────────────────────────────

/** One measurement window over every viewer (and A's encoder), polled once a second. */
async function measure(viewers, a, aS) {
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
        source: `${aEnd.sourceWidth}x${aEnd.sourceHeight}`,
        layers: (aEnd.layers ?? []).map((l, k) => {
          const l0 = aStart?.layers?.[k]
          const d = (key) => (l[key] ?? 0) - (l0?.[key] ?? 0)
          return {
            size: `${l.width}x${l.height}`,
            fps: avg(aOut.map((o) => o.layers?.[k]?.fps ?? 0)),
            kbps: avg(aOut.map((o) => o.layers?.[k]?.bitrate ?? 0)) / 1000,
            targetKbps: l.targetBitrate / 1000,
            pausedSamples: aOut.filter((o) => o.layers?.[k]?.paused).length,
            framesEncoded: d('framesEncoded'),
            dropped: d('dropped'),
            queueDrops: d('queueDrops'),
            bucketSkips: d('bucketSkips'),
            encodeMs: avg(aOut.map((o) => o.layers?.[k]?.encodeMs ?? 0)),
          }
        }),
      }
    : null
  return { windowSec: secs, sharer, viewers: rows }
}

function printTable(res) {
  const s = res.sharer
  if (s) {
    console.log(`\n   sharer: captures ${s.source}, ${s.width}x${s.height}, ${s.fps.toFixed(1)} fps, ${s.kbps.toFixed(0)} kbit/s (target ${s.targetKbps.toFixed(0)}), ${s.bytesPerFrame.toFixed(0)} B/frame, ${s.keyframes} keyframes, ${s.dropped} dropped, ${s.superseded} GOPs superseded in ${res.windowSec.toFixed(1)} s`)
    for (const l of s.layers) {
      console.log(`     layer ${l.size}: ${l.fps.toFixed(1)} fps, ${l.kbps.toFixed(0)} kbit/s (target ${l.targetKbps.toFixed(0)}), encode ${l.encodeMs.toFixed(1)} ms, ${l.framesEncoded} encoded, ${l.dropped} dropped: ${l.queueDrops} encoder busy (cpu), ${l.bucketSkips} over the cap, ${l.pausedSamples ? `paused in ${l.pausedSamples} samples` : 'never paused'}`)
    }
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
