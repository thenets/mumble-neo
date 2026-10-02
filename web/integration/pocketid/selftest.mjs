/**
 * Self-test for the Pocket ID harness, with no gateway involved.
 *
 * The gateway's end-to-end SSO test will lean on pocketid.mjs. If that test fails,
 * "the harness is wrong" and "the gateway is wrong" must be distinguishable, so
 * this proves the harness alone: a real Pocket ID, a real browser, and a relying
 * party small enough to read in one sitting -- a node http server that runs the
 * authorization-code flow with PKCE, exchanges the code at the token endpoint,
 * verifies the ID token's signature against the provider's JWKS, and reports the
 * claims.
 *
 * Asserted: alice signs in with a passkey and her ID token says
 * preferred_username=alice with `mods` in groups; bob's does not contain `mods`;
 * the one-time-code sign-in reaches the same place; userinfo agrees with the ID
 * token; nonce, issuer and audience are what this relying party sent.
 *
 * Exit codes: 0 passed, 1 a check failed, 2 skipped (no docker / no browser).
 */
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import { createServer } from 'node:http'
import { chromium } from 'playwright'

import { dockerAvailable, gotoRetrying, imagePresent, startPocketId, POCKET_ID_IMAGE } from './pocketid.mjs'

const failures = []
function check(label, ok, detail = '') {
  console.log(`   ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `  ${detail}` : ''}`)
  if (!ok) failures.push(label)
  return ok
}
const log = (m) => console.log(`==> ${m}`)
const b64url = (buf) => Buffer.from(buf).toString('base64url')

// ------------------------------------------------------------------ prerequisites
const dockerOk = await dockerAvailable()
if (!dockerOk.ok) {
  console.log(`SKIP: docker is unavailable (${dockerOk.why})`)
  process.exit(2)
}
let browser
try {
  browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] })
} catch (err) {
  console.log(`SKIP: chromium cannot be launched (${err.message.split('\n')[0]}); run: cd web && npx playwright install chromium`)
  process.exit(2)
}

// ------------------------------------------------------------ the relying party
/**
 * A minimal confidential OIDC client. /start/<label> begins a login and redirects
 * to the provider; /callback finishes it. Each login's outcome is delivered to the
 * waiting test through `pending`.
 */
function relyingParty() {
  const flows = new Map() // state -> { verifier, nonce, resolve }
  let cfg // filled in once the provider exists
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    try {
      if (url.pathname.startsWith('/start/')) {
        const state = b64url(randomBytes(16))
        const nonce = b64url(randomBytes(16))
        const verifier = b64url(randomBytes(32))
        const challenge = b64url(createHash('sha256').update(verifier).digest())
        const flow = flows.get(url.pathname.slice('/start/'.length))
        flows.set(state, { ...flow, verifier, nonce })
        const auth = new URL(cfg.discovery.authorization_endpoint)
        auth.search = new URLSearchParams({
          response_type: 'code',
          client_id: cfg.clientId,
          redirect_uri: cfg.redirectUri,
          scope: 'openid profile email groups',
          state,
          nonce,
          code_challenge: challenge,
          code_challenge_method: 'S256',
        }).toString()
        res.writeHead(302, { Location: auth.toString() }).end()
        return
      }
      if (url.pathname === '/callback') {
        const state = url.searchParams.get('state')
        const flow = flows.get(state)
        if (!flow) throw new Error(`unknown state ${state}`)
        flows.delete(state)
        if (url.searchParams.get('error')) {
          throw new Error(`provider error: ${url.searchParams.get('error')} ${url.searchParams.get('error_description') ?? ''}`)
        }
        const result = await exchange(cfg, url.searchParams.get('code'), flow)
        result.issParam = url.searchParams.get('iss')
        flow.resolve(result)
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end(`signed in as ${result.claims.preferred_username}\n`)
        return
      }
      res.writeHead(404).end()
    } catch (err) {
      for (const f of flows.values()) f.reject?.(err)
      res.writeHead(500, { 'Content-Type': 'text/plain' }).end(String(err))
    }
  })
  return {
    server,
    configure(c) {
      cfg = c
    },
    /** expect returns a path to send the browser to, and a promise of the result. */
    expect(label) {
      let resolve, reject
      const promise = new Promise((a, b) => ((resolve = a), (reject = b)))
      flows.set(label, { resolve, reject })
      return { path: `/start/${label}`, promise }
    },
  }
}

async function exchange(cfg, code, flow) {
  const res = await fetch(cfg.discovery.token_endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret)}`).toString('base64'),
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: cfg.redirectUri,
      code_verifier: flow.verifier,
    }),
  })
  const body = await res.json()
  if (!res.ok) throw new Error(`token endpoint: ${res.status} ${JSON.stringify(body)}`)

  const [h, p, s] = body.id_token.split('.')
  const header = JSON.parse(Buffer.from(h, 'base64url'))
  const claims = JSON.parse(Buffer.from(p, 'base64url'))
  const jwk = cfg.jwks.keys.find((k) => k.kid === header.kid)
  const signatureValid =
    !!jwk && header.alg === 'RS256' && verify('RSA-SHA256', Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url'))

  const ui = await fetch(cfg.discovery.userinfo_endpoint, { headers: { Authorization: `Bearer ${body.access_token}` } })
  const userinfo = ui.ok ? await ui.json() : { error: ui.status }
  return { header, claims, signatureValid, userinfo, nonce: flow.nonce }
}

// ------------------------------------------------------------------------- run
const started = Date.now()
const rp = relyingParty()
await new Promise((r) => rp.server.listen(0, '127.0.0.1', r))
const redirectUri = `http://127.0.0.1:${rp.server.address().port}/callback`

let pid
let status = 1
try {
  const cached = await imagePresent()
  log(`${POCKET_ID_IMAGE}${cached ? '' : ' (not cached: pulling first)'}`)
  pid = await startPocketId({ redirectUris: [redirectUri], browser, log })
  const t = pid.timings
  log(
    `pocket-id ready at ${pid.issuer} -- ` +
      Object.entries(t)
        .map(([k, v]) => `${k} ${(v / 1000).toFixed(1)}s`)
        .join(', '),
  )

  const discovery = await (await fetch(`${pid.apiBase}/.well-known/openid-configuration`)).json()
  check('discovery issuer is APP_URL', discovery.issuer === pid.issuer, discovery.issuer)
  check('discovery advertises the groups scope', discovery.scopes_supported?.includes('groups'))
  const jwks = await (await fetch(discovery.jwks_uri.replace(pid.issuer, pid.apiBase))).json()
  rp.configure({ discovery, jwks, clientId: pid.clientId, clientSecret: pid.clientSecret, redirectUri })

  const rpOrigin = `http://127.0.0.1:${rp.server.address().port}`
  async function login(username, method) {
    const context = await browser.newContext()
    const page = await context.newPage()
    try {
      const flow = rp.expect(`${username}-${method}`)
      const tl = Date.now()
      await gotoRetrying(page, rpOrigin + flow.path)
      const back = await pid.signIn(page, username, { method })
      const result = await flow.promise
      result.ms = Date.now() - tl
      result.back = back
      return result
    } finally {
      await context.close()
    }
  }

  function assertCommon(r, who) {
    check(`${who}: ID token signature verifies against JWKS`, r.signatureValid, r.header.alg)
    check(`${who}: iss`, r.claims.iss === pid.issuer, r.claims.iss)
    check(`${who}: aud`, [].concat(r.claims.aud).includes(pid.clientId), JSON.stringify(r.claims.aud))
    check(`${who}: nonce round-trips`, r.claims.nonce === r.nonce)
    check(`${who}: returned to the relying party`, r.back.startsWith(redirectUri), r.back.split('?')[0])
    check(`${who}: userinfo groups match the ID token`, JSON.stringify(r.userinfo.groups) === JSON.stringify(r.claims.groups), JSON.stringify(r.userinfo.groups))
  }

  log('alice signs in with her passkey')
  const alice = await login('alice', 'passkey')
  check('alice: preferred_username', alice.claims.preferred_username === 'alice', alice.claims.preferred_username)
  check('alice: groups contains mods', Array.isArray(alice.claims.groups) && alice.claims.groups.includes('mods'), JSON.stringify(alice.claims.groups))
  check('alice: email', alice.claims.email === 'alice@example.test', alice.claims.email)
  check('alice: sub is her Pocket ID user id', alice.claims.sub === pid.users.alice.id)
  // "phr" (phishing-resistant) is what Pocket ID records for a passkey sign-in.
  check('alice: amr says passkey', (alice.claims.amr ?? []).includes('phr'), JSON.stringify(alice.claims.amr))
  assertCommon(alice, 'alice')
  console.log(`   (${(alice.ms / 1000).toFixed(1)}s)`)

  log('bob signs in with his passkey')
  const bob = await login('bob', 'passkey')
  check('bob: preferred_username', bob.claims.preferred_username === 'bob', bob.claims.preferred_username)
  check('bob: groups lacks mods', Array.isArray(bob.claims.groups) && !bob.claims.groups.includes('mods'), JSON.stringify(bob.claims.groups))
  assertCommon(bob, 'bob')
  console.log(`   (${(bob.ms / 1000).toFixed(1)}s)`)

  log('alice signs in again with a one-time login code')
  const aliceCode = await login('alice', 'code')
  check('alice (code): same subject', aliceCode.claims.sub === alice.claims.sub)
  check('alice (code): groups contains mods', aliceCode.claims.groups?.includes('mods'), JSON.stringify(aliceCode.claims.groups))
  assertCommon(aliceCode, 'alice (code)')
  console.log(`   (${(aliceCode.ms / 1000).toFixed(1)}s)`)

  log('alice signs in with her passkey a second time (counter advances)')
  const countBefore = pid.users.alice.credential.signCount
  const again = await login('alice', 'passkey')
  check('alice (again): preferred_username', again.claims.preferred_username === 'alice')
  check('alice (again): authenticator counter advanced', pid.users.alice.credential.signCount > countBefore, `${countBefore} -> ${pid.users.alice.credential.signCount}`)

  status = failures.length ? 1 : 0
} catch (err) {
  console.log(`   FAIL ${err.stack || err}`)
  if (pid) console.log(`--- pocket-id output ---\n${await pid.logs()}`)
  status = 1
} finally {
  if (pid) await pid.stop()
  await browser.close()
  rp.server.close()
}

console.log('')
console.log(
  status === 0
    ? `PASS pocket-id self-test (${((Date.now() - started) / 1000).toFixed(1)}s)`
    : `FAIL pocket-id self-test: ${failures.join('; ') || 'error'}`,
)
process.exit(status)
