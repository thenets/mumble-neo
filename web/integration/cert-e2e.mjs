/**
 * WebTransport is trusted only through the certificate hashes in /api/v1/info.
 *
 * The dev server's QUIC certificate is self-signed; the browser accepts it
 * because the client passes serverCertificateHashes from /api/v1/info. This
 * suite rewrites that response in flight and checks the browser then refuses
 * the connection, and that the join form says so under the address field:
 *
 *   1. control: the real hashes join;
 *   2. a wrong hash: refused, with an error under #server-address;
 *   3. no hashes at all: refused too (so nothing else, such as a launch flag,
 *      is quietly trusting the certificate).
 *
 * Usage: E2E_TARGET=cert-e2e.mjs web/integration/run.sh   (make e2e-cert)
 */
import { createHash, randomBytes } from 'node:crypto'
import { Harness, fillJoin, parseArgs, RUN } from './harness.mjs'

const args = parseArgs()

/** Route /api/v1/info through `edit(info)`. */
const rewriteInfo = (edit) => async (page) => {
  await page.context().route('**/api/v1/info', async (route) => {
    const res = await route.fetch()
    const info = await res.json()
    // This suite is about QUIC certificate pinning: without the relay, so a
    // refused QUIC session is not rescued by the WebSocket fallback.
    delete info.relay
    edit(info)
    await route.fulfill({ response: res, json: info })
  })
}

async function attempt(h, label, beforeGoto) {
  const p = await h.open({ name: label, beforeGoto })
  await fillJoin(p.page, { name: `${label}${RUN}` })
  await p.page.click('button[type=submit]')
  const outcome = await Promise.race([
    p.page.waitForSelector('.workspace', { timeout: args.timeout }).then(() => 'joined'),
    p.page.waitForSelector('.join-error', { timeout: args.timeout }).then(() => 'refused'),
  ]).catch(() => 'timeout')
  const error = outcome === 'refused' ? (await p.page.innerText('.join-error')).trim() : ''
  const underAddress = (await p.page.locator('#join-error-address').count()) === 1
  // Only a refusal hands the form back (a join has no form to wait 5 s for).
  const usable =
    outcome !== 'joined' &&
    (await p.page
      .waitForFunction(() => {
        const b = document.querySelector('button[type=submit]')
        return b && !b.disabled && b.textContent?.trim() === 'Connect'
      }, null, { timeout: 5000 })
      .then(() => true)
      .catch(() => false))
  await p.close()
  return { outcome, error, underAddress, usable }
}

async function main() {
  const h = new Harness({ ...args, voices: [] })
  await h.requireServer()
  console.log(`certificate pinning test against ${h.url}`)

  let seen = null
  const control = await attempt(
    h,
    'control',
    rewriteInfo((info) => {
      seen = info.webtransport
    }),
  )
  h.check('control: the published hashes join', control.outcome === 'joined', `${control.outcome}; certHashes=${JSON.stringify(seen?.certHashes)}`)
  h.check('control: /api/v1/info publishes at least one hash', (seen?.certHashes?.length ?? 0) > 0)

  const wrong = createHash('sha256').update(randomBytes(32)).digest('base64')
  const bad = await attempt(
    h,
    'wronghash',
    rewriteInfo((info) => {
      info.webtransport.certHashes = [wrong]
    }),
  )
  h.check('a wrong hash is refused', bad.outcome === 'refused', `${bad.outcome}: ${JSON.stringify(bad.error)}`)
  h.check('…with the error under the address field', bad.underAddress)
  h.check('…and the form is usable again', bad.usable)

  const none = await attempt(
    h,
    'nohash',
    rewriteInfo((info) => {
      info.webtransport.certHashes = []
    }),
  )
  h.check('no hashes is refused too (nothing else trusts the certificate)', none.outcome === 'refused', `${none.outcome}: ${JSON.stringify(none.error)}`)

  await h.finish('WebTransport trusts the published certificate hashes and nothing else.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
