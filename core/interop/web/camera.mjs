// A real browser and core/neo-client show each other a camera through the
// server under test, over both transport combinations. The Rust peer
// (examples/camera_peer.rs) sends the real VP9 fixtures of
// server/internal/vp9/testdata as its camera and prints what it receives of
// the browser's camera; the browser decodes and draws the Rust camera, and
// sends its own fake device through its encoder.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { sessionOf } from '../../../web/integration/e2ee-checks.mjs'
import { Harness, parseArgs, RUN, sleep, within } from '../../../web/integration/harness.mjs'

const args = { ...parseArgs(), voices: ['alice'] }
const expectedTransport = { quic: 1, relay: 2 }
const POINTS = [
  [0.2, 0.2],
  [0.5, 0.5],
  [0.8, 0.8],
  [0.3, 0.7],
  [0.7, 0.3],
]

function launchPeer(path, address, name, transport, browserSession) {
  const process = spawn(path, [address, name, transport, String(browserSession)], { stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = createInterface({ input: process.stdout })
  const seen = { connected: null, started: null, viewer: null, frames: [], sent: null }
  let diagnostic = ''
  let code = null
  const completed = new Promise((resolve) => {
    process.once('error', (error) => {
      diagnostic += String(error)
      resolve({ error })
    })
    process.once('close', (exitCode, signal) => {
      code = exitCode ?? signal
      resolve({ code })
    })
  })
  process.stdin.on('error', () => undefined)
  process.stderr.on('data', (data) => {
    diagnostic += data.toString()
  })
  lines.on('line', (line) => {
    const [kind, ...v] = line.split(' ')
    const n = v.map(Number)
    if (kind === 'connected') seen.connected = { session: n[0], transport: n[1] }
    if (kind === 'started') seen.started = { share: n[0], width: n[1], height: n[2] }
    if (kind === 'viewer') seen.viewer = { session: n[0], share: n[1], width: n[2], height: n[3] }
    if (kind === 'frame') seen.frames.push({ sender: n[0], share: n[1], key: n[2] === 1, width: n[3], height: n[4], temporal: n[5], length: n[6] })
    if (kind === 'sent') seen.sent = { keys: n[0], deltas: n[1] }
  })
  return {
    seen,
    async wait(read, ms) {
      const deadline = Date.now() + ms
      while (Date.now() < deadline && code === null) {
        const value = read(seen)
        if (value) return value
        await sleep(100)
      }
      const value = read(seen)
      if (value) return value
      throw new Error(`Rust peer timed out or exited (${code ?? 'running'}): ${diagnostic.trim()}`)
    },
    async close() {
      process.stdin.end('\n')
      const result = await within(completed, 6000, 'Rust peer exit').catch(async (error) => {
        process.kill('SIGKILL')
        await completed
        throw error
      })
      if (result.code !== 0) throw new Error(`Rust peer exited: ${diagnostic.trim() || result.code || result.error}`)
    },
  }
}

const camera = (p) =>
  p.page.evaluate(() => {
    const c = window.__mumbleNeo?.camera
    if (!c) return null
    const { local, viewers, subscriptions } = c
    return JSON.parse(JSON.stringify({ local, viewers, subscriptions }))
  })

async function until(f, ms = 15000, every = 200) {
  const deadline = Date.now() + ms
  let last
  for (;;) {
    last = await f()
    if (last || Date.now() > deadline) return last
    await sleep(every)
  }
}

async function exercise(h, webTransport, rustTransport) {
  const tag = `${webTransport}-web ${rustTransport}-rust`
  const web = await h.join({ name: `ts-${webTransport}-${RUN}`, voice: 'alice', query: `?transport=${webTransport}` })
  if (!(await h.connected(web))) throw new Error('browser did not connect')
  const browserSession = await sessionOf(web, web.name)
  if (!browserSession) throw new Error('browser session was absent from its own roster')
  const rust = launchPeer(process.env.NEO_CAMERA_PEER, new URL(h.url).host, `rs-${rustTransport}-${RUN}`, rustTransport, browserSession)
  try {
    const ready = await rust.wait((s) => s.connected, args.timeout)
    h.check(`${tag}: Rust joined on the requested transport`, ready.session > 0 && ready.transport === expectedTransport[rustTransport], rustTransport)
    const used = await until(async () => ((await web.stats())?.transport === webTransport ? webTransport : null), 5000)
    h.check(`${tag}: TypeScript used the requested transport`, used === webTransport, `wanted ${webTransport}, now ${(await web.stats())?.transport}`)
    const started = await rust.wait((s) => s.started, args.timeout)
    h.check(`${tag}: the server accepted the Rust camera`, started.share > 0 && started.width === 320 && started.height === 180, JSON.stringify(started))

    // The browser decodes and draws the Rust camera, a real picture.
    const first = await until(async () => (await camera(web))?.viewers?.[ready.session])
    h.check(`${tag}: the browser opened a viewer for the Rust camera`, Boolean(first))
    const drawn = await until(async () => {
      const a = (await camera(web))?.viewers?.[ready.session]?.framesRendered ?? 0
      await sleep(1500)
      const b = (await camera(web))?.viewers?.[ready.session]?.framesRendered ?? 0
      return b > a && b > 10 ? { a, b } : null
    }, 25000)
    h.check(`${tag}: the browser keeps decoding the Rust camera`, Boolean(drawn), drawn ? `${drawn.a} -> ${drawn.b}` : 'no frames')
    const px = await until(async () => {
      const p = await web.page.evaluate(([s, pts]) => window.__mumbleNeo?.camera?.samplePixels(s, pts) ?? null, [ready.session, POINTS])
      if (!p || p.length === 0) return null
      const lum = p.map((c) => c[0] + c[1] + c[2])
      return Math.max(...p.map((c) => Math.max(c[0], c[1], c[2]))) > 40 && Math.max(...lum) - Math.min(...lum) > 30 ? p : null
    }, 15000)
    h.check(`${tag}: the Rust camera's picture is not black or flat`, Boolean(px), px ? px.map((c) => c.slice(0, 3).join(',')).join(' | ') : 'no picture')

    // The Rust peer receives the browser's camera.
    await web.page.locator('[data-camera-toggle]').first().click()
    const live = await until(async () => ((await camera(web))?.local?.phase === 'live' ? (await camera(web)).local : null), 20000)
    h.check(`${tag}: the browser's camera went live`, Boolean(live), JSON.stringify(live))
    const got = await rust.wait((s) => (s.frames.length >= 3 && s.frames.some((f) => f.key) ? s.frames : null), 25000).catch(() => null)
    h.check(`${tag}: Rust received the browser's camera: keyframes and later frames`, Boolean(got), got ? `${got.length} lines, ${got[0].width}x${got[0].height}` : JSON.stringify(rust.seen.frames))
    h.check(`${tag}: its frames are the browser's share`, Boolean(got) && got.every((f) => f.sender === browserSession && f.share === live?.shareId) && got.every((f) => f.length > 0), got ? JSON.stringify(got[0]) : '')
    const viewer = await rust.wait((s) => s.viewer, 5000).catch(() => null)
    h.check(`${tag}: Rust opened a viewer for the browser camera`, viewer?.session === browserSession, JSON.stringify(viewer))

    // The browser turns it off: both sides let go cleanly.
    await web.page.locator('[data-camera-toggle]').first().click()
    const idle = await until(async () => ((await camera(web))?.local?.phase === 'idle' ? true : null), 10000)
    h.check(`${tag}: the browser's camera turned off`, Boolean(idle))
  } finally {
    await rust.close()
  }
  const sent = rust.seen.sent
  h.check(`${tag}: Rust sent keyframes and deltas the server relayed`, Boolean(sent) && sent.keys >= 1 && sent.deltas >= 10, JSON.stringify(sent))
  const errors = web.errors.filter((error) => !/favicon|net::ERR_|certificate/i.test(error))
  h.check(`${tag}: the browser reports no application errors`, errors.length === 0, errors.join('\n'))
  await web.close()
}

async function main() {
  if (!process.env.NEO_CAMERA_PEER) throw new Error('run this test through core/interop/web/camera.sh')
  const h = new Harness(args)
  await h.requireServer()
  try {
    await exercise(h, 'quic', 'relay')
    await exercise(h, 'relay', 'quic')
    await h.finish('Rust and TypeScript exchanged cameras over both transport combinations.')
  } catch (error) {
    await h.cleanup()
    throw error
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
