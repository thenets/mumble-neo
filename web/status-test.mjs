/**
 * The connection line under your name in the voice bar (.user-tile-sub).
 *
 * Once the page has stats it must say what they say: "connected" while the
 * debug hook reports a live session, never "connecting…", and never a
 * one-part label repeated ("connected · connected"). And when the server goes
 * away it must stop saying "connected": with run.sh's server control, the
 * server is stopped and the line has to change to "reconnecting" (and then
 * come back when the server does).
 *
 * Usage:
 *   [MUMBLE_PASSWORD=...] node status-test.mjs [--url https://host:port/]
 *   E2E_TARGET=../status-test.mjs integration/run.sh   (make test-status)
 */
import { Harness, parseArgs, RUN, serverCtl, sleep } from './integration/harness.mjs'

const args = parseArgs()

async function main() {
  const h = new Harness({ ...args, voices: [] })
  await h.requireServer()
  console.log(`status line test against ${h.url}`)

  const p = await h.join({ name: `st${RUN}` })
  await h.statsFlowing(p, 15000)
  await sleep(1500)

  const tile = () => p.page.locator('.user-tile-sub').innerText().then((t) => t.replace(/\s+/g, ' ').trim()).catch(() => '')
  const stats = await p.stats()
  const line = await tile()
  console.log(`   stats.connected=${stats?.connected}, tile reads ${JSON.stringify(line)}`)
  const want = stats?.connected ? /^connected/ : /^not connected/
  h.check('the connection line reflects the stats', !/connecting/.test(line) && want.test(line), line)
  h.check('the connection line does not repeat itself', !/^(.+) · \1$/.test(line), line)

  const ctl = serverCtl()
  if (ctl) {
    console.log('\n  the server goes away')
    ctl('kill')
    const gone = await p.page
      .waitForFunction(() => /reconnecting|not connected/.test(document.querySelector('.user-tile-sub')?.textContent ?? ''), null, { timeout: 30000 })
      .then(() => true)
      .catch(() => false)
    h.check('the line stops saying connected once the server is gone', gone, await tile())
    const hook = await p.hook()
    h.check('the debug hook agrees', hook?.phase !== 'connected' && hook?.stats?.connected === false, `phase=${hook?.phase} connected=${hook?.stats?.connected}`)

    ctl('start')
    const back = await p.page
      .waitForFunction(() => /^connected/.test(document.querySelector('.user-tile-sub')?.textContent?.trim() ?? ''), null, { timeout: 45000 })
      .then(() => true)
      .catch(() => false)
    h.check('it reads connected again once the server is back', back, await tile())
  } else {
    console.log('   (no E2E_SERVER_CTL: skipping the server-gone case)')
  }

  const errs = h.pageErrors(/WebTransport|connection|closed|session/i)
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('no unexpected browser errors', errs.length === 0, `${errs.length} errors`)
  await h.finish('the connection line tells the truth.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
