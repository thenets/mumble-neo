// Wave 1 (agent 7: web audio/**) owns this file.
//
// Streaming fractional linear resamplers. Linear interpolation is not
// audiophile quality, but the two jobs here are small: the capture worklet
// converts a 44.1 kHz context (Firefox's native rate on many machines) to the
// 48 kHz Opus wants, and the playout buffer stretches 48 kHz by at most ±0.5 %
// to follow clock drift. Both are voice, both are band-limited by Opus anyway.
//
// Pure and allocation-free: no DOM, no worker or worklet globals. Compiles
// under the app, worker and worklet tsconfigs.

/** Pull-side input for PullResampler: hands out the next input sample. */
export interface SampleSource {
  next(): number
}

/** Push-side output for PushResampler: receives one output sample. */
export interface SampleSink {
  write(sample: number): void
}

/**
 * Pull resampler: the consumer asks for n output samples and the resampler
 * pulls as many input samples as it needs. `step` is input samples consumed
 * per output sample (inputRate / outputRate, times any drift adjustment); it
 * may change between calls without a discontinuity.
 */
export class PullResampler {
  /** Input samples per output sample. */
  step: number
  private a = 0
  private b = 0
  /** Position of the next output between a (0) and b (1). */
  private frac = 0

  constructor(step = 1) {
    this.step = step
  }

  /** Forget the interpolation state (the next output starts from silence). */
  reset(): void {
    this.a = 0
    this.b = 0
    this.frac = 0
  }

  /** Write n output samples into out[offset..offset+n). */
  read(out: Float32Array, offset: number, n: number, src: SampleSource): void {
    let a = this.a
    let b = this.b
    let frac = this.frac
    const step = this.step
    for (let i = 0; i < n; i++) {
      out[offset + i] = a + (b - a) * frac
      frac += step
      while (frac >= 1) {
        frac -= 1
        a = b
        b = src.next()
      }
    }
    this.a = a
    this.b = b
    this.frac = frac
  }
}

/**
 * Push resampler: the producer hands over input blocks and the resampler
 * writes however many output samples they make. `step` is input samples per
 * output sample (inputRate / outputRate).
 */
export class PushResampler {
  step: number
  private prev = 0
  /** Position of the next output, in input samples after `prev`. */
  private pos = 0

  constructor(step = 1) {
    this.step = step
  }

  reset(): void {
    this.prev = 0
    this.pos = 0
  }

  /** Feed input[0..n) and write the resulting output samples to sink. */
  push(input: Float32Array, n: number, sink: SampleSink): void {
    let prev = this.prev
    let pos = this.pos
    const step = this.step
    for (let i = 0; i < n; i++) {
      const x = input[i]!
      while (pos < 1) {
        sink.write(prev + (x - prev) * pos)
        pos += step
      }
      pos -= 1
      prev = x
    }
    this.prev = prev
    this.pos = pos
  }
}
