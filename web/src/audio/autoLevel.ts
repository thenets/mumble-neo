// Automatic audio: the controller behind the "Automatic audio" setting. Per
// 20 ms capture frame it is told the frame's level (after noise removal,
// before gain), RNNoise's speech probability and the frame's peak, and it
// keeps a noise floor, a speech level, the input gain and the gate threshold.
//
// The rule it is built around: gain is never raised because the input is
// quiet. It goes up only while the user is speaking continuously (SUSTAIN:
// nearly all of the last half second voiced, so murmurs and breaths in a
// pause do not count) and that speech has been measured, for at least a
// second, to be clearly below the target; and never past GAIN_MAX_DB.
// Silence and steady noise hold the gain where it is; clipping cuts it in any
// state, and speech that comes in hot takes any boost away at once (HOT_DB).
//
// Pure: no DOM, no worker or worklet globals, like gate.ts.

import { GATE_FRAME_MS } from './gate'

/** Frames at or above this speech probability may be voiced. */
export const VOICED_P = 0.6
/** Frames below this speech probability feed the noise floor. */
export const NOISE_P = 0.3
/** A voiced frame is at least this far above the noise floor. */
export const VOICED_MARGIN_DB = 6
/** Without RNNoise: a voiced frame is at least this far above the floor... */
export const ENERGY_MARGIN_DB = 10
/** ...and its peak this far above its RMS (a hum's crest is 3 dB). */
export const ENERGY_CREST_DB = 6
/** Without RNNoise, an attempt needs the level to move this much (stddev, dB): steady noise does not. */
export const ENERGY_STDDEV_DB = 2

/** An attempt to speak: ATTEMPT_MIN of the last ATTEMPT_WINDOW frames voiced (~240 ms). */
export const ATTEMPT_WINDOW = 12
export const ATTEMPT_MIN = 8
/** Without RNNoise: ENERGY_MIN of the last ENERGY_WINDOW frames above the margin (~300 ms). */
export const ENERGY_WINDOW = 15
export const ENERGY_MIN = 12
/**
 * Continuous speech: SUSTAIN_MIN of the last SUSTAIN_WINDOW frames voiced
 * (~460 of 500 ms). Only that raises the gain or lowers the speech level.
 */
export const SUSTAIN_WINDOW = 25
export const SUSTAIN_MIN = 23

/** The noise floor follows a quieter room at once and a louder one at this rate. */
export const NOISE_RISE_DB_PER_S = 1
/** The noise floor before anything has been measured; the first quieter frame replaces it. */
export const NOISE_START_DB = -50

/** Speech RMS the gain aims for, dBFS. */
export const TARGET_DB = -20
/** Speech this far from the target is "clearly" low or hot; correcting stops 1 dB short of the target. */
export const TARGET_BAND_DB = 4
export const TARGET_SETTLE_DB = 1
export const GAIN_MIN_DB = -12
export const GAIN_MAX_DB = 12
/** A frame this far over the target after a boost loses the boost (down to 0 dB, not below) at once. */
export const HOT_DB = 6
export const GAIN_UP_DB_PER_S = 3
export const GAIN_DOWN_DB_PER_S = 6
/** Gain is raised only after this much voiced speech has been measured. */
export const MEASURE_MS = 1000
/** Raising never lifts the noise floor above this, after gain. */
export const NOISE_CEILING_DB = -50
/** A peak at or above this after gain is clipping: the gain drops CLIP_CUT_DB at once. */
export const CLIP_PEAK_DB = -1
export const CLIP_CUT_DB = 3
/** Clipping cuts at most once per this long, so one burst does not floor the gain. */
export const CLIP_COOLDOWN_MS = 100

/** The speech level is an EMA with this time constant. */
export const SPEECH_TAU_MS = 1500
/** The peak tracker decays this fast. */
export const PEAK_DECAY_DB_PER_S = 20

/** The gate opens midway between floor and speech, kept GATE_ABOVE_NOISE_DB over the floor and GATE_BELOW_SPEECH_DB under speech. */
export const GATE_ABOVE_NOISE_DB = 8
export const GATE_BELOW_SPEECH_DB = 6
/** Before any speech: this far over the floor, but never above GATE_START_MAX_DB. */
export const GATE_START_MARGIN_DB = 12
export const GATE_START_MAX_DB = -40
/** The threshold stays on the meter's scale unless speech itself is quieter. */
export const GATE_MIN_DB = -60
/**
 * Levels are analysed down to here, well under the meter's FLOOR_DB: after
 * RNNoise a quiet room really is quieter than -70 dBFS, and flooring it there
 * would make the noise ceiling stop the gain at +20 dB for no reason.
 */
export const ANALYSIS_FLOOR_DB = -120
/** Release in automatic mode. */
export const AUTO_RELEASE_MS = 400

export interface AutoLevelState {
  /** Gain applied to this frame, dB. */
  gainDb: number
  /** Gate threshold on the post-gain level, dBFS. */
  thresholdDb: number
  /** Noise floor, after gain, dBFS. */
  noiseDb: number
  /** Speech level after gain, dBFS; null until speech has been heard. */
  speechDb: number | null
  /** This frame sounds like speech. */
  voiced: boolean
  /** The user is trying to speak (most of the last ~240 ms voiced). */
  attempt: boolean
}

const PER_FRAME_S = GATE_FRAME_MS / 1000
const SPEECH_ALPHA = 1 - Math.exp(-GATE_FRAME_MS / SPEECH_TAU_MS)

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/**
 * Feed analyse() one frame at a time; it returns the frame's state. Levels go
 * in before gain and come out after it (thresholdDb, noiseDb, speechDb), since
 * the gate and the meter see the boosted signal.
 */
export class AutoLevel {
  private gain: number
  private noise = NOISE_START_DB
  private speech: number | null = null
  private peak: number = ANALYSIS_FLOOR_DB
  private voicedMs = 0
  private clipCooldownMs = 0
  /** Correcting until the target is reached: +1 raising, -1 lowering, 0 holding. */
  private correcting: -1 | 0 | 1 = 0
  /** Recent frames' voiced flags (RNNoise) or above-margin flags (energy), newest last. */
  private history: boolean[] = []
  /** Recent frame levels (energy mode's variance check). */
  private levels: number[] = []
  /** Recent frames' voiced flags, newest last (continuous speech). */
  private sustain: boolean[] = []
  private last: AutoLevelState

  constructor(startGainDb = 0) {
    this.gain = clamp(startGainDb, GAIN_MIN_DB, GAIN_MAX_DB)
    this.last = this.snapshot(false, false)
  }

  /** Start over for another device, keeping nothing but its learned gain. */
  reset(startGainDb = 0): void {
    this.gain = clamp(startGainDb, GAIN_MIN_DB, GAIN_MAX_DB)
    this.noise = NOISE_START_DB
    this.speech = null
    this.peak = ANALYSIS_FLOOR_DB
    this.voicedMs = 0
    this.clipCooldownMs = 0
    this.correcting = 0
    this.history = []
    this.levels = []
    this.sustain = []
    this.last = this.snapshot(false, false)
  }

  /**
   * One frame. `db` is its RMS level and `peakDb` its peak, both dBFS before
   * gain; `p` is RNNoise's speech probability, or null without RNNoise (an
   * energy detector stands in). `clip` is the capture's own clipping flag.
   */
  analyse(db: number, p: number | null, peakDb: number, clip = false): AutoLevelState {
    const energy = p === null
    const crest = peakDb - db

    // Is this frame speech, and is the user trying to speak?
    let voiced: boolean
    let attempt: boolean
    if (energy) {
      voiced = db >= this.noise + ENERGY_MARGIN_DB && crest >= ENERGY_CREST_DB
      this.push(this.history, db >= this.noise + ENERGY_MARGIN_DB, ENERGY_WINDOW)
      this.push(this.levels, db, ENERGY_WINDOW)
      attempt = count(this.history) >= ENERGY_MIN && stddev(this.levels) >= ENERGY_STDDEV_DB && crest >= ENERGY_CREST_DB
    } else {
      voiced = p >= VOICED_P && db >= this.noise + VOICED_MARGIN_DB
      this.push(this.history, voiced, ATTEMPT_WINDOW)
      attempt = count(this.history) >= ATTEMPT_MIN
    }

    // Noise floor: only from frames that are not speech. Down at once, up slowly.
    // (Without RNNoise a steady fan passes the per-frame test, so only an attempt keeps the floor still.)
    const quiet = energy ? !attempt : p < NOISE_P
    if (quiet) {
      this.noise = db < this.noise ? db : Math.min(db, this.noise + NOISE_RISE_DB_PER_S * PER_FRAME_S)
    }

    // Speech level and peak. A short burst may pull the level up (it is
    // loud: the gain should come down), but only continuous speech pulls it
    // down, so a pause's murmurs never make the voice look quiet.
    this.push(this.sustain, voiced, SUSTAIN_WINDOW)
    const sustained = count(this.sustain) >= SUSTAIN_MIN
    this.peak = Math.max(peakDb, this.peak - PEAK_DECAY_DB_PER_S * PER_FRAME_S)
    if (attempt && voiced) {
      this.voicedMs += GATE_FRAME_MS
      if (sustained || this.speech === null || db > this.speech) this.speech = this.speech === null ? db : this.speech + SPEECH_ALPHA * (db - this.speech)
    }

    // Gain.
    this.clipCooldownMs = Math.max(0, this.clipCooldownMs - GATE_FRAME_MS)
    if (this.gain > 0 && db + this.gain > TARGET_DB + HOT_DB) {
      this.gain = Math.max(0, TARGET_DB + HOT_DB - db)
      this.correcting = 0
    }
    if ((clip || peakDb + this.gain >= CLIP_PEAK_DB) && this.clipCooldownMs === 0) {
      this.gain = Math.max(GAIN_MIN_DB, this.gain - CLIP_CUT_DB)
      this.clipCooldownMs = CLIP_COOLDOWN_MS
      this.correcting = 0
    } else if (attempt && voiced && this.speech !== null) {
      this.steer(this.speech + this.gain, sustained)
    }
    return (this.last = this.snapshot(voiced, attempt))
  }

  /** Move the gain toward the target while speech is measured; holds otherwise. */
  private steer(level: number, sustained: boolean): void {
    if (this.correcting === 1 && !sustained) return
    if (this.correcting === 0) {
      if (level < TARGET_DB - TARGET_BAND_DB && this.voicedMs >= MEASURE_MS && sustained) this.correcting = 1
      else if (level > TARGET_DB + TARGET_BAND_DB) this.correcting = -1
    }
    if (this.correcting === 1) {
      // Never so far that the room would be boosted over NOISE_CEILING_DB.
      const ceiling = Math.min(GAIN_MAX_DB, NOISE_CEILING_DB - this.noise)
      const next = Math.min(ceiling, this.gain + GAIN_UP_DB_PER_S * PER_FRAME_S, TARGET_DB - TARGET_SETTLE_DB - this.speech!)
      if (next > this.gain) this.gain = next
      if (this.gain >= ceiling || this.speech! + this.gain >= TARGET_DB - TARGET_SETTLE_DB - 1e-9) this.correcting = 0
    } else if (this.correcting === -1) {
      this.gain = Math.max(GAIN_MIN_DB, this.gain - GAIN_DOWN_DB_PER_S * PER_FRAME_S, TARGET_DB + TARGET_SETTLE_DB - this.speech!)
      if (this.gain === GAIN_MIN_DB || this.speech! + this.gain <= TARGET_DB + TARGET_SETTLE_DB + 1e-9) this.correcting = 0
    }
  }

  private push(list: (boolean | number)[], v: boolean | number, max: number): void {
    list.push(v)
    if (list.length > max) list.shift()
  }

  private snapshot(voiced: boolean, attempt: boolean): AutoLevelState {
    const g = this.gain
    const noise = this.noise + g
    const speech = this.speech === null ? null : this.speech + g
    let threshold: number
    if (speech === null) {
      threshold = clamp(noise + GATE_START_MARGIN_DB, GATE_MIN_DB, GATE_START_MAX_DB)
    } else {
      // Speech has to get through, so the cap under speech wins over the margin over the floor.
      const mid = (noise + speech) / 2
      threshold = Math.min(speech - GATE_BELOW_SPEECH_DB, Math.max(noise + GATE_ABOVE_NOISE_DB, mid, GATE_MIN_DB))
    }
    return { gainDb: g, thresholdDb: threshold, noiseDb: noise, speechDb: speech, voiced, attempt }
  }

  /** The last frame's state (the initial one before any frame). */
  state(): AutoLevelState {
    return this.last
  }

  /** The gain now, dB (what a device remembers). */
  get gainDb(): number {
    return this.gain
  }
}

function count(flags: boolean[]): number {
  let n = 0
  for (const f of flags) if (f) n++
  return n
}

function stddev(xs: number[]): number {
  if (xs.length < 2) return 0
  let sum = 0
  for (const x of xs) sum += x
  const mean = sum / xs.length
  let v = 0
  for (const x of xs) v += (x - mean) * (x - mean)
  return Math.sqrt(v / xs.length)
}

/** RMS of a frame in dBFS, floored at ANALYSIS_FLOOR_DB (not the meter's FLOOR_DB): what analyse() takes. */
export function analysisDb(pcm: Float32Array): number {
  let sum = 0
  for (let i = 0; i < pcm.length; i++) sum += pcm[i]! * pcm[i]!
  const rms = pcm.length ? Math.sqrt(sum / pcm.length) : 0
  return rms <= 0 ? ANALYSIS_FLOOR_DB : Math.max(ANALYSIS_FLOOR_DB, 20 * Math.log10(rms))
}

/** Peak of a frame in dBFS, floored at ANALYSIS_FLOOR_DB. */
export function framePeakDb(pcm: Float32Array): number {
  let peak = 0
  for (let i = 0; i < pcm.length; i++) {
    const v = Math.abs(pcm[i]!)
    if (v > peak) peak = v
  }
  return peak <= 0 ? ANALYSIS_FLOOR_DB : Math.max(ANALYSIS_FLOOR_DB, 20 * Math.log10(peak))
}

/** Where the soft limiter starts bending, and the ceiling it approaches (−1 dBFS). */
export const LIMIT_KNEE = 0.7
export const LIMIT_CEILING = 10 ** (CLIP_PEAK_DB / 20)

/**
 * Apply gain in place, ramping from `fromDb` to `gainDb` across the frame so a
 * step does not click, then a soft-knee limiter: samples under LIMIT_KNEE are
 * untouched, louder ones bend smoothly toward LIMIT_CEILING and never reach it.
 */
export function applyGain(pcm: Float32Array, gainDb: number, fromDb = gainDb): void {
  if (gainDb === 0 && fromDb === 0) return
  const g1 = 10 ** (gainDb / 20)
  const g0 = 10 ** (fromDb / 20)
  const n = pcm.length
  const span = LIMIT_CEILING - LIMIT_KNEE
  for (let i = 0; i < n; i++) {
    const g = g0 + ((g1 - g0) * (i + 1)) / n
    const y = pcm[i]! * g
    const a = Math.abs(y)
    pcm[i] = a <= LIMIT_KNEE ? y : Math.sign(y) * (LIMIT_KNEE + span * Math.tanh((a - LIMIT_KNEE) / span))
  }
}
