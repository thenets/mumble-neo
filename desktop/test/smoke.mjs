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
 *   7. camera: the Camera button is enabled, getUserMedia video is granted
 *      to the server's origin through the permission handler, the camera
 *      picker in Settings > Video lists the (fake) camera by its label, the
 *      camera goes live and a second client (a plain Chromium) decodes it;
 *      off releases the device and clears the receiver's tile; the
 *      receiver's camera is decoded and drawn in the app;
 *   8. devices: during the call, the microphone switched round the list
 *      many times and back-to-back from Settings > Voice, each reopen
 *      granted by the permission handler, the chosen device the one live
 *      track; every speaker taken by setSinkId (the speaker-selection
 *      grant) and chosen in Settings > Playback; the call stays connected;
 *   9. Switch server: back to the picker, the server listed; the camera is
 *      refused on the picker page;
 *  10. relaunch: straight to the last server, no certificate question;
 *  11. the server's certificate changes: refused, loudly, back to the picker.
 *
 * Usage: make desktop-test   (or: cd desktop && node test/smoke.mjs --url https://host:port/)
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, _electron as electron } from 'playwright'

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
  // A packaged build honours test mode only if it was built for testing (src/testmode.ts).
  if (packaged && !(await app.evaluate(() => Boolean(globalThis.__neoTest)))) {
    await app.close().catch(() => undefined)
    throw new Error(`${packaged} is not in test mode: package it with MUMBLE_NEO_DESKTOP_TEST_BUILD=1 make desktop-dist (a release build ignores MUMBLE_NEO_DESKTOP_TEST)`)
  }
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

/** The data half of window.__mumbleNeo.camera (functions do not cross). */
const cameraState = (p) =>
  p.evaluate(() => {
    const c = window.__mumbleNeo?.camera
    if (!c) return null
    const { local, outgoing, viewers, subscriptions } = c
    return JSON.parse(JSON.stringify({ local, outgoing: outgoing ?? null, viewers, subscriptions }))
  })

/** The receiving browser of the camera case, closed at the end in any case. */
let receiver = null

/**
 * The camera, sent from the app and received by a plain Chromium in the same
 * channel. The app's capture is Chromium's fake device (a moving pattern,
 * from CHROMIUM above); the grant is the app's permission handler, not a flag.
 */
async function cameraCase(app, page) {
  const joined = await joinAndConnect(page, `deskcam${RUN}`)
  check('camera: the app is connected again', joined.ok, `transport ${joined.transport}`)

  // The receiver: Playwright's own Chromium, as the browser suites run it.
  receiver = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-sandbox', '--disable-dev-shm-usage'] })
  const ctx = await receiver.newContext({ ignoreHTTPSErrors: true, permissions: ['microphone', 'camera'], viewport: { width: 1280, height: 900 } })
  const rx = await ctx.newPage()
  await rx.goto(`${origin}/`, { waitUntil: 'domcontentloaded' })
  const rxJoined = await joinAndConnect(rx, `camrx${RUN}`)
  check('camera: a second client (Chromium) joins the same server', rxJoined.ok, `transport ${rxJoined.transport}`)

  // The Camera button: enabled means the app passed the web client's probe
  // (getUserMedia, VideoEncoder VP9, VideoDecoder, OffscreenCanvas) and Hello carried camera-v1.
  const toggle = page.locator('[data-camera-toggle]').first()
  await toggle.waitFor({ timeout }).catch(() => undefined)
  const enabled = await waitFor(async () => (await toggle.count()) > 0 && (await toggle.getAttribute('aria-disabled')) !== 'true', 10000)
  check('camera: the Camera button is enabled in the app', Boolean(enabled), enabled ? '' : String(await toggle.getAttribute('title').catch(() => 'no button')))

  // Instrument getUserMedia (read only) to see the device go and come back.
  await page.evaluate(() => {
    const md = navigator.mediaDevices
    const real = md.getUserMedia.bind(md)
    window.__camTracks = []
    md.getUserMedia = async (c) => {
      const s = await real(c)
      for (const t of s.getVideoTracks()) window.__camTracks.push(t)
      return s
    }
  })
  const permsBefore = (await events(app, 'permission')).length
  await toggle.click()
  const live = await waitFor(async () => ((await cameraState(page))?.local?.phase === 'live' ? (await cameraState(page)).local : null), 20000)
  check('camera: clicking it takes the app\'s camera live', Boolean(live), JSON.stringify((await cameraState(page))?.local ?? null))
  const asks = (await events(app, 'permission')).slice(permsBefore).filter((p) => p.permission === 'media')
  const videoAsk = asks.find((p) => p.mediaTypes?.includes('video'))
  check(
    'camera: getUserMedia video went through the permission handler, granted to the server origin only',
    Boolean(videoAsk) && videoAsk.granted && new URL(videoAsk.origin).origin === origin,
    JSON.stringify(asks.map((p) => ({ types: p.mediaTypes, granted: p.granted, origin: p.origin }))),
  )
  const track = await page.evaluate(() => {
    const t = window.__camTracks.at(-1)
    return t ? { label: t.label, state: t.readyState, settings: t.getSettings() } : null
  })
  check('camera: the app holds a live video track', track?.state === 'live', JSON.stringify(track && { label: track.label, state: track.state, w: track.settings.width, h: track.settings.height }))
  const enc = await waitFor(async () => {
    const o = (await cameraState(page))?.outgoing
    return o && o.fps > 0 ? o : null
  }, 15000)
  check('camera: the app encodes (VP9, WebCodecs)', Boolean(enc), enc ? `${enc.width}x${enc.height} ${enc.fps?.toFixed?.(1)} fps, ${Math.round((enc.bitrate ?? 0) / 1000)} kbit/s` : 'no encoder stats')

  // Device enumeration with labels: the camera picker in Settings > Video.
  const cams = await page.evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput').map((d) => d.label))
  check('camera: enumerateDevices lists the camera with its label', cams.length > 0 && cams.every((l) => l.length > 0), JSON.stringify(cams))
  let pickerLabels = []
  try {
    await page.click('[aria-label="Settings"]')
    await page.waitForSelector('.set-layout', { timeout: 10000 })
    await page.locator('.set-nav', { hasText: 'Video' }).first().click()
    await page.locator('#set-camdev').waitFor({ timeout: 5000 })
    await page.locator('#set-camdev').click()
    pickerLabels = await page.locator('#set-camdev ~ [role=listbox] [role=option]').allInnerTexts()
    await page.keyboard.press('Escape')
    await page.locator('.set-footer button', { hasText: /^(Done|Close)$/ }).click()
    await page.waitForSelector('.workspace', { timeout: 10000 })
  } catch (e) {
    pickerLabels.push(`(${String(e).split('\n')[0]})`)
  }
  check('camera: Settings > Video lists the camera by name', cams.length > 0 && pickerLabels.some((l) => l.includes(cams[0])), JSON.stringify(pickerLabels))

  // The receiver decodes the app's camera.
  // The app may have joined by itself under an earlier name: it is the one user the receiver sees besides itself.
  const others = (p, self) => p.evaluate((n) => (window.mumbleNeo?.getUsers() ?? []).filter((u) => u.name !== n).map((u) => u.session), self)
  const rxSession = (await waitFor(async () => {
    const o = await others(rx, `camrx${RUN}`)
    return o.length === 1 ? o : null
  }, 10000))?.[0] ?? null
  let detail = 'no viewer'
  const decoded = await waitFor(async () => {
    const a = (await cameraState(rx))?.viewers?.[rxSession]
    await sleep(1500)
    const b = (await cameraState(rx))?.viewers?.[rxSession]
    detail = `${a?.framesRendered ?? '-'} -> ${b?.framesRendered ?? '-'}${b ? `, ${b.layerWidth}x${b.layerHeight}` : ''}`
    return Boolean(a && b && b.framesRendered > a.framesRendered)
  }, 20000, 0)
  check('camera: the second client receives and decodes the app\'s camera', Boolean(decoded), `session ${rxSession}, frames ${detail}`)

  // Off: the device is released and the receiver's tile goes away.
  await toggle.click()
  const idle = await waitFor(async () => (await cameraState(page))?.local?.phase === 'idle', 8000)
  check('camera: clicking again turns it off', Boolean(idle), JSON.stringify((await cameraState(page))?.local ?? null))
  const released = await waitFor(() => page.evaluate(() => window.__camTracks.length > 0 && window.__camTracks.every((t) => t.readyState === 'ended')), 5000)
  check('camera: every camera track the app opened has ended (the device is released)', Boolean(released), JSON.stringify(await page.evaluate(() => window.__camTracks.map((t) => t.readyState))))
  const gone = await waitFor(async () => (await rx.locator(`[data-camera-tile="${rxSession}"]`).count()) === 0, 10000)
  check('camera: the receiver\'s tile clears', Boolean(gone))

  // The other way round: the receiver's camera, decoded and drawn in the app (VideoDecoder, OffscreenCanvas).
  const rxToggle = rx.locator('[data-camera-toggle]').first()
  await rxToggle.click()
  const rxLive = await waitFor(async () => (await cameraState(rx))?.local?.phase === 'live', 20000)
  const inApp = await page.evaluate((n) => (window.mumbleNeo?.getUsers() ?? []).find((u) => u.name === n)?.session ?? null, `camrx${RUN}`)
  let back = 'no viewer'
  const drawn = rxLive && (await waitFor(async () => {
    const a = (await cameraState(page))?.viewers?.[inApp]
    await sleep(1500)
    const b = (await cameraState(page))?.viewers?.[inApp]
    back = `${a?.framesRendered ?? '-'} -> ${b?.framesRendered ?? '-'}${b ? `, ${b.layerWidth}x${b.layerHeight}` : ''}`
    return Boolean(a && b && b.framesRendered > a.framesRendered)
  }, 20000, 0))
  check('camera: the app decodes and draws the other client\'s camera', Boolean(drawn), `live ${Boolean(rxLive)}, session ${inApp}, frames ${back}`)
  await rxToggle.click().catch(() => undefined)

  await receiver.close().catch(() => undefined)
  receiver = null
}

/**
 * Switching the microphone and the speaker during a call, in the app. The
 * switching itself is the web client's (web/src/engine/client.ts, its own
 * browser suite covers it); what is the app's is on its path every time: each
 * new microphone is a getUserMedia the session's permission handler answers
 * ('media', audio), the device lists need the check handler's 'media' answer
 * (without it labels and ids are empty and the pickers offer only Default),
 * and a chosen speaker needs its 'speaker-selection' answer (setSinkId).
 * src/permissions.ts has the unit test of those answers; this is the real
 * thing: Chromium's fake devices (CHROMIUM above), the real settings page.
 */
async function deviceSwitchCase(app, page, errors) {
  const joined = await joinAndConnect(page, `deskdev${RUN}`)
  check('devices: the app is connected', joined.ok, `transport ${joined.transport}`)
  const warnings = []
  const onConsole = (m) => {
    if (/mumble-neo: (output device|no microphone)/.test(m.text())) warnings.push(m.text().slice(0, 160))
  }
  page.on('console', onConsole)
  const errorsBefore = errors.length

  // Every audio track the page opens from here on (read only).
  await page.evaluate(() => {
    const md = navigator.mediaDevices
    const real = md.getUserMedia.bind(md)
    window.__micTracks = []
    md.getUserMedia = async (c) => {
      const s = await real(c)
      for (const t of s.getAudioTracks()) window.__micTracks.push(t)
      return s
    }
  })
  const listed = await page.evaluate(async () =>
    (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind !== 'videoinput').map((d) => ({ kind: d.kind, id: d.deviceId, label: d.label })),
  )
  const inputs = listed.filter((d) => d.kind === 'audioinput')
  const outputs = listed.filter((d) => d.kind === 'audiooutput')
  console.log(`   devices: ${inputs.length} input(s) ${JSON.stringify(inputs.map((d) => d.label))}, ${outputs.length} output(s) ${JSON.stringify(outputs.map((d) => d.label))}`)
  check('devices: enumerateDevices lists the microphones with labels and ids (the check handler\'s media answer)', inputs.length > 0 && inputs.every((d) => d.label && d.id), JSON.stringify(inputs))
  check('devices: …and the speakers, if any, with labels and ids', outputs.every((d) => d.label && d.id), JSON.stringify(outputs))

  const openSettings = async (section) => {
    if ((await page.locator('.set-layout').count()) === 0) {
      await page.click('[aria-label="Settings"]')
      await page.waitForSelector('.set-layout', { timeout: 10000 })
    }
    await page.locator('.set-nav', { hasText: section }).first().click()
  }
  /** The picker's options (Default first), read by opening it. */
  const optionsOf = async (sel) => {
    await page.locator(sel).waitFor({ timeout: 5000 })
    await page.locator(sel).click()
    const opts = await page.locator(`${sel} ~ [role=listbox] [role=option]`).allInnerTexts()
    await page.keyboard.press('Escape')
    return opts.map((s) => s.trim())
  }
  const pick = async (sel, label) => {
    await page.locator(sel).click()
    await page.locator(`${sel} ~ [role=listbox]`).getByRole('option', { name: label, exact: true }).click()
  }
  const micState = () =>
    page.evaluate(() => {
      const ts = window.__micTracks
      const liveOnes = ts.filter((t) => t.readyState === 'live')
      return { opened: ts.length, live: liveOnes.map((t) => ({ label: t.label, muted: t.muted, enabled: t.enabled })) }
    })

  // --- the microphone, back and forth, then back-to-back ---
  let micOptions = []
  try {
    await openSettings('Voice')
    micOptions = await optionsOf('#set-indev')
  } catch (e) {
    micOptions = [`(${String(e).split('\n')[0]})`]
  }
  check('devices: Settings > Voice offers Default and at least one microphone by name', micOptions[0] === 'Default' && micOptions.length >= 2, JSON.stringify(micOptions))
  if (micOptions[0] === 'Default' && micOptions.length >= 2) {
    // Round and round the list, ending on a named device: 1, 2, …, Default, 1, …
    const ring = [...micOptions.slice(1), 'Default']
    const order = Array.from({ length: Math.max(6, ring.length * 2) }, (_, i) => ring[i % ring.length])
    if (order.at(-1) === 'Default') order.push(ring[0])
    let one = 0
    for (const [i, label] of order.entries()) {
      const permsBefore = (await events(app, 'permission')).length
      const opened = (await micState()).opened
      await pick('#set-indev', label)
      const settled = await waitFor(async () => {
        const s = await micState()
        return s.opened > opened && s.live.length === 1 ? s : null
      }, 10000)
      const asks = (await events(app, 'permission')).slice(permsBefore).filter((p) => p.permission === 'media' && p.mediaTypes?.includes('audio'))
      const ok =
        Boolean(settled) &&
        (label === 'Default' || settled.live[0].label === label) &&
        asks.length > 0 &&
        asks.every((p) => p.granted && new URL(p.origin).origin === origin)
      if (ok) one++
      else {
        check(`devices: microphone switch ${i + 1} to "${label}" reopens it through the permission handler, one live track, the chosen one`, false, JSON.stringify({ mic: await micState(), asks }))
        break
      }
    }
    check(`devices: ${order.length} microphone switches, each reopened through the permission handler (granted, server origin) onto the chosen device, one live track at a time`, one === order.length, `${one}/${order.length}: ${order.join(' > ')}`)

    // Back-to-back: picks without waiting, ending away from where it started;
    // the last one wins, every other track ends.
    const now = order.at(-1)
    const other = micOptions.slice(1).find((l) => l !== now)
    const burst = other ? ['Default', now, 'Default', other] : ['Default', now, 'Default']
    const before = (await micState()).opened
    for (const label of burst) await pick('#set-indev', label)
    const last = burst.at(-1)
    const done = await waitFor(async () => {
      await sleep(500)
      const s = await micState()
      return s.opened > before && s.live.length === 1 && (last === 'Default' || s.live[0].label === last) ? s : null
    }, 15000)
    check('devices: back-to-back microphone switches end on the last one chosen, every other track ended', Boolean(done), JSON.stringify({ burst, mic: await micState() }))
    const still = await page.evaluate(() => ({ phase: window.__mumbleNeo?.phase, connected: window.__mumbleNeo?.stats?.connected }))
    check('devices: the call is still connected after the microphone switches', still.phase === 'connected' && still.connected === true, JSON.stringify(still))
    const live = (await micState()).live[0]
    check('devices: the microphone in use is live and not muted', Boolean(live) && live.enabled && !live.muted, JSON.stringify(live ?? null))
    // Chromium's fake microphone beeps about once a second: the engine should hear it.
    let loudest = -100
    await waitFor(async () => {
      loudest = Math.max(loudest, await page.evaluate(() => window.__mumbleNeo?.stats?.inputDb ?? -100))
      return loudest > -90
    }, 6000, 100)
    console.log(`   devices: loudest input level after switching ${loudest.toFixed?.(1) ?? loudest} dB`)
  }

  // --- the speaker: setSinkId in the app, then the settings page ---
  const named = outputs.filter((d) => d.id !== 'default')
  if (named.length === 0) {
    console.log('   devices: no speaker besides the default here, so choosing one is not checked')
  } else {
    // Straight at the API the app grants ('speaker-selection'), round and round.
    const sink = await page.evaluate(async (ids) => {
      const ctx = new AudioContext()
      const seen = []
      try {
        if (typeof ctx.setSinkId !== 'function') return { error: 'no AudioContext.setSinkId' }
        for (let i = 0; i < 12; i++) {
          const id = ids[i % ids.length]
          await ctx.setSinkId(i % 3 === 2 ? '' : id)
          seen.push(ctx.sinkId === (i % 3 === 2 ? '' : id))
        }
        return { ok: seen.every(Boolean), seen }
      } catch (e) {
        return { error: `${e?.name}: ${e?.message}`, seen }
      } finally {
        await ctx.close()
      }
    }, named.map((d) => d.id))
    check('devices: AudioContext.setSinkId takes every speaker, back and forth (the app grants speaker-selection)', sink.ok === true, JSON.stringify(sink))

    let outOptions = []
    try {
      await openSettings('Playback')
      outOptions = await optionsOf('#set-outdev')
    } catch (e) {
      outOptions = [`(${String(e).split('\n')[0]})`]
    }
    check('devices: Settings > Playback offers Default and the speakers by name', outOptions[0] === 'Default' && named.every((d) => outOptions.includes(d.label)), JSON.stringify(outOptions))
    if (outOptions[0] === 'Default' && outOptions.length >= 2) {
      const ring = [...outOptions.slice(1), 'Default']
      for (let i = 0; i < Math.max(6, ring.length * 2); i++) await pick('#set-outdev', ring[i % ring.length])
      for (const label of ring) await pick('#set-outdev', label)
      await sleep(1500)
      const still = await page.evaluate(() => ({ phase: window.__mumbleNeo?.phase, connected: window.__mumbleNeo?.stats?.connected }))
      check('devices: the call is still connected after the speaker switches', still.phase === 'connected' && still.connected === true, JSON.stringify(still))
    }
  }
  check('devices: no page errors and no device warnings while switching', errors.length === errorsBefore && warnings.length === 0, JSON.stringify({ errors: errors.slice(errorsBefore, errorsBefore + 3), warnings: warnings.slice(0, 3) }))
  page.off('console', onConsole)

  // Back to Default for what follows, and out of the settings.
  try {
    await openSettings('Voice')
    await pick('#set-indev', 'Default')
    if (named.length) {
      await openSettings('Playback')
      await pick('#set-outdev', 'Default')
    }
    await page.locator('.set-footer button', { hasText: /^(Done|Close)$/ }).click()
    await page.waitForSelector('.workspace', { timeout: 10000 })
  } catch (e) {
    console.log(`   devices: leaving the settings: ${String(e).split('\n')[0]}`)
  }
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

  // --- 7. camera ----------------------------------------------------------------------------------
  await cameraCase(app, page)

  // --- 8. switching the microphone and the speaker during the call ------------------------------
  await deviceSwitchCase(app, page, current.errors)

  // --- 9. switch server ---------------------------------------------------------------------------
  await page.evaluate(() => window.neoDesktop.switchServer())
  await page.waitForSelector('#address', { timeout })
  check('switchServer() goes back to the picker', page.url().endsWith('/picker.html'))
  // The picker is a file: page (a secure context, so getUserMedia exists): the camera is refused there.
  const before = (await events(app, 'permission')).length
  const pickerCam = await page.evaluate(async () => {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: false })
      s.getTracks().forEach((t) => t.stop())
      return 'granted'
    } catch (e) {
      return e?.name ?? String(e)
    }
  })
  const pickerAsk = (await events(app, 'permission')).slice(before).find((p) => p.permission === 'media')
  check('the camera is refused on the picker page (not the chosen origin)', pickerCam === 'NotAllowedError' && (!pickerAsk || pickerAsk.granted === false), `${pickerCam}, ${JSON.stringify(pickerAsk ?? 'not asked')}`)
  const listed = await page.locator('#servers .open').allInnerTexts()
  check('the server is in the recent list', listed.includes(address), JSON.stringify(listed))
  await page.locator('#servers .open', { hasText: address }).first().click()
  check('opening it from the list loads the server again', Boolean(await waitFor(async () => new URL(page.url()).origin === origin)), page.url())
  await page.waitForSelector('#display-name, .workspace', { timeout })
  check('no second certificate question for a pinned server', (await events(app, 'tofu-ask')).length === 1)
  await app.close()
  current = null

  // --- 10. relaunch: straight to the last server -------------------------------------------------------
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

  // --- 11. the certificate changes -----------------------------------------------------------------------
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
  if (receiver) await receiver.close().catch(() => undefined)
  if (current) await current.app.close().catch(() => undefined)
  fs.rmSync(userData, { recursive: true, force: true })
}
console.log('')
if (failures.length === 0) {
  console.log('  PASS: the desktop app connects, pins the certificate, exposes the bridge only to its server, sends its camera to another client and refuses a changed certificate')
  process.exit(0)
}
console.log(`  FAIL: ${failures.length} check(s) failed:`)
for (const f of failures) console.log(`    - ${f}`)
process.exit(1)
