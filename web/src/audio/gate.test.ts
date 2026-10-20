import { describe, expect, it } from 'vitest'
import {
  CLOSE_MARGIN_DB,
  FLOOR_DB,
  Gate,
  LEVEL_MAX_DB,
  LEVEL_MIN_DB,
  dbFromRms,
  dbToFraction,
  frameDb,
  fractionToDb,
  type GateOptions,
} from './gate'

describe('gate helpers', () => {
  it('converts RMS to dBFS with a floor', () => {
    expect(dbFromRms(1)).toBe(0)
    expect(dbFromRms(0.1)).toBeCloseTo(-20)
    expect(dbFromRms(0)).toBe(FLOOR_DB)
    expect(dbFromRms(1e-9)).toBe(FLOOR_DB)
  })

  it('maps the meter scale both ways', () => {
    expect(dbToFraction(LEVEL_MIN_DB)).toBe(0)
    expect(dbToFraction(LEVEL_MAX_DB)).toBe(1)
    expect(fractionToDb(0.5)).toBeCloseTo((LEVEL_MIN_DB + LEVEL_MAX_DB) / 2)
    expect(fractionToDb(dbToFraction(-33))).toBeCloseTo(-33)
  })

  it('measures a frame', () => {
    expect(frameDb(new Float32Array(960).fill(0.5))).toBeCloseTo(-6.02, 1)
    expect(frameDb(new Float32Array(0))).toBe(FLOOR_DB)
  })
})

const frame = (tag = 0) => new Float32Array(960).fill(tag)
const vad = (o: Partial<GateOptions> = {}) =>
  new Gate({ mode: 'vad', thresholdDb: -40, releaseMs: 100, preRollFrames: 2, ...o })

describe('Gate (vad)', () => {
  it('requireVoiced: loud frames that are not speech neither open the gate nor hold it open', () => {
    const g = vad({ requireVoiced: true, releaseMs: 60 })
    for (let i = 0; i < 10; i++) expect(g.push(frame(), -10, false).open).toBe(false)
    expect(g.push(frame(), -30, true).open).toBe(true)
    // Typing right after: inside the threshold, but not voiced, so the release runs out (60 ms = 3 frames).
    for (let i = 0; i < 3; i++) expect(g.push(frame(), -20, false).open).toBe(true)
    expect(g.push(frame(), -20, false).closed).toBe(true)
    // Without the option, voicing is ignored.
    expect(vad().push(frame(), -10, false).open).toBe(true)
  })

  it('opens at the threshold and flushes the pre-roll oldest first', () => {
    const g = vad()
    const f = [1, 2, 3, 4, 5].map(frame)
    expect(g.push(f[0]!, -60).send).toEqual([])
    expect(g.push(f[1]!, -60).send).toEqual([])
    expect(g.push(f[2]!, -60).send).toEqual([])
    const d = g.push(f[3]!, -40)
    expect(d.open).toBe(true)
    expect(d.closed).toBe(false)
    expect(d.send).toHaveLength(3)
    expect(d.send[0]).toBe(f[1])
    expect(d.send[1]).toBe(f[2])
    expect(d.send[2]).toBe(f[3])
    const s = g.push(f[4]!, -30).send
    expect(s).toHaveLength(1)
    expect(s[0]).toBe(f[4])
  })

  it('holds through the hysteresis band and closes after the release', () => {
    const g = vad({ releaseMs: 100 })
    g.push(frame(), -30)
    for (let i = 0; i < 20; i++) expect(g.push(frame(), -40 - CLOSE_MARGIN_DB + 1).open).toBe(true)
    // Below the band: 100 ms = 5 frames of release, closing on the 6th.
    for (let i = 0; i < 5; i++) {
      const d = g.push(frame(), -60)
      expect(d.open).toBe(true)
      expect(d.send).toHaveLength(1)
    }
    const d = g.push(frame(), -60)
    expect(d.open).toBe(false)
    expect(d.closed).toBe(true)
    expect(d.send).toEqual([])
    expect(g.push(frame(), -60).closed).toBe(false) // one close edge only
  })

  it('a loud frame restarts the release clock', () => {
    const g = vad({ releaseMs: 60 })
    g.push(frame(), -30)
    g.push(frame(), -60)
    g.push(frame(), -60)
    g.push(frame(), -30)
    for (let i = 0; i < 3; i++) expect(g.push(frame(), -60).open).toBe(true)
    expect(g.push(frame(), -60).closed).toBe(true)
  })

  it('releaseMs 0 closes on the first quiet frame', () => {
    const g = vad({ releaseMs: 0 })
    g.push(frame(), -30)
    expect(g.push(frame(), -60).closed).toBe(true)
  })

  it('does not open in the hysteresis band', () => {
    const g = vad()
    expect(g.push(frame(), -42).open).toBe(false)
  })

  it('mute overrides and clears the pre-roll', () => {
    const g = vad()
    g.push(frame(), -60)
    g.push(frame(), -30)
    g.setManual({ muted: true })
    const d = g.push(frame(), -20)
    expect(d.closed).toBe(true)
    expect(d.open).toBe(false)
    g.push(frame(), -20)
    g.setManual({ muted: false })
    const f = frame(9)
    const o = g.push(f, -20)
    expect(o.send).toHaveLength(1) // nothing captured while muted leaks out
    expect(o.send[0]).toBe(f)
  })

  it('configure retunes without losing state', () => {
    const g = vad()
    g.push(frame(), -30)
    g.configure({ thresholdDb: -20 })
    expect(g.open).toBe(true)
    expect(g.push(frame(), -22).open).toBe(true) // inside the new band
  })
})

describe('Gate (push to talk)', () => {
  it('ptt transmits while held, with pre-roll', () => {
    const g = new Gate({ mode: 'ptt', thresholdDb: -40, releaseMs: 300, preRollFrames: 2 })
    g.push(frame(1), -10)
    g.push(frame(2), -10)
    expect(g.open).toBe(false)
    g.setManual({ pttDown: true })
    expect(g.push(frame(3), -80).send).toHaveLength(3)
    g.setManual({ pttDown: false })
    expect(g.push(frame(), -10).closed).toBe(true)
  })

  it('ptt-mute sends no pre-roll', () => {
    const g = new Gate({ mode: 'ptt-mute', thresholdDb: -40, releaseMs: 300, preRollFrames: 2 })
    g.push(frame(1), -10)
    g.push(frame(2), -10)
    g.setManual({ pttDown: true })
    expect(g.push(frame(3), -10).send).toHaveLength(1)
  })

  it('switching from vad to ptt closes an open gate', () => {
    const g = vad()
    g.push(frame(), -30)
    g.configure({ mode: 'ptt' })
    expect(g.push(frame(), -30).closed).toBe(true)
  })
})
