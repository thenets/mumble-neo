/**
 * The admin's Server status window ("task manager"), against the fake
 * engine (no server). The fake (contracts/fakeEngine.ts) makes you an admin
 * (no ACLs: every permission) and answers serverStatusGet with slowly
 * varying numbers built from its users (contracts/fakeServerStatus.ts). This
 * drives the app the way a person would and checks that:
 *
 *   - the Server status button sits right of Settings in the command bar,
 *     for the admin, with its name and tooltip
 *   - it opens the window, which polls (about every 1.5 s) and shows live
 *     numbers in every tab: Overview (with performance), Network, Video (screen shares and cameras),
 *     Problems; the charts are labelled images whose lines move
 *   - the sessions table sorts by its column headers (aria-sort)
 *   - Problems lists errors, warnings and info with a text label (not colour
 *     only), active and resolved, and the log newest first; the tab's badge
 *     counts the active ones
 *   - nothing is asked while the page is hidden; Escape closes the window
 *     and the polling stops
 *   - without Write in root (an aclSet on the fake) the button disappears,
 *     and an open window says so and stops asking
 *   - the phone layout (390x844): the button beside the gear, the window as
 *     a bottom sheet, no horizontal overflow in any tab
 *   - light and dark; screenshots into $SHOTS
 *
 * Usage:
 *   LAB_URL=http://192.168.1.10:5337/ SHOTS=/some/dir node status-ui-test.mjs
 *   make status-ui      (starts Vite itself)
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { concurrently } from './integration/concurrently.mjs'

const BASE = (process.env.LAB_URL ?? 'http://127.0.0.1:5337/').replace(/\/?$/, '/')
const URL = `${BASE}?fake=1`
const SHOTS = process.env.SHOTS ?? './status-shots'
mkdirSync(SHOTS, { recursive: true })

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })

async function joined({ width = 1440, height = 900, colorScheme = 'dark' } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme, ignoreHTTPSErrors: BASE.startsWith('https://') })
  const page = await ctx.newPage()
  await page.route('**/api/v1/info', (route) => route.fulfill({
    headers: { 'Access-Control-Allow-Origin': '*' },
    json: { name: 'Status fixture', version: 'fixture', backend: 'go', protocol: 1,
      webtransport: { url: 'https://fixture.invalid/neo/v1', certHashes: [] } },
  }))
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
  // Count the status requests the UI makes (the app calls engine.send on this object).
  await page.evaluate(() => {
    const fake = window.__mumbleNeoFake
    const send = fake.send.bind(fake)
    window.__statusCalls = 0
    fake.send = (cmd) => {
      if (cmd.type === 'serverStatusGet') window.__statusCalls++
      return send(cmd)
    }
  })
  return { page, ctx, errors }
}

const calls = (page) => page.evaluate(() => window.__statusCalls)
const send = (page, cmd) => page.evaluate((c) => window.__mumbleNeoFake.send(c), cmd)
const raw = (page, name) => page.locator(`[data-status-value="${name}"]`).first().getAttribute('data-raw')
const button = (page) => page.locator('[data-server-status-button]')
const win = (page) => page.locator('[data-server-status]')

async function openStatus(page) {
  await button(page).click()
  await win(page).waitFor({ timeout: 3000 })
  await page.locator('[data-status-panel]').waitFor({ timeout: 5000 })
  // The entrance animation, then the first poll's numbers.
  await sleep(400)
}

async function tab(page, name) {
  await page.click(`[data-status-tab="${name}"]`)
  await page.locator(`[data-status-panel="${name}"]`).waitFor({ timeout: 3000 })
  return (await page.locator(`[data-status-tab="${name}"]`).getAttribute('aria-selected')) === 'true'
}

/** Wait for the next poll to land (the uptime advances one sample per poll). */
async function nextPoll(page) {
  const before = await calls(page)
  await page.waitForFunction((n) => window.__statusCalls > n, before, { timeout: 4000 }).catch(() => undefined)
  await sleep(150)
}

/** Until no finite animation runs in the page (drawers sliding, the window opening). */
const settled = (page) =>
  page
    .waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getComputedTiming().iterations === Infinity), null, { polling: 'raf', timeout: 5000 })
    .catch(() => undefined)

const noOverflow = (page) =>
  page.evaluate(() => {
    const de = document.documentElement
    const body = document.querySelector('[data-server-status]')?.closest('.modal-body')
    const modal = document.querySelector('.dlg-server-status')?.getBoundingClientRect()
    return {
      ok: de.scrollWidth <= de.clientWidth && (!body || body.scrollWidth <= body.clientWidth + 1) && (!modal || (modal.left >= -1 && modal.right <= innerWidth + 1)),
      detail: `page ${de.scrollWidth}/${de.clientWidth}, body ${body?.scrollWidth}/${body?.clientWidth}, modal ${modal?.left.toFixed(0)}..${modal?.right.toFixed(0)} of ${innerWidth}`,
    }
  })

try {
  await concurrently(
    // ── desktop, dark: the whole flow ──────────────────────────────────────
    async () => {
      const { page, errors } = await joined()
      console.log('desktop, dark')

      // 1. The button, right of Settings.
      await button(page).waitFor({ state: 'visible', timeout: 5000 })
      const settings = await page.locator('.conv-cmdbar [aria-label="Settings"]').boundingBox()
      const status = await button(page).boundingBox()
      check('the Server status button is shown to the admin', status !== null)
      check(
        '…directly right of Settings, on the same bar',
        settings && status && status.x >= settings.x + settings.width - 1 && status.x - (settings.x + settings.width) < 24 && Math.abs(status.y - settings.y) < 4,
        JSON.stringify({ settings, status }),
      )
      const next = await page.evaluate(() => document.querySelector('.conv-cmdbar [aria-label="Settings"]')?.nextElementSibling?.hasAttribute('data-server-status-button'))
      check('…as the very next command', next === true)
      check('…named "Server status", with that tooltip', (await button(page).getAttribute('aria-label')) === 'Server status' && (await button(page).getAttribute('title')) === 'Server status')
      check('nothing is asked while the window is closed', (await calls(page)) === 0)
      await page.locator('.conv-cmdbar').screenshot({ path: join(SHOTS, 'desktop-dark-bar.png') })

      // 2. Open: Overview with live numbers.
      await openStatus(page)
      check('the button opens the Server status window', await win(page).isVisible())
      const title = await page.evaluate(() => {
        const d = document.querySelector('[role=dialog]')
        return document.getElementById(d?.getAttribute('aria-labelledby') ?? '')?.textContent
      })
      check('…titled "Server status" (its accessible name)', title === 'Server status', title)
      check('…on the Overview tab', (await page.locator('[data-status-tab="overview"]').getAttribute('aria-selected')) === 'true')
      check('…in a tab list', (await page.locator('[role=tablist] [role=tab]').count()) === 4)
      const up1 = Number(await raw(page, 'uptime'))
      await nextPoll(page)
      const up2 = Number(await raw(page, 'uptime'))
      check('the numbers update between polls (uptime advances)', up2 > up1, `${up1} → ${up2}`)
      check('Overview shows users, channels, shares, transcoders', Number(await raw(page, 'users')) >= 5 && Number(await raw(page, 'channels')) >= 5 && Number(await raw(page, 'shares')) >= 1 && (await raw(page, 'transcoders')) !== null)
      check('…and cameras with their viewers, and camera transcoders', (await raw(page, 'cameras')) !== null && (await raw(page, 'camera-transcoders')) !== null)
      check('…and sessions by transport', Number(await raw(page, 'sessions-quic')) >= 1 && Number(await raw(page, 'sessions-relay')) >= 1 && Number(await raw(page, 'sessions-classic')) >= 1)
      const worst = page.locator('[data-status-worst]')
      check('…and the worst active problem as a summary line', (await worst.getAttribute('data-status-worst')) === 'relay-drops' && /Error/.test((await worst.textContent()) ?? ''))
      await page.screenshot({ path: join(SHOTS, 'desktop-dark-overview.png') })

      // 3. Polling cadence: about one request per 1.5 s.
      const c0 = await calls(page)
      await sleep(4600)
      const c1 = await calls(page)
      check('it polls about every 1.5 s while open', c1 - c0 >= 2 && c1 - c0 <= 4, `${c1 - c0} requests in 4.6 s`)

      // 4. Performance, on the Overview: the charts move.
      const cpu = page.locator('[data-sparkline="cpu"]')
      const label = (await cpu.getAttribute('aria-label')) ?? ''
      check('the CPU chart is a labelled image with min, max and now', (await cpu.getAttribute('role')) === 'img' && /CPU over the last \d+ s: min .*, max .*, now /.test(label), label)
      const d1 = await cpu.locator('.ss-spark__line').getAttribute('d')
      await nextPoll(page)
      const d2 = await cpu.locator('.ss-spark__line').getAttribute('d')
      check('…and its line moves between polls', d1 && d2 && d1 !== d2)
      check('heap and goroutines have charts too', (await page.locator('[data-sparkline="heap"] .ss-spark__line').count()) === 1 && (await page.locator('[data-sparkline="goroutines"] .ss-spark__line').count()) === 1)
      check('load, memory, disk and the actor queue are shown', /\d\.\d\d \/ /.test((await page.locator('[data-status-value="load"]').textContent()) ?? '') && (await page.locator('[data-meter="disk"]').count()) === 1 && (await page.locator('[data-meter="actor"]').count()) === 1)
      await page.screenshot({ path: join(SHOTS, 'desktop-dark-performance.png') })

      // 5. Network: rates move; the table sorts.
      check('Network tab selects', await tab(page, 'network'))
      const in1 = await page.locator('[data-sparkline="net-total"] .ss-spark__line').first().getAttribute('d')
      await nextPoll(page)
      const in2 = await page.locator('[data-sparkline="net-total"] .ss-spark__line').first().getAttribute('d')
      check('the traffic chart moves between polls', in1 !== in2)
      check('…with in and out series', (await page.locator('[data-sparkline="net-total"] .ss-spark__line').count()) === 2)
      check('each kind has a row', (await page.locator('[data-status-table="kinds"] [data-traffic]').count()) === 6)
      check('…camera video among them', (await page.locator('[data-status-table="kinds"] [data-traffic="camera-video"] th').textContent()) === 'Camera video')
      check('the uplink is measured against its capacity', (await page.locator('[data-meter="uplink"]').count()) === 1)
      const sessions = page.locator('[data-status-table="sessions"]')
      const names = () => sessions.locator('tbody [data-session-row] th').allTextContents()
      await sessions.locator('[data-sort="name"]').click()
      const asc = await names()
      check('clicking Name sorts by name, A to Z', asc.join() === [...asc].sort((a, b) => a.localeCompare(b)).join() && asc.length >= 5, asc.join(', '))
      check('…and says so (aria-sort)', (await sessions.locator('th:has([data-sort="name"])').getAttribute('aria-sort')) === 'ascending')
      await sessions.locator('[data-sort="name"]').click()
      const desc = await names()
      check('clicking it again reverses it', desc.join() === [...asc].reverse().join(), desc.join(', '))
      check('…aria-sort descending', (await sessions.locator('th:has([data-sort="name"])').getAttribute('aria-sort')) === 'descending')
      await sessions.locator('[data-sort="in"]').click()
      const ins = (await sessions.locator('tbody tr td:nth-of-type(2)').evaluateAll((tds) => tds.map((t) => Number(t.getAttribute('data-raw')))))
      check('clicking In sorts busiest first', ins.every((v, i) => i === 0 || ins[i - 1] >= v), ins.join(', '))
      check('…and the other columns are not sorted', (await sessions.locator('th[aria-sort="none"]').count()) === 8)
      check('…which include a Camera column', (await sessions.locator('[data-sort="camera"]').count()) === 1)
      await page.screenshot({ path: join(SHOTS, 'desktop-dark-network.png') })

      // 6. Video: screen shares, then cameras.
      check('Video tab selects', await tab(page, 'shares'))
      const shares = page.locator('[data-status-share]')
      // Alice and Carol share from the start; Bob starts and stops one in the ambient script.
      const sharing = await page.evaluate(() => window.__mumbleNeoFake.snapshotUsers().filter((u) => u.screenShare).length)
      check('every live share is listed', (await shares.count()) >= 2 && Math.abs((await shares.count()) - sharing) <= 1, `${await shares.count()} shares, ${sharing} sharing now`)
      check('…with its layers and viewers', (await page.locator('[data-share-layer]').count()) >= 2 && (await page.locator('[data-share-viewer]').count()) >= 1)
      const fr1 = Number(await raw(page, 'relay-frames'))
      await nextPoll(page)
      const fr2 = Number(await raw(page, 'relay-frames'))
      check('the relay counters count up', fr2 > fr1, `${fr1} → ${fr2}`)
      const camerasOn = await page.evaluate(() => window.__mumbleNeoFake.snapshotUsers().filter((u) => u.camera).length)
      const cams = page.locator('[data-status-camera]')
      check('every live camera is listed (or says there is none)', camerasOn === 0 ? (await page.locator('[data-status-empty="cameras"]').count()) === 1 : Math.abs((await cams.count()) - camerasOn) <= 1, `${await cams.count()} listed, ${camerasOn} on`)
      check('the camera relay counters are shown, without the audio ones', (await raw(page, 'camera-relay-frames')) !== null && (await page.locator('[data-status-value="camera-relay-audio"]').count()) === 0)
      await page.screenshot({ path: join(SHOTS, 'desktop-dark-shares.png') })

      // 7. Problems.
      const badge = page.locator('[data-problem-badge]')
      check('the Problems tab counts the active problems, coloured by the worst', (await badge.getAttribute('data-problem-badge')) === '3' && (await badge.getAttribute('data-severity')) === 'error')
      check('Problems tab selects', await tab(page, 'problems'))
      const sev = await page.locator('[data-problem]').evaluateAll((els) => els.map((e) => [e.getAttribute('data-severity'), e.getAttribute('data-active'), e.querySelector('.ss-sev')?.textContent?.trim()]))
      check('errors, warnings and info are listed', ['error', 'warning', 'info'].every((s) => sev.some((x) => x[0] === s)), JSON.stringify(sev))
      check('…each with a text label, not colour only', sev.every(([s, , t]) => t === { error: 'Error', warning: 'Warning', info: 'Info' }[s]))
      check('…active ones first, a resolved one last', sev.at(-1)?.[1] === 'false' && sev.slice(0, -1).every((x) => x[1] === 'true'))
      const times = await page.locator('[data-log-line] time').evaluateAll((ts) => ts.map((t) => Date.parse(t.getAttribute('datetime'))))
      check('the log lists recent warnings and errors, newest first', times.length >= 4 && times.every((t, i) => i === 0 || times[i - 1] >= t), `${times.length} lines`)
      check('…with an ERROR line among them', (await page.locator('[data-log-line="ERROR"]').count()) >= 1)
      await page.screenshot({ path: join(SHOTS, 'desktop-dark-problems.png') })

      // 8. "View problems" from the Overview jumps here.
      await tab(page, 'overview')
      await page.getByRole('button', { name: 'View problems' }).click()
      check('"View problems" opens the Problems tab', (await page.locator('[data-status-tab="problems"]').getAttribute('aria-selected')) === 'true')

      // 9. Hidden page: no requests; visible again: at once.
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      const h0 = await calls(page)
      await sleep(3300)
      check('nothing is asked while the page is hidden', (await calls(page)) === h0, `${(await calls(page)) - h0} requests`)
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await sleep(200)
      check('…and it asks again as soon as the page is visible', (await calls(page)) > h0)

      // 10. Escape closes; polling stops.
      await page.keyboard.press('Escape')
      await win(page).waitFor({ state: 'detached', timeout: 3000 }).catch(() => undefined)
      check('Escape closes the window', (await win(page).count()) === 0)
      const e0 = await calls(page)
      await sleep(3300)
      check('…and the polling stops', (await calls(page)) === e0, `${(await calls(page)) - e0} requests after closing`)

      // 11. Losing Write in root: an open window says so; the button goes.
      await openStatus(page)
      await send(page, { type: 'aclSet', channel: 0, inheritAcls: true, groups: [], acls: [{ applyHere: true, applySubs: true, inherited: false, group: 'all', grant: 0, deny: 0x1 }] })
      await page.locator('[data-status-denied]').waitFor({ timeout: 5000 }).catch(() => undefined)
      check('an open window says only admins can see it', /Only administrators/.test((await page.locator('[data-status-denied]').textContent().catch(() => '')) ?? ''))
      const d0 = await calls(page)
      await sleep(3300)
      check('…and stops asking', (await calls(page)) === d0, `${(await calls(page)) - d0} requests after the denial`)
      await page.screenshot({ path: join(SHOTS, 'desktop-dark-denied.png') })
      await page.keyboard.press('Escape')
      await button(page).waitFor({ state: 'detached', timeout: 5000 }).catch(() => undefined)
      check('without Write in root the button disappears', (await button(page).count()) === 0)

      check('no page errors', errors.length === 0, errors.join(' | '))
    },

    // ── desktop, light ─────────────────────────────────────────────────────
    async () => {
      const { page, errors } = await joined({ colorScheme: 'light' })
      console.log('desktop, light')
      await button(page).waitFor({ state: 'visible', timeout: 5000 })
      await openStatus(page)
      const drawn = await page.evaluate(() => document.querySelector('.dlg-server-status .modal-client')?.classList.contains('v-light'))
      check('the window is drawn in the light theme', drawn === true)
      // Theme tokens resolve inside the window: the chart line and the badge have a colour.
      const colours = await page.evaluate(() => {
        const badge = document.querySelector('[data-problem-badge]')
        return { badge: badge ? getComputedStyle(badge).color : '', border: badge ? getComputedStyle(badge).borderTopColor : '' }
      })
      check('…with themed colours (the badge is coloured)', colours.badge !== '' && colours.badge !== 'rgb(0, 0, 0)' && colours.border !== 'rgba(0, 0, 0, 0)', JSON.stringify(colours))
      await page.screenshot({ path: join(SHOTS, 'desktop-light-overview.png') })
      for (const t of ['network', 'shares', 'problems']) {
        await tab(page, t)
        await sleep(150)
        await page.screenshot({ path: join(SHOTS, `desktop-light-${t}.png`) })
      }
      const line = await page.evaluate(() => {
        document.querySelector('[data-status-tab="network"]')?.click()
        return new Promise((r) => setTimeout(() => r(getComputedStyle(document.querySelector('[data-sparkline="net-total"] .ss-spark__line')).stroke), 200))
      })
      check('the chart lines take the theme colour', line !== '' && line !== 'none' && line !== 'rgb(0, 0, 0)', line)
      check('no page errors', errors.length === 0, errors.join(' | '))
    },

    // ── phone ──────────────────────────────────────────────────────────────
    async () => {
      for (const scheme of ['dark', 'light']) {
        const { page, errors } = await joined({ width: 390, height: 844, colorScheme: scheme })
        console.log(`phone, ${scheme}`)
        await page.getByRole('button', { name: 'Channels', exact: true }).click()
        const sheet = page.locator('[data-phone-panel="channels"]')
        await sheet.locator('.phone-panel__head').waitFor({ state: 'visible', timeout: 3000 })
        const btn = sheet.locator('[data-server-status-button]')
        await btn.waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined)
        await sleep(400)
        await settled(page)
        const gear = await sheet.locator('[aria-label="Settings"]').boundingBox()
        const box = await btn.boundingBox()
        check('the drawer has the Server status button, right of the gear', gear && box && box.x > gear.x && Math.abs(box.y - gear.y) < 4, JSON.stringify({ gear, box }))
        const cut = await sheet.locator('.phone-commands__lbl').evaluateAll((ls) => ls.filter((l) => l.scrollWidth > l.clientWidth + 1).map((l) => l.textContent))
        check('…and Server and Whisper keep their names', cut.length === 0, cut.join(', '))
        if (scheme === 'dark') await page.screenshot({ path: join(SHOTS, 'phone-dark-drawer.png') })
        await btn.click()
        await win(page).waitFor({ timeout: 3000 })
        await page.locator('[data-status-panel]').waitFor({ timeout: 5000 })
        await sleep(300)
        await settled(page)
        const m = await page.evaluate(() => {
          const r = document.querySelector('.dlg-server-status').getBoundingClientRect()
          return { bottom: Math.round(innerHeight - r.bottom), width: Math.round(r.width) }
        })
        check('the window is a bottom sheet across the screen', m.bottom <= 8 && m.width >= 380, JSON.stringify(m))
        for (const t of ['overview', 'network', 'shares', 'problems']) {
          await tab(page, t)
          await sleep(200)
          const o = await noOverflow(page)
          check(`${t}: no horizontal overflow (tables scroll in their own box)`, o.ok, o.detail)
          await page.screenshot({ path: join(SHOTS, `phone-${scheme}-${t}.png`) })
        }
        await page.keyboard.press('Escape')
        check('Escape closes it', (await win(page).count()) === 0)
        check('no page errors', errors.length === 0, errors.join(' | '))
      }
    },
  )
} finally {
  await browser.close()
}

console.log(failures ? `\n${failures} check(s) failed. Screenshots: ${SHOTS}` : `\nall status window checks passed. Screenshots: ${SHOTS}`)
process.exit(failures ? 1 : 0)
