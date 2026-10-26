/**
 * Speaker-output scenarios: what actually comes out of the speakers.
 *
 * tap.mjs measures each speaker's 'neo-playback' worklet from inside the page,
 * which proves the decode path and says nothing about the output: an
 * AudioContext that stays suspended for want of a user gesture, or one routed
 * (AudioContext.setSinkId) to a device that is silent, produce perfect worklet
 * output and no sound. Those are exactly what a user reports as "I hear
 * nobody", and neither is visible from inside the page.
 *
 * So this drives a headed Chromium whose output is a PulseAudio null sink (see
 * speaker-container.sh), records the sink's monitor, and asks which of the
 * known fixture tones are in the WAV (speaker-audio.mjs).
 *
 * The listener is launched *without* --autoplay-policy=no-user-gesture-required
 * and without fake media devices (those replace Chromium's whole AudioManager,
 * output included); its microphone is PulseAudio's null source. The only gesture
 * is the real click on Join. Talkers use fake capture devices with their own
 * fixture files and --mute-audio, so they cannot contribute to the recording
 * (talker-output-is-silent proves that).
 *
 * Scenarios:
 *   element-tone             the harness: one <audio> element's 1 kHz tone is audible
 *   talker-output-is-silent  the control: a talker browser renders nothing
 *   app-one-talker           the app: one speaker is audible
 *   app-two-talkers          two speakers at once, both audible
 *   app-four-talkers         four speakers at once, each audible at its own tone
 *   app-late-talker          a speaker who starts after the listener joined
 *   app-no-gesture           the listener joined from script, no click
 *   app-deafen               the control: audible, then the listener deafens -> quiet tail
 *   app-output-device        picking an output device mid-conversation (setSinkId) keeps it audible
 *
 * Usage (inside the container; speaker-e2e.sh runs it):
 *   node speaker-e2e.mjs drive    --scenario NAME --url URL --out DIR
 *   node speaker-e2e.mjs analyse  --scenario NAME --out DIR --recording WAV
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { chromium } from 'playwright'

import { writeVoices, render, wav, SIGNATURES } from './wav.mjs'
import { initScript, SPEAKERS } from './tap.mjs'
import { analyse, readWav } from './speaker-audio.mjs'

/** The browser whose output is recorded: real output, real (null) capture, no autoplay override. */
const SPEAKER_ARGS = ['--no-sandbox', '--disable-dev-shm-usage', '--use-fake-ui-for-media-stream']

/** A browser that only makes sound: fake capture from a file, its own output muted. */
const TALKER_BASE_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--use-fake-ui-for-media-stream',
  '--use-fake-device-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
]

/** Single-tone fixtures for the four-talker scenario, each at its own frequency. */
const FOUR_TALKERS = { p1: 440, p2: 660, p3: 880, p4: 1320 }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function parseArgs(argv) {
  const flag = (name, fallback) => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
  }
  return {
    scenario: flag('scenario', 'app-one-talker'),
    url: flag('url', 'https://127.0.0.1:8443/'),
    out: flag('out', '/out'),
    recording: flag('recording', ''),
    // The harness proof's fixed bar: an element's tone lands around -12 dBFS
    // here and the chain's floor is far under -60.
    audibleDb: Number(flag('audible-db', '-40')),
    floorDb: Number(flag('floor-db', '-60')),
    output: flag('output-target', 'sink'),
    muteTalkers: flag('mute-talkers', 'true') !== 'false',
    silentDb: Number(flag('silent-db', '-45')),
  }
}

/** A 1 kHz WAV data URL, played by a plain <audio> element (the harness proof and the control). */
async function playElementTone(page, seconds) {
  await page.evaluate(async (secs) => {
    const rate = 48000
    const n = rate * secs
    const buf = new ArrayBuffer(44 + n * 2)
    const v = new DataView(buf)
    const ascii = (off, s) => [...s].forEach((c, i) => v.setUint8(off + i, c.charCodeAt(0)))
    ascii(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); ascii(8, 'WAVE'); ascii(12, 'fmt ')
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true)
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true)
    v.setUint16(34, 16, true); ascii(36, 'data'); v.setUint32(40, n * 2, true)
    for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.sin((2 * Math.PI * 1000 * i) / rate) * 12000, true)
    let s = ''
    for (let i = 0; i < buf.byteLength; i += 0x8000) s += String.fromCharCode(...new Uint8Array(buf, i, Math.min(0x8000, buf.byteLength - i)))
    const el = new Audio()
    el.src = 'data:audio/wav;base64,' + btoa(s)
    document.body.appendChild(el)
    try {
      await el.play()
    } catch (e) {
      window.__playError = String(e)
    }
  }, seconds)
}

const GAP = (...hz) => hz.map((f) => ({ hz: f, label: `gap ${f}Hz`, floor: true }))

const SCENARIOS = {
  'element-tone': {
    title: 'a single <audio> element playing a 1kHz tone reaches the sink',
    absolute: true,
    assertFloors: true,
    tones: [{ hz: 1000, label: 'tone' }, ...GAP(1300, 2100)],
    async run(ctx) {
      const page = await ctx.plainPage(SPEAKER_ARGS)
      await page.click('#go')
      await playElementTone(page, 10)
      await sleep(6000)
      return { note: 'single media element, 1kHz WAV' }
    },
  },

  'talker-output-is-silent': {
    title: 'a talker browser renders nothing to the sink (the contamination control)',
    absolute: true,
    tones: [{ hz: 1000, label: 'talker tone (must be silent)', silent: true }],
    async run(ctx) {
      const page = await ctx.plainPage([...TALKER_BASE_ARGS, ...(ctx.args.muteTalkers ? ['--mute-audio'] : [])])
      await page.click('#go')
      await playElementTone(page, 5)
      await sleep(6000)
      return { note: 'talker browser playing a 1kHz tone, expected inaudible' }
    },
  },

  'app-one-talker': {
    title: 'the real app: one talker is heard through the speakers',
    tones: [
      { hz: SIGNATURES.alice[0], label: 'alice fundamental' },
      { hz: SIGNATURES.alice[1], label: 'alice harmonic' },
      ...GAP(SIGNATURES.bob[0], 2100),
    ],
    async run(ctx) {
      await ctx.joinListener('listener')
      await ctx.talker('alice')
      await sleep(10000)
      return await ctx.probeListener()
    },
  },

  'app-two-talkers': {
    title: 'the real app: two talkers at once, both heard',
    tones: [
      { hz: SIGNATURES.alice[0], label: 'alice fundamental' },
      { hz: SIGNATURES.bob[0], label: 'bob fundamental' },
      ...GAP(2100),
    ],
    async run(ctx) {
      await ctx.joinListener('listener')
      await ctx.talker('alice')
      await ctx.talker('bob')
      await sleep(10000)
      return await ctx.probeListener()
    },
  },

  'app-four-talkers': {
    title: 'the real app: four talkers at once, each heard at its own tone',
    tones: [
      ...Object.entries(FOUR_TALKERS).map(([name, hz]) => ({ hz, label: `${name} ${hz}Hz` })),
      ...GAP(1100, 1900),
    ],
    async run(ctx) {
      await ctx.joinListener('listener')
      for (const name of Object.keys(FOUR_TALKERS)) await ctx.talker(name)
      await sleep(12000)
      return await ctx.probeListener()
    },
  },

  'app-late-talker': {
    title: 'the real app: a talker who starts after the listener joined',
    tones: [
      { hz: SIGNATURES.alice[0], label: 'alice fundamental' },
      { hz: SIGNATURES.alice[1], label: 'alice harmonic' },
      ...GAP(SIGNATURES.bob[0]),
    ],
    async run(ctx) {
      await ctx.joinListener('listener')
      await sleep(5000)
      await ctx.talker('alice')
      await sleep(9000)
      return await ctx.probeListener()
    },
  },

  'app-no-gesture': {
    title: 'the real app: the listener joined without a user gesture still hears (or the app recovers)',
    tones: [
      { hz: SIGNATURES.alice[0], label: 'alice fundamental' },
      ...GAP(SIGNATURES.bob[0], 2100),
    ],
    async run(ctx) {
      await ctx.joinListener('listener', { gesture: false })
      await ctx.talker('alice')
      await sleep(10000)
      return await ctx.probeListener()
    },
  },

  'app-deafen': {
    title: 'the real app: alice is heard, then the listener deafens and the speakers go quiet',
    tones: [
      { hz: SIGNATURES.alice[0], label: 'alice fundamental (heard first)' },
      { hz: SIGNATURES.alice[1], label: 'alice harmonic, after deafen', silentTail: true },
      ...GAP(SIGNATURES.bob[0], 2100),
    ],
    async run(ctx) {
      await ctx.joinListener('listener')
      await ctx.talker('alice')
      await sleep(10000)
      const before = await ctx.probeListener()
      await ctx.listener.page.keyboard.press('d')
      await sleep(12000)
      const deaf = await ctx.listener.page.locator('button[title^="Undeafen"]').count()
      return { before, deafened: deaf === 1 }
    },
  },

  'app-output-device': {
    title: 'the real app: choosing an output device mid-conversation keeps the voice audible',
    tones: [
      { hz: SIGNATURES.alice[0], label: 'alice, after the device change', tail: true },
      { hz: SIGNATURES.alice[1], label: 'alice harmonic, after the change', tail: true },
      ...GAP(SIGNATURES.bob[0], 2100),
    ],
    async run(ctx) {
      await ctx.joinListener('listener')
      await ctx.talker('alice')
      await sleep(6000)
      const chosen = await ctx.chooseOutputDevice()
      await sleep(12000)
      return { chosen, probe: await ctx.probeListener() }
    },
  },
}

async function drive(args) {
  const scenario = SCENARIOS[args.scenario]
  if (!scenario) {
    console.error(`unknown scenario ${args.scenario}; known: ${Object.keys(SCENARIOS).join(', ')}`)
    process.exit(3)
  }
  mkdirSync(args.out, { recursive: true })
  const dir = join(args.out, 'fixtures')
  mkdirSync(dir, { recursive: true })
  const voices = writeVoices(dir, ['alice', 'bob'])
  for (const [name, frequency] of Object.entries(FOUR_TALKERS)) {
    const path = join(dir, `${name}.wav`)
    writeFileSync(path, wav(render({ frequencies: [frequency], onMs: 400, periodMs: 800, seconds: 60 })))
    voices[name] = path
  }
  const run = Date.now().toString(36).slice(-4)
  console.log(`scenario: ${scenario.title}`)

  const browsers = []
  // Headed throughout: headless Chromium may render audio into nothing.
  const launch = async (browserArgs) => {
    const b = await chromium.launch({ headless: false, args: browserArgs })
    browsers.push(b)
    return b
  }

  const ctx = {
    args,
    listener: null,

    /** A browser with an empty page (no app): 127.0.0.1 is not needed, setContent is enough. */
    async plainPage(browserArgs) {
      const b = await launch(browserArgs)
      const page = await (await b.newContext()).newPage()
      await page.setContent('<!doctype html><body><button id="go">play</button></body>')
      return page
    },

    /** Drive the real join form. `gesture: false` submits from script, never clicking. */
    async joinApp(page, name, { gesture = true } = {}) {
      await page.goto(args.url, { waitUntil: 'domcontentloaded' })
      await page.waitForSelector('#display-name', { timeout: 20000 })
      await page.fill('#display-name', name)
      if (gesture) await page.click('button[type=submit]')
      else await page.evaluate(() => document.querySelector('form').requestSubmit())
      await page.waitForSelector('.workspace', { timeout: 30000 })
    },

    async joinListener(name, options = {}) {
      const b = await launch(SPEAKER_ARGS)
      const context = await b.newContext({ permissions: ['microphone'], ignoreHTTPSErrors: true })
      const page = await context.newPage()
      await page.addInitScript(initScript)
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
      await ctx.joinApp(page, `${name}${run}`, options)
      ctx.listener = { page, errors, name }
    },

    async talker(voice) {
      if (!voices[voice]) throw new Error(`no fixture for talker ${voice}`)
      const b = await launch([
        ...TALKER_BASE_ARGS,
        ...(args.muteTalkers ? ['--mute-audio'] : []),
        `--use-file-for-fake-audio-capture=${voices[voice]}`,
      ])
      const page = await (await b.newContext({ permissions: ['microphone'], ignoreHTTPSErrors: true })).newPage()
      await ctx.joinApp(page, `${voice}${run}`)
      return page
    },

    /** Pick an output device through the real settings page (the app calls AudioContext.setSinkId). */
    async chooseOutputDevice() {
      const page = ctx.listener.page
      const devices = await page.evaluate(async () =>
        (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput').map((d) => ({ deviceId: d.deviceId, label: d.label })),
      )
      await page.click('[aria-label="Settings"]')
      if (args.output === 'none') return { available: devices, chosen: '(none)' }
      await page.locator('.set-nav', { hasText: 'Playback' }).first().click()
      await page.waitForSelector('select[aria-label="Output device"]', { timeout: 10000 })
      const options = await page.locator('select[aria-label="Output device"] option').evaluateAll((os) => os.map((o) => o.value))
      const target =
        args.output === 'default' ? (options[0] ?? '') : (options.find((v) => v && v !== 'default' && v !== options[0]) ?? options[0] ?? '')
      await page.selectOption('select[aria-label="Output device"]', target)
      await sleep(1500)
      return { available: devices, options, chosen: target }
    },

    /** What the app's playback looks like from inside: nodes, context state, the debug hook. */
    async probeListener() {
      const page = ctx.listener.page
      const speakers = await page.evaluate(SPEAKERS)
      const hook = await page.evaluate(() => window.__mumbleNeo ?? null)
      const activation = await page.evaluate(() =>
        navigator.userActivation ? { isActive: navigator.userActivation.isActive, hasBeenActive: navigator.userActivation.hasBeenActive } : null,
      )
      return { speakers, stats: hook?.stats ?? null, decoded: hook?.speakers ?? {}, activation, errors: ctx.listener.errors.slice(0, 5) }
    },
  }

  let detail = {}
  try {
    detail = await scenario.run(ctx)
  } finally {
    for (const b of browsers) await b.close().catch(() => {})
  }
  writeFileSync(join(args.out, 'drive.json'), JSON.stringify({ scenario: args.scenario, title: scenario.title, detail }, null, 2))
  console.log(`  drive done: ${JSON.stringify(detail)}`)
}

async function analyseRun(args) {
  const scenario = SCENARIOS[args.scenario]
  if (!scenario) {
    console.error(`unknown scenario ${args.scenario}`)
    process.exit(3)
  }
  const result = analyse(readWav(args.recording), scenario.tones)
  console.log(`\n  recording: ${result.seconds}s @ ${result.sampleRate}Hz, peak rms ${result.peakRmsDb}dBFS, ${result.tones[0].windows} windows`)

  // The bar is relative to this recording's artifact floor (the gap
  // frequencies), floored at an absolute level that catches "silent output".
  const references = result.tones.filter((t) => t.floor)
  const artifactFloorDb = references.length ? Math.max(...references.map((t) => t.meanDb)) : -120
  const threshold = scenario.absolute ? args.audibleDb : Math.max(artifactFloorDb + 12, args.silentDb)
  console.log(`  artifact floor ${artifactFloorDb.toFixed(1)}dBFS, a tone counts as rendered above ${threshold.toFixed(1)}dBFS`)

  const failures = []
  for (const tone of result.tones) {
    if (tone.floor) {
      console.log(`   --- ${tone.label.padEnd(30)} ${String(tone.hz).padStart(5)}Hz  mean ${String(tone.meanDb).padStart(6)}  tail ${String(tone.tailDb).padStart(6)}dBFS  (reference)`)
      continue
    }
    let level
    let bar
    if (tone.silent) [level, bar] = [tone.meanDb, args.floorDb]
    else if (tone.tail) [level, bar] = [tone.tailDb, threshold]
    else if (tone.silentTail) [level, bar] = [tone.tailDb, args.floorDb]
    else [level, bar] = [tone.meanDb, threshold]
    const quiet = tone.silent || tone.silentTail
    const ok = quiet ? level < bar : level > bar
    console.log(
      `   ${ok ? 'ok  ' : 'FAIL'} ${tone.label.padEnd(30)} ${String(tone.hz).padStart(5)}Hz  mean ${String(tone.meanDb).padStart(6)}  peak ${String(tone.peakDb).padStart(6)}  body ${String(tone.bodyDb).padStart(6)}  tail ${String(tone.tailDb).padStart(6)}dBFS`,
    )
    if (!ok) failures.push(`${tone.label} (${tone.hz}Hz, ${level}dBFS, ${quiet ? 'should be quiet' : `bar was ${bar.toFixed(1)}`})`)
  }
  if (scenario.assertFloors) {
    for (const tone of references) {
      const ok = tone.meanDb < args.floorDb
      console.log(`   ${ok ? 'ok  ' : 'FAIL'} ${tone.label.padEnd(30)} ${String(tone.hz).padStart(5)}Hz  mean ${String(tone.meanDb).padStart(6)}dBFS  (must be silent)`)
      if (!ok) failures.push(`${tone.label} (${tone.hz}Hz, ${tone.meanDb}dBFS, should be silent)`)
    }
  }
  writeFileSync(
    join(args.out, 'analysis.json'),
    JSON.stringify({ scenario: args.scenario, title: scenario.title, ...result, artifactFloorDb, thresholdDb: threshold, failures }, null, 2),
  )
  console.log('')
  if (failures.length === 0) {
    console.log(`  PASS: ${scenario.title}`)
    process.exit(0)
  }
  console.log(`  FAIL: ${failures.length} tone(s) wrong: ${failures.join(', ')}`)
  process.exit(1)
}

const [subcommand, ...rest] = process.argv.slice(2)
const args = parseArgs(rest)
if (subcommand === 'drive') await drive(args)
else if (subcommand === 'analyse') await analyseRun(args)
else {
  console.error('usage: speaker-e2e.mjs drive|analyse --scenario NAME [--url URL]')
  process.exit(3)
}
