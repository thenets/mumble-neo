import { describe, expect, it } from 'vitest'
import {
  applyGain,
  AutoLevel,
  framePeakDb,
  GAIN_MAX_DB,
  GAIN_UP_DB_PER_S,
  LIMIT_CEILING,
  TARGET_DB,
  TARGET_BAND_DB,
  type AutoLevelState,
} from './autoLevel'
import { Gate } from './gate'

/** Frames per second. */
const FPS = 50
/** A speech frame's crest: peak this far above RMS. */
const CREST = 12

/** Feed n frames of (db, p); the peak is CREST over the RMS. Returns every frame's state. */
function feed(a: AutoLevel, n: number, db: number | ((i: number) => number), p: number | null): AutoLevelState[] {
  const out: AutoLevelState[] = []
  for (let i = 0; i < n; i++) {
    const d = typeof db === 'number' ? db : db(i)
    out.push(a.analyse(d, p, d + CREST))
  }
  return out
}

/** Speech the way RNNoise sees it: p high, the level wobbling a few dB per syllable. */
const speech = (db: number) => (i: number) => db + 3 * Math.sin(i / 3)

describe('AutoLevel: gain never rises without speech', () => {
  for (const level of [-70, -60, -45, -30, -15]) {
    it(`60 s of steady noise at ${level} dBFS (RNNoise p low) holds the gain`, () => {
      const a = new AutoLevel(0)
      const states = feed(a, 60 * FPS, level, 0.05)
      expect(Math.max(...states.map((s) => s.gainDb))).toBeLessThanOrEqual(0)
    })
    it(`60 s of steady noise at ${level} dBFS without RNNoise holds the gain`, () => {
      const a = new AutoLevel(0)
      // Steady: no wobble, so the energy detector's variance check rejects it.
      const states: AutoLevelState[] = []
      for (let i = 0; i < 60 * FPS; i++) states.push(a.analyse(level, null, level + 11))
      expect(Math.max(...states.map((s) => s.gainDb))).toBeLessThanOrEqual(0)
      expect(states.some((s) => s.attempt)).toBe(false)
    })
  }

  it('silence after quiet speech holds the learned gain where it is', () => {
    const a = new AutoLevel(0)
    feed(a, 2 * FPS, -70, 0.01)
    feed(a, 6 * FPS, speech(-42), 0.9)
    const after = a.gainDb
    expect(after).toBeGreaterThan(0)
    const quiet = feed(a, 30 * FPS, -70, 0.01)
    expect(Math.max(...quiet.map((s) => s.gainDb))).toBeCloseTo(after, 6)
  })
})

describe('AutoLevel: quiet speech', () => {
  it('raises toward the target at no more than 3 dB/s, and only after 1 s of voiced frames', () => {
    const a = new AutoLevel(0)
    // Room tone after RNNoise: the floor. (Louder, and the -50 dBFS noise ceiling would stop the gain first.)
    feed(a, 2 * FPS, -70, 0.02)
    const states = feed(a, 15 * FPS, speech(-31), 0.9)
    // Nothing moves for the first second of speech (the attempt itself takes ~160 ms to register).
    const firstRaise = states.findIndex((s) => s.gainDb > 0)
    expect(firstRaise).toBeGreaterThanOrEqual(FPS)
    for (let i = 1; i < states.length; i++) {
      expect(states[i]!.gainDb - states[i - 1]!.gainDb).toBeLessThanOrEqual(GAIN_UP_DB_PER_S / FPS + 1e-9)
    }
    // 15 s is plenty to cover ~10 dB at 3 dB/s: speech ends up within the band around the target.
    const last = states.at(-1)!
    expect(last.speechDb!).toBeGreaterThan(TARGET_DB - TARGET_BAND_DB)
    expect(last.speechDb!).toBeLessThanOrEqual(TARGET_DB)
  })

  it('below the meter floor: a near-silent room does not hold a quiet talker back (up to the +12 dB cap)', () => {
    const a = new AutoLevel(0)
    feed(a, 2 * FPS, -110, 0.01) // digital near-silence after RNNoise
    feed(a, 20 * FPS, speech(-46), 0.9)
    expect(a.gainDb).toBeCloseTo(GAIN_MAX_DB, 6)
  })

  it('never boosts the room past -50 dBFS', () => {
    const a = new AutoLevel(0)
    feed(a, 2 * FPS, -58, 0.02) // a noisy room: at most +8 dB
    feed(a, 20 * FPS, speech(-45), 0.9)
    expect(a.gainDb).toBeLessThanOrEqual(8 + 1e-9)
    expect(a.state().noiseDb).toBeLessThanOrEqual(-50 + 1e-9)
  })

  it('short voiced blips (< 240 ms) are not an attempt and never raise the gain', () => {
    const a = new AutoLevel(0)
    feed(a, 2 * FPS, -65, 0.02)
    for (let k = 0; k < 100; k++) {
      // 140 ms of "speech" (7 frames), then 400 ms of quiet.
      const blip = feed(a, 7, -40, 0.9)
      expect(blip.some((s) => s.attempt)).toBe(false)
      feed(a, 20, -65, 0.02)
    }
    expect(a.gainDb).toBe(0)
    expect(a.state().speechDb).toBeNull()
  })

  it('speech that is too loud comes down', () => {
    const a = new AutoLevel(0)
    feed(a, FPS, -65, 0.02)
    feed(a, 10 * FPS, speech(-8), 0.9)
    expect(a.state().speechDb!).toBeLessThanOrEqual(TARGET_DB + TARGET_BAND_DB)
    expect(a.gainDb).toBeLessThan(-6)
  })
})

describe('AutoLevel: clipping', () => {
  it('cuts the gain by 3 dB at once, in any state', () => {
    const a = new AutoLevel(10)
    a.analyse(-70, 0.01, -70)
    const s = a.analyse(-30, 0.0, -0.5) // a peak at -0.5 dBFS, before gain: no speech involved
    expect(s.gainDb).toBe(7)
    expect(new AutoLevel(0).analyse(-30, null, -40, true).gainDb).toBe(-3)
  })
})

describe('AutoLevel: threshold', () => {
  it('stays between the floor and speech, and follows a floor rising from -65 to -45', () => {
    const a = new AutoLevel(0)
    feed(a, 2 * FPS, -65, 0.02)
    feed(a, 3 * FPS, speech(-20), 0.9)
    let s = a.state()
    expect(s.thresholdDb).toBeGreaterThanOrEqual(s.noiseDb + 8)
    expect(s.thresholdDb).toBeLessThanOrEqual(s.speechDb! - 6)
    const before = s.thresholdDb
    // A fan comes on: 20 dB louder, steady. At 1 dB/s the floor needs ~20 s.
    feed(a, 25 * FPS, -45, 0.05)
    s = a.state()
    expect(s.noiseDb).toBeCloseTo(-45, 1)
    expect(s.thresholdDb).toBeGreaterThan(before)
    expect(s.thresholdDb).toBeGreaterThanOrEqual(s.noiseDb + 8 - 1e-9)
    expect(s.thresholdDb).toBeLessThanOrEqual(s.speechDb! - 6 + 1e-9)
  })

  it('before any speech sits 12 dB over the floor, never above -40', () => {
    const a = new AutoLevel(0)
    expect(feed(a, FPS, -66, 0.02).at(-1)!.thresholdDb).toBeCloseTo(-54, 6)
    const b = new AutoLevel(0)
    expect(feed(b, FPS, -45, 0.02).at(-1)!.thresholdDb).toBe(-40)
  })

  it('stays on the meter scale (-60 dBFS or above) in a near-silent room', () => {
    const a = new AutoLevel(0)
    expect(feed(a, FPS, -110, 0.01).at(-1)!.thresholdDb).toBe(-60)
  })

  it('speech never drags the floor up', () => {
    const a = new AutoLevel(0)
    feed(a, 2 * FPS, -65, 0.02)
    feed(a, 20 * FPS, speech(-25), 0.95)
    expect(a.state().noiseDb).toBeCloseTo(-65 + a.gainDb, 6)
  })
})

describe('AutoLevel with a requireVoiced gate', () => {
  it('keyboard bursts (loud, low p) do not open the gate; speech does', () => {
    const a = new AutoLevel(0)
    const gate = new Gate({ mode: 'vad', thresholdDb: -40, releaseMs: 400, preRollFrames: 2, requireVoiced: true })
    const frame = () => new Float32Array(960)
    const step = (db: number, p: number) => {
      const s = a.analyse(db, p, db + CREST)
      gate.configure({ thresholdDb: s.thresholdDb })
      return gate.push(frame(), db + s.gainDb, s.voiced)
    }
    for (let i = 0; i < 2 * FPS; i++) step(-65, 0.02)
    // Typing: 30 ms clicks at -15 dBFS every 150 ms for 5 s, RNNoise unimpressed.
    for (let i = 0; i < 5 * FPS; i++) expect(step(i % 7 < 2 ? -15 : -65, 0.1).open).toBe(false)
    // Then the user talks.
    let opened = false
    for (let i = 0; i < FPS; i++) opened ||= step(speech(-30)(i), 0.9).open
    expect(opened).toBe(true)
  })
})

describe('applyGain', () => {
  it('scales, ramps from the previous gain, and never lets a sample reach the ceiling', () => {
    const pcm = new Float32Array(960).fill(0.1)
    applyGain(pcm, 6)
    expect(pcm[500]).toBeCloseTo(0.1 * 10 ** (6 / 20), 6)
    const ramp = new Float32Array(960).fill(0.1)
    applyGain(ramp, 6, 0)
    expect(ramp[0]!).toBeLessThan(ramp[959]!)
    expect(ramp[959]).toBeCloseTo(0.1 * 10 ** (6 / 20), 6)
    const hot = new Float32Array(960).map((_, i) => (i % 2 ? 0.9 : -0.9))
    applyGain(hot, 24)
    expect(framePeakDb(hot)).toBeLessThan(-1)
    expect(Math.max(...hot.map(Math.abs))).toBeLessThan(LIMIT_CEILING)
  })

  it('is a no-op at 0 dB', () => {
    const pcm = new Float32Array([0.5, -0.95])
    applyGain(pcm, 0)
    expect([...pcm]).toEqual([0.5, Math.fround(-0.95)])
  })
})

// Reported: after someone stayed quiet for a while the gain had crept up, and
// the next thing they said came out extremely loud. Faint murmurs and breaths
// in the pause must not count as speech, the boost has a low cap, and loud
// speech after a boost loses the boost at once.
describe('AutoLevel: a long quiet stretch does not build up boost', () => {
  for (const ms of [60, 240, 400]) {
    it(`60 s of quiet with a ${ms} ms murmur every second keeps the gain`, () => {
      const a = new AutoLevel(0)
      feed(a, 3 * FPS, speech(-20), 0.9)
      const before = a.gainDb
      const n = ms / 20
      for (let s = 0; s < 60; s++) {
        feed(a, FPS - n, -62, 0.1)
        feed(a, n, speech(-48), 0.75)
      }
      expect(a.gainDb).toBeLessThanOrEqual(before + 0.5)
    })
  }

  it('the boost is capped at 12 dB, however quiet the speech', () => {
    const a = new AutoLevel(0)
    for (let s = 0; s < 30; s++) {
      feed(a, 40, speech(-60), 0.9)
      feed(a, 10, -100, 0.05)
    }
    expect(a.gainDb).toBeLessThanOrEqual(12)
  })

  it('loud speech after a boost has the boost taken away on its first frame', () => {
    const a = new AutoLevel(12)
    const st = a.analyse(-8, 0.9, -8 + CREST)
    expect(-8 + st.gainDb).toBeLessThanOrEqual(-8)
  })
})
