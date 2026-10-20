// 'neo-playback' AudioWorkletProcessor: one per remote speaker. Hosts that
// speaker's PlayoutBuffer, takes PlaybackIn messages from the engine worker
// (decoded frames, loss marks, end of spurt, reset, bounds) and renders mono
// audio (voice) or stereo (screen share audio, channels 2) at the context
// rate. Posts PlaybackOut stats every 500 ms while there is something to
// report.
//
// processorOptions: { session, name, share?, channels? }
// (PlaybackProcessorOptions). The e2e audio tap identifies speakers by them.

import {
  PLAYBACK_PROCESSOR,
  type PlaybackIn,
  type PlaybackProcessorOptions,
} from '../contracts/worklet'
import { PlayoutBuffer, type PlaybackOutExt } from './playout'

const STATS_INTERVAL_S = 0.5

class PlaybackProcessor extends AudioWorkletProcessor {
  readonly session: number
  readonly name: string
  private readonly buf: PlayoutBuffer
  private nextStats = 0
  private quiet = 0
  private disposed = false

  constructor(options?: { processorOptions?: unknown }) {
    super()
    const opts = (options?.processorOptions ?? {}) as Partial<PlaybackProcessorOptions>
    this.session = opts.session ?? 0
    this.name = opts.name ?? ''
    this.buf = new PlayoutBuffer({ outputRate: sampleRate, channels: opts.channels === 2 ? 2 : 1 })
    this.port.onmessage = (ev: MessageEvent<PlaybackIn>) => this.onMessage(ev.data)
  }

  private onMessage(m: PlaybackIn): void {
    const now = currentTime * 1000
    switch (m.t) {
      case 'pcm':
        this.buf.pushPcm(m.seq, m.pcm, now)
        break
      case 'lost':
        this.buf.pushLost(m.seq, now)
        break
      case 'end':
        this.buf.end()
        break
      case 'reset':
        this.buf.reset()
        break
      case 'config':
        this.buf.configure(m.minMs, m.maxMs)
        break
      case 'dispose':
        this.disposed = true
        this.buf.reset()
        this.port.onmessage = null
        break
    }
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    // false lets the browser collect the processor once its node is disconnected.
    if (this.disposed) return false
    const output = outputs[0]
    const out = output?.[0]
    const now = currentTime * 1000
    if (out && this.buf.channels === 2 && output.length >= 2) {
      this.buf.render(out, out.length, now, output[1])
      for (let c = 2; c < output.length; c++) output[c]!.fill(0)
    } else if (out) {
      this.buf.render(out, out.length, now)
      for (let c = 1; c < output.length; c++) output[c]!.set(out)
    }
    if (currentTime >= this.nextStats) {
      this.nextStats = currentTime + STATS_INTERVAL_S
      const s = this.buf.stats()
      // Keep reporting a few times after going idle so the last numbers land.
      if (s.state !== 'idle') this.quiet = 0
      if (this.quiet++ < 4) {
        const msg: PlaybackOutExt = {
          t: 'stats',
          bufferedMs: s.bufferedMs,
          targetMs: s.targetMs,
          underruns: s.underruns,
          concealedMs: s.concealedMs,
          state: s.state,
          jitterMs: s.jitterMs,
          late: s.late,
          dropped: s.dropped,
          framesPlayed: s.framesPlayed,
          adjust: s.adjust,
        }
        this.port.postMessage(msg)
      }
    }
    return true
  }
}

registerProcessor(PLAYBACK_PROCESSOR, PlaybackProcessor)
