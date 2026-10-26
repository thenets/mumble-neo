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
 * look(), again until `ok` holds or 3 s pass: a theme change lands within a
 * frame or two, but with other suites loading the machine (make gate) a fixed
 * short sleep is not always enough.
 */
async function lookUntil(page, ok, ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    const l = await look(page)
    if (ok(l) || Date.now() > end) return l
    await sleep(50)
  }
}

/** Pick a theme in Settings > Appearance (opens Settings if needed). */
async function pickTheme(page, label) {
  if (!(await page.locator('.set-window').count())) await page.click('[aria-label="Settings"]')
  await page.waitForSelector('.set-layout')
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.click('#set-theme')
  await page.getByRole('option', { name: label, exact: true }).click()
  await sleep(100)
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
  l = await lookUntil(page, (l) => l.doc === 'dark' && l.join === 'dark+darkglass' && l.scheme === 'dark')
  check('the device turns dark: the join form follows live, on the darker glass', l.doc === 'dark' && l.join === 'dark+darkglass' && l.scheme === 'dark', JSON.stringify(l))
  await joinIn(page)
  l = await look(page)
  check('the conversation window is dark', l.conv === 'dark+darkglass', JSON.stringify(l))
  await page.emulateMedia({ colorScheme: 'light' })
  l = await lookUntil(page, (l) => l.conv === 'light' && l.doc === 'light')
  check('…and turns light with the device', l.conv === 'light' && l.doc === 'light', JSON.stringify(l))

  console.log('Settings > Appearance > Theme')
  await page.click('[aria-label="Settings"]')
  await page.waitForSelector('.set-layout')
  await page.getByRole('button', { name: 'Appearance' }).click()
  const select = page.locator('#set-theme')
  check('Theme shows System default', (await select.textContent())?.trim() === 'System default', await select.textContent())
  check('with its hint', (await page.locator('#set-theme-h').textContent()) === "System default follows your device's light or dark mode.")
  await pickTheme(page, 'Dark')
  l = await lookUntil(page, (l) => l.settings === 'dark+darkglass' && l.doc === 'dark' && l.scheme === 'dark' && l.stored === 'dark')
  check('Dark: Settings turns dark at once, over a light device', l.settings === 'dark+darkglass' && l.doc === 'dark' && l.scheme === 'dark', JSON.stringify(l))
  check('and it is stored', l.stored === 'dark')
  await page.screenshot({ path: join(SHOTS, 'settings-dark.png') })
  await page.emulateMedia({ colorScheme: 'light' })
  await sleep(100)
  check('a device change no longer moves it', (await look(page)).settings === 'dark+darkglass')
  await pickTheme(page, 'Light')
  l = await lookUntil(page, (l) => l.settings === 'light' && l.doc === 'light' && l.stored === 'light')
  check('Light: Settings turns light at once', l.settings === 'light' && l.doc === 'light' && l.stored === 'light', JSON.stringify(l))
  await page.screenshot({ path: join(SHOTS, 'settings-light.png') })
  await pickTheme(page, 'Dark')
  await page.getByRole('button', { name: 'Back to conversation' }).first().click()
  await page.waitForSelector('.conv-window')
  l = await look(page)
  check('back in the conversation window: dark', l.conv === 'dark+darkglass', JSON.stringify(l))
  await page.screenshot({ path: join(SHOTS, 'conversation-dark.png') })

  console.log('a dialog and the photo viewer, live')
  await pickTheme(page, 'System default')
  await page.getByRole('button', { name: 'Back to conversation' }).first().click()
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.getByRole('button', { name: 'Server' }).click()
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
  l = await lookUntil(page, (l) => l.viewer === 'dark+darkglass')
  await sleep(150) // then the bar's skin
  check('and turns dark while open, the bar in the dark skin', l.viewer === 'dark+darkglass' && (await skin()) === 'rgb(243, 245, 248)', JSON.stringify(l))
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

await browser.close()
console.log(failures ? `theme: ${failures} FAILED` : 'theme: all checks passed')
process.exit(failures ? 1 : 0)
