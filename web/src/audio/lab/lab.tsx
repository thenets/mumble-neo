// The audio lab (web/audio-lab.html): the whole voice pipeline looped back on
// one page, with a simulated network in the middle and no server.
//
//   source -> neo-capture -> [RNNoise -> AutoLevel/gain] -> Gate -> VoiceEncoder -> [loss/jitter/reorder/dup]
//     -> SpeakerManager (Reorder -> VoiceDecoder) -> neo-playback -> speakers
//
// In the real client the encoder and SpeakerManager live in the engine worker;
// here they run on the main thread, which exercises the same code. The page
// exposes window.__audioLab for lab-check.mjs.
//
// __audioLab.stereo() runs the screen share audio path instead: 440 Hz on the
// left and 660 Hz on the right -> stereo 'neo-capture' -> stereo music Opus ->
// SpeakerManager (stereo decoder) -> the stereo share playback node, and
// reports the loudest frequency of each output channel.
//
// .tsx although it has no JSX: tsconfig.worker.json takes src/audio/**/*.ts,
// and this file is DOM code, so the extension keeps it in the app project
// only.

import type { CaptureIn, CaptureOut } from '../../contracts/worklet'
import { VoiceEncoder, type EncodedVoice } from '../encoder'
import { analysisDb, applyGain, AutoLevel, AUTO_RELEASE_MS, framePeakDb, type AutoLevelState } from '../autoLevel'
import { Denoiser } from '../denoise'
import type { ProbeResult } from './denoise-probe.worker'
import type { DenoiserKind } from '../../contracts/engine'
import { FLOOR_DB, Gate, dbFromRms, dbToFraction, frameDb, type GateMode } from '../gate'
import { AudioGraph, shareKey } from '../graph'
import { closeMicrophone, openMicrophone } from '../devices'
import { SpeakerManager, type SpeakerStatsSnapshot } from '../speakers'
import type { PlaybackOutExt } from '../playout'

const SESSION = 1

export interface StereoResult {
  /** Loudest frequency on each output channel, Hz. */
  leftHz: number
  rightHz: number
  /** Level of the other channel's tone on each channel, relative to its own, dB. */
  leftCrossDb: number
  rightCrossDb: number
  framesEncoded: number
  framesDecoded: number
  framesPlayed: number
  errors: string[]
}

/** Peak frequency, and the level at `other` Hz relative to the peak (dB), of one analyser. */
function spectrum(a: AnalyserNode, other: number): { hz: number; crossDb: number } {
  const bins = new Float32Array(a.frequencyBinCount)
  a.getFloatFrequencyData(bins)
  const binHz = a.context.sampleRate / a.fftSize
  let best = 0
  for (let i = 1; i < bins.length; i++) if (bins[i]! > bins[best]!) best = i
  // The other tone's strongest bin within +-2 bins (window leakage).
  const k = Math.round(other / binHz)
  let cross = -Infinity
  for (let i = k - 2; i <= k + 2; i++) cross = Math.max(cross, bins[i] ?? -Infinity)
  return { hz: best * binHz, crossDb: cross - bins[best]! }
}

/** The share audio path in stereo, for ms; see the header. */
async function runStereo(ms: number): Promise<StereoResult> {
  const errors: string[] = []
  const graph = new AudioGraph()
  await graph.ready
  const ctx = graph.ctx
  const merger = new ChannelMergerNode(ctx, { numberOfInputs: 2 })
  const tones = [440, 660].map((frequency, ch) => {
    const osc = new OscillatorNode(ctx, { type: 'sine', frequency })
    const amp = new GainNode(ctx, { gain: 0.25 })
    osc.connect(amp).connect(merger, 0, ch)
    osc.start()
    return osc
  })
  const key = shareKey(SESSION)
  let tap: { splitter: ChannelSplitterNode; left: AnalyserNode; right: AnalyserNode } | null = null
  const speakers: SpeakerManager = new SpeakerManager({
    channels: () => 2,
    needSpeaker: (session) => {
      void graph.addSpeaker(key, 'share').then((port) => {
        if (!port) return
        speakers.attachPort(session, port)
        const out = graph.speakerOutput(key)!
        const splitter = new ChannelSplitterNode(ctx, { numberOfOutputs: 2 })
        const left = new AnalyserNode(ctx, { fftSize: 8192 })
        const right = new AnalyserNode(ctx, { fftSize: 8192 })
        out.connect(splitter)
        splitter.connect(left, 0)
        splitter.connect(right, 1)
        tap = { splitter, left, right }
      })
    },
    releaseSpeaker: () => graph.removeSpeaker(key),
    onError: (_s, e) => errors.push(`decoder: ${e.message}`),
  })
  const encoder = new VoiceEncoder({
    channels: 2,
    application: 'audio',
    bitrate: 96_000,
    // Straight to the receiver: the network impairments are phase 1's job.
    onPacket: (p) => speakers.receive(SESSION, { seq: p.seq, payload: p.payload, terminator: p.terminator }),
    onError: (e) => errors.push(`encoder: ${e.message}`),
  })
  const port = await graph.startShareCapture(merger, 2)
  port.onmessage = (ev: MessageEvent<CaptureOut>) => {
    if (ev.data.t === 'frame') encoder.encode(ev.data.pcm)
  }
  port.postMessage({ t: 'start' } satisfies CaptureIn)
  await new Promise((r) => setTimeout(r, ms))
  const t = tap as { left: AnalyserNode; right: AnalyserNode } | null
  const l = t ? spectrum(t.left, 660) : { hz: 0, crossDb: 0 }
  const r = t ? spectrum(t.right, 440) : { hz: 0, crossDb: 0 }
  const result: StereoResult = {
    leftHz: l.hz,
    rightHz: r.hz,
    leftCrossDb: l.crossDb,
    rightCrossDb: r.crossDb,
    framesEncoded: encoder.stats.framesEncoded,
    framesDecoded: speakers.stats()[SESSION]?.framesDecoded ?? 0,
    framesPlayed: speakers.playbackOf(SESSION)?.framesPlayed ?? 0,
    errors,
  }
  port.postMessage({ t: 'stop' } satisfies CaptureIn)
  for (const o of tones) o.stop()
  encoder.close()
  speakers.dispose()
  await graph.close()
  return result
}

export interface LabOptions {
  source: 'bursts' | 'tone' | 'silence' | 'mic'
  mode: 'vad' | 'always'
  /** Automatic audio: RNNoise, then AutoLevel's gain and threshold, as the engine does it. */
  auto: boolean
  thresholdDb: number
  releaseMs: number
  bitrateKbps: number
  lossPct: number
  jitterMs: number
  reorderPct: number
  dupPct: number
}

export interface LabState {
  running: boolean
  sampleRate: number
  framesCaptured: number
  inputDb: number
  gateOpen: boolean
  /** RNNoise is running (automatic audio). */
  rnnoise: boolean
  /** Automatic audio's last frame; null when it is off. */
  auto: AutoLevelState | null
  /** The highest gain automatic audio applied this run. */
  maxGainDb: number
  framesSent: number
  framesEncoded: number
  bytesEncoded: number
  terminators: number
  packetsDelivered: number
  packetsDropped: number
  speaker: SpeakerStatsSnapshot | null
  playback: PlaybackOutExt | null
  playbackStates: string[]
  outputDb: number
  maxOutputDb: number
  errors: string[]
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

function readOptions(): LabOptions {
  const num = (id: string) => Number($<HTMLInputElement>(id).value)
  return {
    source: $<HTMLSelectElement>('source').value as LabOptions['source'],
    mode: $<HTMLSelectElement>('mode').value as LabOptions['mode'],
    auto: $<HTMLInputElement>('auto').checked,
    thresholdDb: num('threshold'),
    releaseMs: num('release'),
    bitrateKbps: num('bitrate'),
    lossPct: num('loss'),
    jitterMs: num('jitter'),
    reorderPct: num('reorder'),
    dupPct: num('dup'),
  }
}

function writeOptions(o: Partial<LabOptions>): void {
  const set = (id: string, v: string | number | undefined) => {
    if (v === undefined) return
    const el = $<HTMLInputElement | HTMLSelectElement>(id)
    el.value = String(v)
    el.dispatchEvent(new Event('input'))
  }
  set('source', o.source)
  set('mode', o.mode)
  if (o.auto !== undefined) {
    $<HTMLInputElement>('auto').checked = o.auto
    $('auto').dispatchEvent(new Event('input'))
  }
  set('threshold', o.thresholdDb)
  set('release', o.releaseMs)
  set('bitrate', o.bitrateKbps)
  set('loss', o.lossPct)
  set('jitter', o.jitterMs)
  set('reorder', o.reorderPct)
  set('dup', o.dupPct)
}

class Lab {
  state: LabState = Lab.blank()
  private graph: AudioGraph | null = null
  private gate: Gate | null = null
  private denoiser: Denoiser | null = null
  private autoLevel = new AutoLevel()
  private lastGainDb = 0
  private encoder: VoiceEncoder | null = null
  private speakers: SpeakerManager | null = null
  private mic: MediaStream | null = null
  private timers: number[] = []
  private stopSource: (() => void) | null = null
  private opts: LabOptions = readOptions()

  static blank(): LabState {
    return {
      running: false,
      sampleRate: 0,
      framesCaptured: 0,
      inputDb: FLOOR_DB,
      gateOpen: false,
      rnnoise: false,
      auto: null,
      maxGainDb: -Infinity,
      framesSent: 0,
      framesEncoded: 0,
      bytesEncoded: 0,
      terminators: 0,
      packetsDelivered: 0,
      packetsDropped: 0,
      speaker: null,
      playback: null,
      playbackStates: [],
      outputDb: FLOOR_DB,
      maxOutputDb: FLOOR_DB,
      errors: [],
    }
  }

  /** Settings that apply live (gate, bitrate, network). */
  retune(o: LabOptions): void {
    this.opts = o
    this.gate?.configure(
      o.auto
        ? { mode: this.gateMode(o), releaseMs: AUTO_RELEASE_MS, requireVoiced: true }
        : { mode: this.gateMode(o), thresholdDb: o.thresholdDb, releaseMs: o.releaseMs, requireVoiced: false },
    )
    this.gate?.setManual({ pttDown: o.mode === 'always' })
    this.encoder?.setBitrate(o.bitrateKbps * 1000)
  }

  private gateMode(o: LabOptions): GateMode {
    return o.mode === 'always' ? 'ptt' : 'vad'
  }

  async start(o: LabOptions = readOptions()): Promise<void> {
    if (this.state.running) await this.stop()
    this.state = Lab.blank()
    this.opts = o
    const graph = new AudioGraph()
    this.graph = graph
    this.state.sampleRate = graph.sampleRate
    await graph.ready

    this.gate = new Gate({ mode: this.gateMode(o), thresholdDb: o.thresholdDb, releaseMs: o.releaseMs, preRollFrames: 2 })
    this.gate.setManual({ pttDown: o.mode === 'always' })
    this.autoLevel = new AutoLevel()
    this.lastGainDb = 0
    if (o.auto) {
      try {
        this.denoiser = await Denoiser.load()
        this.state.rnnoise = true
      } catch (e) {
        this.error(`RNNoise: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    this.retune(o)

    this.speakers = new SpeakerManager({
      needSpeaker: (session) => {
        void graph.addSpeaker(session, 'loopback').then((port) => port && this.speakers?.attachPort(session, port))
      },
      releaseSpeaker: (session) => graph.removeSpeaker(session),
      onError: (_s, e) => this.error(`decoder: ${e.message}`),
    })

    this.encoder = new VoiceEncoder({
      bitrate: o.bitrateKbps * 1000,
      onPacket: (p) => this.network(p),
      onError: (e) => this.error(`encoder: ${e.message}`),
    })

    // Output level, measured on the speaker bus.
    const analyser = graph.ctx.createAnalyser()
    analyser.fftSize = 2048
    graph.output.connect(analyser)
    const buf = new Float32Array(analyser.fftSize)

    const port = await graph.startCapture(await this.source(o, graph))
    port.onmessage = (ev: MessageEvent<CaptureOut>) => this.onFrame(ev.data)
    port.postMessage({ t: 'start' } satisfies CaptureIn)

    this.timers.push(
      window.setInterval(() => {
        analyser.getFloatTimeDomainData(buf)
        let s = 0
        for (const v of buf) s += v * v
        const db = dbFromRms(Math.sqrt(s / buf.length))
        this.state.outputDb = db
        this.state.maxOutputDb = Math.max(this.state.maxOutputDb, db)
        const all = this.speakers?.stats() ?? {}
        this.state.speaker = all[SESSION] ?? this.state.speaker
        const enc = this.encoder?.stats
        if (enc) {
          this.state.framesEncoded = enc.framesEncoded
          this.state.bytesEncoded = enc.bytes
          this.state.terminators = enc.terminators
        }
        render(this.state)
      }, 100),
    )
    // The playback worklet's own stats (with the lab-only extras).
    this.timers.push(
      window.setInterval(() => {
        const p = this.speakers?.playbackOf(SESSION) as PlaybackOutExt | null | undefined
        if (p) {
          this.state.playback = p
          const states = this.state.playbackStates
          if (states[states.length - 1] !== p.state) states.push(p.state)
        }
      }, 250),
    )
    this.state.running = true
  }

  async stop(): Promise<void> {
    for (const t of this.timers) window.clearInterval(t)
    this.timers = []
    this.stopSource?.()
    this.stopSource = null
    this.encoder?.close()
    this.encoder = null
    this.denoiser?.destroy()
    this.denoiser = null
    this.speakers?.dispose()
    this.speakers = null
    closeMicrophone(this.mic)
    this.mic = null
    await this.graph?.close()
    this.graph = null
    this.state.running = false
  }

  private async source(o: LabOptions, graph: AudioGraph): Promise<MediaStream | AudioNode> {
    if (o.source === 'mic') {
      // Automatic audio does its own gain and noise removal; the browser's would fight it.
      this.mic = await openMicrophone(o.auto ? { autoGain: false, noiseSuppression: false } : {})
      return this.mic
    }
    const ctx = graph.ctx
    const osc = new OscillatorNode(ctx, { type: 'sine', frequency: 440 })
    // 'silence' is the oscillator at zero gain: real frames, all of them silent.
    const amp = new GainNode(ctx, { gain: o.source === 'tone' ? 0.25 : 0 })
    osc.connect(amp)
    osc.start()
    if (o.source === 'bursts') {
      // 1 s on, 0.5 s off, scheduled ahead in a loop.
      let t = ctx.currentTime + 0.05
      const schedule = () => {
        while (t < ctx.currentTime + 3) {
          amp.gain.setValueAtTime(0.25, t)
          amp.gain.setValueAtTime(0, t + 1)
          t += 1.5
        }
      }
      schedule()
      this.timers.push(window.setInterval(schedule, 1000))
    }
    this.stopSource = () => {
      osc.stop()
      osc.disconnect()
      amp.disconnect()
    }
    return amp
  }

  private onFrame(m: CaptureOut): void {
    if (m.t !== 'frame' || !this.gate || !this.encoder) return
    this.state.framesCaptured++
    let db = m.db
    let voiced = true
    if (this.opts.auto) {
      const p = this.denoiser ? this.denoiser.process(m.pcm) : null
      const st = this.autoLevel.analyse(analysisDb(m.pcm), p, framePeakDb(m.pcm), m.clip)
      this.gate.configure({ thresholdDb: st.thresholdDb })
      applyGain(m.pcm, st.gainDb, this.lastGainDb)
      this.lastGainDb = st.gainDb
      db = frameDb(m.pcm)
      voiced = st.voiced
      this.state.auto = st
      this.state.maxGainDb = Math.max(this.state.maxGainDb, st.gainDb)
    }
    this.state.inputDb = db
    const d = this.gate.push(m.pcm, db, voiced)
    this.state.gateOpen = d.open
    for (const f of d.send) {
      this.encoder.encode(f)
      this.state.framesSent++
    }
    if (d.closed) this.encoder.end()
  }

  /** The simulated network between encoder and receiver. */
  private network(p: EncodedVoice): void {
    const o = this.opts
    const r = Math.random
    if (!p.terminator && r() * 100 < o.lossPct) {
      this.state.packetsDropped++
      return
    }
    const copies = r() * 100 < o.dupPct ? 2 : 1
    // Packets still "in flight" when the lab restarts belong to the old run.
    const speakers = this.speakers
    for (let i = 0; i < copies; i++) {
      let delay = 2 + r() * o.jitterMs
      if (r() * 100 < o.reorderPct) delay += 30
      window.setTimeout(() => {
        if (this.speakers !== speakers || !speakers) return
        this.state.packetsDelivered++
        speakers.receive(SESSION, { seq: p.seq, payload: p.payload, terminator: p.terminator })
      }, delay)
    }
  }

  private error(msg: string): void {
    this.state.errors.push(msg)
    $('error').textContent = this.state.errors.slice(-5).join('\n')
  }
}

function dl(id: string, rows: [string, string | number][]): void {
  $(id).innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')
}

const fmt = (x: number | undefined, d = 0) => (x === undefined || !Number.isFinite(x) ? '–' : x.toFixed(d))

function render(s: LabState): void {
  $('in-meter').style.width = `${Math.max(0, Math.min(1, dbToFraction(s.inputDb))) * 100}%`
  $('out-meter').style.width = `${Math.max(0, Math.min(1, dbToFraction(s.outputDb))) * 100}%`
  $('gate-card').classList.toggle('gate-open', s.gateOpen)
  dl('input-stats', [
    ['Context rate', `${s.sampleRate} Hz`],
    ['Level', `${fmt(s.inputDb, 1)} dBFS`],
    ['Gate', s.gateOpen ? 'open' : 'closed'],
    ...(s.auto
      ? ([
          ['RNNoise', s.rnnoise ? 'on' : 'unavailable'],
          ['Gain', `${fmt(s.auto.gainDb, 1)} dB`],
          ['Noise floor', `${fmt(s.auto.noiseDb, 1)} dBFS`],
          ['Threshold', `${fmt(s.auto.thresholdDb, 1)} dBFS`],
          ['Speech', s.auto.speechDb === null ? '–' : `${fmt(s.auto.speechDb, 1)} dBFS`],
          ['Voiced / attempt', `${s.auto.voiced ? 'yes' : 'no'} / ${s.auto.attempt ? 'yes' : 'no'}`],
        ] as [string, string][])
      : []),
    ['Frames captured', s.framesCaptured],
    ['Frames sent', s.framesSent],
    ['Frames encoded', s.framesEncoded],
    ['Avg bytes/frame', s.framesEncoded ? fmt(s.bytesEncoded / s.framesEncoded) : '–'],
    ['Terminators', s.terminators],
  ])
  const sp = s.speaker
  dl('recv-stats', [
    ['Delivered', s.packetsDelivered],
    ['Dropped by network', s.packetsDropped],
    ['Decoded', sp?.framesDecoded ?? 0],
    ['Lost (marked)', sp?.lost ?? 0],
    ['Late / dup', sp?.late ?? 0],
  ])
  const p = s.playback
  dl('play-stats', [
    ['State', p?.state ?? '–'],
    ['Buffered', `${fmt(p?.bufferedMs)} ms`],
    ['Target', `${fmt(p?.targetMs)} ms`],
    ['Jitter', `${fmt(p?.jitterMs, 1)} ms`],
    ['Underruns', p?.underruns ?? 0],
    ['Concealed', `${fmt(p?.concealedMs)} ms`],
    ['Dropped (excess delay)', p?.dropped ?? 0],
    ['Frames played', p?.framesPlayed ?? 0],
    ['Drift adjust', fmt(p?.adjust, 3)],
    ['Output', `${fmt(s.outputDb, 1)} dBFS (max ${fmt(s.maxOutputDb, 1)})`],
  ])
}

const lab = new Lab()

for (const id of ['threshold', 'release', 'bitrate', 'loss', 'jitter', 'reorder', 'dup']) {
  const input = $<HTMLInputElement>(id)
  const show = () => {
    $(`${id}-v`).textContent = input.value
    lab.retune(readOptions())
  }
  input.addEventListener('input', show)
  show()
}
for (const id of ['mode', 'auto']) $(id).addEventListener('input', () => lab.retune(readOptions()))

const startBtn = $<HTMLButtonElement>('start')
const stopBtn = $<HTMLButtonElement>('stop')
startBtn.addEventListener('click', () => {
  $('error').textContent = ''
  startBtn.disabled = true
  lab
    .start()
    .then(() => (stopBtn.disabled = false))
    .catch((e: unknown) => {
      $('error').textContent = String(e instanceof Error ? (e.stack ?? e.message) : e)
      startBtn.disabled = false
    })
})
stopBtn.addEventListener('click', () => {
  stopBtn.disabled = true
  void lab.stop().then(() => (startBtn.disabled = false))
})
render(lab.state)

declare global {
  interface Window {
    __audioLab: {
      state: () => LabState
      configure: (o: Partial<LabOptions>) => void
      start: (o?: Partial<LabOptions>) => Promise<void>
      stop: () => Promise<void>
      stereo: (ms?: number) => Promise<StereoResult>
      /** Load a noise remover in a module Worker, as the engine does, and run noise through it there. */
      probeWorkerDenoiser: (kind?: DenoiserKind) => Promise<ProbeResult>
    }
  }
}

window.__audioLab = {
  state: () => lab.state,
  configure: (o) => writeOptions(o),
  start: async (o) => {
    if (o) writeOptions(o)
    await lab.start(readOptions())
  },
  stop: () => lab.stop(),
  stereo: async (ms = 3000) => {
    await lab.stop()
    return runStereo(ms)
  },
  probeWorkerDenoiser: (kind = 'rnnoise') =>
    new Promise((resolve) => {
      const w = new Worker(new URL('./denoise-probe.worker.ts', import.meta.url), { type: 'module' })
      w.onmessage = (ev: MessageEvent<ProbeResult>) => {
        resolve(ev.data)
        w.terminate()
      }
      w.onerror = (ev) => {
        resolve({ ok: false, error: ev.message || 'worker error' })
        w.terminate()
      }
      w.postMessage(kind)
    }),
}
