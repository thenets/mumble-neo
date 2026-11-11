/**
 * A lost server is survived without reloading the page.
 *
 * Two people are talking. Then:
 *   1. the server process is frozen (SIGSTOP): both pages must notice, show
 *      the .connection-banner, and the debug hook must stop saying connected;
 *      then it is thawed (SIGCONT) and voice must be heard again;
 *   2. the server is killed and started again (same port, same data
 *      directory, so the same certificate hashes): same again;
 *   3. a third browser joins and is closed, three times: each time it must
 *      leave the server within 5 s, and a new browser then joins with its
 *      name.
 *
 * "Without a reload" is checked with a marker set on window before the
 * outage: a reload would drop it.
 *
 * Needs run.sh's server control (E2E_SERVER_CTL).
 * Usage: E2E_TARGET=reconnect-e2e.mjs web/integration/run.sh   (make e2e-reconnect)
 */
import { Harness, parseArgs, RUN, serverCtl, sleep } from './harness.mjs'
import { e2eeStats } from './e2ee-checks.mjs'

const args = { ...parseArgs(), voices: ['alice', 'bob'] }

async function main() {
  const h = new Harness(args)
  await h.requireServer()
  const ctl = serverCtl()
  if (!ctl) {
    console.error('SKIP: reconnect-e2e needs E2E_SERVER_CTL; run it through web/integration/run.sh')
    process.exit(2)
  }
  console.log(`reconnect test against ${h.url}`)

  const alice = await h.join({ name: `alice${RUN}`, voice: 'alice' })
  const bob = await h.join({ name: `bob${RUN}`, voice: 'bob' })
  for (const p of [alice, bob]) await p.page.evaluate(() => (window.__neoMarker = 'still here'))

  const heard = await h.hearPeer(alice, bob, args.settle)
  h.check(`before: ${alice.name} hears ${bob.name}`, heard.heard)

  const outage = async (label, down, up) => {
    console.log(`\n  ${label}`)
    down()
    for (const p of [alice, bob]) {
      const banner = await p.page.waitForSelector('.connection-banner', { timeout: 60000 }).then((e) => e.innerText()).catch(() => '')
      h.check(`${p.name} shows the connection banner`, !!banner, banner.replace(/\s+/g, ' ').slice(0, 90))
      const hook = await p.hook()
      h.check(`${p.name}'s debug hook stops saying connected`, hook?.phase !== 'connected' && hook?.stats?.connected === false, `phase=${hook?.phase}`)
    }
    const t0 = Date.now()
    up()
    for (const p of [alice, bob]) {
      const back = await h.connected(p, 60000)
      h.check(`${p.name} reconnects by itself`, back, back ? `${((Date.now() - t0) / 1000).toFixed(1)} s after the server came back` : '')
      const gone = await p.page.waitForSelector('.connection-banner', { state: 'detached', timeout: 10000 }).then(() => true).catch(() => false)
      h.check(`${p.name}'s banner goes away`, gone)
      h.check(`${p.name}'s page was not reloaded`, (await p.page.evaluate(() => window.__neoMarker)) === 'still here')
    }
    const r = await h.seesAll(alice, [bob.name])
    h.check(`${alice.name} sees ${bob.name} again`, r.ok)
    const a = await h.hearPeer(alice, bob, args.settle)
    h.check(`${alice.name} hears ${bob.name} again`, a.heard, a.heard ? `${a.peakHz} Hz in session ${a.session}` : '')
    const b = await h.hearPeer(bob, alice, args.settle)
    h.check(`${bob.name} hears ${alice.name} again`, b.heard, b.heard ? `${b.peakHz} Hz in session ${b.session}` : '')
    // A reconnect is a new connection: new agreement keys, new sender keys.
    // The counters start again at zero and reach the debug hook once a
    // second, so bob can already hear alice while the hook still shows the
    // new session's zeros: wait (up to 5 s) for them to catch up.
    await bob.page
      .waitForFunction(() => {
        const e = window.__mumbleNeo?.stats?.e2ee
        return e && e.keysReceived > 0 && e.framesOpened > 0
      }, null, { timeout: 5000 })
      .catch(() => undefined)
    const e = await e2eeStats(bob)
    h.check(`${bob.name} decrypts ${alice.name}'s new keys after the reconnect`, e && e.keysReceived > 0 && e.framesOpened > 0 && e.authFailed === 0, e ? `keys ${e.keysReceived}, opened ${e.framesOpened}` : 'no stats')
  }

  await outage(
    'the server freezes (SIGSTOP), then thaws',
    () => ctl('stop'),
    () => ctl('cont'),
  )
  await outage(
    'the server is killed, then started again',
    () => ctl('kill'),
    () => ctl('start'),
  )

  // A peer the harness closes leaves the server at once, so its name is free
  // for the next join. Closing only the browser (CDP Browser.close,
  // which skips unload) raced the network stack's shutdown: about one close
  // in three never reached the server, and the session stayed until the QUIC
  // idle timeout (30 s), holding the name; a join with it got "name in use".
  // A few rounds, since a lost close is a race.
  console.log('\n  a closed peer leaves at once, and its name can be taken again')
  const name = `carol${RUN}`
  for (let round = 1; round <= 3; round++) {
    const carol = await h.join({ name })
    await h.seesAll(alice, [name])
    const t0 = Date.now()
    await carol.close()
    h.peers = h.peers.filter((p) => p !== carol)
    const left = await alice.page
      .waitForFunction((n) => !(window.mumbleNeo?.getUsers() ?? []).some((u) => u.name === n), name, { timeout: 5000, polling: 100 })
      .then(() => true)
      .catch(() => false)
    h.check(`round ${round}: ${name} leaves within 5 s of closing`, left, left ? `${((Date.now() - t0) / 1000).toFixed(1)} s` : 'still listed after 5 s')
    if (!left) break
  }
  const again = await h.join({ name, wait: false })
  const joined = await again.page.waitForSelector('.workspace', { timeout: 15000 }).then(() => true).catch(() => false)
  h.check(`a new browser joins as ${name}`, joined)

  const errs = h.pageErrors(/WebTransport|connection|closed|session|stream|reset|timed out|abort/i)
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('no unexpected browser errors', errs.length === 0, `${errs.length} errors`)
  await h.finish('both outages were survived without a reload, and voice came back.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
