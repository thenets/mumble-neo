/**
 * The admin Server status window against a real server.
 *
 *   1. A joins with the admin bootstrap token: the command bar has a
 *      "Server status" button right of Settings.
 *   2. B (a guest) joins: no such button.
 *   3. A opens the window: it goes live with the server's real numbers
 *      (uptime, version, 2 users, QUIC sessions, CPU, heap, goroutines),
 *      and they move between polls (uptime, traffic totals).
 *   4. The Network tab lists both sessions by name; Problems renders.
 *   5. Escape closes it.
 *
 * Usage: E2E_TARGET=server-status-e2e.mjs web/integration/run.sh   (make e2e-server-status)
 */
import { Harness, parseArgs, RUN, sleep } from './harness.mjs'

const args = parseArgs()
const TOKEN = process.env.E2E_ADMIN_TOKEN ?? ''

async function main() {
  const h = new Harness({ ...args, voices: [] })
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
  h.check('Overview: 2 QUIC sessions', (await num('sessions-quic')) === 2, String(await raw('sessions-quic')))
  const up1 = await num('uptime')
  h.check('Overview: an uptime', Number.isFinite(up1) && up1 >= 0, String(up1))

  const heap = await num('heap')
  const gor = await num('goroutines')
  h.check('Performance: Go heap', heap > 1 << 20, String(heap))
  // The Go server reports goroutines (well over 10 with two sessions). The Rust
  // server has no goroutines: the same field counts its threads, and it has no
  // state actor, so the actor queue reads "0 / 0" there (docs/rust-port/server.md,
  // the monitor). Its threads are fixed, not per session: the main thread, two
  // QUIC and two HTTPS workers at least.
  const actorCap = Number((await text('actor-queue')).split('/')[1]?.replace(/\D/g, '') ?? NaN)
  if (actorCap > 0) h.check('Performance: goroutines', gor > 10, String(gor))
  else h.check('Performance: goroutines (threads on a server with no state actor)', actorCap === 0 && gor >= 5, `${gor} threads, actor queue cap ${actorCap}`)
  h.check('Performance: a CPU sparkline', (await a.page.locator('[data-sparkline=cpu]').count()) === 1)

  await a.page.click('[data-status-tab=network]')
  await a.page.waitForSelector('[data-status-panel=network]', { timeout: 5000 })
  const rows = a.page.locator('[data-status-table=sessions] [data-session-row]')
  await sleep(2500)
  const names = (await rows.allInnerTexts()).join(' ')
  h.check('Network: both sessions listed by name', names.includes(adminName) && names.includes(guestName), names.slice(0, 160))
  // Live: the control stream carries the polls themselves, so control out is
  // counted. The value is the rate of the server's last 1 s sample, and with
  // a poll every 1.5 s only every other poll's sample holds the previous
  // reply: a single reading of 0 is honest. So watch the polls (at least
  // 3.5 s, for the uptime check below; at most 15 s) until one shows it.
  const ctl = []
  const t0 = Date.now()
  for (;;) {
    const v = await num('control-out')
    if (ctl[ctl.length - 1] !== v) ctl.push(v)
    const waited = Date.now() - t0
    if ((ctl.some((n) => n > 0) && waited >= 3500) || waited >= 15000) break
    await sleep(250)
  }
  await a.page.click('[data-status-tab=overview]')
  const up2 = await num('uptime')
  h.check('live: uptime advances between polls', up2 > up1, `${up1} -> ${up2}`)
  h.check('live: traffic is counted', ctl.some((n) => n > 0), `control out ${ctl.join(' -> ')}`)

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

  const errs = h.pageErrors(/WebTransport|connection|closed|session/i)
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('no unexpected browser errors', errs.length === 0, `${errs.length} errors`)
  await h.finish('an admin sees live server status; a guest has no button.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
