// Packet loss concealment for the playout buffer. WebCodecs gives no access to
// Opus's own PLC (there is no "decode a missing packet" call), so a lost or
// late frame is covered here: find the pitch period of the last audio played,
// take a ~10 ms segment that is a whole number of periods, and repeat it with a
// linearly decaying gain. After PLC_MAX_MS the output is silence: repeating a
// segment for longer turns into an obvious robotic buzz.
//
// Pure and allocation-free after construction. Works at 48 kHz on the
// playout buffer's own frames (before the drift resampler).

import { FRAME_SAMPLES, SAMPLE_RATE } from '../contracts/worklet'

/** Concealment lasts at most this long per loss event, then silence. */
export const PLC_MAX_MS = 60
const PLC_MAX_SAMPLES = (PLC_MAX_MS * SAMPLE_RATE) / 1000

/** History kept for pitch search: the last two frames (40 ms). */
const HIST = FRAME_SAMPLES * 2
/** Target segment length, ~10 ms. */
const SEGMENT = SAMPLE_RATE / 100
/** Pitch search on a 4x decimated signal (12 kHz). */
const DECIMATE = 4
const MIN_LAG = 30 // 2.5 ms at 12 kHz (400 Hz)
const MAX_LAG = 180 // 15 ms at 12 kHz (67 Hz)
const CORR_WINDOW = 240 // 20 ms at 12 kHz
/** Below this normalized correlation the signal is treated as unvoiced. */
const VOICED = 0.3

export class Concealer {
  private readonly hist = new Float32Array(HIST)
  private readonly dec = new Float32Array(HIST / DECIMATE)
  private filled = 0
  private segStart = 0
  private segLen = SEGMENT
  private k = 0
  private active = false

  /** Forget the history (new talk spurt). */
  reset(): void {
    this.hist.fill(0)
    this.filled = 0
    this.active = false
    this.k = 0
  }

  /**
   * Record a frame of real audio that is about to be played. A stereo playout
   * buffer keeps one concealer per channel and passes its interleaved frame
   * with the channel and a stride of 2.
   */
  remember(frame: Float32Array, channel = 0, stride = 1): void {
    if (stride === 1) {
      const n = Math.min(frame.length, HIST)
      this.hist.copyWithin(0, n)
      this.hist.set(n === frame.length ? frame : frame.subarray(frame.length - n), HIST - n)
      this.filled = Math.min(HIST, this.filled + n)
    } else {
      const total = Math.floor((frame.length - channel + stride - 1) / stride)
      const n = Math.min(total, HIST)
      this.hist.copyWithin(0, n)
      const first = total - n
      for (let i = 0; i < n; i++) this.hist[HIST - n + i] = frame[channel + (first + i) * stride]!
      this.filled = Math.min(HIST, this.filled + n)
    }
    this.active = false
  }

  /** Concealment is in progress (begin() was called since the last remember()). */
  get concealing(): boolean {
    return this.active
  }

  /** The current loss event has run past PLC_MAX_MS and only gives silence now. */
  get exhausted(): boolean {
    return this.active && this.k >= PLC_MAX_SAMPLES
  }

  /** Start (or continue) concealing after the last remembered frame. */
  begin(): void {
    if (this.active) return
    this.active = true
    this.k = 0
    const period = this.filled >= HIST ? this.pitch() : 0
    let len = SEGMENT
    if (period > 0) len = period * Math.max(1, Math.round(SEGMENT / period))
    this.segLen = Math.min(len, HIST)
    this.segStart = HIST - this.segLen
  }

  /** One concealed sample. Call begin() first. */
  next(): number {
    const k = this.k
    if (k >= PLC_MAX_SAMPLES) return 0
    this.k = k + 1
    if (this.filled === 0) return 0
    const gain = 1 - k / PLC_MAX_SAMPLES
    return this.hist[this.segStart + (k % this.segLen)]! * gain
  }

  /** Fill out[offset..offset+n) with concealment. */
  fill(out: Float32Array, offset: number, n: number): void {
    for (let i = 0; i < n; i++) out[offset + i] = this.next()
  }

  /** Pitch period in 48 kHz samples, or 0 when the history is unvoiced. */
  private pitch(): number {
    const dec = this.dec
    const hist = this.hist
    const m = dec.length
    for (let i = 0; i < m; i++) {
      const j = i * DECIMATE
      dec[i] = (hist[j]! + hist[j + 1]! + hist[j + 2]! + hist[j + 3]!) * 0.25
    }
    const end = m
    const start = end - CORR_WINDOW
    let energy = 0
    for (let i = start; i < end; i++) energy += dec[i]! * dec[i]!
    if (energy < 1e-9) return 0
    let best = 0
    let bestLag = 0
    for (let lag = MIN_LAG; lag <= MAX_LAG; lag++) {
      let corr = 0
      let lagEnergy = 0
      for (let i = start; i < end; i++) {
        const y = dec[i - lag]!
        corr += dec[i]! * y
        lagEnergy += y * y
      }
      if (lagEnergy < 1e-12) continue
      const norm = corr / Math.sqrt(energy * lagEnergy)
      if (norm > best) {
        best = norm
        bestLag = lag
      }
    }
    return best >= VOICED ? bestLag * DECIMATE : 0
  }
}
