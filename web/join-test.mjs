/**
 * Regression test for the join form.
 *
 * The bug this guards against: the server list is fetched after the first
 * render, so a server id captured in useState during that render is empty
 * forever and the Join button stays disabled with nothing visibly wrong.
 */
import { chromium } from 'playwright'

const URL = process.argv.includes('--url')
  ? process.argv[process.argv.indexOf('--url') + 1]
  : 'http://127.0.0.1:8080'
const HTTPS = URL.startsWith('https://')

const ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  // Case 5 really joins, and joining asks for the microphone first.
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
]
if (HTTPS) ARGS.push('--ignore-certificate-errors')

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures++
}

async function newPage(browser) {
  const ctx = await browser.newContext({ permissions: ['microphone'] })
  return ctx.newPage()
}

const browser = await chromium.launch({ args: ARGS })

// 1. The exact situation reported: one configured server, name typed, no toggle.
{
  const p = await newPage(browser)
  await p.goto(URL, { waitUntil: 'domcontentloaded' })
  await p.waitForSelector('#display-name')
  // Wait for the server list to arrive: the toggle only renders once the gateway
  // has answered, and this bug was about state captured before that.
  await p.waitForSelector('.segmented-item', { timeout: 10000 })

  const beforeName = await p.isDisabled('button[type=submit]')
  check('Join starts disabled with no name', beforeName)

  await p.fill('#display-name', 'Alice')
  await p.waitForTimeout(250)
  const afterName = await p.isDisabled('button[type=submit]')
  check('Join is enabled once a name is typed', !afterName, afterName ? 'still disabled' : '')

  // 2. Free-form entry must be reachable even with a single server configured.
  const toggle = await p.$('.segmented-item:nth-child(2)')
  check('"Other server" is reachable', !!toggle)
  if (toggle) {
    await toggle.click()
    await p.waitForSelector('#server-address')
    const addrDisabled = await p.isDisabled('button[type=submit]')
    check('Join waits for an address', addrDisabled, addrDisabled ? '' : 'enabled with no address')
    await p.fill('#server-address', 'localhost')
    await p.waitForTimeout(200)
    const okAddr = !(await p.isDisabled('button[type=submit]'))
    check('Join enables once an address is given', okAddr)
  }
  await p.close()
}

// 3. A bad ?server= link must not strand the form on an empty selection.
{
  const p = await newPage(browser)
  await p.goto(`${URL}/?server=does-not-exist`, { waitUntil: 'domcontentloaded' })
  await p.waitForSelector('#display-name')
  await p.fill('#display-name', 'stale')
  await p.waitForTimeout(300)
  const disabled = await p.isDisabled('button[type=submit]')
  check('a stale ?server= link still allows joining', !disabled)
  await p.close()
}

// 4. A deep link that *does* exist preselects it.
{
  const p = await newPage(browser)
  await p.goto(`${URL}/?address=localhost`, { waitUntil: 'domcontentloaded' })
  await p.waitForSelector('#server-address')
  const value = await p.inputValue('#server-address')
  check('?address= prefills the address field', value === 'localhost', `got "${value}"`)
  await p.close()
}

// 5. A join the gateway refuses must give the form back. The gateway answers a
// failed hello with an error and keeps the socket open, and the app used to wait
// on "Connecting…" forever, so a guest who mistyped the server password could
// not correct it. Found by the real Pocket ID test (integration/sso-e2e.mjs);
// reproduced here with an address nothing listens on, which any gateway refuses.
{
  const p = await newPage(browser)
  await p.goto(`${URL}/?address=127.0.0.1:1`, { waitUntil: 'domcontentloaded' })
  await p.waitForSelector('#server-address')
  await p.fill('#display-name', 'refused')
  await p.click('button[type=submit]')
  const error = await p
    .waitForSelector('.join-error', { timeout: 15000 })
    .then((e) => e.innerText())
    .catch(() => '')
  check('a refused join shows why', !!error, error ? `"${error}"` : 'no error shown')
  const back = await p
    .waitForFunction(() => {
      const b = document.querySelector('button[type=submit]')
      return b && !b.disabled && b.textContent === 'Join'
    }, null, { timeout: 5000 })
    .then(() => true)
    .catch(() => false)
  check('…and Join is usable again, to correct it and retry', back,
    back ? '' : `button reads "${await p.textContent('button[type=submit]').catch(() => '?')}"`)
  await p.close()
}

await browser.close()
console.log(failures === 0 ? '\n  PASS' : `\n  ${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
