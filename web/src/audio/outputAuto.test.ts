import { describe, expect, it } from 'vitest'
import { analysisDb } from './autoLevel'
import {
  OUT_GAIN_MAX_DB,
  OUT_GAIN_MIN_DB,
  OUT_SETTLE_DB,
  OUT_TARGET_DB,
  PlaybackLevel,
  SpeakerCleaner,
  type FrameDenoiser,
} from './outputAuto'

/** Feed n frames of (level, probability); returns the last gain. */
function feed(l: PlaybackLevel, n: number, db: number, p: number | null): number {
  let g = 0
  for (let i = 0; i < n; i++) g = l.analyse(db, p)
  return g
}

const tone = (amp: number) => {
  const f = new Float32Array(960)
  for (let i = 0; i < f.length; i++) f[i] = amp * Math.sin((2 * Math.PI * 440 * i) / 48000)
  return f
}

describe('PlaybackLevel', () => {
  it('brings a quiet voice and a loud voice to the same level', () => {
    const quiet = new PlaybackLevel()
    const loud = new PlaybackLevel()
    const gq = feed(quiet, 250, -30, 0.9) // 5 s of speech
    const gl = feed(loud, 250, -10, 0.9)
    expect(Math.abs(-30 + gq - OUT_TARGET_DB)).toBeLessThanOrEqual(OUT_SETTLE_DB)
    expect(Math.abs(-10 + gl - OUT_TARGET_DB)).toBeLessThanOrEqual(OUT_SETTLE_DB)
  })

  it('does not move the gain on silence or noise, nor before speech has been measured', () => {
    const l = new PlaybackLevel()
    expect(feed(l, 200, -70, 0.05)).toBe(0)
    expect(feed(l, 10, -40, 0.9)).toBe(0) // 200 ms of speech: still measuring
    const g = feed(l, 200, -40, 0.9)
    expect(g).toBeGreaterThan(10)
    expect(feed(l, 500, -80, 0.05)).toBe(g) // a long pause keeps it
  })

  it('stays within its range', () => {
    expect(feed(new PlaybackLevel(), 1000, -80, 0.9)).toBe(OUT_GAIN_MAX_DB)
    expect(feed(new PlaybackLevel(), 1000, 0, 0.9)).toBe(OUT_GAIN_MIN_DB)
  })

  it('does not raise a noisy voice so far that its noise comes up', () => {
    const l = new PlaybackLevel()
    for (let s = 0; s < 20; s++) {
      feed(l, 40, -40, 0.9)
      feed(l, 10, -45, 0.1) // a noise floor 5 dB under the speech
    }
    // NOISE_CEILING_DB (-50) - (-45) = -5 dB at most, though the speech wants +20.
    expect(l.gainDb).toBeLessThanOrEqual(-5)
  })

  it('without a speech probability, levels by energy over the noise floor', () => {
    const l = new PlaybackLevel()
    for (let s = 0; s < 20; s++) {
      feed(l, 10, -75, null)
      feed(l, 40, -30, null)
    }
    expect(Math.abs(-30 + l.gainDb - OUT_TARGET_DB)).toBeLessThanOrEqual(OUT_SETTLE_DB)
  })
})

describe('SpeakerCleaner', () => {
  it('denoises, then levels and limits, in place', async () => {
    const calls: number[] = []
    const dn: FrameDenoiser = { process: (pcm) => (calls.push(pcm.length), 0.9), destroy: () => {} }
    const c = new SpeakerCleaner({ load: async () => dn })
    await Promise.resolve()
    await Promise.resolve()
    let f = tone(0.03) // about -33 dBFS RMS
    for (let i = 0; i < 300; i++) {
      f = tone(0.03)
      c.process(f)
    }
    expect(calls.length).toBe(300)
    expect(c.gainDb).toBeGreaterThan(10)
    expect(Math.abs(analysisDb(f) - OUT_TARGET_DB)).toBeLessThan(3)
    for (const v of f) expect(Math.abs(v)).toBeLessThan(1)
    c.destroy()
  })

  it('levels by energy until (or unless) RNNoise loads, and frees it on destroy', async () => {
    const failed = new SpeakerCleaner({ load: () => Promise.reject(new Error('no wasm')) })
    await Promise.resolve()
    const f = tone(0.5)
    expect(() => failed.process(f)).not.toThrow()

    let destroyed = false
    let resolve!: (d: FrameDenoiser) => void
    const late = new SpeakerCleaner({ load: () => new Promise((r) => (resolve = r)) })
    late.destroy()
    resolve({ process: () => 1, destroy: () => (destroyed = true) })
    await Promise.resolve()
    await Promise.resolve()
    expect(destroyed).toBe(true)
  })

  it('with levelling off only denoises: the level is left as it came', async () => {
    let calls = 0
    const c = new SpeakerCleaner({ level: false, load: async () => ({ process: () => (calls++, 0.9), destroy: () => {} }) })
    await Promise.resolve()
    await Promise.resolve()
    let f = tone(0.03)
    for (let i = 0; i < 300; i++) c.process((f = tone(0.03)))
    expect(calls).toBe(300)
    expect(c.gainDb).toBeUndefined()
    expect(analysisDb(f)).toBeCloseTo(analysisDb(tone(0.03)), 5)
  })

  it('with noise removal off never loads RNNoise, and still levels', async () => {
    let loads = 0
    const c = new SpeakerCleaner({ denoise: false, load: async () => (loads++, { process: () => 1, destroy: () => {} }) })
    await Promise.resolve()
    // Without a speech probability the energy rule needs some quiet between words to find the floor.
    for (let s = 0; s < 20; s++) {
      for (let i = 0; i < 10; i++) c.process(new Float32Array(960))
      for (let i = 0; i < 40; i++) c.process(tone(0.03))
    }
    expect(loads).toBe(0)
    expect(c.gainDb).toBeGreaterThan(10)
  })
})

// Reported: after someone stayed quiet for a while their voice had been
// boosted more and more, and the next thing they said came out extremely
// loud. Only continuous speech moves the gain up, the boost has a low cap,
// and loud speech after a boost loses the boost at once.
describe('PlaybackLevel: a long quiet stretch does not build up boost', () => {
  for (const ms of [60, 240, 400]) {
    it(`60 s of quiet with a ${ms} ms murmur every second keeps the gain`, () => {
      const l = new PlaybackLevel()
      feed(l, 150, -20, 0.9)
      const before = l.gainDb
      const n = ms / 20
      for (let s = 0; s < 60; s++) {
        feed(l, 50 - n, -62, 0.1)
        feed(l, n, -48, 0.75)
      }
      expect(l.gainDb).toBeLessThanOrEqual(before + 0.5)
    })
  }

  it('the boost is capped at 12 dB, however quiet the voice', () => {
    expect(OUT_GAIN_MAX_DB).toBeLessThanOrEqual(12)
    const l = new PlaybackLevel()
    for (let s = 0; s < 30; s++) {
      feed(l, 40, -60, 0.9)
      feed(l, 10, -100, 0.05)
    }
    expect(l.gainDb).toBeLessThanOrEqual(12)
  })

  it('loud speech after a boost has the boost taken away on its first frame', () => {
    const l = new PlaybackLevel()
    for (let s = 0; s < 10; s++) {
      feed(l, 40, -32, 0.9)
      feed(l, 10, -100, 0.05)
    }
    expect(l.gainDb).toBeGreaterThan(6)
    expect(-8 + l.analyse(-8, 0.9)).toBeLessThanOrEqual(-8)
  })
})
