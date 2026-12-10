/**
 * Theme checks, against the fake engine (no server):
 *
 *   - System default (the default) follows the browser's colour scheme, on
 *     the join form and in the conversation window, and switches live when
 *     the scheme changes (emulateMedia), <html> data-theme and color-scheme
 *     with it
 *   - Settings > Appearance > Theme: Light / Dark switch the conversation
 *     window and Settings at once, override the device, and persist
 *   - a dialog and the photo viewer switch live while open
 *   - a reload with a stored choice paints that theme from the first frame
 *     (no flash of the other one), the join form included
 *   - the phone layout and the phone sign-in follow it too
 *   - the desktop app (a fake window.neoDesktop, injected as its preload
 *     would): Settings > Voice shows the Global push-to-talk key row in the
 *     push-to-talk modes, records a key as an Electron accelerator and shows
 *     the app's answer; the key's presses open the mic; the tray status
 *     follows; Server > Switch server goes back to the app's picker. In a
 *     plain browser neither the row nor the entry is there. The Android app
 *     (the same bridge, platform 'android'): the first status at once, no
 *     global-key row and no key asked for, Switch server kept, not connected
 *     on pagehide.
 *   - screenshots into $SHOTS
 *
 * Usage:
 *   LAB_URL=http://192.168.1.10:5333/ SHOTS=/some/dir node theme-test.mjs
 *   make theme-ui      (starts Vite itself)
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'

const BASE = (process.env.LAB_URL ?? 'http://127.0.0.1:5333/').replace(/\/?$/, '/')
const URL = `${BASE}?fake=1`
const SHOTS = process.env.SHOTS ?? './theme-shots'
mkdirSync(SHOTS, { recursive: true })

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const SETTINGS = 'mumble-neo:settings:v1'

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })

/** A page on the join form; `stored` seeds the theme setting before anything loads. */
async function open({ width = 1440, height = 900, colorScheme = 'light', stored } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme, reducedMotion: 'reduce' })
  if (stored) {
    await ctx.addInitScript(
      ([key, theme]) => {
        if (!sessionStorage.getItem('seeded')) {
          localStorage.setItem(key, JSON.stringify({ version: 10, settings: { theme } }))
          sessionStorage.setItem('seeded', '1')
        }
      },
      [SETTINGS, stored],
    )
  }
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#display-name', { timeout: 20000 })
  return { page, ctx, errors }
}

async function joinIn(page) {
  await page.fill('#display-name', 'Zed')
  await page.click('button[type=submit]')
  await page.waitForSelector('.workspace', { timeout: 20000 })
  await page.waitForFunction(() => window.__mumbleNeoFake?.status().phase === 'connected')
}

/** The document's theme and the theme each glass window / phone surface draws in. */
const look = (page) =>
  page.evaluate(() => {
    const win = (sel) => {
      const el = document.querySelector(sel)
      if (!el) return null
      const client = el.querySelector(':scope > .v-glass__client')
      return `${client?.classList.contains('v-dark') ? 'dark' : client?.classList.contains('v-light') ? 'light' : '?'}${el.classList.contains('v-glass--dark') ? '+darkglass' : ''}`
    }
    const cls = (sel) => {
      const el = document.querySelector(sel)
      return el ? (el.classList.contains('v-dark') ? 'dark' : el.classList.contains('v-light') ? 'light' : '?') : null
    }
    return {
      doc: document.documentElement.dataset.theme,
      scheme: getComputedStyle(document.documentElement).colorScheme,
      conv: win('.conv-window'),
      settings: win('.set-window'),
      dialog: win('.modal'),
      viewer: win('.pv-window'),
      join: win('.join-win'),
      phone: cls('.phone'),
      joinPhone: cls('.join-phone'),
      stored: JSON.parse(localStorage.getItem('mumble-neo:settings:v1') ?? '{}').settings?.theme ?? null,
    }
  })

/**
 * look(), read again until `ok` holds or 3 s pass: a device or setting
 * change reaches the page a render later. Returns the last reading.
 */
async function lookUntil(page, ok, ms = 3000) {
  const deadline = Date.now() + ms
  for (;;) {
    const l = await look(page)
    if (ok(l) || Date.now() > deadline) return l
    await sleep(25)
  }
}

/** Pick a theme in Settings > Appearance (opens Settings if needed). */
async function pickTheme(page, label) {
  if (!(await page.locator('.set-window').count())) await page.click('[aria-label="Settings"]')
  await page.waitForSelector('.set-layout')
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.click('#set-theme')
  await page.getByRole('option', { name: label, exact: true }).click()
}

async function sendPicture(page) {
  await page.evaluate(async () => {
    const fake = window.__mumbleNeoFake
    const me = fake.snapshotUsers().find((u) => u.session === fake.status().session)
    const c = new OffscreenCanvas(640, 360)
    const g = c.getContext('2d')
    g.fillStyle = '#3a7bd5'
    g.fillRect(0, 0, 640, 360)
    const blob = await c.convertToBlob({ type: 'image/png' })
    const hash = await fake.putBlob('attachment', new Uint8Array(await blob.arrayBuffer()), 'image/png')
    fake.inject({ kind: 'text', message: { actor: 2, sessions: [], channels: [me.channel], trees: [], message: '', attachments: [hash] } })
  })
  await page.locator('[data-photo-key]').first().waitFor()
}

/* ── System default follows the device ──────────────────────────────── */

console.log('system default (desktop)')
{
  const { page, ctx, errors } = await open({ colorScheme: 'light' })
  let l = await look(page)
  check('the default follows a light device: the join form is light', l.doc === 'light' && l.join === 'light' && l.scheme === 'light', JSON.stringify(l))
  await page.emulateMedia({ colorScheme: 'dark' })
  const joinDark = (l) => l.doc === 'dark' && l.join === 'dark+darkglass' && l.scheme === 'dark'
  l = await lookUntil(page, joinDark)
  check('the device turns dark: the join form follows live, on the darker glass', joinDark(l), JSON.stringify(l))
  await joinIn(page)
  l = await look(page)
  check('the conversation window is dark', l.conv === 'dark+darkglass', JSON.stringify(l))
  await page.emulateMedia({ colorScheme: 'light' })
  const convLight = (l) => l.conv === 'light' && l.doc === 'light'
  l = await lookUntil(page, convLight)
  check('…and turns light with the device', convLight(l), JSON.stringify(l))

  console.log('Settings > Appearance > Theme')
  await page.click('[aria-label="Settings"]')
  await page.waitForSelector('.set-layout')
  await page.getByRole('button', { name: 'Appearance' }).click()
  const select = page.locator('#set-theme')
  check('Theme shows System default', (await select.textContent())?.trim() === 'System default', await select.textContent())
  check('with its hint', (await page.locator('#set-theme-h').textContent()) === "System default follows your device's light or dark mode.")
  await pickTheme(page, 'Dark')
  const settingsDark = (l) => l.settings === 'dark+darkglass' && l.doc === 'dark' && l.scheme === 'dark'
  l = await lookUntil(page, settingsDark)
  check('Dark: Settings turns dark at once, over a light device', settingsDark(l), JSON.stringify(l))
  check('and it is stored', l.stored === 'dark')
  await page.screenshot({ path: join(SHOTS, 'settings-dark.png') })
  await page.emulateMedia({ colorScheme: 'light' })
  await sleep(100)
  check('a device change no longer moves it', (await look(page)).settings === 'dark+darkglass')
  await pickTheme(page, 'Light')
  const settingsLight = (l) => l.settings === 'light' && l.doc === 'light' && l.stored === 'light'
  l = await lookUntil(page, settingsLight)
  check('Light: Settings turns light at once', settingsLight(l), JSON.stringify(l))
  await page.screenshot({ path: join(SHOTS, 'settings-light.png') })
  await pickTheme(page, 'Dark')
  await page.getByRole('button', { name: 'Back to conversation' }).first().click()
  await page.waitForSelector('.conv-window')
  l = await lookUntil(page, (l) => l.conv === 'dark+darkglass')
  check('back in the conversation window: dark', l.conv === 'dark+darkglass', JSON.stringify(l))
  await page.screenshot({ path: join(SHOTS, 'conversation-dark.png') })

  console.log('a dialog and the photo viewer, live')
  await pickTheme(page, 'System default')
  await page.getByRole('button', { name: 'Back to conversation' }).first().click()
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.getByRole('button', { name: 'Server', exact: true }).click()
  await page.getByRole('menuitem', { name: /Encryption details/ }).click()
  await page.waitForSelector('.modal')
  check('a dialog opens dark', (await look(page)).dialog === 'dark+darkglass')
  await page.emulateMedia({ colorScheme: 'light' })
  check('and turns light while open', (await lookUntil(page, (l) => l.dialog === 'light')).dialog === 'light')
  await page.keyboard.press('Escape')
  await sendPicture(page)
  await page.locator('[data-photo-key]').first().click()
  await page.waitForSelector('[data-photo-viewer]')
  l = await look(page)
  const skin = () => page.locator('.pv-window .v-wmpglyph').first().evaluate((e) => getComputedStyle(e).color)
  check('the photo viewer opens light, its transport bar in the light skin', l.viewer === 'light' && (await skin()) === 'rgb(43, 58, 74)', JSON.stringify(l))
  await page.emulateMedia({ colorScheme: 'dark' })
  let barDark = false
  for (const deadline = Date.now() + 3000; ; await sleep(25)) {
    l = await look(page)
    barDark = l.viewer === 'dark+darkglass' && (await skin()) === 'rgb(243, 245, 248)'
    if (barDark || Date.now() > deadline) break
  }
  check('and turns dark while open, the bar in the dark skin', barDark, JSON.stringify(l))
  await page.screenshot({ path: join(SHOTS, 'viewer-dark.png') })
  check('no page errors', errors.length === 0, errors.join(' | '))
  await ctx.close()
}

/* ── No flash on reload ──────────────────────────────────────────────── */

console.log('a stored choice paints from the first frame')
for (const [stored, device] of [
  ['dark', 'light'],
  ['light', 'dark'],
]) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: device })
  await ctx.addInitScript(
    ([key, theme]) => {
      localStorage.setItem(key, JSON.stringify({ version: 10, settings: { theme } }))
      // Every glass client as it is inserted, before React could change it.
      window.__firstClients = []
      new MutationObserver((records) => {
        for (const r of records)
          for (const n of r.addedNodes) {
            if (!(n instanceof Element)) continue
            for (const c of [n, ...n.querySelectorAll('.v-glass__client')])
              if (c.classList?.contains('v-glass__client')) window.__firstClients.push(c.className)
          }
      }).observe(document, { childList: true, subtree: true })
      document.addEventListener('DOMContentLoaded', () => {
        window.__themeAtReady = document.documentElement.dataset.theme ?? null
      })
    },
    [SETTINGS, stored],
  )
  const page = await ctx.newPage()
  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#display-name')
  const r = await page.evaluate(() => ({ ready: window.__themeAtReady, first: window.__firstClients }))
  check(`stored ${stored} on a ${device} device: <html> is ${stored} before the first render`, r.ready === stored, JSON.stringify(r.ready))
  check(`…and every window's first frame is ${stored}`, r.first.length > 0 && r.first.every((c) => c.includes(`v-${stored}`)), JSON.stringify(r.first))
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#display-name')
  const again = await page.evaluate(() => ({ ready: window.__themeAtReady, first: window.__firstClients }))
  check('after a reload too', again.ready === stored && again.first.every((c) => c.includes(`v-${stored}`)), JSON.stringify(again))
  await ctx.close()
}

/* ── Phone ───────────────────────────────────────────────────────────── */

console.log('phone (390×844)')
for (const [stored, device] of [
  ['light', 'dark'],
  ['dark', 'light'],
]) {
  const { page, ctx, errors } = await open({ width: 390, height: 844, colorScheme: device, stored })
  let l = await look(page)
  check(`phone sign-in: ${stored}`, l.joinPhone === stored && l.doc === stored, JSON.stringify(l))
  await page.screenshot({ path: join(SHOTS, `phone-signin-${stored}.png`) })
  await joinIn(page)
  l = await look(page)
  check(`phone conversation: ${stored}`, l.phone === stored, JSON.stringify(l))
  await page.screenshot({ path: join(SHOTS, `phone-conversation-${stored}.png`) })
  check('phone: no page errors', errors.length === 0, errors.join(' | '))
  await ctx.close()
}

/* ── The desktop app ─────────────────────────────────────────────────── */

/**
 * A fake of the Electron preload's window.neoDesktop (or, with platform
 * 'android', the Android shell's, which has no global key); calls land in
 * window.__desktop.
 */
function fakeDesktop(platform = 'linux') {
  const calls = (window.__desktop = { status: [], badge: [], key: [], switchServer: 0 })
  let ptt = null
  window.__desktopPtt = (down) => ptt?.(down)
  // The Android shell's onBackground (the app went behind); the desktop app has none.
  const background = new Set()
  window.__desktopBackground = () => background.forEach((f) => f())
  const androidOnly =
    platform === 'android'
      ? {
          onBackground(cb) {
            background.add(cb)
            return () => background.delete(cb)
          },
        }
      : {}
  window.neoDesktop = Object.freeze({
    ...androidOnly,
    version: '0.0.0-test',
    platform,
    onPushToTalk(cb) {
      ptt = cb
      return () => {
        if (ptt === cb) ptt = null
      }
    },
    async setPushToTalkKey(acc) {
      calls.key.push(acc)
      if (acc && platform === 'android') return { ok: false, error: 'Global push-to-talk keys are not available on Android' }
      return acc ? { ok: true, mode: 'toggle' } : { ok: true }
    },
    setBadge(n) {
      calls.badge.push(n)
    },
    setStatus(s) {
      calls.status.push(s)
    },
    switchServer() {
      calls.switchServer++
    },
  })
}

/** Settings > Voice in push to talk. */
async function voicePtt(page) {
  await page.click('[aria-label="Settings"]')
  await page.waitForSelector('.set-layout')
  await page.getByRole('button', { name: 'Voice', exact: true }).click()
  await page.locator('input[name="mic-mode"][value="ptt"]').check()
}

const serverMenuHas = async (page, name) => {
  await page.getByRole('button', { name: 'Server', exact: true }).click()
  const n = await page.getByRole('menuitem', { name, exact: true }).count()
  await page.keyboard.press('Escape')
  return n > 0
}

console.log('desktop app (window.neoDesktop)')
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' })
  await ctx.addInitScript(fakeDesktop)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#display-name', { timeout: 20000 })
  const calls = () => page.evaluate(() => window.__desktop)
  const callsUntil = async (ok, ms = 3000) => {
    const deadline = Date.now() + ms
    for (;;) {
      const c = await calls()
      if (ok(c) || Date.now() > deadline) return c
      await sleep(50)
    }
  }
  let c = await calls()
  check('on the join form: the tray says not connected, the badge is cleared', c.status.at(-1)?.connected === false && c.badge[0] === 0, JSON.stringify(c))
  await joinIn(page)
  c = await callsUntil((c) => c.status.at(-1)?.connected === true)
  check('joined: the tray says connected', c.status.at(-1)?.connected === true, JSON.stringify(c.status.at(-1)))
  check('Server menu: Switch server', await serverMenuHas(page, 'Switch server'))

  await voicePtt(page)
  const row = page.locator('#set-gptt')
  check('Settings > Voice, push to talk: the Global push-to-talk key row, none set', (await row.count()) === 1 && (await row.textContent())?.trim() === 'None', await row.textContent())
  await row.click()
  check('click: it records', (await row.textContent())?.trim() === 'Press a key…')
  // A modifier alone waits for the key.
  await page.keyboard.down('Control')
  await page.keyboard.down('Shift')
  check('a modifier alone keeps recording', (await row.textContent())?.trim() === 'Press a key…')
  await page.keyboard.press('KeyK')
  await page.keyboard.up('Shift')
  await page.keyboard.up('Control')
  check('Ctrl+Shift+K is recorded', (await row.textContent())?.trim() === 'Ctrl+Shift+K', await row.textContent())
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('mumble-neo:settings:v1') ?? '{}').settings?.globalPttKey)
  check('…stored as an Electron accelerator', stored === 'Control+Shift+K', stored)
  c = await callsUntil((c) => c.key.includes('Control+Shift+K'))
  check('…and registered with the desktop app', c.key.at(-1) === 'Control+Shift+K', JSON.stringify(c.key))
  const hint = page.locator('#set-gptt-h')
  await page.waitForFunction(() => document.querySelector('#set-gptt-h')?.textContent?.startsWith('Wayland'), null, { timeout: 3000 }).catch(() => undefined)
  check('the hint shows the answer: toggles instead of hold', (await hint.textContent())?.startsWith('Wayland: toggles instead of hold. Press Ctrl+Shift+K'), await hint.textContent())
  await page.screenshot({ path: join(SHOTS, 'desktop-settings-light.png') })
  await page.emulateMedia({ colorScheme: 'dark' })
  await sleep(150)
  await page.screenshot({ path: join(SHOTS, 'desktop-settings-dark.png') })
  await page.emulateMedia({ colorScheme: 'light' })
  await page.locator('input[name="mic-mode"][value="vad"]').check()
  check('voice activity: the row goes', (await row.count()) === 0)
  c = await callsUntil((c) => c.key.at(-1) === null)
  check('…and the key is handed back', c.key.at(-1) === null, JSON.stringify(c.key))
  await page.locator('input[name="mic-mode"][value="ptt"]').check()
  c = await callsUntil((c) => c.key.at(-1) === 'Control+Shift+K')
  check('push to talk again: registered again', c.key.at(-1) === 'Control+Shift+K', JSON.stringify(c.key))

  await page.getByRole('button', { name: 'Back to conversation' }).first().click()
  await page.waitForSelector('.conv-window')
  await page.evaluate(() => window.__desktopPtt(true))
  c = await callsUntil((c) => c.status.at(-1)?.talking === true)
  check('the global key down: the mic opens (the tray says talking)', c.status.at(-1)?.talking === true, JSON.stringify(c.status.at(-1)))
  await page.evaluate(() => window.__desktopPtt(false))
  c = await callsUntil((c) => c.status.at(-1)?.talking === false)
  check('…and up: it closes', c.status.at(-1)?.talking === false, JSON.stringify(c.status.at(-1)))
  const n = c.status.length
  await sleep(600)
  check('the status is sent only on a change', (await calls()).status.length === n, `${n} -> ${(await calls()).status.length}`)
  await page.keyboard.press('KeyM')
  c = await callsUntil((c) => c.status.at(-1)?.muted === true)
  check('muting shows in the tray', c.status.at(-1)?.muted === true, JSON.stringify(c.status.at(-1)))

  await page.getByRole('button', { name: 'Server', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Switch server', exact: true }).click()
  c = await callsUntil((c) => c.switchServer === 1 && c.status.at(-1)?.connected === false)
  check('Switch server: back to the app’s picker, the session ends', c.switchServer === 1 && c.status.at(-1)?.connected === false, JSON.stringify(c))
  check('desktop: no page errors', errors.length === 0, errors.join(' | '))
  await ctx.close()
}
console.log('android app (window.neoDesktop, platform android)')
{
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' })
  await ctx.addInitScript(fakeDesktop, 'android')
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#display-name', { timeout: 20000 })
  const calls = () => page.evaluate(() => window.__desktop)
  const callsUntil = async (ok, ms = 3000) => {
    const deadline = Date.now() + ms
    for (;;) {
      const c = await calls()
      if (ok(c) || Date.now() > deadline) return c
      await sleep(50)
    }
  }
  let c = await callsUntil((c) => c.status.length > 0)
  // (Vite serves React's StrictMode, which starts the controller twice: hence "every".)
  check('android, on load: the first status is sent at once, not connected', c.status.length > 0 && c.status.every((s) => s.connected === false), JSON.stringify(c.status))
  await joinIn(page)
  c = await callsUntil((c) => c.status.at(-1)?.connected === true)
  check('android, joined: connected (the notification starts)', c.status.at(-1)?.connected === true, JSON.stringify(c.status.at(-1)))
  check('android: Server menu keeps Switch server', await serverMenuHas(page, 'Switch server'))
  // The camera is foreground-only: the app going behind turns it off; the call stays up.
  {
    const cam = page.locator('[data-camera-toggle]').first()
    await cam.click()
    await page.waitForFunction(() => document.querySelector('[data-camera-toggle]')?.getAttribute('aria-pressed') === 'true', null, { timeout: 5000 }).catch(() => undefined)
    const on = (await cam.getAttribute('aria-pressed')) === 'true'
    await page.evaluate(() => window.__desktopBackground())
    await page.waitForFunction(() => document.querySelector('[data-camera-toggle]')?.getAttribute('aria-pressed') === 'false', null, { timeout: 3000 }).catch(() => undefined)
    c = await calls()
    check(
      'android, in the background: the camera turns off, the call stays connected',
      on && (await cam.getAttribute('aria-pressed')) === 'false' && c.status.at(-1)?.connected === true,
      `on=${on} pressed=${await cam.getAttribute('aria-pressed')} ${JSON.stringify(c.status.at(-1))}`,
    )
  }
  await voicePtt(page)
  check('android, push to talk: no Global push-to-talk key row, the in-page key row stays', (await page.locator('#set-gptt').count()) === 0 && (await page.locator('#set-ptt').count()) === 1)
  await sleep(300)
  c = await calls()
  check('android: the key is only ever released, never asked for', c.key.length > 0 && c.key.every((k) => k === null), JSON.stringify(c.key))
  await page.getByRole('button', { name: 'Back to conversation' }).first().click()
  await page.waitForSelector('.conv-window')
  // pagehide (the app reloading or closing the page) ends the notification,
  // from inside the event (the page may be gone right after). What it sent is
  // counted in the page, around the dispatch alone: a status from before it
  // (the voice gate settling after the switch to push to talk, late under
  // load) is not mistaken for its own.
  const sent = await page.evaluate(() => {
    const before = window.__desktop.status.length
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }))
    return window.__desktop.status.slice(before)
  })
  check('android, pagehide: not connected is sent', sent.length === 1 && sent[0]?.connected === false, `sent during pagehide: ${JSON.stringify(sent)}`)
  await page.reload({ waitUntil: 'domcontentloaded' })
  // (It may join the server again by itself: the join memory.)
  c = await callsUntil((c) => c?.status.length > 0, 20000)
  check('android, after a reload: the first status is sent again', c.status[0]?.connected === false, JSON.stringify(c.status))
  // A global key in the settings (they can come from another device) is still never asked for.
  await page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem('mumble-neo:settings:v1') ?? '{}')
    raw.settings.globalPttKey = 'Control+Shift+K'
    localStorage.setItem('mumble-neo:settings:v1', JSON.stringify(raw))
  })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#display-name, .workspace', { timeout: 20000 })
  if (await page.locator('#display-name').count()) await joinIn(page)
  await callsUntil((c) => c.status.at(-1)?.connected === true)
  await sleep(300)
  c = await calls()
  const storedKey = await page.evaluate(() => JSON.parse(localStorage.getItem('mumble-neo:settings:v1') ?? '{}').settings?.globalPttKey)
  check('android, a stored global key, push to talk, connected: still only released', storedKey === 'Control+Shift+K' && c.key.every((k) => k === null), `${storedKey} ${JSON.stringify(c.key)}`)
  check('android: no page errors', errors.length === 0, errors.join(' | '))
  await ctx.close()
}
{
  const { page, ctx } = await open()
  await joinIn(page)
  check('in a browser: no Switch server', !(await serverMenuHas(page, 'Switch server')))
  await voicePtt(page)
  check('…and no Global push-to-talk key row', (await page.locator('#set-gptt').count()) === 0 && (await page.locator('#set-ptt').count()) === 1)
  await ctx.close()
}

await browser.close()
console.log(failures ? `theme: ${failures} FAILED` : 'theme: all checks passed')
process.exit(failures ? 1 : 0)
