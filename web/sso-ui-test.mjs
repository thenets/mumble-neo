/**
 * Single sign-on UI checks.
 *
 * Runs against a real gateway serving the built frontend, but answers
 * /api/me and /api/servers itself with page.route, so every SSO mode can be
 * exercised without an identity provider. The voice socket is real: the guest
 * password case asserts on the hello frame the browser actually sends.
 *
 * What it proves:
 *   1. SSO off (an old gateway's 404, or mode "off") is today's join form.
 *   2. Required + signed out is a sign-in screen whose one button goes to
 *      loginUrl?return=<path+query>; a 401 from /api/servers does the same.
 *   3. Signed in: the name is locked to the username, a server that does not
 *      need a password shows no password field (and a remembered one is not
 *      sent), sign-out POSTs to logoutUrl, and Settings has an Account section.
 *   4. Optional + guest: a server with passwordRequired blocks Join with an
 *      inline message until the password is filled, then sends it as
 *      hello.serverPassword.
 *   5. None of the new surfaces scroll sideways at any width, and their
 *      controls are 44px tall at phone width.
 *
 * Usage:
 *   node sso-ui-test.mjs [--url http://127.0.0.1:8080] [--shots dir]
 *
 * The joined cases need the gateway's configured server (id "default") to be
 * reachable, like settings-test.mjs.
 */
import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}

const URL = flag('url', 'http://127.0.0.1:8080').replace(/\/$/, '')
const SHOTS = flag('shots', '')
const HTTPS = URL.startsWith('https://')
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
]
if (HTTPS) ARGS.push('--ignore-certificate-errors')

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures++
}

const PROVIDER = 'Pocket ID'
const ALICE = { username: 'alice', displayName: 'Alice Example', email: 'alice@example.com', groups: ['mods', 'staff'] }

const me = (mode, user) => ({
  mode,
  authenticated: !!user,
  ...(user ? { user } : {}),
  loginUrl: '/auth/login',
  logoutUrl: '/auth/logout',
  providerName: PROVIDER,
})

/** The gateway's own configured server, with this caller's passwordRequired. */
const servers = (passwordRequired) => ({
  servers: [
    {
      id: 'default',
      name: 'Dev server',
      address: '127.0.0.1:64738',
      ...(passwordRequired === undefined ? {} : { passwordRequired }),
    },
  ],
  allowAny: false,
})

const json = (body, status = 200) => ({
  status,
  contentType: 'application/json',
  headers: { 'cache-control': 'no-store' },
  body: JSON.stringify(body),
})

/**
 * A page with /api/me and /api/servers answered locally, the login and logout
 * navigations intercepted, and every websocket frame the page sends recorded.
 *
 * `meBody` null leaves /api/me 404, like a gateway that predates SSO;
 * `serversBody` null passes /api/servers through to the real gateway.
 */
async function open(browser, { meBody, serversBody, serversStatus = 200, path = '/', viewport, init }) {
  const ctx = await browser.newContext({
    permissions: ['microphone'],
    ignoreHTTPSErrors: true,
    viewport: viewport ?? { width: 1280, height: 900 },
  })
  if (init) await ctx.addInitScript(init)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))

  const nav = { login: null, logout: null }
  await page.route('**/api/me', (route) =>
    meBody ? route.fulfill(json(meBody)) : route.fulfill({ status: 404, body: 'not found' }),
  )
  await page.route('**/api/servers', (route) =>
    serversBody || serversStatus !== 200
      ? route.fulfill(json(serversBody ?? { error: 'unauthorized' }, serversStatus))
      : route.continue(),
  )
  await page.route('**/auth/login*', (route) => {
    nav.login = { url: route.request().url(), method: route.request().method() }
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<p>provider</p>' })
  })
  await page.route('**/auth/logout*', (route) => {
    nav.logout = { url: route.request().url(), method: route.request().method() }
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<p>signed out</p>' })
  })

  const sent = []
  page.on('websocket', (ws) => {
    ws.on('framesent', (f) => {
      try {
        sent.push(JSON.parse(String(f.payload)))
      } catch {
        // binary or non-JSON: not a hello
      }
    })
  })

  await page.goto(URL + path, { waitUntil: 'domcontentloaded' })
  return { page, ctx, nav, sent, errors }
}

const hello = (sent) => sent.find((m) => m.type === 'hello')

async function until(fn, timeout = 5000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 100))
  }
  return null
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false })
}

async function noOverflow(page, label) {
  for (const width of [1920, 1280, 860, 560, 400, 360]) {
    await page.setViewportSize({ width, height: 760 })
    await page.waitForTimeout(80)
    const { sw, cw } = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth,
    }))
    check(`${label} @ ${width}px has no horizontal overflow`, sw <= cw, `scrollWidth=${sw} client=${cw}`)
  }
}

async function minHeight(page, selector) {
  return page.$$eval(selector, (els) =>
    els.length ? Math.min(...els.map((e) => e.getBoundingClientRect().height)) : 0,
  )
}

const browser = await chromium.launch({ args: ARGS })

try {
  /* ------------------------------------------------------------ 1. mode off -- */
  for (const [label, meBody] of [
    ['404 from /api/me', null],
    ['mode "off"', me('off')],
  ]) {
    const { page, ctx } = await open(browser, { meBody, serversBody: servers(undefined) })
    await page.waitForSelector('#display-name', { timeout: 15000 })
    await page.waitForSelector('.server-note', { timeout: 10000 })
    const signIn = await page.getByRole('button', { name: /sign in/i }).count()
    const account = await page.locator('.account-bar, #locked-name').count()
    const password = await page.locator('#server-password').count()
    check(`off (${label}): display-name input is editable`, await page.isEditable('#display-name'))
    check(`off (${label}): no sign-in or account UI`, signIn === 0 && account === 0, `signIn=${signIn} account=${account}`)
    check(`off (${label}): configured server shows no password field`, password === 0)
    check(`off (${label}): Join waits for a name`, await page.isDisabled('button[type=submit]'))
    await page.fill('#display-name', 'alice')
    check(`off (${label}): Join enables once a name is typed`, !(await page.isDisabled('button[type=submit]')))
    if (!meBody) await shot(page, '1-off')
    await ctx.close()
  }

  /* ------------------------------------------ 2. required, signed out -- */
  {
    const { page, ctx, nav } = await open(browser, {
      meBody: me('required'),
      serversStatus: 401,
      path: '/?server=default&x=a%20b',
    })
    const button = page.getByRole('button', { name: `Sign in with ${PROVIDER}` })
    await button.waitFor({ timeout: 15000 })
    const formCount = await page.locator('#display-name, #server-password, button[type=submit]').count()
    const buttons = await page.locator('button').count()
    check('required: sign-in screen shows instead of the join form', formCount === 0, `form controls=${formCount}`)
    check('required: exactly one action', buttons === 1, `buttons=${buttons}`)
    check('required: the action is focused', await button.evaluate((b) => b === document.activeElement))
    await shot(page, '2-required-signed-out')
    await noOverflow(page, 'sign-in screen')
    await page.setViewportSize({ width: 400, height: 760 })
    check('sign-in button is ≥44px at 400px', (await minHeight(page, '.sign-in-card button')) >= 44)

    await page.setViewportSize({ width: 1280, height: 900 })
    await button.click()
    await until(() => nav.login)
    const expected = `${URL}/auth/login?return=${encodeURIComponent('/?server=default&x=a%20b')}`
    check('required: sign-in navigates to loginUrl?return=<path+query>', nav.login?.url === expected, nav.login?.url ?? 'no navigation')
    await ctx.close()
  }

  // A 401 from /api/servers is the sign-in screen too, whatever /api/me said
  // (the session can expire between the two answers).
  {
    const { page, ctx } = await open(browser, { meBody: me('required', ALICE), serversStatus: 401 })
    await page.getByRole('button', { name: `Sign in with ${PROVIDER}` }).waitFor({ timeout: 15000 })
    check('401 from /api/servers shows the sign-in screen', (await page.locator('#display-name, #locked-name').count()) === 0)
    check('…and says the session ended', /session has ended/i.test(await page.locator('.join-card').innerText()))
    await ctx.close()
  }

  /* ------------------------------------------------------ 3. signed in -- */
  {
    // A remembered password for this server must not be sent: it no longer
    // needs one, and the field is not even shown.
    const init = () => {
      localStorage.setItem(
        'mumble-neo:settings:v1',
        JSON.stringify({ version: 1, settings: { rememberPassword: true, displayName: 'guestname' } }),
      )
      localStorage.setItem('mumble-neo:passwords:v1', JSON.stringify({ default: 'stale-secret' }))
    }
    const { page, ctx, nav } = await open(browser, { meBody: me('required', ALICE), serversBody: servers(false), init })
    await page.waitForSelector('#locked-name', { timeout: 15000 })
    const lockedName = (await page.locator('#locked-name').innerText()).trim()
    const bar = await page.locator('.account-bar').innerText()
    check('signed in: the name is the locked username', lockedName === 'alice', lockedName)
    check('signed in: no editable display name', (await page.locator('#display-name').count()) === 0)
    check('signed in: the lock is explained', /can't be changed/i.test(await page.locator('.join-card').innerText()))
    check('signed in: shows who you are', /Signed in as\s+Alice Example/.test(bar), bar.replace(/\s+/g, ' '))
    check('signed in: passwordRequired false hides the password', (await page.locator('#server-password').count()) === 0)
    check('signed in: Join is ready without typing anything', !(await page.isDisabled('button[type=submit]')))
    check('signed in: no second sign-in action', (await page.getByRole('button', { name: /sign in with/i }).count()) === 0)
    await shot(page, '3-signed-in')
    await noOverflow(page, 'signed-in join')
    await page.setViewportSize({ width: 400, height: 760 })
    check('sign-out control is ≥44px at 400px', (await minHeight(page, '.account-sign-out')) >= 44)
    await page.setViewportSize({ width: 1280, height: 900 })

    await page.getByRole('button', { name: 'Sign out' }).click()
    await until(() => nav.logout)
    check('sign out POSTs to logoutUrl', nav.logout?.method === 'POST' && nav.logout.url === `${URL}/auth/logout`, JSON.stringify(nav.logout))
    await ctx.close()
  }

  // Joined while signed in: the hello and the Account section.
  {
    const init = () => {
      localStorage.setItem(
        'mumble-neo:settings:v1',
        JSON.stringify({ version: 1, settings: { rememberPassword: true, displayName: 'guestname' } }),
      )
      localStorage.setItem('mumble-neo:passwords:v1', JSON.stringify({ default: 'stale-secret' }))
    }
    const { page, ctx, nav, sent } = await open(browser, { meBody: me('required', ALICE), serversBody: servers(false), init })
    await page.waitForSelector('#locked-name', { timeout: 15000 })
    await page.click('button[type=submit]')
    const h = await until(() => hello(sent), 15000)
    check('signed in: hello carries the account username', h?.name === 'alice', JSON.stringify(h))
    check('signed in: a remembered password is not sent', h && !('serverPassword' in h), JSON.stringify(h))

    await page.waitForSelector('.workspace', { timeout: 30000 })
    const storedName = await page.evaluate(
      () => JSON.parse(localStorage.getItem('mumble-neo:settings:v1') ?? '{}').settings?.displayName,
    )
    check('signed in: the guest display name is not overwritten', storedName === 'guestname', String(storedName))

    await page.click('[aria-label="Settings"]')
    await page.waitForSelector('.settings-layout', { timeout: 10000 })
    const titles = await page.locator('.card-title').allInnerTexts()
    check('settings: Account section comes first', titles[0] === 'Account' && titles.length === 6, titles.join(', '))
    const account = await page.locator('#section-account').innerText()
    check(
      'settings: Account shows name, username, email and groups',
      ['Alice Example', 'alice', 'alice@example.com', 'mods', 'staff'].every((s) => account.includes(s)),
      account.replace(/\s+/g, ' ').slice(0, 160),
    )
    check('settings: the browser-only note no longer says "no account"', !/reads no account/.test(await page.locator('.local-note').innerText()))
    await shot(page, '3-settings-account')
    await noOverflow(page, 'settings with Account')
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.locator('#section-account').getByRole('button', { name: 'Sign out' }).click()
    await until(() => nav.logout)
    check('settings: sign out POSTs to logoutUrl', nav.logout?.method === 'POST', JSON.stringify(nav.logout))
    await ctx.close()
  }

  /* ------------------------------------------------- 4. optional, guest -- */
  {
    const { page, ctx, nav, sent } = await open(browser, { meBody: me('optional'), serversBody: servers(true), path: '/' })
    await page.waitForSelector('#display-name', { timeout: 15000 })
    const sso = page.getByRole('button', { name: `Sign in with ${PROVIDER}` })
    check('optional guest: the ordinary form, plus a sign-in action', (await sso.count()) === 1)
    check('optional guest: passwordRequired shows the password field', await page.isVisible('#server-password'))
    check(
      'optional guest: the field is marked required',
      (await page.getAttribute('#server-password', 'aria-required')) === 'true',
    )

    await page.fill('#display-name', 'guest1')
    await page.click('button[type=submit]')
    await page.waitForTimeout(600)
    const alert = page.locator('.field-error[role=alert]')
    check('optional guest: Join with no password is blocked', !hello(sent), JSON.stringify(hello(sent)))
    check('optional guest: …with an inline message', (await alert.count()) === 1 && /password/i.test(await alert.innerText()))
    check(
      'optional guest: …and the field is invalid and focused',
      (await page.getAttribute('#server-password', 'aria-invalid')) === 'true' &&
        (await page.evaluate(() => document.activeElement?.id)) === 'server-password',
    )
    await shot(page, '4-optional-guest-blocked')
    await noOverflow(page, 'optional guest join')
    await page.setViewportSize({ width: 400, height: 760 })
    check('secondary sign-in is ≥44px at 400px', (await minHeight(page, '.join-sso')) >= 44)
    await page.setViewportSize({ width: 1280, height: 900 })

    await page.fill('#server-password', 'hunter2')
    check('optional guest: typing clears the message', (await alert.count()) === 0)
    await page.click('button[type=submit]')
    const h = await until(() => hello(sent), 15000)
    check(
      'optional guest: hello carries serverPassword for the configured server',
      h?.serverPassword === 'hunter2' && h?.serverId === 'default' && h?.name === 'guest1',
      JSON.stringify(h),
    )
    await ctx.close()

    // The secondary action goes to the same login route.
    const second = await open(browser, { meBody: me('optional'), serversBody: servers(true), path: '/?server=default' })
    await second.page.getByRole('button', { name: `Sign in with ${PROVIDER}` }).click()
    await until(() => second.nav.login)
    check(
      'optional guest: sign-in navigates with the return path',
      second.nav.login?.url === `${URL}/auth/login?return=${encodeURIComponent('/?server=default')}`,
      second.nav.login?.url ?? 'no navigation',
    )
    await second.ctx.close()
    void nav
  }

  // A server that does not ask guests for a password shows no field, and a
  // password remembered for it is neither prefilled nor sent.
  {
    const init = () => {
      localStorage.setItem('mumble-neo:settings:v1', JSON.stringify({ version: 1, settings: { rememberPassword: true } }))
      localStorage.setItem('mumble-neo:passwords:v1', JSON.stringify({ default: 'stale-secret' }))
    }
    const { page, ctx, sent } = await open(browser, { meBody: me('optional'), serversBody: servers(false), init })
    await page.waitForSelector('#display-name', { timeout: 15000 })
    check('optional guest, no password needed: no password field', (await page.locator('#server-password').count()) === 0)
    await page.fill('#display-name', 'guest2')
    await page.click('button[type=submit]')
    const h = await until(() => hello(sent), 15000)
    check('optional guest, no password needed: nothing remembered is sent', h && !('serverPassword' in h), JSON.stringify(h))
    await ctx.close()
  }

  // Remembered password for a server that does need one is prefilled.
  {
    const init = () => {
      localStorage.setItem('mumble-neo:settings:v1', JSON.stringify({ version: 1, settings: { rememberPassword: true } }))
      localStorage.setItem('mumble-neo:passwords:v1', JSON.stringify({ default: 'kept' }))
    }
    const { page, ctx } = await open(browser, { meBody: me('optional'), serversBody: servers(true), init })
    await page.waitForSelector('#server-password', { timeout: 15000 })
    check('optional guest: a remembered password prefills when required', (await page.inputValue('#server-password')) === 'kept')
    await ctx.close()
  }
} finally {
  await browser.close()
}

console.log(failures === 0 ? '\n  PASS' : `\n  ${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
