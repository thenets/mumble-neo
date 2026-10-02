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

const ARGS = ['--no-sandbox', '--disable-dev-shm-usage']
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

await browser.close()
console.log(failures === 0 ? '\n  PASS' : `\n  ${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
