/**
 * Photo viewer checks, against the fake engine (no server). The fake keeps
 * uploaded attachments (contracts/fakeEngine.ts), so the test uploads real
 * PNG / JPEG pictures drawn on a canvas and has Alice send them
 * (window.__mumbleNeoFake.putBlob + inject):
 *
 *   - a chat picture opens the viewer (a modal glass window titled after the
 *     file), fitted to the stage and never above 100 %
 *   - the zoom slider (10–800 %), + / - / 0 on the stage, the wheel
 *   - dragging pans a zoomed picture, clamped to its edges
 *   - rotating turns the footprint and fits again
 *   - previous / next (buttons and arrows) across the pictures, wrapping;
 *     "N of M pictures in this conversation" follows a picture that arrives
 *   - the slide show steps by itself every 3 s, even while the chat is busy
 *     (a picture arriving mid-slide is next, the countdown kept), and stops
 *     on a manual step
 *   - the Info pane: sent by, where, when, dimensions, size, type
 *   - Save a copy downloads under the shown name; Copy reaches the clipboard
 *   - Escape closes with the focus back on the chat picture; Show in
 *     conversation closes and lights up the message
 *   - the phone layout (under 640px) is full screen with every control
 *   - the control bar is the Windows Media Player style transport bar in
 *     both themes (the browser's scheme, Settings' "System default"): the
 *     light skin (ImageViewer) and the dark one (ImageViewerDark, with the
 *     darker glass and a dark stage), the same geometry (75px, a centred
 *     607px rig, the orb concentric with its ring and centred on the
 *     capsule), its glyphs, lobes, orb and Copy doing what the strip and
 *     keys do; the round buttons where the window is too narrow for it
 *   - screenshots (desktop and phone, light and dark) into $SHOTS
 *
 * Usage:
 *   LAB_URL=http://192.168.1.10:5329/ SHOTS=/some/dir node photo-viewer-test.mjs
 *   make photo-viewer      (starts Vite itself)
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { concurrently } from './integration/concurrently.mjs'

const BASE = (process.env.LAB_URL ?? 'http://127.0.0.1:5329/').replace(/\/?$/, '/')
const URL = `${BASE}?fake=1`
const SHOTS = process.env.SHOTS ?? './photo-viewer-shots'
mkdirSync(SHOTS, { recursive: true })

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const near = (a, b, tol = 2) => Math.abs(a - b) <= tol

// The three parts below run side by side, each in a browser of its own: two
// of them copy to the clipboard, which a browser shares between its contexts.
const browsers = []

async function joined({ width = 1440, height = 900, colorScheme = 'light', motion = false } = {}) {
  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  browsers.push(browser)
  // Reduced motion, except for the zoom checks (which must see any motion
  // the viewer makes): boxes read back final.
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme, acceptDownloads: true, reducedMotion: motion ? 'no-preference' : 'reduce' })
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new globalThis.URL(BASE).origin })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#display-name', { timeout: 20000 })
  await page.fill('#display-name', 'Zed')
  await page.click('button[type=submit]')
  await page.waitForSelector('.workspace', { timeout: 20000 })
  await page.waitForFunction(() => window.__mumbleNeoFake?.status().phase === 'connected')
  return { page, ctx, errors }
}

/** Alice sends one message with pictures drawn on a canvas: [{ w, h, type, hue }]. */
async function sendPictures(page, pics, text = '') {
  return page.evaluate(
    async ({ pics, text }) => {
      const fake = window.__mumbleNeoFake
      const me = fake.snapshotUsers().find((u) => u.session === fake.status().session)
      const hashes = []
      const sizes = []
      for (const p of pics) {
        const c = new OffscreenCanvas(p.w, p.h)
        const g = c.getContext('2d')
        // A sky, hills and a sun: enough detail to see zoom, pan and rotation.
        const sky = g.createLinearGradient(0, 0, 0, p.h)
        sky.addColorStop(0, `hsl(${p.hue} 70% 75%)`)
        sky.addColorStop(1, `hsl(${p.hue} 50% 35%)`)
        g.fillStyle = sky
        g.fillRect(0, 0, p.w, p.h)
        g.fillStyle = '#ffd75e'
        g.beginPath()
        g.arc(p.w * 0.75, p.h * 0.28, Math.min(p.w, p.h) * 0.12, 0, Math.PI * 2)
        g.fill()
        g.fillStyle = `hsl(${(p.hue + 120) % 360} 45% 32%)`
        g.beginPath()
        g.moveTo(0, p.h)
        g.bezierCurveTo(p.w * 0.3, p.h * 0.45, p.w * 0.6, p.h * 0.95, p.w, p.h * 0.6)
        g.lineTo(p.w, p.h)
        g.fill()
        g.fillStyle = '#fff'
        g.font = `bold ${Math.round(p.h / 12)}px sans-serif`
        g.fillText(`${p.w} × ${p.h}`, p.w * 0.06, p.h * 0.14)
        const blob = await c.convertToBlob({ type: p.type, quality: 0.9 })
        const bytes = new Uint8Array(await blob.arrayBuffer())
        sizes.push(bytes.length)
        hashes.push(await fake.putBlob('attachment', bytes, p.type))
      }
      fake.inject({ kind: 'text', message: { actor: 2, sessions: [], channels: [me.channel], trees: [], message: text, attachments: hashes } })
      const hex = (h) => Array.from(h.slice(0, 4), (b) => b.toString(16).padStart(2, '0')).join('')
      return { sizes, names: hashes.map((h, i) => `image-${hex(h)}.${pics[i].type === 'image/jpeg' ? 'jpg' : 'png'}`) }
    },
    { pics, text },
  )
}

const viewer = (page) => page.locator('[data-photo-viewer]')

/** The transport bar's geometry and skin, the same checks in both themes. */
async function transportBar(page, theme) {
  const g = await page.evaluate(() => {
    const bar = document.querySelector('.pv-ctl')
    const box = (el) => el?.getBoundingClientRect()
    const q = (sel) => bar.querySelector(sel)
    const rig = box(q('.v-wmpbar__rig'))
    const b = box(bar)
    const mid = (el) => {
      const r = box(el)
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    }
    return {
      wmp: bar.classList.contains('v-wmpbar'),
      round: document.querySelectorAll('.pv-window .v-roundbtn').length,
      height: b.height,
      rigWidth: rig?.width,
      centred: Math.abs(rig.x + rig.width / 2 - (b.x + b.width / 2)),
      order: [...bar.querySelectorAll('.v-wmptrans button')].map((x) => x.getAttribute('aria-label')).join(' | '),
      ring: mid(q('.v-wmporb')),
      ball: mid(q('.v-wmporb__ball')),
      play: mid(q('.v-wmporb svg path, .v-wmporb svg rect')),
      prev: mid(q('.v-wmplobe--prev')),
      next: mid(q('.v-wmplobe--next')),
      caps: mid(q('.v-wmptrans__caps')),
      glyph: getComputedStyle(q('.v-wmpglyph')).color,
    }
  })
  check(`${theme}: the media transport bar, not the round buttons`, g.wmp && g.round === 0, JSON.stringify({ wmp: g.wmp, round: g.round }))
  check(`${theme}: the bar is 75px plus its border, the 607px rig centred`, g.height === 76 && g.rigWidth === 607 && g.centred < 1, JSON.stringify({ h: g.height, w: g.rigWidth, c: g.centred }))
  check(`${theme}: the capsule holds Previous, the orb, Next`, g.order === 'Previous picture | Play a slide show of this conversation’s pictures | Next picture', g.order)
  const ys = [g.ring.y, g.ball.y, g.play.y, g.prev.y, g.next.y]
  check(`${theme}: ring, ball, play glyph and lobes share one centre line`, Math.max(...ys) - Math.min(...ys) <= 0.5, JSON.stringify(ys))
  check(`${theme}: the orb is concentric and centred on the capsule`, Math.abs(g.ring.x - g.ball.x) <= 0.5 && Math.abs(g.ring.x - g.caps.x) <= 0.5, JSON.stringify({ ring: g.ring.x, ball: g.ball.x, caps: g.caps.x }))
  const skin = theme === 'dark' ? 'rgb(243, 245, 248)' : 'rgb(43, 58, 74)'
  check(`${theme}: the ${theme} skin (glyph colour)`, g.glyph === skin, g.glyph)
  await page.locator('.pv-ctl').screenshot({ path: join(SHOTS, `viewer-bar-${theme}.png`) })
}
const position = (page) => page.locator('[data-pv-position]').innerText()

/**
 * Watch the picture from the next frame on: every frame it is visible, how
 * far its centre is from the stage's and whether its size is still changing.
 * The picture must appear centred and at its size, with no slide or zoom in.
 * (The fake engine's pictures load within the viewer's first frame, so the
 * slide-in this guards against shows in transfers-e2e, against a real server.)
 */
async function watchPlacement(page) {
  await page.evaluate(() => {
    const seen = (window.__pvPlacement = [])
    let t0 = performance.now() + 4000
    const tick = () => {
      const img = document.querySelector('[data-pv-image]')
      const stage = document.querySelector('.pv-stage')
      if (img && stage && getComputedStyle(img).visibility !== 'hidden') {
        const a = img.getBoundingClientRect()
        const b = stage.getBoundingClientRect()
        if (!seen.length) t0 = performance.now()
        seen.push({ dx: Math.round(a.left + a.width / 2 - (b.left + b.width / 2)), dy: Math.round(a.top + a.height / 2 - (b.top + b.height / 2)), w: Math.round(a.width), anim: img.getAnimations().map((x) => x.transitionProperty ?? x.animationName).join(',') })
      }
      if (performance.now() - t0 < 500) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  return async () => {
    await page.waitForFunction(() => window.__pvPlacement.length > 0, null, { timeout: 5000 }).catch(() => {})
    await sleep(600)
    const seen = await page.evaluate(() => window.__pvPlacement)
    const off = seen.filter((f) => Math.abs(f.dx) > 1 || Math.abs(f.dy) > 1 || f.anim)
    const sizes = new Set(seen.map((f) => f.w))
    return { ok: seen.length > 0 && off.length === 0 && sizes.size === 1, detail: `${seen.length} frames, ${off.length} off-centre (first ${JSON.stringify(off[0] ?? null)}), widths ${[...sizes].join('/')}` }
  }
}

/**
 * The slide show in a busy chat: Alice posts a line every 400 ms (faster than
 * the 3 s slide), and the show still steps every 3 s; a picture that arrives
 * mid-slide takes its place in the sequence without restarting the countdown.
 * Starts stopped on "3 of 4", ends stopped on "5 of 5".
 */
async function busySlideShow(page, orb, names) {
  const SLIDE = 3000
  const waitPos = async (prefix) => {
    const t = Date.now()
    await page.waitForFunction((p) => document.querySelector('[data-pv-position]')?.textContent.startsWith(p), prefix, { timeout: SLIDE + 1500 }).catch(() => {})
    return Date.now() - t
  }
  await page.evaluate(() => {
    const fake = window.__mumbleNeoFake
    const me = fake.snapshotUsers().find((u) => u.session === fake.status().session)
    let n = 0
    window.__chatter = setInterval(() => {
      fake.inject({ kind: 'text', message: { actor: 2, sessions: [], channels: [me.channel], trees: [], message: `chatter ${++n}`, attachments: [] } })
    }, 400)
  })
  await orb.click()
  let took = await waitPos('4 of 4')
  check('busy chat: the slide show still steps within 3 s', (await position(page)).startsWith('4 of 4') && took <= SLIDE + 900, `${await position(page)} after ${took} ms`)
  await sleep(1500)
  names.push(...(await sendPictures(page, [{ w: 500, h: 500, type: 'image/png', hue: 30 }])).names)
  took = 1500 + (await waitPos('5 of 5'))
  check('busy chat: a picture arriving mid-slide is next, the countdown not restarted', (await position(page)).startsWith('5 of 5') && took <= SLIDE + 900, `${await position(page)} after ${took} ms`)
  await page.evaluate(() => clearInterval(window.__chatter))
  await orb.click()
  check('busy chat: the orb stops it', (await orb.getAttribute('aria-pressed')) === 'false')
}
/** The picture's drawn box and the stage's, from the DOM. */
const boxes = (page) =>
  page.evaluate(() => {
    const img = document.querySelector('[data-pv-image]')
    const stage = document.querySelector('.pv-stage')
    const r = (e) => {
      const b = e.getBoundingClientRect()
      return { x: b.x, y: b.y, w: b.width, h: b.height }
    }
    return { img: r(img), stage: r(stage), nat: { w: img.naturalWidth, h: img.naturalHeight }, width: parseFloat(img.style.width), transform: img.style.transform }
  })
/** Let React render (transitions are off: reduced motion). */
const settle = () => sleep(120)

/* ── Zoom feel: the zoom as the hand meets it, with motion on ──────────────
 *
 * Each input is watched frame by frame (requestAnimationFrame, the picture's
 * drawn box): how far the zoom goes per wheel notch, per trackpad stream and
 * per pinch; whether the picture point under the pointer (wheel, double-click)
 * or the stage centre (keys, slider) stays put on every frame; that no CSS
 * transition or animation runs on the picture; and that it moves one way to
 * its final place and then holds still (no lag, overshoot or drift).
 * Traces go to $SHOTS/zoom-*.json.
 */
const ZOOM_STOPS = [0.1, 0.25, 0.5, 0.67, 1, 1.5, 2, 3, 4, 6, 8]

/** Start recording the picture's box every frame; the returned stop() gives the frames. */
async function record(page) {
  await page.evaluate(() => {
    const frames = (window.__pvFrames = [])
    window.__pvRec = true
    const tick = () => {
      const img = document.querySelector('[data-pv-image]')
      if (img) {
        const r = img.getBoundingClientRect()
        frames.push({ t: Math.round(performance.now()), x: r.x, y: r.y, w: r.width, h: r.height, anim: img.getAnimations().map((a) => a.transitionProperty ?? a.animationName).join(',') })
      }
      if (window.__pvRec) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  return async (name, settleMs = 450) => {
    await sleep(settleMs)
    const frames = await page.evaluate(() => {
      window.__pvRec = false
      return window.__pvFrames
    })
    writeFileSync(join(SHOTS, `zoom-${name}.json`), JSON.stringify(frames))
    return frames
  }
}

/** The picture's display scale from its drawn box (any quarter turn). */
const scaleOfBox = (f, nat) => Math.sqrt((f.w * f.h) / (nat.w * nat.h))

/**
 * What a trace shows: the worst distance of the anchor (client point `at`,
 * as a fraction of the first frame's box) from where it started; frames
 * with an animation running; whether x, y and width move one way only (no
 * overshoot); and frames still moving in the last 300 ms, when the input
 * has long ended (lag, drift).
 */
function analyse(frames, at) {
  const f0 = frames[0]
  const u = { x: (at.x - f0.x) / f0.w, y: (at.y - f0.y) / f0.h }
  let drift = 0
  for (const f of frames) drift = Math.max(drift, Math.hypot(f.x + u.x * f.w - at.x, f.y + u.y * f.h - at.y))
  const animated = frames.filter((f) => f.anim).length
  const last = frames[frames.length - 1]
  const oneWay = (k) => {
    let dir = 0
    for (let i = 1; i < frames.length; i++) {
      const d = frames[i][k] - frames[i - 1][k]
      if (Math.abs(d) < 0.5) continue
      const s = Math.sign(d)
      if (dir && s !== dir) return false
      dir = s
    }
    return true
  }
  const monotone = oneWay('x') && oneWay('y') && oneWay('w')
  // Drift after: frames that leave the final place once the picture has
  // reached it. (A busy machine may land the last input a frame late; that
  // is not drift, and a running transition shows up in `animated`.)
  const off = (f) => Math.abs(f.x - last.x) > 0.5 || Math.abs(f.y - last.y) > 0.5 || Math.abs(f.w - last.w) > 0.5
  const landed = frames.findIndex((f) => !off(f))
  const moving = frames.slice(landed).filter(off).length
  return { drift: +drift.toFixed(2), animated, monotone, moving, frames: frames.length }
}

async function zoomFeel() {
  console.log('zoom feel (motion on)')
  const { page, ctx, errors } = await joined({ motion: true })
  const nat = { w: 1920, h: 1080 }
  await sendPictures(page, [{ ...nat, type: 'image/png', hue: 210 }])
  await page.locator('[data-photo-key]').first().click()
  await viewer(page).waitFor()
  await page.waitForFunction(() => document.querySelector('[data-pv-image]')?.naturalWidth > 0)
  await sleep(400)
  const stageBox = (await boxes(page)).stage
  const cx = stageBox.x + stageBox.w / 2
  const cy = stageBox.y + stageBox.h / 2
  const fit = Math.min(1, (stageBox.w - 48) / nat.w, (stageBox.h - 48) / nat.h)
  const scale = async () => scaleOfBox((await boxes(page)).img, nat)
  const stage = page.locator('.pv-stage')
  const toActual = async () => {
    await stage.focus()
    await page.keyboard.press('0')
    await sleep(300)
    await stage.dblclick({ position: { x: stageBox.w / 2, y: stageBox.h / 2 } })
    await sleep(400)
  }
  const wheel = async (n, dx, dy, gap) => {
    for (let i = 0; i < n; i++) {
      await page.mouse.wheel(dx, dy)
      if (gap) await sleep(gap)
    }
  }
  const P = { x: cx + 180, y: cy + 90 }
  const say = (r) => `drift ${r.drift}px, ${r.animated}/${r.frames} frames animated, ${r.monotone ? 'one way' : 'back and forth'}, ${r.moving} frames moving after`
  const times = (a, b) => `${a.toFixed(3)} → ${b.toFixed(3)} (×${(b / a).toFixed(3)})`

  // A mouse wheel notch (Chromium: 100 px a notch), around the pointer.
  await toActual()
  await page.mouse.move(P.x, P.y)
  const sA = await scale()
  let stop = await record(page)
  await wheel(1, 0, -100, 0)
  let r = analyse(await stop('mouse-1-notch'), P)
  let s1 = await scale()
  check('mouse: one notch zooms in by 1.1–1.25×', s1 / sA >= 1.1 && s1 / sA <= 1.25, times(sA, s1))
  check('mouse: one notch keeps the point under the pointer, no transition, no drift after', r.drift <= 2 && r.animated === 0 && r.moving === 0, say(r))
  let s0 = s1
  stop = await record(page)
  await wheel(3, 0, -100, 40)
  r = analyse(await stop('mouse-3-notches-fast'), P)
  s1 = await scale()
  check('mouse: three quick notches zoom 1.33–1.95×', s1 / s0 >= 1.33 && s1 / s0 <= 1.95, times(s0, s1))
  check('mouse: quick notches follow the wheel, the pointer’s point still on every frame', r.drift <= 2 && r.animated === 0, say(r))
  check('mouse: it moves one way and stops (no overshoot, no drift after)', r.monotone && r.moving === 0, say(r))
  stop = await record(page)
  await wheel(4, 0, 100, 40)
  r = analyse(await stop('mouse-4-notches-out'), P)
  s1 = await scale()
  check('mouse: as many notches out return to the size before, around the pointer', Math.abs(s1 / sA - 1) < 0.01 && r.drift <= 2 && r.animated === 0, `${times(sA, s1)}, ${say(r)}`)

  // A trackpad: a stream of small deltas (a gentle two-finger swipe, 150 px in all).
  await toActual()
  await page.mouse.move(P.x, P.y)
  s0 = await scale()
  stop = await record(page)
  await wheel(50, 0, -3, 8)
  r = analyse(await stop('trackpad-swipe-in'), P)
  s1 = await scale()
  check('trackpad: 50 small deltas (150 px) zoom like 1.5 notches, 1.15–1.6×', s1 / s0 >= 1.15 && s1 / s0 <= 1.6, times(s0, s1))
  check('trackpad: the point under the pointer stays, no transition, no drift after', r.drift <= 2 && r.animated === 0 && r.moving === 0, say(r))
  stop = await record(page)
  await wheel(50, 0, 3, 8)
  r = analyse(await stop('trackpad-swipe-out'), P)
  const s2 = await scale()
  check('trackpad: the same swipe back returns to the size before', Math.abs(s2 / s0 - 1) < 0.01 && r.drift <= 2, `${times(s0, s2)}, ${say(r)}`)
  await toActual()
  await page.mouse.move(P.x, P.y)
  s0 = await scale()
  await wheel(6, 60, 0, 10)
  await sleep(300)
  s1 = await scale()
  check('trackpad: sideways scrolling does not zoom', Math.abs(s1 / s0 - 1) < 0.001, times(s0, s1))

  // The browser's pinch: ctrl + small wheel deltas (Chromium: scale = e^(-deltaY / 100)).
  await toActual()
  await page.mouse.move(P.x, P.y)
  s0 = await scale()
  stop = await record(page)
  await page.keyboard.down('Control')
  await wheel(20, 0, -2.5, 8)
  await page.keyboard.up('Control')
  r = analyse(await stop('pinch-in'), P)
  s1 = await scale()
  check('pinch: spreading by e^0.5 zooms ×1.4–1.9 (follows the fingers)', s1 / s0 >= 1.4 && s1 / s0 <= 1.9, times(s0, s1))
  check('pinch: the point between the fingers stays, no transition', r.drift <= 2 && r.animated === 0 && r.moving === 0, say(r))

  // Keys: the zoom stops, around the stage centre (from a picture panned off centre).
  await toActual()
  await page.mouse.move(cx, cy)
  await page.mouse.down()
  await page.mouse.move(cx - 150, cy - 60, { steps: 5 })
  await page.mouse.up()
  await sleep(300)
  await stage.focus()
  const C = { x: cx, y: cy }
  const seq = []
  for (const k of ['+', '+', '-', '-', '-']) {
    stop = await record(page)
    await page.keyboard.press(k)
    r = analyse(await stop(`key-${seq.length}`), C)
    seq.push({ k, s: await scale(), ...r })
  }
  const below = ZOOM_STOPS.filter((z) => z < 1 && z > fit + 0.005).pop() ?? fit
  const want = [1.5, 2, 1.5, 1, below]
  check('keys: + and - walk the zoom stops (100 → 150 → 200 → 150 → 100 → the stop below)', seq.every((x, i) => Math.abs(x.s - want[i]) < 0.006), seq.map((x) => `${x.k}${Math.round(x.s * 100)}%`).join(' '))
  check('keys: the stage centre’s point stays on every frame, landing at once', seq.every((x) => x.drift <= 2 && x.monotone && x.moving === 0), seq.map((x) => say(x)).join(' | '))
  await page.keyboard.press('0')
  await sleep(300)
  stop = await record(page)
  await page.keyboard.press('+')
  r = analyse(await stop('key-from-fit'), C)
  const above = ZOOM_STOPS.find((z) => z > fit + 0.005)
  s1 = await scale()
  check(`keys: + from fit goes to the next stop (${Math.round(above * 100)} %)`, Math.abs(s1 - above) < 0.006 && r.monotone && r.moving === 0, `${Math.round(fit * 100)} → ${Math.round(s1 * 100)} %, ${say(r)}`)
  await page.keyboard.press('-')
  await sleep(300)
  s1 = await scale()
  check('keys: - comes back to fit', Math.abs(s1 - fit) < 0.006, `${s1.toFixed(3)} vs ${fit.toFixed(3)}`)

  // The slider: around the stage centre, from a panned picture.
  await toActual()
  await page.mouse.move(cx, cy)
  await page.mouse.down()
  await page.mouse.move(cx + 120, cy + 50, { steps: 5 })
  await page.mouse.up()
  await sleep(300)
  await viewer(page).getByRole('button', { name: 'Change the display size' }).click()
  await page.locator('[data-pv-slider]').waitFor()
  s0 = await scale()
  stop = await record(page)
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowUp')
  r = analyse(await stop('slider-up'), C)
  s1 = await scale()
  check('slider: three steps up zoom in a little (×1.05–1.5)', s1 / s0 >= 1.05 && s1 / s0 <= 1.5, times(s0, s1))
  check('slider: the stage centre’s point stays, no transition, no drift after', r.drift <= 2 && r.animated === 0 && r.moving === 0, say(r))
  await page.keyboard.press('Escape')

  // Double-click: actual size around the point clicked, then fit.
  await stage.focus()
  await page.keyboard.press('0')
  await sleep(300)
  const D = { x: cx + 120, y: cy + 60 }
  stop = await record(page)
  await page.mouse.dblclick(D.x, D.y)
  r = analyse(await stop('dblclick'), D)
  s1 = await scale()
  check('double-click: actual size, the point clicked stays under the pointer', Math.abs(s1 - 1) < 0.006 && r.drift <= 2 && r.monotone && r.moving === 0, `${s1.toFixed(3)}, ${say(r)}`)
  stop = await record(page)
  await page.mouse.dblclick(D.x, D.y)
  r = analyse(await stop('dblclick-fit'), D)
  const fb = await boxes(page)
  s1 = await scale()
  check('double-click again: fit, centred, landing at once', Math.abs(s1 - fit) < 0.006 && near(fb.img.x + fb.img.w / 2, cx, 1) && near(fb.img.y + fb.img.h / 2, cy, 1) && r.monotone && r.moving === 0, say(r))

  // Rotated a quarter turn: the wheel still zooms around the pointer.
  await viewer(page).getByRole('button', { name: 'Rotate clockwise' }).click()
  await sleep(300)
  // Up the stops until the turned picture overhangs the stage both ways (so
  // nothing is held centred and the pointer's point can stay exactly).
  await stage.focus()
  for (let i = 0; i < 8; i++) {
    const { img } = await boxes(page)
    if (img.w > stageBox.w && img.h > stageBox.h) break
    await page.keyboard.press('+')
    await sleep(100)
  }
  await page.mouse.move(P.x, P.y)
  s0 = await scale()
  stop = await record(page)
  await wheel(3, 0, -100, 40)
  r = analyse(await stop('rotated-wheel'), P)
  s1 = await scale()
  check('rotated: the wheel zooms around the pointer, no transition', s1 > s0 * 1.3 && r.drift <= 2 && r.animated === 0 && r.moving === 0, `${times(s0, s1)}, ${say(r)}`)
  // Zoomed out hard: the picture comes back to the centre, never adrift.
  await wheel(30, 0, 100, 5)
  await sleep(300)
  const rb = await boxes(page)
  check('zoomed all the way out: the picture is centred, not left adrift', near(rb.img.x + rb.img.w / 2, cx, 1) && near(rb.img.y + rb.img.h / 2, cy, 1), `centre off by ${(rb.img.x + rb.img.w / 2 - cx).toFixed(1)},${(rb.img.y + rb.img.h / 2 - cy).toFixed(1)}`)
  await viewer(page).getByRole('button', { name: 'Rotate counterclockwise' }).click()
  await sleep(300)

  // Zoomed in and dragged to a corner, then zoomed out at that corner: no gap
  // opens between the picture and the stage edge while it is the larger.
  await toActual()
  for (let i = 0; i < 2; i++) await page.keyboard.press('+')
  await sleep(300)
  await page.mouse.move(cx, cy)
  await page.mouse.down()
  await page.mouse.move(cx + 3000, cy + 3000, { steps: 4 })
  await page.mouse.up()
  await page.mouse.move(stageBox.x + stageBox.w - 20, stageBox.y + stageBox.h - 20)
  stop = await record(page)
  await wheel(2, 0, 100, 40)
  const corner = await stop('corner-out')
  let gap = 0
  for (const f of corner) {
    if (f.w > stageBox.w && f.h > stageBox.h) gap = Math.max(gap, f.x - stageBox.x, f.y - stageBox.y, stageBox.x + stageBox.w - (f.x + f.w), stageBox.y + stageBox.h - (f.y + f.h))
  }
  check('zooming out at a corner opens no gap at the edges, on any frame', gap <= 0.5, `worst gap ${gap.toFixed(1)}px over ${corner.length} frames`)

  check('zoom feel: no page errors', errors.length === 0, errors.join(' | '))
  await ctx.close()
}

/**
 * Escape closes the viewer whatever has the focus: after a click on any
 * control of the bar (the transport bar, and the round buttons under 720px),
 * on the strip, on the bar's bare background, in the Info pane, and with the
 * focus fallen to <body> (Safari and Firefox on macOS do not focus a clicked
 * button). An open File menu or zoom popover takes the first Escape; the
 * next one closes the viewer. The focus goes back to the chat picture.
 */
async function escapeEverywhere() {
  console.log('Escape closes the viewer from anywhere')
  const { page, ctx, errors } = await joined()
  await sendPictures(page, [
    { w: 1200, h: 800, type: 'image/png', hue: 20 },
    { w: 800, h: 600, type: 'image/png', hue: 250 },
  ])
  const pic = page.locator('[data-photo-key]').first()
  await pic.waitFor()
  const opener = await pic.getAttribute('data-photo-key')
  const bar = (name) => viewer(page).locator('.pv-ctl').getByRole('button', { name, exact: true })
  const strip = (name) => viewer(page).locator('.pv-bar').getByRole('button', { name, exact: true })
  const tries = {
    Previous: () => bar('Previous picture').click(),
    'the orb': () => bar('Play a slide show of this conversation’s pictures').click(),
    Next: () => bar('Next picture').click(),
    'fit / actual size': () => bar('Actual size (0)').click(),
    'rotate counterclockwise': () => bar('Rotate counterclockwise').click(),
    'rotate clockwise': () => bar('Rotate clockwise').click(),
    'Save a copy': async () => {
      const dl = page.waitForEvent('download')
      await bar('Save a copy').click()
      await dl
    },
    'the strip’s Info': () => strip('Info').click(),
    'the Info pane’s text': async () => {
      await strip('Info').click()
      await viewer(page).locator('.pv-info__list').click()
    },
    'the bar’s bare background': async () => {
      const b = await page.locator('.pv-ctl').boundingBox()
      await page.mouse.click(b.x + 6, b.y + b.height / 2)
    },
    'the strip’s position text': () => viewer(page).locator('[data-pv-position]').click(),
    'Next, the focus left on <body> (Safari)': async () => {
      await bar('Next picture').click()
      await page.evaluate(() => document.activeElement?.blur())
    },
  }
  const open = async () => {
    await pic.click()
    await viewer(page).waitFor()
    await page.waitForFunction(() => document.querySelector('[data-pv-image]')?.naturalWidth > 0)
  }
  const closesOnEscape = async (label, act) => {
    await open()
    await act()
    await sleep(100)
    const focus = await page.evaluate(() => document.activeElement?.tagName.toLowerCase() + (document.activeElement?.className ? '.' + document.activeElement.className.split(' ')[0] : ''))
    await page.keyboard.press('Escape')
    const closed = await viewer(page).waitFor({ state: 'detached', timeout: 1500 }).then(() => true, () => false)
    const back = closed && (await page.evaluate(() => document.activeElement?.getAttribute('data-photo-key')))
    check(`${label}: Escape closes the viewer, the focus back on the chat picture`, closed && back === opener, `focus was on ${focus}; ${closed ? `focus now on ${back}` : 'still open'}`)
    if (!closed) await viewer(page).getByRole('button', { name: 'Close the photo viewer' }).first().click()
  }
  const firstEscapeCloses = async (label, openIt, popup) => {
    await open()
    await openIt()
    await page.locator(popup).waitFor()
    await page.keyboard.press('Escape')
    await sleep(150)
    const popupGone = (await page.locator(popup).count()) === 0
    const stillOpen = (await viewer(page).count()) === 1
    await page.keyboard.press('Escape')
    const closed = await viewer(page).waitFor({ state: 'detached', timeout: 1500 }).then(() => true, () => false)
    check(`${label}: the first Escape closes only it, the next one the viewer`, popupGone && stillOpen && closed, JSON.stringify({ popupGone, stillOpen, closed }))
    if (!closed) await viewer(page).getByRole('button', { name: 'Close the photo viewer' }).first().click()
  }
  for (const [width, layout] of [
    [1440, 'transport bar'],
    [700, 'round buttons'],
  ]) {
    await page.setViewportSize({ width, height: 900 })
    await sleep(200)
    for (const [name, act] of Object.entries(tries)) await closesOnEscape(`${layout}: ${name}`, act)
    await firstEscapeCloses(`${layout}: the File menu`, () => strip('File').click(), '[role=menu]')
    await firstEscapeCloses(`${layout}: the zoom popover`, () => bar('Change the display size').click(), '[data-pv-slider]')
  }
  check('Escape: no page errors', errors.length === 0, errors.join(' | '))
  await ctx.close()
}
await concurrently(
  zoomFeel,
  escapeEverywhere,
  async () => {
    /* ── Desktop ─────────────────────────────────────────────────────────── */

    console.log('desktop, light')
    {
      const { page, ctx, errors } = await joined()
      const first = await sendPictures(page, [{ w: 1920, h: 1080, type: 'image/png', hue: 210 }], 'the draft board')
      const more = await sendPictures(page, [
        { w: 800, h: 1200, type: 'image/jpeg', hue: 120 },
        { w: 400, h: 300, type: 'image/png', hue: 30 },
      ])
      const names = [...first.names, ...more.names]
      const sizes = [...first.sizes, ...more.sizes]
      const pictures = page.locator('[data-photo-key]')
      await page.waitForFunction(() => [...document.querySelectorAll('[data-photo-key] img')].filter((i) => i.complete && i.naturalWidth).length === 3)
      check('the chat shows three pictures, each with its name and size under it', (await pictures.count()) === 3)
      const caption = await page.locator('.conv-photo__caption').first().innerText()
      check('the caption names the file and its size', caption.startsWith(names[0]) && /KB|bytes/.test(caption), caption)
      check('the chat picture has the zoom-in cursor', (await pictures.first().evaluate((e) => getComputedStyle(e).cursor)) === 'zoom-in')
      await page.screenshot({ path: join(SHOTS, 'chat-pictures.png') })

      const placed = await watchPlacement(page)
      await pictures.first().click()
      await viewer(page).waitFor()
      await page.waitForFunction(() => document.querySelector('[data-pv-image]')?.naturalWidth > 0)
      const opening = await placed()
      check('the picture appears centred at its size, with no slide or zoom in', opening.ok, opening.detail)
      await settle()
      const title = await viewer(page).getAttribute('aria-labelledby').then((id) => page.locator(`[id="${id}"]`).innerText())
      check('the viewer is titled after the file', title === `${names[0]} - Mumble Neo Photo Viewer`, title)
      check('it is a modal dialog', (await viewer(page).getAttribute('role')) === 'dialog' && (await viewer(page).getAttribute('aria-modal')) === 'true')
      check('the page behind is inert', await page.evaluate(() => document.getElementById('root').hasAttribute('inert')))
      check('position reads 1 of 3', (await position(page)).replace(/\s+/g, ' ').trim() === '1 of 3 pictures in this conversation', await position(page))
      check('the stage has the focus', await page.evaluate(() => document.activeElement?.classList.contains('pv-stage')))
      await transportBar(page, 'light')

      // Fit.
      let b = await boxes(page)
      const fit = Math.min(1, (b.stage.w - 48) / 1920, (b.stage.h - 48) / 1080)
      check('the picture is fitted to the stage', near(b.img.w, 1920 * fit) && near(b.img.h, 1080 * fit), `${b.img.w}×${b.img.h}, fit ${fit.toFixed(3)}`)
      check('the fitted picture is centred', near(b.img.x + b.img.w / 2, b.stage.x + b.stage.w / 2) && near(b.img.y + b.img.h / 2, b.stage.y + b.stage.h / 2))
      await page.screenshot({ path: join(SHOTS, 'viewer-desktop-light.png') })

      // The slider.
      await viewer(page).getByRole('button', { name: 'Change the display size' }).click()
      const slider = page.locator('[data-pv-slider]')
      await slider.waitFor()
      check('the slider is logarithmic: 100 even steps', (await slider.getAttribute('min')) === '0' && (await slider.getAttribute('max')) === '100')
      check('the slider takes the focus at the fitted size', await slider.evaluate((e, f) => e === document.activeElement && e.getAttribute('aria-valuetext') === `${Math.round(f * 100)}%`, fit))
      await page.screenshot({ path: join(SHOTS, 'viewer-zoom-slider.png') })
      await page.keyboard.press('End')
      await settle()
      b = await boxes(page)
      check('End on the slider zooms to 800 %', near(b.width, 1920 * 8), String(b.width))
      check('the zoom label flashes the new size', (await page.locator('[data-pv-zoomlabel]').innerText()) === '800%')
      await page.keyboard.press('Home')
      await settle()
      b = await boxes(page)
      check('Home zooms to 10 %', near(b.width, 192), String(b.width))
      await slider.evaluate((e) => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        // The position of 100 % (log 10 / log 80 of the way up), which snaps to it.
        set.call(e, String(Math.round((Math.log(10) / Math.log(80)) * 100)))
        e.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await settle()
      b = await boxes(page)
      check('the slider sets 100 %', near(b.width, 1920), String(b.width))
      await page.keyboard.press('Escape')
      check('Escape closes the slider first, not the viewer', (await page.locator('[data-pv-slider]').count()) === 0 && (await viewer(page).count()) === 1)

      // Keys on the stage.
      await page.locator('.pv-stage').focus()
      await page.keyboard.press('0')
      await settle()
      b = await boxes(page)
      check('0 fits again', near(b.width, 1920 * fit), String(b.width))
      await page.keyboard.press('+')
      await settle()
      b = await boxes(page)
      const stopAbove = ZOOM_STOPS.find((z) => z > fit * 1.005)
      check('+ zooms in to the next zoom stop', near(b.width, 1920 * stopAbove), `${b.width} (${Math.round(stopAbove * 100)} %)`)
      await page.keyboard.press('-')
      await settle()
      b = await boxes(page)
      check('- zooms back to fit', near(b.width, 1920 * fit), String(b.width))

      // The wheel, around the pointer (from 100 %, so the pan has room either way).
      await page.keyboard.press('+')
      await page.keyboard.press('+')
      await settle()
      const cx = b.stage.x + b.stage.w / 2
      const cy = b.stage.y + b.stage.h / 2
      await page.mouse.move(cx + 200, cy + 100)
      const before = await boxes(page)
      const ptX = (cx + 200 - before.img.x) / before.img.w
      await page.mouse.wheel(0, -100)
      await settle()
      b = await boxes(page)
      check('the wheel zooms in', b.img.w > before.img.w * 1.1, `${before.img.w} → ${b.img.w}`)
      check('the wheel keeps the point under the pointer', near(b.img.x + ptX * b.img.w, cx + 200, 3), `${(b.img.x + ptX * b.img.w).toFixed(1)} vs ${cx + 200}`)

      // Drag to pan (actual size: 1920×1080 overhangs the stage).
      await page.keyboard.press('0')
      await page.locator('.pv-stage').dblclick({ position: { x: 20, y: 20 } })
      await settle()
      b = await boxes(page)
      check('double-click toggles to actual size', near(b.width, 1920), String(b.width))
      const dblFit = b
      await page.mouse.move(cx, cy)
      await page.mouse.down()
      await page.mouse.move(cx - 120, cy - 40, { steps: 6 })
      await page.mouse.up()
      b = await boxes(page)
      check('dragging pans the picture', near(b.img.x, dblFit.img.x - 120) && near(b.img.y, dblFit.img.y - 40), `${dblFit.img.x},${dblFit.img.y} → ${b.img.x},${b.img.y}`)
      await page.mouse.move(cx, cy)
      await page.mouse.down()
      await page.mouse.move(cx - 3000, cy - 3000, { steps: 6 })
      await page.mouse.up()
      b = await boxes(page)
      check('panning stops at the picture’s edge', near(b.img.x + b.img.w, b.stage.x + b.stage.w) && near(b.img.y + b.img.h, b.stage.y + b.stage.h))
      check('the stage shows the grab cursor while zoomed', (await page.locator('.pv-stage').evaluate((e) => getComputedStyle(e).cursor)) === 'grab')
      await page.locator('.pv-stage').dblclick()
      await settle()
      b = await boxes(page)
      check('double-click fits again', near(b.width, 1920 * fit), String(b.width))

      // Rotate.
      await viewer(page).getByRole('button', { name: 'Rotate clockwise' }).click()
      await settle()
      b = await boxes(page)
      const fitR = Math.min(1, (b.stage.w - 48) / 1080, (b.stage.h - 48) / 1920)
      check('rotating clockwise turns the picture a quarter', b.transform.includes('rotate(90deg)'), b.transform)
      check('the rotated picture fits the stage on its side', near(b.img.w, 1080 * fitR) && near(b.img.h, 1920 * fitR), `${b.img.w}×${b.img.h}`)
      await viewer(page).getByRole('button', { name: 'Rotate counterclockwise' }).click()
      await settle()
      b = await boxes(page)
      check('rotating back restores the fit', b.transform.includes('rotate(0deg)') && near(b.img.w, 1920 * fit))

      // Info.
      await viewer(page).getByRole('button', { name: 'Info' }).click()
      const info = page.locator('[data-pv-info]')
      await info.waitFor()
      const row = (k) => info.locator(`[data-pv-row="${k}"] dd`).innerText()
      const alice = await page.evaluate(() => window.__mumbleNeoFake.snapshotUsers().find((u) => u.session === 2)?.name)
      check('Info: the file name', (await info.locator('.pv-info__name').innerText()) === names[0])
      check('Info: sent by', (await row('Sent by')) === alice, await row('Sent by'))
      check('Info: where', (await row('Where')).startsWith('#'), await row('Where'))
      check('Info: when', (await row('When')).startsWith('Today, '), await row('When'))
      check('Info: dimensions', (await row('Dimensions')) === '1920 × 1080 pixels', await row('Dimensions'))
      check('Info: size', (await row('Size')) === `${Math.round(sizes[0] / 1024)} KB`, await row('Size'))
      check('Info: type', (await row('Type')) === 'PNG image', await row('Type'))
      await settle()
      // The picture refits after the stage narrows: a frame or two, longer on a
      // busy machine (suites side by side in make gate).
      const fitsInfo = (b) => near(b.img.w, 1920 * Math.min(1, (b.stage.w - 48) / 1920, (b.stage.h - 48) / 1080))
      for (const end = Date.now() + 3000; !fitsInfo((b = await boxes(page))) && Date.now() < end; ) await sleep(50)
      check('the picture fits the narrower stage beside Info', fitsInfo(b))
      await page.screenshot({ path: join(SHOTS, 'viewer-desktop-info.png') })

      // Save a copy, Copy.
      const dl = page.waitForEvent('download')
      await page.locator('.pv-bar').getByRole('button', { name: 'Save a copy…' }).click()
      const download = await dl
      check('Save a copy downloads under the shown name', download.suggestedFilename() === names[0], download.suggestedFilename())
      await page.locator('.pv-bar').getByRole('button', { name: 'Copy', exact: true }).click()
      await page.waitForFunction(() => document.querySelector('.pv-status')?.textContent === 'Copied to the clipboard', null, { timeout: 5000 }).catch(() => {})
      check('Copy says so in the strip', (await page.locator('.pv-status').innerText()) === 'Copied to the clipboard')
      const clipType = await page.evaluate(async () => (await navigator.clipboard.read())[0]?.types.join(',')).catch((e) => String(e))
      check('the clipboard holds a PNG', clipType.includes('image/png'), clipType)
      await viewer(page).getByRole('button', { name: 'File' }).click()
      const menuItems = await viewer(page).getByRole('menuitem').allInnerTexts()
      check('the File menu has its four commands', ['Save a copy…', 'Copy', 'Open original in a new tab', 'Close'].every((t) => menuItems.includes(t)), menuItems.join(' | '))
      const popup = ctx.waitForEvent('page')
      await viewer(page).getByRole('menuitem', { name: 'Open original in a new tab' }).click()
      const tab = await popup
      check('Open original opens the blob in a new tab', tab.url().startsWith('blob:'), tab.url())
      await tab.close()

      // Next / previous.
      await viewer(page).getByRole('button', { name: 'Next picture' }).click()
      await page.waitForFunction(() => document.querySelector('[data-pv-image]')?.naturalWidth === 800)
      check('Next shows the second picture', (await position(page)).startsWith('2 of 3'))
      check('Info follows: JPEG, 800 × 1200', (await row('Type')) === 'JPEG image' && (await row('Dimensions')) === '800 × 1200 pixels')
      await page.locator('.pv-stage').focus()
      await page.keyboard.press('ArrowRight')
      await page.waitForFunction(() => document.querySelector('[data-pv-image]')?.naturalWidth === 400)
      await settle()
      b = await boxes(page)
      check('Right arrow shows the third picture', (await position(page)).startsWith('3 of 3'))
      check('a small picture is shown at 100 %, not upscaled', near(b.img.w, 400) && near(b.img.h, 300), `${b.img.w}×${b.img.h}`)
      await page.keyboard.press('ArrowRight')
      await page.waitForFunction(() => document.querySelector('[data-pv-image]')?.naturalWidth === 1920)
      check('next from the last wraps to the first', (await position(page)).startsWith('1 of 3'))
      await page.keyboard.press('ArrowLeft')
      await page.waitForFunction(() => document.querySelector('[data-pv-image]')?.naturalWidth === 400)
      check('Left arrow from the first wraps to the last', (await position(page)).startsWith('3 of 3'))
      await viewer(page).getByRole('button', { name: 'Previous picture' }).click()
      check('Previous steps back', (await position(page)).startsWith('2 of 3'))

      // A picture arrives while the viewer is open.
      names.push(...(await sendPictures(page, [{ w: 640, h: 480, type: 'image/png', hue: 300 }])).names)
      await page.waitForFunction(() => document.querySelector('[data-pv-position]')?.textContent.includes('of 4'))
      check('the count follows a picture that arrives', (await position(page)).startsWith('2 of 4'))

      // The slide show.
      const orb = viewer(page).getByRole('button', { name: /slide show/ })
      await orb.click()
      check('the orb shows it is playing', (await orb.getAttribute('aria-pressed')) === 'true' && (await orb.getAttribute('aria-label')) === 'Stop the slide show')
      await page.waitForFunction(() => document.querySelector('[data-pv-position]')?.textContent.startsWith('3 of 4'), null, { timeout: 3800 }).catch(() => {})
      check('the slide show steps after 3 s', (await position(page)).startsWith('3 of 4'))
      await page.waitForFunction(() => document.querySelector('[data-pv-position]')?.textContent.startsWith('4 of 4'), null, { timeout: 3800 }).catch(() => {})
      check('and again', (await position(page)).startsWith('4 of 4'))
      await viewer(page).getByRole('button', { name: 'Previous picture' }).click()
      check('a manual step stops it', (await orb.getAttribute('aria-pressed')) === 'false')
      await sleep(3400)
      check('stopped: no further step', (await position(page)).startsWith('3 of 4'))
      await busySlideShow(page, orb, names)

      // Escape closes; the focus goes back to the picture that opened the viewer.
      await page.locator('.pv-stage').focus()
      await page.keyboard.press('Escape')
      await viewer(page).waitFor({ state: 'detached' })
      const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-photo-key'))
      const firstKey = await pictures.first().getAttribute('data-photo-key')
      check('Escape closes the viewer', (await viewer(page).count()) === 0)
      check('the focus is back on the chat picture that opened it', focused === firstKey, `${focused} vs ${firstKey}`)
      check('the page is no longer inert', await page.evaluate(() => !document.getElementById('root').hasAttribute('inert')))

      // Show in conversation.
      await pictures.nth(2).click()
      await viewer(page).waitFor()
      await viewer(page).getByRole('button', { name: 'Info' }).click()
      await viewer(page).getByRole('button', { name: 'Show in conversation' }).click()
      await viewer(page).waitFor({ state: 'detached' })
      const located = await page.evaluate(() => {
        const a = document.activeElement
        return { key: a?.getAttribute('data-photo-key'), lit: !!a?.closest('.conv-msg')?.classList.contains('is-located') }
      })
      check('Show in conversation closes and lights up the message', located.lit && located.key === (await pictures.nth(2).getAttribute('data-photo-key')), JSON.stringify(located))

      // The caption close button.
      await pictures.first().click()
      await viewer(page).waitFor()
      await viewer(page).getByRole('button', { name: 'Close the photo viewer' }).first().click()
      check('the caption Close button closes it', (await viewer(page).count()) === 0)
      check('no page errors', errors.length === 0, errors.join(' | '))
      await ctx.close()
    }
  },
  async () => {
    /* ── Dark theme ──────────────────────────────────────────────────────── */

    console.log('dark theme (the browser asks for dark)')
    {
      const { page, ctx, errors } = await joined({ colorScheme: 'dark' })
      await sendPictures(page, [
        { w: 1920, h: 1080, type: 'image/png', hue: 210 },
        { w: 1600, h: 1200, type: 'image/jpeg', hue: 140 },
      ])
      const pic = page.locator('[data-photo-key]').first()
      await pic.waitFor()
      await pic.click()
      await viewer(page).waitFor()
      await page.waitForFunction(() => document.querySelector('[data-pv-image]')?.naturalWidth > 0)
      await settle()
      const look = await page.evaluate(() => {
        const win = document.querySelector('.pv-window')
        return {
          glass: win.classList.contains('v-glass--dark'),
          client: win.querySelector('.v-glass__client').classList.contains('v-dark'),
          stage: getComputedStyle(document.querySelector('.pv-stage')).backgroundImage,
        }
      })
      check('dark: the darker glass and a dark client', look.glass && look.client)
      check('dark: a dark stage', look.stage.includes('rgb(38, 49, 59)'), look.stage.slice(0, 60))
      await transportBar(page, 'dark')
      await viewer(page).getByRole('button', { name: 'Copy the picture' }).click()
      await page.waitForFunction(() => document.querySelector('.pv-status')?.textContent === 'Copied to the clipboard', null, { timeout: 5000 }).catch(() => {})
      check('dark: the bar’s Copy copies the picture', (await page.locator('.pv-status').innerText()) === 'Copied to the clipboard')
      await page.screenshot({ path: join(SHOTS, 'viewer-dark.png') })
      await viewer(page).getByRole('button', { name: 'Next picture' }).click()
      check('dark: the Next lobe steps', (await position(page)).startsWith('2 of 2'))
      await viewer(page).getByRole('button', { name: 'Previous picture' }).click()
      check('dark: the Previous lobe steps back', (await position(page)).startsWith('1 of 2'))
      const orb = viewer(page).getByRole('button', { name: /slide show/ })
      await orb.click()
      check('dark: the orb plays', (await orb.getAttribute('aria-pressed')) === 'true')
      await orb.click()
      check('dark: and stops', (await orb.getAttribute('aria-pressed')) === 'false')
      await viewer(page).getByRole('button', { name: 'Change the display size' }).click()
      const slider = page.locator('[data-pv-slider]')
      check('dark: the magnifier opens the slider', await slider.isVisible())
      const pop = await page.locator('.pv-pop').boundingBox()
      const barBox = await page.locator('.pv-ctl').boundingBox()
      check('dark: the slider popup sits above the bar', pop && pop.y + pop.height <= barBox.y + 1, JSON.stringify({ pop, bar: barBox.y }))
      await page.locator('.pv-ctl').screenshot({ path: join(SHOTS, 'viewer-bar-dark-zoom.png') })
      await page.keyboard.press('Escape')
      await viewer(page).getByRole('button', { name: 'Rotate clockwise' }).click()
      await settle()
      check('dark: rotate turns the picture', (await boxes(page)).transform.includes('rotate(90deg)'), (await boxes(page)).transform)
      await page.setViewportSize({ width: 700, height: 800 })
      // The layout follows the resize a render later; wait for it (up to 3 s) rather than a fixed 120 ms.
      await page.waitForFunction(() => document.querySelector('.pv-window .v-roundbtn') && !document.querySelector('.v-wmpbar'), null, { timeout: 3000 }).catch(() => {})
      check('dark, 700px: too narrow for the transport, the round buttons', (await page.locator('.pv-window .v-roundbtn').count()) > 0 && (await page.locator('.v-wmpbar').count()) === 0)
      check('dark: no page errors', errors.length === 0, errors.join(' | '))
      await ctx.close()
    }
  },
  async () => {
    /* ── Phone ───────────────────────────────────────────────────────────── */

    console.log('phone (390×844)')
    {
      const { page, ctx, errors } = await joined({ width: 390, height: 844 })
      await sendPictures(page, [
        { w: 1600, h: 1200, type: 'image/png', hue: 200 },
        { w: 1200, h: 1600, type: 'image/jpeg', hue: 90 },
      ])
      const pic = page.locator('[data-photo-key]').first()
      await pic.waitFor()
      await pic.click()
      await viewer(page).waitFor()
      await page.waitForFunction(() => document.querySelector('[data-pv-image]')?.naturalWidth > 0)
      await settle()
      const win = await viewer(page).boundingBox()
      check('the viewer fills the screen', win.x === 0 && win.y === 0 && near(win.width, 390) && near(win.height, 844), JSON.stringify(win))
      check('no title bar on the phone', !(await page.locator('.pv-window > .v-glass__titlebar').isVisible()))
      const overflow = await page.evaluate(() => {
        const ctl = document.querySelector('.pv-ctl')
        const bar = document.querySelector('.pv-bar')
        const out = (el) => [...el.children].some((c) => c.getBoundingClientRect().right > innerWidth + 0.5 || c.getBoundingClientRect().left < -0.5)
        return { ctl: out(ctl), bar: out(bar), page: document.documentElement.scrollWidth > innerWidth }
      })
      check('every control fits across the screen', !overflow.ctl && !overflow.bar && !overflow.page, JSON.stringify(overflow))
      for (const name of ['Change the display size', 'Actual size (0)', 'Previous picture', 'Next picture', 'Rotate counterclockwise', 'Rotate clockwise', 'Save a copy']) {
        check(`phone: ${name} is there`, await viewer(page).getByRole('button', { name, exact: true }).isVisible())
      }
      const b = await boxes(page)
      const fit = Math.min(1, (b.stage.w - 48) / 1600, (b.stage.h - 48) / 1200)
      check('phone: fitted', near(b.img.w, 1600 * fit), `${b.img.w}`)
      await page.screenshot({ path: join(SHOTS, 'viewer-phone.png') })
      await viewer(page).getByRole('button', { name: 'Change the display size' }).click()
      await page.keyboard.press('End')
      await settle()
      check('phone: the slider zooms', near((await boxes(page)).width, 1600 * 8))
      await page.screenshot({ path: join(SHOTS, 'viewer-phone-zoom.png') })
      await page.keyboard.press('Escape')
      await viewer(page).getByRole('button', { name: 'Next picture' }).click()
      check('phone: next', (await position(page)).startsWith('2 of 2'))
      await viewer(page).getByRole('button', { name: 'Info' }).click()
      await page.screenshot({ path: join(SHOTS, 'viewer-phone-info.png') })
      await viewer(page).getByRole('button', { name: 'Info' }).click()
      await viewer(page).getByRole('button', { name: 'Close the photo viewer' }).click()
      check('phone: the strip’s Close closes it', (await viewer(page).count()) === 0)
      check('phone: no page errors', errors.length === 0, errors.join(' | '))
      await ctx.close()
    }
  },
)

for (const b of browsers) await b.close()
console.log(failures ? `photo viewer: ${failures} FAILED` : 'photo viewer: all checks passed')
process.exit(failures ? 1 : 0)
