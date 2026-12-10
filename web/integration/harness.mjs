/**
 * Shared harness for the browser suites.
 *
 * Browser launch, the join flow, the debug hook, the audio taps and the
 * assertion bookkeeping, once. Every browser gets its own audio fixture
 * (wav.mjs), so what a peer hears is attributed to a person by frequency, and
 * the tap (tap.mjs) attributes it to a session as well.
 *
 * Certificates: the page context sets ignoreHTTPSErrors, which covers the
 * server's self-signed TCP page certificate only. WebTransport is trusted the
 * way a real browser trusts it, through the serverCertificateHashes the app
 * reads from /api/v1/info; --ignore-certificate-errors is never passed, so a
 * wrong hash fails the connection (cert-e2e.mjs depends on that).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { chromium } from 'playwright'

import { writeVoices, SIGNATURES } from './wav.mjs'
import { initScript, MEASURE, MIC, MIC_LEVEL, SPEAKERS } from './tap.mjs'

/**
 * Chrome flags shared by every peer: Chromium's fake capture device (the file
 * is added per peer), no permission prompt, and an autoplay policy that lets
 * the AudioContext run without a second gesture.
 */
export const BASE_ARGS = [
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
  '--no-sandbox',
  '--disable-dev-shm-usage',
]

/** How long a peer's browser outlives its page on close(), so the session's close gets out. */
const CLOSE_GRACE_MS = 500

/** Wide enough that the member list is in the layout, not a drawer. */
export const VIEWPORT = { width: 1280, height: 900 }

/** Console noise that says nothing about the app. */
export const NOISE = /favicon|play\(\)|Autoplay|user gesture|AudioContext was not allowed|ERR_CERT|net::ERR_/i

export class Harness {
  /**
   * @param {object} opts
   * @param {string} opts.url        the server's page URL (https://host:port/)
   * @param {number} opts.timeout    ms to wait for anything at all
   * @param {number} opts.settle     ms to let audio establish before measuring
   * @param {string[]} [opts.voices] fixtures to synthesise; all of them by default
   */
  constructor({ url, timeout, settle, voices }) {
    this.url = url.endsWith('/') ? url : `${url}/`
    this.timeout = timeout
    this.settle = settle
    // Node's own fetch (the reachability probe) against the self-signed page cert.
    if (this.url.startsWith('https://')) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
    this.peers = []
    this.dir = mkdtempSync(join(tmpdir(), 'mumble-neo-e2e-'))
    this.voices = writeVoices(this.dir, voices)
    this.failures = []
    this.expectedFailures = []
  }

  async cleanup() {
    // Side by side: each close() waits CLOSE_GRACE_MS.
    await Promise.all(this.peers.map((peer) => peer.close().catch(() => undefined)))
    this.peers.length = 0
    rmSync(this.dir, { recursive: true, force: true })
  }

  /** Record an assertion; a counter rather than a throw, so one run reports every problem. */
  check(label, ok, detail = '') {
    console.log(`   ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `  ${detail}` : ''}`)
    if (!ok) this.failures.push(label)
    return ok
  }

  /**
   * An assertion that is known to fail because of an app/server bug (named in
   * `bug`). It is reported but does not fail the run; if it starts passing the
   * run says so, so the marker gets removed.
   */
  expectFail(label, ok, bug, detail = '') {
    if (ok) {
      console.log(`   ok   ${label}${detail ? `  ${detail}` : ''}  (was expected to fail: ${bug}; remove the marker)`)
    } else {
      console.log(`   XFAIL ${label}${detail ? `  ${detail}` : ''}  -- known bug: ${bug}`)
      this.expectedFailures.push(label)
    }
    return ok
  }

  /** Print the summary and exit. */
  async finish(passLine) {
    await this.cleanup()
    console.log('')
    if (this.expectedFailures.length) {
      console.log(`  ${this.expectedFailures.length} expected failure(s) (known bugs):`)
      for (const f of this.expectedFailures) console.log(`    - ${f}`)
    }
    if (this.failures.length === 0) {
      console.log(`  PASS: ${passLine}`)
      process.exit(0)
    }
    console.log(`  FAIL: ${this.failures.length} check(s) failed:`)
    for (const f of this.failures) console.log(`    - ${f}`)
    process.exit(1)
  }

  /** Is a server answering /healthz? The reason is returned for the skip message. */
  async reachable() {
    try {
      const res = await fetch(new URL('healthz', this.url), { signal: AbortSignal.timeout(3000) })
      if (!res.ok) return { ok: false, why: `status ${res.status}` }
      return { ok: true }
    } catch (err) {
      return { ok: false, why: err.cause?.code ?? err.message ?? String(err) }
    }
  }

  /** Exit 2 (skip) when no server answers. */
  async requireServer() {
    const probe = await this.reachable()
    if (!probe.ok) {
      console.error(`SKIP: nothing answering at ${this.url} (${probe.why})`)
      console.error('  run: make server, then web/integration/run.sh (or make e2e-real)')
      process.exit(2)
    }
  }

  /**
   * Launch a browser for one person and open the join screen. A brand-new
   * context, so storage is empty and the app starts on first-visit defaults.
   *
   * @param {object} o
   * @param {string} o.name
   * @param {string} [o.voice]         fixture name (wav.mjs); none = Chromium's beep
   * @param {string[]} [o.args]        extra Chromium flags
   * @param {(page) => Promise<void>} [o.beforeGoto]  routes, extra init scripts
   * @param {string} [o.query]         appended to the page URL (e.g. '?transport=relay')
   */
  async open({ name, voice, args = [], beforeGoto, query = '', micDenied = false }) {
    // micDenied: Chromium's fake permission prompt answers no, so getUserMedia is refused (NotAllowedError).
    const launchArgs = [...BASE_ARGS, ...args].map((a) => (micDenied && a === '--use-fake-ui-for-media-stream' ? `${a}=deny` : a))
    if (voice) {
      const wav = this.voices[voice]
      if (!wav) throw new Error(`no fixture named ${voice}`)
      launchArgs.push(`--use-file-for-fake-audio-capture=${wav}`)
    }
    // Every step has a deadline of its own: none of these Playwright calls
    // has one, and one that never settles hung the whole suite.
    const step = (what, promise) => within(promise, this.timeout, `Harness.open(${name}): ${what}`)
    const browser = await chromium.launch({ args: launchArgs, timeout: this.timeout })
    let page
    try {
      const context = await step('browser.newContext()', browser.newContext({ permissions: micDenied ? [] : ['microphone'], ignoreHTTPSErrors: true, viewport: VIEWPORT }))
      page = await step('context.newPage()', context.newPage())
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      page.on('console', (m) => {
        if (m.type() === 'error') errors.push(m.text())
      })
      await step('page.addInitScript()', page.addInitScript(initScript))
      if (beforeGoto) await step('beforeGoto()', beforeGoto(page))
      await gotoRetrying(page, query ? new URL(query, this.url).href : this.url, 5, this.timeout)
      await page.waitForSelector('#display-name', { timeout: this.timeout })
      const storageAtStart = await readAcrossReload(page, this.timeout, () => ({ keys: Object.keys(localStorage), length: localStorage.length }), `Harness.open(${name}): reading the join form's localStorage`)
      const peer = makePeer({ name, voice, browser, context, page, errors, storageAtStart, timeout: this.timeout })
      this.peers.push(peer)
      return peer
    } catch (err) {
      // Not a peer yet, so cleanup() would not close it.
      await within(browser.close(), this.timeout, 'browser.close()').catch(() => undefined)
      throw err
    }
  }

  /**
   * Open a browser and join through the real UI: name, optional address,
   * password and admin token, Join, then wait for the workspace.
   */
  async join({ name, voice, args, beforeGoto, query, address, password, adminToken, wait = true, micDenied = false }) {
    const peer = await this.open({ name, voice, args, beforeGoto, query, micDenied })
    await fillJoin(peer.page, { name, address, password: password ?? process.env.MUMBLE_PASSWORD ?? '', adminToken })
    await peer.page.click('button[type=submit]')
    if (wait) {
      await peer.page.waitForSelector('.workspace', { timeout: this.timeout })
      console.log(`   joined ${name}${voice ? ` with the ${voice} fixture` : ''}`)
    }
    return peer
  }

  /** Wait until the peer's debug hook says connected. */
  async connected(peer, within = this.timeout) {
    return peer.page
      .waitForFunction(() => window.__mumbleNeo?.phase === 'connected', null, { timeout: within })
      .then(() => true)
      .catch(() => false)
  }

  /**
   * Wait until the debug hook carries live stats (they are published about
   * once a second, so right after joining there may be none yet).
   */
  async statsFlowing(peer, within = this.timeout) {
    return peer.page
      .waitForFunction(() => {
        const s = window.__mumbleNeo?.stats
        return s?.connected && s.datagramsRecv > 0 && s.datagramsSent > 0
      }, null, { timeout: within })
      .then(() => true)
      .catch(() => false)
  }

  /** Wait until `peer` lists every name in `names` in .members. */
  async seesAll(peer, names, within = this.timeout) {
    const deadline = Date.now() + within
    let seen = ''
    while (Date.now() < deadline) {
      seen = await peer.seenNames()
      if (names.every((n) => seen.includes(n))) return { ok: true, seen }
      await sleep(250)
    }
    return { ok: false, seen }
  }

  /**
   * Wait until `listener` plays `speaker`'s voice. Sampled repeatedly: the
   * fixtures are gated, so a single snapshot can land in a gap.
   *
   * Heard means all of: a playback slot whose session belongs to the speaker's
   * name carries a real level, and in that slot the speaker's own tones are at
   * least 4x stronger than every other fixture's tones. So the session and the
   * frequency content have to agree; a listener playing its own voice back, or
   * the wrong person under the right name, does not count.
   */
  async hearPeer(listener, speaker, within = this.settle, { stage = 'post' } = {}) {
    const others = Object.entries(SIGNATURES).filter(([v]) => v !== speaker.voice).flatMap(([, f]) => f)
    const freqs = [...speaker.signature, ...others]
    const deadline = Date.now() + within
    let best = null
    while (Date.now() < deadline) {
      const result = await listener.measure(freqs, stage)
      if (!result.error) {
        for (const slot of result.slots) {
          if (slot.rms < 0.005) continue
          if (speaker.name && slot.name !== speaker.name) continue
          const mine = speaker.signature.reduce((m, f) => (slot.magnitudes[f] > m[1] ? [f, slot.magnitudes[f]] : m), [0, 0])
          const theirs = Math.max(1e-12, ...others.map((f) => slot.magnitudes[f]))
          const c = { session: slot.session, name: slot.name, peakHz: mine[0], ratio: mine[1] / theirs, rms: slot.rms }
          if (!best || c.ratio > best.ratio) best = c
          if (c.ratio >= 4) return { ...c, heard: true }
        }
      }
      await sleep(200)
    }
    return { ...(best ?? { session: -1, name: '', peakHz: 0, ratio: 0, rms: 0 }), heard: false }
  }

  /** The mute control's state, read from the UI. */
  async muted(peer) {
    return peer.page
      .locator('button[title^="Mute"], button[title^="Unmute"]')
      .first()
      .getAttribute('aria-pressed')
      .then((v) => v === 'true')
      .catch(() => null)
  }

  /** Drive the mute control to `want` with the M key, and confirm it got there. */
  async setMuted(peer, want, within = 5000) {
    const deadline = Date.now() + within
    for (;;) {
      const current = await this.muted(peer)
      if (current === want) return true
      if (Date.now() > deadline) {
        this.check(`${peer.name} ${want ? 'muted' : 'unmuted'}`, false, `the control still reads ${current}`)
        return false
      }
      await peer.page.keyboard.press('m')
      await sleep(400)
    }
  }

  /** The deafen control's state, read from the UI. */
  async deafened(peer) {
    return peer.page
      .locator('button[title^="Deafen"], button[title^="Undeafen"]')
      .first()
      .getAttribute('aria-pressed')
      .then((v) => v === 'true')
      .catch(() => null)
  }

  /** Drive the deafen control to `want` with the D key, and confirm it got there. */
  async setDeafened(peer, want, within = 5000) {
    const deadline = Date.now() + within
    for (;;) {
      const current = await this.deafened(peer)
      if (current === want) return true
      if (Date.now() > deadline) {
        this.check(`${peer.name} ${want ? 'deafened' : 'undeafened'}`, false, `the control still reads ${current}`)
        return false
      }
      await peer.page.keyboard.press('d')
      await sleep(400)
    }
  }

  /**
   * Wait for `listener` to go quiet from `source`: a window with no slot of
   * the source's above rms 0.02. Silence is a claim over a window, not a sample.
   */
  async waitForSilence(listener, source, within) {
    const deadline = Date.now() + within
    let peakRms = 0
    while (Date.now() < deadline) {
      const r = await listener.measure(source.signature)
      if (!r.error) {
        for (const slot of r.slots) if (!slot.name || slot.name === source.name) peakRms = Math.max(peakRms, slot.rms)
        if (peakRms > 0.02) return { silent: false, peakRms }
      }
      await sleep(200)
    }
    return { silent: true, peakRms }
  }

  /**
   * The median live input level in dBFS over a window (frames above -70 dBFS
   * only: a gated fixture is silent between bursts), and the fraction of
   * samples where the app's gate was open. `median` is the browser's capture;
   * `appMedian` is the level the app sends (window.__mumbleNeo inputDb: after
   * noise removal and automatic audio's gain), sampled while the gate is open.
   */
  async inputLevel(peer, within = 3000) {
    const deadline = Date.now() + within
    const frames = []
    const app = []
    let open = 0
    let total = 0
    while (Date.now() < deadline) {
      const s = await peer.micLevel()
      if (!s.error) {
        total++
        if (s.gateOpen) open++
        if (s.db > -70) frames.push(s.db)
        if (s.gateOpen && typeof s.appDb === 'number' && s.appDb > -70) app.push(s.appDb)
      }
      await sleep(120)
    }
    frames.sort((a, b) => a - b)
    app.sort((a, b) => a - b)
    return {
      median: frames.length ? frames[Math.floor(frames.length / 2)] : null,
      appMedian: app.length ? app[Math.floor(app.length / 2)] : null,
      peak: frames.length ? frames[frames.length - 1] : null,
      frames: frames.length,
      openFraction: total ? open / total : 0,
    }
  }

  /** Type a chat message into the real composer. */
  async say(peer, text) {
    const box = peer.page.locator('.composer-input').first()
    await box.fill(text)
    await box.press('Enter')
  }

  /** Browser errors from every peer, minus noise and anything matching `allow`. */
  pageErrors(allow = null) {
    return this.peers.flatMap((p) => p.errors.map((e) => `${p.name}: ${e}`)).filter((e) => !NOISE.test(e) && !(allow && allow.test(e)))
  }
}

function makePeer({ name, voice, browser, context, page, errors, storageAtStart, timeout }) {
  return {
    name,
    voice,
    signature: SIGNATURES[voice] ?? [],
    browser,
    context,
    page,
    errors,
    storageAtStart,
    /** window.__mumbleNeo, or null. */
    hook: () => page.evaluate(() => window.__mumbleNeo ?? null),
    /** window.__mumbleNeo.stats, or null. */
    stats: () => page.evaluate(() => window.__mumbleNeo?.stats ?? null),
    /** Goertzel per speaker session; stage 'post' (after the speaker's gain) or 'pre'. */
    measure: (freqs, stage = 'post') => page.evaluate(MEASURE, { freqs, stage }),
    /** The playback nodes the app built. */
    speakers: () => page.evaluate(SPEAKERS),
    mic: () => page.evaluate(MIC),
    micLevel: () => page.evaluate(MIC_LEVEL),
    /** The persisted preferences, or null if none were written. */
    settings: () =>
      page.evaluate(() => {
        const raw = localStorage.getItem('mumble-neo:settings:v1')
        if (!raw) return null
        try {
          return JSON.parse(raw).settings ?? null
        } catch {
          return { error: 'unparseable' }
        }
      }),
    seenNames: async () => (await page.innerText('.members').catch(() => '')) ?? '',
    /**
     * Close the page, then the browser. The page first, as a tab closing
     * does: its WebTransport session gets a clean close and the server
     * removes it at once. browser.close() alone (CDP Browser.close, which
     * skips unload) races that close against the network stack shutting
     * down; when the close is lost the server keeps the session, and its
     * name, until the QUIC idle timeout (30 s).
     *
     * Then wait a moment before closing the browser. page.close() resolves
     * once the renderer is gone, but the session's close is sent later, by
     * the network service. On Linux (the CI image), a browser.close() right
     * after it killed the network service first every time: carol stayed
     * listed for 29.4 s in every round. Any pause let the close out (50 ms
     * was enough on one CPU, 12 of 12 rounds); 500 ms leaves a margin.
     *
     * Both with a deadline, as neither close has one of its own.
     */
    close: async () => {
      await within(page.close(), timeout, `peer ${name}: page.close()`).catch(() => undefined)
      await sleep(CLOSE_GRACE_MS)
      await within(browser.close(), timeout, `peer ${name}: browser.close()`)
    },
  }
}

/** Fill the join form (it must be showing). */
export async function fillJoin(page, { name, address, password, adminToken }) {
  if (address !== undefined) await page.fill('#server-address', address)
  if (password) await page.fill('#server-password', password)
  if (adminToken) {
    // The advanced options (admin token, link code) are folded away.
    if ((await page.locator('#admin-token').count()) === 0) await page.click('#join-advanced-toggle')
    await page.fill('#admin-token', adminToken)
  }
  await page.fill('#display-name', name)
}

/**
 * page.goto, retrying a load that failed because the host's network changed
 * under Chromium (docker networks coming and going on the same machine).
 */
export async function gotoRetrying(page, url, attempts = 5, timeout = undefined) {
  for (let i = 1; ; i++) {
    try {
      return await page.goto(url, { waitUntil: 'domcontentloaded', timeout })
    } catch (err) {
      if (i >= attempts || !/ERR_NETWORK_CHANGED|ERR_NETWORK_IO_SUSPENDED/.test(String(err))) throw err
      await sleep(1000)
    }
  }
}

/** How long one storage read on the join form may go unanswered before it is treated as caught in a reload. */
const READ_ANSWER_MS = 5000

/**
 * `promise`, or a rejection naming `what` once `ms` pass. The promise keeps
 * running; a late rejection of it is swallowed.
 */
export function within(promise, ms, what) {
  let timer
  promise.catch(() => undefined)
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new DeadlineError(`${what} did not finish within ${ms} ms`)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

export class DeadlineError extends Error {}

/**
 * page.evaluate(fn) on the join form, again on the next document when the page
 * reloads itself while it runs (a stale build does, once: update-e2e case 4).
 *
 * Two shapes of that race: the reload commits mid-evaluate ("Execution context
 * was destroyed"), or it is still in flight when the evaluate is sent, and
 * Chromium does not answer an evaluate on the old document while its reload is
 * pending; if that reload's response is slow or lost, page.evaluate (which has
 * no timeout) waits forever (the harness suite once hung so under make gate).
 * So each read gets READ_ANSWER_MS to answer, a silent one counts as a reload
 * in progress, and the whole thing, retries and waits for the next join form
 * included, ends at `timeout` with an error naming `what`. Any other error
 * still throws at once.
 */
async function readAcrossReload(page, timeout, fn, what, attempts = 5) {
  const deadline = Date.now() + timeout
  const left = () => Math.max(1, deadline - Date.now())
  let last
  for (let i = 1; i <= attempts && Date.now() < deadline; i++) {
    try {
      return await within(page.evaluate(fn), Math.min(READ_ANSWER_MS, left()), 'page.evaluate')
    } catch (err) {
      if (!(err instanceof DeadlineError) && !/Execution context was destroyed|Cannot find context with specified id/.test(String(err))) throw err
      last = err
    }
    if (Date.now() >= deadline) break
    try {
      // The next document, if the page is navigating; at once if it is not.
      await page.waitForLoadState('domcontentloaded', { timeout: left() })
      await page.waitForSelector('#display-name', { timeout: left() })
    } catch (err) {
      last = err
      break
    }
  }
  throw new Error(`${what}: no answer within ${timeout} ms; the page kept navigating or stopped answering (last: ${String(last?.message ?? last).split('\n')[0]})`)
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/** Flags every suite shares; --url falls back to E2E_URL (set by run.sh). */
export function parseArgs(argv = process.argv.slice(2)) {
  const flag = (name, fallback) => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
  }
  return {
    url: flag('url', process.env.E2E_URL ?? 'https://127.0.0.1:8443/'),
    timeout: Number(flag('timeout', 30000)),
    settle: Number(flag('settle', 20000)),
  }
}

/** A unique suffix per run, so names never collide with a previous run's. */
export const RUN = Date.now().toString(36).slice(-4)

/**
 * The server control script run.sh exports (stop | cont | kill | start |
 * restart [args...]), or null when the suite runs against a server it does not own.
 */
export function serverCtl() {
  const ctl = process.env.E2E_SERVER_CTL
  if (!ctl) return null
  return (...args) => execFileSync(ctl, args, { stdio: ['ignore', 'pipe', 'inherit'] }).toString()
}
