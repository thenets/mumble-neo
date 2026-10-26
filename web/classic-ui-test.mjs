/**
 * Classic Mumble client indicators, against the fake engine (no server).
 *
 * The fake (contracts/fakeEngine.ts) has Frank, a classic Mumble client
 * (User.bridged), in Gaming; Music is linked to Gaming; you start in Lobby.
 * This drives the app the way a person would and checks that:
 *
 *   - Frank has a "Classic" badge (open padlock, amber, the tooltip that says
 *     the server can hear him) in the channel tree and the member list, and
 *     nobody else has one
 *   - the "Not end-to-end encrypted" bar shows exactly while a classic user is
 *     in your channel's audience: in it, in a linked channel, listening to it,
 *     or joining it; and hides when that stops
 *   - the bar's Details… and the Server menu open the encryption details,
 *     which say whether this channel is end-to-end encrypted and list the
 *     classic users, with how each one can hear you
 *   - the user info dialog says it too
 *   - the phone layout (under 640px): the bar, the tile's padlock, no
 *     horizontal overflow
 *   - screenshots (dark and light colour schemes, wide and narrow) into $SHOTS
 *
 * Usage (COLOR_SCHEME=light|dark picks the theme, dark by default):
 *   LAB_URL=http://192.168.1.10:5325/ SHOTS=/some/dir node classic-ui-test.mjs
 *   make classic-ui      (starts Vite itself)
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { concurrently } from './integration/concurrently.mjs'

const BASE = (process.env.LAB_URL ?? 'http://127.0.0.1:5325/').replace(/\/?$/, '/')
const URL = `${BASE}?fake=1`
const SHOTS = process.env.SHOTS ?? './classic-shots'
// The browser's colour scheme, and with it the app's theme (Settings' System
// default): COLOR_SCHEME=light runs every check in the light theme.
const SCHEME = process.env.COLOR_SCHEME === 'light' ? 'light' : 'dark'
mkdirSync(SHOTS, { recursive: true })

const TOOLTIP = 'Uses a classic Mumble client. The server can hear what this person says and hears.'
const WARNING = 'Not end-to-end encrypted: someone here uses a classic Mumble client, so the server can hear this channel.'
const FRANK = 6

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })

async function joined({ width = 1440, height = 900, colorScheme = SCHEME } = {}) {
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
  await page.waitForSelector('.workspace, .phone', { timeout: 20000 })
  await page.waitForFunction(() => window.__mumbleNeoFake?.status().phase === 'connected')
  return { page, ctx, errors }
}

/** Run an engine command as the UI would (the fake answers like the server). */
const send = (page, cmd) => page.evaluate((c) => window.__mumbleNeoFake.send(c), cmd)
const inject = (page, ev) => page.evaluate((e) => window.__mumbleNeoFake.inject(e), ev)
const moveTo = (page, channel) => send(page, { type: 'userState', channel })

const bar = (page) => page.locator('[data-classic-warning]')
async function barShown(page, want, label) {
  try {
    await bar(page).first().waitFor({ state: want ? 'visible' : 'detached', timeout: 3000 })
  } catch {
    /* reported below */
  }
  check(label, (await bar(page).count()) === (want ? 1 : 0), `${await bar(page).count()} bar(s)`)
}
const isGreen = (rgb) => /rgb\(59, 165, 93/.test(rgb)
const isRed = (rgb) => /rgb\((255, 106, 85|196, 43, 28)/.test(rgb)

try {
  await concurrently(
    async () => {
      const { page, errors } = await joined()

      // 1. Lobby: neo clients only.
      await barShown(page, false, 'in Lobby (no classic user) there is no warning')
      const treeBadge = page.locator(`.rail [data-session="${FRANK}"] [data-classic-badge="${FRANK}"]`)
      check('Frank has a Classic badge in the channel tree', (await treeBadge.count()) === 1)
      check('…and he is the only one', (await page.locator('[data-classic-badge]').count()) === 1)
      check('…its tooltip says the server can hear him', (await treeBadge.getAttribute('title')) === TOOLTIP, await treeBadge.getAttribute('title'))
      check('…it reads "Classic" with an open padlock', ((await treeBadge.textContent()) ?? '').trim() === 'Classic' && (await treeBadge.locator('svg.icon-unlock').count()) === 1)
      const colour = await treeBadge.evaluate((el) => getComputedStyle(el).color)
      check('…in amber, not green (speaking) or red (your silenced state)', !isGreen(colour) && !isRed(colour), colour)
      check('…the tree row names it for screen readers', /classic Mumble client/.test((await page.locator(`.rail [data-session="${FRANK}"]`).getAttribute('aria-label')) ?? ''))

      // 2. Gaming: Frank is here.
      await page.locator('.rail .channel', { hasText: 'Gaming' }).first().click()
      await page.waitForFunction(() => window.__mumbleNeoFake.snapshotUsers().find((u) => u.session === 1)?.channel === 2)
      await barShown(page, true, 'joining Gaming (Frank is there) shows the warning')
      const text = (await bar(page).locator('.classic-warning__text').textContent())?.replace(/\s+/g, ' ').trim()
      check('…saying exactly that the server can hear this channel', text === WARNING, text)
      check('…naming who', /Classic: Frank\./.test((await bar(page).textContent()) ?? ''))
      check('…as a status the screen reader announces', (await bar(page).getAttribute('role')) === 'status')
      const memberBadge = page.locator(`.members [data-member-session="${FRANK}"] [data-classic-badge="${FRANK}"]`)
      check('Frank has the Classic badge in the member list', (await memberBadge.count()) === 1 && (await memberBadge.getAttribute('title')) === TOOLTIP)
      check('Carol (neo) has none', (await page.locator('.members [data-member-session="4"] [data-classic-badge]').count()) === 0)
      const barBox = await bar(page).boundingBox()
      check('the warning is on screen, above the conversation', barBox !== null && barBox.y < 200 && barBox.height >= 28, JSON.stringify(barBox))
      await page.screenshot({ path: join(SHOTS, 'wide-dark-gaming.png') })
      await memberBadge.hover()
      await sleep(300)
      await page.locator('.members').screenshot({ path: join(SHOTS, 'wide-dark-members.png') })

      // 3. Details… opens the encryption details, which list him.
      await bar(page).getByRole('button', { name: 'Details…' }).click()
      const dlg = page.locator('.dlg-encryption')
      await dlg.waitFor({ timeout: 3000 })
      check('Details… opens the encryption details', await dlg.isVisible())
      check('…which say this channel is not end-to-end encrypted', (await dlg.locator('[data-encryption-state="classic"]').count()) === 1)
      const row = dlg.locator(`[data-classic-row="${FRANK}"]`)
      check('…and list Frank as in this channel', (await row.getAttribute('data-classic-via')) === 'here' && /In this channel/.test((await row.textContent()) ?? ''))
      await sleep(400)
      await page.screenshot({ path: join(SHOTS, 'wide-dark-details.png') })
      await page.keyboard.press('Escape')
      await dlg.waitFor({ state: 'detached', timeout: 3000 })
      check('Escape closes it', (await dlg.count()) === 0)

      // 4. Music is linked to Gaming: Frank still hears you.
      await moveTo(page, 4)
      await sleep(300)
      await barShown(page, true, 'in Music (linked to Gaming) the warning stays')
      check('…though Frank is not in the member list', (await page.locator(`.members [data-member-session="${FRANK}"]`).count()) === 0)
      await bar(page).getByRole('button', { name: 'Details…' }).click()
      await dlg.waitFor({ timeout: 3000 })
      check('the details say he is in a linked channel', (await dlg.locator(`[data-classic-row="${FRANK}"]`).getAttribute('data-classic-via')) === 'linked')
      await page.keyboard.press('Escape')

      // 5. AFK (Gaming's child, not linked): end-to-end encrypted again.
      await moveTo(page, 3)
      await barShown(page, false, 'in AFK (not linked) the warning hides')

      // 6. Back in Lobby: Frank listens in, then stops.
      await moveTo(page, 1)
      await barShown(page, false, 'back in Lobby the warning is gone')
      await send(page, { type: 'userState', session: FRANK, listeningAdd: [1] })
      await barShown(page, true, 'Frank listening to Lobby shows the warning')
      await send(page, { type: 'userState', session: FRANK, listeningRemove: [1] })
      await barShown(page, false, '…and it hides when he stops')

      // 7. A classic user joins your channel, then leaves the server.
      await inject(page, { kind: 'userState', user: { session: 40, name: 'Gus', channel: 1, bridged: true }, actor: 0, version: 0 })
      await barShown(page, true, 'a classic user joining Lobby shows the warning')
      check('…and he has the badge in the member list', (await page.locator('.members [data-member-session="40"] [data-classic-badge="40"]').count()) === 1)
      await inject(page, { kind: 'userRemoved', session: 40, reason: 'left', actor: 0, message: '', version: 0 })
      await barShown(page, false, '…which hides when he leaves')

      // 8. The Server menu opens the same details; here they say end-to-end encrypted.
      await page.locator('.conv-cmdbar button', { hasText: 'Server' }).first().click()
      await page.getByRole('menuitem', { name: 'Encryption details…' }).click()
      await dlg.waitFor({ timeout: 3000 })
      check('the Server menu has Encryption details…, which say Lobby is end-to-end encrypted', (await dlg.locator('[data-encryption-state="e2ee"]').count()) === 1)
      check('…and list Frank as not in your audience', (await dlg.locator(`[data-classic-row="${FRANK}"]`).getAttribute('data-classic-via')) === 'elsewhere')
      await sleep(400)
      await page.screenshot({ path: join(SHOTS, 'wide-dark-details-e2ee.png') })
      await page.keyboard.press('Escape')

      // 9. The user info dialog says it.
      await send(page, { type: 'userState', channel: 2 })
      await page.locator(`.members [data-member-session="${FRANK}"]`).click({ button: 'right' })
      await page.getByRole('menuitem', { name: /information|info/i }).first().click()
      const info = page.locator('.dlg-notice.is-warn', { hasText: 'Classic Mumble client.' })
      await info.waitFor({ timeout: 3000 }).catch(() => {})
      check('Frank’s user info says he uses a classic Mumble client', (await info.count()) === 1)
      await page.keyboard.press('Escape')

      // 10. Phone.
      await page.setViewportSize({ width: 390, height: 844 })
      await sleep(500)
      check('below 640px the phone layout replaces the glass window', (await page.locator('.phone').count()) === 1)
      await barShown(page, true, 'on a phone the warning shows in Gaming')
      const tile = page.locator(`.phone-strip [data-strip-session="${FRANK}"]`)
      check('Frank’s tile carries the padlock', (await tile.locator(`[data-classic-badge="${FRANK}"]`).count()) === 1)
      check('…and says so to screen readers', /classic Mumble client/.test((await tile.getAttribute('aria-label')) ?? ''))
      const phoneBtn = await bar(page).getByRole('button', { name: 'Details…' }).boundingBox()
      check('the Details… button is a 44px touch target on screen', phoneBtn !== null && phoneBtn.x + phoneBtn.width <= 390 && phoneBtn.height >= 44, JSON.stringify(phoneBtn))
      for (const width of [320, 360, 390]) {
        await page.setViewportSize({ width, height: 800 })
        await sleep(200)
        const ox = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
        check(`phone @ ${width}px has no horizontal overflow`, !ox)
      }
      await page.setViewportSize({ width: 390, height: 844 })
      await sleep(300)
      await page.screenshot({ path: join(SHOTS, 'narrow-dark-gaming.png') })
      await bar(page).getByRole('button', { name: 'Details…' }).click()
      await dlg.waitFor({ timeout: 3000 })
      await sleep(400)
      await page.screenshot({ path: join(SHOTS, 'narrow-dark-details.png') })
      await page.keyboard.press('Escape')
      await moveTo(page, 1)
      await barShown(page, false, 'on a phone the warning hides back in Lobby')

      const real = errors.filter((e) => !/favicon|play\(\)|Autoplay|user gesture/i.test(e))
      check('no unexpected browser errors', real.length === 0, real.slice(0, 3).join(' | '))
    },
    async () => {
      // 11. The light colour scheme.
      for (const [name, vp] of [
        ['wide', { width: 1440, height: 900 }],
        ['narrow', { width: 390, height: 844 }],
      ]) {
        const l = await joined({ ...vp, colorScheme: 'light' })
        await moveTo(l.page, 2)
        await barShown(l.page, true, `${name}, light: the warning shows`)
        await sleep(500)
        await l.page.screenshot({ path: join(SHOTS, `${name}-light-gaming.png`) })
        await bar(l.page).getByRole('button', { name: 'Details…' }).click()
        await l.page.locator('.dlg-encryption').waitFor({ timeout: 3000 })
        await sleep(400)
        await l.page.screenshot({ path: join(SHOTS, `${name}-light-details.png`) })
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
