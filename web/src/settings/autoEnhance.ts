// Auto-enhance: the two switches the Vista UI shows (the footer's
// "Auto-enhance" menu, the Settings page's "Auto-enhance input" and
// "Auto-enhance output"). They are not new stored settings but names for the
// two automatic modes the engine already has, so settings from any earlier
// version keep their meaning and nothing migrates:
//
//   input  = `audioAuto`  (automatic audio: RNNoise, the engine's own gain,
//            open threshold and release from the live mic, echo cancellation
//            on, the browser's gain control off; state/bind.ts captureFromSettings,
//            gateFromSettings, audio/devices.ts microphoneOptions)
//   output = `outputAuto` (automatic playback: RNNoise and loudness levelling
//            per voice, audio/outputAuto.ts, plus the default jitter buffer:
//            playoutFromSettings below; off, `outputDenoise` and
//            `outputLevel` choose each half)
//
// While a side is on, its manual controls (INPUT_MANUAL_KEYS,
// OUTPUT_MANUAL_KEYS) have no effect and the UI hides them; their values are
// kept for when it is switched off. Pure: unit-tested in autoEnhance.test.ts.

import { DEFAULT_SETTINGS, type Settings } from './schema'

export type AutoEnhanceSide = 'input' | 'output'

export interface AutoEnhance {
  input: boolean
  output: boolean
}

/** The setting behind each side. */
export const AUTO_ENHANCE_KEY = { input: 'audioAuto', output: 'outputAuto' } as const satisfies Record<AutoEnhanceSide, keyof Settings>

/**
 * The input settings automatic audio overrides: the Settings page shows them
 * (in "Advanced input settings") only while auto-enhance input is off. The
 * device and the push-to-talk key are not among them; they always apply.
 */
export const INPUT_MANUAL_KEYS = [
  'inputGainDb',
  'noiseSuppression',
  'echoCancellation',
  'autoGain',
  'openThresholdDb',
  'releaseAfterMs',
] as const satisfies readonly (keyof Settings)[]

/**
 * The output settings automatic playback overrides. The output device and
 * positional audio are not among them; they always apply.
 */
export const OUTPUT_MANUAL_KEYS = ['outputDenoise', 'outputLevel', 'jitterMinMs', 'jitterMaxMs'] as const satisfies readonly (keyof Settings)[]

export function autoEnhanceOf(s: Pick<Settings, 'audioAuto' | 'outputAuto'>): AutoEnhance {
  return { input: s.audioAuto, output: s.outputAuto }
}

/** The settings patch that turns one side on or off. */
export function autoEnhancePatch(side: AutoEnhanceSide, on: boolean): Partial<Settings> {
  return { [AUTO_ENHANCE_KEY[side]]: on }
}

/**
 * The engine's setPlayout argument: auto-enhance output removes noise, levels
 * and buffers with the default jitter range; off, each of those is the
 * person's own choice.
 */
export function playoutFromSettings(
  s: Pick<Settings, 'outputAuto' | 'outputDenoise' | 'outputLevel' | 'jitterMinMs' | 'jitterMaxMs'>,
): { minMs: number; maxMs: number; denoise: boolean; level: boolean } {
  return s.outputAuto
    ? { minMs: DEFAULT_SETTINGS.jitterMinMs, maxMs: DEFAULT_SETTINGS.jitterMaxMs, denoise: true, level: true }
    : { minMs: s.jitterMinMs, maxMs: s.jitterMaxMs, denoise: s.outputDenoise, level: s.outputLevel }
}
