/**
 * Shared harness for the browser-layer tests.
 *
 * The existing e2e scripts each re-implement browser launch, the join flow, stats
 * polling and assertion bookkeeping. This module is that code once, with one
 * deliberate difference: every browser is launched with its own audio fixture, so
 * what a peer hears can be attributed to a person rather than to "somebody".
 *
 * It does not depend on anything in web/src. See audio.mjs for why that matters.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'

import { writeVoices, SIGNATURES } from './wav.mjs'
import { initScript, ATTACH, MEASURE, STATS, OUTBOUND, MIC, MIC_LEVEL } from './audio.mjs'

/**
 * Chrome flags shared by every peer.
 *
 * The audio flags matter. The fake capture device gives a real synthetic
 * microphone, and the autoplay policy change lets the received audio render
 * without a second user gesture -- without it, the AudioContext stays suspended
 * and a working path measures as silence.
 *
 * The media-stream device flags are Chromium's built-in fakes; the capture file
 * flag is added per peer.
 */
const BASE_ARGS = [
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
  '--no-sandbox',
  '--disable-dev-shm-usage',
]

/** Orchestration for one run. */
export class Harness {
  /**
   * @param {object} opts
   * @param {string} opts.url          gateway origin
   * @param {number} opts.timeout      ms to wait for anything at all
   * @param {number} opts.settle       ms to let audio establish before measuring
   * @param {string[]} [opts.voices]   fixtures to synthesise; all of them by default
   */
  constructor({ url, timeout, settle, voices }) {
    this.url = url
    this.timeout = timeout
    this.settle = settle
    this.insecure = url.startsWith('https://')

    // Tolerate a self-signed development certificate for this process's own
    // requests, before anything else can make one.
    //
    // Set in the constructor rather than in join(), because the reachability
    // probe is the first request made and it would otherwise be the one that
    // failed -- which reads as "no gateway running" when the gateway is fine and
    // only its certificate is untrusted.
    if (this.insecure) {
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
    }
    this.peers = []
    this.dir = mkdtempSync(join(tmpdir(), 'mumble-neo-e2e-'))
    this.voices = writeVoices(this.dir, voices)
    this.failures = []
  }

  cleanup() {
    for (const peer of this.peers) peer.close()
    this.peers.length = 0
    rmSync(this.dir, { recursive: true, force: true })
  }

  /**
   * check records an assertion.
   *
   * A counter rather than an exception, because a browser test that throws on the
   * first failure leaves the remaining peers running and reports one problem where
   * there were several.
   */
  check(label, ok, detail = '') {
    if (ok) {
      console.log(`   ok   ${label}${detail ? `  ${detail}` : ''}`)
    } else {
      this.failures.push(label)
      console.log(`   FAIL ${label}${detail ? `  ${detail}` : ''}`)
    }
    return ok
  }

  /**
   * reachable reports whether a gateway is answering, for the skip path.
   *
   * The reason is returned rather than discarded because "no gateway" and "the
   * gateway's certificate is not trusted" present identically to the caller and
   * have opposite fixes.
   */
  async reachable() {
    try {
      const res = await fetch(`${this.url}/healthz`, { signal: AbortSignal.timeout(3000) })
      if (!res.ok) return { ok: false, why: `status ${res.status}` }
      return { ok: true }
    } catch (err) {
      return { ok: false, why: err.cause?.code ?? err.message ?? String(err) }
    }
  }

  /**
   * join launches a browser and drives the real UI to a joined state.
   *
   * The UI is driven rather than the protocol spoken directly, so the join screen,
   * the server picker and the handshake are all exercised. A test that opened the
   * websocket itself would be a second implementation of the client, and would
   * pass while the actual client was broken.
   *
   * Each browser gets a brand new context, so its localStorage is empty and the
   * app starts on the defaults a first-time visitor gets. That is the point rather
   * than an accident of setup: a test that seeds preferences is testing the
   * preferences, not the defaults.
   */
  async join({ name, voice, serverId, serverAddress }) {
    const wav = this.voices[voice]
    if (!wav) throw new Error(`no fixture named ${voice}`)

    const args = [...BASE_ARGS, `--use-file-for-fake-audio-capture=${wav}`]
    if (this.insecure) args.push('--ignore-certificate-errors')

    const browser = await chromium.launch({ args })
    const context = await browser.newContext({ permissions: ['microphone'] })
    const page = await context.newPage()

    const errors = []
    page.on('pageerror', (e) => errors.push(String(e)))
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text())
    })

    await page.addInitScript(initScript)
    await gotoRetrying(page, this.url)
    await page.waitForSelector('#display-name', { timeout: this.timeout })

    // Read before anything is typed, because joining itself writes a payload: the app
    // remembers the display name on the way in. A first-time visitor is one whose
    // storage was empty at this point, not one whose storage is empty afterwards.
    const storageAtStart = await page.evaluate(() => ({
      keys: Object.keys(localStorage),
      length: localStorage.length,
    }))

    // Wait for the server list before touching anything.
    //
    // This is not politeness, it is the join form's own ordering rule: the list
    // arrives after the first render, and until it does no server is selected, so
    // Join stays disabled. Filling the name first and clicking immediately is a
    // race that intermittently leaves the button disabled for the whole timeout --
    // the same bug join-test.mjs exists to catch, reproduced here from the other
    // side.
    await page.waitForSelector('.segmented-item', { timeout: this.timeout })

    if (serverAddress) {
      await page.click('.segmented-item:nth-child(2)')
      await page.waitForSelector('#server-address')
      await page.fill('#server-address', serverAddress)
    } else if (serverId) {
      await page.check(`input[name=server][value="${serverId}"]`)
    }

    await page.fill('#display-name', name)
    await page.click('button[type=submit]')
    // The workspace renders once the roster arrives, which means the Mumble session
    // exists and the SDP exchange is under way.
    await page.waitForSelector('.workspace', { timeout: this.timeout })

    const peer = {
      name,
      voice,
      signature: SIGNATURES[voice],
      browser,
      context,
      page,
      errors,
      storageAtStart,

      /** taps attaches analysers to the inbound tracks. */
      taps: () => page.evaluate(ATTACH),

      /** stats reads the browser's own RTP counters. */
      stats: () => page.evaluate(STATS),

      /** outbound reads the microphone-side counters. */
      outbound: () => page.evaluate(OUTBOUND),

      /** measure samples the decoded audio at the signature frequencies. */
      measure: (freqs) => page.evaluate(MEASURE, freqs),

      /** mic reads the capture side: the constraints asked for, and the track state. */
      mic: () => page.evaluate(MIC),

      /** micLevel reads the live input level in dBFS, after the browser's own processing. */
      micLevel: () => page.evaluate(MIC_LEVEL),

      /** settings reads the app's persisted preferences, or null if it has written none. */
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

      /** gatewayStats reads the counters the gateway published to this browser. */
      gatewayStats: () =>
        page.evaluate(() => window.__mumbleNeo?.stats ?? null),

      /** seenNames lists who is on this browser's roster. */
      seenNames: async () => (await page.innerText('.members')) ?? '',

      close: () => browser.close(),
    }
    this.peers.push(peer)
    console.log(`   joined ${name} with the ${voice} fixture`)
    return peer
  }

  /**
   * hearPeer waits until a peer's inbound audio contains another peer's signature.
   *
   * Sampling repeatedly is not a convenience, it is required. The fixtures are
   * gated -- 40% and 50% duty cycle -- precisely so they are distinguishable from
   * each other, and a gated signal is silent part of the time. A single snapshot
   * would measure the gap between bursts and report a working path as broken.
   *
   * The peak is taken across samples and reported with the sample that produced it,
   * so a failure message says what was actually heard rather than that nothing was.
   */
  async hearPeer(listener, speaker, within = this.settle) {
    // The speaker's tones, emphatically not the listener's.
    //
    // Measuring at the listener's own frequencies and finding them dominant proves
    // nothing: a listener that emits nothing still measures its own signature as
    // "present" whenever the level is above zero, because the levels are normalised
    // against the strongest of whatever was asked for. The two fixtures are built
    // with disjoint tone sets precisely so this choice cannot be made by accident.
    const frequencies = speaker.signature
    const deadline = Date.now() + within
    let best = null

    while (Date.now() < deadline) {
      const result = await listener.measure(frequencies)
      if (result.error) {
        await sleep(250)
        continue
      }
      for (const slot of result.slots) {
        // Only consider a tap that is actually carrying sound. A tap with no level
        // has no meaningful frequency, and its "peak" is numerical noise.
        if (slot.rms < 0.005) continue
        const [peakHz, strength] = Object.entries(slot.relative)
          .reduce((a, b) => (a[1] > b[1] ? a : b))
        const candidate = {
          slot: slot.slot,
          peakHz: Number(peakHz),
          strength,
          rms: slot.rms,
        }
        if (!best || candidate.strength > best.strength) best = candidate
        if (strength > 0.6) return { ...candidate, heard: true }
      }
      await sleep(250)
    }
    return { ...(best ?? { slot: -1, peakHz: 0, strength: 0, rms: 0 }), heard: false }
  }

  /**
   * muted reads the browser's own mute control state.
   *
   * Read from the UI rather than assumed, because a harness that presses a key and
   * hopes is how a test ends up asserting on a speaker who was never muted.
   */
  async muted(peer) {
    return peer.page
      .locator('button[title^="Mute"], button[title^="Unmute"]')
      .first()
      .getAttribute('aria-pressed')
      .then((v) => v === 'true')
      .catch(() => null)
  }

  /**
   * setMuted drives the mute control to a state and confirms it got there.
   *
   * The keyboard shortcut is used rather than clicking the button, because a
   * guessed selector that matches will toggle once and the shortcut then toggles
   * back, leaving the speaker unmuted and every assertion below it vacuous.
   */
  async setMuted(peer, want, within = 5000) {
    const deadline = Date.now() + within
    for (;;) {
      const current = await this.muted(peer)
      if (current === want) return true
      if (Date.now() > deadline) {
        this.check(
          `${peer.name} ${want ? 'muted' : 'unmuted'}`,
          false,
          `the control still reads ${current === null ? 'unknown' : current ? 'muted' : 'unmuted'}`,
        )
        return false
      }
      await peer.page.keyboard.press('m')
      await sleep(400)
    }
  }

  /**
   * waitForSilence waits until a peer's inbound audio from a source goes quiet.
   *
   * Used for the negative cases, which are the reason a speaking indicator or a
   * mute button is worth trusting: silence is a claim that has to be checked over a
   * window, not sampled once.
   */
  async waitForSilence(listener, source, within) {
    const deadline = Date.now() + within
    let peakRms = 0
    while (Date.now() < deadline) {
      const result = await listener.measure(source.signature)
      if (result.error) {
        await sleep(200)
        continue
      }
      for (const slot of result.slots) peakRms = Math.max(peakRms, slot.rms)
      if (peakRms > 0.02) return { silent: false, peakRms }
      await sleep(200)
    }
    return { silent: true, peakRms }
  }

  /**
   * inputLevel samples a peer's own microphone and reports the median level in dBFS.
   *
   * The median is over the frames that carried something, because a speech fixture
   * is silent between phrases and a mean over the whole window would describe the
   * pause rather than the voice. This is the number a voice-activity threshold is
   * compared against, so it is also the honest way to answer "would this person
   * open the gate this app ships with".
   *
   * `openFraction` is the proportion of samples where the outgoing track was
   * enabled. Under a voice-activity gate it is legitimately below one -- the gate
   * closes between phrases -- so the claim to test is that it is above zero, not
   * that it is one. A snapshot of the flag would be either a flake or a lie
   * depending on when it was taken.
   */
  async inputLevel(peer, within = 3000) {
    const deadline = Date.now() + within
    const frames = []
    let open = 0
    let total = 0
    while (Date.now() < deadline) {
      const sample = await peer.micLevel()
      if (!sample.error) {
        total++
        if (sample.trackEnabled) open++
        // Above the noise floor the analyser can resolve. Anything under it is a
        // pause, not a quiet voice.
        if (sample.db > -70) frames.push(sample.db)
      }
      await sleep(120)
    }
    frames.sort((a, b) => a - b)
    return {
      median: frames.length ? frames[Math.floor(frames.length / 2)] : null,
      peak: frames.length ? frames[frames.length - 1] : null,
      frames: frames.length,
      openFraction: total ? open / total : 0,
    }
  }

  /** say types a chat message into the real UI. */
  async say(peer, text) {
    const box = await peer.page.$('input[placeholder*="essage"], textarea')
    if (!box) throw new Error(`no chat input found for ${peer.name}`)
    await box.fill(text)
    await box.press('Enter')
  }
}

/**
 * gotoRetrying loads url, retrying a load that failed because the host's network
 * changed under Chromium. Creating or removing a docker network (another suite on
 * the same machine, or container-e2e.sh itself) adds or drops an interface, and
 * Chromium aborts in-flight loads with ERR_NETWORK_CHANGED when that happens. That
 * says nothing about the app, so it is retried rather than reported.
 */
export async function gotoRetrying(page, url, attempts = 5) {
  for (let i = 1; ; i++) {
    try {
      return await page.goto(url, { waitUntil: 'domcontentloaded' })
    } catch (err) {
      if (i >= attempts || !/ERR_NETWORK_CHANGED|ERR_NETWORK_IO_SUSPENDED/.test(String(err))) throw err
      console.log(`   (page load hit ${String(err).match(/ERR_[A-Z_]+/)?.[0]}; retrying ${i}/${attempts - 1})`)
      await sleep(1000)
    }
  }
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/** parseArgs reads the flags every script in this directory shares. */
export function parseArgs(argv = process.argv.slice(2)) {
  const flag = (name, fallback) => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
  }
  return {
    url: flag('url', 'http://127.0.0.1:8080'),
    timeout: Number(flag('timeout', 30000)),
    settle: Number(flag('settle', 20000)),
    serverId: flag('server', ''),
    serverAddress: flag('server-address', ''),
  }
}