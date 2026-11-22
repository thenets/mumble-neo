/**
 * The harness itself: Harness.open() survives a page that reloads itself
 * right after the join form shows.
 *
 * update-e2e case 4 (a stale index.html) opens a page that reloads once by
 * itself. When that reload commits while open() reads localStorage, the read
 * failed with "Execution context was destroyed" and the suite with it (seen
 * under make gate's load). Here every page load is answered by a route with a
 * join form that reloads itself once, after a delay; the delays sweep the
 * window around open()'s read, so on any machine some of them land in it.
 * Every open() has to return.
 *
 * the reload can also be in flight when open() reads storage, its
 * response slow to come (a server under make gate's load). Chromium does not
 * answer an evaluate on the old document while that reload is pending, so the
 * read waited forever and the suite hung until gate.sh killed it at 900 s.
 * Here the reload starts right before the read and its response is held back:
 * released after a few seconds, open() has to return; never released, it has
 * to throw within its deadline, naming what it waited for.
 *
 * No server is used: the route answers every request.
 * Usage: E2E_TARGET=harness-e2e.mjs web/integration/run.sh   (make e2e-harness)
 */
import { Harness, parseArgs } from './harness.mjs'

const h = new Harness({ ...parseArgs(), voices: [] })

/** A join form that reloads itself once, `delay` ms after it is parsed. */
const page = (delay) => `<!doctype html><input id="display-name">
<script>
  if (!sessionStorage.getItem('reloaded')) {
    sessionStorage.setItem('reloaded', '1')
    setTimeout(() => location.reload(), ${delay})
  }
</script>`

/** Settles with { peer } or { err }, or 'pending' if `ms` pass first. */
function settleWithin(promise, ms) {
  let timer
  return Promise.race([
    promise.then((peer) => ({ peer }), (err) => ({ err })),
    new Promise((resolve) => (timer = setTimeout(() => resolve('pending'), ms))),
  ]).finally(() => clearTimeout(timer))
}

/**
 * open() a join form that starts reloading itself right before open() reads
 * its storage, the reload's response held back for `holdMs` (null: forever).
 */
async function openWithPendingReload(harness, name, holdMs) {
  let reloadRequested
  const requested = new Promise((resolve) => (reloadRequested = resolve))
  return harness.open({
    name,
    beforeGoto: async (p) => {
      let loads = 0
      const answer = (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><input id="display-name">' }).catch(() => undefined)
      await p.route('**/*', (route) => (++loads === 1 ? answer(route) : reloadRequested(route)))
      // The read is open()'s first evaluate: start the reload just before it.
      const evaluate = p.evaluate.bind(p)
      let first = true
      p.evaluate = async (...args) => {
        if (first) {
          first = false
          await evaluate(() => setTimeout(() => location.reload(), 0))
          const route = await requested
          if (holdMs !== null) setTimeout(() => answer(route), holdMs)
        }
        return evaluate(...args)
      }
    },
  })
}

async function pendingReload() {
  console.log('\n  Harness.open() while the page\'s reload is in flight')
  const timeout = 8000
  const quick = new Harness({ ...parseArgs(), timeout, voices: [] })
  // Generous: a bounded open() settles well inside it; the old one never did.
  const within = 4 * timeout
  try {
    let t = Date.now()
    let r = await settleWithin(openWithPendingReload(quick, 'held-6s', 6000), within)
    h.check('open() returns when the reload answers after 6 s', r !== 'pending' && !r.err, r === 'pending' ? `still waiting after ${within} ms` : r.err ? String(r.err.message).split('\n')[0] : `${Date.now() - t} ms`)
    if (r.peer) await r.peer.close()

    t = Date.now()
    r = await settleWithin(openWithPendingReload(quick, 'held-forever', null), within)
    const reason = r.err ? String(r.err.message).split('\n')[0] : ''
    h.check(
      'open() throws within its deadline, naming the wait, when the reload never answers',
      r !== 'pending' && !!r.err && /Harness\.open/.test(reason),
      r === 'pending' ? `still waiting after ${within} ms` : r.err ? `${Date.now() - t} ms: ${reason}` : 'it returned',
    )
    if (r.peer) await r.peer.close()
  } finally {
    await quick.cleanup()
  }
}

async function main() {
  await pendingReload()
  console.log('\n  Harness.open() and a page that reloads itself')
  const failed = []
  let opened = 0
  for (let delay = 0; delay <= 80; delay++) {
    try {
      const peer = await h.open({
        name: `reload-${delay}`,
        beforeGoto: (p) => p.route('**/*', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: page(delay) })),
      })
      opened++
      await peer.close()
    } catch (err) {
      failed.push(`${delay} ms: ${String(err.message ?? err).split('\n')[0]}`)
    }
  }
  for (const f of failed.slice(0, 5)) console.log(`   ! ${f}`)
  h.check('open() returns for a page that reloads itself after 0 to 80 ms', failed.length === 0, `${opened} opened, ${failed.length} threw`)
  await h.finish('Harness.open() survived a page reloading itself in every timing tried.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
