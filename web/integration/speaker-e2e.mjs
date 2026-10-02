/**
 * Speaker-output scenarios: what actually comes out of the audio element.
 *
 * The premise of this file is that the rest of web/integration cannot see the
 * speaker. audio.mjs reads the RTCRtpReceiver tracks, which are produced before
 * any element, mixer or device is involved, so every one of these failures is
 * invisible to it:
 *
 *   - a media element given a multi-track MediaStream may render one track and
 *     drop the rest (web/src/net/connection.ts put all four voice slots into one
 *     element);
 *   - `play()` may be refused for want of a user gesture, leaving a live,
 *     perfectly healthy track playing into nothing;
 *   - the chosen output device may be silent.
 *
 * None of them are reachable from inside the page -- an AudioContext cannot be
 * built from a MediaStream-backed element, and element.captureStream() clones the
 * source rather than the output. So this drives Chromium against a real audio
 * output (a PulseAudio null sink whose monitor is recorded; see
 * speaker-container.sh) and asks which of the known fixture tones are in the WAV.
 *
 * Chromium is launched *without* --autoplay-policy=no-user-gesture-required,
 * which every other browser test here passes and which would hide exactly the
 * second failure above. The only gesture is a real click, because that is all a
 * user has.
 *
 * Usage:
 *   node speaker-e2e.mjs drive    --scenario NAME [--url URL] --out DIR
 *   node speaker-e2e.mjs analyse  --scenario NAME --out DIR --recording WAV
 *
 * Split in two because the recorder is a sibling process: the drive half has to
 * finish before the WAV has its final length.
 */
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { chromium } from 'playwright'

import { writeVoices, render, wav, SIGNATURES } from './wav.mjs'
import { initScript, STATS, OUTBOUND } from './audio.mjs'
import { analyse, readWav } from './speaker-audio.mjs'

/**
 * Flags for the browser whose *output* is under test.
 *
 * No --use-fake-device-for-media-stream: that switch replaces the whole
 * AudioManager, output included, so such a browser never writes to PulseAudio and
 * the recording would be empty for reasons that have nothing to do with the app.
 * The capture side is served by PulseAudio instead (a null source), so
 * getUserMedia opens a real device.
 */
const SPEAKER_ARGS = ['--no-sandbox', '--disable-dev-shm-usage', '--use-fake-ui-for-media-stream']

/**
 * Flags for a browser that only has to *make* a sound.
 *
 * Its output is not measured, so the fake device is free to swallow it: the file
 * capture flag is the only way to give Chromium a known microphone without
 * hardware, and this browser's contribution to the recording would be silence
 * either way.
 */
const TALKER_BASE_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--use-fake-ui-for-media-stream',
  '--use-fake-device-for-media-stream',
  // Mute the output of every browser that is only here to *make* a sound.
  //
  // Without this the measurement is contaminated and quietly wrong: all the
  // browsers share one PulseAudio sink, so a talker renders the other talkers'
  // voices out of its own speakers, and a recording of "what the listener heard"
  // would be the sum of what every browser in the test rendered. It was caught by
  // the pause control -- four voices kept sounding after the listener's element
  // was stopped -- and the scenario that proves the mute works is
  // talker-output-is-silent below, which fails when this flag is removed.
  '--mute-audio',
]

/** Extra fixtures, named so a failure message can say which speaker was lost. */
const FOUR_TALKERS = { p1: 440, p2: 660, p3: 880, p4: 1320 }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function parseArgs(argv) {
  const flag = (name, fallback) => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
  }
  return {
    scenario: flag('scenario', 'app-one-talker'),
    url: flag('url', 'http://127.0.0.1:8080'),
    out: flag('out', '/out'),
    recording: flag('recording', ''),
    // A tone counts as rendered above this level, for the harness proof only. The
    // honest figure is measured rather than assumed: an element playing a
    // full-scale 1kHz tone lands at -11dBFS here and the artifact floor of the
    // chain is at -68, so -40 sits in the middle of a 20dB gap that is much wider
    // than the uncertainty between runs.
    audibleDb: Number(flag('audible-db', '-40')),
    // The floor of a silent recording, asserted only by the harness proof.
    floorDb: Number(flag('floor-db', '-60')),
    // Which output device the settings scenario selects: none (do not touch the
    // settings at all), default, or the one real sink. Set by the driver script
    // per scenario.
    output: flag('output-target', 'sink'),
    // Whether the talker browsers are muted. Turned off to show that the
    // contamination control is not vacuous.
    muteTalkers: flag('mute-talkers', 'true') !== 'false',
    // A floor for the relative bar below: even if the artifact floor were
    // measured at -120, this much audio in the recording means something rendered.
    silentDb: Number(flag('silent-db', '-45')),
  }
}

/**
 * A page with no application in it: N oscillators, one MediaStream, one element.
 *
 * Built in the page rather than served, so nothing about the app's join flow,
 * gateway or signalling is involved and a failure here can only be the browser's
 * own media pipeline.
 */
const OSCILLATOR_PAGE = (frequencies, mode) => `<!doctype html>
<html><body>
<button id="go">play</button>
<script>
window.__start = async (frequencies, mode) => {
  const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' })
  await ctx.resume()
  const tracks = frequencies.map((hz) => {
    const osc = ctx.createOscillator()
    osc.type = 'sine'
    osc.frequency.value = hz
    const dest = ctx.createMediaStreamDestination()
    // Ramp the gain rather than starting the oscillator at full scale. A step
    // discontinuity is a click, a click has energy at every frequency at once,
    // and a single click window is enough to put 40dB of phantom tone into the
    // mean power at the frequencies this test expects to be silent.
    const gain = ctx.createGain()
    gain.gain.setValueAtTime(0, ctx.currentTime)
    gain.gain.linearRampToValueAtTime(1, ctx.currentTime + 0.3)
    osc.connect(gain)
    gain.connect(dest)
    osc.start()
    return dest.stream.getAudioTracks()[0]
  })
  if (mode === 'incremental') {
    // What the application does: one <audio> element whose srcObject is replaced
    // with a bigger MediaStream every time another track arrives.
    const el = new Audio()
    el.autoplay = true
    document.body.appendChild(el)
    el.srcObject = new MediaStream([tracks[0]])
    try { await el.play() } catch (e) { window.__playError = String(e) }
    for (let i = 1; i < tracks.length; i++) {
      el.srcObject = new MediaStream(tracks.slice(0, i + 1))
      await new Promise((r) => setTimeout(r, 1500))
      try { await el.play() } catch (e) { window.__playError = String(e) }
    }
    window.__elements = 1
    window.__started = true
    return { tracks: tracks.length, elements: 1, incremental: true }
  }
  const stream = new MediaStream(tracks)
  if (mode === 'one-element') {
    const el = new Audio()
    el.autoplay = true
    el.srcObject = stream
    document.body.appendChild(el)
    try { await el.play() } catch (e) { window.__playError = String(e) }
    window.__elements = 1
  } else {
    window.__elements = 0
    for (const track of tracks) {
      const el = new Audio()
      el.autoplay = true
      el.srcObject = new MediaStream([track])
      document.body.appendChild(el)
      try { await el.play() } catch (e) { window.__playError = String(e) }
      window.__elements++
    }
  }
  window.__started = true
  window.__tracks = tracks
  return { tracks: stream.getTracks().length, elements: window.__elements }
}

/**
 * __trackLevels measures what each track contains, from inside the page.
 *
 * Without this, "the element rendered only the first track" and "the other tracks
 * were silent all along" look exactly the same in a recording. The taps go through
 * a zero gain node so that measuring them cannot add anything to the speakers.
 */
window.__trackLevels = async (freqs, duration) => {
  const ctx = new AudioContext({ sampleRate: 48000 })
  await ctx.resume()
  const silent = ctx.createGain()
  silent.gain.value = 0
  silent.connect(ctx.destination)
  const analysers = (window.__tracks ?? []).map((track) => {
    const source = ctx.createMediaStreamSource(new MediaStream([track]))
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 4096
    analyser.smoothingTimeConstant = 0
    source.connect(analyser)
    analyser.connect(silent)
    return analyser
  })
  const goertzel = (samples, rate, frequency) => {
    const n = samples.length
    const k = Math.round((n * frequency) / rate)
    const omega = (2 * Math.PI * k) / n
    const coeff = 2 * Math.cos(omega)
    let s1 = 0
    let s2 = 0
    for (let i = 0; i < n; i++) {
      const s0 = samples[i] + coeff * s1 - s2
      s2 = s1
      s1 = s0
    }
    return Math.sqrt(s1 * s1 + s2 * s2 - coeff * s1 * s2) / n
  }
  const peaks = analysers.map(() => Object.fromEntries(freqs.map((f) => [f, 0])))
  const buf = new Float32Array(4096)
  const deadline = performance.now() + duration
  while (performance.now() < deadline) {
    for (let i = 0; i < analysers.length; i++) {
      analysers[i].getFloatTimeDomainData(buf)
      for (const f of freqs) {
        const m = goertzel(buf, ctx.sampleRate, f)
        if (m > peaks[i][f]) peaks[i][f] = m
      }
    }
    await new Promise((r) => setTimeout(r, 50))
  }
  return {
    contextState: ctx.state,
    tracks: analysers.map((_, i) =>
      Object.fromEntries(Object.entries(peaks[i]).map(([f, m]) => [f, Number((20 * Math.log10(Math.max(m * 2, 1e-9))).toFixed(1))])),
    ),
  }
}
window.__state = () => [...document.querySelectorAll('audio')].map((el) => ({
  tracks: el.srcObject ? el.srcObject.getTracks().length : 0,
  // muted on a receiver track means "no media has arrived on this m-line", which
  // is what makes a voice slot silent rather than empty, and it is worth
  // distinguishing from a track the element simply is not rendering.
  trackState: el.srcObject
    ? el.srcObject.getAudioTracks().map((t) => ({ id: t.id.slice(0, 6), muted: t.muted, readyState: t.readyState }))
    : [],
  paused: el.paused,
  readyState: el.readyState,
  currentTime: Number(el.currentTime.toFixed(3)),
  muted: el.muted,
  volume: el.volume,
  error: el.error ? String(el.error.code) : null,
}))
</script>
</body></html>`

/** Filler frequencies, expected *absent*. They show silence is silence. */
/**
 * webrtcLoopback connects two pages in the same browser over a real
 * RTCPeerConnection and plays the three received tracks the way the scenario name
 * says.
 *
 * This is the same browser code path as the application -- RTP, a per-track
 * jitter buffer, Opus decode -- with the gateway and the Mumble server taken out,
 * so a result here is about Chromium and not about mumble-neo.
 */
async function webrtcLoopback(ctx, mode, withMic = false, slots = 3, receiverIsTalker = false) {
  if (receiverIsTalker) {
    // The receiving page is opened as a *talker*: fake capture device, output
    // muted. Whether such a browser still renders received WebRTC audio into the
    // real sink decides whether every multi-talker measurement in this file is
    // measuring the test or the application.
    const page = await ctx.talkerBrowserPage(async (p) => {})
    ctx.page = page
  }
  const sender = await ctx.openSpeakerBrowser()
  await sender.page.setContent('<!doctype html><body></body>')
  await sender.page.evaluate(async (slots) => {
    const ctx = new AudioContext({ sampleRate: 48000 })
    await ctx.resume()
    const FREQS = [300, 800, 1500, 1900, 2300]
    const tracks = FREQS.slice(0, slots).map((hz) => {
      const osc = ctx.createOscillator()
      osc.frequency.value = hz
      const dest = ctx.createMediaStreamDestination()
      const gain = ctx.createGain()
      gain.gain.setValueAtTime(0, ctx.currentTime)
      gain.gain.linearRampToValueAtTime(1, ctx.currentTime + 0.3)
      osc.connect(gain)
      gain.connect(dest)
      osc.start()
      return dest.stream.getAudioTracks()[0]
    })
    const pc = new RTCPeerConnection()
    // One sendrecv m-line per track. The application gets its slots from the
    // gateway as recvonly m-lines with the gateway sending on them, which a
    // Chromium sender cannot imitate: it has nothing to put there.
    for (const track of tracks) pc.addTrack(track, new MediaStream([track]))
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    // Wait for gathering, as the application does: a host-only answer answers an
    // offer with no candidates and then the connection never starts.
    await new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') return resolve()
      pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && resolve())
      setTimeout(resolve, 2500)
    })
    window.__pc = pc
    window.__offer = pc.localDescription
  }, slots)

  await ctx.page.setContent('<!doctype html><body><button id="go">play</button></body>')
  await ctx.page.click('#go')

  // The application always has a live microphone open by the time playback starts,
  // with echo cancellation and noise suppression on, so a control that leaves it
  // out is not the same experiment. `withMic` decides.
  if (withMic) {
    // A secure origin first: getUserMedia does not exist on about:blank, and these
    // controls deliberately have nothing to do with the gateway.
    await ctx.page.goto(await ctx.plainOrigin(), { waitUntil: 'domcontentloaded' })
    await ctx.page.click('#go')
    await ctx.page.evaluate(async () => {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        video: false,
      })
      window.__mic = stream
    })
  }

  await ctx.page.evaluate(async ({ offer, mode }) => {
    const pc = new RTCPeerConnection()
    window.__pc = pc
    pc.ontrack = (e) => {
      if (mode === 'separate-elements') {
        const el = new Audio()
        el.autoplay = true
        el.srcObject = new MediaStream([e.track])
        document.body.appendChild(el)
        el.play().catch(() => undefined)
        window.__elements = window.__elements ?? []
        window.__elements.push(el)
        return
      }
      const actx = window.__actx ?? (window.__actx = new AudioContext({ sampleRate: 48000 }))
      const source = actx.createMediaStreamSource(new MediaStream([e.track]))
      source.connect(actx.destination)
    }
    await pc.setRemoteDescription(offer)
    const answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)
    await new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') return resolve()
      const check = () => pc.iceGatheringState === 'complete' && resolve()
      pc.addEventListener('icegatheringstatechange', check)
      setTimeout(resolve, 2500)
    })
  }, { offer: await sender.page.evaluate(() => window.__offer), mode })
  // Hand the answer back: the sending page made the offer, so the receiving page's
  // answer is what completes the exchange.
  const answer = await ctx.page.evaluate(() => {
    const pc = window.__pc
    return { type: pc.localDescription.type, sdp: pc.localDescription.sdp }
  })
  await sender.page.evaluate(async (a) => {
    await window.__pc.setRemoteDescription(a)
  }, answer)
}

/**
 * webrtcRecvonlySlots is the application's own offer, with the gateway replaced by
 * a second page.
 *
 * The listener offers one sendrecv m-line for its microphone plus N recvonly
 * m-lines for the voice slots, and the sender fills those recvonly m-lines with
 * audio. That is the shape mumble-neo's gateway answers, so a result here is about
 * the browser's handling of a recvonly-negotiated receiver track and nothing else.
 */
async function webrtcRecvonlySlots(ctx, slots, direction, portNine = false) {
  const origin = await ctx.plainOrigin()
  await ctx.page.goto(origin, { waitUntil: 'domcontentloaded' })
  await ctx.page.click('#go')
  await ctx.page.evaluate(async ({ slots, direction }) => {
    const mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      video: false,
    })
    const pc = new RTCPeerConnection()
    window.__pc = pc
    window.__elements = []
    pc.ontrack = (e) => {
      const el = new Audio()
      el.autoplay = true
      el.srcObject = new MediaStream([e.track])
      document.body.appendChild(el)
      el.play().catch(() => undefined)
      window.__elements.push({ mid: null, el, track: e.track })
    }
    for (const track of mic.getAudioTracks()) pc.addTrack(track, mic)
    for (let i = 0; i < slots; i++) pc.addTransceiver('audio', { direction })
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    await new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') return resolve()
      pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && resolve())
      setTimeout(resolve, 2500)
    })
    window.__offer = pc.localDescription
  }, { slots, direction })

  const sender = await ctx.openSpeakerBrowser()
  await sender.page.setContent('<!doctype html><body></body>')
  const answer = await sender.page.evaluate(async (offer) => {
    const actx = new AudioContext({ sampleRate: 48000 })
    await actx.resume()
    const pc = new RTCPeerConnection()
    window.__pc = pc
    // The slot m-lines are recvonly in the offer, so addTrack reuses each of them
    // rather than appending new ones -- the same thing the gateway does with the
    // audio it forwards.
    for (const hz of [800, 1500, 1900, 2300].slice(0, offer.sdp.match(/m=audio/g).length - 1)) {
      const osc = actx.createOscillator()
      osc.frequency.value = hz
      const dest = actx.createMediaStreamDestination()
      const gain = actx.createGain()
      gain.gain.setValueAtTime(0, actx.currentTime)
      gain.gain.linearRampToValueAtTime(1, actx.currentTime + 0.3)
      osc.connect(gain)
      gain.connect(dest)
      osc.start()
      pc.addTrack(dest.stream.getAudioTracks()[0], dest.stream)
    }
    await pc.setRemoteDescription(offer)
    const answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)
    await new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') return resolve()
      pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && resolve())
      setTimeout(resolve, 2500)
    })
    return pc.localDescription
  }, await ctx.page.evaluate(() => window.__offer))

  // The rewrite the gateway's answerer does on every slot m-line: Pion answers a
  // sendonly stream with port 9, which RFC 3264 calls "discard". If that is what
  // stops Chromium rendering, the browser accepts the description, receives the
  // packets and still produces silence.
  const offered = portNine
    ? { ...answer, sdp: answer.sdp.replace(/^m=audio \d+/gm, (line, offset) => (answer.sdp.slice(0, offset).match(/m=audio/g) ?? []).length === 1 ? line : 'm=audio 9') }
    : answer
  await ctx.page.evaluate(async (answer) => {
    await window.__pc.setRemoteDescription(answer)
  }, offered)
  return await ctx.page.evaluate(() => ({
    transceivers: window.__pc.getTransceivers().map((t) => ({ mid: t.mid, direction: t.currentDirection })),
    elements: window.__elements.length,
  }))
}

const GAP = (from, to) => [{ hz: from, label: `gap ${from}Hz`, floor: true }, { hz: to, label: `gap ${to}Hz`, floor: true }]

const SCENARIOS = {
  // The harness has to be shown to work before a failure of it means anything.
  'element-tone': {
    title: 'a single <audio> element playing a 1kHz tone reaches the sink',
    gateway: false,
    // The harness itself, checked with fixed numbers rather than against whatever
    // else is in the recording: a full-scale element tone reads about -12dBFS
    // here and the noise floor of the chain is under -100. If this scenario ever
    // stops passing, every other result from this harness is worth nothing.
    absolute: true,
    assertFloors: true,
    tones: [{ hz: 1000, label: 'tone' }, ...GAP(1300, 2100)],
    async run(ctx) {
      await ctx.page.setContent('<!doctype html><body><button id="go">play</button></body>')
      await ctx.page.click('#go')
      // A 1kHz tone as a WAV data URL: the same code path a speaker element runs,
      // minus the MediaStream, so a failure here is the harness's.
      await ctx.page.evaluate(() => {
        const rate = 48000
        // Ten seconds of tone in one file, played without looping: a one-second
        // data URL that loops clicks audibly at every restart, and the click is
        // broadband, so it shows up at the gap frequencies and looks like audio
        // that should not be there.
        const n = rate * 10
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
        window.__wavUrl = 'data:audio/wav;base64,' + btoa(s)
      })
      const url = await ctx.page.evaluate(() => window.__wavUrl)
      await ctx.page.evaluate(async (src) => {
        const el = new Audio()
        el.src = src
        document.body.appendChild(el)
        try { await el.play() } catch (e) { window.__playError = String(e) }
      }, url)
      await sleep(6000)
      return { note: 'single media element, 1kHz WAV' }
    },
  },

  'multitrack-one-element': {
    title: 'three oscillator tracks in ONE MediaStream on ONE <audio> element',
    gateway: false,
    // A fixed bar rather than one relative to a reference frequency: the three
    // tones are loud and simultaneous, so their sums and differences are real
    // intermodulation products, and a "nothing should be here" reference placed
    // between them measures the arithmetic rather than the silence. 2000 and 2600
    // are not 300+800, 800+1500, 300+1500, 800-300, 1500-800 or 1500-300.
    absolute: true,
    tones: [
      { hz: 300, label: 'track 1' },
      { hz: 800, label: 'track 2' },
      { hz: 1500, label: 'track 3' },
      { hz: 2000, label: 'reference 2000Hz', floor: true },
      { hz: 2600, label: 'reference 2600Hz', floor: true },
    ],
    async run(ctx) {
      await ctx.page.setContent(OSCILLATOR_PAGE([], 'one-element'))
      await ctx.page.click('#go')
      const started = await ctx.page.evaluate(
        ([hz, mode]) => window.__start(hz, mode),
        [[300, 800, 1500], 'one-element'],
      )
      await sleep(3000)
      const levels = await ctx.page.evaluate((f) => window.__trackLevels(f, 2000), [300, 800, 1500])
      console.log(`   in-page track levels: ${JSON.stringify(levels)}`)
      await sleep(3000)
      const state = await ctx.page.evaluate(() => window.__state())
      return { started, state, levels }
    },
  },

  'multitrack-separate-elements': {
    title: 'the same three tracks, one <audio> element each (the control)',
    gateway: false,
    // A fixed bar rather than one relative to a reference frequency: the three
    // tones are loud and simultaneous, so their sums and differences are real
    // intermodulation products, and a "nothing should be here" reference placed
    // between them measures the arithmetic rather than the silence. 2000 and 2600
    // are not 300+800, 800+1500, 300+1500, 800-300, 1500-800 or 1500-300.
    absolute: true,
    tones: [
      { hz: 300, label: 'track 1' },
      { hz: 800, label: 'track 2' },
      { hz: 1500, label: 'track 3' },
      { hz: 2000, label: 'reference 2000Hz', floor: true },
      { hz: 2600, label: 'reference 2600Hz', floor: true },
    ],
    async run(ctx) {
      await ctx.page.setContent(OSCILLATOR_PAGE([], 'separate'))
      await ctx.page.click('#go')
      const started = await ctx.page.evaluate(
        ([hz, mode]) => window.__start(hz, mode),
        [[300, 800, 1500], 'separate'],
      )
      await sleep(6000)
      const state = await ctx.page.evaluate(() => window.__state())
      return { started, state }
    },
  },


  // The control for the control: a talker browser, configured exactly as the
  // scenarios configure it, playing a tone of its own. The recording must be
  // silent. If it is not, every multi-talker result in this file is measuring the
  // test rather than the application.
  'talker-output-is-silent': {
    title: 'a talker browser renders nothing to the sink (the contamination control)',
    gateway: false,
    absolute: true,
    tones: [{ hz: 1000, label: 'talker tone (must be silent)', silent: true }],
    async run(ctx) {
      await ctx.talkerBrowserPage(async (page) => {
        await page.setContent('<!doctype html><body><button id="go">play</button></body>')
        await page.click('#go')
        await page.evaluate(async () => {
          const rate = 48000
          const n = rate * 5
          const buf = new ArrayBuffer(44 + n * 2)
          const v = new DataView(buf)
          const ascii = (off, s) => [...s].forEach((c, i) => v.setUint8(off + i, c.charCodeAt(0)))
          ascii(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); ascii(8, 'WAVE'); ascii(12, 'fmt ')
          v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true)
          v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true)
          v.setUint16(34, 16, true); ascii(36, 'data'); v.setUint32(40, n * 2, true)
          for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.sin((2 * Math.PI * 1000 * i) / rate) * 12000, true)
          let s = ''
          for (let i = 0; i < buf.byteLength; i += 0x8000) {
            s += String.fromCharCode(...new Uint8Array(buf, i, Math.min(0x8000, buf.byteLength - i)))
          }
          const el = new Audio()
          el.src = 'data:audio/wav;base64,' + btoa(s)
          document.body.appendChild(el)
          try { await el.play() } catch (e) { window.__playError = String(e) }
        })
      })
      await sleep(6000)
      return { note: 'talker browser playing a 1kHz tone, expected inaudible' }
    },
  },

  // The two shapes of a question the app's own fix turns on, asked with a
  // loopback RTCPeerConnection instead of a gateway so the answer is about the
  // browser and nothing else. Three oscillator tracks go over a real peer
  // connection; the receiving page plays them two different ways.
  'webrtc-separate-elements': {
    title: 'three WebRTC receiver tracks, one media element each',
    gateway: false,
    // A fixed bar rather than one relative to a reference frequency: the three
    // tones are loud and simultaneous, so their sums and differences are real
    // intermodulation products, and a "nothing should be here" reference placed
    // between them measures the arithmetic rather than the silence. 2000 and 2600
    // are not 300+800, 800+1500, 300+1500, 800-300, 1500-800 or 1500-300.
    absolute: true,
    tones: [
      { hz: 300, label: 'track 1' },
      { hz: 800, label: 'track 2' },
      { hz: 1500, label: 'track 3' },
      { hz: 2000, label: 'reference 2000Hz', floor: true },
      { hz: 2600, label: 'reference 2600Hz', floor: true },
    ],
    async run(ctx) {
      await webrtcLoopback(ctx, 'separate-elements')
      await sleep(6000)
      return { elements: await ctx.page.evaluate(() => (window.__elements ?? []).length) }
    },
  },

  // Is a Web Audio destination even audible in this harness?
  //
  // The fixtures and the app both play through media elements, so a mixer-based
  // fix would be invisible to a harness that cannot hear Web Audio. This says
  // whether it can, before any conclusion is drawn about a mixer.
  'webaudio-oscillator': {
    title: 'a Web Audio oscillator straight to the destination',
    gateway: false,
    absolute: true,
    tones: [{ hz: 1000, label: 'webaudio tone' }],
    async run(ctx) {
      await ctx.page.setContent('<!doctype html><body><button id="go">play</button></body>')
      await ctx.page.click('#go')
      const info = await ctx.page.evaluate(async () => {
        const ctx2 = new AudioContext({ sampleRate: 48000 })
        const started = ctx2.state
        await ctx2.resume().catch((e) => window.__resumeError = String(e))
        const osc = ctx2.createOscillator()
        osc.frequency.value = 1000
        const gain = ctx2.createGain()
        gain.gain.setValueAtTime(0, ctx2.currentTime)
        gain.gain.linearRampToValueAtTime(0.5, ctx2.currentTime + 0.3)
        osc.connect(gain)
        gain.connect(ctx2.destination)
        osc.start()
        window.__ctx2 = ctx2
        return { stateBefore: started, stateAfter: ctx2.state, rate: ctx2.sampleRate }
      })
      console.log(`   ${JSON.stringify(info)}`)
      await sleep(6000)
      const after = await ctx.page.evaluate(() => ({ state: window.__ctx2.state, time: Number(window.__ctx2.currentTime.toFixed(3)) }))
      console.log(`   ${JSON.stringify(after)}`)
      return { info, after }
    },
  },



  // Five simultaneous streams, one element each: the same count as the
  // application's voice slots. Three rendered; this asks whether five do.
  'webrtc-five-slots': {
    title: 'five WebRTC receiver tracks, one media element each',
    gateway: false,
    tones: [
      { hz: 300, label: 'track 1' },
      { hz: 800, label: 'track 2' },
      { hz: 1500, label: 'track 3' },
      { hz: 1900, label: 'track 4' },
      { hz: 2300, label: 'track 5' },
      { hz: 500, label: 'gap 500Hz', floor: true },
    ],
    async run(ctx) {
      await webrtcLoopback(ctx, 'separate-elements', false, 5)
      await sleep(6000)
      return { elements: await ctx.page.evaluate(() => (window.__elements ?? []).length) }
    },
  },

  'webrtc-recvonly-slots': {
    title: 'the application offer: a microphone m-line plus four recvonly slots',
    gateway: false,
    tones: [
      { hz: 800, label: 'slot 1' },
      { hz: 1500, label: 'slot 2' },
      { hz: 1900, label: 'slot 3' },
      { hz: 2300, label: 'slot 4' },
      { hz: 300, label: 'gap 300Hz (the microphone m-line carries nothing)', floor: true },
    ],
    async run(ctx) {
      const shape = await webrtcRecvonlySlots(ctx, 4, 'recvonly')
      console.log(`   ${JSON.stringify(shape)}`)
      await sleep(6000)
      return shape
    },
  },



  'webrtc-port9-slots': {
    title: 'the same four slots, answered with port 9 (the discard port)',
    gateway: false,
    tones: [
      { hz: 800, label: 'slot 1' },
      { hz: 1500, label: 'slot 2' },
      { hz: 1900, label: 'slot 3' },
      { hz: 2300, label: 'slot 4' },
    ],
    async run(ctx) {
      const shape = await webrtcRecvonlySlots(ctx, 4, 'recvonly', true)
      console.log(`   ${JSON.stringify(shape)}`)
      await sleep(6000)
      return shape
    },
  },

  'webrtc-one-mixed-stream': {
    title: 'the same three WebRTC receiver tracks, mixed in one AudioContext',
    gateway: false,
    // A fixed bar rather than one relative to a reference frequency: the three
    // tones are loud and simultaneous, so their sums and differences are real
    // intermodulation products, and a "nothing should be here" reference placed
    // between them measures the arithmetic rather than the silence. 2000 and 2600
    // are not 300+800, 800+1500, 300+1500, 800-300, 1500-800 or 1500-300.
    absolute: true,
    tones: [
      { hz: 300, label: 'track 1' },
      { hz: 800, label: 'track 2' },
      { hz: 1500, label: 'track 3' },
      { hz: 2000, label: 'reference 2000Hz', floor: true },
      { hz: 2600, label: 'reference 2600Hz', floor: true },
    ],
    async run(ctx) {
      await webrtcLoopback(ctx, 'mixed')
      await ctx.page.evaluate(async () => {
        if (window.__actx && window.__actx.state === 'suspended') await window.__actx.resume()
      })
      await sleep(6000)
      const state = await ctx.page.evaluate(() => ({
        contextState: window.__actx ? window.__actx.state : 'none',
        contextTime: window.__actx ? Number(window.__actx.currentTime.toFixed(3)) : 0,
      }))
      console.log(`   ${JSON.stringify(state)}`)
      return state
    },
  },


  // The control for the whole premise of this file.
  //
  // Every result here says "the audio element rendered X". That is only evidence
  // about what the user would hear if the element is the only thing in the browser
  // writing to the output. This scenario pauses the element half way through and
  // plays a marker tone of its own through an AudioContext: if alice is audible in
  // the body of the recording and gone from the tail while the marker is still
  // there, then the element was the path and nothing else was quietly doubling it.
  'app-element-pause': {
    title: 'the real app: alice audible, then the element is paused',
    gateway: true,
    // The marker is a reference frequency, and the two claims are about the two
    // halves of the recording: alice is audible throughout the body of it and
    // silent in the tail, while the page's own marker tone keeps sounding in the
    // tail -- which is what proves the page was alive and the sink was still
    // recording when the audio stopped.
    tones: [
      { hz: SIGNATURES.alice[0], label: 'alice fundamental', silentTail: true },
      { hz: 3000, label: 'marker, played by the page itself', tail: true },
    ],
    async run(ctx) {
      await ctx.joinListener('listener')
      await ctx.talker('alice')
      await sleep(9000)
      const before = await ctx.probeListener()
      const stopped = await ctx.stopListenerPlayback()
      console.log(`   before: ${JSON.stringify(before.elements)}`)
      console.log(`   stopped: ${JSON.stringify(stopped)}`)
      await sleep(6000)
      return { before, stopped }
    },
  },

  // The output-device path.
  //
  // Voice.setOutputDevice calls setSinkId on the single audio element, so a device
  // choice is a switch on the very element every slot shares. If choosing a device
  // silences the speakers -- or if the browser routes to it and the recording shows
  // nothing -- then the tail of the recording is where that shows, which is why the
  // tail is measured at all.
  'app-output-device': {
    title: 'the real app: pick an output device while someone is talking',
    gateway: true,
    tones: [
      { hz: SIGNATURES.alice[0], label: 'alice fundamental' },
      { hz: SIGNATURES.alice[1], label: 'alice harmonic' },
    ],
    async run(ctx) {
      await ctx.joinListener('listener')
      await ctx.talker('alice')
      await sleep(7000)
      const before = await ctx.probeListener()
      console.log(`   before: ${JSON.stringify(before.elements)} rtp=${JSON.stringify(ctx.listener.stats)}`)
      const chosen = await ctx.chooseOutputDevice()
      console.log(`   output device: ${JSON.stringify(chosen)}`)
      await sleep(8000)
      const after = await ctx.probeListener()
      console.log(`   after: ${JSON.stringify(after.elements)} rtp=${JSON.stringify(ctx.listener.stats)}`)
      return { before, chosen, after }
    },
  },

  // The production shape of the same bug: the choice is remembered, so the *next*
  // session re-applies it to a freshly created element before anything has been
  // heard, and there is no user in the loop to notice anything changing.
  'app-output-device-persisted': {
    title: 'the real app: an output device remembered from a previous session',
    gateway: true,
    tones: [
      { hz: SIGNATURES.alice[0], label: 'alice fundamental' },
      { hz: SIGNATURES.alice[1], label: 'alice harmonic' },
    ],
    async run(ctx) {
      await ctx.joinListener('listener')
      const chosen = await ctx.chooseOutputDevice()
      console.log(`   output device: ${JSON.stringify(chosen)}`)
      // Reload rather than reconnect: localStorage is where the preference lives,
      // and a reload is what a user does between sessions.
      await ctx.listener.page.reload({ waitUntil: 'domcontentloaded' })
      await ctx.joinApp(ctx.listener.page, `listener2${Date.now().toString(36).slice(-4)}`)
      await ctx.talker('alice')
      await sleep(9000)
      const probed = await ctx.probeListener()
      console.log(`   after reload: ${JSON.stringify(probed.elements)}`)
      return { chosen, probed }
    },
  },

  // The diagnostic for the app's own failing case: the same tracks, but put into
  // elements created *after* the audio has been flowing for several seconds, and
  // (for one of them) into a fresh clone of the track rather than the receiver's.
  //
  // If a late element renders the audio then the failure is about when the element
  // was made; if it does not, the failure is about the track or the page.

  // Which slot is the one that renders.
  //
  // Everything else says the listener received two streams; this says whether the
  // second one carries the *same* speaker as the first. Silencing slot 0's element
  // and leaving every other element playing answers it without any in-page audio
  // graph: if 440Hz survives in the tail of the recording then slot 1 is carrying
  // alice as well, and the gateway is writing one speaker to two tracks. If it
  // stops, slot 1 is not playing anything at all.
  // The same question with one talker, where there is no second speaker to be
  // confused with. If alice survives her own slot being silenced then whatever is
  // making the sound is not the listener's playback at all.

  // One phase per voice slot: a marker tone, then that slot's element silenced.
  // Reading the recording left to right says which element was making which
  // sound, which is the only way to attribute sound to an element in a WAV.



  'app-no-gesture': {
    title: 'the real app joined with no user gesture at all (the autoplay case)',
    gateway: true,
    tones: [
      { hz: SIGNATURES.alice[0], label: 'alice fundamental' },
      { hz: SIGNATURES.alice[1], label: 'alice harmonic' },
      { hz: SIGNATURES.bob[0], label: 'gap (bob is absent)', floor: true },
    ],
    async run(ctx) {
      await ctx.joinListener('listener', { gesture: false })
      await ctx.talker('alice')
      await sleep(9000)
      const probed = await ctx.probeListener()
      console.log(`   activation: ${JSON.stringify(probed.userActivation)}`)
      console.log(`   connections: ${JSON.stringify(probed.connections)}`)
      console.log(`   inbound rtp: ${JSON.stringify(ctx.listener.stats)}`)
      console.log(`   outbound rtp: ${JSON.stringify(ctx.listener.outboundStats)}`)
      return probed
    },
  },


  'app-one-talker': {
    title: 'the real app: one talker, the listener browser under test',
    gateway: true,
    tones: [
      { hz: SIGNATURES.alice[0], label: 'alice fundamental' },
      { hz: SIGNATURES.alice[1], label: 'alice harmonic' },
      { hz: SIGNATURES.bob[0], label: 'gap (bob is absent)', floor: true },
    ],
    async run(ctx) {
      await ctx.joinListener('listener')
      await ctx.talker('alice')
      await sleep(9000)
      return await ctx.probeListener()
    },
  },

  // Four simultaneous speakers, one per slot. This is the shape of the report: a
  // conversation where more than one person is audible, and only one of them is.
  'app-four-talkers': {
    title: 'the real app: four talkers, filling every voice slot',
    gateway: true,
    tones: [
      { hz: 440, label: 'speaker 1 (440)' },
      { hz: 660, label: 'speaker 2 (660)' },
      { hz: 880, label: 'speaker 3 (880)' },
      { hz: 1320, label: 'speaker 4 (1320)' },
      { hz: 2100, label: 'gap 2100Hz', floor: true },
    ],
    async run(ctx) {
      await ctx.joinListener('listener')
      for (const voice of ['p1', 'p2', 'p3', 'p4']) await ctx.talker(voice)
      await sleep(10000)
      const probed = await ctx.probeListener()
      return { elements: probed.elements.length, transceivers: probed.transceivers }
    },
  },

  'app-two-talkers': {
    title: 'the real app: two talkers at once, so they take different voice slots',
    gateway: true,
    tones: [
      { hz: SIGNATURES.alice[0], label: 'alice fundamental' },
      { hz: SIGNATURES.bob[0], label: 'bob fundamental' },
      { hz: 2100, label: 'gap 2100Hz', floor: true },
    ],
    async run(ctx) {
      await ctx.joinListener('listener')
      await ctx.talker('alice')
      await ctx.talker('bob')
      await sleep(9000)
      const probed = await ctx.probeListener()
      // The evidence a reader needs to tell this bug from the two that look like
      // it: every slot's track is live and carrying RTP, so both speakers arrived.
      console.log(`   transceivers: ${JSON.stringify(probed.transceivers)}`)
      console.log(`   inbound rtp: ${JSON.stringify(ctx.listener.stats)}`)
      return { transceivers: probed.transceivers, elements: probed.elements.length }
    },
  },

  'app-late-talker': {
    title: 'the real app: a talker who starts speaking after the listener joined',
    gateway: true,
    tones: [
      { hz: SIGNATURES.alice[0], label: 'alice fundamental' },
      { hz: SIGNATURES.alice[1], label: 'alice harmonic' },
      { hz: SIGNATURES.bob[0], label: 'gap (bob is absent)', floor: true },
    ],
    async run(ctx) {
      await ctx.joinListener('listener')
      await sleep(4000)
      await ctx.talker('alice')
      await sleep(7000)
      return await ctx.probeListener()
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
  const voices = writeVoices(dir)
  // Four more, for filling every slot at once. Each is a single tone at a
  // frequency none of the others uses, so "all four speakers are audible" is four
  // separate claims rather than one.
  for (const [name, frequency] of Object.entries(FOUR_TALKERS)) {
    const path = join(dir, `${name}.wav`)
    writeFileSync(path, wav(render({ frequencies: [frequency], onMs: 400, periodMs: 800, seconds: 40 })))
    voices[name] = path
  }
  const run = Date.now().toString(36).slice(-4)

  console.log(`scenario: ${scenario.title}`)

  const browsers = []
  const servers = []
  let origin = ''
  const open = async (browserArgs) => {
    // Headed throughout: headless Chromium is allowed to render audio into
    // nothing, and the difference between "no audio output" and "no audio" is
    // precisely what this test exists to find.
    const browser = await chromium.launch({ headless: false, args: browserArgs })
    browsers.push(browser)
    return browser
  }

  let listener = null
  const ctx = {
    url: args.url,
    get listener() {
      return listener
    },

    /**
     * plainOrigin serves an empty page over http on loopback.
     *
     * 127.0.0.1 is a secure origin, which is the only reason this exists:
     * getUserMedia does not exist on about:blank, and a control that needed the
     * gateway for a secure origin would no longer be a control.
     */
    async plainOrigin() {
      if (origin) return origin
      const server = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<!doctype html><body><button id="go">play</button></body>')
      })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address()
      servers.push(server)
      origin = `http://127.0.0.1:${port}/`
      return origin
    },

    /** openSpeakerBrowser launches the browser whose output is recorded. */
    async openSpeakerBrowser() {
      const browser = await open(SPEAKER_ARGS)
      const context = await browser.newContext({ permissions: ['microphone'] })
      const page = await context.newPage()
      // Only to enumerate the transceivers: which receiver is which voice slot is
      // the difference between "one speaker is missing" and "the element is
      // playing the wrong track", and the app does not label them.
      await page.addInitScript(initScript)
      const errors = []
      page.on('pageerror', (e) => errors.push(String(e)))
      page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
      return { browser, page, errors }
    },

    async talker(voice) {
      const page = await ctx.talkerBrowserPage(async (p) => {
        await ctx.joinApp(p, `${voice}${run}`)
      }, voice)
      return page
    },

    /** talkerBrowserPage opens a talker-configured browser and hands over its page. */
    async talkerBrowserPage(what, voice = 'alice') {
      // Each talker captures its own fixture. This once hardcoded alice's, so every
      // "second speaker" sent alice's tone and was then reported inaudible at its
      // own frequency -- a test bug that read exactly like a playback bug.
      if (!voices[voice]) throw new Error(`no fixture for talker ${voice}`)
      const browser = await open([
        ...TALKER_BASE_ARGS,
        ...(args.muteTalkers ? ['--mute-audio'] : []),
        `--use-file-for-fake-audio-capture=${voices[voice]}`,
      ])
      const context = await browser.newContext({ permissions: ['microphone'] })
      const page = await context.newPage()
      await what(page)
      return page
    },

    async joinListener(name, options = {}) {
      listener = await ctx.openSpeakerBrowser()
      await ctx.joinApp(listener.page, `${name}${run}`, options)
      listener.name = name
    },

    /** joinApp drives the real join form: fill, click, wait for the workspace. */
    async joinApp(page, name, { gesture = true } = {}) {
      await page.goto(args.url, { waitUntil: 'domcontentloaded' })
      await page.waitForSelector('#display-name', { timeout: 20000 })
      await page.waitForSelector('.segmented-item', { timeout: 20000 })
      await page.fill('#display-name', name)
      if (gesture) {
        // The one and only user gesture in this harness. Nothing after it is
        // allowed to lean on an autoplay override.
        await page.click('button[type=submit]')
      } else {
        // Submitted from script, so the page has never been activated by a real
        // click. Every other browser test here launches Chromium with
        // --autoplay-policy=no-user-gesture-required and could not tell the
        // difference; this one can.
        await page.evaluate(() => document.querySelector('form').requestSubmit())
      }
      await page.waitForSelector('.workspace', { timeout: 20000 })
    },

    /**
     * stopListenerPlayback pauses the app's audio elements and then plays a marker.
     *
     * The marker is 3kHz on the real destination through an AudioContext the test
     * owns, which is the only way to know when in the recording the elements were
     * stopped: without it the two halves of the WAV cannot be lined up with what
     * the page was doing.
     */
    async stopListenerPlayback() {
      if (!listener) return { error: 'no listener joined' }
      return await listener.page.evaluate(async () => {
        const elements = [...document.querySelectorAll('audio')]
        for (const el of elements) {
          el.pause()
          if (el.srcObject) el.srcObject = null
        }
        const ctx = new AudioContext({ sampleRate: 48000 })
        await ctx.resume()
        const osc = ctx.createOscillator()
        osc.type = 'sine'
        osc.frequency.value = 3000
        const gain = ctx.createGain()
        // A marker at full scale would be indistinguishable from a voice; a tenth
        // of it is unmistakable and 20dB under anything the app would play.
        gain.gain.value = 0.1
        osc.connect(gain)
        gain.connect(ctx.destination)
        osc.start()
        // The marker is deliberately left running until the page goes away: the
        // claim being made is about the *end* of the recording, so the tone has to
        // still be sounding there.
        await new Promise((r) => setTimeout(r, 1500))
        return { paused: elements.length, marker: 'playing until the page closes', state: ctx.state }
      })
    },

    /**
     * chooseOutputDevice picks a real output device through the real settings UI.
     *
     * Driven through the page rather than by calling setSinkId directly, because
     * the application's own call site is `Voice.setOutputDevice` and a test that
     * bypassed it would pass while the button was broken.
     */
    async chooseOutputDevice() {
      if (!listener) return { error: 'no listener joined' }
      const devices = await listener.page.evaluate(async () =>
        (await navigator.mediaDevices.enumerateDevices())
          .filter((d) => d.kind === 'audiooutput')
          .map((d) => ({ deviceId: d.deviceId, label: d.label })),
      )
      // "none" opens the settings page and changes nothing, which separates "the
      // settings page broke playback" from "switching the output broke playback".
      await listener.page.click('button[aria-label=Settings]')
      if (args.output === 'none') {
        return { available: devices, chosen: '(none)' }
      }
      // The first entry is whatever Chromium considers the default; the point is to
      // choose a specific one, so take any that is not the first, unless the caller
      // asked for the default itself.
      const target =
        args.output === 'default'
          ? (devices[0] ?? null)
          : (devices.find((d) => d.deviceId !== devices[0]?.deviceId) ?? devices[0])
      if (!target) return { error: 'no audio outputs', devices }

      await listener.page.waitForSelector('select[aria-label="Output device"]', { timeout: 10000 })
      await listener.page.selectOption('select[aria-label="Output device"]', target.deviceId)
      await sleep(1500)
      const element = await listener.page.evaluate(() => {
        const el = document.querySelector('audio')
        return el ? { sinkId: el.sinkId ?? '', paused: el.paused, currentTime: Number(el.currentTime.toFixed(3)) } : null
      })
      return { available: devices, chosen: target, element }
    },

    /**
     * probeListener reports what the app's playback looks like from inside.
     *
     * Recorded because the recording alone cannot say *why* it is silent: an
     * element that was never played, an element with one track where four were
     * expected, and an element paused for want of a gesture are three different
     * bugs with the same symptom in a WAV.
     */
    /** answerSdp returns the whole audio part of the browser's remote description. */
    async answerSdp() {
      if (!listener) return []
      return await listener.page.evaluate(() => {
        const sections = []
        for (const pc of window.__neoPeers ?? []) {
          const sdp = pc.remoteDescription ? pc.remoteDescription.sdp : ''
          let section = null
          for (const line of sdp.split(/\r?\n/)) {
            if (line.startsWith('m=')) section = line.startsWith('m=audio') ? [] : null
            if (section) section.push(line.trim())
          }
          sections.push(...section)
        }
        return sections
      })
    },

    async probeListener() {
      if (!listener) return { error: 'no listener joined' }
      listener.stats = await listener.page.evaluate(STATS)
      listener.outboundStats = await listener.page.evaluate(OUTBOUND)
      return await listener.page.evaluate(async () => {
        const elements = [...document.querySelectorAll('audio')].map((el) => ({
          tracks: el.srcObject ? el.srcObject.getTracks().length : 0,
          trackIds: el.srcObject ? el.srcObject.getAudioTracks().map((t) => t.id.slice(0, 8)) : [],
          paused: el.paused,
          readyState: el.readyState,
          currentTime: Number(el.currentTime.toFixed(3)),
          muted: el.muted,
          volume: el.volume,
          error: el.error ? el.error.code : null,
          sinkId: el.sinkId ?? '',
          connected: el.isConnected,
        }))
        // One entry per transceiver, in m-line order, so the position of the voice
        // slots relative to the microphone's m-line is visible.
        const transceivers = []
        for (const pc of window.__neoPeers ?? []) {
          for (const t of pc.getTransceivers()) {
            if (t.receiver.track.kind !== 'audio') continue
            transceivers.push({
              mid: t.mid,
              direction: t.currentDirection,
              receiverTrack: t.receiver.track.id.slice(0, 8),
              muted: t.receiver.track.muted,
              readyState: t.receiver.track.readyState,
            })
          }
        }
        // getContributingSources names the SSRCs actually feeding each receiver
        // track, which is the only in-browser way to tell what arrived on which
        // m-line: getStats() counts packets but does not attribute them.
        const contributors = []
        for (const pc of window.__neoPeers ?? []) {
          for (const t of pc.getTransceivers()) {
            if (t.receiver.track.kind !== 'audio') continue
            let sources = []
            try {
              sources = (await t.receiver.getContributingSources()).map((c) => c.source)
            } catch (e) {
              sources = ['error: ' + String(e)]
            }
            contributors.push({ mid: t.mid, sources })
          }
        }

        const connections = []
        for (const pc of window.__neoPeers ?? []) {
          connections.push({
            connectionState: pc.connectionState,
            iceConnectionState: pc.iceConnectionState,
            signalingState: pc.signalingState,
          })
        }
        return {
          elements,
          transceivers,
          contributors,
          connections,
          userActivation: navigator.userActivation
            ? { isActive: navigator.userActivation.isActive, hasBeenActive: navigator.userActivation.hasBeenActive }
            : null,
        }
      })
    },
  }

  let detail = {}
  try {
    // Every scenario gets a page of its own to build whatever it needs on; the
    // gateway scenarios go on to open a listener browser as well.
    ctx.page = (await ctx.openSpeakerBrowser()).page
    detail = await scenario.run(ctx)
  } finally {
    for (const b of browsers) await b.close().catch(() => {})
    for (const s of servers) s.close()
  }

  const report = { scenario: args.scenario, title: scenario.title, detail }
  writeFileSync(join(args.out, 'drive.json'), JSON.stringify(report, null, 2))
  console.log(`  drive done: ${JSON.stringify(detail)}`)
}

async function analyseRun(args) {
  const scenario = SCENARIOS[args.scenario]
  if (!scenario) {
    console.error(`unknown scenario ${args.scenario}`)
    process.exit(3)
  }
  const wav = readWav(args.recording)
  const result = analyse(wav, scenario.tones)
  if (scenario.informational) {
    console.log('')
    console.log(`  INFO: ${scenario.title} (not judged on the recording)`)
    process.exit(0)
  }
  console.log(
    `\n  recording: ${result.seconds}s @ ${result.sampleRate}Hz, peak rms ${result.peakRmsDb}dBFS, ${result.tones[0].windows} windows`,
  )

  // How quiet the recording is where nothing was supposed to play.
  //
  // This is measured rather than assumed because the floor is not where a
  // recording's bit depth suggests: Chromium's audio pipeline, PulseAudio's mixer
  // and the recorder each resample, and their combined images show up tens of dB
  // above the 16-bit floor. Judging an expected tone against a fixed threshold
  // therefore means choosing a number that is right for one chain and wrong for
  // the next, so the bar is set relative to the artifact floor of this recording
  // and only floored at an absolute level that catches "the output is silent".
  const references = result.tones.filter((t) => t.floor)
  const artifactFloorDb = references.length
    ? Math.max(...references.map((t) => t.meanDb))
    : -120
  const threshold = scenario.absolute
    ? args.audibleDb
    : Math.max(artifactFloorDb + 12, args.silentDb)
  console.log(
    `  artifact floor ${artifactFloorDb.toFixed(1)}dBFS, a tone counts as rendered above ${threshold.toFixed(1)}dBFS`,
  )

  const failures = []
  for (const tone of result.tones) {
    if (tone.floor) {
      // Reported, not asserted. These frequencies are what the bar above is
      // calibrated against, so judging them by the same bar would be circular.
      console.log(
        `   --- ${tone.label.padEnd(28)} ${String(tone.hz).padStart(5)}Hz  ` +
          `mean ${String(tone.meanDb).padStart(6)}  body ${String(tone.bodyDb).padStart(6)}  ` +
          `tail ${String(tone.tailDb).padStart(6)}dBFS  (reference)`,
      )
      continue
    }
    // A tone declared silent is judged against the fixed floor whatever the
    // scenario's mode, because "nothing at all is rendered" has to be an
    // assertion somebody can fail rather than a bar calibrated to nothing.
    // A tone marked `tail` is judged on the tail of the recording and a tone
    // marked `silentTail` on the tail being quiet: both are how a scenario that
    // changes something half way through says what it means.
    let level
    let bar
    if (tone.silent) {
      level = tone.meanDb
      bar = args.floorDb
    } else if (tone.tail) {
      level = tone.tailDb
      bar = threshold
    } else if (tone.silentTail) {
      level = tone.tailDb
      bar = args.floorDb
    } else {
      level = tone.meanDb
      bar = threshold
    }
    const ok = tone.silent || tone.silentTail ? level < bar : level > bar
    console.log(
      `   ${ok ? 'ok  ' : 'FAIL'} ${tone.label.padEnd(28)} ${String(tone.hz).padStart(5)}Hz  ` +
        `mean ${String(tone.meanDb).padStart(6)}  peak ${String(tone.peakDb).padStart(6)}  ` +
        `body ${String(tone.bodyDb).padStart(6)}  tail ${String(tone.tailDb).padStart(6)}dBFS`,
    )
    if (!ok) {
      failures.push(
        `${tone.label} (${tone.hz}Hz, ${level}dBFS, ${tone.silent || tone.silentTail ? 'should be quiet' : `bar was ${bar.toFixed(1)}`})`,
      )
    }
  }
  // Only a scenario that asks for it asserts its reference frequencies. Where
  // several loud tones share a recording a reference can pick up their
  // intermodulation, and asserting against that measures arithmetic.
  if (scenario.assertFloors) {
    for (const tone of references) {
      const ok = tone.meanDb < args.floorDb
      console.log(`   ${ok ? 'ok  ' : 'FAIL'} ${tone.label.padEnd(24)} ${String(tone.hz).padStart(5)}Hz  mean ${String(tone.meanDb).padStart(6)}dBFS  (must be silent)`)
      if (!ok) failures.push(`${tone.label} (${tone.hz}Hz, ${tone.meanDb}dBFS, should be silent)`)
    }
  }

  writeFileSync(
    join(args.out, 'analysis.json'),
    JSON.stringify(
      {
        scenario: args.scenario,
        title: scenario.title,
        ...result,
        artifactFloorDb: Number(artifactFloorDb.toFixed(1)),
        thresholdDb: Number(threshold.toFixed(1)),
        failures,
      },
      null,
      2,
    ),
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