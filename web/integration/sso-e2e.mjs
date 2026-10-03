/**
 * Single sign-on, end to end, against a real Pocket ID.
 *
 * The Go suite (gateway/test/integration/sso_test.go) proves the gateway's SSO
 * against an in-process fake provider, with websockets standing in for browsers.
 * This is the other half: the provider people deploy, the gateway binary as
 * shipped, and real Chromiums driving the real UI -- the sign-in button, Pocket
 * ID's passkey ceremony, the locked name, Join, the channel rail, Sign out.
 * Murmur is asked, from outside the gateway, what it actually saw.
 *
 * Checks, in order:
 *   1. required mode: sign-in screen, "Sign in with Pocket ID", passkey, back
 *      signed in, name locked to alice, no password field (the server has one),
 *      Join works and murmur sees alice with a certificate.
 *   2. voice: alice and bob, both signed in, hear each other (by frequency).
 *   3. groups: alice (Pocket ID group "mods") enters the #mods-only channel
 *      from the rail; bob cannot, and his UI says so.
 *   4. persistence: alice is registered on murmur, signs out, signs in again
 *      in a new browser context, and murmur reports the same registered user
 *      with the same certificate -- and again after the gateway restarts.
 *   5. optional mode (gateway restarted on the same data directory): a guest
 *      must type the server password -- a wrong one is a visible error, the
 *      right one joins -- and cannot take alice's name while she is connected.
 *   6. duplicate login: alice in a second browser; the first is told it was
 *      "signed in from another tab or device".
 *   7. sign out returns to the sign-in screen, and /api/me says unauthenticated.
 *
 * Run through sso-e2e.sh, which starts murmur and builds the admin tool.
 */
import { spawn } from 'node:child_process'
import { createWriteStream, mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { chromium } from 'playwright'

import { Harness, sleep } from './harness.mjs'
import { initScript, ATTACH, MEASURE } from './audio.mjs'
import { SIGNATURES } from './wav.mjs'
import { startPocketId, gotoRetrying } from './pocketid/pocketid.mjs'

// ------------------------------------------------------------------- arguments

const argv = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const MURMUR = flag('murmur', '')
const SERVER_PASSWORD = flag('server-password', '')
const GATEWAY_BIN = flag('gateway', '')
const ADMIN_BIN = flag('admin', '')
const WORKDIR = flag('workdir', '')
const TIMEOUT = Number(flag('timeout', 45000))
const SETTLE = Number(flag('settle', 20000))
if (!MURMUR || !SERVER_PASSWORD || !GATEWAY_BIN || !ADMIN_BIN || !WORKDIR || !process.env.MURMUR_SUPW) {
  console.error('usage: run through web/integration/sso-e2e.sh')
  process.exit(1)
}

const PROVIDER = 'Pocket ID'
const MODS_ROOM = 'mods-only'
const DATA_DIR = join(WORKDIR, 'gateway-data')
mkdirSync(DATA_DIR, { recursive: true })

const log = (msg) => console.log(`==> ${msg}`)
const section = (title) => console.log(`\n  ${title}`)

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

async function until(fn, within = TIMEOUT, every = 150) {
  const deadline = Date.now() + within
  let last
  while (Date.now() < deadline) {
    last = await fn()
    if (last) return last
    await sleep(every)
  }
  return last
}

// --------------------------------------------------------------- murmur admin

/** SuperUser, held connected by gateway/test/murmuradmin: one line in, one JSON line out. */
function startAdmin() {
  const child = spawn(ADMIN_BIN, ['-addr', MURMUR], { stdio: ['pipe', 'pipe', 'inherit'], env: process.env })
  const lines = createInterface({ input: child.stdout })
  const waiting = []
  lines.on('line', (line) => {
    const next = waiting.shift()
    if (!next) return
    try {
      next.resolve(JSON.parse(line))
    } catch (err) {
      next.reject(new Error(`murmuradmin said ${line}`))
    }
  })
  child.on('exit', (code) => {
    for (const w of waiting.splice(0)) w.reject(new Error(`murmuradmin exited ${code}`))
  })
  const read = () => new Promise((resolve, reject) => waiting.push({ resolve, reject }))
  const ready = read()
  return {
    ready,
    ask(cmd) {
      const answer = read()
      child.stdin.write(cmd + '\n')
      return answer
    },
    user: (name) => adminAsk(`user ${name}`),
    stop() {
      child.stdin.end('quit\n')
      child.kill()
    },
  }
}
let admin
const adminAsk = (cmd) => admin.ask(cmd)

// --------------------------------------------------------------------- gateway

/** The gateway binary as shipped, configured through flags and the environment. */
function startGateway({ port, mode, idp, label }) {
  const url = `http://localhost:${port}`
  const logPath = join(WORKDIR, `gateway-${label}.log`)
  const out = createWriteStream(logPath)
  const args = [
    '-listen', `127.0.0.1:${port}`,
    '-mumble', MURMUR,
    '-password', SERVER_PASSWORD,
    '-allow-any-server=false',
    '-log-level', 'info',
    '-sso-mode', mode,
    '-oidc-issuer', idp.issuer,
    '-oidc-client-id', idp.clientId,
    '-oidc-redirect-url', `${url}/auth/callback`,
  ]
  const child = spawn(GATEWAY_BIN, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      // The secret and the rest through the environment, as the README says to.
      MUMBLE_NEO_OIDC_CLIENT_SECRET: idp.clientSecret,
      MUMBLE_NEO_OIDC_PROVIDER_NAME: PROVIDER,
      MUMBLE_NEO_DATA_DIR: DATA_DIR,
    },
  })
  child.stdout.pipe(out)
  child.stderr.pipe(out)
  let exited = null
  child.on('exit', (code, sig) => (exited = { code, sig }))
  return {
    url,
    logPath,
    child,
    async ready() {
      const ok = await until(async () => {
        if (exited) return 'exited'
        try {
          const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000) })
          return res.ok ? 'ok' : null
        } catch {
          return null
        }
      }, 20000, 100)
      if (ok !== 'ok') throw new Error(`the gateway did not start (${ok ?? 'timeout'}); see ${logPath}`)
    },
    async stop() {
      if (exited) return
      child.kill('SIGTERM')
      await until(() => exited, 10000, 50)
      if (!exited) child.kill('SIGKILL')
    },
    log: () => readFileSync(logPath, 'utf8'),
    secretLeaked: () => readFileSync(logPath, 'utf8').includes(idp.clientSecret),
  }
}

// --------------------------------------------------------------------- browsers

const BROWSER_ARGS = [
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
  '--no-sandbox',
  '--disable-dev-shm-usage',
]

/** One Chromium per person, each capturing that person's fixture. */
async function launch(h, voice) {
  return chromium.launch({ args: [...BROWSER_ARGS, `--use-file-for-fake-audio-capture=${h.voices[voice]}`] })
}

/** A brand new context (empty cookies and storage) on the gateway's front page. */
async function openApp(browser, url, label) {
  const context = await browser.newContext({ permissions: ['microphone'], viewport: { width: 1280, height: 900 } })
  await context.addInitScript(initScript)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await gotoRetrying(page, url, { waitUntil: 'domcontentloaded' })
  return { label, context, page, errors }
}

/** Press the app's own sign-in button and complete Pocket ID's passkey sign-in. */
async function signInThroughUI(app, idp, user, gwUrl) {
  const button = app.page.getByRole('button', { name: `Sign in with ${PROVIDER}` })
  await button.waitFor({ timeout: TIMEOUT })
  await button.click()
  await idp.signIn(app.page, user)
  await app.page.waitForURL((u) => u.href.startsWith(gwUrl + '/'), { timeout: TIMEOUT })
}

/** The roster tap and frequency measurement the voice harness uses. */
function peerOf(app, name, voice) {
  return {
    ...app,
    name,
    voice,
    signature: SIGNATURES[voice],
    taps: () => app.page.evaluate(ATTACH),
    measure: (freqs) => app.page.evaluate(MEASURE, freqs),
  }
}

const me = (page) =>
  page.evaluate(async () => {
    const res = await fetch('/api/me', { cache: 'no-store' })
    return res.json()
  })

const text = async (locator) => ((await locator.first().innerText({ timeout: 1000 }).catch(() => '')) || '').trim()

/** The visible error, wherever the app put it: the join form's or the banner. */
const visibleError = (page) =>
  text(page.locator('.join-error:visible, .banner.is-error:visible .spacer'))

async function clickJoin(page) {
  await page.locator('button[type=submit]').click({ timeout: TIMEOUT })
}

async function joined(page, within = TIMEOUT) {
  return page
    .waitForSelector('.workspace', { timeout: within })
    .then(() => true)
    .catch(() => false)
}

/** murmur's view of a user, polled until pred holds (or the deadline). */
async function murmurSees(name, pred = (u) => u.found, within = TIMEOUT) {
  return until(async () => {
    const u = await admin.user(name)
    return pred(u) ? u : null
  }, within, 200).then((u) => u ?? admin.user(name))
}

// ------------------------------------------------------------------------ main

async function main() {
  const gwPort = await freePort()
  const gwUrl = `http://localhost:${gwPort}`
  const h = new Harness({ url: gwUrl, timeout: TIMEOUT, settle: SETTLE, voices: ['alice', 'bob'] })
  const browsers = []
  let idp = null
  let gw = null
  const gateways = []

  const dump = async () => {
    for (const g of gateways) {
      console.log(`\n--- gateway output (${g.logPath}) ---`)
      console.log(g.log())
    }
    if (idp) {
      console.log('\n--- pocket-id output ---')
      console.log(await idp.logs())
    }
  }

  try {
    log(`Pocket ID (redirect ${gwUrl}/auth/callback)`)
    idp = await startPocketId({ redirectUris: [`${gwUrl}/auth/callback`], log })
    log(`Pocket ID at ${idp.issuer}, ready in ${idp.timings.total}ms`)

    admin = startAdmin()
    const hello = await admin.ready
    if (!hello.ok) throw new Error(`murmuradmin: ${hello.error}`)
    const room = await adminAsk(`mods-room ${MODS_ROOM}`)
    if (!room.ok) throw new Error(`creating the #mods channel: ${room.error}`)
    log(`murmur: channel ${MODS_ROOM} (id ${room.id}) admits only #mods`)

    gw = startGateway({ port: gwPort, mode: 'required', idp, label: 'required' })
    gateways.push(gw)
    await gw.ready()
    log(`gateway on ${gwUrl}, -sso-mode required`)

    const aliceBrowser = await launch(h, 'alice')
    const bobBrowser = await launch(h, 'bob')
    browsers.push(aliceBrowser, bobBrowser)

    /* ---------------------------------------------- 1. required: sign in -- */
    section('1. required mode: sign in with Pocket ID, then join')
    const a1 = await openApp(aliceBrowser, gwUrl, 'alice#1')
    {
      const button = a1.page.getByRole('button', { name: `Sign in with ${PROVIDER}` })
      const shown = await button.waitFor({ timeout: TIMEOUT }).then(() => true).catch(() => false)
      const form = await a1.page.locator('#display-name, #locked-name, button[type=submit]').count()
      h.check('a fresh browser sees the sign-in screen', shown && form === 0, `button=${shown} form controls=${form}`)
      const anon = await me(a1.page)
      h.check('/api/me before signing in: required, unauthenticated',
        anon.mode === 'required' && anon.authenticated === false && anon.providerName === PROVIDER,
        JSON.stringify(anon))
    }
    await signInThroughUI(a1, idp, 'alice', gwUrl)
    {
      const locked = await a1.page.waitForSelector('#locked-name', { timeout: TIMEOUT }).then(() => true).catch(() => false)
      const name = await text(a1.page.locator('#locked-name'))
      h.check('back from Pocket ID, signed in', locked, a1.page.url())
      h.check('the Mumble name is locked to "alice"', name === 'alice' && (await a1.page.locator('#display-name').count()) === 0, `"${name}"`)
      const pw = await a1.page.locator('#server-password').count()
      h.check('no password field, although the server has a password', pw === 0, `fields=${pw}`)
      const who = await me(a1.page)
      h.check('/api/me: alice, groups include mods',
        who.authenticated === true && who.user?.username === 'alice' && who.user?.groups?.includes('mods'),
        JSON.stringify(who.user))
      await clickJoin(a1.page)
      const ok = await joined(a1.page)
      h.check('Join works', ok, ok ? '' : `error: ${await visibleError(a1.page)}`)
      const u = await murmurSees('alice', (u) => u.found && !!u.certHash)
      h.check('murmur sees "alice" with a client certificate', u.found && !!u.certHash, `hash ${u.certHash || 'none'}`)
    }

    /* ----------------------------------------------------- 2. voice -- */
    section('2. voice: alice and bob, both signed in, hear each other')
    const b1 = await openApp(bobBrowser, gwUrl, 'bob#1')
    await signInThroughUI(b1, idp, 'bob', gwUrl)
    {
      const name = await b1.page.waitForSelector('#locked-name', { timeout: TIMEOUT }).then(() => text(b1.page.locator('#locked-name')))
      h.check('bob is signed in as "bob"', name === 'bob', `"${name}"`)
      await clickJoin(b1.page)
      h.check('bob joins', await joined(b1.page), await visibleError(b1.page))
    }
    const alice = peerOf(a1, 'alice', 'alice')
    const bob = peerOf(b1, 'bob', 'bob')
    for (const peer of [alice, bob]) {
      const n = await until(() => peer.taps(), 10000, 250)
      h.check(`${peer.name} has inbound audio tracks`, n > 0, `${n} tracks`)
    }
    for (const [peer, other] of [[alice, 'bob'], [bob, 'alice']]) {
      const seen = await until(async () => (await text(peer.page.locator('.members'))).includes(other), TIMEOUT, 250)
      h.check(`${peer.name} sees ${other} on the roster`, !!seen)
    }
    await sleep(SETTLE / 4)
    {
      const heard = await h.hearPeer(alice, bob, SETTLE)
      h.check('alice hears bob', heard.heard,
        heard.heard ? `${heard.peakHz}Hz on track ${heard.slot}` : `strongest ${heard.peakHz}Hz at ${heard.strength.toFixed(2)}`)
      const heard2 = await h.hearPeer(bob, alice, SETTLE)
      h.check('bob hears alice', heard2.heard,
        heard2.heard ? `${heard2.peakHz}Hz on track ${heard2.slot}` : `strongest ${heard2.peakHz}Hz at ${heard2.strength.toFixed(2)}`)
    }

    /* ---------------------------------------------------- 3. groups -- */
    section('3. groups: the #mods-only channel')
    {
      const channel = (page) => page.locator('.rail .channel', { hasText: MODS_ROOM })
      await channel(b1.page).click({ timeout: TIMEOUT })
      const err = await until(() => visibleError(b1.page), 8000, 200)
      const u = await admin.user('bob')
      const current = await text(b1.page.locator('.rail .channel.is-current'))
      h.check('bob is refused the #mods channel by murmur', u.found && u.channel !== room.id, `bob in channel ${u.channel}`)
      h.check('bob\'s UI shows the refusal', !!err && /permission/i.test(err) && err.includes(MODS_ROOM) && !current.includes(MODS_ROOM),
        `${err ? `"${err}"` : 'no error shown'}; current channel "${current}"`)

      await channel(a1.page).click({ timeout: TIMEOUT })
      const a = await murmurSees('alice', (u) => u.found && u.channel === room.id, 8000)
      h.check('alice (group mods) enters the #mods channel', a.channel === room.id, `alice in channel ${a.channel}`)
      const shown = await until(async () => (await text(a1.page.locator('.rail .channel.is-current'))).includes(MODS_ROOM), 5000)
      h.check('alice\'s UI shows her in the #mods channel', !!shown)
    }

    /* ------------------------------------- 4a. register alice on murmur -- */
    section('4. persistence: registration survives sign-out and sign-in')
    const reg = await adminAsk('register alice')
    h.check('SuperUser registers alice against her certificate', reg.ok && reg.registered, reg.ok ? `user id ${reg.userId}` : reg.error)
    await b1.context.close()

    /* --------------------------------------- 6. duplicate login -- */
    section('6. duplicate login: alice in a second browser')
    const a2 = await openApp(aliceBrowser, gwUrl, 'alice#2')
    await signInThroughUI(a2, idp, 'alice', gwUrl)
    await a2.page.waitForSelector('#locked-name', { timeout: TIMEOUT })
    await clickJoin(a2.page)
    h.check('the second browser joins', await joined(a2.page), await visibleError(a2.page))
    {
      const msg = await until(async () => {
        const t = await visibleError(a1.page)
        return /another tab or device/i.test(t) ? t : null
      }, 15000, 200)
      h.check('the first browser says it was signed in from another tab or device', !!msg, msg ? `"${msg}"` : `shows "${await visibleError(a1.page)}"`)
      const back = (await a1.page.locator('.workspace').count()) === 0 && (await a1.page.locator('#locked-name').count()) === 1
      h.check('…and is back on the join form, not reconnecting', back)
      await sleep(3000)
      const u = await admin.user('alice')
      h.check('murmur still has alice once (the second browser\'s session)', u.found && u.registered && u.userId === reg.userId,
        `registered=${u.registered} id=${u.userId}`)
    }
    await a1.context.close()

    /* ----------------------------------------------- 7. sign out -- */
    section('7. sign out')
    {
      await a2.page.locator('button[title="Disconnect"]').click({ timeout: TIMEOUT })
      const out = a2.page.locator('.account-sign-out')
      await out.waitFor({ timeout: TIMEOUT })
      await out.click()
      const screen = await a2.page
        .getByRole('button', { name: `Sign in with ${PROVIDER}` })
        .waitFor({ timeout: TIMEOUT })
        .then(() => true)
        .catch(() => false)
      h.check('sign out returns to the sign-in screen', screen && (await a2.page.locator('#locked-name').count()) === 0)
      const after = await me(a2.page)
      h.check('/api/me after signing out: unauthenticated', after.authenticated === false && !after.user, JSON.stringify(after))
      const cookies = await a2.context.cookies(gwUrl)
      h.check('the session cookie is gone', !cookies.some((c) => c.name === 'mn_session'), cookies.map((c) => c.name).join(',') || 'no cookies')
      const gone = await murmurSees('alice', (u) => !u.found, 10000)
      h.check('alice has left murmur', !gone.found)
    }
    await a2.context.close()

    /* ------------------------------------- 4b. sign in again -- */
    const a3 = await openApp(aliceBrowser, gwUrl, 'alice#3')
    await signInThroughUI(a3, idp, 'alice', gwUrl)
    await a3.page.waitForSelector('#locked-name', { timeout: TIMEOUT })
    await clickJoin(a3.page)
    h.check('alice signs in again in a new browser context and joins', await joined(a3.page), await visibleError(a3.page))
    {
      const u = await murmurSees('alice', (u) => u.found && u.registered)
      h.check('murmur reports the same registered user',
        u.registered && u.userId === reg.userId && u.certHash === reg.certHash,
        `id ${u.userId} (was ${reg.userId}), hash ${u.certHash === reg.certHash ? 'same' : `${u.certHash} (was ${reg.certHash})`}`)
    }
    await a3.context.close()
    await murmurSees('alice', (u) => !u.found, 10000)

    h.check('the gateway log never carries the client secret', !gw.secretLeaked())

    /* ------------------------------------------- 5. optional mode -- */
    section('5. optional mode: guests type the password, and cannot take a signed-in name')
    await gw.stop()
    gw = startGateway({ port: gwPort, mode: 'optional', idp, label: 'optional' })
    gateways.push(gw)
    await gw.ready()
    log('gateway restarted with -sso-mode optional on the same data directory')

    const a4 = await openApp(aliceBrowser, gwUrl, 'alice#4')
    {
      const form = await a4.page.waitForSelector('#display-name', { timeout: TIMEOUT }).then(() => true).catch(() => false)
      h.check('optional: a fresh browser gets the guest form, with a sign-in option', form &&
        (await a4.page.getByRole('button', { name: `Sign in with ${PROVIDER}` }).count()) === 1)
    }
    await signInThroughUI(a4, idp, 'alice', gwUrl)
    await a4.page.waitForSelector('#locked-name', { timeout: TIMEOUT })
    h.check('optional: signed in, no password field', (await a4.page.locator('#server-password').count()) === 0)
    await clickJoin(a4.page)
    h.check('optional: alice joins', await joined(a4.page), await visibleError(a4.page))
    {
      const u = await murmurSees('alice', (u) => u.found && u.registered)
      h.check('after the gateway restart, alice is still the same registered user',
        u.registered && u.userId === reg.userId && u.certHash === reg.certHash, `id ${u.userId}`)
    }
    const aliceSession = (await admin.user('alice')).session

    const g1 = await openApp(bobBrowser, gwUrl, 'guest#1')
    {
      const p = g1.page
      await p.waitForSelector('#display-name', { timeout: TIMEOUT })
      const pwField = await p.waitForSelector('#server-password', { timeout: 10000 }).then(() => true).catch(() => false)
      h.check('a guest is asked for the server password', pwField)
      await p.fill('#display-name', 'visitor')
      await p.fill('#server-password', 'not-the-password')
      await clickJoin(p)
      const err = await until(async () => {
        const t = await visibleError(p)
        return /password/i.test(t) ? t : null
      }, 15000, 200)
      h.check('a wrong password is a visible error', !!err && (await p.locator('.workspace').count()) === 0, err ? `"${err}"` : `shows "${await visibleError(p)}"`)
      const v = await admin.user('visitor')
      h.check('…and murmur has no "visitor"', !v.found)

      // The same form, corrected: what a person would do next.
      const ready = await until(async () => (await p.locator('#server-password').count()) === 1 && !(await p.isDisabled('button[type=submit]')), 15000, 200)
      if (ready) {
        await p.fill('#server-password', SERVER_PASSWORD)
        await clickJoin(p)
      }
      h.check('the right password joins', !!ready && (await joined(p)), ready ? await visibleError(p) : 'the form never came back')
      const stale = await visibleError(p)
      h.check('…without the earlier refusal following it into the session', !stale, stale ? `"${stale}"` : '')
      const v2 = await murmurSees('visitor')
      h.check('murmur has the guest as "visitor", unregistered, without a certificate', v2.found && !v2.registered && !v2.certHash)
    }

    const g2 = await openApp(bobBrowser, gwUrl, 'guest#2')
    {
      const p = g2.page
      await p.waitForSelector('#server-password', { timeout: TIMEOUT })
      await p.fill('#display-name', 'alice')
      await p.fill('#server-password', SERVER_PASSWORD)
      await clickJoin(p)
      const err = await until(async () => {
        const t = await visibleError(p)
        return /signed-in/i.test(t) ? t : null
      }, 15000, 200)
      h.check('a guest cannot take the name "alice" while she is connected', !!err && (await p.locator('.workspace').count()) === 0,
        err ? `"${err}"` : `shows "${await visibleError(p)}"`)
      await sleep(1500)
      const u = await admin.user('alice')
      h.check('…and alice is still connected, same session, registered', u.found && u.session === aliceSession && u.registered,
        `session ${u.session} (was ${aliceSession})`)
      const ws = await a4.page.locator('.workspace').count()
      const aErr = await visibleError(a4.page)
      h.check('…and alice\'s browser is untouched', ws === 1 && !aErr, `workspace=${ws} error="${aErr}"`)
    }
    h.check('the gateway log never carries the client secret', !gw.secretLeaked())

    for (const app of [a4, g1, g2]) {
      const bad = app.errors.filter((e) => !/favicon|play\(\)|Autoplay|user gesture|AudioContext/i.test(e))
      if (bad.length) h.check(`${app.label}: no page errors`, false, bad.slice(0, 3).join(' | '))
    }
  } catch (err) {
    h.check('the run completed', false, err.stack || String(err))
  } finally {
    for (const b of browsers) await b.close().catch(() => {})
    if (admin) admin.stop()
    if (h.failures.length) await dump().catch(() => {})
    if (gw) await gw.stop()
    if (idp) await idp.stop()
    h.cleanup()
  }

  console.log('')
  if (h.failures.length) {
    console.log(`FAIL: ${h.failures.length} check(s) failed`)
    for (const f of h.failures) console.log(`  - ${f}`)
    process.exit(1)
  }
  console.log('PASS: single sign-on against a real Pocket ID')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
