// Wave 1 (agent 7: web audio/**) owns this file.
//
// The transmit gate: decides, per 20 ms capture frame, whether the frame is
// sent. Voice activity (hysteresis + release, ported from the old
// settings/vad.ts), push-to-talk, mute, and a pre-roll of frames from just
// before the gate opened so the first syllable is not clipped. Closing the
// gate makes the encoder send a terminator (twice).
//
// Pure: no DOM, no worker or worklet globals. It must compile under the app,
// worker and worklet tsconfigs.

/** Below this the reading is room tone and not worth acting on at all. */
export const FLOOR_DB = -70

/** The gate closes only this far below the open threshold (hysteresis). */
export const CLOSE_MARGIN_DB = 4

/** At or above this a frame counts as clipping. */
export const CLIP_DB = -3

/** RMS (linear, 0..1) to dBFS, floored at FLOOR_DB. */
export function dbFromRms(rms: number): number {
  if (rms <= 0) return FLOOR_DB
  return Math.max(FLOOR_DB, 20 * Math.log10(rms))
}

/** RMS of a frame, in dBFS. */
export function frameDb(pcm: Float32Array): number {
  let sum = 0
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i]!
    sum += v * v
  }
  return dbFromRms(pcm.length ? Math.sqrt(sum / pcm.length) : 0)
}

/** The level meter's scale: LEVEL_MIN_DB at the left edge, LEVEL_MAX_DB at the right. */
export const LEVEL_MIN_DB = -60
export const LEVEL_MAX_DB = -6

/** Convert dBFS to a 0..1 position on the meter (not clamped). */
export function dbToFraction(db: number): number {
  return (db - LEVEL_MIN_DB) / (LEVEL_MAX_DB - LEVEL_MIN_DB)
}

/** Convert a 0..1 meter position to dBFS. */
export function fractionToDb(fraction: number): number {
  return LEVEL_MIN_DB + fraction * (LEVEL_MAX_DB - LEVEL_MIN_DB)
}

/** What the level meter shows. */
export interface VadState {
  /** Whether the microphone is currently transmitting. */
  open: boolean
  /** Current input level in dBFS. */
  db: number
  /** True when the level is at or above CLIP_DB. */
  clipping: boolean
}

export type GateMode = 'vad' | 'ptt' | 'ptt-mute'

export interface GateOptions {
  mode: GateMode
  thresholdDb: number
  releaseMs: number
  /** Frames kept from before opening (default 2 = 40 ms). */
  preRollFrames: number
}

/** The gate's verdict for one frame. */
export interface GateDecision {
  /** Frames to encode now, oldest first: pre-roll on opening, else the frame itself. */
  send: Float32Array[]
  /** The gate just closed: the encoder sends a terminator. */
  closed: boolean
  open: boolean
}

/**
 * Per-frame transmit gate (stub: Wave 1 implements it).
 *
 * Hysteresis: opening on `db >= threshold` and closing on `db < threshold`
 * chatters, so closing needs the level CLOSE_MARGIN_DB below the threshold.
 * Release: closing the instant speech stops chops words, so the gate stays
 * open releaseMs after the level drops.
 */
export class Gate {
  constructor(private options: GateOptions) {}

  /** Retune without losing state. */
  configure(options: Partial<GateOptions>): void {
    this.options = { ...this.options, ...options }
  }

  /** Push-to-talk key state and mute; both override VAD. */
  setManual(_state: { pttDown?: boolean; muted?: boolean }): void {
    throw new Error('audio/gate: Gate.setManual is not implemented yet (Wave 1)')
  }

  /** Feed one 20 ms frame and its level. */
  push(_pcm: Float32Array, _db: number): GateDecision {
    throw new Error('audio/gate: Gate.push is not implemented yet (Wave 1)')
  }
}
