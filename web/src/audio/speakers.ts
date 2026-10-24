// Worker side of playback: one entry per remote speaker, holding its reorder
// stage, Opus decoder and the MessagePort of its 'neo-playback' worklet.
//
//   receive(session, packet) -> Reorder -> VoiceDecoder -> [VoiceProcessor] -> port (PlaybackIn)
//
// The optional VoiceProcessor (automatic playback: outputAuto.ts) cleans each
// decoded frame in sequence order, so its per-speaker state sees one
// continuous stream. setProcessor swaps it for every speaker at once.
//
// A speaker is created lazily on its first packet, which fires needSpeaker so
// the main thread builds a worklet node and hands its port over
// (Engine.attachSpeakerPort -> attachPort). Until then decoded frames are kept
// (up to maxPending). After idleMs without packets the speaker is torn down and
// releaseSpeaker fires.
//
// Decoding is asynchronous but loss and end marks are not, so every event
// goes through one ordered queue: a lost mark never overtakes the decoded frame
// before it (the playout buffer would drop that frame as late).
//
// Uses only globals common to the DOM and WebWorker libs (setTimeout,
// MessagePort, WebCodecs), so it also runs on the main thread (the audio lab).

import type { PlaybackIn, PlaybackOut } from '../contracts/worklet'
import { VoiceDecoder } from './decoder'
import { Reorder, type ReorderEvent, type VoicePacket } from './reorder'

export interface SpeakerStatsSnapshot {
  framesDecoded: number
  lost: number
  late: number
  concealedMs: number
  bufferedMs: number
  targetMs: number
  underruns: number
  /** Automatic playback's gain on this speaker, dB (only while it runs). */
  levelDb?: number
}

/** Per-speaker processing of decoded mono frames (outputAuto.ts SpeakerCleaner). */
export interface VoiceProcessor {
  /** Process one decoded frame in place. */
  process(pcm: Float32Array): void
  /** Its gain, dB, reported in stats. */
  readonly gainDb?: number
  destroy(): void
}

export type VoiceProcessorFactory = (session: number) => VoiceProcessor

export interface SpeakerManagerOptions {
  /** Build a playback worklet for session and call attachPort. */
  needSpeaker: (session: number) => void
  /** The session's worklet can be disconnected. */
  releaseSpeaker: (session: number) => void
  /** Talk spurt edges as seen in sequence order (after reordering). */
  onSpurt?: (session: number, on: boolean) => void
  onError?: (session: number, e: Error) => void
  /** Release a speaker after this long without packets (default 30 s). */
  idleMs?: number
  /** Messages kept per speaker before its port is attached (default 50 = 1 s). */
  maxPending?: number
  /** A frame stuck in the decoder this long is declared lost (default 200 ms). */
  decodeTimeoutMs?: number
  /**
   * Decoder channels for a new speaker (default 1). Share audio asks for the
   * share's audio_channels; the playback node must then be a stereo one.
   */
  channels?: (session: number) => 1 | 2
  now?: () => number
}

interface Entry {
  t: 'pcm' | 'lost' | 'end'
  seq: number
  pcm: Float32Array | null
  ready: boolean
  at: number
}

class Speaker {
  readonly reorder: Reorder
  readonly decoder: VoiceDecoder
  port: MessagePort | null = null
  pending: PlaybackIn[] = []
  order: Entry[] = []
  lastActive = 0
  timer: ReturnType<typeof setTimeout> | null = null
  playback: PlaybackOut | null = null
  processor: VoiceProcessor | null = null

  constructor(
    readonly session: number,
    private readonly mgr: SpeakerManager,
  ) {
    this.processor = mgr.newProcessor(session)
    this.reorder = new Reorder((e) => this.onReorder(e))
    this.decoder = new VoiceDecoder({
      channels: mgr.channelsOf(session),
      onFrame: (seq, pcm) => this.onDecoded(seq, pcm),
      // Not a 20 ms frame (the only size the protocol carries): conceal it.
      onSkip: (seq) => this.onDecoded(seq, null),
      onError: (e) => {
        // Whatever was in flight is gone.
        for (const o of this.order) {
          if (!o.ready) {
            o.t = 'lost'
            o.ready = true
          }
        }
        this.flush()
        this.mgr.reportError(this.session, e)
      },
    })
  }

  private onReorder(e: ReorderEvent): void {
    const at = this.mgr.now()
    switch (e.t) {
      case 'spurt':
        this.mgr.spurt(this.session, true)
        return
      case 'frame':
        this.order.push({ t: 'pcm', seq: e.seq, pcm: null, ready: false, at })
        this.decoder.decode(e.seq, e.payload)
        return
      case 'lost':
        this.order.push({ t: 'lost', seq: e.seq, pcm: null, ready: true, at })
        break
      case 'end':
        this.order.push({ t: 'end', seq: 0, pcm: null, ready: true, at })
        this.mgr.spurt(this.session, false)
        break
    }
    this.flush()
  }

  /** A decoded frame, or null when the packet was skipped (it plays as lost). */
  private onDecoded(seq: number, pcm: Float32Array | null): void {
    const i = this.order.findIndex((o) => !o.ready)
    if (i < 0) return // already timed out and declared lost
    const o = this.order[i]!
    if (o.seq !== seq) {
      // Out of step with the decoder (should not happen): place it in order.
      if (pcm) this.order.splice(i, 0, { t: 'pcm', seq, pcm, ready: true, at: 0 })
    } else {
      o.pcm = pcm
      o.ready = true
      if (!pcm) o.t = 'lost'
    }
    this.flush()
  }

  flush(): void {
    const timeout = this.mgr.decodeTimeoutMs
    const now = this.mgr.now()
    while (this.order.length > 0) {
      const o = this.order[0]!
      if (!o.ready) {
        if (now - o.at < timeout) return
        o.t = 'lost'
        o.ready = true
      }
      this.order.shift()
      if (o.t === 'pcm' && o.pcm) {
        // Mono voice only: a stereo (share audio) frame is interleaved.
        if (this.processor && this.decoder.channels === 1) this.processor.process(o.pcm)
        this.send({ t: 'pcm', seq: o.seq, pcm: o.pcm })
      }
      else if (o.t === 'end') this.send({ t: 'end' })
      else this.send({ t: 'lost', seq: o.seq })
    }
  }

  send(m: PlaybackIn): void {
    if (this.port) {
      if (m.t === 'pcm') this.port.postMessage(m, [m.pcm.buffer as ArrayBuffer])
      else this.port.postMessage(m)
      return
    }
    this.pending.push(m)
    if (this.pending.length > this.mgr.maxPending) this.pending.shift()
  }

  attach(port: MessagePort): void {
    if (this.port && this.port !== port) {
      this.port.postMessage({ t: 'dispose' } satisfies PlaybackIn)
      this.port.onmessage = null
      this.port.close()
    }
    this.port = port
    port.onmessage = (ev: MessageEvent<PlaybackOut>) => {
      if (ev.data && ev.data.t === 'stats') this.playback = ev.data
    }
    port.start?.()
    const cfg = this.mgr.playoutConfig
    if (cfg) port.postMessage(cfg)
    const pending = this.pending
    this.pending = []
    for (const m of pending) this.send(m)
  }

  schedule(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    const d = this.reorder.deadline()
    const stuck = this.order.length > 0 && !this.order[0]!.ready
    if (d === null && !stuck) return
    const now = this.mgr.now()
    const at = d === null ? now + this.mgr.decodeTimeoutMs : d
    this.timer = setTimeout(
      () => {
        this.timer = null
        this.reorder.poll(this.mgr.now())
        this.flush()
        this.schedule()
      },
      Math.max(0, at - now),
    )
  }

  reset(): void {
    this.reorder.reset()
    this.decoder.reset()
    this.order = []
    this.pending = []
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.send({ t: 'reset' })
  }

  dispose(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.decoder.close()
    this.processor?.destroy()
    this.processor = null
    if (this.port) {
      // End the processor: it holds the only port, so the main thread cannot.
      this.port.postMessage({ t: 'dispose' } satisfies PlaybackIn)
      this.port.onmessage = null
      this.port.close()
    }
    this.port = null
  }

  stats(): SpeakerStatsSnapshot {
    const r = this.reorder.stats
    const p = this.playback
    const out: SpeakerStatsSnapshot = {
      framesDecoded: this.decoder.stats.decoded,
      lost: r.lost,
      late: r.late + r.dup,
      concealedMs: p?.concealedMs ?? 0,
      bufferedMs: p?.bufferedMs ?? 0,
      targetMs: p?.targetMs ?? 0,
      underruns: p?.underruns ?? 0,
    }
    if (this.processor?.gainDb !== undefined) out.levelDb = this.processor.gainDb
    return out
  }
}

export class SpeakerManager {
  private readonly speakers = new Map<number, Speaker>()
  private readonly idleMs: number
  readonly maxPending: number
  readonly decodeTimeoutMs: number
  readonly now: () => number
  playoutConfig: PlaybackIn | null = null
  private processorFactory: VoiceProcessorFactory | null = null
  private sweeper: ReturnType<typeof setInterval> | null = null

  constructor(private readonly options: SpeakerManagerOptions) {
    this.idleMs = options.idleMs ?? 30_000
    this.maxPending = options.maxPending ?? 50
    this.decodeTimeoutMs = options.decodeTimeoutMs ?? 200
    this.now = options.now ?? (() => performance.now())
    this.sweeper = setInterval(() => this.sweep(), Math.min(5000, this.idleMs))
  }

  /** A voice packet from session (already filtered for deafen/local mute). */
  receive(session: number, pkt: VoicePacket): void {
    let s = this.speakers.get(session)
    if (!s) {
      s = new Speaker(session, this)
      this.speakers.set(session, s)
      this.options.needSpeaker(session)
    }
    s.lastActive = this.now()
    s.reorder.push(pkt, s.lastActive)
    s.flush()
    s.schedule()
  }

  /** The 'neo-playback' worklet port for session. */
  attachPort(session: number, port: MessagePort): void {
    let s = this.speakers.get(session)
    if (!s) {
      s = new Speaker(session, this)
      s.lastActive = this.now()
      this.speakers.set(session, s)
    }
    s.attach(port)
  }

  /** Drop session's buffered audio (local mute, its spurt is no longer wanted). */
  reset(session: number): void {
    this.speakers.get(session)?.reset()
  }

  /** Drop everyone's buffered audio (deafen, reconnect). */
  resetAll(): void {
    for (const s of this.speakers.values()) s.reset()
  }

  /** Jitter buffer bounds for every playback worklet. */
  setPlayout(minMs: number, maxMs: number): void {
    this.playoutConfig = { t: 'config', minMs, maxMs }
    for (const s of this.speakers.values()) s.port?.postMessage(this.playoutConfig)
  }

  /**
   * Process every speaker's decoded frames with a fresh processor from
   * `factory`, now and for speakers to come; null stops processing.
   */
  setProcessor(factory: VoiceProcessorFactory | null): void {
    this.processorFactory = factory
    for (const s of this.speakers.values()) {
      s.processor?.destroy()
      s.processor = this.newProcessor(s.session)
    }
  }

  /** @internal */
  newProcessor(session: number): VoiceProcessor | null {
    return this.processorFactory?.(session) ?? null
  }

  /** Tear down a speaker now (user left). */
  remove(session: number): void {
    const s = this.speakers.get(session)
    if (!s) return
    s.dispose()
    this.speakers.delete(session)
    this.options.releaseSpeaker(session)
  }

  /** The last stats message from session's playback worklet. */
  playbackOf(session: number): PlaybackOut | null {
    return this.speakers.get(session)?.playback ?? null
  }

  has(session: number): boolean {
    return this.speakers.has(session)
  }

  stats(): Record<number, SpeakerStatsSnapshot> {
    const out: Record<number, SpeakerStatsSnapshot> = {}
    for (const [id, s] of this.speakers) out[id] = s.stats()
    return out
  }

  /** Release speakers idle for longer than idleMs. */
  sweep(now = this.now()): void {
    for (const [id, s] of this.speakers) {
      if (now - s.lastActive > this.idleMs) this.remove(id)
    }
  }

  dispose(): void {
    if (this.sweeper !== null) clearInterval(this.sweeper)
    this.sweeper = null
    for (const id of [...this.speakers.keys()]) this.remove(id)
  }

  /** @internal */
  channelsOf(session: number): 1 | 2 {
    return this.options.channels?.(session) ?? 1
  }

  /** Decoder channels of session's speaker, or null without one. */
  channels(session: number): 1 | 2 | null {
    return this.speakers.get(session)?.decoder.channels ?? null
  }

  /** @internal */
  spurt(session: number, on: boolean): void {
    this.options.onSpurt?.(session, on)
  }

  /** @internal */
  reportError(session: number, e: Error): void {
    this.options.onError?.(session, e)
  }
}
