/**
 * The join form: usable, honest about refusals, and usable again after one.
 *
 *   1. Connect is disabled with no name and enabled once one is typed.
 *   2. ?address= prefills the address field.
 *   3. A join nothing answers (127.0.0.1:1) shows why (.join-error under the
 *      address) and gives the form back, Connect enabled, to correct and retry.
 *   4. A name somebody else is using is refused under the name field. The
 *      one advanced field sends a link code as one (an unknown code is
 *      refused under it), and Cancel with nothing in progress resets the form.
 *   5. With run.sh's server control: the server is restarted behind a
 *      password; a wrong password is refused under the password field, the
 *      form works again, and the right password gets in.
 *   6. Joining again on load: after a join, a reload joins by itself
 *      ("Connecting to <server> as <name>…", the form never shown); Cancel
 *      while it is under way gives the filled-in form back, and so does
 *      Disconnect, and the next reload stays there until a join by hand; the
 *      same on a phone-sized page.
 *   7. With the server control, behind a password: a browser that last
 *      joined without one tries once and the form asks for it; one that
 *      joined with a password it did not remember is asked without a try;
 *      once remembered, a reload joins by itself.
 *   8. On a short phone (360x640) the form scrolls only as far as its last
 *      line, and Encryption details, opened from the bottom of that scroll,
 *      fills the bottom of the screen: nothing above or below it is cut off
 *      or left as a gap.
 *
 * E2E_SHOTS=<dir> saves the "Connecting to …" state (desktop and phone).
 *
 * Usage:
 *   node join-test.mjs [--url https://host:port/]
 *   E2E_TARGET=../join-test.mjs integration/run.sh   (make test-join)
 */
import { join } from 'node:path'
import { Harness, fillJoin, parseArgs, RUN, serverCtl, sleep } from './integration/harness.mjs'

const args = parseArgs()
const SHOTS = process.env.E2E_SHOTS ?? ''
const INFO = '**/api/v1/info'

/**
 * An init script: records, from the first render on, whether the page showed
 * the automatic "Connecting to …" state (its text) and whether it showed the
 * form. Reset by every load.
 */
function watchJoin() {
  const seen = { auto: '', form: false }
  window.__joinSeen = seen
  new MutationObserver(() => {
    const a = document.querySelector('.join-auto')
    if (a && !seen.auto) seen.auto = a.querySelector('.join-auto__title')?.textContent ?? '?'
    if (document.querySelector('#display-name')) seen.form = true
  }).observe(document, { childList: true, subtree: true })
}

const seen = (page) => page.evaluate(() => window.__joinSeen ?? null).catch(() => null)

async function reached(page, selector, timeout = args.timeout) {
  return page
    .waitForSelector(selector, { timeout })
    .then(() => true)
    .catch(() => false)
}

/** Reload and wait until the page has settled on the form or the workspace. */
async function reload(page) {
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#display-name, .workspace', { timeout: args.timeout }).catch(() => undefined)
}

/** Hold /api/v1/info (the engine fetches it first) so the attempt stays under way. */
async function holdInfo(page) {
  await page.context().route(INFO, async (r) => {
    await sleep(6000)
    await r.continue().catch(() => undefined)
  })
}

async function focusedId(page) {
  await page.waitForFunction(() => document.activeElement?.id === 'server-password', null, { timeout: 3000 }).catch(() => undefined)
  return page.evaluate(() => document.activeElement?.id ?? '')
}

async function formUsable(page) {
  return page
    .waitForFunction(() => {
      const b = document.querySelector('button[type=submit]')
      return b && !b.disabled && b.textContent?.trim() === 'Connect'
    }, null, { timeout: 8000 })
    .then(() => true)
    .catch(() => false)
}

async function errorText(page, timeout = 20000) {
  return page
    .waitForSelector('.join-error', { timeout })
    .then((e) => e.innerText())
    .catch(() => '')
}

async function main() {
  const h = new Harness({ ...args, voices: [] })
  await h.requireServer()
  console.log(`join form test against ${h.url}`)

  // 1.
  {
    const p = await h.open({ name: 'empty' })
    h.check('Connect starts disabled with no name', await p.page.isDisabled('button[type=submit]'))
    await p.page.fill('#display-name', 'Alice')
    await sleep(200)
    h.check('Connect is enabled once a name is typed', !(await p.page.isDisabled('button[type=submit]')))
    h.check('the address field is offered', await p.page.isVisible('#server-address'))
    await p.close()
  }

  // 2.
  {
    const p = await h.open({ name: 'deeplink' })
    await p.page.goto(`${h.url}?address=example.test:8443`, { waitUntil: 'domcontentloaded' })
    await p.page.waitForSelector('#server-address')
    const v = await p.page.inputValue('#server-address')
    h.check('?address= prefills the address field', v === 'example.test:8443', `got "${v}"`)
    await p.close()
  }

  // 8.
  {
    const p = await h.open({ name: 'shortphone' })
    await p.page.setViewportSize({ width: 360, height: 640 })
    await p.page.waitForSelector('.join-phone #display-name')
    const room = await p.page.evaluate(() => {
      const s = document.querySelector('.join-phone')
      const form = s.querySelector('.join-pform').getBoundingClientRect()
      const pad = parseFloat(getComputedStyle(s).paddingBottom)
      return { blank: Math.round(s.scrollHeight - (form.bottom - s.getBoundingClientRect().top + s.scrollTop) - pad), scroll: s.scrollHeight }
    })
    h.check('a short phone scrolls no further than the form', room.blank <= 1, `${room.blank}px of blank scroll below it`)
    await p.page.locator('.join-phone').evaluate((e) => e.scrollTo(0, e.scrollHeight))
    await p.page.getByRole('button', { name: 'Encryption details' }).click()
    await p.page.waitForFunction(() => {
      const r = document.querySelector('.join-psheet.is-open')?.getBoundingClientRect()
      return r && Math.abs(r.bottom - innerHeight) < 1
    }, null, { timeout: 2000 }).catch(() => undefined)
    const sheet = await p.page.evaluate(() => {
      const r = document.querySelector('.join-psheet').getBoundingClientRect()
      const scrim = document.querySelector('.join-scrim').getBoundingClientRect()
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), scrimTop: Math.round(scrim.top), scrimBottom: Math.round(scrim.bottom), vh: innerHeight }
    })
    h.check('…Encryption details, opened down there, sits on the bottom of the screen', sheet.bottom === sheet.vh && sheet.top >= 0, JSON.stringify(sheet))
    h.check('…and its scrim covers the whole screen', sheet.scrimTop <= 0 && sheet.scrimBottom >= sheet.vh, JSON.stringify(sheet))
    const created = await p.page.locator('.join-psheet').getByText('Key created').count()
    h.check('…it says when the identity key was created', created === 1)
    if (SHOTS) await p.page.screenshot({ path: join(SHOTS, 'encryption-short-phone.png') })
    await p.close()
  }

  // 3.
  {
    const p = await h.open({ name: 'refused' })
    await fillJoin(p.page, { name: `refused${RUN}`, address: '127.0.0.1:1' })
    await p.page.click('button[type=submit]')
    const err = await errorText(p.page)
    h.check('a join nothing answers shows why', !!err, err ? JSON.stringify(err) : 'no .join-error')
    h.check('…under the address field', (await p.page.locator('#join-error-address').count()) === 1)
    h.check('…and Connect is usable again', await formUsable(p.page), await p.page.textContent('button[type=submit]').catch(() => '?'))
    await p.page.fill('#server-address', '')
    await p.page.click('button[type=submit]')
    const ok = await p.page.waitForSelector('.workspace', { timeout: args.timeout }).then(() => true).catch(() => false)
    h.check('…and correcting the address joins', ok)
    await p.close()
  }

  // 4.
  {
    const name = `taken${RUN}`
    const first = await h.join({ name })
    const second = await h.open({ name: 'second' })
    await fillJoin(second.page, { name })
    await second.page.click('button[type=submit]')
    const err = await errorText(second.page)
    h.check('a name in use is refused', !!err, err ? JSON.stringify(err) : 'no .join-error')
    h.check('…under the name field', (await second.page.locator('#join-error-name').count()) === 1)
    h.check('…and Connect is usable again', await formUsable(second.page))
    await first.close()
    await second.close()
  }

  // 4b. The one advanced field takes a link code too: the server answers it as
  //     one (unknown code, under that field). Cancel, idle, puts the form back.
  {
    const p = await h.open({ name: 'linkcode' })
    const initialName = await p.page.inputValue('#display-name')
    await fillJoin(p.page, { name: `link${RUN}` })
    await p.page.click('#join-advanced-toggle')
    h.check('the advanced options are one field for an admin token or a link code', (await p.page.getByLabel(/Admin token or account link code/).count()) === 1)
    await p.page.fill('#admin-token', 'ABCDE-FGH23')
    await p.page.click('button[type=submit]')
    const err = await errorText(p.page)
    h.check('a pasted link code is sent as one (unknown code refused)', /code/i.test(err ?? ''), JSON.stringify(err))
    h.check('…under that field', (await p.page.locator('#join-error-linkCode').count()) === 1)
    const cancel = p.page.locator('.join-foot button', { hasText: 'Cancel' })
    if ((await cancel.count()) === 1) {
      h.check('Cancel is enabled with nothing in progress', await cancel.isEnabled())
      await cancel.click()
      h.check('…and puts the form back as it opened', (await p.page.inputValue('#display-name')) === initialName && (await p.page.locator('#admin-token').count()) === 0)
    }
    await p.close()
  }

  // 6.
  {
    const name = `again${RUN}`
    const host = new URL(h.url).host
    const p = await h.join({ name })
    await p.page.addInitScript(watchJoin)
    await reload(p.page)
    let s = await seen(p.page)
    h.check('after a join, a reload joins again by itself', (await reached(p.page, '.workspace')) && (await h.connected(p)))
    h.check(`…saying "Connecting to ${host} as ${name}…"`, s?.auto === `Connecting to ${host} as ${name}…`, JSON.stringify(s?.auto))
    h.check('…without showing the form', s?.form === false)

    // Cancel while it is under way.
    await holdInfo(p.page)
    await p.page.reload({ waitUntil: 'domcontentloaded' })
    h.check('the "Connecting to …" state has a Cancel', await reached(p.page, '.join-auto__cancel', 10000))
    if (SHOTS) await p.page.screenshot({ path: join(SHOTS, 'auto-join-desktop.png') })
    await p.page.click('.join-auto__cancel')
    h.check('Cancel gives the form back', await reached(p.page, '#display-name', 5000))
    h.check('…filled in', (await p.page.inputValue('#display-name').catch(() => '')) === name)
    h.check('…without an error', (await p.page.locator('.join-error').count()) === 0)
    h.check('…and usable', await formUsable(p.page))
    await p.page.context().unroute(INFO)
    await reload(p.page)
    await sleep(2500)
    s = await seen(p.page)
    h.check('after Cancel a reload stays on the form', s?.auto === '' && (await p.page.isVisible('#display-name')), JSON.stringify(s))

    // Disconnect, the same; a join by hand ends it.
    await p.page.click('button[type=submit]')
    h.check('a join by hand gets in', await reached(p.page, '.workspace'))
    await p.page.click('[aria-label="Disconnect"]')
    h.check('Disconnect gives the form back', await reached(p.page, '#display-name', 10000))
    await reload(p.page)
    await sleep(2500)
    s = await seen(p.page)
    h.check('after Disconnect a reload stays on the form', s?.auto === '' && (await p.page.isVisible('#display-name')), JSON.stringify(s))
    await p.page.click('button[type=submit]')
    await reached(p.page, '.workspace')
    await reload(p.page)
    h.check('after the next join by hand, a reload joins by itself again', (await reached(p.page, '.workspace')) && !!(await seen(p.page))?.auto)

    // On a phone.
    await p.page.setViewportSize({ width: 390, height: 844 })
    await holdInfo(p.page)
    await p.page.reload({ waitUntil: 'domcontentloaded' })
    const phone = await reached(p.page, '.join-phone .join-auto__cancel', 10000)
    const title = phone ? await p.page.locator('.join-auto__title').innerText() : ''
    h.check('the phone shows "Connecting to …" and Cancel', title === `Connecting to ${host} as ${name}…`, JSON.stringify(title))
    if (SHOTS) await p.page.screenshot({ path: join(SHOTS, 'auto-join-phone.png') })
    await p.page.click('.join-auto__cancel')
    h.check('…and Cancel gives the phone form back', await reached(p.page, '.join-phone #display-name', 5000))
    await p.page.context().unroute(INFO)
    await p.close()
  }

  // 5.
  const ctl = serverCtl()
  if (ctl) {
    console.log('\n  behind a server password')
    // Last joined before the server wanted a password; away while it restarts.
    const before = await h.join({ name: `pwa${RUN}` })
    await before.page.addInitScript(watchJoin)
    await before.page.goto('about:blank')

    ctl('restart', '-server-password', 'opensesame')
    const p = await h.open({ name: 'password' })
    await fillJoin(p.page, { name: `pw${RUN}`, password: 'wrong' })
    await p.page.click('button[type=submit]')
    const err = await errorText(p.page)
    h.check('a wrong password is refused', !!err, err ? JSON.stringify(err) : 'no .join-error')
    h.check('…under the password field', (await p.page.locator('#join-error-password').count()) === 1)
    h.check('…and Connect is usable again', await formUsable(p.page))
    // Remember is on by default; this browser joins without remembering (case 7).
    h.check('"Remember server password" starts checked', await p.page.getByLabel('Remember server password').isChecked())
    await p.page.getByLabel('Remember server password').uncheck()
    await p.page.fill('#server-password', 'opensesame')
    await p.page.click('button[type=submit]')
    const ok = await p.page.waitForSelector('.workspace', { timeout: args.timeout }).then(() => true).catch(() => false)
    h.check('the right password gets in', ok)

    // 7.
    await before.page.goto(h.url, { waitUntil: 'domcontentloaded' })
    const tried = await before.page
      .waitForSelector('#join-error-password', { timeout: args.timeout })
      .then((e) => e.innerText())
      .catch(() => '')
    h.check(
      'last joined without a password, now one is wanted: one try, then the form asks for it',
      !!(await seen(before.page))?.auto && tried === 'This server needs a password.',
      JSON.stringify(tried),
    )
    h.check('…the cursor in the password field', (await focusedId(before.page)) === 'server-password')
    h.check('…the name kept', (await before.page.inputValue('#display-name')) === before.name)
    await before.close()

    await p.page.addInitScript(watchJoin)
    await reload(p.page)
    const asked = await p.page.locator('#join-error-password').innerText().catch(() => '')
    const pAsked = await seen(p.page)
    h.check(
      'joined with a password not remembered: a reload asks for it, without a try',
      asked === 'This server needs a password.' && pAsked?.auto === '',
      JSON.stringify({ asked, seen: pAsked }),
    )
    h.check('…the cursor in the password field', (await focusedId(p.page)) === 'server-password')
    await p.page.getByLabel('Remember server password').check()
    await p.page.fill('#server-password', 'opensesame')
    await p.page.click('button[type=submit]')
    h.check('…remembering it, the join gets in', await reached(p.page, '.workspace'))
    await reload(p.page)
    const pSeen = await seen(p.page)
    h.check('with the password remembered, a reload joins by itself', (await reached(p.page, '.workspace')) && !!pSeen?.auto && !pSeen.form, JSON.stringify(pSeen))
    await p.close()
    ctl('restart')
  } else {
    console.log('   (no E2E_SERVER_CTL: skipping the server password case)')
  }

  // Refusals log a failed WebTransport handshake in the console by design.
  const errs = h.pageErrors(/WebTransport|handshake|refused|password|in use|closed|connect/i)
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('no unexpected browser errors', errs.length === 0, `${errs.length} errors`)
  await h.finish('the join form survives every refusal.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
