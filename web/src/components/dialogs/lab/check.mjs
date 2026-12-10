// Drives /dialogs-lab.html in headless Chromium: opens every dialog at desktop
// and phone widths, checks labelling, focus entering / staying in / returning
// from the dialog, Escape closing it, no horizontal overflow, and no console
// errors; runs a few end-to-end flows against the fake engine; all of it in
// the light and the dark theme (?theme=), each dialog drawn in that theme
// (the darker glass for dark); saves screenshots.
//
//   LAB_URL=http://192.168.1.10:5291/dialogs-lab.html SHOTS=/some/dir node src/components/dialogs/lab/check.mjs

import { mkdirSync } from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { chromium } from 'playwright'

const URL = process.env.LAB_URL ?? 'http://127.0.0.1:5291/dialogs-lab.html'
const SHOTS = process.env.SHOTS ?? './lab-shots'
mkdirSync(SHOTS, { recursive: true })

// The six passes (theme x width) run side by side, each in its own page; a
// pass's output is held and printed in order once it is done.
const pass = new AsyncLocalStorage()
const say = (...a) => (pass.getStore()?.lines.push(a.join(' ')) ?? console.log(...a))
const failures = []
const fail = (msg) => {
  failures.push(msg)
  say('  FAIL', msg)
}
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

const browser = await chromium.launch()

/** The theme of the pass this code runs in. */
const theme = () => pass.getStore().theme

async function newPage(width, height) {
  const ctx = await browser.newContext({ viewport: { width, height }, permissions: ['clipboard-read', 'clipboard-write'] })
  const page = await ctx.newPage()
  const errors = []
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`)
  })
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  const u = new globalThis.URL(URL)
  u.searchParams.set('theme', theme())
  await page.goto(u.href)
  await page.waitForFunction(() => document.querySelector('[data-testid=status]')?.textContent?.startsWith('connected'))
  return { page, errors, ctx }
}

async function labels(page) {
  return page.$$eval('[data-lab]', (els) => els.map((e) => e.getAttribute('data-lab')))
}

// The close glyph sits in the middle of its (taller on a phone) caption
// button; each tab's label in the middle of its tab and clear of its dotted
// focus ring (1px, 4px in: the type size fits inside it); the chosen tab's label rides 1px above the others,
// as on the desktop.
async function checkCentred(page, where) {
  const m = await page.evaluate(() => {
    const centre = (r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 })
    const content = (el) => {
      const range = document.createRange()
      range.selectNodeContents(el)
      return range.getBoundingClientRect()
    }
    const close = document.querySelector('[role=dialog] .v-cap--close')
    const glyph = close?.querySelector('svg')
    const cap = close && glyph ? { b: centre(close.getBoundingClientRect()), g: centre(glyph.getBoundingClientRect()) } : null
    const tabs = [...document.querySelectorAll('[role=dialog] .v-tab')].map((el) => {
      const b = el.getBoundingClientRect()
      const c = content(el)
      // The tab has no bottom border: its content box starts 1px down.
      return { name: el.textContent, selected: el.getAttribute('aria-selected') === 'true', h: b.height, fs: parseFloat(getComputedStyle(el).fontSize), dx: centre(c).x - centre(b).x, dy: centre(c).y - (b.top + 1 + (b.height - 1) / 2), cy: centre(c).y }
    })
    return { cap, tabs }
  })
  if (m.cap) {
    const dx = m.cap.g.x - m.cap.b.x
    const dy = m.cap.g.y - m.cap.b.y
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) fail(`${where}: close glyph off centre (dx ${dx.toFixed(1)}, dy ${dy.toFixed(1)})`)
  }
  for (const t of m.tabs) {
    if (Math.abs(t.dx) > 1 || Math.abs(t.dy) > 1) fail(`${where}: tab ${t.name} label off centre (dx ${t.dx.toFixed(1)}, dy ${t.dy.toFixed(1)})`)
    if (t.fs > t.h - 8) fail(`${where}: tab ${t.name} label (${t.fs}px type) does not fit inside its focus ring (${t.h}px tab)`)
  }
  const sel = m.tabs.find((t) => t.selected)
  for (const t of sel ? m.tabs.filter((x) => !x.selected) : []) {
    const lift = t.cy - sel.cy
    if (Math.abs(lift - 1) > 0.25) fail(`${where}: chosen tab label is ${lift.toFixed(1)}px above ${t.name}'s (1px wanted)`)
  }
}

async function checkDialog(page, label, width) {
  const opener = page.locator(`[data-lab="${label}"]`)
  await opener.click()
  const dlg = page.locator('[role=dialog]')
  await dlg.waitFor({ timeout: 3000 })
  // Let async loads settle (no "Loading…" left) and the entrance animation
  // finish, so the layout measured below is the final one.
  await page.waitForFunction(() => {
    const el = document.querySelector('[role=dialog]')
    if (!el) return false
    const loading = [...el.querySelectorAll('.dlg-hint, [placeholder]')].some((e) => /Loading/.test(e.textContent ?? '') || /Loading/.test(e.getAttribute('placeholder') ?? ''))
    const running = (el.closest('.v-glass') ?? el).getAnimations({ subtree: true }).some((a) => a.playState === 'running' && a.effect?.getComputedTiming().iterations !== Infinity)
    return !loading && !running
  }, null, { polling: 'raf', timeout: 5000 }).catch(() => fail(`${label} @${width} ${theme()}: still loading or animating after 5 s`))
  const where = `${label} @${width} ${theme()}`
  const drawn = await dlg.evaluate((el) => {
    const win = el.closest('.v-glass') ?? el.querySelector('.v-glass')
    return `${win?.querySelector('.v-glass__client')?.classList.contains('v-dark') ? 'dark' : 'light'}${win?.classList.contains('v-glass--dark') ? '+darkglass' : ''}`
  })
  if (drawn !== (theme() === 'dark' ? 'dark+darkglass' : 'light')) fail(`${where}: drawn ${drawn}`)

  const info = await dlg.evaluate((el) => {
    const t = document.getElementById(el.getAttribute('aria-labelledby') ?? '')
    const r = el.getBoundingClientRect()
    const body = el.querySelector('.modal-body')
    return {
      modal: el.getAttribute('aria-modal'),
      title: t?.textContent ?? '',
      focusInside: el.contains(document.activeElement),
      rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
      vw: window.innerWidth,
      vh: window.innerHeight,
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      bodyOverflow: body ? body.scrollWidth - body.clientWidth : 0,
      rootInert: document.getElementById('root')?.hasAttribute('inert'),
    }
  })
  if (info.modal !== 'true') fail(`${where}: aria-modal missing`)
  if (!info.title.trim()) fail(`${where}: no accessible title`)
  if (!info.focusInside) fail(`${where}: focus did not move into the dialog`)
  if (!info.rootInert) fail(`${where}: background not inert`)
  if (info.rect.left < 0 || info.rect.right > info.vw + 0.5 || info.rect.top < 0 || info.rect.bottom > info.vh + 0.5) fail(`${where}: dialog outside viewport ${JSON.stringify(info.rect)}`)
  if (info.docOverflow > 0) fail(`${where}: page overflows horizontally by ${info.docOverflow}px`)
  if (info.bodyOverflow > 1) fail(`${where}: dialog body overflows horizontally by ${info.bodyOverflow}px`)
  await checkCentred(page, where)

  // Server info links to the third-party notices, which Vite serves here as
  // every server does (web/build/notices.ts).
  if (label === 'Server info') {
    const notices = await dlg.evaluate(async (el) => {
      const a = [...el.querySelectorAll('a')].find((x) => /third-party notices/i.test(x.textContent ?? ''))
      if (!a) return { href: null }
      const r = await fetch(a.href)
      return { href: a.getAttribute('href'), status: r.status, head: (await r.text()).split('\n')[0] }
    })
    if (notices.href !== '/THIRD_PARTY_NOTICES.txt') fail(`${where}: no "Third-party notices" link to /THIRD_PARTY_NOTICES.txt (${notices.href})`)
    else if (notices.status !== 200 || !/^Third-party notices/.test(notices.head)) fail(`${where}: ${notices.href} answered ${notices.status}, "${notices.head}"`)
  }

  // Focus trap: Tab and Shift+Tab never leave the dialog. The page checks
  // where focus is after every press (on its keyup, so after the Tab's
  // default action), which saves a round trip per press; a press whose keyup
  // never reached the page (focus left it) counts as an escape too.
  for (const key of ['Tab', 'Shift+Tab']) {
    await dlg.evaluate((el) => {
      const t = { presses: 0, escaped: 0 }
      window.__labTrap = t
      window.__labTrapKeyup = (e) => {
        if (e.key !== 'Tab') return
        t.presses++
        if (!t.escaped && !el.contains(document.activeElement)) t.escaped = t.presses
      }
      window.addEventListener('keyup', window.__labTrapKeyup, true)
    })
    for (let i = 0; i < 30; i++) await page.keyboard.press(key)
    const t = await page.evaluate(() => {
      window.removeEventListener('keyup', window.__labTrapKeyup, true)
      return window.__labTrap
    })
    if (t.escaped) fail(`${where}: ${key} #${t.escaped} escaped the dialog`)
    else if (t.presses !== 30) fail(`${where}: ${key} escaped the page (${t.presses} of 30 presses seen)`)
  }

  await page.screenshot({ path: `${SHOTS}/${slug(label)}-${width}-${theme()}.png`, fullPage: false })

  // Escape closes, focus returns to the opener.
  await page.keyboard.press('Escape')
  try {
    await dlg.waitFor({ state: 'detached', timeout: 2000 })
  } catch {
    fail(`${where}: Escape did not close`)
    await page.locator('[role=dialog] .v-cap--close').click()
  }
  const back = await opener.evaluate((el) => el === document.activeElement)
  if (!back) fail(`${where}: focus did not return to the opener`)
}

async function checkContextMenu(page, width) {
  const where = `context menu @${width}`
  const btn = page.locator('[data-lab="Context menu"]')
  // Bring the opener into view first, and let that scroll's event fire: on a
  // short phone page it sits below the fold, and the scroll Playwright makes
  // before clicking would otherwise land after the menu opened and close it.
  await page.evaluate(() => window.scrollTo(0, 0))
  await btn.scrollIntoViewIfNeeded()
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
  const box = await btn.boundingBox()
  // Open near the bottom-right corner to exercise clamping.
  await btn.click({ position: { x: box.width - 10, y: box.height / 2 } })
  const menu = page.locator('[role=menu]')
  await menu.waitFor()
  // The menu focuses its first item after it mounts; on a loaded machine
  // (suites side by side in make gate) that can be a few frames later.
  await page.waitForFunction(() => document.activeElement?.closest('[role=menu]'), null, { timeout: 2000 }).catch(() => undefined)
  const r = await menu.evaluate((el) => {
    const b = el.getBoundingClientRect()
    return { l: b.left, r: b.right, t: b.top, b: b.bottom, vw: innerWidth, vh: innerHeight, focus: document.activeElement?.textContent }
  })
  if (r.l < 0 || r.r > r.vw || r.t < 0 || r.b > r.vh) fail(`${where}: outside viewport (${Math.round(r.l)}..${Math.round(r.r)} x ${Math.round(r.t)}..${Math.round(r.b)} in ${r.vw}x${r.vh})`)
  if (r.focus !== 'User info') fail(`${where}: first item not focused (${r.focus})`)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown') // skips the disabled item
  const f = await page.evaluate(() => document.activeElement?.textContent)
  if (f !== 'Kick…') fail(`${where}: arrow navigation landed on ${f}`)
  await page.keyboard.press('End')
  if ((await page.evaluate(() => document.activeElement?.textContent)) !== 'Ban…') fail(`${where}: End`)
  await page.keyboard.press('Escape')
  await menu.waitFor({ state: 'detached' })
  // Selecting an item opens its dialog.
  await btn.click()
  await menu.waitFor()
  await page.keyboard.press('Enter')
  await page.locator('[role=dialog]').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('[role=dialog]').waitFor({ state: 'detached' })
}

async function toastText(page, re, where) {
  try {
    await page.locator('.conv-toast', { hasText: re }).first().waitFor({ timeout: 3000 })
    // Seen; dismiss it and any other toast up, as a person would. On a phone
    // they sit over the next dialog's buttons, and the next click there would
    // wait out their timers (~5 s).
    for (let i = 0; i < 10 && (await page.locator('.conv-toast__close').count()); i++) {
      await page.locator('.conv-toast__close').first().click({ timeout: 2000 }).catch(() => undefined)
    }
  } catch {
    const seen = await page.$$eval('.conv-toast__text', (els) => els.map((e) => e.textContent))
    fail(`${where}: no toast matching ${re} (toasts: ${JSON.stringify(seen)})`)
    if (await page.locator('[role=dialog]').count()) await page.locator('[role=dialog] .v-cap--close').click()
  }
}

// Dismiss every toast with its × (the lab's sample toasts, among them a
// sample "Permission denied" error, must not leak into the flows).
async function dismissToasts(page) {
  // A toast may time out between the count and the click: then the click
  // finds nothing, which is just as good.
  for (let i = 0; i < 10 && (await page.locator('.conv-toast__close').count()); i++) {
    await page.locator('.conv-toast__close').first().click({ timeout: 2000 }).catch(() => {})
  }
}

// No error toast showing (a failed command would raise one).
async function noErrorToast(page, where) {
  const seen = await page.$$eval('.conv-toast.is-error .conv-toast__text', (els) => els.map((e) => e.textContent))
  if (seen.length) fail(`${where}: error toast showing: ${JSON.stringify(seen)}`)
}

// With toasts showing, an open dialog's footer buttons stay clickable: the
// point at each button's centre is the button, not a toast over it.
async function checkToastsClearOfFooter(page, width) {
  for (const label of (await labels(page)).filter((l) => l !== 'Context menu' && l !== 'Toasts')) {
    await page.click('[data-lab="Toasts"]')
    await page.locator('.conv-toast').first().waitFor()
    await page.click(`[data-lab="${label}"]`)
    const dlg = page.locator('[role=dialog]')
    await dlg.waitFor()
    await page.waitForTimeout(300) // the dialog's open animation
    const m = await dlg.evaluate((el) => {
      const footer = el.querySelector('.modal-footer')
      const f = footer.getBoundingClientRect()
      const buttons = [...footer.querySelectorAll('button')]
        .filter((b) => b.offsetParent !== null)
        .map((b) => {
          const r = b.getBoundingClientRect()
          const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          return { name: b.textContent.trim(), ok: !!at && b.contains(at), at: at ? `${at.tagName.toLowerCase()}.${[...at.classList].join('.')}` : 'nothing' }
        })
      // Nor does a toast overlap the command area itself (a touch near a
      // button's edge would land on the toast).
      const over = [...document.querySelectorAll('.conv-toast')]
        .map((t) => t.getBoundingClientRect())
        .filter((t) => t.top < f.bottom && t.bottom > f.top && t.left < f.right && t.right > f.left)
        .map((t) => Math.round(t.bottom - f.top))
      return { buttons, over }
    })
    for (const h of m.buttons.filter((x) => !x.ok)) fail(`toasts @${width} ${theme()}: ${label}'s ${h.name} button is covered by ${h.at}`)
    if (m.over.length) fail(`toasts @${width} ${theme()}: a toast overlaps ${label}'s footer by ${m.over.join(', ')}px`)
    if (label === 'Kick') await page.screenshot({ path: `${SHOTS}/toasts-over-dialog-${width}-${theme()}.png` })
    await page.keyboard.press('Escape')
    await dlg.waitFor({ state: 'detached' })
  }
}

async function flows(page) {
  // Create a channel.
  await page.click('[data-lab="Create channel"]')
  await page.fill('[role=dialog] input.dlg-input', 'Lab room')
  await page.click('[role=dialog] button:has-text("Create")')
  await toastText(page, /Created #Lab room/, 'create channel')

  // ACL: add an entry granting Enter to ~in and save.
  await page.click('[data-lab="ACL (Gaming)"]')
  await page.locator('[role=dialog] button:has-text("Add")').first().click()
  await page.check('[role=dialog] input[aria-label="Allow Enter"]')
  await page.screenshot({ path: `${SHOTS}/${theme()}-${page.viewportSize().width}-flow-acl-entry.png` })
  await page.click('[role=dialog] button:has-text("Save")')
  await toastText(page, /Saved the ACL/, 'acl save')
  await noErrorToast(page, 'acl save')

  // ACL groups: add a member by name (QueryUsers resolves Alice).
  await page.click('[data-lab="ACL (root)"]')
  await page.click('[role=tab]:has-text("Groups")')
  await page.fill('[role=dialog] input[placeholder="Name"]', 'Carol')
  await page.click('[role=dialog] button:has-text("Add member")')
  await page.locator('[role=dialog] li', { hasText: 'Carol' }).waitFor({ timeout: 3000 }).catch(() => fail('acl group: Carol not added'))
  await page.screenshot({ path: `${SHOTS}/${theme()}-${page.viewportSize().width}-flow-acl-groups.png` })
  await page.keyboard.press('Escape')

  // Ban list: add a ban by address, save.
  await page.click('[data-lab="Ban list"]')
  await page.click('[role=dialog] button:has-text("Add ban")')
  await page.fill('[role=dialog] input[placeholder="203.0.113.0/24"]', '198.51.100.0/24')
  await page.click('[role=dialog] button:has-text("Add to list")')
  await page.locator('[role=dialog] li', { hasText: '198.51.100.0/24' }).waitFor()
  await page.click('[role=dialog] button:has-text("Save")')
  await toastText(page, /Ban list saved/, 'ban list save')

  // Kick.
  await page.click('[data-lab="Kick"]')
  await page.fill('[role=dialog] textarea', 'testing')
  await page.click('[role=dialog] button.is-danger')
  await toastText(page, /Kicked Bob/, 'kick')

  // Voice targets: capture a key (modifiers are ignored: hotkeys match the
  // code) and save; the lab shows settings.voiceTargets. The stored people
  // are fingerprints, so Alice shows as ticked.
  await page.click('[data-lab="Voice targets"]')
  if (!(await page.locator('[role=dialog] .vt-people input:checked + span', { hasText: 'Alice' }).count())) fail('voice targets: Alice (by fingerprint) not ticked')
  await page.click('[role=dialog] .key-capture')
  await page.keyboard.press('Control+Shift+KeyY')
  await page.click('[role=dialog] button:has-text("Save")')
  await toastText(page, /Voice targets saved/, 'voice targets')
  const st = await page.textContent('[data-testid=targets]')
  if (!st.includes('"key":"KeyY"')) fail(`voice targets: binding not saved (${st})`)

  // Identity: register, then create a link code.
  await page.click('[data-lab="Identity"]')
  await page.click('[role=dialog] button:has-text("Register as")')
  await page.click('[role=dialog] button:has-text("Create link code")')
  await page.locator('.link-code-value').waitFor().catch(() => fail('identity: no link code'))
  await page.screenshot({ path: `${SHOTS}/${theme()}-${page.viewportSize().width}-flow-identity.png` })
  await page.keyboard.press('Escape')

  // Comment: save a short comment.
  await page.click('[data-lab="My comment"]')
  await page.fill('[role=dialog] textarea', '**Hello** from the lab')
  await page.click('[role=tab]:has-text("Preview")')
  if (!(await page.locator('[role=dialog] .md-preview strong', { hasText: 'Hello' }).count())) fail('comment: preview not rendered')
  await page.click('[role=dialog] button:has-text("Save")')
  await toastText(page, /Comment saved/, 'comment')

  // Avatar: pick a generated PNG, upload.
  await page.click('[data-lab="Avatar"]')
  const png = await page.evaluate(async () => {
    const c = document.createElement('canvas')
    c.width = 300
    c.height = 200
    const g = c.getContext('2d')
    g.fillStyle = '#5865f2'
    g.fillRect(0, 0, 300, 200)
    g.fillStyle = '#faa61a'
    g.fillRect(100, 50, 100, 100)
    const b = await new Promise((r) => c.toBlob(r, 'image/png'))
    return [...new Uint8Array(await b.arrayBuffer())]
  })
  await page.setInputFiles('#avatar-file', { name: 'a.png', mimeType: 'image/png', buffer: Buffer.from(png) })
  await page.locator('.avatar-crop-view').waitFor()
  await page.locator('.avatar-crop-view').focus()
  await page.keyboard.press('+')
  await page.keyboard.press('ArrowLeft')
  await page.screenshot({ path: `${SHOTS}/${theme()}-${page.viewportSize().width}-flow-avatar.png` })
  await page.click('[role=dialog] button:has-text("Upload")')
  await toastText(page, /Avatar updated/, 'avatar')

  // Limited permissions: controls disabled with a notice.
  await page.check('.lab-limit input')
  await page.waitForTimeout(100)
  await page.click('[data-lab="Ban list"]')
  await page.locator('[role=dialog] .dlg-notice', { hasText: 'Ban permission' }).waitFor().catch(() => fail('limited: ban list notice missing'))
  if (await page.locator('[role=dialog] button:has-text("Add ban")').count()) fail('limited: Add ban still offered')
  await page.screenshot({ path: `${SHOTS}/${theme()}-${page.viewportSize().width}-flow-limited-banlist.png` })
  await page.keyboard.press('Escape')
  await page.click('[data-lab="ACL (Gaming)"]')
  await page.locator('[role=dialog] .dlg-notice', { hasText: 'read only' }).waitFor().catch(() => fail('limited: ACL read-only notice missing'))
  await page.keyboard.press('Escape')
  await page.uncheck('.lab-limit input')
}

const passes = [
  ['light', 1280, 800],
  ['light', 400, 760],
  ['light', 320, 640],
  ['dark', 1280, 800],
  ['dark', 400, 760],
  ['dark', 320, 640],
].map(([t, width, height]) =>
  pass.run({ theme: t, lines: [] }, async () => {
    const { lines } = pass.getStore()
    say(`viewport ${width}x${height}, ${theme()}`)
    try {
      const { page, errors, ctx } = await newPage(width, height)
      for (const label of await labels(page)) {
        if (label === 'Context menu' || label === 'Toasts') continue
        await checkDialog(page, label, width)
      }
      await checkContextMenu(page, width)
      await page.click('[data-lab="Toasts"]')
      await page.locator('.conv-toast').first().waitFor()
      await page.screenshot({ path: `${SHOTS}/toasts-${width}-${theme()}.png` })
      if (width === 320 || width === 400) await checkToastsClearOfFooter(page, width)
      if (width === 1280 || width === 400) {
        await dismissToasts(page)
        await flows(page)
      }
      if (errors.length) fail(`console @${width}: ${errors.join(' | ')}`)
      await ctx.close()
    } catch (err) {
      fail(`@${width} ${theme()}: ${err.stack ?? err}`)
    }
    return lines
  }),
)
for (const lines of await Promise.all(passes)) for (const l of lines) console.log(l)

await browser.close()
if (failures.length) {
  console.log(`\n${failures.length} failure(s)`)
  process.exit(1)
}
console.log('\nall dialog checks passed')
