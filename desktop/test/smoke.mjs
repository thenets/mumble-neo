/**
 * Desktop app smoke suite: the real Electron app against a real server.
 *
 * Run through web/integration/run.sh (make desktop-test), which starts
 * server/bin/mumble-neo on a free port (DESKTOP_TEST_PORT pins one) with its
 * own data dir and hands this script --url and E2E_SERVER_CTL. The app runs
 * from desktop/out (make desktop) with a fresh userData directory, so it
 * starts as on a first install. Native dialogs cannot be clicked from here:
 * MUMBLE_NEO_DESKTOP_TEST=1 makes the app record them (src/testmode.ts) and
 * answer the certificate question with yes.
 *
 *   1. first launch: the server picker, with window.neoPicker and no
 *      window.neoDesktop;
 *   2. connect: the self-signed page certificate is asked about once (trust
 *      on first use) and pinned; the join screen loads;
 *   3. window.neoDesktop on the server's origin, with the contract's shape;
 *      push-to-talk key, badge, status reach the main process;
 *   4. join: the session connects (the transport is reported), then again
 *      over the WebSocket relay (?transport=relay);
 *   5. the walls: navigation to a foreign origin is blocked, window.open
 *      goes to the system browser (recorded), no bridge on other pages;
 *   6. getDisplayMedia opens the app's share picker; a pick yields a track;
 *   7. Switch server: back to the picker, the server listed;
 *   8. relaunch: straight to the last server, no certificate question;
 *   9. the server's certificate changes: refused, loudly, back to the picker.
 *
 * Usage: make desktop-test   (or: cd desktop && node test/smoke.mjs --url https://host:port/)
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright'

const here = path.dirname(fileURLToPath(import.meta.url))
const desktop = path.resolve(here, '..')
const require = createRequire(import.meta.url)
const pkg = JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8'))

const argv = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const url = new URL(flag('url', process.env.E2E_URL ?? 'https://127.0.0.1:8443/'))
const timeout = Number(flag('timeout', 30000))
const address = url.host
const origin = url.origin
const RUN = Date.now().toString(36).slice(-4)

const failures = []
function check(label, ok, detail = '') {
  console.log(`   ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `  ${detail}` : ''}`)
  if (!ok) failures.push(label)
  return ok
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

if (!process.env.DESKTOP_APP && !fs.existsSync(path.join(desktop, 'out', 'main.js'))) {
  console.error('SKIP: desktop/out/main.js does not exist; run: make desktop')
  process.exit(2)
}
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
try {
  const res = await fetch(new URL('healthz', url), { signal: AbortSignal.timeout(3000) })
  if (!res.ok) throw new Error(`status ${res.status}`)
} catch (err) {
  console.error(`SKIP: nothing answering at ${url} (${err.cause?.code ?? err.message})`)
  process.exit(2)
}

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'mumble-neo-desktop-'))
const configFile = path.join(userData, 'mumble-neo-desktop.json')
const readConfig = () => JSON.parse(fs.readFileSync(configFile, 'utf8'))

// Chromium's fake capture devices (no sound card under xvfb), as the browser suites use.
// Not --use-fake-ui-for-media-stream: it would answer getDisplayMedia itself,
// past the app's share picker, and the permission handler is what grants the mic.
const CHROMIUM = ['--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required']
// The renderer sandbox cannot start as root (CI containers) without the SUID helper.
if (process.getuid?.() === 0 || process.env.DESKTOP_NO_SANDBOX === '1') CHROMIUM.push('--no-sandbox')

const packaged = process.env.DESKTOP_APP ? path.resolve(process.env.DESKTOP_APP) : null

async function launch(extraEnv = {}) {
  const app = await electron.launch({
    // DESKTOP_APP: a packaged build's executable (dist/linux-unpacked/mumble-neo) instead of desktop/out.
    executablePath: packaged ?? require('electron'),
    args: packaged ? CHROMIUM : [desktop, ...CHROMIUM],
    cwd: desktop,
    env: {
      ...process.env,
      MUMBLE_NEO_DESKTOP_TEST: '1',
      MUMBLE_NEO_DESKTOP_TEST_TOFU: 'accept',
      MUMBLE_NEO_DESKTOP_USER_DATA: userData,
      MUMBLE_NEO_DESKTOP_SERVER: '',
      ...extraEnv,
    },
    timeout,
  })
  const page = await app.firstWindow({ timeout })
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  app.process().stderr?.on('data', (d) => {
    const s = String(d)
    if (/mumble-neo:/.test(s)) process.stderr.write(`   [app] ${s}`)
  })
  return { app, page, errors }
}

/** The app's recorded events (src/testmode.ts), optionally of one kind. */
const events = (app, kind) => app.evaluate((_e, k) => globalThis.__neoTest.events.filter((e) => !k || e.kind === k), kind)

async function waitFor(fn, within = timeout, every = 200) {
  const deadline = Date.now() + within
  for (;;) {
    const v = await fn().catch(() => undefined)
    if (v) return v
    if (Date.now() > deadline) return v
    await sleep(every)
  }
}

const bridgeShape = (page) =>
  page.evaluate(() => {
    const d = window.neoDesktop
    if (!d) return null
    return {
      keys: Object.keys(d).sort(),
      version: d.version,
      platform: d.platform,
      types: Object.fromEntries(Object.entries(d).map(([k, v]) => [k, typeof v])),
      picker: typeof window.neoPicker,
    }
  })

async function joinAndConnect(page, name, want = null) {
  // The page may join by itself (the last server, remembered): only fill the form when it shows.
  const which = await Promise.race([
    page.waitForSelector('#display-name', { timeout }).then(() => 'form'),
    page.waitForSelector('.workspace', { timeout }).then(() => 'workspace'),
  ]).catch(() => 'timeout')
  if (which === 'form') {
    await page.fill('#display-name', name)
    await page.click('button[type=submit]')
  }
  const ok = await page
    .waitForFunction(() => window.__mumbleNeo?.phase === 'connected', null, { timeout })
    .then(() => true)
    .catch(() => false)
  // The stats (and their transport) are published about once a second after connecting.
  let transport = null
  await waitFor(async () => {
    const s = await page.evaluate(() => window.__mumbleNeo?.stats ?? null)
    transport = s?.transport ?? transport
    return s?.connected && (!want || transport === want)
  }, 10000)
  return { ok, which, transport }
}

let current = null
async function main() {
  console.log(`desktop smoke test: ${packaged ?? `Electron ${require('electron/package.json').version}, desktop/out`} against ${origin} (userData ${userData})`)

  // --- 1. first launch: the picker -------------------------------------------------
  current = await launch()
  let { app, page } = current
  await page.waitForSelector('#address', { timeout })
  check('first launch shows the server picker', page.url().startsWith('file:') && page.url().endsWith('/picker.html'), page.url())
  const onPicker = await page.evaluate(() => ({ desktop: typeof window.neoDesktop, picker: typeof window.neoPicker }))
  check('the picker has window.neoPicker and no window.neoDesktop', onPicker.picker === 'object' && onPicker.desktop === 'undefined', JSON.stringify(onPicker))
  const sec = await app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents
    const p = wc.getLastWebPreferences()
    return { contextIsolation: p.contextIsolation, nodeIntegration: p.nodeIntegration, sandbox: p.sandbox, persistent: wc.session.isPersistent(), storage: wc.session.storagePath }
  })
  check('the window: context isolation, no Node, sandboxed, persistent session', sec.contextIsolation && !sec.nodeIntegration && sec.sandbox && sec.persistent, JSON.stringify(sec))

  // A bad address is refused in the picker.
  await page.fill('#address', 'http://nope')
  await page.click('#open')
  check('the picker refuses a non-server address', await waitFor(() => page.isVisible('#error'), 3000), (await page.innerText('#error').catch(() => '')).slice(0, 80))

  // --- 2. connect: trust on first use ---------------------------------------------------
  await page.fill('#address', address)
  await page.click('#open')
  const loaded = await waitFor(async () => (await events(app, 'server-loaded')).length > 0)
  check('connecting opens the server page', Boolean(loaded) && new URL(page.url()).origin === origin, page.url())
  const asks = await events(app, 'tofu-ask')
  check('the self-signed page certificate was asked about once', asks.length === 1 && asks[0].address === address, JSON.stringify(asks.map((a) => a.fingerprint)))
  const pinned = readConfig().pins?.[address]
  check('its fingerprint is pinned in the settings file', Boolean(pinned) && pinned === asks[0]?.fingerprint, pinned)
  await page.waitForSelector('#display-name, .workspace', { timeout })
  check('the web client reaches the join screen', (await page.locator('#display-name').count()) === 1)

  // --- 3. the bridge ----------------------------------------------------------------------
  const shape = await bridgeShape(page)
  const want = ['onPushToTalk', 'platform', 'setBadge', 'setPushToTalkKey', 'setStatus', 'switchServer', 'version']
  check('window.neoDesktop has exactly the contract', JSON.stringify(shape?.keys) === JSON.stringify(want), JSON.stringify(shape?.keys))
  check('version and platform', shape?.version === pkg.version && shape?.platform === process.platform, `${shape?.version} ${shape?.platform}`)
  check(
    'methods are functions, no neoPicker here',
    ['onPushToTalk', 'setBadge', 'setPushToTalkKey', 'setStatus', 'switchServer'].every((k) => shape?.types[k] === 'function') && shape?.picker === 'undefined',
  )
  const ptt = await page.evaluate(async () => {
    const seen = []
    window.__pttSeen = seen
    window.__pttOff = window.neoDesktop.onPushToTalk((d) => seen.push(d))
    return window.neoDesktop.setPushToTalkKey('F8')
  })
  check('setPushToTalkKey("F8") is accepted with a mode', ptt.ok === true && (ptt.mode === 'hold' || ptt.mode === 'toggle'), JSON.stringify(ptt))
  console.log(`   push-to-talk mode here: ${ptt.mode}`)
  // Under xvfb the hook sees XTEST input: press and release F8 for real.
  let xdotool = false
  try {
    execFileSync('xdotool', ['version'], { stdio: 'ignore' })
    xdotool = Boolean(process.env.DISPLAY)
  } catch {}
  if (ptt.mode === 'hold' && xdotool) {
    execFileSync('xdotool', ['keydown', 'F8'])
    await sleep(300)
    execFileSync('xdotool', ['keyup', 'F8'])
    const seen = await waitFor(async () => {
      const s = await page.evaluate(() => window.__pttSeen)
      return s.length >= 2 ? s : null
    }, 3000)
    check('a real F8 hold reaches the page as down, then up', JSON.stringify(seen?.slice(0, 2)) === '[true,false]', JSON.stringify(seen))
  } else console.log(`   (no real key press: mode ${ptt.mode}, xdotool ${xdotool ? 'yes' : 'no'})`)
  const bad = await page.evaluate(() => window.neoDesktop.setPushToTalkKey('NotAKey+++'))
  check('an invalid accelerator is refused with an error', bad.ok === false && typeof bad.error === 'string', JSON.stringify(bad))
  const off = await page.evaluate(() => window.neoDesktop.setPushToTalkKey(null))
  check('setPushToTalkKey(null) turns it off', off.ok === true, JSON.stringify(off))
  await page.evaluate(() => {
    window.__pttOff()
    window.neoDesktop.setBadge(3)
    window.neoDesktop.setStatus({ connected: true, muted: true, deafened: false, talking: false })
  })
  const badge = await waitFor(async () => (await events(app, 'badge')).find((e) => e.count === 3))
  check('setBadge reaches the main process', Boolean(badge))
  const status = await waitFor(async () => (await events(app, 'status')).find((e) => e.connected && e.muted))
  check('setStatus reaches the main process', Boolean(status))

  // --- 4. join, then over the relay ---------------------------------------------------------
  const quic = await joinAndConnect(page, `desk${RUN}`)
  check('the desktop app joins and the session connects', quic.ok, `transport ${quic.transport}`)
  console.log(`   transport on a normal join: ${quic.transport}`)
  const perms = await events(app, 'permission')
  check('the microphone was granted to the server origin', perms.some((p) => p.permission === 'media' && p.granted && p.origin.startsWith(origin)), JSON.stringify(perms.map((p) => `${p.permission}:${p.granted}`)))
  check('the default join rides WebTransport (QUIC)', quic.transport === 'quic', String(quic.transport))
  await page.goto(`${origin}/?transport=relay`)
  const relay = await joinAndConnect(page, `deskrelay${RUN}`, 'relay')
  check('the WebSocket relay connects through the pinned certificate', relay.ok && relay.transport === 'relay', `transport ${relay.transport}`)

  // --- 5. the walls ---------------------------------------------------------------------------
  await page.evaluate(() => {
    location.href = 'https://example.com/'
  })
  await sleep(1500)
  check('navigation to a foreign origin is blocked', new URL(page.url()).origin === origin, page.url())
  const blocked = await events(app, 'navigation-blocked')
  check('…and recorded (it goes to the system browser instead)', blocked.some((e) => e.url.startsWith('https://example.com')), JSON.stringify(blocked.map((e) => e.url)))
  const popup = await page.evaluate(() => window.open('https://example.org/x') === null)
  const opened = await events(app, 'open-external')
  check('window.open opens no window; the link goes to the system browser', popup && opened.some((e) => e.url === 'https://example.org/x'))
  check('no second window was created', (await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)) === 1)
  // A page on another origin (here a data: URL, loaded by the main process) gets no bridge.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.loadURL('data:text/html,<p>other</p>'))
  await page.waitForSelector('p', { timeout })
  check('no window.neoDesktop on another origin', (await page.evaluate(() => typeof window.neoDesktop)) === 'undefined')
  await page.goto(origin + '/')
  await page.waitForSelector('#display-name, .workspace', { timeout })

  // --- 6. screen share picker ------------------------------------------------------------------
  const gdm = page.evaluate(async () => {
    try {
      const s = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
      const t = s.getVideoTracks()[0]
      const r = { ok: true, label: t?.label ?? '', tracks: s.getTracks().length }
      s.getTracks().forEach((x) => x.stop())
      return r
    } catch (e) {
      return { ok: false, error: String(e) }
    }
  })
  const shareWin = await waitFor(async () => app.windows().find((w) => w.url().endsWith('/share.html')), 10000)
  if (check('getDisplayMedia opens the share picker', Boolean(shareWin))) {
    await shareWin.waitForSelector('.source', { timeout: 10000 }).catch(() => undefined)
    const n = await shareWin.locator('.source').count()
    check('the share picker lists at least one screen', n > 0, `${n} source(s)`)
    if (n > 0) {
      await shareWin.locator('.source').first().click()
      // Share closes the picker: under load the window can be gone before
      // the click returns. The track check below says whether it worked.
      await shareWin.click('#share').catch((e) => {
        if (!/closed/.test(String(e))) throw e
      })
    } else await shareWin.click('#cancel')
  }
  const share = await Promise.race([gdm, sleep(15000).then(() => ({ ok: false, error: 'timeout' }))])
  check('picking a screen yields a video track', share.ok && share.tracks >= 1, JSON.stringify(share))

  // --- 7. switch server ---------------------------------------------------------------------------
  await page.evaluate(() => window.neoDesktop.switchServer())
  await page.waitForSelector('#address', { timeout })
  check('switchServer() goes back to the picker', page.url().endsWith('/picker.html'))
  const listed = await page.locator('#servers .open').allInnerTexts()
  check('the server is in the recent list', listed.includes(address), JSON.stringify(listed))
  await page.locator('#servers .open', { hasText: address }).first().click()
  check('opening it from the list loads the server again', Boolean(await waitFor(async () => new URL(page.url()).origin === origin)), page.url())
  await page.waitForSelector('#display-name, .workspace', { timeout })
  check('no second certificate question for a pinned server', (await events(app, 'tofu-ask')).length === 1)
  await app.close()
  current = null

  // --- 8. relaunch: straight to the last server -------------------------------------------------------
  current = await launch()
  ;({ app, page } = current)
  const direct = await waitFor(async () => (await events(app, 'server-loaded')).length > 0)
  check('relaunch opens the last server directly', Boolean(direct) && new URL(page.url()).origin === origin, page.url())
  check('…without showing the picker', (await events(app, 'picker-loaded')).length === 0)
  check('…and without asking about the certificate', (await events(app, 'tofu-ask')).length === 0)
  const again = await joinAndConnect(page, `deskagain${RUN}`)
  check('the session connects after the relaunch', again.ok, `transport ${again.transport}, ${again.which === 'workspace' ? 'joined by itself' : 'joined from the form'}`)
  await app.close()
  current = null

  // --- 9. the certificate changes ------------------------------------------------------------------------
  const ctl = process.env.E2E_SERVER_CTL
  if (!ctl) {
    console.log('   (no E2E_SERVER_CTL: the certificate change is not tested)')
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mumble-neo-desktop-cert-'))
    const san = /^[\d.]+$/.test(url.hostname) ? `IP:${url.hostname}` : `DNS:${url.hostname}`
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=mumble-neo-other', '-addext', `subjectAltName=${san}`, '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' })
    execFileSync(ctl, ['restart', '-tls-cert', path.join(dir, 'cert.pem'), '-tls-key', path.join(dir, 'key.pem')], { stdio: ['ignore', 'ignore', 'inherit'] })
    current = await launch()
    ;({ app, page } = current)
    const refused = await waitFor(async () => (await events(app, 'tofu-refused'))[0])
    check('a changed certificate is refused', Boolean(refused) && refused.pinned === pinned && refused.seen !== pinned, refused ? `seen ${refused.seen}` : 'no refusal')
    check('…without asking to trust it', (await events(app, 'tofu-ask')).length === 0)
    await page.waitForSelector('#notice:not([hidden])', { timeout }).catch(() => undefined)
    const notice = await page.innerText('#notice').catch(() => '')
    check('…loudly: the picker says the certificate changed', page.url().endsWith('/picker.html') && /different certificate/.test(notice), notice.slice(0, 100))
    check('…and the server page never loaded', (await events(app, 'server-loaded')).length === 0)
    check('the pin is unchanged', readConfig().pins?.[address] === pinned)
    await app.close()
    current = null
    execFileSync(ctl, ['restart'], { stdio: ['ignore', 'ignore', 'inherit'] })
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

try {
  await main()
} catch (err) {
  check('the suite ran to the end', false, String(err?.stack ?? err))
  if (current) console.log(`   app events: ${JSON.stringify(await events(current.app).catch(() => []))}`)
} finally {
  if (current) await current.app.close().catch(() => undefined)
  fs.rmSync(userData, { recursive: true, force: true })
}
console.log('')
if (failures.length === 0) {
  console.log('  PASS: the desktop app connects, pins the certificate, exposes the bridge only to its server and refuses a changed certificate')
  process.exit(0)
}
console.log(`  FAIL: ${failures.length} check(s) failed:`)
for (const f of failures) console.log(`    - ${f}`)
process.exit(1)
