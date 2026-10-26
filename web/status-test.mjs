/**
 * The connection card at the foot of the channel rail (.conv-conn), and the
 * line under your name in the voice bar (.user-tile-sub): your channel (no
 * role for a plain guest), its tooltip carrying the connection state.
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
  // Wait for the first stats. Not h.statsFlowing: that also wants datagrams
  // received, and alone in the channel with no voice this one receives none,
  // so it always ran out its 15 s.
  await p.page
    .waitForFunction(() => {
      const s = window.__mumbleNeo?.stats
      return s?.connected && s.datagramsSent > 0
    }, null, { timeout: 15000 })
    .catch(() => undefined)
  await sleep(1500)

  const tile = () => p.page.locator('.conv-conn').innerText().then((t) => t.replace(/\s+/g, ' ').trim()).catch(() => '')
  const stats = await p.stats()
  const line = await tile()
  console.log(`   stats.connected=${stats?.connected}, card reads ${JSON.stringify(line)}`)
  const want = stats?.connected ? /^connected/i : /^not connected/i
  h.check('the connection line reflects the stats', !/connecting/.test(line) && want.test(line), line)
  h.check('the connection line does not repeat itself', !/^(.+) · \1$/i.test(line), line)

  const here = ((await p.page.locator('[aria-current=location] .channel-name').first().innerText().catch(() => '')) ?? '').trim()
  const sub = p.page.locator('.user-tile-sub')
  const subText = ((await sub.innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim()
  h.check('the voice bar names your channel, no role for a guest', here !== '' && subText === here, `${JSON.stringify(subText)} vs ${JSON.stringify(here)}`)
  const subTitle = (await sub.getAttribute('title').catch(() => '')) ?? ''
  h.check('its tooltip carries the connection state', /^Connected/.test(subTitle), JSON.stringify(subTitle.slice(0, 60)))

  const ctl = serverCtl()
  if (ctl) {
    console.log('\n  the server goes away')
    ctl('kill')
    const gone = await p.page
      .waitForFunction(() => /reconnecting|not connected/i.test(document.querySelector('.conv-conn')?.textContent ?? ''), null, { timeout: 30000 })
      .then(() => true)
      .catch(() => false)
    h.check('the line stops saying connected once the server is gone', gone, await tile())
    const subGone = ((await sub.innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ').trim()
    h.check('the voice bar shows the connection state instead of your channel', /reconnecting|not connected/.test(subGone), subGone)
    const hook = await p.hook()
    h.check('the debug hook agrees', hook?.phase !== 'connected' && hook?.stats?.connected === false, `phase=${hook?.phase} connected=${hook?.stats?.connected}`)

    ctl('start')
    const back = await p.page
      .waitForFunction(() => /^connected/i.test(document.querySelector('.conv-conn')?.textContent?.trim() ?? ''), null, { timeout: 45000 })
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
