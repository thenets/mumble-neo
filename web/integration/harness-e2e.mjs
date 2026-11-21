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

async function main() {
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
