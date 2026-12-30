/**
 * The admin Server status window against a real server.
 *
 *   1. A joins with the admin bootstrap token: the command bar has a
 *      "Server status" button right of Settings.
 *   2. B (a guest) joins: no such button.
 *   3. A opens the window: it goes live with the server's real numbers
 *      (backend, uptime, users, QUIC sessions, CPU, memory, concurrency),
 *      and they move between polls (uptime, traffic totals).
 *   4. The Network tab lists both sessions by name; Problems renders.
 *   5. Escape closes it.
 *
 * Usage: E2E_TARGET=server-status-e2e.mjs web/integration/run.sh   (make e2e-server-status)
 */
import { Harness, parseArgs, RUN, sleep } from './harness.mjs'

const args = parseArgs()
const TOKEN = process.env.E2E_ADMIN_TOKEN ?? ''
const BACKEND = process.env.E2E_BACKEND

async function main() {
  const h = new Harness({ ...args, voices: [] })
  try {
    await run(h)
  } catch (error) {
    await h.cleanup()
    throw error
  }
}

async function run(h) {
  await h.requireServer()
  if (!TOKEN) {
    console.error('SKIP: no E2E_ADMIN_TOKEN; run server-status-e2e through web/integration/run.sh (it reads the token from the server log)')
    process.exit(2)
  }
  console.log(`server status test against ${h.url}`)

  const adminName = `admin${RUN}`
  const guestName = `guest${RUN}`
  const a = await h.join({ name: adminName, adminToken: TOKEN })
  const b = await h.join({ name: guestName })
  const button = (p) => p.page.locator('[data-server-status-button]')

  console.log('\n  the button')
  const shown = await button(a)
    .first()
    .waitFor({ state: 'visible', timeout: 15000 })
    .then(() => true)
    .catch(() => false)
  h.check('the admin has a Server status button', shown)
  if (shown) {
    const pos = await a.page.evaluate(() => {
      const gear = document.querySelector('.conv-cmdbar button[aria-label="Settings"]')
      const st = document.querySelector('.conv-cmdbar [data-server-status-button]')
      return gear && st ? { gear: gear.getBoundingClientRect().right, st: st.getBoundingClientRect().left } : null
    })
    h.check('…right of Settings', pos !== null && pos.st >= pos.gear - 1, JSON.stringify(pos))
  }
  // Give the guest's root permissions time to arrive, then look.
  await sleep(1500)
  h.check('the guest has no Server status button', (await button(b).count()) === 0, `${await button(b).count()} buttons`)

  console.log('\n  the window')
  await button(a).first().click()
  const root = a.page.locator('[data-server-status]')
  const live = await a.page
    .waitForSelector('[data-server-status][data-status-state=live]', { timeout: 10000 })
    .then(() => true)
    .catch(() => false)
  h.check('it opens and goes live', live, (await root.getAttribute('data-status-state').catch(() => null)) ?? 'no window')

  const raw = (name) => a.page.locator(`[data-status-value="${name}"]`).first().getAttribute('data-raw').catch(() => null)
  const num = async (name) => Number(await raw(name))
  const text = async (name) => ((await a.page.locator(`[data-status-value="${name}"]`).first().textContent().catch(() => '')) ?? '').trim()

  const users = await text('users')
  h.check('Overview: 2 users online', /^2\b/.test(users), users)
  const version = await text('version')
  h.check('Overview: the server version', version.length > 0, version)
  const info = await (await fetch(new URL('api/v1/info', h.url))).json()
  const backend = BACKEND ?? info.backend
  const label = backend === 'go' ? 'Go' : 'Rust'
  h.check('HTTP info reports the binary backend', (backend === 'go' || backend === 'rust') && info.backend === backend, info.backend)
  await a.page.locator(`[data-status-value="backend"][data-raw="${backend}"]`).waitFor({ timeout: 5000 })
  h.check('Overview: backend label', (await text('backend')) === label, await text('backend'))
  h.check('Overview: 2 QUIC sessions', (await num('sessions-quic')) === 2, String(await raw('sessions-quic')))
  const up1 = await num('uptime')
  h.check('Overview: an uptime', Number.isFinite(up1) && up1 >= 0, String(up1))

  const heap = await num('heap')
  h.check('Performance: live heap bytes', heap > 1 << 20, String(heap))
  const concurrency = await num(backend === 'go' ? 'goroutines' : 'threads')
  const queue = await text('actor-queue')
  const gc = await a.page.locator('[data-status-value="gc-cycles"]').count()
  if (backend === 'go') {
    h.check('Performance: Go reports goroutines and garbage collection', concurrency > 10 && gc === 1, String(concurrency))
    h.check('Performance: Go reports a bounded actor queue', /^\d+\s*\/\s*[1-9]/.test(queue), queue)
  } else {
    h.check('Performance: Rust reports threads and has no GC metric', concurrency >= 5 && gc === 0, String(concurrency))
    h.check('Performance: Rust has no actor queue', queue === 'Not used' && await raw('actor-queue') === null, queue)
  }
  h.check('Performance: a CPU sparkline', (await a.page.locator('[data-sparkline=cpu]').count()) === 1)

  await a.page.click('[data-status-tab=network]')
  await a.page.waitForSelector('[data-status-panel=network]', { timeout: 5000 })
  const rows = a.page.locator('[data-status-table=sessions] [data-session-row]')
  await rows.filter({ hasText: guestName }).waitFor({ timeout: 5000 })
  const names = (await rows.allInnerTexts()).join(' ')
  h.check('Network: both sessions listed by name', names.includes(adminName) && names.includes(guestName), names.slice(0, 160))
  // Live: the control stream carries the polls themselves, so control out is
  // counted. The value is the rate of the server's last 1 s sample, and with
  // a poll every 1.5 s only every other poll's sample holds the previous
  // reply: a single reading of 0 is honest. So watch the polls (at least
  // 3.5 s, for the uptime check below; at most 15 s) until one shows it.
  await a.page.waitForFunction(() =>
    Number(document.querySelector('[data-status-value="control-out"]')?.getAttribute('data-raw')) > 0,
    null, { timeout: 15000 })
  await a.page.click('[data-status-tab=overview]')
  await a.page.waitForFunction((before) =>
    Number(document.querySelector('[data-status-value="uptime"]')?.getAttribute('data-raw')) > before,
    up1, { timeout: 5000 })
  const up2 = await num('uptime')
  h.check('live: uptime advances between polls', up2 > up1, `${up1} -> ${up2}`)
  h.check('live: control traffic is counted', true)

  await b.close()
  await a.page.locator('[data-status-value="users"][data-raw="1"]').waitFor({ timeout: 5000 })
  h.check('live: the QUIC count follows the roster on disconnect', (await num('sessions-quic')) === 1)

  await a.page.click('[data-status-tab=problems]')
  const probs = await a.page
    .waitForSelector('[data-status-panel=problems]', { timeout: 5000 })
    .then(() => true)
    .catch(() => false)
  h.check('Problems tab renders', probs)

  await a.page.keyboard.press('Escape')
  const closed = await root
    .waitFor({ state: 'detached', timeout: 5000 })
    .then(() => true)
    .catch(() => false)
  h.check('Escape closes it', closed)

  await a.page.locator('.conv-cmdbar button[aria-label="Settings"]').click()
  await a.page.locator('ul[aria-labelledby="set-admin-head"]').getByRole('button', { name: 'Overview', exact: true }).click()
  await a.page.locator(`[data-admin-backend="${backend}"]`).waitFor({ timeout: 5000 })
  h.check('Administration: backend label', await a.page.locator('[data-admin-backend]').textContent() === label)
  h.check('Administration: the online roster now has one member', await a.page.getByRole('table', { name: 'Online now' }).locator('tbody tr').count() === 1)

  await malformedQueue(h, info)

  const errs = h.pageErrors(/WebTransport|connection|closed|session/i)
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('no unexpected browser errors', errs.length === 0, `${errs.length} errors`)
  await h.finish('an admin sees live server status; a guest has no button.')
}

async function malformedQueue(h, info) {
  const fixture = await h.join({
    name: `queue${RUN}`,
    query: '?fake=1',
    beforeGoto: (page) => page.route('**/api/v1/info', (route) => route.fulfill({ json: { ...info, backend: 'go' } })),
  })
  const page = fixture.page
  await page.evaluate(() => {
    const fake = window.__mumbleNeoFake
    const send = fake.send.bind(fake)
    window.__testQueue = [3, 10]
    fake.send = async (cmd) => {
      const result = await send(cmd)
      if (cmd.type !== 'serverStatusGet' || !result.ok) return result
      const [actorQueue, actorQueueCap] = window.__testQueue
      return { ...result, value: { ...result.value, load: { ...result.value.load, actorQueue, actorQueueCap } } }
    }
  })
  await page.locator('[data-server-status-button]').click()
  await page.locator('[data-status-value="actor-queue"][data-raw="3"]').waitFor({ timeout: 5000 })
  await page.evaluate(() => { window.__testQueue = [11, 10] })
  const queue = page.locator('[data-status-value="actor-queue"]')
  await page.waitForFunction(() => document.querySelector('[data-status-value="actor-queue"]')?.textContent === 'Unavailable')
  h.check('An over-capacity queue sample shows no number or meter',
    await queue.getAttribute('data-raw') === null && await page.locator('[data-meter="actor"]').count() === 0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
