// 'neo-capture' AudioWorkletProcessor: turns the microphone's 128-sample render
// quanta into 20 ms, 48 kHz mono frames (resampling when the context runs at
// another rate, e.g. Firefox at the device's native 44.1 kHz), measures each
// frame's RMS level and clipping, and posts it to whoever holds the node's
// port (the engine worker) as a transferred Float32Array.
//
// With processorOptions.channels 2 (screen share audio) it keeps both
// channels and posts interleaved L/R frames; a mono input is duplicated.
//
// Idle until it receives { t: 'start' }; { t: 'stop' } pauses it again and
// drops the partial frame. { t: 'dispose' }, or losing its input after having
// had one (graph.stopCapture disconnected the source), ends it: process()
// returns false so the browser can collect it.

import {
  CAPTURE_PROCESSOR,
  FRAME_SAMPLES,
  SAMPLE_RATE,
  type CaptureIn,
  type CaptureOut,
  type CaptureProcessorOptions,
} from '../contracts/worklet'
import { dbFromRms } from './gate'
import { PushResampler, type SampleSink } from './resample'

/** One channel's resampled samples until a whole frame is there (stereo). */
class ChannelBuf implements SampleSink {
  readonly buf: Float32Array
  n = 0
  constructor(cap: number) {
    this.buf = new Float32Array(cap)
  }
  write(x: number): void {
    if (this.n < this.buf.length) this.buf[this.n++] = x
  }
  /** Drop the first k samples. */
  shift(k: number): void {
    this.buf.copyWithin(0, k, this.n)
    this.n -= k
  }
}

class CaptureProcessor extends AudioWorkletProcessor implements SampleSink {
  private readonly frameSamples: number
  private readonly channels: 1 | 2
  /** Stereo only: per-channel buffers and resamplers. */
  private readonly lr: [ChannelBuf, ChannelBuf] | null
  private readonly lrResamplers: [PushResampler, PushResampler] | null
  private frame: Float32Array
  private fill = 0
  private sumSq = 0
  private clip = false
  private running = false
  private ended = false
  private hadInput = false
  private readonly resampler: PushResampler | null
  private readonly mono = new Float32Array(128)

  constructor(options?: { processorOptions?: unknown }) {
    super()
    const opts = (options?.processorOptions ?? {}) as CaptureProcessorOptions
    this.frameSamples = opts.frameSamples ?? FRAME_SAMPLES
    this.channels = opts.channels === 2 ? 2 : 1
    this.frame = new Float32Array(this.frameSamples * this.channels)
    this.resampler = sampleRate === SAMPLE_RATE ? null : new PushResampler(sampleRate / SAMPLE_RATE)
    // Room for a frame plus one resampled render quantum (128 samples at up to 2x).
    this.lr = this.channels === 2 ? [new ChannelBuf(this.frameSamples + 512), new ChannelBuf(this.frameSamples + 512)] : null
    this.lrResamplers =
      this.channels === 2 && this.resampler
        ? [new PushResampler(sampleRate / SAMPLE_RATE), new PushResampler(sampleRate / SAMPLE_RATE)]
        : null
    this.port.onmessage = (ev: MessageEvent<CaptureIn>) => {
      if (ev.data?.t === 'start') this.running = true
      else if (ev.data?.t === 'dispose') {
        this.running = false
        this.ended = true
        this.port.onmessage = null
      } else if (ev.data?.t === 'stop') {
        this.running = false
        this.fill = 0
        this.sumSq = 0
        this.clip = false
        this.resampler?.reset()
        if (this.lr) this.lr[0].n = this.lr[1].n = 0
        this.lrResamplers?.forEach((r) => r.reset())
      }
    }
  }

  write(x: number): void {
    this.frame[this.fill++] = x
    this.sumSq += x * x
    if (x >= 1 || x <= -1) this.clip = true
    if (this.fill === this.frameSamples) this.emit()
  }

  private emit(): void {
    const pcm = this.frame
    const msg: CaptureOut = {
      t: 'frame',
      pcm,
      db: dbFromRms(Math.sqrt(this.sumSq / (this.frameSamples * this.channels))),
      clip: this.clip,
    }
    this.port.postMessage(msg, [pcm.buffer as ArrayBuffer])
    this.frame = new Float32Array(this.frameSamples * this.channels)
    this.fill = 0
    this.sumSq = 0
    this.clip = false
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.ended) return false
    const input = inputs[0]
    if (!input || input.length === 0) {
      // Not connected yet, or the source was disconnected for good.
      if (this.hadInput) this.ended = true
      return !this.ended
    }
    this.hadInput = true
    if (!this.running) return true
    if (this.lr) {
      this.pushStereo(input[0]!, input[1] ?? input[0]!, this.lr)
      return true
    }
    let src = input[0]!
    const n = src.length
    if (input.length > 1) {
      // The node downmixes to mono (channelCount 1), but be safe if it does not.
      const mono = n === this.mono.length ? this.mono : new Float32Array(n)
      const k = 1 / input.length
      for (let i = 0; i < n; i++) {
        let s = 0
        for (let c = 0; c < input.length; c++) s += input[c]![i]!
        mono[i] = s * k
      }
      src = mono
    }
    if (this.resampler) {
      this.resampler.push(src, n, this)
    } else {
      for (let i = 0; i < n; i++) this.write(src[i]!)
    }
    return true
  }

  /** Stereo: resample each channel, then emit interleaved frames while both have one. */
  private pushStereo(l: Float32Array, r: Float32Array, [bl, br]: [ChannelBuf, ChannelBuf]): void {
    if (this.lrResamplers) {
      this.lrResamplers[0].push(l, l.length, bl)
      this.lrResamplers[1].push(r, r.length, br)
    } else {
      for (let i = 0; i < l.length; i++) {
        bl.write(l[i]!)
        br.write(r[i]!)
      }
    }
    const fs = this.frameSamples
    while (bl.n >= fs && br.n >= fs) {
      const f = this.frame
      for (let i = 0; i < fs; i++) {
        const a = bl.buf[i]!
        const b = br.buf[i]!
        f[i * 2] = a
        f[i * 2 + 1] = b
        this.sumSq += a * a + b * b
        if (a >= 1 || a <= -1 || b >= 1 || b <= -1) this.clip = true
      }
      bl.shift(fs)
      br.shift(fs)
      this.emit()
    }
  }
}

registerProcessor(CAPTURE_PROCESSOR, CaptureProcessor)
