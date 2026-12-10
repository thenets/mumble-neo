/**
 * Settings > Administration, end to end against a real server.
 *
 *   1. B (a guest) opens Settings: no Administration group, no Admin item in
 *      the command bar. B registers itself (Identity dialog).
 *   2. A joins with the admin bootstrap token: A's Settings has the
 *      Administration group (and the command bar no Admin item); its
 *      Overview opens.
 *   3. Channels: A creates a channel, renames it and moves it up.
 *   4. Groups & permissions: a tick marks the channel's rules unsaved; Revert
 *      drops it.
 *   5. Registered users: A makes B an admin (B's Settings gains the
 *      Administration group, live) and back (B, left on an admin section,
 *      falls back to Profile).
 *   6. Bans: A adds a ban by address and removes it.
 *   7. Server settings: an edit is tracked and reverted; client and
 *      server validation show under the field; Apply of a new server name
 *      and max users reaches B live, and the form follows the broadcast.
 *      The registered accounts limit, lowered to 1, makes C's registration
 *      fail with a clear toast; lifted (0), C registers.
 *
 * On Overview, A saves a welcome message (B gets it in the chat), and one
 * the server refuses as too long shows its error.
 *
 * With E2E_SHOTS=<dir>, screenshots of every section (and the non-admin nav)
 * land there.
 *
 * Usage: E2E_TARGET=admin-settings-e2e.mjs web/integration/run.sh   (make e2e-admin-settings)
 */
import { mkdirSync } from 'node:fs'
import { Harness, parseArgs, RUN, sleep } from './harness.mjs'

const args = parseArgs()
const TOKEN = process.env.E2E_ADMIN_TOKEN ?? ''
const SHOTS = process.env.E2E_SHOTS ?? ''
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

/** Poll `fn` until it returns truthy (or `within` ms pass); resolves the last value. */
async function until(fn, within = 10000, every = 200) {
  const end = Date.now() + within
  let v
  while (Date.now() < end) {
    v = await fn().catch(() => undefined)
    if (v) return v
    await sleep(every)
  }
  return v
}

async function main() {
  const h = new Harness({ ...args, voices: [] })
  await h.requireServer()
  if (!TOKEN) {
    console.error('SKIP: no E2E_ADMIN_TOKEN; run admin-settings-e2e through web/integration/run.sh (it reads the token from the server log)')
    process.exit(2)
  }
  console.log(`admin settings test against ${h.url}`)

  const shot = async (p, name) => {
    if (!SHOTS) return
    await sleep(400)
    // Toasts from earlier steps would cover the section.
    await p.page.evaluate(() => document.querySelectorAll('[data-toast]').forEach((t) => (t.style.visibility = 'hidden'))).catch(() => undefined)
    await p.page.screenshot({ path: `${SHOTS}/${name}.png` }).catch((e) => console.log(`   ! screenshot ${name}: ${e.message}`))
  }
  const nav = (p, label) => p.page.locator('.set-nav', { hasText: label }).first()
  const adminHead = (p) => p.page.locator('.set-pane__head--group')
  const openSettings = async (p) => {
    await p.page.click('[aria-label="Settings"]')
    await p.page.waitForSelector('.set-layout', { timeout: 10000 })
  }
  const closeSettings = async (p) => {
    await p.page.locator('.set-footer button', { hasText: /^(Done|Close)$/ }).click()
    await p.page.waitForSelector('.workspace', { timeout: 10000 })
  }
  const title = (p) => p.page.locator('.set-page__title').innerText().catch(() => '')
  const go = async (p, label) => {
    await nav(p, label).click()
    await p.page.waitForFunction((l) => document.querySelector('.set-nav[aria-current=page]')?.textContent?.trim() === l, label, { timeout: 5000 })
  }

  // 1.
  console.log('\n  a guest sees no administration')
  const bName = `guest${RUN}`
  const b = await h.join({ name: bName })
  await sleep(1500)
  h.check('B has no Admin item in the command bar', (await b.page.locator('[data-admin-cmd]').count()) === 0)
  await openSettings(b)
  await sleep(800)
  h.check('B’s settings have no Administration group', (await adminHead(b).count()) === 0 && (await nav(b, 'Overview').count()) === 0)
  await shot(b, 'settings-nav-non-admin')
  await closeSettings(b)
  const registered = await (async () => {
    await b.page.click('button[title="Server"]')
    await b.page.getByRole('menuitem', { name: /Identity and linked browsers/ }).click()
    const reg = b.page.getByRole('button', { name: new RegExp(`Register as ${bName}`) })
    await reg.click({ timeout: 10000 })
    const me = await until(() => b.page.evaluate((n) => window.mumbleNeo?.getUsers().find((u) => u.name === n)?.userId, bName))
    await b.page.keyboard.press('Escape')
    return me !== undefined
  })().catch(async (e) => {
    console.log(`   ! ${e.message.split('\n')[0]}`)
    await shot(b, 'failed-register')
    return false
  })
  h.check('B registers itself', registered)

  // 2.
  console.log('\n  the admin opens Administration from Settings')
  const aName = `admin${RUN}`
  const a = await h.join({ name: aName, adminToken: TOKEN })
  await openSettings(a)
  const overview = a.page.locator('.set-pane__head--group + .set-pane__list .set-nav', { hasText: 'Overview' })
  h.check("A's Settings has the Administration group", await overview.waitFor({ timeout: 10000 }).then(() => true, () => false))
  h.check('the command bar has no Admin item, admin or not', (await a.page.locator('[data-admin-cmd]').count()) === 0)
  await overview.click()
  const current = (await a.page.locator('.set-nav[aria-current=page]').innerText().catch(() => '')).trim()
  h.check('…whose Overview opens', current === 'Overview' && /at a glance$/.test(await title(a)), `${current} / ${await title(a)}`)
  h.check('the Administration group lists six sections', (await a.page.locator('.set-pane__head--group + .set-pane__list .set-nav').count()) === 6)
  const online = await until(async () => ((await a.page.locator('.adm-tile__n').first().innerText()).trim() === '2' ? '2' : ''), 10000)
  h.check('Overview counts the two people online', online === '2', online)
  const people = await until(async () => {
    const t = await a.page.locator('table[aria-label="Online now"] tbody').innerText()
    return t.includes(aName) && t.includes(bName) && /\d+ ms/.test(t) ? t : ''
  }, 15000)
  h.check('Online now lists both, with a ping from their stats', !!people, JSON.stringify((people ?? '').slice(0, 120)))
  h.check('…and how each is connected', /WebTransport|WebSocket/.test(people ?? ''), JSON.stringify((people ?? '').slice(0, 120)))
  await shot(a, 'admin-overview')
  await a.page.locator('.adm-card button', { hasText: 'Edit…' }).click()
  const save = a.page.locator('.adm-card button', { hasText: 'Save' })
  const welcomeText = a.page.locator('#adm-welcome-text')
  // The server's limit is max_comment_length bytes (5000 by default).
  await welcomeText.fill('x'.repeat(6000))
  await save.click()
  const refused = await a.page.locator('#adm-welcome-err').waitFor({ timeout: 10000 }).then(() => a.page.locator('#adm-welcome-err').innerText(), () => '')
  h.check('a welcome message the server refuses shows its error', /welcome_text/.test(refused), JSON.stringify(refused))
  const welcome = `Welcome, from the e2e test ${RUN}`
  await welcomeText.fill(welcome)
  await shot(a, 'admin-overview-welcome-editor')
  await save.click()
  const shown = await until(async () => (await a.page.locator('.adm-card .adm-welcome').innerText()).includes(welcome), 10000)
  h.check('A saves the welcome message, and Overview shows it', !!shown)
  const arrived = await until(async () => (await b.page.locator('body').innerText()).includes(welcome), 10000)
  h.check('…and it arrives at B', !!arrived)

  // 3.
  console.log('\n  Channels: create, rename, move')
  await go(a, 'Channels')
  const chName = `Made ${RUN}`
  const row = (name) => a.page.locator('.adm-trow', { has: a.page.locator('.adm-trow__name', { hasText: name }) })
  await a.page.locator('.adm-tbtn', { hasText: 'New channel' }).click()
  await a.page.locator('#ch-name').fill(chName)
  await a.page.locator('.adm-applybar button', { hasText: 'Create' }).click()
  const created = await row(chName).waitFor({ timeout: 10000 }).then(() => true, () => false)
  h.check('A creates a channel from the Channels section', created)
  const selected = created && (await row(chName).getAttribute('aria-selected')) === 'true'
  h.check('…and it is selected, ready to edit', selected)
  if (created) {
    if (!selected) await row(chName).click()
    const renamed = `Renamed ${RUN}`
    await a.page.locator('#ch-name').fill(renamed)
    h.check('an edit shows as unsaved', (await a.page.locator('.adm-applybar', { hasText: 'Unsaved changes' }).count()) === 1)
    await a.page.locator('.adm-applybar button', { hasText: 'Apply' }).click()
    h.check('A renames it with Apply', await row(renamed).waitFor({ timeout: 10000 }).then(() => true, () => false))
    // A second channel to move above it.
    const second = `Second ${RUN}`
    await a.page.locator('.adm-tbtn', { hasText: 'New channel' }).click()
    await a.page.locator('#ch-name').fill(second)
    await a.page.locator('#ch-name').press('Enter')
    h.check('Enter in the name field creates it too', await row(second).waitFor({ timeout: 10000 }).then(() => true, () => false))
    const ids = () => a.page.locator('.adm-trow[aria-level="2"]').evaluateAll((els) => els.map((e) => e.dataset.channelId))
    const id = await row(second).getAttribute('data-channel-id')
    await until(async () => (await row(second).getAttribute('aria-selected')) === 'true')
    const before = (await ids()).indexOf(id)
    await a.page.getByRole('button', { name: 'Move up' }).click()
    // until() stops on a truthy value, and the new index is often 0: wrap it.
    const moved = await until(async () => {
      const i = (await ids()).indexOf(id)
      return i === before - 1 ? { i } : null
    })
    const after = moved?.i ?? (await ids()).indexOf(id)
    h.check('Move up moves it one place up', before > 0 && after === before - 1, `${before} -> ${after}`)
    // Drag it onto the renamed channel: nested under it.
    const box = await row(renamed).boundingBox()
    await row(second).dragTo(row(renamed), { targetPosition: { x: 60, y: box.height / 2 } })
    h.check('dragging a channel onto another nests it', !!(await until(async () => (await row(second).getAttribute('aria-level')) === '3', 10000)))
    // From the keyboard: Move into… Root takes it back out.
    await row(second).click()
    await a.page.getByRole('button', { name: 'Move into…' }).click()
    await a.page.locator('[role=menu][aria-label="Move into"] [role=menuitem]').first().click()
    h.check('…and Move into… moves it back under Root', !!(await until(async () => (await row(second).getAttribute('aria-level')) === '2', 10000)))
    await shot(a, 'admin-channels')
  }

  // 4.
  console.log('\n  Groups & permissions: edit and revert')
  await go(a, 'Groups & permissions')
  const allowSpeak = a.page.locator('input[aria-label="Allow Speak"]')
  const loaded = await allowSpeak.waitFor({ timeout: 10000 }).then(() => true, () => false)
  h.check('the permission table shows for the selected group', loaded)
  if (loaded) {
    const was = await allowSpeak.isChecked()
    await allowSpeak.click()
    h.check('a tick is an unsaved change', (await a.page.locator('.adm-applybar', { hasText: 'Unsaved changes' }).count()) === 1)
    await shot(a, 'admin-groups')
    await a.page.locator('.adm-applybar button', { hasText: 'Revert' }).click()
    h.check('Revert drops it', (await allowSpeak.isChecked()) === was && (await a.page.locator('.adm-applybar', { hasText: 'Unsaved changes' }).count()) === 0)
  }

  // 5.
  console.log('\n  Registered users: make B admin and back')
  await go(a, 'Registered users')
  const box = a.page.getByRole('checkbox', { name: `${bName} is an admin` })
  const listed = registered && (await box.waitFor({ timeout: 10000 }).then(() => true, () => false))
  h.check('B is in the registered users list', listed)
  if (listed) {
    await until(() => box.isEnabled(), 10000)
    h.check('B is not an admin yet', !(await box.isChecked()))
    await box.click()
    h.check('A makes B an admin', !!(await until(() => box.isChecked(), 10000)))
    await shot(a, 'admin-users')
    await openSettings(b)
    const bAdmin = await until(async () => (await adminHead(b).count()) === 1, 10000)
    h.check('B’s settings gain the Administration group', !!bAdmin)
    if (bAdmin) await go(b, 'Bans')
    await box.click()
    h.check('A removes B’s admin rights', !!(await until(async () => !(await box.isChecked()), 10000)))
    const fell = await until(async () => (await adminHead(b).count()) === 0 && (await b.page.locator('#section-profile').count()) === 1, 10000)
    h.check('B loses the group, and its open admin section falls back to Profile', !!fell)
    await closeSettings(b).catch(() => undefined)
  }

  // 6.
  console.log('\n  Bans: add and remove')
  await go(a, 'Bans')
  const range = '203.0.113.0/24'
  await a.page.locator('.adm-tbtn', { hasText: 'Add ban…' }).click()
  await a.page.locator('#bn-who').fill(range)
  await a.page.locator('#bn-reason').fill(`e2e ${RUN}`)
  await a.page.locator('.adm-panel button[type=submit]', { hasText: 'Ban' }).click()
  const banRow = a.page.locator('table[aria-label="Bans"] tbody tr', { hasText: range })
  const banned = await banRow.waitFor({ timeout: 10000 }).then(() => true, () => false)
  h.check('A adds a ban by address', banned)
  if (banned) {
    const by = await banRow.locator('td').nth(3).innerText()
    h.check('…credited to A in Banned by', by === aName, by)
    await shot(a, 'admin-bans')
    await banRow.click()
    await a.page.locator('.adm-tbtn', { hasText: 'Remove' }).click()
    h.check('A removes it', await banRow.waitFor({ state: 'detached', timeout: 10000 }).then(() => true, () => false))
  }

  // 7.
  console.log('\n  Server settings: edit, revert')
  await go(a, 'Server settings')
  const max = a.page.locator('#ss-max')
  const was = await max.inputValue()
  await max.fill(String(Number(was) + 1))
  const revert = a.page.locator('.set-footer button', { hasText: 'Revert' })
  const apply = a.page.locator('.set-footer button', { hasText: 'Apply' })
  h.check('an edit enables Revert and Apply', (await revert.isEnabled()) && (await apply.isEnabled()))
  await max.fill('0')
  h.check('an invalid value says why, and Apply is off', (await a.page.locator('#ss-max-err').count()) === 1 && (await apply.isDisabled()))
  await revert.click()
  h.check('Revert puts the live value back', (await max.inputValue()) === was, `${await max.inputValue()} vs ${was}`)

  const newName = `Neo ${RUN}`
  const newMax = String(Number(was) + 1)
  await a.page.locator('#ss-name').fill(newName)
  await max.fill(newMax)
  await apply.click()
  const applied = await until(async () => (await revert.isDisabled()) && (await apply.isDisabled()), 10000)
  h.check('Apply saves, and the form follows the broadcast (nothing left dirty)', !!applied)
  h.check('…showing the new values', (await a.page.locator('#ss-name').inputValue()) === newName && (await max.inputValue()) === newMax)
  h.check('the page names the new server', !!(await until(async () => (await a.page.locator('.set-page__sub').innerText()).includes(newName), 5000)))
  const bSees = await until(async () => (await b.page.locator('body').innerText()).includes(newName), 10000)
  h.check('B, not an admin, gets the new server name live', !!bSees)
  await shot(a, 'admin-server-settings')
  await shot(b, 'non-admin-after-apply')

  console.log('\n  Server settings: the registered accounts limit')
  const reg = a.page.locator('#ss-reg')
  const wasReg = await reg.inputValue().catch(() => '')
  h.check('the form shows the registered accounts limit (default 1000)', wasReg === '1000', wasReg)
  await reg.fill('1') // A and B are registered already: nobody else may register
  await apply.click()
  h.check('Apply saves the lower limit', !!(await until(async () => (await apply.isDisabled()) && (await reg.inputValue()) === '1', 10000)))
  const cName = `late${RUN}`
  const c = await h.join({ name: cName })
  await sleep(1000)
  const tryRegister = async (p, name) => {
    await p.page.click('button[title="Server"]')
    await p.page.getByRole('menuitem', { name: /Identity and linked browsers/ }).click()
    await p.page.getByRole('button', { name: new RegExp(`Register as ${name}`) }).click({ timeout: 10000 })
  }
  const userIdOf = (p, name) => p.page.evaluate((n) => window.mumbleNeo?.getUsers().find((u) => u.name === n)?.userId, name)
  await tryRegister(c, cName).catch((e) => console.log(`   ! ${e.message.split('\n')[0]}`))
  const refusal = await until(async () => {
    const t = (await c.page.locator('[data-toast]').allInnerTexts()).join(' ')
    return /limit of registered accounts/.test(t) ? t : ''
  }, 10000)
  h.check('at the limit, registering is refused with a clear message', !!refusal, refusal || 'no toast')
  h.check('…and C stays a guest', !(await userIdOf(c, cName)))
  await shot(c, 'registration-limit')
  await c.page.keyboard.press('Escape')
  await reg.fill('0') // no limit
  await apply.click()
  h.check('A lifts the limit', !!(await until(async () => (await apply.isDisabled()) && (await reg.inputValue()) === '0', 10000)))
  await tryRegister(c, cName).catch((e) => console.log(`   ! ${e.message.split('\n')[0]}`))
  h.check('then C registers', !!(await until(() => userIdOf(c, cName))))
  await c.page.keyboard.press('Escape')
  await reg.fill(wasReg || '1000')
  await apply.click()
  await until(async () => apply.isDisabled(), 10000)

  // 8.
  console.log('\n  a narrow window: the Section dropdown')
  await a.page.setViewportSize({ width: 680, height: 900 })
  await a.page.locator('#set-section').click()
  const list = await a.page.locator('#set-section').getAttribute('aria-controls')
  const options = (await a.page.locator(`[id="${list}"] [role=option]`).allInnerTexts().catch(() => [])).map((t) => t.replace(/\s+/g, ' ').trim())
  h.check('the Section dropdown lists the Administration sections too', options.some((o) => o.startsWith('Bans')) && options.some((o) => o.startsWith('Profile')), options.join(' | '))
  await a.page.keyboard.press('Escape')
  await shot(a, 'admin-narrow-server-settings')

  const errs = h.pageErrors(/WebTransport|connection|closed|session/i)
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('no unexpected browser errors', errs.length === 0, `${errs.length} errors`)
  await h.finish('Settings > Administration: shown to admins only, and every section does its job.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
