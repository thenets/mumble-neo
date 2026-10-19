import { describe, expect, it } from 'vitest'
import { FLOOR_DB, LEVEL_MAX_DB, LEVEL_MIN_DB, dbFromRms, dbToFraction, frameDb, fractionToDb } from './gate'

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
