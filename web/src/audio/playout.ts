// PlayoutBuffer: the adaptive jitter buffer behind each speaker's 'neo-playback'
// worklet. The engine worker delivers decoded 20 ms frames in sequence order
// (reorder.ts has already put them in order and marked the gaps as lost); this
// turns that bursty stream into a steady sample stream at the AudioContext rate.
//
// States
//   idle       nothing to play; output silence.
//   buffering  collecting frames until the queue reaches the target delay (a
//              new talk spurt, or after an underrun while concealing).
//   playing    consuming one frame per 20 ms.
//   draining   the spurt ended (terminator): play out what is queued, no PLC.
//
// Target delay: RFC 3550 interarrival jitter J (EWMA, gain 1/16) of arrival
// time versus sequence time. target = clamp(20 + 3J + boost, min, max) rounded
// up to whole frames; every underrun adds 20 ms to boost, and 10 s without one
// takes 10 ms back.
//
// Underrun: the queue ran dry mid-spurt. Concealment (plc.ts) covers up to
// 60 ms, then silence, while the buffer refills to the (now larger) target; the
// first real frame is crossfaded in over 2.5 ms. A gap of more than a second
// with no terminator is treated as the end of the spurt.
//
// Clock drift: the sender's capture clock and this context's output clock
// differ by up to a few hundred ppm, so a fixed 1:1 playout slowly drains or
// floods the queue. A fractional linear resampler consumes input at
// 48000/ctxRate x adj, where adj is 1.005 or 0.995 when the lowest queue level
// over the last second sits clearly above or below where it should be (0.5 %
// is a ~9 cent pitch shift: inaudible on voice). Bursts that push the queue
// past 2x target are trimmed by dropping the lowest-energy queued frames (lost
// marks first), crossfading across the splice.
//
// Stereo (screen share audio): with channels 2 the frames are interleaved L/R
// and everything above runs on frame time, the same for both channels: one
// queue, one play head, one drift resampler (StereoPullResampler), one
// concealer per channel. A mono frame pushed into a stereo buffer plays on
// both sides. Voice buffers are mono and take exactly the mono path.
//
// Pure and allocation-free after construction: frames are copied into a
// preallocated pool, stats are written into one reused object. Compiles under
// the app, worker and worklet tsconfigs.

import { FRAME_SAMPLES, SAMPLE_RATE, type PlaybackOut } from '../contracts/worklet'
import { Concealer } from './plc'
import { PullResampler, StereoPullResampler, type StereoSampleSource } from './resample'

export type PlayoutState = 'idle' | 'buffering' | 'playing' | 'draining'

export interface PlayoutOptions {
  /** The AudioContext sample rate the buffer renders at. */
  outputRate: number
  /** Lower bound of the target delay, ms (default 40). */
  minMs?: number
  /** Upper bound of the target delay, ms (default 300). */
  maxMs?: number
  /** 1 (default, voice) or 2 (share audio: frames interleaved L/R). */
  channels?: 1 | 2
}

export interface PlayoutStats {
  state: PlayoutState
  /** Audio queued ahead of the play head, ms. */
  bufferedMs: number
  targetMs: number
  /** RFC 3550 interarrival jitter estimate, ms. */
  jitterMs: number
  underruns: number
  /** Audio produced by concealment or gap silence, ms (cumulative). */
  concealedMs: number
  /** Frames dropped as late or duplicate (sequence at or before the last queued). */
  late: number
  /** Frames dropped to cut excess delay. */
  dropped: number
  /** Real frames played. */
  framesPlayed: number
  /** Current drift adjustment (1, 1.005 or 0.995). */
  adjust: number
}

/**
 * PlaybackOut plus the buffer's other counters. The extra fields are not in
 * the contract yet; consumers that only know PlaybackOut ignore them.
 */
/** Kept as an alias: the fields now live on PlaybackOut. */
export type PlaybackOutExt = PlaybackOut

export const FRAME_MS = (FRAME_SAMPLES * 1000) / SAMPLE_RATE
export const DEFAULT_MIN_MS = 40
export const DEFAULT_MAX_MS = 300
/** Each underrun raises the target by this much. */
export const UNDERRUN_BOOST_MS = 20
/** ...and this much of the boost is taken back per DECAY_AFTER_MS without one. */
export const BOOST_DECAY_MS = 10
export const DECAY_AFTER_MS = 10_000
/** A mid-spurt gap longer than this with no terminator ends the spurt. */
export const GAP_GIVE_UP_MS = 1000
/** Drift adjustment applied while the queue is off its setpoint. */
export const DRIFT_ADJUST = 0.005

const POOL = 64
const XFADE = Math.round(SAMPLE_RATE * 0.0025) // 2.5 ms = 120 samples
/** Sequence gaps of up to this many frames are filled with lost marks. */
const MAX_GAP_FRAMES = 10

const KIND_PCM = 1
const KIND_LOST = 2

const SEG_SILENCE = 0
const SEG_REAL = 1
const SEG_CONCEAL = 2

function int16(x: number): number {
  return ((x & 0xffff) << 16) >> 16
}

export class PlayoutBuffer implements StereoSampleSource {
  readonly channels: 1 | 2
  /** The right sample of the last next() (stereo; equals it when mono). */
  right = 0
  private outputRate: number
  private minMs: number
  private maxMs: number

  // Frame pool and queue (ring of pool slot indices, oldest first).
  private readonly pool: Float32Array[] = []
  private readonly kind = new Uint8Array(POOL)
  private readonly energy = new Float32Array(POOL)
  private readonly ring = new Int32Array(POOL)
  private head = 0
  private count = 0
  private readonly free = new Int32Array(POOL)
  private freeCount = 0

  // The 20 ms segment being played.
  private cur: Float32Array
  private curSlot = -1
  private curKind = SEG_SILENCE
  /** Play head in the segment, in frames (sample pairs when stereo). */
  private curPos = FRAME_SAMPLES
  private readonly scratch: Float32Array
  private readonly zeros: Float32Array

  private readonly plc = new Concealer()
  /** The right channel's concealer (stereo only). */
  private readonly plcR: Concealer | null
  private readonly resampler = new PullResampler(1)
  private readonly stereo: StereoPullResampler | null

  private st: PlayoutState = 'idle'
  private ended = false
  private now = 0

  // Sequence continuity.
  private lastSeq = 0
  private seqValid = false

  // Jitter estimate.
  private jitter = 0
  private prevArrival = 0
  private prevSeq = 0
  private jitterValid = false

  // Underrun handling.
  private boost = 0
  private inUnderrun = false
  private underrunAt = 0
  private cleanSince = 0

  // Drift control.
  private adj = 1
  private winMin = Infinity
  private winSamples = 0

  private readonly s: PlayoutStats = {
    state: 'idle',
    bufferedMs: 0,
    targetMs: DEFAULT_MIN_MS,
    jitterMs: 0,
    underruns: 0,
    concealedMs: 0,
    late: 0,
    dropped: 0,
    framesPlayed: 0,
    adjust: 1,
  }

  constructor(options: PlayoutOptions) {
    const ch = options.channels ?? 1
    this.channels = ch
    this.scratch = new Float32Array(FRAME_SAMPLES * ch)
    this.zeros = new Float32Array(FRAME_SAMPLES * ch)
    this.plcR = ch === 2 ? new Concealer() : null
    this.stereo = ch === 2 ? new StereoPullResampler(1) : null
    this.outputRate = options.outputRate
    this.minMs = DEFAULT_MIN_MS
    this.maxMs = DEFAULT_MAX_MS
    this.configure(options.minMs ?? DEFAULT_MIN_MS, options.maxMs ?? DEFAULT_MAX_MS)
    for (let i = 0; i < POOL; i++) {
      this.pool.push(new Float32Array(FRAME_SAMPLES * ch))
      this.free[i] = POOL - 1 - i
    }
    this.freeCount = POOL
    this.cur = this.zeros
  }

  /** Bounds of the target delay, ms. */
  configure(minMs: number, maxMs: number): void {
    const lo = Math.max(FRAME_MS, Math.ceil(minMs / FRAME_MS) * FRAME_MS)
    const hi = Math.max(lo, Math.floor(maxMs / FRAME_MS) * FRAME_MS)
    this.minMs = lo
    this.maxMs = hi
  }

  get state(): PlayoutState {
    return this.st
  }

  /** Current target delay, ms (a whole number of frames). */
  get targetMs(): number {
    const base = FRAME_MS + 3 * this.jitter + this.boost
    const t = Math.ceil(base / FRAME_MS - 1e-9) * FRAME_MS
    return Math.min(this.maxMs, Math.max(this.minMs, t))
  }

  /** Audio queued ahead of the play head, ms. */
  get bufferedMs(): number {
    let samples = this.count * FRAME_SAMPLES
    if (this.curKind !== SEG_SILENCE) samples += FRAME_SAMPLES - this.curPos
    return (samples * 1000) / SAMPLE_RATE
  }

  /**
   * Decoded audio for sequence `seq` arrived at nowMs: FRAME_SAMPLES mono
   * samples, or (stereo buffer) 2 * FRAME_SAMPLES interleaved L/R. A mono
   * frame in a stereo buffer is played on both channels.
   */
  pushPcm(seq: number, pcm: Float32Array, nowMs: number): void {
    if (!this.accept(seq, nowMs)) return
    this.updateJitter(seq, nowMs)
    const slot = this.alloc()
    const frame = this.pool[slot]!
    const size = frame.length
    let e = 0
    if (size !== FRAME_SAMPLES && pcm.length <= FRAME_SAMPLES) {
      const n = pcm.length
      for (let i = 0; i < n; i++) {
        const v = pcm[i]!
        frame[2 * i] = v
        frame[2 * i + 1] = v
        e += 2 * v * v
      }
      for (let i = 2 * n; i < size; i++) frame[i] = 0
    } else {
      const n = Math.min(pcm.length, size)
      for (let i = 0; i < n; i++) {
        const v = pcm[i]!
        frame[i] = v
        e += v * v
      }
      for (let i = n; i < size; i++) frame[i] = 0
    }
    this.kind[slot] = KIND_PCM
    this.energy[slot] = e / size
    this.enqueue(slot)
    this.trim()
  }

  /** Sequence `seq` is known lost: queue a concealment slot. */
  pushLost(seq: number, nowMs: number): void {
    if (this.st === 'idle') return // nothing to conceal against
    if (!this.accept(seq, nowMs)) return
    this.queueLost()
    this.trim()
  }

  /** The talk spurt ended (terminator). */
  end(): void {
    this.ended = true
    this.seqValid = false
    this.jitterValid = false
    if (this.st === 'playing') this.st = 'draining'
    else if (this.st === 'buffering' && this.count === 0) this.goIdle()
  }

  /** Drop all buffered audio. Jitter and target history are kept. */
  reset(): void {
    while (this.count > 0) this.release(this.dequeue())
    if (this.curSlot >= 0) this.release(this.curSlot)
    this.curSlot = -1
    this.goIdle()
  }

  /**
   * Render n samples at the output rate into out[0..n). A stereo buffer
   * writes the left channel to out and the right one to right (when given).
   */
  render(out: Float32Array, n: number, nowMs: number, right?: Float32Array): void {
    this.now = nowMs
    if (this.st === 'idle' && this.curKind === SEG_SILENCE) {
      out.fill(0, 0, n)
      right?.fill(0, 0, n)
      return
    }
    // While buffering, start as soon as the queue is ready instead of at the
    // end of the current 20 ms of silence or concealment (the concealer
    // continues mid-segment, so the resume crossfade still lines up).
    if (this.st === 'buffering' && this.curKind !== SEG_REAL && this.ready()) this.curPos = FRAME_SAMPLES
    const step = (SAMPLE_RATE / this.outputRate) * this.adj
    if (this.stereo && right) {
      this.stereo.step = step
      this.stereo.read(out, right, 0, n, this)
    } else {
      this.resampler.step = step
      this.resampler.read(out, 0, n, this)
    }
    this.control(n, nowMs)
  }

  /** Current statistics (one reused object). */
  stats(): PlayoutStats {
    const s = this.s
    s.state = this.st
    s.bufferedMs = this.bufferedMs
    s.targetMs = this.targetMs
    s.jitterMs = this.jitter
    s.adjust = this.adj
    return s
  }

  // --- SampleSource (pulled by the resampler at 48 kHz) ---

  next(): number {
    if (this.curPos >= FRAME_SAMPLES) this.advance()
    if (this.channels === 1) return this.cur[this.curPos++]!
    const i = 2 * this.curPos++
    this.right = this.cur[i + 1]!
    return this.cur[i]!
  }

  // --- internals ---

  /** Sequence bookkeeping shared by pcm and lost; false drops the frame. */
  private accept(seq: number, nowMs: number): boolean {
    seq &= 0xffff
    if (this.st === 'idle') {
      this.st = 'buffering'
      this.ended = false
      this.seqValid = false
      this.plc.reset()
      this.plcR?.reset()
      this.resetWindow()
    } else if (this.ended) {
      // A new spurt after a terminator.
      this.ended = false
      this.seqValid = false
      if (this.st === 'draining') this.st = 'playing'
    }
    if (this.seqValid) {
      const d = int16(seq - this.lastSeq)
      // Within MAX_GAP_FRAMES either way: the same timeline. Further off, the
      // sender restarted its sequence (a missed terminator): just carry on.
      if (d <= 0 && d >= -2 * MAX_GAP_FRAMES) {
        this.s.late++
        return false
      }
      const gap = Math.round(d / 2) - 1
      if (d > 0 && gap > 0 && gap <= MAX_GAP_FRAMES) for (let i = 0; i < gap; i++) this.queueLost()
    }
    this.lastSeq = seq
    this.seqValid = true
    this.now = nowMs
    return true
  }

  private updateJitter(seq: number, nowMs: number): void {
    if (this.jitterValid) {
      const dseq = int16(seq - this.prevSeq)
      if (dseq > 0 && dseq <= 2 * MAX_GAP_FRAMES) {
        const d = nowMs - this.prevArrival - (dseq * FRAME_MS) / 2
        this.jitter += (Math.abs(d) - this.jitter) / 16
      }
    }
    this.prevArrival = nowMs
    this.prevSeq = seq & 0xffff
    this.jitterValid = true
  }

  private queueLost(): void {
    const slot = this.alloc()
    this.kind[slot] = KIND_LOST
    this.energy[slot] = -1
    this.enqueue(slot)
  }

  private alloc(): number {
    if (this.freeCount === 0) this.dropLowest(true)
    return this.free[--this.freeCount]!
  }

  private release(slot: number): void {
    this.free[this.freeCount++] = slot
  }

  private enqueue(slot: number): void {
    this.ring[(this.head + this.count) % POOL] = slot
    this.count++
  }

  private dequeue(): number {
    const slot = this.ring[this.head]!
    this.head = (this.head + 1) % POOL
    this.count--
    return slot
  }

  /** Cut excess delay after a burst. */
  private trim(): void {
    const limit = 2 * this.targetMs
    while (this.count > 1 && this.bufferedMs > limit) this.dropLowest(false)
  }

  /**
   * Drop the lowest-energy queued frame that has a successor (lost marks score
   * -1, so they go first), crossfading the successor's start from the dropped
   * frame's start so the splice does not click. `any` also allows the newest
   * frame (pool exhausted).
   */
  private dropLowest(any: boolean): void {
    const last = any ? this.count : this.count - 1
    if (last <= 0) return
    let best = 0
    let bestE = Infinity
    for (let i = 0; i < last; i++) {
      const e = this.energy[this.ring[(this.head + i) % POOL]!]!
      if (e < bestE) {
        bestE = e
        best = i
      }
    }
    const slot = this.ring[(this.head + best) % POOL]!
    if (best + 1 < this.count) {
      const nextSlot = this.ring[(this.head + best + 1) % POOL]!
      if (this.kind[slot] === KIND_PCM && this.kind[nextSlot] === KIND_PCM) {
        const from = this.pool[slot]!
        const to = this.pool[nextSlot]!
        const ch = this.channels
        for (let i = 0; i < XFADE * ch; i++) {
          const w = (Math.floor(i / ch) + 1) / (XFADE + 1)
          to[i] = to[i]! * w + from[i]! * (1 - w)
        }
      }
    }
    for (let i = best; i < this.count - 1; i++) {
      this.ring[(this.head + i) % POOL] = this.ring[(this.head + i + 1) % POOL]!
    }
    this.count--
    this.release(slot)
    this.s.dropped++
    this.resetWindow()
  }

  /** Enough is queued to start (or resume) playing. */
  private ready(): boolean {
    return this.count > 0 && (this.count * FRAME_MS >= this.targetMs || this.ended)
  }

  /** Pick the next 20 ms segment. Called when the current one is used up. */
  private advance(): void {
    if (this.curSlot >= 0) {
      this.release(this.curSlot)
      this.curSlot = -1
    }
    this.curPos = 0
    switch (this.st) {
      case 'idle':
        this.setSilence()
        return
      case 'buffering': {
        if (this.ready()) {
          if (this.inUnderrun) {
            this.inUnderrun = false
            this.s.underruns++
            this.boost = Math.min(this.maxMs, this.boost + UNDERRUN_BOOST_MS)
            this.cleanSince = this.now
          }
          this.st = this.ended ? 'draining' : 'playing'
          this.resetWindow()
          this.take()
          return
        }
        if (this.inUnderrun && this.now - this.underrunAt > GAP_GIVE_UP_MS) {
          // The sender stopped without a terminator reaching us.
          this.inUnderrun = false
          if (this.count > 0) {
            this.ended = true
            this.st = 'draining'
            this.take()
          } else {
            this.goIdle()
          }
          return
        }
        if (this.inUnderrun) this.conceal()
        else this.setSilence()
        return
      }
      case 'playing':
      case 'draining':
        if (this.count > 0) {
          this.take()
          return
        }
        if (this.ended) {
          this.goIdle()
          return
        }
        this.inUnderrun = true
        this.underrunAt = this.now
        this.st = 'buffering'
        this.conceal()
        return
    }
  }

  /** Play the head of the queue. */
  private take(): void {
    const slot = this.dequeue()
    if (this.kind[slot] === KIND_LOST) {
      this.release(slot)
      this.conceal()
      return
    }
    const frame = this.pool[slot]!
    const plcR = this.plcR
    if (this.plc.concealing) {
      for (let i = 0; i < XFADE; i++) {
        const w = (i + 1) / (XFADE + 1)
        if (plcR) {
          frame[2 * i] = frame[2 * i]! * w + this.plc.next() * (1 - w)
          frame[2 * i + 1] = frame[2 * i + 1]! * w + plcR.next() * (1 - w)
        } else {
          frame[i] = frame[i]! * w + this.plc.next() * (1 - w)
        }
      }
    }
    if (plcR) {
      this.plc.remember(frame, 0, 2)
      plcR.remember(frame, 1, 2)
    } else {
      this.plc.remember(frame)
    }
    this.cur = frame
    this.curSlot = slot
    this.curKind = SEG_REAL
    this.s.framesPlayed++
  }

  private conceal(): void {
    this.plc.begin()
    const plcR = this.plcR
    if (plcR) {
      plcR.begin()
      const sc = this.scratch
      for (let i = 0; i < FRAME_SAMPLES; i++) {
        sc[2 * i] = this.plc.next()
        sc[2 * i + 1] = plcR.next()
      }
    } else {
      this.plc.fill(this.scratch, 0, FRAME_SAMPLES)
    }
    this.cur = this.scratch
    this.curKind = SEG_CONCEAL
    this.s.concealedMs += FRAME_MS
  }

  private setSilence(): void {
    this.cur = this.zeros
    this.curKind = SEG_SILENCE
  }

  private goIdle(): void {
    this.st = 'idle'
    this.ended = false
    this.inUnderrun = false
    this.seqValid = false
    this.jitterValid = false
    this.plc.reset()
    this.plcR?.reset()
    this.resetWindow()
    if (this.curKind === SEG_CONCEAL) this.setSilence()
  }

  private resetWindow(): void {
    this.winMin = Infinity
    this.winSamples = 0
    this.adj = 1
  }

  /** Drift control and boost decay, once per render call. */
  private control(n: number, nowMs: number): void {
    if (this.st !== 'playing') {
      this.winMin = Infinity
      this.winSamples = 0
      this.adj = 1
      return
    }
    if (nowMs - this.cleanSince >= DECAY_AFTER_MS) {
      this.boost = Math.max(0, this.boost - BOOST_DECAY_MS)
      this.cleanSince = nowMs
    }
    const level = this.bufferedMs
    if (level < this.winMin) this.winMin = level
    this.winSamples += n
    if (this.winSamples < this.outputRate) return
    // Where the queue's low point should sit: one frame under the target, less
    // the dips jitter causes, never below 10 ms. A deadband of +-10 ms keeps
    // the adjustment off most of the time.
    const setpoint = Math.max(10, this.targetMs - FRAME_MS - 2 * this.jitter)
    const low = this.winMin
    if (low > setpoint + 10) this.adj = 1 + DRIFT_ADJUST
    else if (low < setpoint - 10) this.adj = 1 - DRIFT_ADJUST
    else this.adj = 1
    this.winMin = Infinity
    this.winSamples = 0
  }
}
