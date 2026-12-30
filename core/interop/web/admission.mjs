// Admission, a full server and replacement, with a real browser and
// core/neo-client on both transports. The server runs with -max-users 4
// (core/interop/web/admission.sh), and the same suite runs against the Go
// server (NEO_SERVER_BIN=server/bin/mumble-neo): the answers must agree.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { Harness, parseArgs, RUN, sleep, within } from '../../../web/integration/harness.mjs'

const args = parseArgs()
const REMOVE_REPLACED = 4

function launchPeer(address, name, transport, seed) {
  const argv = [address, name, transport]
  if (seed !== undefined) argv.push(String(seed))
  const child = spawn(process.env.NEO_POST_JOIN_PEER, argv, { stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = []
  let diagnostic = ''
  let code = null
  const exited = new Promise((resolve) => {
    child.once('error', (error) => {
      diagnostic += String(error)
      resolve({ code: -1 })
    })
    child.once('close', (exitCode, signal) => {
      code = exitCode ?? signal
      resolve({ code })
    })
  })
  child.stdin.on('error', () => undefined)
  child.stderr.on('data', (data) => {
    diagnostic += data.toString()
  })
  createInterface({ input: child.stdout }).on('line', (line) => lines.push(line))
  return {
    name,
    lines,
    exited,
    diagnostic: () => diagnostic.trim(),
    send: (line) => child.stdin.write(`${line}\n`),
    async wait(test, ms, from = 0) {
      const deadline = Date.now() + ms
      while (Date.now() < deadline) {
        const hit = lines.slice(from).find(test)
        if (hit) return hit
        if (code !== null) break
        await sleep(100)
      }
      throw new Error(`peer ${name} timed out or exited (${code ?? 'running'}): ${diagnostic.trim()}; saw ${lines.slice(from).join(' | ')}`)
    },
    async joined(ms) {
      const line = await this.wait((l) => l.startsWith('connected '), ms)
      return Number(line.split(' ')[1])
    },
    async close() {
      child.stdin.write('quit\n')
      child.stdin.end()
      await within(exited, 5000, `${name} exit`).catch(() => child.kill('SIGKILL'))
    },
  }
}

async function main() {
  if (!process.env.NEO_POST_JOIN_PEER) throw new Error('run this test through core/interop/web/admission.sh')
  const h = new Harness(args)
  await h.requireServer()
  const address = new URL(h.url).host
  const peers = []
  const peer = (name, transport, seed) => {
    const p = launchPeer(address, `${name}-${RUN}`, transport, seed)
    peers.push(p)
    return p
  }
  let web
  try {
    web = await h.join({ name: `web-${RUN}`, query: '?transport=quic' })
    if (!(await h.connected(web))) throw new Error('browser did not connect')

    // Three Rust peers fill the server (max-users 4 with the browser).
    const r1 = peer('r1', 'relay', 1)
    const r2 = peer('r2', 'quic', 2)
    const r3 = peer('r3', 'relay', 3)
    const s1 = await r1.joined(args.timeout)
    const s2 = await r2.joined(args.timeout)
    await r3.joined(args.timeout)
    const seen = await h.seesAll(web, [r1.name, r2.name, r3.name])
    h.check('a browser and three Rust clients are on the server, on both transports', seen.ok, seen.seen.replace(/\s+/g, ' '))

    // Full: strangers are refused on either transport.
    for (const transport of ['quic', 'relay']) {
      const stranger = peer(`x${transport}`, transport)
      const result = await within(stranger.exited, 30000, 'refused peer exit')
      h.check(`a stranger on ${transport} is refused: the server is full`, result.code !== 0 && /server-full/.test(stranger.diagnostic()), stranger.diagnostic())
    }
    const stillSeen = await h.seesAll(web, [r1.name, r2.name, r3.name])
    h.check('the refused clients never appear in the roster', stillSeen.ok && !stillSeen.seen.includes('xquic') && !stillSeen.seen.includes('xrelay'), stillSeen.seen.replace(/\s+/g, ' '))

    // Replacement at capacity: the same key comes back, the server is full, and
    // it is admitted; the others are told why the old session went.
    const mark3 = r3.lines.length
    const r1b = peer('r1b', 'relay', 1)
    await r1b.joined(args.timeout)
    const goneByReplace = await r3.wait((l) => l.startsWith(`left ${s1} `), 8000, mark3).catch((e) => e.message)
    h.check('the replaced session is announced as REPLACED with its message', goneByReplace === `left ${s1} ${REMOVE_REPLACED} connected again from elsewhere`, goneByReplace)
    const oldExit = await within(r1.exited, 10000, 'replaced peer exit')
    h.check('the replaced client is told it was replaced', oldExit.code !== 0 && /session-replaced/.test(r1.diagnostic()), r1.diagnostic())
    const nowSeen = await h.seesAll(web, [r1b.name, r2.name, r3.name])
    h.check('the browser lists the replacement and not the replaced name', nowSeen.ok && !nowSeen.seen.includes(`${r1.name}\n`) && nowSeen.seen.includes(r1b.name), nowSeen.seen.replace(/\s+/g, ' '))

    // The same on QUIC.
    const mark3b = r3.lines.length
    const r2b = peer('r2b', 'quic', 2)
    await r2b.joined(args.timeout)
    const goneQuic = await r3.wait((l) => l.startsWith(`left ${s2} `), 8000, mark3b).catch((e) => e.message)
    h.check('a QUIC replacement is announced the same way', goneQuic === `left ${s2} ${REMOVE_REPLACED} connected again from elsewhere`, goneQuic)

    // Permissions right after the join (recorded from the Go server).
    const mark = r2b.lines.length
    r2b.send('perm 0')
    const perm = await r2b.wait((l) => l.startsWith('perm 0 '), 8000, mark).catch((e) => e.message)
    h.check('permissions after the join are the default set', perm === 'perm 0 134758158', perm)

    const errors = web.errors.filter((error) => !/favicon|net::ERR_|certificate/i.test(error))
    h.check('browser reports no application errors', errors.length === 0, errors.join('\n'))
    await h.finish('A browser and core/neo-client agreed on admission, a full server and replacement on both transports.')
  } catch (error) {
    await h.cleanup()
    throw error
  } finally {
    for (const p of peers) await p.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
