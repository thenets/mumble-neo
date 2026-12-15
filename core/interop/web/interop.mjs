import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { checkServerSawCiphertext, e2eeStats, sessionOf } from '../../../web/integration/e2ee-checks.mjs'
import { Harness, parseArgs, RUN, sleep, within } from '../../../web/integration/harness.mjs'
import { SIGNATURES } from '../../../web/integration/wav.mjs'

const args = { ...parseArgs(), voices: ['alice'] }
const packetCount = 100
const expectedTransport = { quic: 1, relay: 2 }

// Create actual 20 ms Opus packets for the Rust peer without adding an audio
// library to the protocol core. The browser under test receives this fixture
// only through the server and its regular encrypted voice playback pipeline.
async function encodeTone(frequencies) {
  const packets = []
  const encoder = new AudioEncoder({
    output(chunk) {
      const bytes = new Uint8Array(chunk.byteLength)
      chunk.copyTo(bytes)
      packets.push(Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(''))
    },
    error(error) {
      console.error(String(error))
    },
  })
  try {
    encoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 40000, opus: { frameDuration: 20000 } })
    for (let n = 0; n < 50; n++) {
      const data = new Float32Array(960)
      for (let i = 0; i < data.length; i++) {
        data[i] = frequencies.reduce((mixed, hz) => mixed + 0.16 * Math.sin((2 * Math.PI * hz * (n * 960 + i)) / 48000), 0)
      }
      const frame = new AudioData({ data, format: 'f32-planar', numberOfChannels: 1, numberOfFrames: data.length, sampleRate: 48000, timestamp: n * 20000 })
      encoder.encode(frame)
      frame.close()
    }
    await encoder.flush()
  } finally {
    if (encoder.state !== 'closed') encoder.close()
  }
  return packets
}

// Decode exactly the payloads that the Rust peer's on_voice equivalent receives.
// A strong peak at a browser fixture frequency proves actual content arrived.
async function measureRustCapture({ packets, frequencies }) {
  const scores = []
  let failure
  const decoder = new AudioDecoder({
    output(frame) {
      const samples = new Float32Array(frame.numberOfFrames)
      frame.copyTo(samples, { planeIndex: 0, format: 'f32-planar' })
      frame.close()
      if (samples.length < 480) return
      function magnitude(hz) {
        const step = (2 * Math.PI * hz) / 48000
        let real = 0
        let imaginary = 0
        for (let i = 0; i < samples.length; i++) {
          real += samples[i] * Math.cos(step * i)
          imaginary += samples[i] * Math.sin(step * i)
        }
        return Math.hypot(real, imaginary)
      }
      scores.push(
        Math.max(
          ...frequencies.map((hz) => {
            const noise = [-200, -150, -100, 100, 150, 200].map((offset) => magnitude(hz + offset)).sort((a, b) => a - b)
            return magnitude(hz) / Math.max(0.05, (noise[2] + noise[3]) / 2)
          }),
        ),
      )
    },
    error(error) {
      failure = String(error)
    },
  })
  try {
    decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 })
    packets.forEach((hex, i) => {
      const data = Uint8Array.from(hex.match(/../g), (byte) => Number.parseInt(byte, 16))
      decoder.decode(new EncodedAudioChunk({ data, timestamp: i * 20000, type: 'key' }))
    })
    await decoder.flush()
  } finally {
    if (decoder.state !== 'closed') decoder.close()
  }
  if (failure) throw new Error(failure)
  const clear = scores.filter((ratio) => ratio >= 6).length
  return { clear, decoded: scores.length }
}

function launchPeer(path, address, name, transport, browserSession, packetFile) {
  const process = spawn(path, [address, name, transport, String(browserSession), packetFile], { stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = createInterface({ input: process.stdout })
  const packets = []
  let ready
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
    const [kind, sender, value] = line.split(' ')
    if (kind === 'connected') ready = { session: Number(sender), transport: Number(value) }
    if (kind === 'opus' && Number(sender) === browserSession && /^[0-9a-f]+$/.test(value) && packets.length < packetCount) packets.push(value)
  })
  return {
    async wait(read, ms) {
      const deadline = Date.now() + ms
      while (Date.now() < deadline && code === null) {
        const value = read(ready, packets)
        if (value) return value
        await sleep(100)
      }
      throw new Error(`Rust peer timed out or exited (${code ?? 'running'}): ${diagnostic.trim()}`)
    },
    async close() {
      process.stdin.end()
      const result = await within(completed, 4500, 'Rust peer exit').catch(async (error) => {
        process.kill('SIGKILL')
        await completed
        throw error
      })
      if (result.code !== 0) throw new Error(`Rust peer exited: ${diagnostic.trim() || result.code || result.error}`)
    },
  }
}

async function exercise(h, webTransport, rustTransport) {
  const web = await h.join({ name: `typescript-${webTransport}-${RUN}`, voice: 'alice', query: `?transport=${webTransport}` })
  if (!(await h.connected(web))) throw new Error('browser did not connect')
  const browserSession = await sessionOf(web, web.name)
  if (!browserSession) throw new Error('browser session was absent from its own roster')
  const native = { name: `rust-${rustTransport}-${RUN}`, voice: 'bob', signature: SIGNATURES.bob }
  const fixture = await web.page.evaluate(encodeTone, native.signature)
  if (fixture.length < 25) throw new Error('Opus encoder produced too few fixture packets')
  const packetFile = join(h.dir, `${native.name}.opus.hex`)
  writeFileSync(packetFile, fixture.join('\n') + '\n')
  const rust = launchPeer(process.env.NEO_WEB_PEER, new URL(h.url).host, native.name, rustTransport, browserSession, packetFile)
  let nativeSession
  try {
    const ready = await rust.wait((status) => status, args.timeout)
    nativeSession = ready.session
    h.check('Rust joined on the requested transport', ready.session > 0 && ready.transport === expectedTransport[rustTransport], rustTransport)
    const [heard, captured] = await Promise.all([
      h.hearPeer(web, native, args.settle, { stage: 'pre' }),
      rust.wait((_, packets) => (packets.length === packetCount ? [...packets] : null), args.settle),
    ])
    h.check('TypeScript used the requested transport', (await web.stats())?.transport === webTransport, webTransport)
    h.check('TypeScript decrypted and played the Rust fixture in the Rust session', heard.heard && heard.session === ready.session, `${heard.peakHz} Hz`)
    const measured = await web.page.evaluate(measureRustCapture, { packets: captured, frequencies: web.signature })
    h.check('Rust decrypted the browser microphone fixture', measured.decoded >= 90 && measured.clear >= 12, `${measured.clear}/${measured.decoded} frames contain the fixture tone`)
    const stats = await e2eeStats(web)
    h.check('TypeScript authenticated Rust voice without replay or authentication errors', stats?.framesOpened > 0 && stats.authFailed === 0 && stats.replayed === 0)
  } finally {
    await rust.close()
  }
  h.check('server capture was available for Rust voice', await checkServerSawCiphertext(h, web, native, nativeSession, { max: 24 }))
  h.check('server capture was available for browser voice', await checkServerSawCiphertext(h, web, web, browserSession, { max: 24 }))
  const errors = web.errors.filter((error) => !/favicon|net::ERR_|certificate/i.test(error))
  h.check('browser reports no application errors', errors.length === 0, errors.join('\n'))
  await web.close()
}

async function main() {
  if (!process.env.NEO_WEB_PEER || !process.env.E2E_VOICE_TAP) throw new Error('run this test through core/interop/web/run.sh')
  const h = new Harness(args)
  await h.requireServer()
  try {
    await exercise(h, 'quic', 'relay')
    await exercise(h, 'relay', 'quic')
    await h.finish('Rust and TypeScript exchanged authenticated audio over both transport combinations.')
  } catch (error) {
    await h.cleanup()
    throw error
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
