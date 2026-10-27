// Automatic playback: the processing behind the "Automatic playback" setting,
// one SpeakerCleaner per remote voice, in the engine worker between the Opus
// decoder and the speaker's playback worklet (speakers.ts VoiceProcessor).
//
//   decoded 20 ms frame -> RNNoise (this speaker's own state) -> PlaybackLevel gain + limiter
//
// RNNoise removes whatever noise the sender let through (they may run no
// noise removal at all) and gives the speech probability the leveler needs.
// PlaybackLevel then brings each person's speech to the same loudness, so a
// quiet mic and a hot one play at about the same volume. It follows the same
// rule as the capture side (autoLevel.ts): the gain moves only on speech,
// never because someone is quiet or silent; it is raised only on continuous
// speech (murmurs and breaths in a pause do not count), never past
// OUT_GAIN_MAX_DB nor so far that their residual noise would come up over
// NOISE_CEILING_DB, and speech that comes in hot loses any boost at once.
//
// Uses only globals common to the DOM and WebWorker libs.

import { ANALYSIS_FLOOR_DB, analysisDb, applyGain, HOT_DB, NOISE_CEILING_DB, NOISE_P, SUSTAIN_MIN, SUSTAIN_WINDOW, VOICED_P } from './autoLevel'
import { Denoiser } from './denoise'
import { GATE_FRAME_MS } from './gate'

/** Speech RMS every voice is brought to, dBFS (the capture side's TARGET_DB). */
export const OUT_TARGET_DB = -20
export const OUT_GAIN_MIN_DB = -12
export const OUT_GAIN_MAX_DB = 12
export const OUT_GAIN_UP_DB_PER_S = 8
export const OUT_GAIN_DOWN_DB_PER_S = 12
/** The gain starts correcting once it is this far from where it should be, and then goes all the way. */
export const OUT_SETTLE_DB = 1
/** Gain starts moving once this much speech has been measured. */
export const OUT_MEASURE_MS = 500
/** The speech level: a plain mean over the first OUT_MEASURE_MS, then an EMA with this time constant. */
export const OUT_SPEECH_TAU_MS = 1500
/** Without a speech probability: voiced is this far above the noise floor... */
export const OUT_ENERGY_MARGIN_DB = 10
/** ...and above this absolute level. */
export const OUT_ENERGY_MIN_DB = -60
/** The noise floor follows a quieter frame at once and a louder one at this rate. */
export const OUT_NOISE_RISE_DB_PER_S = 1
/** Before any noise frame is seen, the floor is taken to be this low (no constraint on the gain). */
export const OUT_NOISE_START_DB = -90

const PER_FRAME_S = GATE_FRAME_MS / 1000
const MEASURE_FRAMES = OUT_MEASURE_MS / GATE_FRAME_MS
const SPEECH_ALPHA = 1 - Math.exp(-GATE_FRAME_MS / OUT_SPEECH_TAU_MS)

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/**
 * One speaker's loudness normaliser. analyse() takes a frame's level and
 * speech probability (null without RNNoise: an energy rule decides) and
 * returns the gain to apply to it, dB. Pure.
 */
export class PlaybackLevel {
  private gain = 0
  private noise = OUT_NOISE_START_DB
  private speech: number | null = null
  private voicedFrames = 0
  private correcting = false
  /** Recent frames' voiced flags, newest last (continuous speech: SUSTAIN_MIN of SUSTAIN_WINDOW). */
  private recent: boolean[] = []

  get gainDb(): number {
    return this.gain
  }

  /** Speech level before gain, dBFS; null until speech has been heard. */
  get speechDb(): number | null {
    return this.speech
  }

  analyse(db: number, p: number | null): number {
    const voiced = p === null ? db >= OUT_ENERGY_MIN_DB && db >= this.noise + OUT_ENERGY_MARGIN_DB : p >= VOICED_P
    const noisy = p === null ? !voiced : p < NOISE_P
    if (noisy && db > ANALYSIS_FLOOR_DB) {
      this.noise = db < this.noise || this.noise === OUT_NOISE_START_DB ? db : this.noise + OUT_NOISE_RISE_DB_PER_S * PER_FRAME_S
    }
    this.recent.push(voiced)
    if (this.recent.length > SUSTAIN_WINDOW) this.recent.shift()
    // Speech that comes in hot after a boost loses the boost at once.
    if (this.gain > 0 && db + this.gain > OUT_TARGET_DB + HOT_DB) {
      this.gain = Math.max(0, OUT_TARGET_DB + HOT_DB - db)
      this.correcting = false
    }
    if (!voiced) return this.gain
    // Only continuous speech is measured: a pause's murmurs and breaths would
    // make the voice look quiet. A louder burst still counts (it lowers).
    const sustained = this.recent.filter(Boolean).length >= SUSTAIN_MIN
    if (!sustained && (this.speech === null || db <= this.speech)) return this.gain

    this.voicedFrames++
    if (this.speech === null) this.speech = db
    else if (this.voicedFrames <= MEASURE_FRAMES) this.speech += (db - this.speech) / this.voicedFrames
    else this.speech += (db - this.speech) * SPEECH_ALPHA
    if (this.voicedFrames < MEASURE_FRAMES) return this.gain

    const ceiling = Math.max(OUT_GAIN_MIN_DB, NOISE_CEILING_DB - this.noise)
    const want = clamp(OUT_TARGET_DB - this.speech, OUT_GAIN_MIN_DB, Math.min(OUT_GAIN_MAX_DB, ceiling))
    const d = want - this.gain
    if (d > 0 && !sustained) return this.gain
    if (Math.abs(d) > OUT_SETTLE_DB) this.correcting = true
    if (this.correcting) {
      this.gain = d > 0 ? Math.min(want, this.gain + OUT_GAIN_UP_DB_PER_S * PER_FRAME_S) : Math.max(want, this.gain - OUT_GAIN_DOWN_DB_PER_S * PER_FRAME_S)
      if (this.gain === want) this.correcting = false
    }
    return this.gain
  }
}

/** The parts of a noise remover SpeakerCleaner uses (Denoiser, or a test double). */
export interface FrameDenoiser {
  process(pcm: Float32Array): number
  destroy(): void
}

export interface SpeakerCleanerOptions {
  /** Remove noise with RNNoise (default on). */
  denoise?: boolean
  /** Bring the voice to OUT_TARGET_DB (default on). */
  level?: boolean
  /** Loads the noise remover (default: RNNoise). */
  load?: () => Promise<FrameDenoiser>
}

/**
 * Noise removal and loudness normalisation for one remote voice
 * (speakers.ts VoiceProcessor), each of which can be switched off. RNNoise
 * loads in the background; until it has, or where it cannot, frames are only
 * levelled, by the energy rule.
 */
export class SpeakerCleaner {
  readonly level = new PlaybackLevel()
  private readonly levels: boolean
  private denoiser: FrameDenoiser | null = null
  private destroyed = false

  constructor({ denoise = true, level = true, load = () => Denoiser.load() }: SpeakerCleanerOptions = {}) {
    this.levels = level
    if (!denoise) return
    load().then(
      (d) => {
        if (this.destroyed) d.destroy()
        else this.denoiser = d
      },
      () => {},
    )
  }

  /** Clean one decoded mono frame in place. */
  process(pcm: Float32Array): void {
    if (this.destroyed) return
    const p = this.denoiser ? this.denoiser.process(pcm) : null
    if (!this.levels) return
    const from = this.level.gainDb
    const gain = this.level.analyse(analysisDb(pcm), p)
    applyGain(pcm, gain, from)
  }

  /** The gain applied to the last frame, dB; undefined while levelling is off. */
  get gainDb(): number | undefined {
    return this.levels ? this.level.gainDb : undefined
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.denoiser?.destroy()
    this.denoiser = null
  }
}
