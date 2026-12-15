// A browser with synthetic capture exchanges encrypted audio with the
// reconnected watch simulator. Both clients must identify the other tone.
import { readFileSync } from 'node:fs'
import { checkServerSawCiphertext, e2eeStats, sessionOf } from '../../web/integration/e2ee-checks.mjs'
import { Harness, sleep } from '../../web/integration/harness.mjs'

const [, , name, result] = process.argv
const url = new URL(process.env.E2E_URL)
if (url.hostname !== '127.0.0.1' || !name || !result) throw new Error('Expected the local watch simulator server')
const h = new Harness({ url: url.href, timeout: 20000, settle: 20000, voices: ['bob'] })
try {
  const web = await h.join({ name: 'Browser-test', voice: 'bob', query: '?transport=relay' })
  if (!(await h.connected(web))) throw new Error('Browser failed to sign in')
  await web.page.locator('button.channel[title="Watch test"]').click()
  const watch = { name, voice: 'alice', signature: [440] }
  const heard = await h.hearPeer(web, watch, h.settle, { stage: 'pre' })
  const session = await sessionOf(web, name)
  h.check('Browser played the watch tone in the watch session', session > 0 && heard.heard && heard.session === session)
  const deadline = Date.now() + 10000
  while (readFileSync(result, 'utf8') === 'connected' && Date.now() < deadline) await sleep(100)
  h.check('Watch rendered the browser fixture', readFileSync(result, 'utf8') === 'ok')
  const stats = await e2eeStats(web)
  h.check('Browser authenticated watch voice', stats?.framesOpened > 0 && stats.authFailed === 0 && stats.replayed === 0)
  for (const [peer, id] of [[watch, session], [web, await sessionOf(web, web.name)]]) {
    h.check('Server capture available', await checkServerSawCiphertext(h, web, peer, id, { max: 24 }))
  }
  await h.finish('Watch and browser exchanged encrypted voice after server restart.')
} finally {
  await h.cleanup()
}
