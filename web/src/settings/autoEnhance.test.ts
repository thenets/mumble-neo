import { describe, expect, it } from 'vitest'
import {
  AUTO_ENHANCE_KEY,
  autoEnhanceOf,
  autoEnhancePatch,
  INPUT_MANUAL_KEYS,
  OUTPUT_MANUAL_KEYS,
  playoutFromSettings,
} from './autoEnhance'
import { coerce, DEFAULT_SETTINGS, migrate, SCHEMA_VERSION } from './schema'

describe('auto-enhance', () => {
  it('is the two automatic modes the settings already have', () => {
    expect(AUTO_ENHANCE_KEY).toEqual({ input: 'audioAuto', output: 'outputAuto' })
    expect(autoEnhanceOf(DEFAULT_SETTINGS)).toEqual({ input: true, output: false })
    expect(autoEnhanceOf({ ...DEFAULT_SETTINGS, audioAuto: false, outputAuto: true })).toEqual({ input: false, output: true })
    expect(autoEnhanceOf({ ...DEFAULT_SETTINGS, outputAuto: false })).toEqual({ input: true, output: false })
  })

  it('patches only the side it names', () => {
    expect(autoEnhancePatch('input', false)).toEqual({ audioAuto: false })
    expect(autoEnhancePatch('output', true)).toEqual({ outputAuto: true })
  })

  it('stored settings of every version keep their meaning', () => {
    expect(SCHEMA_VERSION).toBe(12)
    // v7 had automatic audio but not automatic playback: playback starts at its default, off.
    const v7 = { ...DEFAULT_SETTINGS, audioAuto: false } as Record<string, unknown>
    delete v7.outputAuto
    expect(autoEnhanceOf(migrate(7, v7))).toEqual({ input: false, output: false })
    // v5 had neither: input starts on, output off.
    const v5 = { ...DEFAULT_SETTINGS } as Record<string, unknown>
    delete v5.audioAuto
    delete v5.outputAuto
    expect(autoEnhanceOf(migrate(5, v5))).toEqual({ input: true, output: false })
    // v8..v10 stored a value: it is kept.
    expect(autoEnhanceOf(migrate(10, { ...DEFAULT_SETTINGS, outputAuto: true }))).toEqual({ input: true, output: true })
    expect(autoEnhanceOf(coerce({ audioAuto: 'yes', outputAuto: 0 }))).toEqual({ input: true, output: false })
  })

  it('lists the manual controls each side overrides, never the devices or the push-to-talk key', () => {
    for (const k of ['inputDeviceId', 'outputDeviceId', 'pttKey', 'micMode', 'positionalAudio'] as const) {
      expect(INPUT_MANUAL_KEYS as readonly string[]).not.toContain(k)
      expect(OUTPUT_MANUAL_KEYS as readonly string[]).not.toContain(k)
    }
    for (const k of [...INPUT_MANUAL_KEYS, ...OUTPUT_MANUAL_KEYS]) expect(DEFAULT_SETTINGS).toHaveProperty(k)
  })

  it('automatic output removes noise, levels and buffers with the defaults; off, each is the stored choice', () => {
    const tuned = { ...DEFAULT_SETTINGS, jitterMinMs: 120, jitterMaxMs: 800, outputDenoise: false, outputLevel: false }
    expect(playoutFromSettings({ ...tuned, outputAuto: true })).toEqual({
      minMs: DEFAULT_SETTINGS.jitterMinMs,
      maxMs: DEFAULT_SETTINGS.jitterMaxMs,
      denoise: true,
      level: true,
    })
    expect(playoutFromSettings({ ...tuned, outputAuto: false })).toEqual({ minMs: 120, maxMs: 800, denoise: false, level: false })
    expect(playoutFromSettings({ ...tuned, outputAuto: false, outputLevel: true })).toMatchObject({ denoise: false, level: true })
  })

  it("lists noise removal and levelling among the output side's manual controls", () => {
    expect(OUTPUT_MANUAL_KEYS).toEqual(['outputDenoise', 'outputLevel', 'jitterMinMs', 'jitterMaxMs'])
  })
})
