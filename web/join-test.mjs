/**
 * The join form: usable, honest about refusals, and usable again after one.
 *
 *   1. Connect is disabled with no name and enabled once one is typed.
 *   2. ?address= prefills the address field.
 *   3. A join nothing answers (127.0.0.1:1) shows why (.join-error under the
 *      address) and gives the form back, Connect enabled, to correct and retry.
 *   4. A name somebody else is using is refused under the name field.
 *   5. With run.sh's server control: the server is restarted behind a
 *      password; a wrong password is refused under the password field, the
 *      form works again, and the right password gets in.
 *
 * Usage:
 *   node join-test.mjs [--url https://host:port/]
 *   E2E_TARGET=../join-test.mjs integration/run.sh   (make test-join)
 */
import { Harness, fillJoin, parseArgs, RUN, serverCtl, sleep } from './integration/harness.mjs'

const args = parseArgs()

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

  // 5.
  const ctl = serverCtl()
  if (ctl) {
    console.log('\n  behind a server password')
    ctl('restart', '-server-password', 'opensesame')
    const p = await h.open({ name: 'password' })
    await fillJoin(p.page, { name: `pw${RUN}`, password: 'wrong' })
    await p.page.click('button[type=submit]')
    const err = await errorText(p.page)
    h.check('a wrong password is refused', !!err, err ? JSON.stringify(err) : 'no .join-error')
    h.check('…under the password field', (await p.page.locator('#join-error-password').count()) === 1)
    h.check('…and Connect is usable again', await formUsable(p.page))
    await p.page.fill('#server-password', 'opensesame')
    await p.page.click('button[type=submit]')
    const ok = await p.page.waitForSelector('.workspace', { timeout: args.timeout }).then(() => true).catch(() => false)
    h.check('the right password gets in', ok)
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
