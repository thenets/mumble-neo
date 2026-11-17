/**
 * Camera video, end to end: real browsers, a real server, the real UI
 * (docs/protocol.md section 12).
 *
 * The camera is Chromium's fake capture device (--use-fake-device-for-media-
 * stream, from the harness: a moving test pattern); everything a person does
 * goes through the UI (the voice bar's Camera button and its menu, the grid's
 * tiles, Settings > Video, the channel tree). The debug hook
 * (window.__mumbleNeo.camera) only reads results back.
 *
 *   1. A (admin) creates a second channel; A, B in the root channel, C in the
 *      other one. A turns the camera on with the button: A's self tile shows,
 *      B sees A's badge and A's tile decoding (frames drawn, 10+ fps, the
 *      canvas not black); C (other channel) gets no subscription and only a
 *      static badge.
 *   2. A shares the screen too: both are live at once, B watches the share and
 *      still decodes A's camera.
 *   3. A picks Low in the camera menu: A declares and sends 360p under
 *      500 kbit/s, B's roster says 360p; back to Auto (720p).
 *   4. B sets Incoming video quality to Very low in Settings > Video: the
 *      server applies {180, 8, 150 kbit/s} and B decodes a small layer at the
 *      base temporal layer; back to Auto, enlarging A's tile raises the cap.
 *   5. E joins with ?camera=0 (no "camera-v1" in Hello): it sees A's badge
 *      (roster state) and nothing breaks, but it never decodes A's camera.
 *   6. B and D turn their cameras on as well: every client's grid decodes
 *      the others. Screenshots of the grid at 1280 and at phone width.
 *   7. A moves channel: A's camera ends (idle with an error, a toast, the
 *      device released), B's tile and badge clear. A comes back, turns it on
 *      again, then off with the button: B's tile clears.
 *
 * Not covered here: a constrained uplink (the netimpair harness of
 * screenshare-net-e2e.mjs); the sender's adaptation ladder is covered by the
 * unit tests of video/cameraRate.ts and the server's by video/cap_test.go.
 *
 * Screenshots go to $E2E_SHOTS (default: a temp directory, printed).
 *
 * Usage: E2E_TARGET=camera-e2e.mjs web/integration/run.sh   (make e2e-camera)
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Harness, parseArgs, RUN, sleep } from './harness.mjs'

const args = parseArgs()
const TOKEN = process.env.E2E_ADMIN_TOKEN ?? ''
const SHOTS = process.env.E2E_SHOTS || mkdtempSync(join(tmpdir(), 'mumble-neo-camera-'))
mkdirSync(SHOTS, { recursive: true })

const MIN_FPS = 10
/** Where the canvas is sampled (fractions of its size). */
const POINTS = [
  [0.2, 0.2],
  [0.5, 0.5],
  [0.8, 0.8],
  [0.3, 0.7],
  [0.7, 0.3],
]

async function main() {
  const h = new Harness({ ...args, voices: ['alice'] })
  await h.requireServer()
  console.log(`camera test against ${h.url}; screenshots in ${SHOTS}`)

  // ─── helpers ─────────────────────────────────────────────────────────────
  const shot = async (p, label) => {
    await p.page.screenshot({ path: join(SHOTS, `${label}-${p.label}.png`) }).catch(() => undefined)
  }
  const users = (p) => p.page.evaluate(() => (window.mumbleNeo?.getUsers() ?? []).map((u) => ({ ...u })))
  const userOf = async (p, name) => (await users(p)).find((u) => u.name === name) ?? null
  const sessionOf = async (p, name) => (await userOf(p, name))?.session ?? null
  /** The data half of window.__mumbleNeo.camera (functions do not cross). */
  const camera = (p) =>
    p.page.evaluate(() => {
      const c = window.__mumbleNeo?.camera
      if (!c) return null
      const { local, preview, outgoing, viewers, subscriptions, watchRequests, watchRefused } = c
      return JSON.parse(JSON.stringify({ local, preview, outgoing: outgoing ?? null, viewers, subscriptions, watchRequests, watchRefused }))
    })
  const viewer = (p, session) => camera(p).then((c) => c?.viewers?.[session] ?? null)
  const sub = (p, session) => camera(p).then((c) => c?.subscriptions?.[session] ?? null)
  const sample = (p, session) => p.page.evaluate(([s, pts]) => window.__mumbleNeo?.camera?.samplePixels(s, pts) ?? null, [session, POINTS])
  const until = async (f, within = 10000, every = 200) => {
    const deadline = Date.now() + within
    let last
    for (;;) {
      last = await f()
      if (last || Date.now() > deadline) return last
      await sleep(every)
    }
  }
  /** Drawn frames per second over a window. */
  const fps = async (p, session, ms = 2000) => {
    const a = (await viewer(p, session))?.framesRendered ?? 0
    await sleep(ms)
    const b = (await viewer(p, session))?.framesRendered ?? 0
    return { fps: ((b - a) * 1000) / ms, a, b }
  }
  /** The frame rate once it settles (the first keyframe, the encoder's ramp). */
  const steadyFps = async (p, session, within = 12000, min = MIN_FPS) => {
    const deadline = Date.now() + within
    let f
    do f = await fps(p, session, 2000)
    while (f.fps < min && Date.now() < deadline)
    return f
  }
  /** The canvas shows a picture: not black, and not one flat colour. */
  const picture = async (p, session, within = 10000) => {
    let px = null
    const ok = await until(async () => {
      px = await sample(p, session)
      if (!px || px.length === 0) return false
      const bright = px.some((c) => Math.max(c[0], c[1], c[2]) > 40)
      const lum = px.map((c) => c[0] + c[1] + c[2])
      return bright && Math.max(...lum) - Math.min(...lum) > 30
    }, within)
    return { ok: Boolean(ok), px: px ? px.map((c) => c.slice(0, 3).join(',')).join(' | ') : 'no picture' }
  }
  const toggle = (p) => p.page.locator('[data-camera-toggle]').first()
  const pressed = async (p) => (await toggle(p).getAttribute('aria-pressed').catch(() => null)) === 'true'
  const tile = (p, session) => p.page.locator(`[data-camera-tile="${session}"]`)
  const badge = (p, session) => p.page.locator(`[data-camera-badge="${session}"]`)
  const anyBadge = (p, session) => p.page.locator(`[data-camera-badge="${session}"], [data-camera-badge-static="${session}"]`)
  const live = (p, within = 15000) => until(async () => ((await camera(p))?.local?.phase === 'live' ? (await camera(p)).local : null), within)
  const idle = (p, within = 8000) => until(async () => ((await camera(p))?.local?.phase === 'idle' ? (await camera(p)).local : null), within)
  /** The camera on through the Camera button. */
  const cameraOn = async (p) => {
    await toggle(p).click()
    return live(p)
  }
  /** Rendered frames on p of session keep advancing. */
  const decoding = async (p, session, within = 15000) => {
    // Sampled until two snapshots 1.5 s apart show more frames drawn (a new
    // viewer's counters start at 0, the snapshot is refreshed about once a second).
    const deadline = Date.now() + within
    let detail = 'no viewer'
    let prev = await viewer(p, session)
    while (Date.now() < deadline) {
      await sleep(1500)
      const v = await viewer(p, session)
      detail = `${prev?.framesRendered ?? '-'} -> ${v?.framesRendered ?? '-'}`
      if (prev && v && v.framesRendered > prev.framesRendered && v.sampledAt > prev.sampledAt) return { ok: true, detail }
      prev = v
    }
    return { ok: false, detail }
  }
  const channelRow = (p, id) => p.page.locator(`[data-channel-id="${id}"] > .channel-row`).first()
  const enter = async (p, id) => {
    await p.page.locator(`[data-channel-id="${id}"] > .channel-row button.channel`).click()
    const me = p.name
    return until(async () => (await users(p)).find((u) => u.name === me)?.channel === id, 8000)
  }
  const menuItem = (p, text) => p.page.locator('[data-context-menu] [role=menuitem]', { hasText: text }).first()
  /** A radio item of the camera menu by its exact label. */
  const pickCameraQuality = async (p, label) => {
    const caret = p.page.locator('[data-camera-menu]').first()
    if ((await caret.getAttribute('aria-expanded')) !== 'true') await caret.click()
    const item = p.page.locator('[role=menu] [role=menuitemradio]').filter({ has: p.page.locator('.v-menu__label', { hasText: new RegExp(`^${label}$`) }) })
    await item.first().click({ timeout: 5000 })
    // A radio item leaves the menu open: close it as a person would.
    if ((await caret.getAttribute('aria-expanded')) === 'true') await p.page.keyboard.press('Escape')
  }
  const openVideoSettings = async (p) => {
    await p.page.click('[aria-label="Settings"]')
    await p.page.waitForSelector('.set-layout', { timeout: 10000 })
    await p.page.locator('.set-nav', { hasText: 'Video' }).first().click()
    await p.page.locator('#set-camview').waitFor({ timeout: 5000 })
  }
  const closeSettings = async (p) => {
    await p.page.locator('.set-footer button', { hasText: /^(Done|Close)$/ }).click()
    await p.page.waitForSelector('.workspace', { timeout: 10000 })
  }
  /** A Settings select (vista Select: a combobox and a listbox) set to the option labelled `label`. */
  const choose = async (p, id, label) => {
    await p.page.locator(`#${id}`).click()
    const list = p.page.locator(`#${id} ~ [role=listbox]`)
    await list.locator('[role=option]').filter({ has: p.page.locator('.v-menu__label', { hasText: new RegExp(`^${label}$`) }) }).first().click()
  }
  const capText = (c) => (c ? `{${c.maxShortSide}, ${c.maxFps}, ${c.maxBitrate}}` : 'none')
  const viewText = (v) => (v ? `layer ${v.layer} ${v.layerWidth}x${v.layerHeight}, T${v.maxTemporal}, ${v.fps?.toFixed?.(1) ?? v.fps} fps, ${Math.round((v.bitrate ?? 0) / 1000)} kbit/s, drawn ${v.framesRendered}` : 'no viewer')
  const outText = (o) => (o ? `${o.width}x${o.height} ${o.fps?.toFixed?.(1)} fps, ${Math.round(o.bitrate / 1000)} kbit/s (target ${Math.round(o.targetBitrate / 1000)} kbit/s, ${o.targetFps} fps), step ${o.step}/${o.steps}, L${o.layers?.length}T${o.temporalLayers}, ${o.quality}` : 'no encoder')
  const grantCamera = (p) => p.context.grantPermissions(['microphone', 'camera'], { origin: new URL(h.url).origin }).catch(() => undefined)

  // ─── 1. setup, A's camera on ─────────────────────────────────────────────
  console.log('\n  setup: A (admin) makes a second channel; A and B in the root, C there')
  const aName = `cam${RUN}`
  const a = await h.join({ name: aName, voice: 'alice', adminToken: TOKEN || undefined })
  a.label = 'A'
  const b = await h.join({ name: `watcher${RUN}` })
  b.label = 'B'
  for (const p of [a, b]) {
    await h.connected(p)
    await grantCamera(p)
  }
  await h.seesAll(a, [b.name])

  let other = null
  if (TOKEN) {
    await channelRow(a, 0).click({ button: 'right' })
    await menuItem(a, 'Create subchannel').click()
    const dlg = a.page.locator('[role=dialog]').last()
    await dlg.locator('input.dlg-input').first().fill(`Elsewhere ${RUN}`)
    await dlg.locator('button', { hasText: /^Create$/ }).click()
    const row = a.page.locator('[data-channel-id]', { has: a.page.locator('.channel-name', { hasText: `Elsewhere ${RUN}` }) }).last()
    await row.waitFor({ timeout: 10000 }).catch(() => undefined)
    other = Number(await row.getAttribute('data-channel-id').catch(() => NaN))
  }
  h.check('A created a second channel', Number.isFinite(other) && other > 0, `channel ${other}`)
  const c = await h.join({ name: `away${RUN}` })
  c.label = 'C'
  await h.connected(c)
  if (other) h.check('C moves to the other channel', await enter(c, other))

  console.log('\n  A turns the camera on with the button; B watches it in the grid')
  h.check(`A's Camera button shows, off`, (await toggle(a).count()) === 1 && !(await pressed(a)))
  const aLive = await cameraOn(a)
  h.check('A goes live through the Camera button', Boolean(aLive), JSON.stringify(aLive ?? (await camera(a))?.local))
  h.check(`…720p at 30 fps under Auto (Chromium's fake camera)`, aLive?.height === 720 && aLive.framerate === 30 && aLive.quality === 'auto', aLive ? `${aLive.width}x${aLive.height}@${aLive.framerate} ${aLive.quality}` : '')
  h.check(`…the button is latched on`, await until(() => pressed(a), 3000))
  h.check(`A's own tile shows (the local preview, device held)`, await until(async () => (await tile(a, 'self').count()) === 1, 5000) && (await camera(a))?.preview === true)
  h.check(`…and A's self preview plays`, await until(() => a.page.evaluate(() => {
    const v = document.querySelector('[data-camera-tile="self"] video')
    return Boolean(v && v.readyState >= 2 && v.videoWidth > 0 && !v.paused)
  }), 5000))
  const aOut = await until(async () => {
    const o = (await camera(a))?.outgoing
    return o && o.framesEncoded > 30 ? o : null
  }, 8000)
  h.check(`A's encoder runs: two layers (720p + 360p) with temporal layers`, aOut?.layers?.length === 2 && aOut.layers[0].height === 720 && aOut.layers[1].height === 360 && aOut.temporalLayers >= 2, outText(aOut))

  const aS = await until(() => sessionOf(b, aName), 5000)
  h.check(`B's roster has A's camera`, await until(async () => (await userOf(b, aName))?.camera?.height === 720, 8000), JSON.stringify((await userOf(b, aName))?.camera))
  h.check(`B sees A's camera badge`, await until(async () => (await badge(b, aS).count()) >= 1, 8000))
  h.check(`B's grid shows A's tile`, await until(async () => (await tile(b, aS).count()) === 1, 8000))
  const dec1 = await decoding(b, aS)
  h.check(`B decodes A's camera (frames drawn keep advancing)`, dec1.ok, dec1.detail)
  const f1 = await steadyFps(b, aS)
  h.check(`B draws A's camera at ${MIN_FPS}+ fps`, f1.fps >= MIN_FPS, `${f1.fps.toFixed(1)} fps (${f1.a} -> ${f1.b})`)
  const pic1 = await picture(b, aS)
  h.check(`B's canvas shows a picture (not black)`, pic1.ok, pic1.px)
  const bv1 = await viewer(b, aS)
  console.log(`     B's viewer: ${viewText(bv1)}; cap ${capText(await sub(b, aS))}; A: ${JSON.stringify((await camera(a))?.local)}`)
  h.check(`…and B never had a decoder error`, (bv1?.decoderErrors ?? 1) === 0 && (bv1?.rejected ?? 1) === 0, JSON.stringify({ decoderErrors: bv1?.decoderErrors, rejected: bv1?.rejected }))
  await shot(a, '01-camera-on')
  await shot(b, '01-watching')

  if (other) {
    const cA = await sessionOf(c, aName)
    h.check(`C (other channel) sees A's camera mark, not a button`, await until(async () => (await c.page.locator(`[data-camera-badge-static="${cA}"]`).count()) >= 1, 5000) && (await badge(c, cA).count()) === 0)
    await sleep(1500)
    const cc = await camera(c)
    h.check(`…C has no subscription and no viewer for A`, !cc?.subscriptions?.[cA] && !cc?.viewers?.[cA] && (await c.page.locator('[data-camera-grid]').count()) === 0, JSON.stringify({ subs: cc?.subscriptions, viewers: Object.keys(cc?.viewers ?? {}) }))
  }

  // ─── 2. a screen share beside the camera ─────────────────────────────────
  console.log('\n  A shares the screen while the camera is live; B watches both')
  await a.page.evaluate(() => {
    const cv = document.createElement('canvas')
    cv.width = 1280
    cv.height = 720
    const g = cv.getContext('2d')
    let t = 0
    const draw = () => {
      g.fillStyle = 'rgb(30,30,230)'
      g.fillRect(0, 0, 1280, 720)
      g.fillStyle = 'rgb(255,255,255)'
      g.fillRect(((t++ * 12) % 1360) - 80, 300, 80, 120)
    }
    draw()
    window.__shareSourceTimer = setInterval(draw, 33)
    window.__mumbleNeo.share.setDisplaySource(cv, { fps: 30, audio: false })
  })
  const shareState = (p) => p.page.evaluate(() => JSON.parse(JSON.stringify({ local: window.__mumbleNeo?.share?.local, viewers: window.__mumbleNeo?.share?.viewers })))
  await a.page.locator('[data-share-toggle]').click()
  const panel = a.page.locator('.share-panel')
  await panel.waitFor({ timeout: 5000 })
  await panel.locator('input[type=checkbox]').uncheck().catch(() => undefined)
  await panel.locator('[data-share-primary]').click()
  h.check('A goes live with a screen share', await until(async () => (await shareState(a))?.local?.phase === 'live', 10000), JSON.stringify((await shareState(a))?.local))
  h.check(`…and A's camera stays live`, (await camera(a))?.local?.phase === 'live', JSON.stringify((await camera(a))?.local))
  const memberLive = b.page.locator(`.members [data-member-session="${aS}"] .live-badge`)
  await until(async () => (await memberLive.count()) === 1, 10000)
  await memberLive.click()
  h.check(`B's share viewer opens`, await b.page.locator('.viewer').waitFor({ timeout: 5000 }).then(() => true).catch(() => false))
  const sv = await until(async () => {
    const v = (await shareState(b))?.viewers?.[aS]
    return v && v.framesRendered > 5 ? v : null
  }, 10000)
  h.check(`B draws A's share`, Boolean(sv), JSON.stringify(sv?.framesRendered))
  const dec2 = await decoding(b, aS)
  h.check(`…and still decodes A's camera beside it`, dec2.ok, dec2.detail)
  await shot(b, '02-share-and-camera')
  await a.page.locator('[data-share-toggle]').click()
  h.check('A stops the share', await until(async () => (await shareState(a))?.local?.phase === 'idle', 5000))
  h.check(`…A's camera is still live`, (await camera(a))?.local?.phase === 'live', JSON.stringify((await camera(a))?.local))
  await a.page.evaluate(() => clearInterval(window.__shareSourceTimer))

  // ─── 3. the sender's quality ─────────────────────────────────────────────
  console.log('\n  A picks Low in the camera menu, then Auto again')
  await pickCameraQuality(a, 'Low')
  const low = await until(async () => {
    const l = (await camera(a))?.local
    return l?.phase === 'live' && l.quality === 'low' && l.height === 360 ? l : null
  }, 10000)
  h.check(`A declares 360p under Low`, Boolean(low), JSON.stringify((await camera(a))?.local))
  h.check(`…B's roster says 360p`, await until(async () => (await userOf(b, aName))?.camera?.height === 360, 8000), JSON.stringify((await userOf(b, aName))?.camera))
  h.check(`…stored as the camera quality`, (await a.settings())?.cameraQuality === 'low', JSON.stringify((await a.settings())?.cameraQuality))
  await sleep(3000)
  const lowOut = await until(async () => {
    const o = (await camera(a))?.outgoing
    return o && o.height === 360 && o.targetBitrate <= 500_000 && o.bitrate > 0 && o.bitrate < 550_000 ? o : null
  }, 8000, 500)
  h.check(`A's encoder sends 360p under 500 kbit/s`, Boolean(lowOut), outText(lowOut ?? (await camera(a))?.outgoing))
  const dec3 = await decoding(b, aS)
  h.check(`B keeps decoding through the change`, dec3.ok, dec3.detail)
  await pickCameraQuality(a, 'Auto')
  const back = await until(async () => {
    const l = (await camera(a))?.local
    return l?.phase === 'live' && l.quality === 'auto' && l.height === 720 ? l : null
  }, 10000)
  h.check('back to Auto: 720p again', Boolean(back), JSON.stringify((await camera(a))?.local))

  // ─── 4. the viewer's cap ─────────────────────────────────────────────────
  console.log('\n  B sets Incoming video quality to Very low, then Auto, and enlarges A')
  await openVideoSettings(b)
  await choose(b, 'set-camview', 'Very low')
  h.check(`B's setting is stored`, await until(async () => (await b.settings())?.cameraViewQuality === 'verylow', 3000), JSON.stringify((await b.settings())?.cameraViewQuality))
  await shot(b, '04-settings-video')
  await closeSettings(b)
  const vlCap = await until(async () => {
    const s = await sub(b, aS)
    return s && s.maxShortSide === 180 && s.maxFps === 8 && s.maxBitrate === 150_000 ? s : null
  }, 8000)
  h.check(`the server applies B's cap {180, 8, 150000}`, Boolean(vlCap), capText(await sub(b, aS)))
  const vlView = await until(async () => {
    const v = await viewer(b, aS)
    return v && v.framesRendered > 0 && v.layerHeight > 0 && v.layerHeight <= 360 && v.maxTemporal >= 0 && v.maxTemporal < 2 ? v : null
  }, 10000, 500)
  h.check(`B decodes a small layer (360p or less) at a lower temporal layer`, Boolean(vlView), viewText(vlView ?? (await viewer(b, aS))))
  const fvl = await fps(b, aS, 3000)
  h.check(`…drawn at about 8 fps (3 to 12)`, fvl.fps >= 3 && fvl.fps <= 12, `${fvl.fps.toFixed(1)} fps`)
  const pic4 = await picture(b, aS)
  h.check(`…still a picture`, pic4.ok, pic4.px)

  await openVideoSettings(b)
  await choose(b, 'set-camview', 'Auto')
  await closeSettings(b)
  const autoCap = await until(async () => {
    const s = await sub(b, aS)
    return s && s.maxFps === 0 && s.maxBitrate === 0 ? s : null
  }, 8000)
  h.check(`back to Auto: no frame rate or bitrate cap`, Boolean(autoCap), capText(await sub(b, aS)))
  await sleep(1000)
  const gridCap = await sub(b, aS)
  const tileBox = await tile(b, aS).boundingBox()
  await tile(b, aS).click()
  h.check(`B enlarges A's tile with a click`, await until(async () => (await tile(b, aS).getAttribute('aria-pressed')) === 'true', 3000))
  const bigCap = await until(async () => {
    const s = await sub(b, aS)
    return s && (s.maxShortSide === 0 || (gridCap && gridCap.maxShortSide !== 0 && s.maxShortSide > gridCap.maxShortSide)) ? s : null
  }, 8000)
  const bigBox = await tile(b, aS).boundingBox()
  h.check(`…which raises the cap`, Boolean(bigCap) && gridCap?.maxShortSide !== 0, `grid ${capText(gridCap)} (tile ${Math.round(tileBox?.width)}x${Math.round(tileBox?.height)}) -> enlarged ${capText(await sub(b, aS))} (tile ${Math.round(bigBox?.width)}x${Math.round(bigBox?.height)})`)
  // The largest of A's layers (720p, 360p, transcoded 180p) within the new cap.
  const bigShort = (await sub(b, aS))?.maxShortSide ?? 0
  const wantH = [720, 360, 180].find((x) => bigShort === 0 || x <= bigShort)
  const bigView = await until(async () => {
    const v = await viewer(b, aS)
    return v && v.layerHeight === wantH ? v : null
  }, 10000, 500)
  h.check(`…and B decodes the largest layer within it (${wantH}p)`, Boolean(bigView), viewText(bigView ?? (await viewer(b, aS))))
  await shot(b, '04-enlarged')
  await tile(b, aS).click()
  h.check(`…a second click goes back to the grid`, await until(async () => (await tile(b, aS).getAttribute('aria-pressed')) === 'false', 3000))

  // ─── 5. a client without camera-v1 ───────────────────────────────────────
  console.log('\n  E joins with ?camera=0 (no camera-v1 in Hello)')
  const e = await h.join({ name: `old${RUN}`, query: '?camera=0' })
  e.label = 'E'
  await h.connected(e)
  const eA = await until(() => sessionOf(e, aName), 5000)
  h.check(`E's roster has A's camera`, await until(async () => Boolean((await userOf(e, aName))?.camera), 5000))
  h.check(`E sees A's camera mark`, await until(async () => (await anyBadge(e, eA).count()) >= 1, 5000))
  await sleep(4000)
  const ec = await camera(e)
  const ev = ec?.viewers?.[eA]
  h.check(`…but never decodes it`, !ev || (ev.framesDecoded === 0 && ev.framesRendered === 0), `viewer ${JSON.stringify(ev ? { framesDecoded: ev.framesDecoded, bytesReceived: ev.bytesReceived } : null)}; watch requests ${ec?.watchRequests}, refused ${ec?.watchRefused}`)
  const eErrs = e.errors.filter((x) => !/favicon|play\(\)|Autoplay|user gesture|AudioContext was not allowed|ERR_CERT|net::ERR_/i.test(x))
  h.check(`…and has no errors`, eErrs.length === 0, eErrs.slice(0, 3).join(' / '))
  const dec5 = await decoding(b, aS)
  h.check(`B still decodes A's camera`, dec5.ok, dec5.detail)
  await shot(e, '05-no-camera-v1')
  // Fewer browsers for the grid: three encoders and six decoders are enough.
  for (const p of [e, c]) {
    await p.close()
    h.peers.splice(h.peers.indexOf(p), 1)
  }

  // ─── 6. a grid of cameras ────────────────────────────────────────────────
  console.log('\n  B and D turn their cameras on too: every grid decodes the others')
  const d = await h.join({ name: `third${RUN}` })
  d.label = 'D'
  await h.connected(d)
  await grantCamera(d)
  h.check('B goes live', Boolean(await cameraOn(b)))
  h.check('D goes live', Boolean(await cameraOn(d)))
  const sess = {}
  for (const p of [a, b, d]) sess[p.label] = await until(() => sessionOf(a, p.name), 5000)
  const peers = [a, b, d]
  for (const p of peers) {
    for (const q of peers) {
      if (q === p) continue
      const s = await until(() => sessionOf(p, q.name), 5000)
      h.check(`${p.label}'s grid shows ${q.label}'s tile`, await until(async () => (await tile(p, s).count()) === 1, 10000))
      const dg = await decoding(p, s)
      h.check(`…decoding`, dg.ok, dg.detail)
    }
    h.check(`${p.label}'s grid has its own tile and two others`, (await p.page.locator('[data-camera-grid] [data-camera-tile]').count()) === 3)
  }
  for (const p of peers) {
    for (const q of peers) {
      if (q === p) continue
      const s = await sessionOf(p, q.name)
      const f = await steadyFps(p, s, 10000, 8)
      h.check(`${p.label} draws ${q.label} at 8+ fps`, f.fps >= 8, `${f.fps.toFixed(1)} fps; ${viewText(await viewer(p, s))}`)
    }
  }
  for (const p of peers) {
    const cc = await camera(p)
    const tiles = []
    for (const q of peers) {
      if (q === p) continue
      const s = await sessionOf(p, q.name)
      const bx = s ? await tile(p, s).boundingBox({ timeout: 2000 }).catch(() => null) : null
      tiles.push(`${q.label} tile ${Math.round(bx?.width)}x${Math.round(bx?.height)} cap ${capText(cc?.subscriptions?.[s])} -> ${viewText(cc?.viewers?.[s])}`)
    }
    console.log(`     ${p.label}: ${tiles.join('; ')}`)
  }
  await shot(a, '06-grid-desktop')
  await d.page.setViewportSize({ width: 390, height: 844 })
  await sleep(1500)
  h.check(`D's phone layout still has the grid`, await until(async () => (await d.page.locator('[data-camera-grid]').count()) === 1, 5000))
  const dA = await sessionOf(d, aName)
  const dg6 = await decoding(d, dA)
  h.check(`…still decoding A at phone width`, dg6.ok, dg6.detail)
  await shot(d, '06-grid-phone')
  await d.page.setViewportSize({ width: 1280, height: 900 })
  await toggle(d).click()
  h.check('D turns its camera off', Boolean(await idle(d)))
  await toggle(b).click()
  h.check('B turns its camera off', Boolean(await idle(b)))
  h.check(`…B's tile leaves A's grid`, await until(async () => (await tile(a, sess.B).count()) === 0, 5000))

  // ─── 7. A moves away; comes back, on and off ─────────────────────────────
  if (other) {
    console.log('\n  A moves to the other channel: the camera ends')
    h.check('A moves', await enter(a, other))
    const ended = await idle(a)
    h.check(`A's camera ends (idle, with the reason)`, Boolean(ended) && Boolean(ended.error), JSON.stringify(ended ?? (await camera(a))?.local))
    h.check(`…a toast says so`, await until(async () => (await a.page.locator('[data-toast="error"]', { hasText: /camera/i }).count()) >= 1, 5000))
    h.check(`…the device is released (no preview)`, await until(async () => (await camera(a))?.preview === false, 5000))
    h.check(`…the button is not latched`, !(await pressed(a)))
    h.check(`B's tile for A clears`, await until(async () => (await tile(b, aS).count()) === 0, 5000))
    h.check(`B's badge for A clears`, await until(async () => (await anyBadge(b, aS).count()) === 0, 5000))
    await shot(a, '07-moved')
    h.check('A comes back', await enter(a, 0))
  }
  console.log('\n  A turns the camera on again, then off with the button')
  h.check('A goes live again', Boolean(await cameraOn(a)))
  h.check(`B sees A's tile again`, await until(async () => (await tile(b, aS).count()) === 1, 8000))
  const dec7 = await decoding(b, aS)
  h.check(`…decoding`, dec7.ok, dec7.detail)
  await toggle(a).click()
  h.check('A turns it off', Boolean(await idle(a)))
  h.check(`…the device is released`, await until(async () => (await camera(a))?.preview === false, 5000))
  h.check(`B's tile clears`, await until(async () => (await tile(b, aS).count()) === 0, 5000))
  h.check(`…and B's badge`, await until(async () => (await anyBadge(b, aS).count()) === 0, 5000))
  h.check(`…and B's subscription`, await until(async () => !(await sub(b, aS)), 5000), capText(await sub(b, aS)))
  await shot(b, '07-off')

  const errs = h.pageErrors(/WebTransport|connection|closed|session|stream|reset|timed out|abort/i)
  for (const x of errs.slice(0, 8)) console.log(`   ! ${x}`)
  h.check('no unexpected browser errors', errs.length === 0, `${errs.length} errors`)
  writeFileSync(join(SHOTS, 'README.txt'), `camera-e2e screenshots, run ${RUN}\n`)
  console.log(`\n  screenshots in ${SHOTS}`)
  await h.finish('cameras are sent, seen, capped, refused to old clients and other channels, and end cleanly.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
