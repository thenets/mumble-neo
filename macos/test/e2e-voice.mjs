/**
 * The native macOS app against a real server and a real web client: voice
 * both ways, end-to-end encrypted, on QUIC and on the relay, a whisper, and
 * recovery after a server restart.
 *
 * It runs only inside the mumble-neo-mac Tart VM (MACOS_GATE=1, make
 * macos-e2e): the app opens audio devices and windows, which must never
 * happen on a developer's Mac. Test mode keeps the app off the Keychain and
 * the microphone (a fresh in-memory identity; NEO_TEST_TONE_HZ replaces the
 * microphone with a sine), so the VM needs no prompts answered either.
 *
 * The app is driven through its test mode (macos/Sources/NeoApp/TestMode.swift):
 * it joins by itself (NEO_TEST_JOIN), trusts the dev server's self-signed
 * certificate (NEO_TEST_TOFU=accept), plays a 1100 Hz tone as its voice,
 * records what it hears (NEO_TEST_RECORD, a float WAV), reports on stdout
 * ("neotest <word> k=v …") and takes commands on stdin.
 *
 *   1. QUIC: a Chromium web client (the alice fixture: 440 + 1760 Hz) and
 *      the app in the root channel. The web client hears the app's tone in
 *      the app's session (tap.mjs); the app hears alice's tones in its
 *      recording (Goertzel) and reports alice talking; the server relayed
 *      only ciphertext both ways (e2ee-checks.mjs); a screenshot of the app
 *      with alice's talking ring.
 *   2. Whisper: with a second web client (bob) in Root, the app moves to
 *      Side: bob no longer hears it; it whispers to bob (voice target 1 by
 *      fingerprint): bob hears it again, from another channel.
 *      (lane 3.3) 2b. Still in Side, the app shouts into Root (a channel
 *      voice target): bob hears it; a held target key switches the target;
 *      the app listens to Root and hears bob, local volume 0 silences him
 *      in its recording, 100% brings him back.
 *   3. Server restart, while the app sits in Side, self-muted: the app
 *      reconnects by itself, its restore puts it back in Side and muted
 *      (as bob sees it), and after unmuting and coming back to Root voice
 *      flows both ways again.
 *   4. Relay: a new app instance with NEO_TEST_TRANSPORT=relay and a web
 *      client with ?transport=relay: both report the relay, hear each
 *      other, and the server again relayed only ciphertext.
 *   5. (lane 3.5) Avatars and comments: a web user sets an avatar through
 *      the web UI and a new app instance fetches it (by hash, through
 *      libneo's blob streams) and shows it; the app uploads an avatar
 *      (fitted under max_avatar_bytes), a short comment (inline) and a
 *      long one (a COMMENT blob), and the web user sees all three.
 *      Screenshots in .gate/logs/macos-lane3-5/.
 *
 *   5. Voice controls (lane 3.2): a fresh app and web client; push to talk
 *      (test mode's "ptt down|up", the global key's path) lets the web
 *      client hear the app only while held; self-mute silences it and shows
 *      as muted; self-deafen silences both ways and shows as deafened.
 *
 * Every app instance must quit cleanly (stdin "quit", exit 0).
 *
 * Screenshots (screencapture -l, the app's own window) go to
 * .gate/logs/macos-e2e/.
 *
 * Usage (in the VM): make macos-e2e, or
 *   E2E_TARGET=../../macos/test/e2e-voice.mjs web/integration/run.sh
 * MACOS_APP overrides the app binary.
 */
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync, copyFileSync } from 'node:fs'
import { createHash } from 'node:crypto' // lane 3.5
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Harness, parseArgs, RUN, serverCtl, sleep } from '../../web/integration/harness.mjs'
import { checkServerSawCiphertext, e2eeStats, sessionOf } from '../../web/integration/e2ee-checks.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const APP = process.env.MACOS_APP ?? join(root, 'macos/build/Mumble Neo.app/Contents/MacOS/MumbleNeo')
const SHOTS = join(root, '.gate/logs/macos-e2e')
/**
 * The app's voice. Far from every fixture tone (300, 440, 660, 900, 1760,
 * 2100, 2640 Hz), so tap.mjs attributes it cleanly, and where clear Opus of
 * it stands out well in e2ee-checks' eavesdrop measure (its positive
 * control: 11.4x at 1100 Hz, but under the 8x bar at 1250 and 1350 Hz).
 */
const TONE_HZ = 1100
/** The alice and bob fixtures' tones (web/integration/wav.mjs). */
const ALICE = [440, 1760]
const BOB = [660, 2640]

const args = { ...parseArgs(), voices: ['alice', 'bob'] }

/**
 * The web listeners play what they hear without per-voice noise removal:
 * the app's voice here is a steady sine, which RNNoise (outputDenoise, on by
 * default) rightly learns as noise and removes within seconds. The suite
 * tests the transport, the encryption and the routing, not the denoiser.
 */
const NO_DENOISE = async (page) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem('mumble-neo:settings:v1')) {
      localStorage.setItem('mumble-neo:settings:v1', JSON.stringify({ version: 12, settings: { outputDenoise: false } }))
    }
  })
}

// lane 3.1: chat ─────────────────────────────────────────────────────────────
/**
 * 1b. Chat, between the app and alice in Root (TestModeChat.swift): with the
 * window unfocused ("focus off"), alice's channel line arrives (and plays
 * the message cue), a line mentioning the app notifies, and a direct
 * message (from alice's member menu) arrives and notifies; the unread
 * counts and the dock badge follow; "focus on" reads the channel chat but
 * not the direct one. Then the app sends to the channel and directly, and
 * alice sees both; opening the direct conversation clears the badge.
 * Notifications are not posted in test mode, only reported.
 * Screenshots in .gate/logs/macos-lane3-1/.
 */
const LANE31_SHOTS = join(root, '.gate/logs/macos-lane3-1')
const underscored = (s) => s.replace(/[ \n]/g, '_')

async function chatStep(h, alice, mac) {
  console.log('\n  1b. Chat: the channel, a mention, a direct message, unread counts and the badge')
  const shot = (name) => {
    const id = mac.window
    if (!id) return null
    mkdirSync(LANE31_SHOTS, { recursive: true })
    const out = join(LANE31_SHOTS, `${name}.png`)
    try {
      execFileSync('screencapture', ['-x', '-o', `-l${id}`, out], { stdio: 'ignore', timeout: 15000 })
      return existsSync(out) ? out : null
    } catch {
      return null
    }
  }
  let mark = mac.lines.length
  mac.send('focus off')
  const away = await mac.waitFor('focus', (e) => e.focused === '0', 5000, mark)
  h.check('the app takes "focus off" (away from the window)', !!away)

  const hello = `hello from the web ${RUN}`
  await h.say(alice, hello)
  const got = await mac.waitFor('chat', (e) => e.scope === 'channel' && e.from === alice.name && e.text === underscored(hello), 15000, mark)
  h.check(`the app reports ${alice.name}'s channel message`, !!got, got?.line ?? '')
  const cue = await mac.waitFor('sound', (e) => e.kind === 'message', 5000, mark)
  h.check('the app plays the message cue while away', !!cue)

  const mention = `are you there @${mac.name}?`
  await h.say(alice, mention)
  const mentioned = await mac.waitFor('notify', (e) => e.kind === 'mention' && e.from === alice.name, 15000, mark)
  h.check(`a line mentioning the app notifies (kind=mention)`, !!mentioned)

  await alice.page.locator('.members .member', { hasText: mac.name }).first().click({ button: 'right' })
  await alice.page.locator('[data-context-menu] [role=menuitem]', { hasText: 'Send direct message' }).first().click()
  const secret = `just between us ${RUN}`
  await h.say(alice, secret)
  const dm = await mac.waitFor('chat', (e) => e.scope === 'direct' && e.from === alice.name && e.text === underscored(secret), 15000, mark)
  h.check(`the app reports ${alice.name}'s direct message`, !!dm, dm?.line ?? '')
  const dmNote = await mac.waitFor('notify', (e) => e.kind === 'direct' && e.from === alice.name, 5000, mark)
  h.check('the direct message notifies (kind=direct)', !!dmNote)
  const unread = await mac.waitFor('unread', (e) => Number(e.room) >= 2 && Number(e.direct) >= 1, 5000, mark)
  h.check('the unread counts follow (channel and direct)', !!unread, unread?.line ?? '')
  const badge = await mac.waitFor('badge', (e) => Number(e.count) >= 3, 5000, mark)
  h.check('the dock badge shows the unread count', !!badge, badge?.line ?? '')
  await sleep(300)
  shot('chat-unread')

  mark = mac.lines.length
  mac.send('focus on')
  const read = await mac.waitFor('unread', (e) => e.room === '0' && e.direct === '1', 5000, mark)
  h.check('back in the window, the channel chat is read and the direct message still waits', !!read)

  const fromMac = `hello from the mac ${RUN}`
  mac.send(`say ${fromMac}`)
  const sent = await mac.waitFor('sent', (e) => e.scope === 'channel' && e.text === underscored(fromMac), 10000, mark)
  h.check('the app sends to its channel', !!sent)
  const webGot = await alice.page
    .waitForFunction((m) => document.body.innerText.includes(m), fromMac, { timeout: 15000 })
    .then(() => true)
    .catch(() => false)
  h.check(`${alice.name} receives the app's channel message`, webGot)

  const reply = `a direct reply ${RUN}`
  mac.send(`dm ${alice.name} ${reply}`)
  const sentDm = await mac.waitFor('sent', (e) => e.scope === 'direct' && e.text === underscored(reply), 10000, mark)
  h.check('the app sends a direct message', !!sentDm)
  const webDm = await alice.page
    .waitForFunction((m) => [...document.querySelectorAll('.conv-msg.is-direct')].some((el) => el.innerText.includes(m)), reply, { timeout: 15000 })
    .then(() => true)
    .catch(() => false)
  h.check(`${alice.name} receives it as a direct message`, webDm)
  const cleared = await mac.waitFor('badge', (e) => e.count === '0', 5000, mark)
  h.check('opening the direct conversation clears the badge', !!cleared)
  await sleep(300)
  const s2 = shot('chat-direct')
  h.check('screenshots of the chat', !!s2, s2 ?? 'screencapture failed')
  mac.send('focus auto')
  await alice.page.locator('.conv-target__clear').first().click().catch(() => undefined)
}
// ─────────────────────────────────────────────────────────────── lane 3.1: chat

/** One app instance in test mode, with its stdout parsed into events. */
class NativeApp {
  constructor(h, { name, address, transport, label }) {
    this.h = h
    this.name = name
    this.label = label
    this.record = join(mkdtempSync(join(tmpdir(), 'neo-mac-e2e-')), `${label}.wav`)
    this.lines = []
    this.waiters = []
    this.exit = null
    const env = {
      ...process.env,
      NEO_TEST_JOIN: address,
      NEO_TEST_NAME: name,
      NEO_TEST_TOFU: 'accept',
      NEO_TEST_TONE_HZ: String(TONE_HZ),
      NEO_TEST_RECORD: this.record,
      NEO_APPEARANCE: 'light',
      NEO_FRAME: '40,40,960,640',
    }
    if (transport) env.NEO_TEST_TRANSPORT = transport
    this.proc = spawn(APP, [], { env, stdio: ['pipe', 'pipe', 'pipe'] })
    this.exited = new Promise((resolve) => {
      this.proc.on('exit', (code, signal) => {
        this.exit = { code, signal }
        resolve(this.exit)
      })
    })
    let buf = ''
    this.proc.stdout.on('data', (d) => {
      buf += d.toString()
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        this.onLine(line)
      }
    })
    this.stderr = []
    this.proc.stderr.on('data', (d) => this.stderr.push(...d.toString().split('\n').filter(Boolean)))
  }

  onLine(line) {
    if (!line.startsWith('neotest ')) return
    const [, word, ...rest] = line.split(' ')
    const ev = { word, line, at: Date.now() }
    for (const kv of rest) {
      const j = kv.indexOf('=')
      if (j > 0) ev[kv.slice(0, j)] = kv.slice(j + 1)
    }
    if (process.env.E2E_VERBOSE) console.log(`      [${this.label}] ${line}`)
    this.lines.push(ev)
    this.waiters = this.waiters.filter((w) => {
      if (ev.word !== w.word || !w.pred(ev)) return true
      w.resolve(ev)
      return false
    })
  }

  /** The first event `word` matching `pred` from index `from` on (or arriving within `ms`), or null. */
  waitFor(word, pred = () => true, ms = 30000, from = 0) {
    const seen = this.lines.slice(from).find((e) => e.word === word && pred(e))
    if (seen) return Promise.resolve(seen)
    return new Promise((resolve) => {
      const w = { word, pred, resolve }
      this.waiters.push(w)
      setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w)
        resolve(null)
      }, ms)
    })
  }

  /** Wait for an event that arrives after now. */
  next(word, pred, ms) {
    return this.waitFor(word, pred, ms, this.lines.length)
  }

  send(cmd) {
    this.proc.stdin.write(`${cmd}\n`)
  }

  get window() {
    return this.lines.find((e) => e.word === 'window')?.id
  }

  /** Ask it to quit; kill it if it does not within `ms`. */
  async quit(ms = 15000) {
    if (this.exit) return this.exit
    this.send('quit')
    const r = await Promise.race([this.exited, sleep(ms).then(() => null)])
    if (r) return r
    this.proc.kill('SIGKILL')
    await this.exited
    return { code: null, signal: 'SIGKILL (did not quit)' }
  }

  /** screencapture of the app's main window into .gate/logs/macos-e2e/<name>.png. */
  screenshot(name) {
    const id = this.window
    if (!id) return null
    mkdirSync(SHOTS, { recursive: true })
    const out = join(SHOTS, `${name}.png`)
    try {
      execFileSync('screencapture', ['-x', '-o', `-l${id}`, out], { stdio: 'ignore', timeout: 15000 })
      return existsSync(out) ? out : null
    } catch {
      return null
    }
  }

  /**
   * Goertzel over the last `seconds` of what the app recorded: per
   * frequency, the 90th percentile over 20 ms frames of the tone against
   * the spectrum around it (the fixtures are gated, so most frames of a
   * window may be gaps), and the window's RMS.
   */
  heard(freqs, seconds = 4) {
    if (!existsSync(this.record)) return { error: 'no recording' }
    const d = readFileSync(this.record)
    if (d.length <= 44) return { error: 'empty recording' }
    const rate = d.readUInt32LE(24)
    const n = Math.floor((d.length - 44) / 4)
    const take = Math.min(n, Math.floor(rate * seconds))
    const x = new Float32Array(take)
    for (let i = 0; i < take; i++) x[i] = d.readFloatLE(44 + (n - take + i) * 4)
    return { rate, rms: rms(x), ...measure(x, rate, freqs) }
  }

  /** Poll heard() until a frequency stands out (p90 >= 8 and audible), up to `ms`. */
  async hears(freqs, ms) {
    const deadline = Date.now() + ms
    let best = null
    while (Date.now() < deadline) {
      const r = this.heard(freqs)
      if (!r.error) {
        const top = Math.max(...freqs.map((f) => r.ratios[f].p90))
        if (!best || top > best.top) best = { ...r, top }
        if (top >= 8 && r.rms > 0.002) return { ...r, top, heard: true }
      }
      await sleep(500)
    }
    return { ...(best ?? { top: 0, rms: 0 }), heard: false }
  }
}

// lane 3.5: avatars and comments ─────────────────────────────────────────────
const LANE35_SHOTS = join(root, '.gate/logs/macos-lane3-5')

/** Poll `fn` until it returns truthy (or `within` ms pass); the last value. */
async function until(fn, within = 15000, every = 250) {
  const end = Date.now() + within
  let v
  while (Date.now() < end) {
    v = await fn().catch(() => undefined)
    if (v) return v
    await sleep(every)
  }
  return v
}

/** A picture drawn in the page (confetti on a gradient), encoded as `type`: the bytes. */
async function drawnPicture(page, { w, h, type, seed = 7 }) {
  const b64 = await page.evaluate(
    async ({ w, h, type, seed }) => {
      const c = document.createElement('canvas')
      c.width = w
      c.height = h
      const g = c.getContext('2d')
      const grad = g.createLinearGradient(0, 0, w, h)
      grad.addColorStop(0, '#f28c38')
      grad.addColorStop(1, '#5865f2')
      g.fillStyle = grad
      g.fillRect(0, 0, w, h)
      let s = seed
      const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
      for (let i = 0; i < 300; i++) {
        g.fillStyle = `hsl(${rnd() * 360} 70% ${40 + rnd() * 30}%)`
        g.beginPath()
        g.arc(rnd() * w, rnd() * h, 4 + rnd() * 30, 0, Math.PI * 2)
        g.fill()
      }
      const blob = await new Promise((r) => c.toBlob(r, type, 0.92))
      const bytes = new Uint8Array(await blob.arrayBuffer())
      let out = ''
      for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      return btoa(out)
    },
    { w, h, type, seed },
  )
  return Buffer.from(b64, 'base64')
}

/** A user as the web client knows it: avatar and comment hashes as hex. */
function webUser(peer, name) {
  return peer.page.evaluate((n) => {
    const u = (window.mumbleNeo?.getUsers() ?? []).find((x) => x.name === n)
    if (!u) return null
    const hex = (b) => (b && b.length ? [...b].map((x) => x.toString(16).padStart(2, '0')).join('') : '')
    return { session: u.session, avatar: hex(u.avatarHash), comment: u.comment ?? '', commentHash: hex(u.commentHash) }
  }, name)
}

/** A screenshot of the app copied into the lane's folder. */
function lane35Shot(app, name) {
  const p = app.screenshot(`lane3-5-${name}`)
  if (!p) return null
  mkdirSync(LANE35_SHOTS, { recursive: true })
  const out = join(LANE35_SHOTS, `${name}.png`)
  copyFileSync(p, out)
  return out
}

async function lane35AvatarsAndComments(h, launch) {
  console.log('\n  5. Avatars and comments (lane 3.5)')
  const dana = await h.join({ name: `dana${RUN}` })
  try {
    // dana sets her avatar the way a person does: the voice bar's photo menu.
    const p = dana.page
    const jpeg = await drawnPicture(p, { w: 900, h: 600, type: 'image/jpeg' })
    await p.locator('footer[aria-label="Your voice"] button[aria-label="Your profile photo"]').click()
    const [fc] = await Promise.all([p.waitForEvent('filechooser', { timeout: 5000 }), p.getByRole('menuitem', { name: 'Change profile photo…' }).click()])
    await fc.setFiles({ name: 'dana.jpg', mimeType: 'image/jpeg', buffer: jpeg })
    const dialog = p.getByRole('dialog', { name: /avatar/i })
    await dialog.locator('.avatar-crop').waitFor({ timeout: 30000 })
    await until(async () => /^\d+ × \d+ · /.test((await dialog.locator('[data-avatar-readout]').textContent()) ?? ''), 20000)
    await dialog.getByRole('button', { name: 'Upload' }).click()
    const danaHash = (await until(async () => (await webUser(dana, dana.name))?.avatar, 15000)) || ''
    h.check(`${dana.name} sets an avatar in the web client`, danaHash.length === 64, danaHash || 'no avatar hash')

    const mac = launch({ name: `macblob${RUN}`, label: 'blobs' })
    const conn = await mac.waitFor('connected', () => true, 45000)
    h.check('the blobs app connects', !!conn, conn ? `session ${conn.session}` : mac.stderr.slice(-3).join(' | '))
    const got = await mac.waitFor('avatar', (e) => e.name === dana.name, 30000)
    h.check(`the app fetches ${dana.name}'s avatar by its hash and decodes it`, !!got && got.hash === danaHash && got.decoded === '1',
      got ? `hash ${got.hash} bytes ${got.bytes} decoded ${got.decoded}` : 'no avatar event')

    // The app's own avatar: a PNG file through the same pipeline as the dialog.
    const dir = mkdtempSync(join(tmpdir(), 'neo-mac-lane35-'))
    const file = join(dir, 'mac.png')
    writeFileSync(file, await drawnPicture(p, { w: 1200, h: 800, type: 'image/png', seed: 11 }))
    mac.send(`avatar ${file}`)
    const up = await mac.next('avatar-uploaded', () => true, 30000)
    h.check('the app fits and uploads an avatar', !!up && up.hash?.length === 64, up ? `${up.px} px ${up.mime} ${up.bytes} bytes` : mac.lines.filter((e) => e.word === 'error').map((e) => e.line).slice(-2).join(' | '))
    const seenAvatar = await until(async () => (await webUser(dana, mac.name))?.avatar === up?.hash, 15000)
    h.check(`${dana.name} sees the app's avatar (same hash)`, !!seenAvatar)
    const macSession = Number(conn?.session ?? 0)
    const img = await until(() => p.locator(`.members [data-member-session="${macSession}"] img`).count(), 15000)
    h.check(`${dana.name}'s member list shows the app's picture, fetched from the server`, !!img)

    // Comments: a short one inline, a long one as a blob.
    const short = 'Hello from the **Mac** app'
    mac.send(`comment ${short}`)
    const s1 = await mac.next('comment-saved', () => true, 15000)
    h.check('the app saves a short comment inline', s1?.via === 'inline', s1?.line ?? 'no answer')
    const seenShort = await until(async () => (await webUser(dana, mac.name))?.comment === short, 15000)
    h.check(`${dana.name} sees the app's comment`, !!seenShort)
    const long = `A longer comment from the native app, long enough to go up as a comment blob: ${'blob '.repeat(50)}done.`
    mac.send(`comment ${long}`)
    const s2 = await mac.next('comment-saved', () => true, 15000)
    const longHash = createHash('sha256').update(long).digest('hex')
    h.check('the app saves a long comment as a blob', s2?.via === 'blob' && s2?.hash === longHash, s2?.line ?? 'no answer')
    const seenLong = await until(async () => (await webUser(dana, mac.name))?.commentHash === longHash, 15000)
    h.check(`${dana.name} sees the long comment by its hash`, !!seenLong)

    // Screenshots: dana's picture in the sidebar and her card; the dialogs.
    mac.send(`inspect ${dana.name}`)
    await mac.next('inspect', () => true, 5000)
    await sleep(800)
    const s = lane35Shot(mac, 'avatars-live')
    h.check('screenshot: avatars in the app', !!s, s ?? 'screencapture failed')
    mac.send(`inspect ${mac.name}`)
    await sleep(800)
    lane35Shot(mac, 'own-card-live')
    mac.send(`avatar-dialog ${file}`)
    await mac.next('dialog', (e) => e.kind === 'avatar', 5000)
    await sleep(1500)
    lane35Shot(mac, 'avatar-dialog-live')
    mac.send('close-dialog')
    await sleep(1000)
    mac.send('comment-dialog')
    await sleep(1000)
    lane35Shot(mac, 'comment-dialog-live')
    mac.send('close-dialog')
    await sleep(1000) // the sheet's close animation: AppKit does not terminate under a sheet
    const q = await mac.quit()
    h.check('the blobs app quits cleanly on "quit"', q.code === 0, `exit ${q.code ?? q.signal}`)
  } finally {
    await dana.close()
  }
}
// ── end lane 3.5 ──────────────────────────────────────────────────────────

function rms(x) {
  let s = 0
  for (const v of x) s += v * v
  return Math.sqrt(s / Math.max(1, x.length))
}

function goertzel(x, from, len, f, rate) {
  const w = (2 * Math.PI * f) / rate
  const c = 2 * Math.cos(w)
  let s1 = 0
  let s2 = 0
  for (let i = from; i < from + len; i++) {
    const s = x[i] + c * s1 - s2
    s2 = s1
    s1 = s
  }
  return Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - c * s1 * s2))
}

/** Per frequency: median and p90 over 20 ms frames of tone / median of ±100..200 Hz. */
function measure(x, rate, freqs) {
  const len = Math.floor(rate * 0.02)
  const per = Object.fromEntries(freqs.map((f) => [f, []]))
  for (let from = 0; from + len <= x.length; from += len) {
    for (const f of freqs) {
      const ref = [-200, -150, -100, 100, 150, 200].map((d) => goertzel(x, from, len, f + d, rate)).sort((a, b) => a - b)
      per[f].push(goertzel(x, from, len, f, rate) / Math.max(1e-9, (ref[2] + ref[3]) / 2))
    }
  }
  const q = (v, p) => (v.length ? [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * p))] : 0)
  return { ratios: Object.fromEntries(freqs.map((f) => [f, { median: q(per[f], 0.5), p90: q(per[f], 0.9) }])) }
}

const fmt = (r, freqs) => (r.error ? r.error : `${freqs.map((f) => `${f} Hz p90 ${r.ratios?.[f]?.p90?.toFixed(1)}x`).join(', ')}, rms ${r.rms?.toFixed(4)}`)

/** After a failed hearing check: what both sides say, for the log. */
async function explain(peer, app) {
  const e2ee = await e2eeStats(peer).catch(() => null)
  const speakers = await peer.speakers().catch(() => null)
  console.log(`      ${peer.name} e2ee: ${JSON.stringify(e2ee)}`)
  console.log(`      ${peer.name} speakers: ${JSON.stringify(speakers)}`)
  console.log(`      ${app.label} last stats: ${app.lines.filter((e) => e.word === 'stats').slice(-2).map((e) => e.line).join(' | ')}`)
  console.log(`      ${app.label} stderr: ${app.stderr.slice(-5).join(' | ')}`)
}

async function main() {
  if (process.env.MACOS_GATE !== '1') {
    console.log('SKIP: the macOS end-to-end suite runs only in the mumble-neo-mac VM (MACOS_GATE=1)')
    process.exit(2)
  }
  if (!existsSync(APP)) {
    console.error(`SKIP: ${APP} does not exist; run: make macos`)
    process.exit(2)
  }
  const h = new Harness(args)
  await h.requireServer()
  const ctl = serverCtl()
  if (!ctl) {
    console.error('SKIP: e2e-voice needs E2E_SERVER_CTL; run it through web/integration/run.sh')
    process.exit(2)
  }
  const address = new URL(h.url).host
  const apps = []
  const launch = (o) => {
    const a = new NativeApp(h, { address, ...o })
    apps.push(a)
    return a
  }
  const quitAll = async () => {
    for (const a of apps) {
      if (a.exit) continue
      const r = await a.quit()
      h.check(`${a.label}: the app quits cleanly on "quit"`, r.code === 0, `exit ${r.code ?? r.signal}`)
    }
  }
  console.log(`macOS app e2e against ${h.url} (app: ${APP})`)

  // A second channel for the whisper step: the server's admin command, on its
  // data directory, while it is stopped.
  const dataDir = join(dirname(process.env.E2E_SERVER_CTL), 'data')
  ctl('kill')
  execFileSync(join(root, 'server/bin/mumble-neo'), ['admin', 'channel', 'Side', '-data-dir', dataDir], { stdio: 'ignore' })
  ctl('start')
  await h.requireServer()

  try {
    // ── 1. QUIC ────────────────────────────────────────────────────────────
    console.log('\n  1. QUIC: the app and a web client in Root')
    const alice = await h.join({ name: `alice${RUN}`, voice: 'alice', beforeGoto: NO_DENOISE })
    const mac = launch({ name: `mac${RUN}`, label: 'quic' })
    const untrusted = await mac.waitFor('untrusted', () => true, 30000)
    h.check('the app asks about the self-signed certificate (TOFU)', !!untrusted && untrusted.changed === '0', untrusted?.fingerprint ?? 'no question')
    const conn = await mac.waitFor('connected', () => true, 45000)
    h.check('the app connects after trusting it', !!conn, conn ? `session ${conn.session}` : mac.stderr.slice(-3).join(' | '))
    h.check('the app is on QUIC', conn?.transport === 'quic', `transport=${conn?.transport}`)
    const sees = await h.seesAll(alice, [mac.name])
    h.check(`${alice.name} lists the app's user`, sees.ok)
    const macSession = Number(conn?.session ?? 0)
    const aliceUser = await mac.waitFor('user', (e) => e.name === alice.name, 15000)
    h.check(`the app lists ${alice.name}`, !!aliceUser)

    const webHears = await h.hearPeer(alice, { name: mac.name, signature: [TONE_HZ], voice: 'mac' }, args.settle)
    h.check(`${alice.name} hears the app's ${TONE_HZ} Hz tone in its session`, webHears.heard, `ratio ${webHears.ratio.toFixed(1)}, session ${webHears.session} (app ${macSession})`)
    const macHears = await mac.hears(ALICE, args.settle)
    h.check(`the app hears ${alice.name} (Goertzel on its recording)`, macHears.heard, fmt(macHears, ALICE))
    const ring = await mac.waitFor('talking', (e) => e.name === alice.name && e.on === '1', 10000)
    h.check(`the app shows ${alice.name} talking`, !!ring, ring ? `context ${ring.context}` : '')
    await sleep(300)
    const shot = mac.screenshot('live-join-quic')
    h.check('screenshot of the live join', !!shot, shot ?? 'screencapture failed')
    await checkServerSawCiphertext(h, alice, { name: mac.name, signature: [TONE_HZ] }, macSession, { label: "the app's voice" })
    await checkServerSawCiphertext(h, alice, alice, await sessionOf(alice, alice.name), { label: `${alice.name}'s voice` })
    // lane 3.1: chat
    await chatStep(h, alice, mac)
    await alice.close()

    // ── 2. Whisper ─────────────────────────────────────────────────────────
    console.log('\n  2. Whisper: the app in Side whispers to a web client in Root')
    const bob = await h.join({ name: `bob${RUN}`, voice: 'bob', beforeGoto: NO_DENOISE })
    await mac.waitFor('user', (e) => e.name === bob.name, 15000)
    const bobHearsRoot = await h.hearPeer(bob, { name: mac.name, signature: [TONE_HZ], voice: 'mac' }, args.settle)
    h.check(`${bob.name} hears the app in Root`, bobHearsRoot.heard, `ratio ${bobHearsRoot.ratio.toFixed(1)}`)
    let mark = mac.lines.length
    mac.send('channel Side')
    const moved = await mac.waitFor('channel', (e) => e.name === 'Side', 10000, mark)
    h.check('the app moves to Side', !!moved)
    // The move as bob sees it, then a moment for what was in flight and in
    // bob's playout buffer to drain: silence is a claim over the window after.
    await bob.page
      .waitForFunction((n) => {
        const users = window.mumbleNeo?.getUsers() ?? []
        const m = users.find((u) => u.name === n)
        return m && m.channel !== 0
      }, mac.name, { timeout: 10000 })
      .catch(() => undefined)
    await sleep(1500)
    const quiet = await h.waitForSilence(bob, { name: mac.name, signature: [TONE_HZ] }, 4000)
    h.check(`${bob.name} no longer hears the app from another channel`, quiet.silent, `peak rms ${quiet.peakRms.toFixed(3)}`)
    mac.send(`whisper ${bob.name}`)
    const target = await mac.next('target', (e) => e.id === '1', 10000)
    h.check('the app sets voice target 1 to bob', !!target, target ? `sessions ${target.sessions}` : '')
    const whisper = await h.hearPeer(bob, { name: mac.name, signature: [TONE_HZ], voice: 'mac' }, args.settle)
    if (!h.check(`${bob.name} hears the app's whisper from Side`, whisper.heard, `ratio ${whisper.ratio.toFixed(1)}`)) await explain(bob, mac)
    mac.screenshot('whisper')
    mac.send('whisper off')

    // lane 3.3: shout, listening, local volume. The app is in Side, bob in Root.
    {
      console.log('\n  2b. Shout into Root from Side; listening to Root; local volume 0 silences bob')
      const quietFor = async (app, freqs, ms) => {
        const deadline = Date.now() + ms
        let r = null
        while (Date.now() < deadline) {
          r = app.heard(freqs, 2.5)
          if (!r.error && (r.rms < 0.001 || Math.max(...freqs.map((f) => r.ratios[f].p90)) < 3)) return { ...r, silent: true }
          await sleep(500)
        }
        return { ...(r ?? {}), silent: false }
      }
      mark = mac.lines.length
      mac.send('shout Root')
      const shout = await mac.waitFor('target', (e) => e.channel === '0', 10000, mark)
      h.check('the app latches a voice target for the Root channel (shout)', !!shout, shout ? `target ${shout.id}` : '')
      const heardShout = await h.hearPeer(bob, { name: mac.name, signature: [TONE_HZ], voice: 'mac' }, args.settle)
      if (!h.check(`${bob.name} hears the app's shout into Root from Side`, heardShout.heard, `ratio ${heardShout.ratio.toFixed(1)}`)) await explain(bob, mac)
      mac.screenshot('lane3-3-shout')
      mac.send('shout off')
      // A voice-target key (AppModel.startWhisper, the API the hotkeys call).
      mark = mac.lines.length
      mac.send(`hold ${shout?.id ?? 2}`)
      const held = await mac.waitFor('transmit', () => true, 5000, mark)
      h.check('holding the target key transmits to it', held?.target === String(shout?.id ?? 2), `target ${held?.target}`)
      mark = mac.lines.length
      mac.send('release')
      const released = await mac.waitFor('transmit', () => true, 5000, mark)
      h.check('releasing it goes back to the channel', released?.target === '0', `target ${released?.target}`)

      const before = await quietFor(mac, BOB, 8000)
      h.check(`from Side the app does not hear ${bob.name}`, before.silent, fmt(before, BOB))
      mark = mac.lines.length
      mac.send('listen Root')
      const listening = await mac.waitFor('listening', (e) => e.channels.split(',').includes('Root'), 10000, mark)
      h.check('the app listens to Root', !!listening)
      const heardListen = await mac.hears(BOB, args.settle)
      h.check(`listening to Root, the app hears ${bob.name} (Goertzel on its recording)`, heardListen.heard, fmt(heardListen, BOB))
      const ctx = await mac.waitFor('talking', (e) => e.name === bob.name && e.on === '1', 5000, mark)
      if (ctx) console.log(`      ${bob.name} talking, context ${ctx.context}`)
      await sleep(300)
      mac.screenshot('lane3-3-listening')

      mark = mac.lines.length
      mac.send(`volume ${bob.name} 0`)
      const vol = await mac.waitFor('volume', () => true, 5000, mark)
      h.check(`the app sets ${bob.name}'s local volume to 0`, vol?.volume === '0.00', vol?.line ?? 'no answer')
      const silenced = await quietFor(mac, BOB, 10000)
      h.check(`local volume 0 silences ${bob.name} in the app's recording`, silenced.silent, fmt(silenced, BOB))
      mac.send(`volume ${bob.name} 1`)
      const back = await mac.hears(BOB, args.settle)
      h.check(`back at 100% the app hears ${bob.name} again`, back.heard, fmt(back, BOB))
      mark = mac.lines.length
      mac.send('unlisten Root')
      const stopped = await mac.waitFor('listening', (e) => e.channels === '-', 10000, mark)
      h.check('the app stops listening to Root', !!stopped)
    }
    // end lane 3.3

    // ── 3. Server restart ──────────────────────────────────────────────────
    console.log('\n  3. Server restart while the app is in Side and self-muted')
    mark = mac.lines.length
    mac.send('mute on')
    await sleep(1000)
    const before = mac.lines.length
    ctl('restart')
    const lost = await mac.waitFor('status', (e) => e.phase === 'reconnecting', 30000, before)
    h.check('the app notices the server went away', !!lost)
    const back = await mac.waitFor('connected', () => true, 60000, before)
    h.check('the app reconnects by itself', !!back, back ? `session ${back.session}` : '')
    const restored = await mac.waitFor('channel', (e) => e.name === 'Side', 20000, before)
    h.check('its restore puts it back in Side', !!restored)
    const bobBack = await h.connected(bob, 60000)
    h.check(`${bob.name} reconnects too`, bobBack)
    const mutedSeen = await bob.page
      .waitForFunction((n) => (window.mumbleNeo?.getUsers() ?? []).some((u) => u.name === n && u.selfMute), mac.name, { timeout: 20000 })
      .then(() => true)
      .catch(() => false)
    h.check(`its restore re-applies its self-mute (as ${bob.name} sees it)`, mutedSeen)
    mac.send('mute off')
    mark = mac.lines.length
    mac.send('channel Root')
    await mac.waitFor('channel', (e) => e.name === 'Root', 10000, mark)
    const again = await h.hearPeer(bob, { name: mac.name, signature: [TONE_HZ], voice: 'mac' }, args.settle)
    if (!h.check(`after the restart ${bob.name} hears the app again`, again.heard, `ratio ${again.ratio.toFixed(1)}`)) await explain(bob, mac)
    const macAgain = await mac.hears(BOB, args.settle)
    h.check(`after the restart the app hears ${bob.name} again`, macAgain.heard, fmt(macAgain, BOB))
    await bob.close()
    const q1 = await mac.quit()
    h.check('the QUIC app quits cleanly on "quit"', q1.code === 0, `exit ${q1.code ?? q1.signal}`)

    // ── 4. Relay ───────────────────────────────────────────────────────────
    console.log('\n  4. Relay forced on both sides')
    // A fresh capture: sessions restarted with the server.
    try {
      if (process.env.E2E_VOICE_TAP) writeFileSync(process.env.E2E_VOICE_TAP, '')
    } catch {
      /* the server recreates it */
    }
    const carol = await h.join({ name: `alicerelay${RUN}`, voice: 'alice', query: '?transport=relay', beforeGoto: NO_DENOISE })
    const relay = launch({ name: `macrelay${RUN}`, label: 'relay', transport: 'relay' })
    const rconn = await relay.waitFor('connected', () => true, 45000)
    h.check('the relay app connects', !!rconn, rconn ? `session ${rconn.session}` : relay.stderr.slice(-3).join(' | '))
    h.check('the app reports the relay (forced)', rconn?.transport === 'relay', `transport=${rconn?.transport} fallback=${rconn?.fallback}`)
    const webRelay = await carol.page
      .waitForFunction(() => window.__mumbleNeo?.stats?.transport === 'relay', null, { timeout: 20000 })
      .then(() => true)
      .catch(() => false)
    h.check(`${carol.name} is on the relay`, webRelay)
    await h.seesAll(carol, [relay.name])
    const r1 = await h.hearPeer(carol, { name: relay.name, signature: [TONE_HZ], voice: 'mac' }, args.settle)
    h.check(`${carol.name} hears the app over the relay`, r1.heard, `ratio ${r1.ratio.toFixed(1)}`)
    const r2 = await relay.hears(ALICE, args.settle)
    h.check(`the app hears ${carol.name} over the relay`, r2.heard, fmt(r2, ALICE))
    const rring = await relay.waitFor('talking', (e) => e.name === carol.name && e.on === '1', 10000)
    h.check(`the app shows ${carol.name} talking`, !!rring)
    relay.screenshot('live-join-relay')
    await checkServerSawCiphertext(h, carol, { name: relay.name, signature: [TONE_HZ] }, Number(rconn?.session ?? 0), { label: "the app's voice over the relay" })
    await checkServerSawCiphertext(h, carol, carol, await sessionOf(carol, carol.name), { label: `${carol.name}'s voice over the relay` })

    // lane 3.4: identity, link codes and the admin token ──────────────────
    // The app registers (a web client sees it registered), creates a link
    // code that a web browser redeems on its join form (the browser becomes
    // the app's account, replacing the app's session), and a second app
    // joining with the admin bootstrap token is an admin. Screenshots of the
    // identity, server info, encryption and user info sheets.
    {
      console.log('\n  lane 3.4: identity: register, link a browser with a code, the admin token')
      /** screencapture of one window (a dialog sheet) into SHOTS. */
      const shotWindow = (id, name) => {
        if (!id || id === '-') return null
        mkdirSync(SHOTS, { recursive: true })
        const out = join(SHOTS, `${name}.png`)
        try {
          execFileSync('screencapture', ['-x', '-o', `-l${id}`, out], { stdio: 'ignore', timeout: 15000 })
          return existsSync(out) ? out : null
        } catch {
          return null
        }
      }
      /** The web peer's own user (by its identity fingerprint), or null. */
      const webSelf = (peer) =>
        peer.page.evaluate(() => {
          const fp = window.__mumbleNeo?.identity?.fingerprint
          const u = (window.mumbleNeo?.getUsers() ?? []).find((x) => x.fingerprint === fp)
          return u ? { name: u.name, userId: u.userId ?? null } : null
        })
      const registeredSeen = (peer, name) =>
        peer.page
          .waitForFunction((n) => (window.mumbleNeo?.getUsers() ?? []).some((u) => u.name === n && u.userId !== undefined), name, { timeout: 15000 })
          .then(() => true)
          .catch(() => false)

      const watcher = await h.join({ name: `dave${RUN}`, beforeGoto: NO_DENOISE })
      const idApp = launch({ name: `macid${RUN}`, label: 'identity' })
      const idConn = await idApp.waitFor('connected', () => true, 45000)
      h.check('the identity app connects', !!idConn, idConn ? `session ${idConn.session}` : idApp.stderr.slice(-3).join(' | '))
      const self0 = await idApp.waitFor('self', () => true, 15000)
      h.check('it starts unregistered', self0?.registered === '0', self0?.line ?? 'no self line')
      await h.seesAll(watcher, [idApp.name])

      idApp.send('register')
      const reg = await idApp.waitFor('self', (e) => e.registered === '1', 15000)
      h.check('the app registers itself', !!reg, reg ? `user_id ${reg.user_id}` : '')
      h.check(`${watcher.name} sees the app registered`, await registeredSeen(watcher, idApp.name))
      idApp.send('keys')
      const keys = await idApp.next('keys', () => true, 10000)
      h.check("the account's key list holds the app's key", keys?.count === '1' && keys?.this === '1', keys?.line ?? 'no answer')

      idApp.send('linkcode')
      const lc = await idApp.next('linkcode', () => true, 10000)
      h.check('the app creates a link code', !!lc?.code, lc ? `${lc.code}, expires in ${lc.expires_in} s` : '')
      if (lc?.code) {
        // The join form's "Admin token or account link code" takes it.
        const mark34 = idApp.lines.length
        const linked = await h.join({ name: `erin${RUN}`, adminToken: lc.code })
        let me = null
        for (let i = 0; i < 40 && !me?.userId; i++) {
          me = await webSelf(linked).catch(() => null)
          if (!me?.userId) await sleep(250)
        }
        h.check('the browser that redeemed the code joins as the app\'s account', me?.userId === Number(reg?.user_id) && me?.name === idApp.name,
          `web self ${JSON.stringify(me)}, app user_id ${reg?.user_id}`)
        const replaced = await idApp.waitFor('status', (e) => e.error === 'session-replaced', 15000, mark34)
        h.check('the app\'s session is replaced by the linked browser', !!replaced, replaced?.line ?? '')
        await linked.close()
      }
      const q34 = await idApp.quit()
      h.check('the identity app quits cleanly on "quit"', q34.code === 0, `exit ${q34.code ?? q34.signal}`)

      const token = process.env.E2E_ADMIN_TOKEN
      if (!token) {
        h.check('the admin bootstrap token is known (E2E_ADMIN_TOKEN)', false, 'run.sh did not export it')
      } else {
        process.env.NEO_TEST_ADMIN_TOKEN = token
        const adminApp = launch({ name: `macadmin${RUN}`, label: 'admin' })
        delete process.env.NEO_TEST_ADMIN_TOKEN
        const aconn = await adminApp.waitFor('connected', () => true, 45000)
        h.check('the app joins with the admin token', !!aconn, aconn ? `session ${aconn.session}` : adminApp.stderr.slice(-3).join(' | '))
        const aself = await adminApp.waitFor('self', (e) => e.registered === '1', 15000)
        h.check('the admin token registers the app', !!aself, aself?.line ?? '')
        adminApp.send('admin')
        const adm = await adminApp.next('admin', () => true, 10000)
        h.check('the admin token makes the app admin (Register, Ban, the user list)',
          adm?.register === '1' && adm?.ban === '1' && adm?.userlist === 'ok', adm?.line ?? 'no answer')
        h.check(`${watcher.name} sees the admin app registered`, await registeredSeen(watcher, adminApp.name))

        // The sheets, for the record (user info after a few polls, for its charts).
        for (const [cmd, shot, wait] of [
          ['identity', 'lane34-identity', 1500],
          ['serverInfo', 'lane34-server-info', 1000],
          ['encryption', 'lane34-encryption', 1000],
          [`userInfo ${watcher.name}`, 'lane34-user-info', 7000],
        ]) {
          adminApp.send(`dialog ${cmd}`)
          const d = await adminApp.next('dialog', (e) => e.kind !== 'off', 10000)
          await sleep(wait)
          const file = shotWindow(d?.window, shot)
          h.check(`screenshot of the ${cmd.split(' ')[0]} sheet`, !!file, file ?? `window ${d?.window}`)
          adminApp.send('dialog off')
          await adminApp.next('dialog', (e) => e.kind === 'off', 5000)
          await sleep(500)
        }
        const qa = await adminApp.quit()
        h.check('the admin app quits cleanly on "quit"', qa.code === 0, `exit ${qa.code ?? qa.signal}`)
      }
      await watcher.close()
    }
    // lane 3.5: avatars and comments
    await lane35AvatarsAndComments(h, launch)
    // lane 3.2: voice controls ─────────────────────────────────────────────
    // 5. Push to talk, mute and deafen, against a fresh web client. Push to
    // talk goes through test mode's "ptt down|up", the path the global key's
    // Carbon events take (TransmitKeys.pushToTalk): real key events cannot be
    // injected reliably into the VM.
    console.log('\n  5. Voice controls: push to talk, mute, deafen')
    {
      // Not dave${RUN}: the identity step's watcher had that name, and a closed
      // page's session can stay on the server for a while.
      const dave = await h.join({ name: `vic${RUN}`, voice: 'bob', beforeGoto: NO_DENOISE })
      const vc = launch({ name: `macvc${RUN}`, label: 'voice' })
      const vconn = await vc.waitFor('connected', () => true, 45000)
      h.check('the voice-controls app connects', !!vconn, vconn ? `session ${vconn.session}` : vc.stderr.slice(-3).join(' | '))
      await h.seesAll(dave, [vc.name])
      await vc.waitFor('user', (e) => e.name === dave.name, 15000)
      const src = { name: vc.name, signature: [TONE_HZ], voice: 'mac' }
      /** dave sees the app's user with these flags ({ selfMute, selfDeaf }). */
      const userState = (want, ms = 10000) =>
        dave.page
          .waitForFunction(
            ([n, w]) => (window.mumbleNeo?.getUsers() ?? []).some((u) => u.name === n && Object.entries(w).every(([k, v]) => !!u[k] === v)),
            [vc.name, want],
            { timeout: ms },
          )
          .then(() => true)
          .catch(() => false)
      /**
       * Silence at dave from the app, after what was in flight drained: 3 s,
       * since under load (a 440 ms round trip was seen in the VM) the tail of
       * the voice and dave's playout buffer can outlast 1.5 s.
       */
      const silentAtDave = async () => {
        await sleep(3000)
        return h.waitForSilence(dave, src, 4000)
      }

      const vad = await h.hearPeer(dave, src, args.settle)
      h.check(`${dave.name} hears the app in voice activity`, vad.heard, `ratio ${vad.ratio.toFixed(1)}`)

      vc.send('mode ptt')
      h.check('the app switches to push to talk', !!(await vc.next('mode', (e) => e.mode === 'ptt', 5000)))
      const up1 = await silentAtDave()
      h.check(`push to talk, key up: ${dave.name} hears nothing`, up1.silent, `peak rms ${up1.peakRms.toFixed(3)}`)
      vc.send('ptt down')
      const down = await vc.next('ptt', (e) => e.down === '1', 5000)
      h.check('"ptt down" holds the push-to-talk input', !!down)
      const pttHeard = await h.hearPeer(dave, src, args.settle)
      if (!h.check(`push to talk, key down: ${dave.name} hears the app`, pttHeard.heard, `ratio ${pttHeard.ratio.toFixed(1)}`)) await explain(dave, vc)
      vc.screenshot('voice-ptt-down')
      vc.send('ptt up')
      h.check('"ptt up" lets go', !!(await vc.next('ptt', (e) => e.down === '0', 5000)))
      const up2 = await silentAtDave()
      h.check(`push to talk, key released: ${dave.name} hears nothing again`, up2.silent, `peak rms ${up2.peakRms.toFixed(3)}`)

      vc.send('mode vad')
      await vc.next('mode', (e) => e.mode === 'vad', 5000)
      const back = await h.hearPeer(dave, src, args.settle)
      h.check(`back in voice activity, ${dave.name} hears the app`, back.heard, `ratio ${back.ratio.toFixed(1)}`)
      vc.send('mute on')
      h.check(`${dave.name} shows the app self-muted`, await userState({ selfMute: true, selfDeaf: false }))
      const muted = await silentAtDave()
      h.check(`muted: ${dave.name} hears nothing from the app`, muted.silent, `peak rms ${muted.peakRms.toFixed(3)}`)
      vc.screenshot('voice-muted')
      vc.send('mute off')
      h.check(`${dave.name} shows the app unmuted`, await userState({ selfMute: false }))
      const unmuted = await h.hearPeer(dave, src, args.settle)
      h.check(`unmuted: ${dave.name} hears the app again`, unmuted.heard, `ratio ${unmuted.ratio.toFixed(1)}`)

      const before = await vc.hears(BOB, args.settle)
      h.check(`the app hears ${dave.name}`, before.heard, fmt(before, BOB))
      vc.send('deaf on')
      h.check(`${dave.name} shows the app deafened (and so muted)`, await userState({ selfDeaf: true, selfMute: true }))
      // The recording can trail real time by seconds in the VM (its virtual
      // output device does not render steadily), so poll for the silence as
      // hears() polls for a tone.
      let deaf = { error: 'not measured' }
      for (const until = Date.now() + args.settle; Date.now() < until; await sleep(300)) {
        deaf = vc.heard(BOB, 1.5)
        if (!deaf.error && deaf.rms < 0.002) break
      }
      h.check(`deafened: the app hears nothing of ${dave.name}`, !deaf.error && deaf.rms < 0.002, fmt(deaf, BOB))
      const deafQuiet = await h.waitForSilence(dave, src, 3000)
      h.check(`deafened: ${dave.name} hears nothing from the app`, deafQuiet.silent, `peak rms ${deafQuiet.peakRms.toFixed(3)}`)
      vc.screenshot('voice-deafened')
      vc.send('deaf off')
      h.check(`${dave.name} shows the app undeafened and unmuted`, await userState({ selfDeaf: false, selfMute: false }))
      const after = await vc.hears(BOB, args.settle)
      h.check(`undeafened: the app hears ${dave.name} again`, after.heard, fmt(after, BOB))
      await dave.close()
      const qv = await vc.quit()
      h.check('the voice-controls app quits cleanly on "quit"', qv.code === 0, `exit ${qv.code ?? qv.signal}`)
    }
  } finally {
    await quitAll()
    for (const a of apps) {
      const errs = a.stderr.filter((l) => /panic|fatal|crash/i.test(l))
      if (errs.length) h.check(`${a.label}: no crash on stderr`, false, errs.slice(0, 3).join(' | '))
    }
  }
  const shots = existsSync(SHOTS) ? execFileSync('ls', [SHOTS]).toString().trim().split('\n').join(', ') : 'none'
  console.log(`\n  screenshots in ${SHOTS}: ${shots}`)
  await h.finish('the macOS app talks to the web client both ways, end-to-end encrypted, over QUIC and the relay, whispers, and recovers from a server restart')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
