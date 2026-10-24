#!/usr/bin/env node
// Headless check of the audio lab (web/audio-lab.html): serves the web app with
// Vite, opens the lab in Chromium with a fake microphone, runs the loopback
// pipeline and asserts that frames were captured, encoded, decoded and played
// (playout stats plus a non-silent AnalyserNode on the speaker bus), then the
// automatic-audio path: RNNoise in a module worker, gain held over silence.
//
//   node src/audio/lab/lab-check.mjs            (from web/)
//   LAB_PORT=5199 node src/audio/lab/lab-check.mjs
//
// The page is opened on 127.0.0.1 because WebCodecs and AudioWorklet need a
// secure context, and plain http is only one on loopback.

import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const webDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

async function freePort() {
  if (process.env.LAB_PORT) return Number(process.env.LAB_PORT)
  return new Promise((ok, fail) => {
    const s = createServer()
    s.unref()
    s.on('error', fail)
    s.listen(0, '0.0.0.0', () => {
      const { port } = s.address()
      s.close(() => (port === 5173 || port === 4096 ? freePort().then(ok, fail) : ok(port)))
    })
  })
}

async function waitFor(url, ms) {
  const end = Date.now() + ms
  for (;;) {
    try {
      const r = await fetch(url)
      if (r.ok) return
    } catch {
      // not up yet
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${url}`)
    await new Promise((r) => setTimeout(r, 200))
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const failures = []
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === undefined ? '' : `: ${detail}`}`)
  if (!ok) failures.push(name)
}

const port = await freePort()
// Its own process group, so the whole tree goes when we are done.
const vite = spawn(resolve(webDir, 'node_modules/.bin/vite'), ['--host', '0.0.0.0', '--port', String(port), '--strictPort'], {
  cwd: webDir,
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: true,
})
const stopVite = () => {
  try {
    process.kill(-vite.pid, 'SIGTERM')
  } catch {
    // already gone
  }
}
process.on('exit', stopVite)
let viteLog = ''
vite.stdout.on('data', (d) => (viteLog += d))
vite.stderr.on('data', (d) => (viteLog += d))

let browser
try {
  const base = `http://127.0.0.1:${port}`
  await waitFor(`${base}/audio-lab.html`, 30_000)
  browser = await chromium.launch({
    headless: true,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  })
  const page = await browser.newPage()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e)))
  page.on('console', (m) => {
    if (m.type() === 'error') pageErrors.push(m.text())
  })
  await page.goto(`${base}/audio-lab.html`)
  await page.waitForFunction(() => !!window.__audioLab)

  const caps = await page.evaluate(() => ({
    encoder: typeof AudioEncoder !== 'undefined',
    decoder: typeof AudioDecoder !== 'undefined',
    worklet: typeof AudioWorkletNode !== 'undefined',
  }))
  check('WebCodecs and AudioWorklet available', caps.encoder && caps.decoder && caps.worklet, JSON.stringify(caps))

  // Phase 1: tone bursts through the VAD, over an impaired network.
  await page.evaluate(() =>
    window.__audioLab.start({
      source: 'bursts',
      mode: 'vad',
      auto: false,
      thresholdDb: -45,
      releaseMs: 200,
      lossPct: 5,
      jitterMs: 40,
      reorderPct: 5,
      dupPct: 3,
    }),
  )
  await sleep(7000)
  const a = await page.evaluate(() => structuredClone(window.__audioLab.state()))
  await page.evaluate(() => window.__audioLab.stop())
  console.log('phase 1 (bursts, VAD, 5% loss, 40 ms jitter):')
  console.log(
    JSON.stringify(
      { ...a, playback: a.playback, speaker: a.speaker, errors: a.errors },
      (k, v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v),
      1,
    ),
  )
  check('frames captured', a.framesCaptured > 300, a.framesCaptured)
  check('frames encoded', a.framesEncoded > 150, a.framesEncoded)
  check('gate closed between bursts (terminators sent)', a.terminators >= 3, a.terminators)
  check('frames decoded', (a.speaker?.framesDecoded ?? 0) > 120, a.speaker?.framesDecoded)
  check('losses marked by reorder', (a.speaker?.lost ?? 0) > 0, a.speaker?.lost)
  check('duplicates/late dropped', (a.speaker?.late ?? 0) > 0, a.speaker?.late)
  check('frames played', (a.playback?.framesPlayed ?? 0) > 120, a.playback?.framesPlayed)
  check('playout went through playing', a.playbackStates.includes('playing'), a.playbackStates.join(','))
  check('jitter measured and target raised', (a.playback?.targetMs ?? 0) > 40, a.playback?.targetMs)
  check('PLC concealed the losses', (a.playback?.concealedMs ?? 0) > 0, a.playback?.concealedMs)
  check('speaker output not silent', a.maxOutputDb > -40, `${a.maxOutputDb.toFixed(1)} dBFS`)
  check('no pipeline errors', a.errors.length === 0, a.errors.join('; '))

  // Phase 2: the fake microphone, gate held open, clean network.
  await page.evaluate(() =>
    window.__audioLab.start({ source: 'mic', mode: 'always', auto: false, lossPct: 0, jitterMs: 0, reorderPct: 0, dupPct: 0 }),
  )
  await sleep(4000)
  const b = await page.evaluate(() => structuredClone(window.__audioLab.state()))
  await page.evaluate(() => window.__audioLab.stop())
  console.log('phase 2 (fake microphone, always on, clean network):')
  console.log(
    JSON.stringify(
      { framesCaptured: b.framesCaptured, framesEncoded: b.framesEncoded, speaker: b.speaker, playback: b.playback, maxOutputDb: b.maxOutputDb, sampleRate: b.sampleRate },
      (k, v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v),
      1,
    ),
  )
  check('mic frames encoded', b.framesEncoded > 150, b.framesEncoded)
  check('mic frames decoded', (b.speaker?.framesDecoded ?? 0) > 150, b.speaker?.framesDecoded)
  check('mic frames played', (b.playback?.framesPlayed ?? 0) > 150, b.playback?.framesPlayed)
  check('clean network: nothing lost', (b.speaker?.lost ?? 0) === 0 && (b.playback?.underruns ?? 0) === 0)
  check('clean network: target at the floor', b.playback?.targetMs === 40, b.playback?.targetMs)
  check('mic output not silent', b.maxOutputDb > -50, `${b.maxOutputDb.toFixed(1)} dBFS`)

  // Phase 3: screen share audio in stereo, 440 Hz left and 660 Hz right.
  const st = await page.evaluate(() => window.__audioLab.stereo(3000))
  console.log('phase 3 (share audio, stereo: 440 Hz left, 660 Hz right):')
  console.log(JSON.stringify(st, (k, v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v), 1))
  check('stereo frames decoded and played', st.framesDecoded > 100 && st.framesPlayed > 100, `${st.framesDecoded}/${st.framesPlayed}`)
  check('left channel carries 440 Hz', Math.abs(st.leftHz - 440) < 10, `${st.leftHz.toFixed(1)} Hz`)
  check('right channel carries 660 Hz', Math.abs(st.rightHz - 660) < 10, `${st.rightHz.toFixed(1)} Hz`)
  check('channels kept apart (crosstalk under -30 dB)', st.leftCrossDb < -30 && st.rightCrossDb < -30, `${st.leftCrossDb.toFixed(1)} / ${st.rightCrossDb.toFixed(1)} dB`)
  check('no stereo pipeline errors', st.errors.length === 0, st.errors.join('; '))

  // Phase 4: automatic audio. RNNoise must load in a module Worker (where the
  // engine runs it), and silence must never raise the gain.
  const probe = await page.evaluate(() => window.__audioLab.probeWorkerDenoiser('rnnoise'))
  check('RNNoise loads and runs in a module worker', probe.ok, JSON.stringify(probe))
  check('RNNoise removes steady noise (10 dB or more)', probe.noiseDropDb >= 10, `${probe.noiseDropDb?.toFixed(1)} dB`)
  check('a second RNNoise made after the first has run also works', probe.secondOk === true, JSON.stringify(probe.secondOk))
  // DeepFilterNet, the other setting: its .wasm and 8 MB model load beside the
  // worker too, it removes noise, and it keeps up with real time with room to spare (3 ms
  // per frame on the dev box).
  const dfProbe = await page.evaluate(() => window.__audioLab.probeWorkerDenoiser('deepfilter'))
  check('DeepFilterNet loads and runs in a module worker', dfProbe.ok, JSON.stringify(dfProbe))
  check('DeepFilterNet removes steady noise (10 dB or more)', dfProbe.noiseDropDb >= 10, `${dfProbe.noiseDropDb?.toFixed(1)} dB`)
  check('DeepFilterNet takes under half of real time here', dfProbe.msPerFrame < 10, `${dfProbe.msPerFrame?.toFixed(2)} ms per 20 ms frame`)
  await page.evaluate(() =>
    window.__audioLab.start({ source: 'silence', mode: 'vad', auto: true, lossPct: 0, jitterMs: 0, reorderPct: 0, dupPct: 0 }),
  )
  await sleep(5000)
  const c = await page.evaluate(() => structuredClone(window.__audioLab.state()))
  await page.evaluate(() => window.__audioLab.stop())
  console.log('phase 4 (silence, automatic audio):')
  console.log(JSON.stringify({ framesCaptured: c.framesCaptured, rnnoise: c.rnnoise, auto: c.auto, maxGainDb: c.maxGainDb, errors: c.errors }, null, 1))
  check('RNNoise runs on the lab page', c.rnnoise === true)
  check('silent stretch captured', c.framesCaptured > 200, c.framesCaptured)
  check('gain never rises over silence', c.maxGainDb <= 0, c.maxGainDb)
  check('the gate stays shut on silence', c.framesSent === 0, c.framesSent)

  // Phase 5: automatic audio on the fake microphone, gate held: frames still flow.
  await page.evaluate(() =>
    window.__audioLab.start({ source: 'mic', mode: 'always', auto: true, lossPct: 0, jitterMs: 0, reorderPct: 0, dupPct: 0 }),
  )
  await sleep(4000)
  const d = await page.evaluate(() => structuredClone(window.__audioLab.state()))
  await page.evaluate(() => window.__audioLab.stop())
  console.log('phase 5 (fake microphone, automatic audio, always on):')
  console.log(JSON.stringify({ framesEncoded: d.framesEncoded, rnnoise: d.rnnoise, auto: d.auto, maxGainDb: d.maxGainDb }, null, 1))
  check('auto: mic frames encoded through RNNoise', d.rnnoise && d.framesEncoded > 150, d.framesEncoded)
  check('auto: no pipeline errors', d.errors.length === 0, d.errors.join('; '))
  check('no page errors', pageErrors.length === 0, pageErrors.join('; '))
} catch (e) {
  console.error(e)
  console.error(viteLog)
  failures.push('exception')
} finally {
  await browser?.close()
  stopVite()
}

if (failures.length) {
  console.log(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nall audio lab checks passed')
process.exit(0)
