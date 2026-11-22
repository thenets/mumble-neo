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
 *     Shift+Enter, Enter sends, grows and shrinks, attach steps aside), the
 *     voice bar hiding only while the message field has focus, segmented
 *     labels and touch button content centred
 *   - the voice bar: your avatar's photo menu (keyboard, pick → the avatar
 *     dialog on its crop → Upload, Remove only with a photo) and the Mute caret's Voice activation group
 *     (modes, the push-to-talk badge, hidden where it does not fit)
 *   - chat attachments: a pasted image, files dropped on the window and the
 *     paperclip open one confirmation dialog (preview, file icon, errors,
 *     Remove, Cancel / Escape send nothing, Send / Enter upload and send); the
 *     drop target shows for files only and clears on leave, drop and Escape;
 *     text paste is untouched; the size limit, attachments off, no permission
 *   - full screen on a phone turns it to the shared picture's orientation
 *     (screen.orientation.lock, stubbed): landscape for a wide picture in
 *     portrait, nothing when it already fits, again when the picture changes
 *     shape; unlocked on leaving; silent where lock is missing or rejects
 *   - screenshots (dark and light colour schemes, wide and narrow) into $SHOTS
 *
 * Usage (COLOR_SCHEME=light|dark picks the theme, dark by default):
 *   LAB_URL=http://192.168.1.10:5320/ SHOTS=/some/dir node screenshare-ui-test.mjs
 *   make screenshare-ui      (starts Vite itself)
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { concurrently } from './integration/concurrently.mjs'

const BASE = (process.env.LAB_URL ?? 'http://127.0.0.1:5320/').replace(/\/?$/, '/')
const URL = `${BASE}?fake=1`
const SHOTS = process.env.SHOTS ?? './screenshare-shots'
// The browser's colour scheme, and with it the app's theme (Settings' System
// default): COLOR_SCHEME=light runs every check in the light theme.
const SCHEME = process.env.COLOR_SCHEME === 'light' ? 'light' : 'dark'
mkdirSync(SHOTS, { recursive: true })

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })
/** A browser of its own, for a part that goes full screen: that wants the page in front, and the other parts open pages alongside. */
const cleanups = []
const ownBrowser = async () => {
  const b = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  cleanups.push(() => b.close())
  return b
}

async function joined({ width = 1440, height = 900, colorScheme = SCHEME, init = null, via = browser } = {}) {
  const ctx = await via.newContext({ viewport: { width, height }, colorScheme })
  if (init) await ctx.addInitScript(...init)
  const page = await ctx.newPage()
  // Parts run side by side in one browser: keep each page focused, or one
  // taking focus blurs another's window, which closes its open menus.
  await (await ctx.newCDPSession(page)).send('Emulation.setFocusEmulationEnabled', { enabled: true })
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

/** Controls whose content (label and/or icon) is off their centre by more than 1px. */
const offCentre = (page, selector) =>
  page.evaluate((sel) => {
    const out = []
    for (const el of document.querySelectorAll(sel)) {
      const b = el.getBoundingClientRect()
      if (!b.width || !b.height) continue
      const range = document.createRange()
      range.selectNodeContents(el)
      const c = range.getBoundingClientRect()
      const dx = c.left + c.width / 2 - (b.left + b.width / 2)
      const dy = c.top + c.height / 2 - (b.top + b.height / 2)
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) out.push(`${(el.textContent || el.getAttribute('aria-label') || '').trim()}: dx ${dx.toFixed(1)} dy ${dy.toFixed(1)}`)
    }
    return out
  }, selector)

try {
  await concurrently(
    async () => {
      const { page, errors } = await joined({ via: await ownBrowser() })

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
      const segOff = await offCentre(page, '.share-panel .conv-seg label > span')
      check('…its High quality / Fast segments centre their labels', segOff.length === 0 && (await phonePanel.locator('.conv-seg label > span').count()) === 2, segOff.join(', '))
      const dockOff = await offCentre(page, '.phone-dock .v-dock__item, .phone .v-btn--touch, .phone .v-orbbtn')
      check('…and the dock segments, touch buttons and header orbs centre theirs', dockOff.length === 0, dockOff.join(', '))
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
          check('…which carries Server, Whisper and Settings', (await sheet.getByRole('button', { name: 'Server', exact: true }).isVisible()) && (await sheet.getByRole('button', { name: /^Whisper/ }).isVisible()) && (await sheet.getByRole('button', { name: 'Settings' }).isVisible()))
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
      // The voice bar steps aside for the on-screen keyboard: only while the
      // message field itself has focus, not for a tap anywhere in the composer.
      const dock = page.locator('.phone-dock')
      const focusedIn = async () => ((await page.evaluate(() => document.activeElement === document.body)) ? 'nothing' : await focused())
      await field.evaluate((el) => el.blur())
      await sleep(100)
      check('the voice bar shows while the message field is not focused', await dock.isVisible())
      const composer = page.locator('.phone-composer')
      check('the composer has no To: row (messages go to the channel)', (await composer.locator('.conv-target').count()) === 0)
      for (const [name, tap] of [
        ['the attach button', () => Promise.all([page.waitForEvent('filechooser', { timeout: 3000 }).catch(() => null), attachBtn.click()])],
        ['empty composer space', () => composer.click({ position: { x: (page.viewportSize()?.width ?? 390) - 6, y: 4 } })],
      ]) {
        await tap()
        await sleep(100)
        check(`…and stays after tapping ${name}`, await dock.isVisible(), `focus on ${await focusedIn()}`)
      }
      await field.click()
      await sleep(100)
      check('…hides while the message field has focus (the keyboard is up)', !(await dock.isVisible()))
      await field.evaluate((el) => el.blur())
      await sleep(100)
      check('…and comes back when the field loses focus', await dock.isVisible())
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
    },
    async () => {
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
    },
    async () => {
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

        // A picked image opens the avatar dialog on its crop; Upload sends it (the fake engine stores it as your avatar).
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
        // Enter on the menu item itself, not on whatever has focus: if the menu
        // closed or re-rendered while the picture was made, this fails saying so
        // rather than a silent 15 s wait for a chooser.
        const change = photoMenu.getByRole('menuitem', { name: 'Change profile photo…' })
        await change.waitFor({ timeout: 3000 })
        const [chooser] = await Promise.all([p.waitForEvent('filechooser', { timeout: 15000 }), change.press('Enter')])
        await chooser.setFiles({ name: 'me.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') })
        const avatarDialog = p.getByRole('dialog', { name: /avatar/i })
        await avatarDialog.locator('.avatar-crop').waitFor({ timeout: 10000 })
        check('picking an image opens the avatar dialog on its crop', true)
        await p.waitForFunction(() => /KB/.test(document.querySelector('[data-avatar-readout]')?.textContent ?? ''), null, { timeout: 10000 })
        await avatarDialog.getByRole('button', { name: 'Upload' }).click()
        const shown = await bar
          .locator('.conv-footer__photo img')
          .waitFor({ timeout: 5000 })
          .then(() => true)
          .catch(() => false)
        check('Upload sends it: the voice bar shows it', shown)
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
    },
    async () => {
      // 14. Chat attachments: a pasted image, files dropped on the window and the
      // paperclip all wait in one confirmation dialog; text paste and dragged
      // text are left alone.
      {
        const c = await joined({ width: 1440, height: 900 })
        const p = c.page
        await c.ctx.grantPermissions(['clipboard-read', 'clipboard-write'])
        const chat = () => fake(p, () => window.__mumbleNeoFake.chatState())
        const dialog = p.locator('[role=dialog].attach-dialog')
        const overlay = p.locator('[data-file-drop]')
        const field = p.locator('.conv-composer .composer-input')
        const imgsInLog = () => p.locator('.conv-msg__attachments img').count()
        // Send closes the dialog at once; the upload's progress item gives way to the message.
        const uploaded = () => p.waitForFunction(() => !document.querySelector('[data-transfer=send]'), null, { timeout: 10000 })
        // Builds files in the page: { name, type, w?, h?, hue?, bytes? } (a drawn image when w is set).
        await p.evaluate(() => {
          window.__files = async (specs) => {
            const out = []
            for (const s of specs) {
              if (s.w) {
                const cv = document.createElement('canvas')
                cv.width = s.w
                cv.height = s.h
                const g = cv.getContext('2d')
                const grad = g.createLinearGradient(0, 0, s.w, s.h)
                grad.addColorStop(0, `hsl(${s.hue ?? 200} 70% 55%)`)
                grad.addColorStop(1, `hsl(${(s.hue ?? 200) + 60} 70% 35%)`)
                g.fillStyle = grad
                g.fillRect(0, 0, s.w, s.h)
                g.fillStyle = '#fff'
                g.font = `${Math.round(s.h / 6)}px sans-serif`
                g.fillText('Screenshot', s.w / 10, s.h / 2)
                const blob = await new Promise((r) => cv.toBlob(r, s.type))
                out.push(new File([blob], s.name, { type: s.type }))
              } else out.push(new File([new Uint8Array(s.bytes ?? 2048).fill(65)], s.name, { type: s.type }))
            }
            return out
          }
          window.__transfer = async (specs, text) => {
            const dt = new DataTransfer()
            for (const f of await window.__files(specs)) dt.items.add(f)
            if (text) dt.setData('text/plain', text)
            return dt
          }
        })
        /** Paste into the composer; true when the app took the paste (default prevented). */
        const paste = (specs, text) =>
          p.evaluate(
            async ([specs, text]) => {
              const dt = await window.__transfer(specs, text)
              const el = document.querySelector('.conv-composer .composer-input')
              el.focus()
              return !el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
            },
            [specs, text],
          )
        /** Drag events, [type, selector, relatedTarget selector?] each; specs null reuses the last transfer. */
        const drag = (specs, steps, text) =>
          p.evaluate(
            async ([specs, steps, text]) => {
              const dt = window.__dt && !specs && !text ? window.__dt : (window.__dt = await window.__transfer(specs ?? [], text))
              for (const [type, sel, rel] of steps) {
                const el = document.querySelector(sel)
                const r = el.getBoundingClientRect()
                el.dispatchEvent(
                  new DragEvent(type, {
                    dataTransfer: dt,
                    bubbles: true,
                    cancelable: true,
                    clientX: r.left + r.width / 2,
                    clientY: r.top + r.height / 2,
                    relatedTarget: rel ? document.querySelector(rel) : null,
                  }),
                )
              }
            },
            [specs, steps, text],
          )
        const shown = async () => (await overlay.count()) > 0 && (await overlay.isVisible())
        const PNG = { name: 'image.png', type: 'image/png', w: 640, h: 400 }

        // Text paste: untouched, and a real paste keystroke still types into the
        // field (ControlOrMeta: Cmd+V on macOS, where Ctrl+V does not paste).
        check('a text-only paste is left to the field (not prevented)', !(await paste([], 'just text')) && (await dialog.count()) === 0)
        await p.evaluate(() => navigator.clipboard.writeText('pasted words'))
        await field.click()
        await p.keyboard.press('ControlOrMeta+V')
        await sleep(150)
        check('…and the paste key (Ctrl+V, Cmd+V on macOS) pastes text as before', (await field.inputValue()) === 'pasted words', await field.inputValue())
        await field.fill('look at this')

        // Paste an image: the dialog, with a preview; Cancel sends nothing.
        const before = await chat()
        check('pasting an image is taken over (no text pasted)', await paste([PNG]))
        await dialog.waitFor({ timeout: 3000 })
        const thumb = dialog.locator('.attach-thumb img')
        await p.waitForFunction(() => document.querySelector('.attach-dialog .attach-thumb img')?.naturalWidth > 0)
        check('…opens the confirmation dialog with an image preview', (await thumb.count()) === 1 && (await thumb.evaluate((el) => el.src.startsWith('blob:'))))
        check('…titled for one image, naming the target', /Send this image\?/.test(await dialog.textContent()) && (await dialog.textContent()).includes('To #'))
        check('…the draft is offered as its message', (await dialog.locator('input.dlg-input').inputValue()) === 'look at this')
        check('…which has the focus (Enter sends)', await dialog.locator('input.dlg-input').evaluate((el) => el === document.activeElement))
        await p.screenshot({ path: join(SHOTS, 'attach-dialog-image.png'), animations: 'disabled' })
        const thumbUrl = await thumb.getAttribute('src')
        await dialog.getByRole('button', { name: 'Cancel' }).click()
        await sleep(200)
        let after = await chat()
        check('Cancel closes it and sends nothing', (await dialog.count()) === 0 && after.sent.length === before.sent.length && after.attachments === before.attachments)
        check('…the preview URL is revoked', await p.evaluate((u) => fetch(u).then(() => false, () => true), thumbUrl))
        check('…and the draft is still there', (await field.inputValue()) === 'look at this')

        // Paste again and send with Enter from the message field.
        const logImgs = await imgsInLog()
        await paste([PNG])
        await dialog.waitFor({ timeout: 3000 })
        await dialog.locator('input.dlg-input').fill('my screenshot')
        await p.keyboard.press('Enter')
        await dialog.waitFor({ state: 'detached', timeout: 5000 })
        await p.waitForFunction((n) => document.querySelectorAll('.conv-msg__attachments img').length > n, logImgs, { timeout: 5000 })
        after = await chat()
        const last = after.sent.at(-1)
        check('Enter uploads and sends one message with the image and the caption', last?.attachments === 1 && last.message === 'my screenshot' && after.attachments === before.attachments + 1, JSON.stringify(last))
        check('…the message shows the image in the log', (await imgsInLog()) === logImgs + 1)
        check('…and the composer is empty', (await field.inputValue()) === '')

        // Escape cancels.
        await paste([PNG])
        await dialog.waitFor({ timeout: 3000 })
        await p.keyboard.press('Escape')
        await sleep(200)
        check('Escape cancels the dialog', (await dialog.count()) === 0 && (await chat()).sent.length === after.sent.length)

        // A non-image file: a file icon, name and size, the attach button's error, no Send.
        await paste([{ name: 'notes.pdf', type: 'application/pdf', bytes: 23 * 1024 }])
        await dialog.waitFor({ timeout: 3000 })
        check('a non-image file shows a file icon, its name and size', (await dialog.locator('.attach-fileicon').count()) === 1 && /notes\.pdf/.test(await dialog.textContent()) && /23 KB/.test(await dialog.textContent()))
        await p.waitForFunction(() => document.querySelector('.attach-dialog [data-attach-state=error]'))
        check('…says it is not a picture', /That is a PDF, not an image\. Only pictures can be sent\./.test(await dialog.textContent()))
        check('…and cannot be sent', await dialog.getByRole('button', { name: 'Send' }).isDisabled())
        await p.screenshot({ path: join(SHOTS, 'attach-dialog-file.png'), animations: 'disabled' })
        await p.keyboard.press('Escape')

        // Several files: listed, one removed, the rest sent together.
        await paste([
          { ...PNG, name: 'one.png', hue: 10 },
          { name: 'report.pdf', type: 'application/pdf', bytes: 5000 },
          { name: 'two.jpg', type: 'image/jpeg', w: 300, h: 300, hue: 120 },
        ])
        await dialog.waitFor({ timeout: 3000 })
        check('several files are listed', (await dialog.locator('.attach-item').count()) === 3)
        check('…Send waits while one cannot go', await dialog.getByRole('button', { name: 'Send' }).isDisabled())
        await sleep(200)
        await p.screenshot({ path: join(SHOTS, 'attach-dialog-several.png'), animations: 'disabled' })
        await dialog.getByRole('button', { name: 'Remove report.pdf' }).click()
        check('…Remove takes it out', (await dialog.locator('.attach-item').count()) === 2 && !(await dialog.getByRole('button', { name: 'Send' }).isDisabled()))
        await dialog.getByRole('button', { name: 'Send' }).click()
        await dialog.waitFor({ state: 'detached', timeout: 5000 })
        await uploaded()
        after = await chat()
        check('…and Send sends both in one message', after.sent.at(-1)?.attachments === 2, JSON.stringify(after.sent.at(-1)))

        // Drag and drop on the message list.
        await drag(null, [['dragenter', '.conv-chat__log'], ['dragover', '.conv-chat__log']], 'a link')
        check('dragging text over the window shows no drop target', !(await shown()))
        await drag(null, [['dragleave', '.conv-chat__log']])
        await drag([PNG], [['dragenter', '.conv-chat__log'], ['dragover', '.conv-chat__log']])
        check('dragging files over the message list shows the drop target', await shown())
        check('…naming where they go', /Drop to send to #/.test(await overlay.textContent()), await overlay.textContent())
        await p.screenshot({ path: join(SHOTS, 'attach-drop-overlay.png'), animations: 'disabled' })
        // Crossing into a child: enter fires on the child before leave on the parent.
        await drag(null, [['dragenter', '.conv-header'], ['dragleave', '.conv-chat__log', '.conv-header'], ['dragover', '.conv-header']])
        check('…stays up while the pointer crosses into another part of the window', await shown())
        await drag(null, [['dragleave', '.conv-header', 'body']])
        await sleep(50)
        check('…and goes when it leaves the window', !(await shown()))
        await drag(null, [['dragenter', '.conv-chat__log'], ['dragover', '.conv-chat__log']])
        await p.keyboard.press('Escape')
        await sleep(50)
        check('…Escape clears it', !(await shown()))
        await drag(null, [['dragenter', '.conv-composer'], ['dragover', '.conv-composer'], ['dragleave', '.conv-composer']])
        await sleep(50)
        check('…a lone enter and leave (no relatedTarget) clears it by count', !(await shown()))
        const sentBeforeDrop = (await chat()).sent.length
        await drag(null, [['dragenter', '.conv-chat__log'], ['dragover', '.conv-chat__log'], ['drop', '.conv-chat__log']])
        await dialog.waitFor({ timeout: 3000 })
        check('dropping opens the same dialog and the drop target goes', !(await shown()) && (await dialog.locator('.attach-thumb img').count()) === 1)
        await dialog.getByRole('button', { name: 'Cancel' }).click()
        await sleep(150)
        await drag(null, [['dragenter', '.conv-chat__log'], ['dragover', '.conv-chat__log'], ['drop', '.conv-chat__log']])
        await dialog.waitFor({ timeout: 3000 })
        await dialog.getByRole('button', { name: 'Send' }).click()
        await dialog.waitFor({ state: 'detached', timeout: 5000 })
        await uploaded()
        after = await chat()
        check('…and Send sends the dropped image', after.sent.length === sentBeforeDrop + 1 && after.sent.at(-1).attachments === 1)

        // The paperclip goes through the dialog too, several files at once.
        const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
        await p.locator('.conv-composer input[type=file]').setInputFiles([
          { name: 'a.png', mimeType: 'image/png', buffer: Buffer.from(pixel, 'base64') },
          { name: 'b.png', mimeType: 'image/png', buffer: Buffer.from(pixel, 'base64') },
        ])
        await dialog.waitFor({ timeout: 3000 })
        check('the paperclip opens the same dialog, with every picked file', (await dialog.locator('.attach-item').count()) === 2)
        await p.keyboard.press('Escape')

        // The server's limit, then attachments off.
        const setMax = (n) => fake(p, (n) => window.__mumbleNeoFake.send({ type: 'serverConfigSet', changes: { maxAttachmentBytes: n } }), n)
        // (A picture over the limit is made to fit: transfers-test.mjs. One that cannot fit even small is refused.)
        await setMax(200)
        await sleep(150)
        await paste([PNG])
        await dialog.waitFor({ timeout: 3000 })
        await p.waitForFunction(() => document.querySelector('.attach-dialog [data-attach-state=error]'), null, { timeout: 20000 })
        check('an image that cannot fit the limit says so and cannot be sent', /does not fit the server’s 200 bytes limit/.test(await dialog.textContent()) && (await dialog.getByRole('button', { name: 'Send' }).isDisabled()))
        await p.keyboard.press('Escape')
        await setMax(0)
        await sleep(150)
        await paste([PNG])
        await dialog.waitFor({ timeout: 3000 })
        check('with attachments off the dialog says so and offers no Send', /does not take attachments/.test(await dialog.textContent()) && (await dialog.getByRole('button', { name: 'Send' }).count()) === 0)
        await p.keyboard.press('Escape')
        await sleep(150)
        await drag([PNG], [['dragenter', '.conv-chat__log'], ['dragover', '.conv-chat__log'], ['drop', '.conv-chat__log']])
        await sleep(150)
        check('…and a drop opens nothing', (await dialog.count()) === 0 && !(await shown()))
        await setMax(4 << 20)
        await sleep(150)

        // Without permission to send text: the drop target says so and a drop does nothing.
        await fake(p, () => {
          for (const id of [0, 1, 2, 3, 4, 5]) window.__mumbleNeoFake.inject({ kind: 'permission', channel: id, permissions: 0x7fffffff & ~0x200, flush: false })
        })
        await sleep(150)
        check('without Text message permission the composer is disabled', await field.isDisabled())
        await drag([PNG], [['dragenter', '.conv-chat__log'], ['dragover', '.conv-chat__log']])
        check('…the drop target says you cannot send there', (await shown()) && /You cannot send messages to #/.test(await overlay.textContent()), await overlay.textContent())
        await drag(null, [['drop', '.conv-chat__log']])
        await sleep(150)
        check('…and the drop opens nothing', (await dialog.count()) === 0 && !(await shown()))

        // The phone composer takes a pasted image the same way.
        await fake(p, () => {
          for (const id of [0, 1, 2, 3, 4, 5]) window.__mumbleNeoFake.inject({ kind: 'permission', channel: id, permissions: 0x7fffffff, flush: false })
        })
        await p.setViewportSize({ width: 390, height: 844 })
        await p.locator('.phone-composer__input').waitFor({ timeout: 3000 })
        const took = await p.evaluate(async (spec) => {
          const dt = await window.__transfer([spec])
          const el = document.querySelector('.phone-composer__input')
          el.focus()
          return !el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
        }, PNG)
        await dialog.waitFor({ timeout: 3000 })
        check('phone: pasting an image opens the dialog', took && (await dialog.locator('.attach-thumb img').count()) === 1)
        const ox = await p.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
        check('…without horizontal overflow', !ox)
        await p.screenshot({ path: join(SHOTS, 'attach-dialog-phone.png'), animations: 'disabled' })
        await p.keyboard.press('Escape')

        // ERR_FILE_NOT_FOUND: the fetch above that proves the preview URL was revoked.
        const real = c.errors.filter((e) => !/favicon|play\(\)|Autoplay|user gesture|ERR_FILE_NOT_FOUND/i.test(e))
        check('attachments: no unexpected browser errors', real.length === 0, real.slice(0, 3).join(' | '))
        await c.ctx.close()
      }
    },
    async () => {
      // 15. Full screen on a phone turns it to the orientation that shows the
      //     shared picture bigger. screen.orientation.lock / unlock are stubbed
      //     (headless Chromium has no rotation) and record their calls.
      {
        const own = await ownBrowser()
      const stubOrientation = (mode) => {
          window.__orient = []
          const proto = window.ScreenOrientation?.prototype
          if (!proto) return
          if (mode === 'missing') {
            delete proto.lock
          } else {
            proto.lock = function (o) {
              window.__orient.push(`lock:${o}`)
              return mode === 'reject' ? Promise.reject(new DOMException('screen.orientation.lock() is not available on this device.', 'NotSupportedError')) : Promise.resolve()
            }
          }
          proto.unlock = function () {
            window.__orient.push('unlock')
          }
        }
        const calls = (p) => p.evaluate(() => window.__orient.slice())
        const isFull = (p) => p.evaluate(() => document.fullscreenElement?.classList.contains('viewer') ?? false)
        // Watch Alice's 1280×720 share, then hold the page at the given size.
        const watching = async (mode, size) => {
          const c = await joined({ init: [stubOrientation, mode], via: own })
          await c.page.locator('.members [data-member-session="2"] .live-badge').click()
          const v = c.page.locator('.viewer[data-viewer-session="2"]')
          await v.waitFor({ timeout: 5000 })
          await c.page.setViewportSize(size)
          await sleep(300)
          return { ...c, v, fsBtn: v.locator('[data-viewer-fullscreen]') }
        }
        const unexpected = (errors) => errors.filter((e) => !/favicon/i.test(e))

        // A wide picture on a phone in portrait: landscape.
        const a = await watching('lock', { width: 390, height: 844 })
        await a.fsBtn.click()
        // The lock follows the fullscreenchange event; wait for it, not a fixed time.
        await a.page.waitForFunction(() => window.__orient.length > 0, null, { timeout: 5000 }).catch(() => {})
        check('phone in portrait: full screen on a wide share is full screen', await isFull(a.page))
        check('…and locks the phone to landscape', JSON.stringify(await calls(a.page)) === '["lock:landscape"]', JSON.stringify(await calls(a.page)))
        // The sharer's picture turns tall: back to portrait.
        await fake(a.page, () => window.__mumbleNeoFake.resizeRemoteShare(2, 720, 1280))
        await sleep(300)
        check('…a picture that turns tall in full screen locks to portrait', (await calls(a.page)).at(-1) === 'lock:portrait', JSON.stringify(await calls(a.page)))
        await fake(a.page, () => window.__mumbleNeoFake.resizeRemoteShare(2, 1280, 720))
        await sleep(300)
        check('…and wide again, to landscape', (await calls(a.page)).at(-1) === 'lock:landscape', JSON.stringify(await calls(a.page)))
        await a.fsBtn.click()
        await sleep(300)
        check('leaving full screen with the button unlocks the orientation', !(await isFull(a.page)) && (await calls(a.page)).at(-1) === 'unlock', JSON.stringify(await calls(a.page)))
        // Esc and the back gesture end full screen without the button.
        await a.page.evaluate(() => (window.__orient.length = 0))
        await a.fsBtn.click()
        await sleep(400)
        await a.page.evaluate(() => document.exitFullscreen())
        await sleep(300)
        check('leaving full screen another way (Esc, back) unlocks too', JSON.stringify(await calls(a.page)) === '["lock:landscape","unlock"]', JSON.stringify(await calls(a.page)))
        check('orientation lock: no unexpected browser errors', unexpected(a.errors).length === 0, unexpected(a.errors).slice(0, 3).join(' | '))
        await a.ctx.close()

        // A wide picture with the phone already in landscape: nothing to turn.
        const b = await watching('lock', { width: 844, height: 390 })
        await b.fsBtn.click()
        await sleep(400)
        check('phone in landscape: full screen on a wide share does not lock', (await isFull(b.page)) && !(await calls(b.page)).some((x) => x.startsWith('lock:')), JSON.stringify(await calls(b.page)))
        await b.fsBtn.click()
        await sleep(300)
        await b.ctx.close()

        // No lock at all (iOS Safari), and a lock that rejects (desktop): silent.
        for (const mode of ['missing', 'reject']) {
          const c = await watching(mode, { width: 390, height: 844 })
          await c.fsBtn.click()
          await sleep(400)
          const on = await isFull(c.page)
          await c.fsBtn.click()
          await sleep(300)
          const off = !(await isFull(c.page))
          const tried = (await calls(c.page)).some((x) => x.startsWith('lock:'))
          check(`lock ${mode === 'missing' ? 'missing' : 'rejecting'}: full screen still works, in and out`, on && off && tried === (mode === 'reject'), JSON.stringify(await calls(c.page)))
          check('…with no browser errors', unexpected(c.errors).length === 0, unexpected(c.errors).slice(0, 3).join(' | '))
          await c.ctx.close()
        }
      }
    },
  )
} finally {
  for (const f of cleanups) await f()
  await browser.close()
}

console.log(`\n  screenshots in ${SHOTS}`)
console.log(failures === 0 ? '\n  PASS\n' : `\n  ${failures} FAILURE(S)\n`)
process.exit(failures === 0 ? 0 : 1)
