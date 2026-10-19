// Wave 1 (agent 7: web audio/**) owns this file.
//
// Main-thread audio graph: the AudioContext and its worklet nodes. The engine
// worker does the actual work; this module only builds nodes and hands their
// MessagePorts over (Engine.attachCapturePort / attachSpeakerPort).
//
//   mic MediaStream -> MediaStreamSource -> 'neo-capture' -> (silent sink)
//   'neo-playback' (one per speaker) -> Gain (volume, local mute, priority
//       ducking) -> [HRTF Panner when positional] -> master -> output
//
// Output device: AudioContext.setSinkId where it exists (Chromium); otherwise
// master is routed into a MediaStreamAudioDestinationNode played by a hidden
// <audio> element, whose setSinkId picks the device (Firefox).
//
// Create the graph from a user gesture (click/keypress): browsers start an
// AudioContext created outside one suspended.

import captureWorkletUrl from './capture.worklet.ts?worker&url'
import playbackWorkletUrl from './playback.worklet.ts?worker&url'
import {
  CAPTURE_PROCESSOR,
  PLAYBACK_PROCESSOR,
  type CaptureIn,
  type CaptureProcessorOptions,
  type PlaybackIn,
  type PlaybackProcessorOptions,
} from '../contracts/worklet'

/** Gain applied to everyone else while a priority speaker talks (~ -10 dB). */
export const DUCK_GAIN = 0.3
/** Gain changes glide with this time constant, s (no zipper noise). */
const GLIDE_S = 0.015

export interface AudioGraphOptions {
  /** Output device id ('' = default). */
  sinkId?: string
  latencyHint?: AudioContextLatencyCategory | number
  /** Spatialize speakers with HRTF panners (default off). */
  positional?: boolean
}

interface SpeakerNodes {
  node: AudioWorkletNode
  gain: GainNode
  panner: PannerNode | null
  volume: number
  muted: boolean
}

/**
 * End a worklet node's processor so the browser can collect it. Only reaches
 * it while this thread still owns the node's port; once the port was handed
 * to the engine, the engine sends the same message.
 */
function dispose(node: AudioWorkletNode): void {
  try {
    node.port.postMessage({ t: 'dispose' } satisfies PlaybackIn & CaptureIn)
    node.port.close()
  } catch {
    // port already transferred or closed
  }
}

type SinkContext = AudioContext & { setSinkId?: (id: string | { type: 'none' }) => Promise<void> }

export class AudioGraph {
  readonly ctx: AudioContext
  /** Resolves once both worklet modules are loaded. */
  readonly ready: Promise<void>
  private readonly master: GainNode
  private readonly speakers = new Map<number, SpeakerNodes>()
  private capture: { source: AudioNode; node: AudioWorkletNode; sink: GainNode } | null = null
  private positional: boolean
  private priority = new Set<number>()
  private fallback: { dest: MediaStreamAudioDestinationNode; audio: HTMLAudioElement } | null = null
  /** The mixed output as a MediaStream, while something records it. */
  private tap: MediaStreamAudioDestinationNode | null = null
  /** Per-session generation: bumped by removeSpeaker so an addSpeaker still loading gives up. */
  private speakerGen = new Map<number, number>()
  private closed = false

  /** Call from a user gesture. */
  constructor(options: AudioGraphOptions = {}) {
    this.ctx = new AudioContext({ latencyHint: options.latencyHint ?? 'interactive' })
    this.master = this.ctx.createGain()
    this.master.connect(this.ctx.destination)
    this.positional = options.positional ?? false
    this.ready = Promise.all([
      this.ctx.audioWorklet.addModule(captureWorkletUrl),
      this.ctx.audioWorklet.addModule(playbackWorkletUrl),
    ]).then(() => undefined)
    void this.ctx.resume().catch(() => {})
    if (options.sinkId) void this.setOutputDevice(options.sinkId).catch(() => {})
  }

  get sampleRate(): number {
    return this.ctx.sampleRate
  }

  /** Resume a suspended context (call from a later gesture if the first was missed). */
  async resume(): Promise<void> {
    if (this.ctx.state !== 'running') await this.ctx.resume()
  }

  // --- capture ---

  /**
   * Feed a microphone stream (or any node, e.g. a test oscillator) into a new
   * 'neo-capture' node and return its port for Engine.attachCapturePort. The
   * worker sends { t: 'start' } to begin receiving frames. Replaces any
   * previous capture node.
   */
  async startCapture(input: MediaStream | AudioNode, options: CaptureProcessorOptions = {}): Promise<MessagePort> {
    await this.ready
    this.stopCapture()
    const source = input instanceof MediaStream ? this.ctx.createMediaStreamSource(input) : input
    const node = new AudioWorkletNode(this.ctx, CAPTURE_PROCESSOR, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      processorOptions: options,
    })
    // Not every browser pulls a node with no path to the destination, so it
    // goes there through a muted gain.
    const sink = this.ctx.createGain()
    sink.gain.value = 0
    source.connect(node)
    node.connect(sink)
    sink.connect(this.ctx.destination)
    this.capture = { source, node, sink }
    return node.port
  }

  stopCapture(): void {
    const c = this.capture
    if (!c) return
    this.capture = null
    try {
      c.source.disconnect(c.node)
    } catch {
      // already disconnected
    }
    c.node.disconnect()
    c.sink.disconnect()
    dispose(c.node)
  }

  // --- speakers ---

  /**
   * Build the playback chain for session and return the worklet's port for
   * Engine.attachSpeakerPort. Called on the engine's needSpeaker event.
   * Resolves null when removeSpeaker(session) (or close) ran while the
   * worklet modules were still loading: no node is built then.
   */
  async addSpeaker(session: number, name = ''): Promise<MessagePort | null> {
    const gen = (this.speakerGen.get(session) ?? 0) + 1
    this.speakerGen.set(session, gen)
    await this.ready
    if (this.closed || this.speakerGen.get(session) !== gen) return null
    this.removeSpeaker(session, false)
    const opts: PlaybackProcessorOptions = { session, name }
    const node = new AudioWorkletNode(this.ctx, PLAYBACK_PROCESSOR, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: opts,
    })
    const gain = this.ctx.createGain()
    node.connect(gain)
    const s: SpeakerNodes = { node, gain, panner: null, volume: 1, muted: false }
    this.speakers.set(session, s)
    this.route(s)
    this.applyGain(session, s, true)
    return node.port
  }

  /** Disconnect session's chain (engine releaseSpeaker, or the user left). */
  removeSpeaker(session: number, cancelPending = true): void {
    if (cancelPending) this.speakerGen.set(session, (this.speakerGen.get(session) ?? 0) + 1)
    const s = this.speakers.get(session)
    if (!s) return
    this.speakers.delete(session)
    s.node.disconnect()
    s.gain.disconnect()
    s.panner?.disconnect()
    dispose(s.node)
  }

  /** The node after session's gain/panner, e.g. for an AnalyserNode tap. */
  speakerOutput(session: number): AudioNode | null {
    const s = this.speakers.get(session)
    return s ? (s.panner ?? s.gain) : null
  }

  /** The bus every speaker is mixed into. */
  get output(): AudioNode {
    return this.master
  }

  /** Local volume (linear, 1 = unchanged) and/or local mute. */
  setLocal(session: number, v: { volume?: number; muted?: boolean }): void {
    const s = this.speakers.get(session)
    if (!s) return
    if (v.volume !== undefined) s.volume = Math.max(0, v.volume)
    if (v.muted !== undefined) s.muted = v.muted
    this.applyGain(session, s)
  }

  /**
   * Priority speakers currently talking. While any is, everyone else is
   * ducked by DUCK_GAIN.
   */
  setPriorityTalking(sessions: Iterable<number>): void {
    this.priority = new Set(sessions)
    for (const [id, s] of this.speakers) this.applyGain(id, s)
  }

  // --- positional audio ---

  setPositional(enabled: boolean): void {
    if (enabled === this.positional) return
    this.positional = enabled
    for (const s of this.speakers.values()) this.route(s)
  }

  /** Speaker position in metres (x right, y up, z forward, as on the wire). */
  setSpeakerPosition(session: number, x: number, y: number, z: number): void {
    const p = this.speakers.get(session)?.panner
    if (!p) return
    const t = this.ctx.currentTime
    // Web Audio's listener faces -z by default; the wire's z is forward.
    p.positionX.setTargetAtTime(x, t, GLIDE_S)
    p.positionY.setTargetAtTime(y, t, GLIDE_S)
    p.positionZ.setTargetAtTime(-z, t, GLIDE_S)
  }

  setListener(pos: { x: number; y: number; z: number }, forward = { x: 0, y: 0, z: 1 }, up = { x: 0, y: 1, z: 0 }): void {
    const l = this.ctx.listener
    const t = this.ctx.currentTime
    if (l.positionX) {
      l.positionX.setValueAtTime(pos.x, t)
      l.positionY.setValueAtTime(pos.y, t)
      l.positionZ.setValueAtTime(-pos.z, t)
      l.forwardX.setValueAtTime(forward.x, t)
      l.forwardY.setValueAtTime(forward.y, t)
      l.forwardZ.setValueAtTime(-forward.z, t)
      l.upX.setValueAtTime(up.x, t)
      l.upY.setValueAtTime(up.y, t)
      l.upZ.setValueAtTime(-up.z, t)
    } else {
      l.setPosition(pos.x, pos.y, -pos.z)
      l.setOrientation(forward.x, forward.y, -forward.z, up.x, up.y, -up.z)
    }
  }

  // --- recording tap ---

  /** The mixed output (every speaker, after local volume and panning) as a MediaStream. */
  outputStream(): MediaStream {
    if (!this.tap) {
      this.tap = this.ctx.createMediaStreamDestination()
      this.master.connect(this.tap)
    }
    return this.tap.stream
  }

  /** Stop feeding the outputStream() tap. */
  closeOutputStream(): void {
    if (!this.tap) return
    try {
      this.master.disconnect(this.tap)
    } catch {
      // already disconnected
    }
    this.tap = null
  }

  // --- output device ---

  /** Route all playback to sinkId ('' = default). */
  async setOutputDevice(sinkId: string): Promise<void> {
    const ctx = this.ctx as SinkContext
    if (typeof ctx.setSinkId === 'function') {
      await ctx.setSinkId(sinkId)
      return
    }
    if (!sinkId && !this.fallback) return
    if (!this.fallback) {
      const dest = this.ctx.createMediaStreamDestination()
      const audio = document.createElement('audio')
      audio.hidden = true
      audio.autoplay = true
      audio.srcObject = dest.stream
      document.body.appendChild(audio)
      this.master.disconnect()
      this.master.connect(dest)
      if (this.tap) this.master.connect(this.tap)
      this.fallback = { dest, audio }
    }
    const audio = this.fallback.audio
    if (typeof audio.setSinkId === 'function') await audio.setSinkId(sinkId)
    await audio.play().catch(() => {})
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.stopCapture()
    this.closeOutputStream()
    for (const id of [...this.speakers.keys()]) this.removeSpeaker(id)
    if (this.fallback) {
      this.fallback.audio.pause()
      this.fallback.audio.srcObject = null
      this.fallback.audio.remove()
      this.fallback = null
    }
    await this.ctx.close().catch(() => {})
  }

  private route(s: SpeakerNodes): void {
    s.gain.disconnect()
    s.panner?.disconnect()
    if (this.positional) {
      s.panner ??= new PannerNode(this.ctx, {
        panningModel: 'HRTF',
        distanceModel: 'inverse',
        refDistance: 1,
        maxDistance: 100,
        rolloffFactor: 1,
      })
      s.gain.connect(s.panner)
      s.panner.connect(this.master)
    } else {
      s.panner = null
      s.gain.connect(this.master)
    }
  }

  private applyGain(session: number, s: SpeakerNodes, immediate = false): void {
    const ducked = this.priority.size > 0 && !this.priority.has(session)
    const g = s.muted ? 0 : s.volume * (ducked ? DUCK_GAIN : 1)
    if (immediate) s.gain.gain.value = g
    else s.gain.gain.setTargetAtTime(g, this.ctx.currentTime, GLIDE_S)
  }
}
