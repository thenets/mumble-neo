/**
 * The quick end-to-end check: two real browsers join a mumble-neo server and
 * voice crosses between them.
 *
 * Proves the whole chain at the counter level: WebCodecs Opus in the engine
 * worker, WebTransport datagrams, the server's router, and the other browser's
 * decoder. integration/voice-e2e.mjs goes further and identifies *whose* voice
 * came out, by frequency; this one is the fast smoke test.
 *
 * Asserts, for both browsers: the debug hook says connected over webtransport,
 * datagramsRecv > 0 with a speaker decoding, both names are in .members, and
 * the rail shows the server's name (.rail-title).
 *
 * Usage:
 *   node e2e.mjs [--url https://host:port/] [--timeout 30000]
 *   E2E_TARGET=../e2e.mjs integration/run.sh       (make e2e: owns the server)
 * Exits 2 when nothing answers, so CI can treat that as a skip.
 */
import { Harness, parseArgs, RUN, sleep } from './integration/harness.mjs'

const args = { ...parseArgs(), voices: ['alice', 'bob'] }

async function main() {
  const h = new Harness(args)
  await h.requireServer()
  console.log(`E2E against ${h.url}`)

  const a = await h.join({ name: `alice${RUN}`, voice: 'alice' })
  const b = await h.join({ name: `bob${RUN}`, voice: 'bob' })

  const waitForVoice = async (peer) => {
    const deadline = Date.now() + args.timeout
    let hook = null
    while (Date.now() < deadline) {
      hook = await peer.hook()
      const decoding = Object.values(hook?.speakers ?? {}).some((s) => s.framesDecoded > 0)
      if (hook?.stats?.connected && hook.stats.datagramsRecv > 0 && decoding) break
      await sleep(500)
    }
    return hook
  }
  const [ha, hb] = await Promise.all([waitForVoice(a), waitForVoice(b)])

  for (const [peer, hook, other] of [[a, ha, b], [b, hb, a]]) {
    const s = hook?.stats
    h.check(`${peer.name} is connected over webtransport`, hook?.phase === 'connected' && s?.connected && s.transport === 'webtransport', `phase=${hook?.phase}`)
    const decoded = Object.values(hook?.speakers ?? {}).reduce((n, x) => n + x.framesDecoded, 0)
    h.check(`${peer.name} received voice from ${other.name}`, (s?.datagramsRecv ?? 0) > 0 && decoded > 0, `datagramsRecv=${s?.datagramsRecv} framesDecoded=${decoded}`)
    const r = await h.seesAll(peer, [peer.name, other.name], 10000)
    h.check(`${peer.name}'s member list shows both names`, r.ok)
  }

  const rail = (await a.page.innerText('.rail-title').catch(() => '')).trim()
  h.check('the rail shows the server name', rail.length > 0, rail || '(none)')

  const errs = h.pageErrors()
  for (const e of errs.slice(0, 8)) console.log(`   ! ${e}`)
  h.check('neither browser logged an error', errs.length === 0, `${errs.length} errors`)

  await h.finish('Opus crossed browser -> WebTransport -> mumble-neo -> browser, both ways.')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
