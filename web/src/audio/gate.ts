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
  /**
   * VAD only opens on frames that also sound like speech (automatic audio),
   * so a keyboard click or a door over the threshold does not open the mic.
   */
  requireVoiced?: boolean
}

/** The gate's verdict for one frame. */
export interface GateDecision {
  /** Frames to encode now, oldest first: pre-roll on opening, else the frame itself. */
  send: Float32Array[]
  /** The gate just closed: the encoder sends a terminator. */
  closed: boolean
  open: boolean
}

/** Duration of one gate frame. */
export const GATE_FRAME_MS = 20

/**
 * Per-frame transmit gate.
 *
 * Hysteresis: opening on `db >= threshold` and closing on `db < threshold`
 * chatters, so closing needs the level CLOSE_MARGIN_DB below the threshold.
 * Release: closing the instant speech stops chops words, so the gate stays
 * open releaseMs after the level drops. Frames in the hysteresis band neither
 * open the gate nor restart the release clock once it is running; a frame at
 * or above the threshold stops it.
 *
 * With requireVoiced, a frame the caller does not call voiced counts as
 * silence, however loud: it neither opens the gate nor holds it open past the
 * release. Release, hysteresis and pre-roll are otherwise the same.
 *
 * Modes: 'vad' as above; 'ptt' transmits while the key is held, with the
 * pre-roll so a word started a hair before the key press is not clipped;
 * 'ptt-mute' is the same without pre-roll (the user asked for nothing from
 * between presses to leak). Mute overrides everything and clears the pre-roll.
 *
 * The gate keeps references to the pre-roll frames, so callers must hand it
 * frames they will not reuse (the capture worklet transfers fresh buffers).
 */
export class Gate {
  private options: GateOptions
  private pttDown = false
  private muted = false
  private isOpen = false
  /** ms the level has been below the close level, or -1 when not counting. */
  private belowMs = -1
  private preRoll: Float32Array[] = []

  constructor(options: GateOptions) {
    this.options = { ...options }
  }

  /** Retune without losing state. */
  configure(options: Partial<GateOptions>): void {
    this.options = { ...this.options, ...options }
    if (this.preRoll.length > this.preRollLimit()) {
      this.preRoll.splice(0, this.preRoll.length - this.preRollLimit())
    }
  }

  /** Push-to-talk key state and mute; both override VAD. */
  setManual(state: { pttDown?: boolean; muted?: boolean }): void {
    if (state.pttDown !== undefined) this.pttDown = state.pttDown
    if (state.muted !== undefined) {
      this.muted = state.muted
      if (this.muted) this.preRoll = []
    }
  }

  get open(): boolean {
    return this.isOpen
  }

  /** Close and forget the pre-roll (e.g. capture restarted); returns whether it was open. */
  reset(): boolean {
    const was = this.isOpen
    this.isOpen = false
    this.belowMs = -1
    this.preRoll = []
    return was
  }

  /** Feed one 20 ms frame, its level and whether it sounds like speech (default true). */
  push(pcm: Float32Array, db: number, voiced = true): GateDecision {
    const want = this.wantOpen(db, voiced)
    if (want) {
      if (this.isOpen) return { send: [pcm], closed: false, open: true }
      this.isOpen = true
      const send = this.preRoll
      send.push(pcm)
      this.preRoll = []
      return { send, closed: false, open: true }
    }
    const closed = this.isOpen
    this.isOpen = false
    this.belowMs = -1
    if (!this.muted) {
      this.preRoll.push(pcm)
      const limit = this.preRollLimit()
      while (this.preRoll.length > limit) this.preRoll.shift()
    }
    return { send: [], closed, open: false }
  }

  private preRollLimit(): number {
    if (this.options.mode === 'ptt-mute') return 0
    return Math.max(0, Math.floor(this.options.preRollFrames))
  }

  private wantOpen(db: number, voiced: boolean): boolean {
    if (this.muted) return false
    const { mode, thresholdDb, releaseMs, requireVoiced } = this.options
    if (mode !== 'vad') return this.pttDown
    // Not speech: as good as silence, so typing cannot hold the gate in its hysteresis band either.
    if (requireVoiced && !voiced) db = -Infinity
    if (db >= thresholdDb) {
      this.belowMs = -1
      return true
    }
    if (!this.isOpen) return false
    if (this.belowMs < 0) {
      if (db >= thresholdDb - CLOSE_MARGIN_DB) return true // hysteresis band
      this.belowMs = 0
    }
    this.belowMs += GATE_FRAME_MS
    if (this.belowMs <= releaseMs) return true
    if (db < thresholdDb - CLOSE_MARGIN_DB) return false
    // Release ran out inside the band: keep going and wait for a clear drop.
    this.belowMs = -1
    return true
  }
}
