/**
 * A real Pocket ID, in docker, set up for a test and torn down after it.
 *
 * mumble-neo's SSO is written against OIDC in general and Pocket ID in
 * particular. The Go tests use an in-process fake provider, which is fast and
 * proves the gateway follows the protocol as the fake understands it. This module
 * is the other half: the provider people will actually deploy, booted from its
 * published image, so the end-to-end test can prove the two agree.
 *
 * Pocket ID is passkey-only, which is the awkward part of automating it. The
 * route taken here avoids every piece of its UI that is not the sign-in itself:
 *
 *   - STATIC_API_KEY (env) makes an admin API key exist from the first request.
 *     No initial-admin setup, no admin passkey, no API key minted through the UI.
 *   - Users, groups and the OIDC client are created through the admin REST API.
 *   - Each user gets a real passkey: a one-time access token signs them in inside
 *     a throwaway browser, and the WebAuthn registration ceremony runs there with
 *     a CDP virtual authenticator. The credential, private key included, is then
 *     read back out of the authenticator.
 *   - signIn() installs that credential into a fresh virtual authenticator on the
 *     page under test and presses Pocket ID's own "Sign in" button, so the real
 *     discoverable-credential login runs, exactly as for a person with a phone.
 *
 * A one-time login code is available as a second sign-in method, for callers that
 * cannot attach CDP (or want to prove the non-passkey path).
 *
 * Version-specific facts this depends on (Pocket ID v2.16.0): STATIC_API_KEY,
 * the X-API-Key header, client secrets living behind /oidc/clients/:id/secrets
 * (creating a client no longer returns one), the /interaction page that /authorize
 * redirects to, and the "groups" scope being honoured for every client. Bumping
 * the image tag means re-running the self-test, which checks all of them.
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { chromium } from 'playwright'

/** The pinned image. Bump deliberately and re-run `make test-pocketid`. */
export const POCKET_ID_IMAGE = process.env.MN_POCKETID_IMAGE || 'ghcr.io/pocket-id/pocket-id:v2.16.0'

/** Every container this module starts carries this label, and a name with the prefix. */
export const CONTAINER_PREFIX = 'mn-pocketid-'
export const CONTAINER_LABEL = 'mumble-neo.pocketid'

/** The default cast: one user in the `mods` group, one in no group at all. */
export const DEFAULT_USERS = [
  { username: 'alice', firstName: 'Alice', lastName: 'Archer', email: 'alice@example.test', groups: ['mods'] },
  { username: 'bob', firstName: 'Bob', lastName: 'Baker', email: 'bob@example.test', groups: [] },
]

const IMAGE_PORT = 1411

// ------------------------------------------------------------------------ docker

function docker(args, { input, timeout = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout)
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(out.trim())
      else reject(new Error(`docker ${args[0]} exited ${code}: ${err.trim() || out.trim()}`))
    })
    child.stdin.end(input ?? '')
  })
}

/**
 * dockerAvailable reports whether this machine can run the provider, for the
 * skip path. The reason is returned because "no docker" and "docker without
 * permission" want different fixes.
 */
export async function dockerAvailable() {
  try {
    // `docker version`, not `docker info`: with --format, info exits 0 even when
    // it cannot reach the daemon.
    await docker(['version', '--format', '{{.Server.Version}}'], { timeout: 15_000 })
    return { ok: true }
  } catch (err) {
    return { ok: false, why: err.code === 'ENOENT' ? 'docker is not on PATH' : err.message }
  }
}

/** imagePresent tells the caller whether the next start will pay for a pull. */
export async function imagePresent(image = POCKET_ID_IMAGE) {
  try {
    await docker(['image', 'inspect', '--format', '{{.Id}}', image], { timeout: 15_000 })
    return true
  } catch {
    return false
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

// Containers still alive when the process exits are removed synchronously, so a
// test that throws, or is interrupted, does not leave a provider running. `--rm`
// covers the container's own exit; this covers ours.
const live = new Set()
let exitHooked = false
function hookExit() {
  if (exitHooked) return
  exitHooked = true
  const reap = () => {
    for (const name of live) spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' })
    live.clear()
  }
  process.on('exit', reap)
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(sig, () => {
      reap()
      process.exit(130)
    })
  }
}

// ------------------------------------------------------------------------- start

/**
 * startPocketId boots a provider and populates it.
 *
 * @param {object}   opts
 * @param {string[]} opts.redirectUris  OIDC callback URLs the client may use (required)
 * @param {string}   [opts.clientId]    fixed client id (default "mumble-neo")
 * @param {string}   [opts.clientName]  shown on Pocket ID's sign-in screen
 * @param {boolean}  [opts.publicClient] create a public (secretless, PKCE-only) client
 * @param {object[]} [opts.users]       see DEFAULT_USERS; groups are created as needed
 * @param {boolean}  [opts.passkeys]    register a passkey per user (default true)
 * @param {import('playwright').Browser} [opts.browser] reuse for passkey registration
 * @param {string}   [opts.runId]       extra label value, so a shell trap can sweep
 * @param {(msg: string) => void} [opts.log]
 */
export async function startPocketId({
  redirectUris,
  clientId = 'mumble-neo',
  clientName = 'mumble-neo',
  publicClient = false,
  users = DEFAULT_USERS,
  passkeys = true,
  browser,
  runId = process.env.MN_POCKETID_RUN_ID || '',
  log = () => {},
} = {}) {
  if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
    throw new Error('startPocketId: redirectUris is required')
  }
  hookExit()

  const timings = {}
  const t0 = Date.now()
  const port = await freePort()
  // localhost, not 127.0.0.1: WebAuthn refuses an IP address as the relying party
  // ID, and Pocket ID derives its RP ID and its only accepted origin from APP_URL.
  // http://localhost is a secure context, so passkeys work without TLS.
  const issuer = `http://localhost:${port}`
  // Node's own requests go to the IPv4 literal: the port is published on
  // 127.0.0.1 only, and "localhost" may resolve to ::1 first.
  const api = `http://127.0.0.1:${port}`
  const apiKey = randomBytes(24).toString('hex')
  const name = `${CONTAINER_PREFIX}${process.pid}-${randomBytes(3).toString('hex')}`

  if (!(await imagePresent())) {
    log(`pulling ${POCKET_ID_IMAGE} (once; cached afterwards)`)
    const tp = Date.now()
    await docker(['pull', '--quiet', POCKET_ID_IMAGE], { timeout: 600_000 })
    timings.pull = Date.now() - tp
  }

  const env = {
    APP_URL: issuer,
    ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    STATIC_API_KEY: apiKey,
    // A test signs in many times from one address in a few seconds.
    DISABLE_RATE_LIMITING: 'true',
    ANALYTICS_DISABLED: 'true',
    VERSION_CHECK_DISABLED: 'true',
    LOG_LEVEL: process.env.MN_POCKETID_LOG_LEVEL || 'warn',
  }
  const args = ['run', '-d', '--rm', '--name', name, '--label', `${CONTAINER_LABEL}=${runId || '1'}`]
  args.push('-p', `127.0.0.1:${port}:${IMAGE_PORT}`)
  for (const [k, v] of Object.entries(env)) args.push('-e', `${k}=${v}`)
  // The database lives in the container's writable layer and dies with it.
  args.push(POCKET_ID_IMAGE)

  log(`starting ${name} on ${issuer}`)
  // Registered before `docker run` returns, so a signal that lands while it is
  // still creating the container is reaped too. A container that appears after
  // that (the CLI outliving node) is what the label is for: selftest.sh's trap
  // removes everything carrying this run's MN_POCKETID_RUN_ID.
  live.add(name)
  try {
    await docker(args)
  } catch (err) {
    live.delete(name)
    throw err
  }

  const stop = async () => {
    if (!live.has(name)) return
    live.delete(name)
    await docker(['rm', '-f', name]).catch(() => {})
  }

  try {
    const tr = Date.now()
    await waitReady(api, name)
    timings.ready = Date.now() - tr

    const ts = Date.now()
    const call = apiClient(api, apiKey)

    const groupIds = {}
    for (const g of new Set(users.flatMap((u) => u.groups ?? []))) {
      const created = await call('POST', '/api/user-groups', { name: g, friendlyName: g })
      groupIds[g] = created.id
    }

    const made = {}
    for (const u of users) {
      const created = await call('POST', '/api/users', {
        username: u.username,
        firstName: u.firstName ?? u.username,
        lastName: u.lastName ?? '',
        displayName: u.displayName ?? [u.firstName ?? u.username, u.lastName].filter(Boolean).join(' '),
        email: u.email,
        emailVerified: true,
        isAdmin: false,
        userGroupIds: (u.groups ?? []).map((g) => groupIds[g]),
      })
      made[u.username] = {
        id: created.id,
        username: u.username,
        email: u.email,
        groups: [...(u.groups ?? [])],
        credential: null,
      }
    }

    await call('POST', '/api/oidc/clients', {
      id: clientId,
      name: clientName,
      callbackURLs: redirectUris,
      isPublic: publicClient,
      // PKCE is enforced, not merely allowed: the gateway always sends it, and a
      // client that forgot would then fail here rather than in production.
      pkceEnabled: true,
      // The consent screen is a property of the deployment, not of the protocol;
      // the gateway's own tests have no use for an extra click.
      skipConsent: true,
    })
    let clientSecret = ''
    if (!publicClient) {
      clientSecret = randomBytes(24).toString('hex')
      await call('POST', `/api/oidc/clients/${clientId}/secrets`, { secret: clientSecret })
    }
    timings.setup = Date.now() - ts

    // The TTL is over 15 minutes on purpose. Pocket ID issues a 6-character code
    // for shorter TTLs, and in v2.16 its /lc/<code> page only auto-submits a code
    // of the length it expects -- 12 characters unless unauthenticated email
    // login is enabled -- so a short code via a link silently does nothing.
    const loginCode = async (username, ttlSeconds = 3600) => {
      const u = made[username]
      if (!u) throw new Error(`no user named ${username}`)
      const { token } = await call('POST', `/api/users/${u.id}/one-time-access-token`, { ttl: ttlSeconds })
      return { code: token, url: `${issuer}/lc/${token}` }
    }

    if (passkeys) {
      const tk = Date.now()
      const own = !browser
      const b = browser ?? (await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] }))
      try {
        for (const u of Object.values(made)) {
          // Retried for the same reason signIn reloads: a container starting
          // elsewhere on the host can abort the browser's requests mid-ceremony
          // (ERR_NETWORK_CHANGED). Each attempt uses a fresh login code and a
          // fresh authenticator, so a half-finished one leaves nothing behind
          // that matters.
          for (let attempt = 1; ; attempt++) {
            try {
              u.credential = await registerPasskey(b, issuer, (await loginCode(u.username)).code)
              break
            } catch (err) {
              if (attempt >= 3) throw err
              log(`passkey registration for ${u.username} failed (${err.message.split('\n')[0]}); retrying`)
            }
          }
        }
      } finally {
        if (own) await b.close()
      }
      timings.passkeys = Date.now() - tk
    }
    timings.total = Date.now() - t0

    const signIn = (page, username, opts = {}) => signInPage(page, { issuer, made, loginCode }, username, opts)

    return {
      issuer,
      apiBase: api,
      apiKey,
      port,
      container: name,
      image: POCKET_ID_IMAGE,
      clientId,
      clientSecret,
      redirectUris,
      users: made,
      groups: groupIds,
      timings,
      api: call,
      loginCode,
      signIn,
      logs: () => docker(['logs', name]).catch((e) => String(e)),
      stop,
    }
  } catch (err) {
    const logs = await docker(['logs', '--tail', '40', name]).catch(() => '')
    await stop()
    if (logs) err.message += `\n--- pocket-id output ---\n${logs}`
    throw err
  }
}

async function waitReady(api, name) {
  // /healthz answers once the router is up; discovery answering proves the OIDC
  // module and its signing keys are loaded too.
  const deadline = Date.now() + 60_000
  let last = ''
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${api}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(2000) })
      if (res.ok) return
      last = `status ${res.status}`
    } catch (err) {
      last = err.cause?.code ?? err.message
    }
    const running = await docker(['inspect', '--format', '{{.State.Running}}', name]).catch(() => 'false')
    if (running !== 'true') throw new Error('the pocket-id container exited during startup')
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`pocket-id did not become ready: ${last}`)
}

function apiClient(api, apiKey) {
  return async (method, path, body) => {
    const res = await fetch(api + path, {
      method,
      headers: { 'X-API-Key': apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`pocket-id ${method} ${path}: ${res.status} ${text}`)
    return text ? JSON.parse(text) : null
  }
}

// ---------------------------------------------------------------------- passkeys

/** The authenticator a phone or a laptop's platform authenticator looks like. */
const AUTHENTICATOR = {
  protocol: 'ctap2',
  transport: 'internal',
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
}

/**
 * registerPasskey signs a user in with a one-time code in a throwaway context and
 * runs the WebAuthn registration ceremony there, returning the credential with its
 * private key so it can be installed into another authenticator later.
 *
 * The ceremony is the browser's own: navigator.credentials.create() against the
 * options Pocket ID issued, verified by Pocket ID. Only the button that would
 * trigger it is skipped, because its markup is not what is being tested.
 */
async function registerPasskey(browser, issuer, code) {
  const context = await browser.newContext()
  try {
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: AUTHENTICATOR })

    // Any same-origin document will do; discovery is cheap and always there.
    await gotoRetrying(page, `${issuer}/.well-known/openid-configuration`)
    const result = await page.evaluate(async (code) => {
      const post = (url, body) =>
        fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      const signedIn = await post(`/api/one-time-access-token/${code}`)
      if (!signedIn.ok) return { error: `one-time token: ${signedIn.status} ${await signedIn.text()}` }

      const start = await fetch('/api/webauthn/register/start')
      if (!start.ok) return { error: `register/start: ${start.status} ${await start.text()}` }
      const options = PublicKeyCredential.parseCreationOptionsFromJSON(await start.json())
      const cred = await navigator.credentials.create({ publicKey: options })
      const finish = await post('/api/webauthn/register/finish', cred.toJSON())
      if (!finish.ok) return { error: `register/finish: ${finish.status} ${await finish.text()}` }
      await post('/api/webauthn/logout')
      return { ok: true }
    }, code)
    if (result.error) throw new Error(`passkey registration failed: ${result.error}`)

    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId })
    if (credentials.length !== 1) throw new Error(`expected one credential, found ${credentials.length}`)
    return credentials[0]
  } finally {
    await context.close()
  }
}

// ----------------------------------------------------------------------- sign-in

/**
 * signInPage completes Pocket ID's sign-in in a page that has been (or is being)
 * redirected to it, and returns once Pocket ID has redirected back out.
 *
 * method "passkey" (default) installs the user's credential into a virtual
 * authenticator on this page and presses Pocket ID's own Sign in button, so the
 * real discoverable WebAuthn login runs. method "code" signs in with a one-time
 * login code and returns to the same authorization request.
 *
 * Either way the interaction is finished through Pocket ID's UI, so what is
 * exercised is what a person does, minus the fingerprint.
 */
async function signInPage(page, { issuer, made, loginCode }, username, { method = 'passkey', timeout = 30_000 } = {}) {
  const user = made[username]
  if (!user) throw new Error(`signIn: no user named ${username}`)
  if (method === 'passkey' && !user.credential) throw new Error('signIn: passkeys were not registered (passkeys: false)')

  const onIssuer = (u) => String(u).startsWith(issuer + '/')
  const deadline = Date.now() + timeout
  const remaining = () => Math.max(1, deadline - Date.now())

  if (!onIssuer(page.url())) await page.waitForURL((u) => onIssuer(u.href), { timeout: remaining() })

  let cdp
  let authenticatorId
  const consoleErrors = []
  const onConsole = (m) => m.type() === 'error' && consoleErrors.push(m.text())
  page.on('console', onConsole)
  try {
    if (method === 'passkey') {
      cdp = await page.context().newCDPSession(page)
      await cdp.send('WebAuthn.enable')
      ;({ authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: AUTHENTICATOR }))
      await cdp.send('WebAuthn.addCredential', { authenticatorId, credential: user.credential })
    } else if (method === 'code') {
      // The code is exchanged by the page itself, with the same request Pocket
      // ID's /lc/<code> page makes, so the session cookie lands in this browser.
      // Going through the /lc page instead would add a second client-rendered
      // page load that can fail (see below) for no extra coverage. The reload
      // then shows the interaction as a signed-in user, ready for "Sign in".
      // A fresh code per attempt: a request that failed in the browser may still
      // have reached the server and spent its code.
      let exchanged = ''
      for (let attempt = 1; attempt <= 4; attempt++) {
        const { code } = await loginCode(username)
        exchanged = await page
          .evaluate(async (code) => {
            const res = await fetch(`/api/one-time-access-token/${code}`, { method: 'POST' })
            return res.ok ? 'ok' : `${res.status} ${await res.text()}`
          }, code)
          .catch((err) => err.message.split('\n')[0])
        if (exchanged === 'ok') break
        await new Promise((r) => setTimeout(r, 200 * attempt))
      }
      if (exchanged !== 'ok') throw new Error(`signIn(${username}): login code exchange failed: ${exchanged}`)
      await page.reload({ waitUntil: 'load', timeout: remaining() }).catch(() => {})
    } else {
      throw new Error(`signIn: unknown method ${method}`)
    }

    // The interaction page has one primary button, "Sign in" (or "Try again"
    // after an error). It may need pressing more than once -- a consent step can
    // follow the login step -- so press, wait for the redirect, and repeat.
    //
    // If the button is not there at all, the app failed to load and the page is
    // reloaded. That is not hypothetical: Chromium aborts in-flight requests with
    // ERR_NETWORK_CHANGED whenever docker adds or removes a network interface --
    // any container starting or stopping on the host -- and a lost code-split
    // chunk leaves Pocket ID's SPA on "Something went wrong". The interaction
    // survives a reload, so this is safe.
    const button = page.getByRole('button', { name: /^(sign in|try again)$/i })
    let lastError = ''
    let reloads = 0
    while (Date.now() < deadline) {
      if (!onIssuer(page.url())) break
      const shown = await button
        .waitFor({ state: 'visible', timeout: Math.min(5000, remaining()) })
        .then(() => true)
        .catch(() => false)
      if (!onIssuer(page.url())) break
      if (!shown) {
        reloads++
        await page.reload({ waitUntil: 'load', timeout: remaining() }).catch(() => {})
        continue
      }
      try {
        await button.click({ timeout: Math.min(5000, remaining()) })
      } catch {
        // Disabled while a press is in flight, or mid-redirect; look again.
      }
      try {
        await page.waitForURL((u) => !onIssuer(u.href), { timeout: Math.min(6000, remaining()) })
        break
      } catch {
        lastError = (await page.locator('p.text-muted-foreground').first().textContent().catch(() => '')) || ''
      }
    }
    if (onIssuer(page.url())) {
      const text = ((await page.locator('body').innerText().catch(() => '')) || '').replace(/\s+/g, ' ').slice(0, 400)
      throw new Error(
        `signIn(${username}): still on Pocket ID at ${page.url()}` +
          (lastError ? ` -- "${lastError.trim()}"` : '') +
          (reloads ? ` (after ${reloads} reload${reloads > 1 ? 's' : ''})` : '') +
          `\n  page: ${text}` +
          (consoleErrors.length ? `\n  console: ${consoleErrors.slice(-5).join(' | ')}` : ''),
      )
    }

    if (cdp) {
      // Keep the stored counter current, so a later sign-in presents a higher one.
      const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId })
      if (credentials[0]) user.credential = { ...user.credential, signCount: credentials[0].signCount }
    }
    return page.url()
  } finally {
    page.off('console', onConsole)
    if (cdp) {
      await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId }).catch(() => {})
      await cdp.detach().catch(() => {})
    }
  }
}

/**
 * gotoRetrying is page.goto that survives ERR_NETWORK_CHANGED, which Chromium
 * raises for every navigation in flight when a network interface comes or goes --
 * as it does whenever any docker container on the host starts or stops. Exported
 * because a test driving the gateway in the same browser has the same exposure.
 */
export async function gotoRetrying(page, url, opts = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await page.goto(url, opts)
    } catch (err) {
      if (attempt >= 4 || !/ERR_NETWORK_CHANGED|ERR_NETWORK_IO_SUSPENDED/.test(err.message)) throw err
      await new Promise((r) => setTimeout(r, 200 * attempt))
    }
  }
}
