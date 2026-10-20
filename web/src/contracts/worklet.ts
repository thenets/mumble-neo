// Messages between AudioWorklet processors and the engine worker. The main
// thread creates the worklet nodes and hands each node's MessagePort to the
// worker (Engine.attachCapturePort / attachSpeakerPort); after that the
// worklets and the worker talk directly. PCM moves as transferred
// Float32Arrays: no SharedArrayBuffer, no COOP/COEP.
//
// This file must compile under the app, worker and worklet tsconfigs, so it
// uses no DOM or worker globals.

/** registerProcessor names. */
export const CAPTURE_PROCESSOR = 'neo-capture'
export const PLAYBACK_PROCESSOR = 'neo-playback'

/** 20 ms at 48 kHz: the capture frame and the Opus frame. */
export const FRAME_SAMPLES = 960
export const SAMPLE_RATE = 48000

/** processorOptions for new AudioWorkletNode(ctx, CAPTURE_PROCESSOR, ...). */
export interface CaptureProcessorOptions {
  /** Samples per emitted frame at 48 kHz (default FRAME_SAMPLES). */
  frameSamples?: number
  /**
   * 1 (default, the microphone: inputs are downmixed) or 2 (screen share
   * audio): frames are then interleaved L/R, 2 * frameSamples long.
   */
  channels?: 1 | 2
}

/** processorOptions for new AudioWorkletNode(ctx, PLAYBACK_PROCESSOR, ...). */
export interface PlaybackProcessorOptions {
  session: number
  name: string
  /** This node plays session's screen share audio, not their voice. */
  share?: boolean
  /**
   * 1 (default, voice) or 2: the node's output is stereo and 'pcm' frames are
   * interleaved L/R (a mono frame plays on both sides). Share audio nodes are
   * always 2, whatever the share's audio_channels.
   */
  channels?: 1 | 2
}

/** Capture worklet -> worker: one 48 kHz frame (resampled from the context rate if needed). */
export type CaptureOut = {
  t: 'frame'
  /** FRAME_SAMPLES samples per channel (interleaved when stereo), transferred. */
  pcm: Float32Array
  /** Frame RMS level, dBFS. */
  db: number
  /** Any sample at or above full scale. */
  clip: boolean
}

/**
 * Worker -> capture worklet. 'dispose' ends the processor for good (process()
 * returns false so the browser can collect it); sent when the port is
 * replaced or the engine shuts down.
 */
export type CaptureIn = { t: 'start' } | { t: 'stop' } | { t: 'dispose' }

/** Worker -> playback worklet. */
export type PlaybackIn =
  /**
   * Decoded audio for sequence `seq` (10 ms units, u16 serial): FRAME_SAMPLES
   * samples, or 2 * FRAME_SAMPLES interleaved L/R for a stereo node.
   */
  | { t: 'pcm'; seq: number; pcm: Float32Array }
  /** Frame `seq` is lost: conceal it. */
  | { t: 'lost'; seq: number }
  /** End of talk spurt (terminator). */
  | { t: 'end' }
  /** Drop all buffered audio (deafen, reconnect, local mute). */
  | { t: 'reset' }
  /** Jitter buffer bounds. */
  | { t: 'config'; minMs: number; maxMs: number }
  /** The speaker is gone: end the processor (process() returns false). */
  | { t: 'dispose' }

/** Playback worklet -> worker, a few times per second. */
export type PlaybackOut = {
  t: 'stats'
  bufferedMs: number
  targetMs: number
  underruns: number
  concealedMs: number
  /** e.g. 'idle' | 'buffering' | 'playing' | 'draining'. */
  state: string
  /** Inter-arrival jitter estimate. */
  jitterMs: number
  late: number
  dropped: number
  framesPlayed: number
  /** Current drift-resampler adjustment (1 = none). */
  adjust: number
}
