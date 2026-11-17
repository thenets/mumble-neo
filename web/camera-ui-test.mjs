/**
 * Camera video UI checks, against the fake engine (no server, no WebCodecs).
 *
 * The fake (contracts/fakeEngine.ts) has Alice (your channel, also sharing
 * her screen) and Carol (Gaming) with their cameras on, a canvas-stream test
 * picture for your own preview, and draws a moving picture into every watched
 * camera's canvas. This drives the app the way a person would and reads back
 * what the fake engine received (window.__mumbleNeoFake.cameraState()):
 *
 *   - the Camera button: off, starting, live (latched); your mirrored, playing
 *     preview tile; your static badge; off again releases the preview
 *   - refusals: a denied start (toast), a browser that cannot send (disabled,
 *     the reason in the tooltip), cameras turned off on the server (the
 *     button goes, a live camera ends), the camera unplugged while live
 *   - remote cameras: Alice's tile moves, Carol's (another channel) is not
 *     there; the subscription and its cap; enlarging raises the cap, Esc goes
 *     back; Bob turning his camera on and off adds and removes tile and watch
 *   - "Show cameras automatically" off: nothing received until a badge in the
 *     member list shows one; again hides it
 *   - Camera quality in the menu: Low while live restarts at 640x360 and is
 *     remembered across a reload; Incoming video quality Very low caps Alice
 *   - the page hidden for a while stops receiving, shown again resumes
 *   - no horizontal overflow across the responsive tiers with the grid open;
 *     the phone's Camera dock segment (44px) and grid; screenshots (dark and
 *     light colour schemes, wide and narrow) into $SHOTS
 *
 * Usage (COLOR_SCHEME=light|dark picks the theme, dark by default):
 *   LAB_URL=http://192.168.1.10:5431/ SHOTS=/some/dir node camera-ui-test.mjs
 *   make camera-ui      (starts Vite itself)
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { concurrently } from './integration/concurrently.mjs'

const BASE = (process.env.LAB_URL ?? 'http://127.0.0.1:5431/').replace(/\/?$/, '/')
const URL = `${BASE}?fake=1`
const SHOTS = process.env.SHOTS ?? './camera-shots'
const SCHEME = process.env.COLOR_SCHEME === 'light' ? 'light' : 'dark'
mkdirSync(SHOTS, { recursive: true })

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const SELF = 1

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'] })

async function join_(page) {
  // A reload may rejoin by itself (the last server is remembered).
  await page.waitForSelector('#display-name, .workspace', { timeout: 20000 })
  if (await page.locator('#display-name').count()) {
    await page.fill('#display-name', 'Zed')
    await page.click('button[type=submit]')
  }
  await page.waitForSelector('.workspace', { timeout: 20000 })
  await page.waitForFunction(() => window.__mumbleNeoFake?.status().phase === 'connected')
}

async function joined({ width = 1440, height = 900, colorScheme = SCHEME, init = null } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme })
  if (init) await ctx.addInitScript(...init)
  const page = await ctx.newPage()
  // Parts run side by side in one browser: keep each page focused.
  await (await ctx.newCDPSession(page)).send('Emulation.setFocusEmulationEnabled', { enabled: true })
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  await join_(page)
  return { page, ctx, errors }
}

const unexpected = (errors) => errors.filter((e) => !/favicon|play\(\)|Autoplay|user gesture|interrupted by a new load/i.test(e))
const fake = (page, f, arg) => page.evaluate(f, arg)
const camState = (page) => fake(page, () => window.__mumbleNeoFake.cameraState())
/** Wait for cameraState() to satisfy pred (a function source run in the page); true when it did. */
const camUntil = (page, pred, timeout = 4000) =>
  page
    .waitForFunction((src) => new Function('st', `return (${src})(st)`)(window.__mumbleNeoFake.cameraState()), pred.toString(), { timeout })
    .then(() => true)
    .catch(() => false)

/** Distinct colours and a brightness sum in a screenshot of the element (a blank canvas has one colour). */
async function pixels(page, locator) {
  const png = (await locator.screenshot()).toString('base64')
  return page.evaluate(async (b64) => {
    const img = new Image()
    img.src = `data:image/png;base64,${b64}`
    await img.decode()
    const c = document.createElement('canvas')
    c.width = img.width
    c.height = img.height
    const g = c.getContext('2d')
    g.drawImage(img, 0, 0)
    const d = g.getImageData(0, 0, c.width, c.height).data
    const colours = new Set()
    let sum = 0
    for (let i = 0; i < d.length; i += 16) {
      colours.add((d[i] >> 4) * 256 + (d[i + 1] >> 4) * 16 + (d[i + 2] >> 4))
      sum += d[i] + d[i + 1] + d[i + 2]
    }
    return { colours: colours.size, sum }
  }, png)
}

/** pixels(), once the element shows a picture (a new <video> or canvas takes a moment to paint), or after about 3 s. */
async function pictured(page, locator) {
  let px = { colours: 0, sum: 0 }
  for (let i = 0; i < 15 && px.colours <= 8; i++) {
    // The grid may be swapping (the desktop one for the phone's) under it.
    px = await pixels(page, locator).catch(() => ({ colours: 0, sum: 0 }))
    if (px.colours <= 8) await sleep(200)
  }
  return px
}

const toggle = (page) => page.locator('[data-camera-toggle]').first()
const tile = (page, id) => page.locator(`[data-camera-tile="${id}"]`)
const grid = (page) => page.locator('[data-camera-grid]')

async function cameraOn(page) {
  await toggle(page).click()
  return camUntil(page, (st) => st.local.phase === 'live')
}

async function openSettingsVideo(page) {
  if (!(await page.locator('.set-window').count())) await page.click('[aria-label="Settings"]')
  await page.locator('.set-nav', { hasText: 'Video' }).click()
  await page.locator('#set-camview').waitFor({ timeout: 5000 })
}

async function closeSettings(page) {
  await page.keyboard.press('Escape')
  await page.locator('.set-window').waitFor({ state: 'detached', timeout: 3000 }).catch(() => undefined)
}

try {
  await concurrently(
    async () => {
      // 1. Your own camera: off, starting, live, off.
      const { page, errors } = await joined()
      const btn = toggle(page)
      await btn.waitFor({ timeout: 5000 })
      check('the Camera button is in the voice bar', await btn.isVisible())
      check('…not pressed, not disabled', (await btn.getAttribute('aria-pressed')) === 'false' && (await btn.getAttribute('aria-disabled')) === null, await btn.getAttribute('title'))
      check('…its tooltip says what it does', (await btn.getAttribute('title')) === 'Turn your camera on', await btn.getAttribute('title'))
      check('no self tile while it is off', (await tile(page, 'self').count()) === 0)

      // Record the button's states through the start.
      await page.evaluate(() => {
        window.__camSeen = []
        const el = document.querySelector('[data-camera-toggle]')
        const note = () => window.__camSeen.push(`${el.getAttribute('aria-pressed')}/${el.getAttribute('aria-busy') ?? '-'}`)
        new MutationObserver(note).observe(el, { attributes: true, attributeFilter: ['aria-pressed', 'aria-busy'] })
      })
      const live = await cameraOn(page)
      check('clicking it turns the camera on (the engine goes live)', live, JSON.stringify((await camState(page)).local))
      await page.waitForFunction(() => document.querySelector('[data-camera-toggle]')?.getAttribute('aria-busy') === null, null, { timeout: 3000 }).catch(() => undefined)
      const seen = await page.evaluate(() => window.__camSeen)
      check('…through starting (pressed and busy) to live (pressed)', seen.includes('true/true') && seen.at(-1) === 'true/-', JSON.stringify(seen))
      check('…the tooltip names the live picture', /Turn your camera off \(720p, 30 fps\)/.test((await btn.getAttribute('title')) ?? ''), await btn.getAttribute('title'))
      const self = tile(page, 'self')
      await self.waitFor({ timeout: 3000 })
      await page.waitForFunction(() => {
        const v = document.querySelector('[data-camera-tile="self"] video')
        return v && !v.paused && v.readyState >= 2 && v.videoWidth > 0
      }, null, { timeout: 5000 }).catch(() => undefined)
      const vid = await self.locator('video').evaluate((v) => ({ playing: !v.paused && v.readyState >= 2, w: v.videoWidth, h: v.videoHeight, t: getComputedStyle(v).transform, muted: v.muted }))
      check('your tile shows a playing <video> of the preview', vid.playing && vid.w === 640 && vid.h === 360, JSON.stringify(vid))
      check('…mirrored (scaleX(-1))', /^matrix\(-1, 0, 0, 1, 0, 0\)$/.test(vid.t), vid.t)
      check('…muted', vid.muted)
      check('…named You, with the live dot', /^You$/.test((await self.locator('.cam-tile__name').innerText()).trim()) && (await self.locator('.cam-tile__dot.is-live').count()) === 1)
      const sp1 = await pixels(page, self)
      await sleep(400)
      const sp2 = await pixels(page, self)
      check('…which moves', sp1.colours > 8 && sp1.sum !== sp2.sum, `${sp1.colours} colours, ${sp1.sum} vs ${sp2.sum}`)
      check('your own camera badge in the member list is a static mark', (await page.locator(`.members [data-camera-badge-static="${SELF}"]`).count()) === 1 && (await page.locator(`.members [data-camera-badge="${SELF}"]`).count()) === 0)
      check('…and the server sees your camera', !!(await fake(page, () => window.__mumbleNeoFake.snapshotUsers().find((u) => u.session === 1).camera)))
      await page.screenshot({ path: join(SHOTS, `wide-${SCHEME}-self-live.png`) })

      await btn.click()
      const off = await camUntil(page, (st) => st.local.phase === 'idle' && !st.preview)
      check('clicking again turns it off and releases the preview', off, JSON.stringify(await camState(page)))
      await sleep(150)
      check('…the button is not pressed, the self tile is gone', (await btn.getAttribute('aria-pressed')) === 'false' && (await tile(page, 'self').count()) === 0)
      check('…and your badge is gone', (await page.locator(`.members [data-camera-badge-static="${SELF}"]`).count()) === 0)
      check('…with no error toast (you turned it off yourself)', (await page.locator('[data-toast=error]').count()) === 0, await page.locator('[data-toast=error]').allInnerTexts().then((t) => t.join(' | ')))

      // 2. Refused: permission denied.
      await fake(page, () => window.__mumbleNeoFake.failNextCamera('Camera access was denied in the browser.'))
      await btn.click()
      const toast = page.locator('[data-toast=error]', { hasText: 'Camera access was denied' })
      const toasted = await toast.waitFor({ timeout: 3000 }).then(() => true).catch(() => false)
      check('a denied start shows an error toast', toasted, toasted ? (await toast.innerText()).replace(/\s+/g, ' ') : '')
      check('…and the button is not pressed', (await btn.getAttribute('aria-pressed')) === 'false' && (await camState(page)).local.phase === 'idle')

      // 3. Unplugged while live.
      check('the camera goes live again after a refusal', await cameraOn(page))
      await sleep(200)
      await fake(page, () => window.__mumbleNeoFake.unplugCamera())
      const unplug = page.locator('[data-toast=error]', { hasText: 'disconnected' })
      check('unplugging the camera while live shows a toast', await unplug.waitFor({ timeout: 3000 }).then(() => true).catch(() => false))
      await sleep(150)
      check('…and the camera is off (button, tile, preview)', (await btn.getAttribute('aria-pressed')) === 'false' && (await tile(page, 'self').count()) === 0 && !(await camState(page)).preview)

      // 4. Cameras turned off on the server while yours is live.
      check('on again', await cameraOn(page))
      await sleep(200)
      await fake(page, () => window.__mumbleNeoFake.send({ type: 'serverConfigSet', changes: { cameraEnabled: false } }))
      await sleep(400)
      check('cameras off on the server: the Camera button goes', (await page.locator('[data-camera-toggle]').count()) === 0)
      check('…your live camera ends', (await camState(page)).local.phase === 'idle' && (await tile(page, 'self').count()) === 0)
      check('…with a toast saying so', (await page.locator('[data-toast=error]', { hasText: 'turned off by the server' }).count()) >= 1)
      check('…and the remote cameras are gone too (no tiles, no badges)', (await page.locator('[data-camera-tile]').count()) === 0 && (await page.locator('[data-camera-badge], [data-camera-badge-static]').count()) === 0)
      await fake(page, () => window.__mumbleNeoFake.send({ type: 'serverConfigSet', changes: { cameraEnabled: true } }))
      await sleep(300)
      check('cameras back on: the button returns', (await page.locator('[data-camera-toggle]').count()) === 1)

      check('own camera: no unexpected browser errors', unexpected(errors).length === 0, unexpected(errors).slice(0, 3).join(' | '))
      await page.context().close()
    },
    async () => {
      // 5. A browser that cannot send camera video (support is probed once, at bind).
      const init = [
        () => {
          let f
          Object.defineProperty(window, '__mumbleNeoFake', {
            configurable: true,
            get: () => f,
            set: (v) => {
              f = v
              v.setCameraSupport({ encode: false, decode: true, reason: 'This browser cannot encode VP9 video.' })
            },
          })
        },
      ]
      const { page, ctx, errors } = await joined({ init })
      const btn = toggle(page)
      await btn.waitFor({ timeout: 5000 })
      check('no encoder: the Camera button is aria-disabled', (await btn.getAttribute('aria-disabled')) === 'true')
      check('…with the reason in its tooltip', (await btn.getAttribute('title')) === 'This browser cannot encode VP9 video.', await btn.getAttribute('title'))
      await btn.click({ force: true })
      await sleep(400)
      check('…and clicking it does nothing', (await camState(page)).local.phase === 'idle' && (await btn.getAttribute('aria-pressed')) === 'false')
      check('…while remote cameras still show (decode works)', (await tile(page, 2).count()) === 1)
      check('no encoder: no unexpected browser errors', unexpected(errors).length === 0, unexpected(errors).slice(0, 3).join(' | '))
      await ctx.close()
    },
    async () => {
      // 6. Remote cameras.
      const { page, ctx, errors } = await joined()
      const alice = tile(page, 2)
      await alice.waitFor({ timeout: 5000 })
      check('Alice’s camera shows in the grid by itself', await alice.isVisible())
      check('…Carol’s (another channel) does not', (await tile(page, 4).count()) === 0)
      check('…nor anyone without a camera (Bob)', (await tile(page, 3).count()) === 0)
      check('Carol’s badge in the channel tree is a static mark (join to see it)', (await page.locator('.rail [data-camera-badge-static="4"]').count()) === 1, await page.locator('.rail [data-camera-badge-static="4"]').first().getAttribute('title').catch(() => ''))
      check('Alice’s badge in the member list is a button', (await page.locator('.members [data-camera-badge="2"]').count()) === 1)
      const subscribed = await camUntil(page, (st) => !!st.watching[2] && st.canvases.includes(2))
      let st = await camState(page)
      check('the engine watches Alice with a cap and has her canvas', subscribed && st.watching[2].maxShortSide > 0, JSON.stringify(st.watching))
      check('…and not Carol', !st.watching[4])
      await sleep(500)
      const canvas = alice.locator('canvas')
      const a = await pixels(page, canvas)
      await sleep(500)
      const b = await pixels(page, canvas)
      check('Alice’s canvas is not blank', a.colours > 8, `${a.colours} colours`)
      check('…and moves', a.sum !== b.sum, `${a.sum} vs ${b.sum}`)
      await page.screenshot({ path: join(SHOTS, `wide-${SCHEME}-grid.png`) })

      // Enlarge.
      const before = st.watching[2].maxShortSide
      await alice.click()
      await sleep(100)
      check('clicking a tile enlarges it', (await alice.getAttribute('aria-pressed')) === 'true' && (await alice.evaluate((el) => el.classList.contains('is-focused'))))
      const raised = await camUntil(page, new Function(`return (st) => !!st.watching[2] && (st.watching[2].maxShortSide === 0 || st.watching[2].maxShortSide > ${before})`)())
      st = await camState(page)
      check('…which raises its cap', raised, `${before} -> ${st.watching[2]?.maxShortSide}`)
      const big = await alice.boundingBox()
      check('…and it is big', big && big.height > 300, JSON.stringify(big))
      await page.screenshot({ path: join(SHOTS, `wide-${SCHEME}-enlarged.png`) })
      await page.keyboard.press('Escape')
      await sleep(100)
      check('Esc goes back to the grid', (await alice.getAttribute('aria-pressed')) === 'false' && !(await alice.evaluate((el) => el.classList.contains('is-focused'))))
      check('…and the cap comes back down', await camUntil(page, new Function(`return (st) => st.watching[2]?.maxShortSide === ${before}`)()), JSON.stringify((await camState(page)).watching[2]))
      // Keyboard: Enter enlarges, Enter again goes back.
      await alice.focus()
      await page.keyboard.press('Enter')
      check('Enter on a focused tile enlarges it', (await alice.getAttribute('aria-pressed')) === 'true')
      await page.keyboard.press('Enter')
      check('…and Enter again goes back', (await alice.getAttribute('aria-pressed')) === 'false')
      // The badge enlarges while cameras show by themselves.
      await page.locator('.members [data-camera-badge="2"]').click()
      check('Alice’s badge enlarges her tile (automatic showing on)', (await alice.getAttribute('aria-pressed')) === 'true')
      await page.locator('.members [data-camera-badge="2"]').click()
      check('…and goes back', (await alice.getAttribute('aria-pressed')) === 'false')

      // Bob turns his camera on and off.
      await fake(page, () => window.__mumbleNeoFake.setRemoteCamera(3, true))
      const bob = tile(page, 3)
      check('Bob turning his camera on adds a tile', await bob.waitFor({ timeout: 3000 }).then(() => true).catch(() => false))
      check('…and a subscription', await camUntil(page, (st) => !!st.watching[3]), JSON.stringify((await camState(page)).watching))
      check('…the tiles are in name order (Alice, Bob)', JSON.stringify(await page.locator('[data-camera-tile]').evaluateAll((els) => els.map((e) => e.dataset.cameraTile))) === '["2","3"]')
      await fake(page, () => window.__mumbleNeoFake.setRemoteCamera(3, false))
      await sleep(200)
      check('Bob turning it off removes the tile', (await bob.count()) === 0)
      check('…and the subscription', await camUntil(page, (st) => !st.watching[3] && !st.wanted.some((e) => e.session === 3)), JSON.stringify((await camState(page)).watching))

      // Incoming video quality: Very low.
      await openSettingsVideo(page)
      await page.click('#set-camview')
      await page.locator('[role=option]:visible', { hasText: 'Very low' }).first().click()
      const capped = await camUntil(page, (st) => st.watching[2]?.maxShortSide === 180 && st.watching[2]?.maxFps === 8 && st.watching[2]?.maxBitrate === 150000)
      check('Incoming video quality Very low caps Alice at 180p, 8 fps, 150 kbit/s', capped, JSON.stringify((await camState(page)).watching[2]))
      await page.screenshot({ path: join(SHOTS, `wide-${SCHEME}-settings-video.png`) })
      await page.click('#set-camview')
      await page.locator('[role=option]:visible', { hasText: 'Auto' }).first().click()
      check('…and Auto sizes it to the tile again', await camUntil(page, new Function(`return (st) => st.watching[2]?.maxShortSide === ${before} && st.watching[2]?.maxFps === 0`)()), JSON.stringify((await camState(page)).watching[2]))
      await closeSettings(page)

      // Alice moves away: her tile and subscription go.
      await fake(page, () => window.__mumbleNeoFake.send({ type: 'userState', session: 2, channel: 4 }))
      await sleep(400)
      check('Alice leaving your channel removes her tile and subscription', (await alice.count()) === 0 && !(await camState(page)).watching[2])
      await fake(page, () => window.__mumbleNeoFake.send({ type: 'userState', session: 2, channel: 1 }))

      check('remote cameras: no unexpected browser errors', unexpected(errors).length === 0, unexpected(errors).slice(0, 3).join(' | '))
      await ctx.close()
    },
    async () => {
      // 7. "Show cameras automatically" off.
      const { page, ctx, errors } = await joined()
      await tile(page, 2).waitFor({ timeout: 5000 })
      await openSettingsVideo(page)
      const box = page.locator('#section-video label', { hasText: 'Show cameras automatically' }).locator('input')
      check('Show cameras automatically is on by default', await box.isChecked())
      await box.uncheck()
      await closeSettings(page)
      await sleep(500)
      check('off: the grid shows no remote tiles', (await page.locator('[data-camera-tile]').count()) === 0)
      const none = await camUntil(page, (st) => Object.keys(st.watching).length === 0 && st.wanted.length === 0)
      check('…and the engine is told to receive nothing', none, JSON.stringify(await camState(page)))
      const badge = page.locator('.members [data-camera-badge="2"]')
      check('Alice’s badge offers to show her camera', (await badge.getAttribute('aria-label')) === 'Show Alice’s camera' && (await badge.getAttribute('aria-pressed')) === 'false', await badge.getAttribute('aria-label'))
      await badge.click()
      check('clicking it shows her tile', await tile(page, 2).waitFor({ timeout: 3000 }).then(() => true).catch(() => false))
      check('…and the engine watches her', await camUntil(page, (st) => !!st.watching[2]), JSON.stringify((await camState(page)).watching))
      check('…the badge is pressed and offers to hide it', (await badge.getAttribute('aria-pressed')) === 'true' && (await badge.getAttribute('aria-label')) === 'Hide Alice’s camera')
      await badge.click()
      await sleep(150)
      check('clicking again hides it', (await tile(page, 2).count()) === 0)
      check('…and stops the watch', await camUntil(page, (st) => !st.watching[2]), JSON.stringify((await camState(page)).watching))
      const stored = await page.evaluate(() => localStorage.getItem('mumble-neo:settings:v1') ?? '')
      check('the choice is the cameraAutoShow setting', stored.includes('"cameraAutoShow":false'))
      check('auto show: no unexpected browser errors', unexpected(errors).length === 0, unexpected(errors).slice(0, 3).join(' | '))
      await ctx.close()
    },
    async () => {
      // 8. Camera quality in the menu, while live; remembered across a reload.
      const { page, ctx, errors } = await joined()
      check('camera on', await cameraOn(page))
      await pictured(page, tile(page, 'self'))
      await page.locator('[data-camera-menu]').click()
      const menu = page.locator('[role=menu][aria-label="Camera"]')
      await menu.waitFor({ timeout: 3000 })
      const labels = await menu.locator('[role=menuitemradio]').evaluateAll((els) => els.map((e) => `${e.querySelector('.v-menu__label')?.textContent ?? e.textContent}|${e.getAttribute('aria-checked')}`))
      check('the camera menu has the Camera quality group, Auto checked', ['Auto|true', 'High|false', 'Mid|false', 'Low|false', 'Very low|false'].every((l) => labels.includes(l)), JSON.stringify(labels))
      check('…a Camera quality note and Camera settings…', (await menu.locator('.v-menu__note', { hasText: 'Camera quality' }).count()) === 1 && (await menu.getByRole('menuitem', { name: 'Camera settings…' }).count()) === 1)
      await sleep(250)
      const mb = await menu.evaluate((el) => {
        const r = el.getBoundingClientRect()
        const clipped = [...el.querySelectorAll('.v-menu__label, .v-menu__hint')].filter((x) => x.scrollWidth > x.clientWidth + 1).map((x) => x.textContent)
        return { l: Math.round(r.left), r: Math.round(r.right), vw: document.documentElement.clientWidth, clipped }
      })
      check('…inside the window (the camera button sits at the right of the bar)', mb.l >= 0 && mb.r <= mb.vw, JSON.stringify(mb))
      check('…its labels and hints not cut off', mb.clipped.length === 0, mb.clipped.join(' | '))
      await page.screenshot({ path: join(SHOTS, `wide-${SCHEME}-camera-menu.png`) })
      await menu.getByRole('menuitemradio', { name: /^Low/ }).click()
      const low = await camUntil(page, (st) => st.quality === 'low' && st.local.phase === 'live' && st.local.width === 640 && st.local.height === 360)
      check('picking Low while live restarts the camera at 640x360 and it stays live', low, JSON.stringify((await camState(page)).local))
      await sleep(150)
      check('…the button stays pressed and says 360p', (await toggle(page).getAttribute('aria-pressed')) === 'true' && /360p/.test((await toggle(page).getAttribute('title')) ?? ''), await toggle(page).getAttribute('title'))
      let stored = await page.evaluate(() => localStorage.getItem('mumble-neo:settings:v1') ?? '')
      check('…and Low is remembered', stored.includes('"cameraQuality":"low"'))
      if (await menu.count()) await page.keyboard.press('Escape')

      await page.reload({ waitUntil: 'domcontentloaded' })
      await join_(page)
      stored = await page.evaluate(() => localStorage.getItem('mumble-neo:settings:v1') ?? '')
      check('after a reload the setting is still Low', stored.includes('"cameraQuality":"low"'))
      await page.locator('[data-camera-menu]').click()
      await menu.waitFor({ timeout: 3000 })
      check('…the menu checks Low', (await menu.getByRole('menuitemradio', { name: /^Low/ }).getAttribute('aria-checked')) === 'true')
      await page.keyboard.press('Escape')
      check('…and the camera starts at 640x360', (await cameraOn(page)) && (await camState(page)).local.height === 360, JSON.stringify((await camState(page)).local))
      check('quality: no unexpected browser errors', unexpected(errors).length === 0, unexpected(errors).slice(0, 3).join(' | '))
      await ctx.close()
    },
    async () => {
      // 9. The page hidden for a while stops receiving (document.visibilityState emulated).
      const { page, ctx, errors } = await joined()
      check('Alice is watched while the page shows', await camUntil(page, (st) => !!st.watching[2]))
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await sleep(2000)
      check('hidden briefly: still watching', !!(await camState(page)).watching[2])
      const stopped = await camUntil(page, (st) => !st.watching[2], 12000)
      check('hidden for more than 10 s: the watch stops', stopped, JSON.stringify((await camState(page)).watching))
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      check('shown again: the watch comes back', await camUntil(page, (st) => !!st.watching[2]), JSON.stringify((await camState(page)).watching))
      check('page hidden: no unexpected browser errors', unexpected(errors).length === 0, unexpected(errors).slice(0, 3).join(' | '))
      await ctx.close()
    },
    async () => {
      // 10. Layout: the responsive tiers with the grid open (your camera and Alice's), the phone.
      const { page, ctx, errors } = await joined()
      check('camera on for the layout sweep', await cameraOn(page))
      await tile(page, 2).waitFor({ timeout: 5000 })
      for (const width of [1920, 1440, 1100, 1000, 860, 700, 640]) {
        await page.setViewportSize({ width, height: 800 })
        await sleep(250)
        const m = await page.evaluate(() => {
          const de = document.documentElement
          const g = document.querySelector('[data-camera-grid]')?.getBoundingClientRect()
          const tiles = [...document.querySelectorAll('[data-camera-tile]')].map((t) => t.getBoundingClientRect())
          return {
            ox: de.scrollWidth > de.clientWidth,
            sw: de.scrollWidth,
            cw: de.clientWidth,
            grid: !!g && g.right <= de.clientWidth + 0.5 && g.left >= -0.5,
            tiles: tiles.length,
            tilesIn: !!g && tiles.every((t) => t.left >= g.left - 0.5 && t.right <= g.right + 0.5 && t.width > 40),
          }
        })
        check(`grid @ ${width}px: no horizontal overflow, tiles inside the grid`, !m.ox && m.grid && m.tiles === 2 && m.tilesIn, JSON.stringify(m))
      }
      await page.setViewportSize({ width: 1440, height: 900 })
      await sleep(250)
      await page.screenshot({ path: join(SHOTS, `wide-${SCHEME}-self-and-alice.png`) })

      await page.setViewportSize({ width: 390, height: 844 })
      await sleep(400)
      check('below 640px the phone layout replaces the glass window', (await page.locator('.phone').count()) === 1)
      const seg = page.locator('.phone-dock [data-camera-toggle]')
      check('the phone dock has a Camera segment', (await seg.count()) === 1 && (await seg.isVisible()))
      const sb = await seg.boundingBox()
      check('…a 44px target', sb && sb.width >= 44 && sb.height >= 44, JSON.stringify(sb))
      check('…pressed while live, labelled Cam off', (await seg.getAttribute('aria-pressed')) === 'true' && /Cam off/.test(await seg.innerText()), await seg.innerText())
      const pm = await page.evaluate(() => {
        const de = document.documentElement
        const g = document.querySelector('.phone [data-camera-grid]')?.getBoundingClientRect()
        const tiles = [...document.querySelectorAll('.phone [data-camera-tile]')].map((t) => t.getBoundingClientRect())
        return {
          ox: de.scrollWidth > de.clientWidth,
          grid: g ? { l: g.left, r: g.right, t: g.top, b: g.bottom, h: g.height } : null,
          vh: window.innerHeight,
          tilesIn: !!g && tiles.length === 2 && tiles.every((t) => t.left >= g.left - 0.5 && t.right <= g.right + 0.5),
        }
      })
      check('the phone grid fits: inside the width, under half the height, both tiles in it', !pm.ox && !!pm.grid && pm.grid.l >= 0 && pm.grid.r <= 390.5 && pm.grid.h <= pm.vh * 0.5 && pm.tilesIn, JSON.stringify(pm))
      // The phone's grid is a new one (new <video>, new canvas): both show a picture.
      const selfPx = await pictured(page, tile(page, 'self'))
      const alicePx = await pictured(page, tile(page, 2))
      check('on a phone your tile and Alice’s show a picture', selfPx.colours > 8 && alicePx.colours > 8, `${selfPx.colours} / ${alicePx.colours} colours`)
      await page.screenshot({ path: join(SHOTS, `narrow-${SCHEME}-grid.png`) })
      await tile(page, 2).click()
      await sleep(300)
      const fm = await page.evaluate(() => {
        const de = document.documentElement
        const g = document.querySelector('.phone [data-camera-grid]')
        const gr = g.getBoundingClientRect()
        const t = document.querySelector('.phone [data-camera-tile="2"]')?.getBoundingClientRect()
        const s = document.querySelector('.phone [data-camera-tile="self"]')?.getBoundingClientRect()
        return { ox: de.scrollWidth > de.clientWidth, w: t?.width, r: t?.right, scrolls: g.scrollHeight > g.clientHeight + 1, selfIn: !!s && s.bottom <= gr.bottom + 0.5 }
      })
      check('enlarged on a phone: the tile spans the width without overflow', !fm.ox && fm.r <= 390.5 && fm.w > 300, JSON.stringify(fm))
      check('…and the strip under it fits, unclipped', !fm.scrolls && fm.selfIn, JSON.stringify(fm))
      await page.screenshot({ path: join(SHOTS, `narrow-${SCHEME}-enlarged.png`) })
      await page.keyboard.press('Escape')
      for (const vp of [{ width: 360, height: 740 }, { width: 639, height: 800 }]) {
        await page.setViewportSize(vp)
        await sleep(250)
        const ox = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
        check(`phone @ ${vp.width}px with cameras has no horizontal overflow`, !ox)
      }
      await page.setViewportSize({ width: 390, height: 844 })
      await sleep(200)
      await seg.click()
      check('the dock segment turns the camera off', await camUntil(page, (st) => st.local.phase === 'idle'))
      check('layout: no unexpected browser errors', unexpected(errors).length === 0, unexpected(errors).slice(0, 3).join(' | '))
      await ctx.close()
    },
    async () => {
      // 11. The other colour scheme: screenshots wide and narrow with the grid open.
      const other = SCHEME === 'dark' ? 'light' : 'dark'
      for (const [name, vp] of [
        ['wide', { width: 1440, height: 900 }],
        ['narrow', { width: 390, height: 844 }],
      ]) {
        const l = await joined({ colorScheme: other })
        await cameraOn(l.page)
        await tile(l.page, 2).waitFor({ timeout: 5000 })
        await l.page.setViewportSize(vp)
        await sleep(300)
        await pictured(l.page, tile(l.page, 'self'))
        await pictured(l.page, tile(l.page, 2))
        await l.page.screenshot({ path: join(SHOTS, `${name}-${other}-grid.png`) })
        await l.ctx.close()
      }
    },
  )
} finally {
  await browser.close()
}

console.log(`\n  screenshots in ${SHOTS}`)
console.log(failures === 0 ? '\n  PASS\n' : `\n  ${failures} FAILURE(S)\n`)
process.exit(failures === 0 ? 0 : 1)
