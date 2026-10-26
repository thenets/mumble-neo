/**
 * Screen sharing UI checks, against the fake engine (no server, no WebCodecs).
 *
 * The fake (contracts/fakeEngine.ts) has Alice sharing with audio in your
 * channel and Carol sharing without audio in Gaming, and draws a moving test
 * pattern into a watched canvas. This drives the app the way a person would
 * and reads back what the fake engine received (window.__mumbleNeoFake):
 *
 *   - the LIVE badge is on the sharers, is not green, and is a Watch button
 *     only for a share in your channel
 *   - the badge and the user menu open the viewer; its canvas shows a moving
 *     picture; share volume and mute reach the engine (and the context menu's
 *     Screen audio volume is the same per-sharer value); the stats overlay
 *     shows in diagnostics mode; the splitter resizes from the keyboard
 *   - the viewer closes when the share ends, and on Stop watching
 *   - your own share: the Share audio choice, the mode (High quality / Fast:
 *     a segmented control, remembered), live, share audio on/off, the mode
 *     button switching mode mid-share (a restart; the share stays live), a
 *     share without audio says it must restart, stop
 *   - no horizontal overflow across the responsive tiers with the viewer open
 *   - the phone layout (under 640px): 44px targets, the drawers and the
 *     Auto-enhance sheet (modal, Escape, focus), the composer (textarea,
 *     Shift+Enter, Enter sends, grows and shrinks, attach steps aside)
 *   - the voice bar: your avatar's photo menu (keyboard, pick → upload,
 *     Remove only with a photo) and the Mute caret's Voice activation group
 *     (modes, the push-to-talk badge, hidden where it does not fit)
 *   - screenshots (dark and light colour schemes, wide and narrow) into $SHOTS
 *
 * Usage:
 *   LAB_URL=http://192.168.1.10:5320/ SHOTS=/some/dir node screenshare-ui-test.mjs
 *   make screenshare-ui      (starts Vite itself)
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'

const BASE = (process.env.LAB_URL ?? 'http://127.0.0.1:5320/').replace(/\/?$/, '/')
const URL = `${BASE}?fake=1`
const SHOTS = process.env.SHOTS ?? './screenshare-shots'
mkdirSync(SHOTS, { recursive: true })

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })

async function joined({ width = 1440, height = 900, colorScheme = 'dark' } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme })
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

const fake = (page, f, arg) => page.evaluate(f, arg)
const shareState = (page) => fake(page, () => window.__mumbleNeoFake.shareState())

/** Distinct colours in a screenshot of the element (a blank canvas has one). */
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

const isGreen = (rgb) => /rgb\(59, 165, 93/.test(rgb)

try {
  const { page, errors } = await joined()

  // 1. LIVE badges.
  const aliceBadge = page.locator('.members [data-member-session="2"] .live-badge')
  await aliceBadge.waitFor({ timeout: 5000 })
  check('Alice (sharing, your channel) has a LIVE badge in the member list', (await aliceBadge.count()) === 1)
  check('…which is a Watch button', (await aliceBadge.evaluate((el) => el.tagName)) === 'BUTTON', await aliceBadge.getAttribute('aria-label'))
  const badgeBg = await aliceBadge.evaluate((el) => getComputedStyle(el).backgroundColor)
  check('…and is not green (green means speaking)', !isGreen(badgeBg), badgeBg)
  const carolBadge = page.locator('.rail [data-session="4"] .live-badge')
  check('Carol (sharing in Gaming) has a LIVE tag in the channel tree', (await carolBadge.count()) === 1)
  check('…that is not a Watch button (another channel)', (await carolBadge.evaluate((el) => el.tagName)) === 'SPAN', await carolBadge.getAttribute('title'))
  check('Bob (not sharing) has no badge', (await page.locator('.members [data-member-session="3"] .live-badge').count()) === 0)

  // 2. The badge opens the viewer; the canvas shows a moving picture.
  await aliceBadge.click()
  const viewer = page.locator('.viewer[data-viewer-session="2"]')
  await viewer.waitFor({ timeout: 5000 })
  check('clicking the badge opens the viewer', await viewer.isVisible())
  await sleep(700)
  let st = await shareState(page)
  check('the engine was asked to watch Alice and got a canvas', st.watching.includes(2) && st.canvases.includes(2), JSON.stringify(st.watching))
  const canvas = viewer.locator('canvas.viewer-canvas')
  const a = await pixels(page, canvas)
  await sleep(500)
  const b = await pixels(page, canvas)
  check('the canvas is not blank', a.colours > 8, `${a.colours} colours`)
  check('…and moves', a.sum !== b.sum, `${a.sum} vs ${b.sum}`)
  check('the badge reads as pressed while watching', (await aliceBadge.getAttribute('aria-pressed')) === 'true')

  // 3. Share volume and mute reach the engine.
  await viewer.locator('input.viewer-volume').fill('50')
  await sleep(150)
  st = await shareState(page)
  check('the volume slider sets the share volume (0.5)', st.volumes[2]?.volume === 0.5, JSON.stringify(st.volumes[2]))
  await viewer.locator('[data-viewer-mute]').click()
  await sleep(150)
  st = await shareState(page)
  check('the mute button mutes the share audio', st.volumes[2]?.muted === true, JSON.stringify(st.volumes[2]))
  check('…and is pressed', (await viewer.locator('[data-viewer-mute]').getAttribute('aria-pressed')) === 'true')
  await viewer.locator('[data-viewer-mute]').click()
  await viewer.locator('input.viewer-volume').fill('200')
  await sleep(150)
  st = await shareState(page)
  check('unmute and 200 % arrive too', st.volumes[2]?.muted === false && st.volumes[2]?.volume === 2, JSON.stringify(st.volumes[2]))
  const voice = await page.evaluate(() => localStorage.getItem('mumble-neo:local-volumes:v1'))
  check('the voice volume is untouched', !voice || !voice.includes('"volume":2'), String(voice))

  // 4. The splitter answers the keyboard.
  const splitter = page.locator('.viewer-splitter')
  const before = Number(await splitter.getAttribute('aria-valuenow'))
  await splitter.focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  const after = Number(await splitter.getAttribute('aria-valuenow'))
  check('the splitter grows the viewer with ArrowDown', after === before + 10, `${before} -> ${after}`)
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowUp')

  // 5. Diagnostics mode shows the stats overlay.
  await page.click('[aria-label="Settings"]')
  await page.locator('.set-nav', { hasText: 'Connection' }).click()
  await page.locator('#section-connection .set-row', { hasText: 'Connection diagnostics' }).locator('button').click()
  await page.waitForSelector('.viewer-stats', { timeout: 5000 })
  await sleep(1300)
  const statsText = (await page.locator('.viewer-stats').innerText()).replace(/\s+/g, ' ')
  check('diagnostics mode shows the share stats overlay', /\d+ fps .*bit\/s .*dropped .*1280×720/.test(statsText), statsText)

  // 6. Fullscreen.
  await viewer.locator('[data-viewer-fullscreen]').click()
  await sleep(400)
  const fsOn = await page.evaluate(() => document.fullscreenElement?.classList.contains('viewer') ?? false)
  check('the full screen button puts the viewer in full screen', fsOn)
  if (fsOn) {
    await page.screenshot({ path: join(SHOTS, 'viewer-fullscreen.png') })
    await viewer.locator('[data-viewer-fullscreen]').click()
    await sleep(300)
    check('…and back', await page.evaluate(() => document.fullscreenElement === null))
  }

  // Screenshots, wide: watching, with diagnostics.
  await page.screenshot({ path: join(SHOTS, 'wide-dark-watching.png') })

  // 7. Stop watching.
  await viewer.locator('[data-viewer-close]').click()
  await sleep(200)
  st = await shareState(page)
  check('Stop watching closes the viewer and unsubscribes', (await viewer.count()) === 0 && st.watching.length === 0, JSON.stringify(st.watching))

  // 8. The user menu: Watch screen, Screen audio volume, Stop watching.
  const aliceRow = page.locator('.members [data-member-session="2"]')
  await aliceRow.click({ button: 'right' })
  const menuItem = (label) => page.locator('[role=menuitem]', { hasText: label })
  check('the menu offers Watch screen', (await menuItem('Watch screen').count()) === 1)
  await page.screenshot({ path: join(SHOTS, 'wide-dark-menu.png') })
  await menuItem('Watch screen').click()
  await viewer.waitFor({ timeout: 5000 })
  check('Watch screen opens the viewer', await viewer.isVisible())
  await aliceRow.click({ button: 'right' })
  check('…and the menu then offers Stop watching', (await menuItem('Stop watching').count()) === 1)
  await menuItem('Screen audio volume').click()
  const pop = page.locator('.volume-popover')
  await pop.waitFor({ timeout: 3000 })
  check('Screen audio volume opens the popover on the same value as the viewer', (await pop.locator('input[type=range]').inputValue()) === '200')
  await pop.locator('input[type=range]').fill('150')
  await sleep(150)
  st = await shareState(page)
  check('…which sets the share volume', st.volumes[2]?.volume === 1.5, JSON.stringify(st.volumes[2]))
  check('…and the viewer follows', (await viewer.locator('input.viewer-volume').inputValue()) === '150')
  await page.keyboard.press('Escape')

  // 9. The viewer closes when the share ends.
  await fake(page, () => window.__mumbleNeoFake.setRemoteShare(2, null))
  await sleep(200)
  check('the viewer closes when the watched share ends', (await viewer.count()) === 0)
  check('…and the badge is gone', (await aliceBadge.count()) === 0)
  await fake(page, () => window.__mumbleNeoFake.setRemoteShare(2, true))
  await aliceBadge.waitFor({ timeout: 3000 })

  // Via the tree badge, then the sharer moves away.
  await page.locator('.rail [data-session="2"] .live-badge').click()
  await viewer.waitFor({ timeout: 3000 })
  check('the channel tree badge opens the viewer too', await viewer.isVisible())
  await fake(page, () => window.__mumbleNeoFake.send({ type: 'userState', session: 2, channel: 4 }))
  await sleep(200)
  check('the viewer closes when the sharer leaves your channel', (await viewer.count()) === 0)
  await fake(page, () => window.__mumbleNeoFake.send({ type: 'userState', session: 2, channel: 1 }))
  await fake(page, () => window.__mumbleNeoFake.setRemoteShare(2, true))

  // 10. Your own share. Bob goes elsewhere first: the fake's ambient script
  // has him share for a while, and with Alice that is the channel's two
  // shares, which would refuse yours (or its restart on a mode switch).
  await fake(page, () => window.__mumbleNeoFake.send({ type: 'userState', session: 3, channel: 4 }))
  const toggle = page.locator('[data-share-toggle]')
  await toggle.click()
  const panel = page.locator('.share-panel')
  await panel.waitFor({ timeout: 3000 })
  const audioBox = panel.locator('input[type=checkbox]')
  check('the share panel opens with Share audio off by default', !(await audioBox.isChecked()))
  const modeRadio = (p, m) => p.locator(`input[name=share-mode][value=${m}]`)
  check('…and the mode as a two-option segmented control, Fast by default', (await panel.locator('fieldset.share-mode input[type=radio]').count()) === 2 && (await modeRadio(panel, 'fast').isChecked()))
  const hintOf = () => panel.locator('[data-share-mode-hint]').innerText()
  check('…with the chosen mode’s hint', /30 fps/.test(await hintOf()), await hintOf())
  check('…and, in Chromium, no unsupported-browser warning', (await panel.locator('[data-share-browser-warning]').count()) === 0)
  await panel.locator('label', { hasText: 'High quality' }).click()
  check('High quality can be chosen; its hint follows', (await modeRadio(panel, 'quality').isChecked()) && /5 fps/.test(await hintOf()), await hintOf())
  await audioBox.check()
  await page.screenshot({ path: join(SHOTS, 'wide-dark-share-panel.png') })
  await panel.locator('[data-share-primary]').click()
  await page.waitForFunction(() => window.__mumbleNeoFake.shareState().local.phase === 'live', null, { timeout: 5000 })
  await sleep(200)
  check('Choose screen starts a share with audio', (await shareState(page)).local.hasAudio === true)
  st = await shareState(page)
  check('…in High quality: 5 fps declared', st.local.mode === 'quality' && st.local.framerate === 5, JSON.stringify(st.local))
  const selfInfo = () => fake(page, () => window.__mumbleNeoFake.snapshotUsers().find((u) => u.session === 1).screenShare)
  check('…and the server sees 5 fps', (await selfInfo())?.framerate === 5, JSON.stringify(await selfInfo()))
  const modeBtn = page.locator('[data-share-mode]')
  check('the voice bar shows the active mode (HQ)', (await modeBtn.innerText()).trim() === 'HQ' && /High quality/.test((await modeBtn.getAttribute('title')) ?? ''), await modeBtn.getAttribute('title'))
  const ownTag = page.locator('.members [data-member-session="1"] .live-badge.is-own')
  check('…and your LIVE tag says 5 fps, high quality', /5 fps \(high quality\)/.test((await ownTag.getAttribute('title')) ?? ''), await ownTag.getAttribute('title'))
  let stored = await page.evaluate(() => localStorage.getItem('mumble-neo:settings:v1'))
  check('the mode choice is remembered', !!stored && stored.includes('"shareMode":"quality"'))
  // Switch mid-share.
  const firstShareId = st.local.shareId
  await modeBtn.click()
  const livePanel = page.locator('.share-panel[data-share-panel="live"]')
  await livePanel.waitFor({ timeout: 3000 })
  await sleep(250) // the latch fades in
  check('the mode button opens the mode switch, on High quality', await modeRadio(livePanel, 'quality').isChecked())
  const bgImg = (l) => l.evaluate((el) => getComputedStyle(el).backgroundImage)
  const latchedBg = await bgImg(page.locator('[data-share-toggle]'))
  check('…and reads as expanded while open (latched like the share button)', (await modeBtn.getAttribute('aria-expanded')) === 'true' && (await bgImg(modeBtn)) === latchedBg, `${await bgImg(modeBtn)} vs ${latchedBg}`)
  check('…which says viewers keep watching', /viewers keep watching/.test(await livePanel.innerText()))
  await page.screenshot({ path: join(SHOTS, 'wide-dark-share-mode-switch.png') })
  await livePanel.locator('label', { hasText: 'Fast' }).click()
  await page.waitForFunction(() => {
    const l = window.__mumbleNeoFake.shareState().local
    return l.phase === 'live' && l.mode === 'fast'
  }, null, { timeout: 5000 })
  await sleep(200)
  st = await shareState(page)
  check('switching to Fast restarts the share at 30 fps and it stays live', st.local.phase === 'live' && st.local.framerate === 30 && st.local.shareId !== firstShareId, JSON.stringify(st.local))
  check('…the server sees 30 fps, audio kept', (await selfInfo())?.framerate === 30 && (await selfInfo())?.hasAudio === true, JSON.stringify(await selfInfo()))
  check('…the mode button reads Fast', (await modeBtn.innerText()).trim() === 'Fast')
  stored = await page.evaluate(() => localStorage.getItem('mumble-neo:settings:v1'))
  check('…and Fast is remembered', !!stored && stored.includes('"shareMode":"fast"'))
  await livePanel.locator('[data-share-primary]').click()
  check('Done closes the mode switch', (await livePanel.count()) === 0)
  check('…the share button is latched', (await toggle.getAttribute('aria-pressed')) === 'true')
  check('…your own LIVE tag shows in the member list', (await page.locator('.members [data-member-session="1"] .live-badge.is-own').count()) === 1)
  const shareAudioBtn = page.locator('[data-share-audio]')
  check('…and the share audio toggle is on', (await shareAudioBtn.getAttribute('aria-pressed')) === 'true')
  stored = await page.evaluate(() => localStorage.getItem('mumble-neo:settings:v1'))
  check('the Share audio choice is remembered', !!stored && stored.includes('"shareAudio":true'))
  await shareAudioBtn.click()
  await sleep(200)
  st = await shareState(page)
  check('the share audio toggle turns share audio off', st.local.hasAudio === false && (await shareAudioBtn.getAttribute('aria-pressed')) === 'false')
  const selfShare = await fake(page, () => window.__mumbleNeoFake.snapshotUsers().find((u) => u.session === 1).screenShare)
  check('…and the server is told (ScreenShareUpdate)', selfShare?.hasAudio === false)
  await shareAudioBtn.click()
  await sleep(200)
  check('…and back on', (await shareState(page)).local.hasAudio === true)

  // Wide screenshot: sharing and watching at once.
  await page.locator('.members [data-member-session="2"] .live-badge').click()
  await viewer.waitFor({ timeout: 3000 })
  await sleep(600)
  await page.screenshot({ path: join(SHOTS, 'wide-dark-sharing-and-watching.png') })

  await toggle.click()
  await sleep(200)
  check('the share button stops the share', (await shareState(page)).local.phase === 'idle')
  check('…and your LIVE tag is gone', (await page.locator('.members [data-member-session="1"] .live-badge').count()) === 0)

  // A share captured without audio.
  await toggle.click()
  await panel.locator('input[type=checkbox]').uncheck()
  await panel.locator('[data-share-primary]').click()
  await page.waitForFunction(() => window.__mumbleNeoFake.shareState().local.phase === 'live', null, { timeout: 5000 })
  await sleep(150)
  check('a share without audio: the share audio toggle is disabled', (await shareAudioBtn.getAttribute('aria-disabled')) === 'true')
  const hint = (await shareAudioBtn.getAttribute('title')) ?? ''
  check('…and says the share must restart to add audio', /stop and share again/i.test(hint), hint)
  // Forced: Playwright will not click an aria-disabled button, a person can.
  await shareAudioBtn.click({ force: true })
  await sleep(150)
  check('…and clicking it does nothing', (await shareState(page)).local.hasAudio === false)

  // 11. Responsive sweep with the viewer open (and your share live).
  for (const width of [1920, 1440, 1100, 1000, 860, 700, 560, 400, 360]) {
    await page.setViewportSize({ width, height: 800 })
    await sleep(200)
    const m = await page.evaluate(() => {
      const de = document.documentElement
      const v = document.querySelector('.viewer-bar')?.getBoundingClientRect()
      return { ox: de.scrollWidth > de.clientWidth, sw: de.scrollWidth, cw: de.clientWidth, bar: v ? v.right <= de.clientWidth + 0.5 : true }
    })
    check(`viewer @ ${width}px has no horizontal overflow`, !m.ox && m.bar, `scrollWidth=${m.sw} client=${m.cw}`)
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await sleep(300)
  check('below 640px the phone layout replaces the glass window', (await page.locator('.phone').count()) === 1 && (await page.locator('.conv-window').count()) === 0)
  const small = await page.evaluate(() => {
    const out = []
    for (const el of document.querySelectorAll('.viewer button, .user-tile button')) {
      const r = el.getBoundingClientRect()
      // Hidden on purpose at this width (display: none) is not a small target.
      if (r.width === 0 && r.height === 0) continue
      if (r.width < 44 || r.height < 44) out.push(`${el.getAttribute('aria-label')}:${Math.round(r.width)}x${Math.round(r.height)}`)
    }
    return out
  })
  check('viewer and voice bar controls are at least 44px on a phone', small.length === 0, small.join(', '))
  await page.screenshot({ path: join(SHOTS, 'narrow-dark-watching.png') })
  // A phone has room for one live share button: the mode one; share audio moves into its panel.
  check('on a phone the mode button stays and the share audio button gives way', (await modeBtn.isVisible()) && !(await shareAudioBtn.isVisible()))
  await modeBtn.click()
  const phonePanel = page.locator('.share-panel[data-share-panel="live"]')
  await phonePanel.waitFor({ timeout: 3000 })
  const phoneAudio = phonePanel.locator('.share-panel-live-audio')
  check('…its panel carries the share audio switch (disabled: captured without audio)', (await phoneAudio.isVisible()) && (await phoneAudio.locator('input').isDisabled()))
  await page.screenshot({ path: join(SHOTS, 'narrow-dark-share-mode-switch.png') })
  await page.keyboard.press('Escape')
  check('Escape closes the mode panel', (await phonePanel.count()) === 0)
  await toggle.click()
  await sleep(150)
  await toggle.click()
  await sleep(150)
  await page.screenshot({ path: join(SHOTS, 'narrow-dark-share-panel.png') })
  await page.keyboard.press('Escape')
  check('Escape closes the share panel', (await panel.count()) === 0)

  // 11b. The phone layout: drawers, the sheet, the composer.
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim() ?? '')
  for (const [btn, kind] of [
    ['Channels', 'channels'],
    ['People in this channel', 'members'],
    ['Auto-enhance', 'enhance'],
  ]) {
    const opener = page.getByRole('button', { name: btn, exact: true })
    await opener.click()
    const sheet = page.locator(`[data-phone-panel="${kind}"]`)
    await sheet.locator('.phone-panel__head').waitFor({ state: 'visible', timeout: 3000 })
    await sleep(350)
    const inside = await page.evaluate((k) => document.querySelector(`[data-phone-panel="${k}"]`)?.contains(document.activeElement) ?? false, kind)
    const inert = await page.evaluate(() => document.querySelector('.phone-app')?.inert === true)
    check(`${btn} opens its ${kind === 'enhance' ? 'sheet' : 'drawer'} (modal: focus inside, the rest inert)`, inside && inert && (await sheet.getAttribute('aria-modal')) === 'true', `focus ${await focused()}, inert ${inert}`)
    if (kind === 'channels') {
      check('…which carries Server, Whisper and Settings', (await sheet.getByRole('button', { name: 'Server' }).isVisible()) && (await sheet.getByRole('button', { name: /^Whisper/ }).isVisible()) && (await sheet.getByRole('button', { name: 'Settings' }).isVisible()))
    }
    if (kind === 'enhance') {
      const sw = sheet.getByRole('switch', { name: /Output/ })
      const before = await sw.getAttribute('aria-checked')
      await sw.click()
      check('…its Output switch flips the setting', (await sw.getAttribute('aria-checked')) !== before)
      await sw.click()
    }
    await page.keyboard.press('Escape')
    await sleep(350)
    check(`…Escape closes it and focus returns to ${btn}`, !(await sheet.evaluate((el) => el.classList.contains('is-open'))) && (await focused()) === btn, await focused())
  }
  const field = page.locator('.phone-composer__input')
  const send = page.locator('.phone-composer__send')
  const attachBtn = page.locator('.phone-composer__attach')
  check('the phone composer is a one-line textarea with the touch keyboard hints', (await field.evaluate((el) => el.tagName === 'TEXTAREA' && el.rows === 1 && el.enterKeyHint === 'send' && el.autocapitalize === 'sentences' && parseFloat(getComputedStyle(el).fontSize) >= 16)))
  check('…Send is disabled while it is empty', await send.isDisabled())
  const h1 = await field.evaluate((el) => el.getBoundingClientRect().height)
  await field.click()
  await page.keyboard.type('one')
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('two')
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('three')
  await sleep(250)
  const h2 = await field.evaluate((el) => el.getBoundingClientRect().height)
  check('…Shift+Enter breaks the line and the field grows', (await field.inputValue()) === 'one\ntwo\nthree' && h2 > h1 + 30, `${h1} -> ${h2}`)
  check('…the attach button steps aside while there is text', (await attachBtn.evaluate((el) => el.getBoundingClientRect().width)) < 1)
  const btnSizes = await page.evaluate(() => [...document.querySelectorAll('.phone-composer__send, .phone-bar .v-orbbtn')].map((el) => Math.min(el.getBoundingClientRect().width, el.getBoundingClientRect().height)))
  check('…Send and the app bar buttons are 44px targets', btnSizes.every((s) => s >= 44), btnSizes.join(','))
  const sentBefore = await page.locator('.conv-msg__text', { hasText: 'three' }).count()
  await page.keyboard.press('Enter')
  await sleep(300)
  check('…Enter sends it and empties the field', (await field.inputValue()) === '' && (await page.locator('.conv-msg__text', { hasText: 'three' }).count()) === sentBefore + 1)
  const h3 = await field.evaluate((el) => el.getBoundingClientRect().height)
  check('…which shrinks back to one line', Math.abs(h3 - h1) < 2, `${h1} vs ${h3}`)
  for (const vp of [{ width: 360, height: 740 }, { width: 639, height: 800 }]) {
    await page.setViewportSize(vp)
    await sleep(250)
    const ox = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    check(`phone @ ${vp.width}px has no horizontal overflow`, !ox)
  }
  await page.setViewportSize({ width: 640, height: 800 })
  await sleep(250)
  check('at 640px the glass window is back', (await page.locator('.conv-window').count()) === 1 && (await page.locator('.phone').count()) === 0)
  await page.setViewportSize({ width: 390, height: 844 })
  await sleep(250)

  const real = errors.filter((e) => !/favicon|play\(\)|Autoplay|user gesture/i.test(e))
  check('no unexpected browser errors', real.length === 0, real.slice(0, 3).join(' | '))

  // 12. The light colour scheme (the app is dark-only; this proves nothing breaks).
  for (const [name, vp] of [
    ['wide', { width: 1440, height: 900 }],
    ['narrow', { width: 390, height: 844 }],
  ]) {
    // Opened wide (the roster is a drawer on a phone), then sized down.
    const l = await joined({ width: 1440, height: 900, colorScheme: 'light' })
    await l.page.locator('.members .live-badge[data-share-badge="2"]').click()
    await l.page.locator('.viewer').waitFor({ timeout: 5000 })
    await l.page.setViewportSize(vp)
    await sleep(800)
    await l.page.screenshot({ path: join(SHOTS, `${name}-light-watching.png`) })
    await l.ctx.close()
  }

  // 13. The voice bar: your avatar's photo menu, and the mic activation mode
  // in the Mute caret's menu with its badge.
  {
    const v = await joined()
    const p = v.page
    const bar = p.locator('footer[aria-label="Your voice"]')
    const photoBtn = bar.locator('button[aria-label="Your profile photo"]')
    const photoMenu = p.locator('[role=menu][aria-label="Profile photo"]')
    const items = (menu) => menu.locator('[role^=menuitem]').evaluateAll((els) => els.map((e) => e.textContent.trim()))
    const focused = () => p.evaluate(() => document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent?.trim() || '')

    check('your avatar is a menu button', (await photoBtn.getAttribute('aria-haspopup')) === 'menu', await photoBtn.getAttribute('title'))
    await photoBtn.focus()
    await p.keyboard.press('Enter')
    await photoMenu.waitFor({ timeout: 3000 })
    check('Enter opens the photo menu on its first item', (await focused()).startsWith('Change profile photo'), await focused())
    check('without a photo it offers only Change', JSON.stringify(await items(photoMenu)) === JSON.stringify(['Change profile photo…']), JSON.stringify(await items(photoMenu)))

    // A picked image goes up at once (the fake engine stores it as your avatar).
    const png = await p.evaluate(() => {
      const c = document.createElement('canvas')
      c.width = 320
      c.height = 200
      const g = c.getContext('2d')
      const grad = g.createLinearGradient(0, 0, 320, 200)
      grad.addColorStop(0, '#e08a4a')
      grad.addColorStop(1, '#23609e')
      g.fillStyle = grad
      g.fillRect(0, 0, 320, 200)
      return c.toDataURL('image/png').split(',')[1]
    })
    const [chooser] = await Promise.all([p.waitForEvent('filechooser', { timeout: 5000 }), p.keyboard.press('Enter')])
    await chooser.setFiles({ name: 'me.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') })
    const shown = await bar
      .locator('.conv-footer__photo img')
      .waitFor({ timeout: 5000 })
      .then(() => true)
      .catch(() => false)
    check('picking an image uploads it: the voice bar shows it', shown)
    check('…and says so', (await p.locator('[data-toast=success]', { hasText: 'Avatar updated' }).count()) === 1)
    check('focus is back on the avatar', (await focused()) === 'Your profile photo', await focused())

    await photoBtn.click()
    await photoMenu.waitFor({ timeout: 3000 })
    check('with a photo it offers Remove too', JSON.stringify(await items(photoMenu)) === JSON.stringify(['Change profile photo…', 'Remove photo']), JSON.stringify(await items(photoMenu)))
    await sleep(300) // the menu's entrance
    await p.screenshot({ path: join(SHOTS, 'voicebar-photo-menu.png') })
    await photoMenu.getByRole('menuitem', { name: 'Remove photo' }).click()
    const gone = await bar
      .locator('.conv-footer__photo img')
      .waitFor({ state: 'detached', timeout: 5000 })
      .then(() => true)
      .catch(() => false)
    check('Remove photo goes back to initials', gone)
    await photoBtn.click()
    await photoMenu.waitFor({ timeout: 3000 })
    check('…and Remove is offered no more', JSON.stringify(await items(photoMenu)) === JSON.stringify(['Change profile photo…']), JSON.stringify(await items(photoMenu)))
    await p.keyboard.press('Escape')
    check('Escape closes it, focus on the avatar', (await photoMenu.count()) === 0 && (await focused()) === 'Your profile photo')

    // Mic activation.
    const badge = bar.locator('[role=status][aria-label^="Voice activation"]')
    const micCaret = bar.locator('button[aria-label="Microphone options"]')
    const micMenu = p.locator('[role=menu][aria-label="Microphone"]')
    check('no badge for voice activity (the default)', (await badge.count()) === 0)
    await micCaret.click()
    await micMenu.waitFor({ timeout: 3000 })
    check('the microphone menu has a Voice activation group', (await micMenu.locator('.v-menu__note', { hasText: 'Voice activation' }).count()) === 1)
    const modes = await micMenu.locator('[role=menuitemradio]').evaluateAll((els) => els.map((e) => `${e.querySelector('.v-menu__label')?.textContent}|${e.getAttribute('aria-checked')}|${e.querySelector('.v-menu__hint')?.textContent ?? ''}`))
    check(
      '…with the three modes, Voice activity checked, the push-to-talk ones naming the key',
      ['Voice activity|true|sends when you speak', 'Push to talk|false|hold Space', 'Push to talk and mute|false|hold Space'].every((m) => modes.includes(m)),
      JSON.stringify(modes.slice(-3)),
    )
    const order = await micMenu.locator('[role^=menuitem], .v-menu__note, [role=separator]').evaluateAll((els) => els.map((e) => e.getAttribute('role') === 'separator' ? '-' : e.textContent.trim()))
    check('…after the microphones and before Sound settings', order.slice(-7).join(' / ').startsWith('- / Voice activation / Voice activity') && order.at(-1) === 'Sound settings…', order.join(' / '))
    await micMenu.getByRole('menuitemradio', { name: /^Push to talk hold/ }).click()
    await badge.waitFor({ timeout: 3000 })
    check('picking Push to talk shows the badge', (await badge.getAttribute('aria-label')) === 'Voice activation: Push to talk', (await badge.innerText()).replace(/\s+/g, ' '))
    check('…which names the key', /Push to talk\s*hold Space/.test(await badge.innerText()))
    check('…and the menu checks it', (await micMenu.getByRole('menuitemradio', { name: /^Push to talk hold/ }).getAttribute('aria-checked')) === 'true')
    await sleep(300)
    await p.screenshot({ path: join(SHOTS, 'voicebar-mic-menu.png') })
    await p.keyboard.press('Escape')
    await p.screenshot({ path: join(SHOTS, 'voicebar-badge-ptt.png') })
    const stored = await p.evaluate(() => localStorage.getItem('mumble-neo:settings:v1') ?? '')
    check('it is the micMode setting', /"micMode":"ptt"/.test(stored), stored.slice(0, 80))

    // From the keyboard: ArrowUp opens on Sound settings…, one more up is Push to talk and mute.
    await micCaret.focus()
    await p.keyboard.press('ArrowUp')
    await micMenu.waitFor({ timeout: 3000 })
    await p.keyboard.press('ArrowUp')
    check('keyboard: up from Sound settings reaches the last mode', (await focused()).startsWith('Push to talk and mute'), await focused())
    await p.keyboard.press('Enter')
    await sleep(100)
    check('…Enter picks it; the badge follows', (await badge.getAttribute('aria-label')) === 'Voice activation: Push to talk and mute')
    await p.keyboard.press('Escape')

    // The badge never crowds the bar: short of room it drops its hint, then
    // wraps onto the middle's clipped second line (hidden).
    const seen = new Set()
    for (const width of [1920, 1440, 1280, 1100, 1000, 900, 860, 760, 700]) {
      await p.setViewportSize({ width, height: 800 })
      await sleep(200)
      const m = await p.evaluate(() => {
        const r = (sel) => document.querySelector(sel)?.getBoundingClientRect()
        const b = r('.conv-txbadge')
        const mid = r('.conv-footer__mid')
        const you = r('.conv-footer__you')
        const ctl = r('.conv-footer__controls')
        const de = document.documentElement
        const visible = !!b && b.width > 0 && b.top < mid.bottom && b.bottom > mid.top
        return {
          visible,
          hint: visible && (r('.conv-txbadge__hint')?.width ?? 0) > 0,
          clear: !visible || (b.left >= you.right && b.right <= ctl.left && b.left >= mid.left && b.right <= mid.right),
          ox: de.scrollWidth > de.clientWidth,
        }
      })
      seen.add(m.visible ? (m.hint ? 'full' : 'name') : 'hidden')
      check(`badge @ ${width}px: ${m.visible ? `shown${m.hint ? '' : ' (name only)'}, clear of the name and the controls` : 'hidden'}`, m.clear && !m.ox, JSON.stringify(m))
    }
    check('…all three states occur across the sweep', seen.size === 3, [...seen].join(', '))
    await p.setViewportSize({ width: 1440, height: 900 })
    await sleep(200)

    await micCaret.click()
    await micMenu.getByRole('menuitemradio', { name: /^Voice activity/ }).click()
    await sleep(100)
    check('picking Voice activity hides the badge', (await badge.count()) === 0)
    await p.keyboard.press('Escape')
    await bar.locator('button[aria-label="Speaker options"]').click()
    const spk = p.locator('[role=menu][aria-label="Speakers"]')
    await spk.waitFor({ timeout: 3000 })
    check('the speakers menu has no Voice activation group', (await spk.locator('.v-menu__note', { hasText: 'Voice activation' }).count()) === 0)
    await p.keyboard.press('Escape')

    const real = v.errors.filter((e) => !/favicon|play\(\)|Autoplay|user gesture/i.test(e))
    check('voice bar: no unexpected browser errors', real.length === 0, real.slice(0, 3).join(' | '))
    await v.ctx.close()
  }
} finally {
  await browser.close()
}

console.log(`\n  screenshots in ${SHOTS}`)
console.log(failures === 0 ? '\n  PASS\n' : `\n  ${failures} FAILURE(S)\n`)
process.exit(failures === 0 ? 0 : 1)
