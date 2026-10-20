import { describe, expect, it } from 'vitest'
import { FRAME_SAMPLES } from '../contracts/worklet'
import { DEFAULT_MIN_MS, PlayoutBuffer, UNDERRUN_BOOST_MS } from './playout'

/** Seeded PRNG (mulberry32) so the schedules are reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 200 Hz is exactly four cycles per 20 ms frame, so repeating one frame is a continuous tone. */
const TONE = new Float32Array(FRAME_SAMPLES)
for (let i = 0; i < FRAME_SAMPLES; i++) TONE[i] = 0.3 * Math.sin((2 * Math.PI * 200 * i) / 48000)

interface SimOptions {
  seconds: number
  ctxRate?: number
  /** Sender clock error, ppm (positive: the sender runs fast). */
  driftPpm?: number
  /** Extra network delay of frame i, ms (arrivals stay in order: reorder.ts runs upstream). */
  delay?: (i: number, sentMs: number) => number
  /** Frame i is never delivered (reorder would emit a lost mark when the next one arrives). */
  lose?: (i: number) => boolean
  /** Frame contents. */
  pcm?: (i: number) => Float32Array
  /** Stop sending after this many frames, then send the terminator. */
  frames?: number
  onQuantum?: (b: PlayoutBuffer, tMs: number, out: Float32Array) => void
}

interface SimResult {
  buf: PlayoutBuffer
  minBuffered: number
  maxBuffered: number
  firstSoundMs: number
  out: Float32Array | null
}

/**
 * Drive a PlayoutBuffer like the worklet does: 128-sample render quanta at the
 * context rate, with messages that arrived since the last quantum delivered
 * just before it (stamped with that quantum's time).
 */
function simulate(o: SimOptions, keepOutput = false): SimResult {
  const ctxRate = o.ctxRate ?? 48000
  const buf = new PlayoutBuffer({ outputRate: ctxRate })
  const framePeriod = 20 / (1 + (o.driftPpm ?? 0) * 1e-6)
  const totalFrames = o.frames ?? Math.floor((o.seconds * 1000) / framePeriod)
  const baseDelay = 5
  const arrivals = new Float64Array(totalFrames)
  let prev = 0
  for (let i = 0; i < totalFrames; i++) {
    const sent = i * framePeriod
    const at = Math.max(prev, sent + baseDelay + (o.delay ? o.delay(i, sent) : 0))
    arrivals[i] = at
    prev = at
  }
  const quanta = Math.floor((o.seconds * ctxRate) / 128)
  const out = new Float32Array(128)
  const all = keepOutput ? new Float32Array(quanta * 128) : null
  let next = 0
  let minBuffered = Infinity
  let maxBuffered = 0
  let firstSoundMs = -1
  let pendingLost = false
  let ended = false
  for (let q = 0; q < quanta; q++) {
    const t = (q * 128 * 1000) / ctxRate
    while (next < totalFrames && arrivals[next]! <= t) {
      const seq = (1000 + 2 * next) & 0xffff
      if (o.lose?.(next)) {
        pendingLost = true
      } else {
        if (pendingLost) {
          // reorder.ts would have marked the gap; the buffer fills gaps itself too.
          pendingLost = false
        }
        buf.pushPcm(seq, o.pcm ? o.pcm(next) : TONE, t)
      }
      next++
    }
    if (next >= totalFrames && !ended && o.frames !== undefined) {
      buf.end()
      ended = true
    }
    buf.render(out, 128, t)
    if (all) all.set(out, q * 128)
    if (firstSoundMs < 0 && out.some((x) => x !== 0)) firstSoundMs = t
    o.onQuantum?.(buf, t, out)
    if (buf.state === 'playing' && t > 2000) {
      const b = buf.bufferedMs
      if (b < minBuffered) minBuffered = b
      if (b > maxBuffered) maxBuffered = b
    }
  }
  return { buf, minBuffered, maxBuffered, firstSoundMs, out: all }
}

function rms(a: Float32Array, from: number, to: number): number {
  let s = 0
  for (let i = from; i < to; i++) s += a[i]! * a[i]!
  return Math.sqrt(s / Math.max(1, to - from))
}

describe('PlayoutBuffer', () => {
  it('prebuffers to the minimum target before playing', () => {
    const states: string[] = []
    const r = simulate({
      seconds: 1,
      onQuantum: (b) => {
        if (states[states.length - 1] !== b.state) states.push(b.state)
      },
    })
    expect(states).toEqual(['idle', 'buffering', 'playing'])
    // Two frames (40 ms) must be queued: the second arrives at 25 ms.
    expect(r.firstSoundMs).toBeGreaterThanOrEqual(25)
    expect(r.firstSoundMs).toBeLessThan(35)
    const s = r.buf.stats()
    expect(s.targetMs).toBe(DEFAULT_MIN_MS)
    expect(s.underruns).toBe(0)
    expect(s.concealedMs).toBe(0)
    expect(s.framesPlayed).toBeGreaterThan(45)
  })

  it('plays a clean stream at the minimum delay without loss or drops', () => {
    const r = simulate({ seconds: 20 })
    const s = r.buf.stats()
    expect(s.underruns).toBe(0)
    expect(s.dropped).toBe(0)
    expect(s.concealedMs).toBe(0)
    expect(r.maxBuffered).toBeLessThanOrEqual(2 * s.targetMs)
  })

  it('adapts the target to jitter and back', () => {
    const rand = rng(1)
    let jittery = true
    const targets: number[] = []
    const r = simulate({
      seconds: 120,
      delay: (_i, sent) => {
        jittery = sent < 30_000
        return jittery ? rand() * 60 : 0
      },
      onQuantum: (b, t) => {
        if (Math.abs(t % 1000) < 2.7) targets.push(b.targetMs)
      },
    })
    // Uniform 0..60 ms delays: J settles around 20 ms, so 20 + 3J is ~80 ms.
    const during = targets[25]!
    expect(during).toBeGreaterThanOrEqual(60)
    expect(during).toBeLessThanOrEqual(160)
    // 90 s after the network calms down the target is back near the floor.
    const after = r.buf.stats().targetMs
    expect(after).toBeLessThanOrEqual(DEFAULT_MIN_MS + 2 * UNDERRUN_BOOST_MS)
    expect(r.buf.stats().jitterMs).toBeLessThan(2)
  })

  it('conceals an underrun, then raises the target', () => {
    let concealStart = -1
    let concealOut: number[] = []
    const r = simulate(
      {
        seconds: 5,
        // A 150 ms stall at t = 2 s: frames sent then arrive together at its end.
        delay: (_i, sent) => (sent >= 2000 && sent < 2150 ? 2150 - sent : 0),
        onQuantum: (b, t, out) => {
          const s = b.stats()
          if (concealStart < 0 && s.concealedMs > 0) concealStart = t
          if (concealStart >= 0 && t - concealStart < 100) concealOut.push(rms(out, 0, 128))
        },
      },
      true,
    )
    const s = r.buf.stats()
    expect(s.underruns).toBe(1)
    expect(s.targetMs).toBe(DEFAULT_MIN_MS + UNDERRUN_BOOST_MS)
    expect(s.concealedMs).toBeGreaterThan(0)
    // PLC: the first ~20 ms of the gap still carries the (decaying) tone...
    expect(concealOut[0]!).toBeGreaterThan(0.05)
    // ...and by 70 ms into the gap it has given way to silence.
    const at70 = Math.floor((70 * 48) / 128)
    expect(concealOut[at70]!).toBe(0)
    // The tone is back afterwards.
    const out = r.out!
    expect(rms(out, 3 * 48000, 4 * 48000)).toBeGreaterThan(0.2)
    concealOut = []
  })

  it('takes the underrun boost back after clean playback', () => {
    const r = simulate({
      seconds: 60,
      delay: (_i, sent) => (sent >= 2000 && sent < 2150 ? 2150 - sent : 0),
    })
    const s = r.buf.stats()
    expect(s.underruns).toBe(1)
    expect(s.targetMs).toBe(DEFAULT_MIN_MS)
  })

  it('conceals lost frames inside the stream', () => {
    const r = simulate({ seconds: 5, lose: (i) => i % 10 === 5 }, true)
    const s = r.buf.stats()
    expect(s.underruns).toBe(0)
    // About 25 frames lost, each concealed for 20 ms.
    expect(s.concealedMs).toBeGreaterThanOrEqual(20 * 20)
    expect(s.concealedMs).toBeLessThanOrEqual(26 * 20)
    // The concealment keeps the level up: no silent holes.
    const out = r.out!
    for (let ms = 500; ms < 4500; ms += 10) expect(rms(out, ms * 48, (ms + 10) * 48)).toBeGreaterThan(0.1)
  })

  for (const ppm of [200, -200]) {
    for (const ctxRate of [48000, 44100]) {
      it(`follows ${ppm > 0 ? '+' : ''}${ppm} ppm drift for 10 minutes at ${ctxRate} Hz without underruns`, () => {
        const rand = rng(ppm + ctxRate)
        const r = simulate({ seconds: 600, ctxRate, driftPpm: ppm, delay: () => rand() * 8 })
        const s = r.buf.stats()
        expect(s.underruns).toBe(0)
        expect(s.concealedMs).toBe(0)
        expect(r.minBuffered).toBeGreaterThan(0)
        // Uncorrected, 200 ppm over 10 minutes is 120 ms of drift.
        expect(r.maxBuffered).toBeLessThan(80)
        expect(s.dropped).toBe(0)
      })
    }
  }

  it('drops frames after a burst to get back under 2x target', () => {
    let afterBurstMax = 0
    const r = simulate({
      seconds: 6,
      // 400 ms of frames held up, then released at once.
      delay: (_i, sent) => (sent >= 2000 && sent < 2400 ? 2400 - sent : 0),
      onQuantum: (b, t) => {
        if (t > 2450 && t < 3000) afterBurstMax = Math.max(afterBurstMax, b.bufferedMs / b.targetMs)
      },
    })
    const s = r.buf.stats()
    expect(s.dropped).toBeGreaterThan(5)
    expect(afterBurstMax).toBeLessThanOrEqual(2)
  })

  it('drops the quietest frames first', () => {
    const b = new PlayoutBuffer({ outputRate: 48000 })
    const dc = (v: number) => new Float32Array(FRAME_SAMPLES).fill(v)
    // Nothing renders, so everything queues: 40 ms target, 80 ms limit (4 frames).
    const values = [0.5, 0.6, 0.01, 0.7, 0.8, 0.02, 0.9]
    values.forEach((v, i) => b.pushPcm(2 * i, dc(v), 0))
    expect(b.stats().dropped).toBe(3)
    // A frame that played shows up as a plateau of its DC value.
    const plateau = new Map<number, number>()
    const out = new Float32Array(128)
    for (let q = 0; q < 60; q++) {
      b.render(out, 128, q * 2.67)
      for (const x of out) plateau.set(x, (plateau.get(x) ?? 0) + 1)
    }
    const played = (v: number) => (plateau.get(Math.fround(v)) ?? 0) > 500
    expect(played(0.01)).toBe(false)
    expect(played(0.02)).toBe(false)
    expect([0.5, 0.6, 0.7, 0.8, 0.9].filter(played).length).toBe(4)
  })

  it('drains after the terminator and goes idle', () => {
    const states = new Set<string>()
    const r = simulate({
      seconds: 2,
      frames: 25,
      onQuantum: (b) => states.add(b.state),
    })
    expect(states.has('draining')).toBe(true)
    expect(r.buf.state).toBe('idle')
    const s = r.buf.stats()
    expect(s.framesPlayed).toBe(25)
    expect(s.underruns).toBe(0)
    expect(s.concealedMs).toBe(0)
  })

  it('a short spurt plays even below the target', () => {
    const b = new PlayoutBuffer({ outputRate: 48000 })
    b.pushPcm(0, TONE, 0)
    b.end()
    const out = new Float32Array(128)
    let sound = 0
    for (let q = 0; q < 20; q++) {
      b.render(out, 128, q * 2.67)
      sound += rms(out, 0, 128)
    }
    expect(sound).toBeGreaterThan(0)
    expect(b.state).toBe('idle')
    expect(b.stats().framesPlayed).toBe(1)
  })

  it('drops late and duplicate frames and fills small gaps', () => {
    const b = new PlayoutBuffer({ outputRate: 48000 })
    b.pushPcm(10, TONE, 0)
    b.pushPcm(10, TONE, 0)
    b.pushPcm(8, TONE, 0)
    expect(b.stats().late).toBe(2)
    b.pushPcm(16, TONE, 0) // 12 and 14 missing: two lost marks
    expect(b.bufferedMs).toBe(80)
  })

  it('follows a sequence restart without a terminator', () => {
    const b = new PlayoutBuffer({ outputRate: 48000 })
    b.pushPcm(40000, TONE, 0)
    // A new spurt numbered "behind" the old one: far enough not to be a late frame.
    for (let i = 0; i < 3; i++) b.pushPcm(100 + 2 * i, TONE, 0)
    expect(b.stats().late).toBe(0)
    expect(b.bufferedMs).toBe(80)
  })

  it('reset drops everything', () => {
    const b = new PlayoutBuffer({ outputRate: 48000 })
    for (let i = 0; i < 3; i++) b.pushPcm(2 * i, TONE, 0)
    b.reset()
    expect(b.state).toBe('idle')
    expect(b.bufferedMs).toBe(0)
    const out = new Float32Array(128)
    b.render(out, 128, 0)
    expect(rms(out, 0, 128)).toBe(0)
  })

  it('honours configured bounds', () => {
    const b = new PlayoutBuffer({ outputRate: 48000, minMs: 100, maxMs: 120 })
    expect(b.targetMs).toBe(100)
    b.configure(30, 50)
    expect(b.targetMs).toBe(40)
  })
})

/** An interleaved stereo frame: 200 Hz on the left, 400 Hz on the right (whole cycles per 20 ms). */
const STEREO = new Float32Array(2 * FRAME_SAMPLES)
for (let i = 0; i < FRAME_SAMPLES; i++) {
  STEREO[2 * i] = 0.3 * Math.sin((2 * Math.PI * 200 * i) / 48000)
  STEREO[2 * i + 1] = 0.2 * Math.sin((2 * Math.PI * 400 * i) / 48000)
}

/** Upward zero crossings per second of a, sampled at rate. */
function frequency(a: Float32Array, from: number, to: number, rate: number): number {
  let n = 0
  for (let i = from + 1; i < to; i++) if (a[i - 1]! < 0 && a[i]! >= 0) n++
  return (n * rate) / (to - from)
}

/** A steady stereo stream (frame i lost when lose(i)), rendered like the worklet does. */
function simulateStereo(o: { seconds: number; ctxRate?: number; driftPpm?: number; lose?: (i: number) => boolean; pcm?: Float32Array }) {
  const ctxRate = o.ctxRate ?? 48000
  const buf = new PlayoutBuffer({ outputRate: ctxRate, channels: 2 })
  const framePeriod = 20 / (1 + (o.driftPpm ?? 0) * 1e-6)
  const quanta = Math.floor((o.seconds * ctxRate) / 128)
  const left = new Float32Array(quanta * 128)
  const right = new Float32Array(quanta * 128)
  let next = 0
  for (let q = 0; q < quanta; q++) {
    const t = (q * 128 * 1000) / ctxRate
    while (next * framePeriod + 5 <= t) {
      if (!o.lose?.(next)) buf.pushPcm((2 * next) & 0xffff, o.pcm ?? STEREO, t)
      next++
    }
    buf.render(left.subarray(q * 128), 128, t, right.subarray(q * 128))
  }
  return { buf, left, right, rate: ctxRate }
}

describe('PlayoutBuffer (stereo share audio)', () => {
  it('keeps the channels apart', () => {
    const r = simulateStereo({ seconds: 3 })
    const s = r.buf.stats()
    expect(s.underruns).toBe(0)
    expect(s.concealedMs).toBe(0)
    expect(frequency(r.left, 48000, 2 * 48000, 48000)).toBeCloseTo(200, -1)
    expect(frequency(r.right, 48000, 2 * 48000, 48000)).toBeCloseTo(400, -1)
    expect(rms(r.left, 48000, 2 * 48000)).toBeCloseTo(0.3 / Math.SQRT2, 2)
    expect(rms(r.right, 48000, 2 * 48000)).toBeCloseTo(0.2 / Math.SQRT2, 2)
  })

  it('plays a mono frame on both sides', () => {
    const r = simulateStereo({ seconds: 1, pcm: TONE })
    for (let i = 24000; i < 48000; i++) expect(r.right[i]).toBe(r.left[i])
    expect(rms(r.left, 24000, 48000)).toBeGreaterThan(0.2)
  })

  for (const ctxRate of [48000, 44100]) {
    it(`follows drift at ${ctxRate} Hz with both channels in step`, () => {
      const r = simulateStereo({ seconds: 120, ctxRate, driftPpm: 200 })
      const s = r.buf.stats()
      expect(s.underruns).toBe(0)
      expect(s.concealedMs).toBe(0)
      // The resampler moved (drift correction) and the tones survived it.
      const from = 100 * ctxRate
      const to = 110 * ctxRate
      expect(frequency(r.left, from, to, ctxRate)).toBeCloseTo(200, -1)
      expect(frequency(r.right, from, to, ctxRate)).toBeCloseTo(400, -1)
      // L and R come from one play head: the 400 Hz right channel crosses
      // zero upward exactly when the 200 Hz left channel does.
      for (let i = from + 1; i < from + ctxRate; i++) {
        if (r.left[i - 1]! < 0 && r.left[i]! >= 0) expect(Math.abs(r.right[i]!)).toBeLessThan(0.02)
      }
    })
  }

  it('conceals each channel from its own history', () => {
    const r = simulateStereo({ seconds: 5, lose: (i) => i % 10 === 5 })
    const s = r.buf.stats()
    expect(s.concealedMs).toBeGreaterThanOrEqual(20 * 20)
    for (let ms = 500; ms < 4500; ms += 10) {
      expect(rms(r.left, ms * 48, (ms + 10) * 48)).toBeGreaterThan(0.1)
      expect(rms(r.right, ms * 48, (ms + 10) * 48)).toBeGreaterThan(0.06)
    }
    // Concealment repeats the right pitch per channel.
    expect(frequency(r.left, 48000, 4 * 48000, 48000)).toBeCloseTo(200, -1)
    expect(frequency(r.right, 48000, 4 * 48000, 48000)).toBeCloseTo(400, -1)
  })

  it('a mono stream sounds the same through a stereo buffer as through a voice one', () => {
    const mono = simulate({ seconds: 2, lose: (i) => i === 40 }, true).out!
    const r = simulateStereo({ seconds: 2, pcm: TONE, lose: (i) => i === 40 })
    expect(rms(mono, 24000, 96000)).toBeGreaterThan(0.2)
    for (let i = 0; i < mono.length; i++) expect(r.left[i]).toBe(mono[i])
  })
})
