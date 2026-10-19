// Wave 1 (agent 7: web audio/**) owns this file.
//
// 'neo-capture' AudioWorkletProcessor: turns the microphone's 128-sample render
// quanta into 20 ms, 48 kHz mono frames (resampling when the context runs at
// another rate, e.g. Firefox at the device's native 44.1 kHz), measures each
// frame's RMS level and clipping, and posts it to whoever holds the node's
// port (the engine worker) as a transferred Float32Array.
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

class CaptureProcessor extends AudioWorkletProcessor implements SampleSink {
  private readonly frameSamples: number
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
    this.frame = new Float32Array(this.frameSamples)
    this.resampler = sampleRate === SAMPLE_RATE ? null : new PushResampler(sampleRate / SAMPLE_RATE)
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
      db: dbFromRms(Math.sqrt(this.sumSq / this.frameSamples)),
      clip: this.clip,
    }
    this.port.postMessage(msg, [pcm.buffer as ArrayBuffer])
    this.frame = new Float32Array(this.frameSamples)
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
}

registerProcessor(CAPTURE_PROCESSOR, CaptureProcessor)
