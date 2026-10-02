import { useEffect, useRef, useState } from 'react'

/** A gate's open/closed state plus the level that drives it. */
export interface VadState {
  /** Whether the microphone is currently transmitting. */
  open: boolean
  /** Current input level in dBFS. */
  db: number
  /** True when the level is at or above the clipping threshold. */
  clipping: boolean
}

/**
 * Voice-activity gate over the captured microphone.
 *
 * The app was push-to-talk only, so this is the first continuously-sampled
 * control in the audio path and it is deliberately small: an AnalyserNode on the
 * local track, an RMS reading converted to dBFS, and a timer for the hangback.
 *
 * Two details matter more than the arithmetic:
 *
 * Hysteresis. Opening on `db >= threshold` and closing on `db < threshold`
 * chatters — a single sample either side of the line flips the gate dozens of
 * times a second and the transmitter does a burst of state messages per flip.
 * Closing therefore requires the level to fall a fixed margin below the
 * threshold, not merely to be under it.
 *
 * Hangback. Closing the instant speech stops chops people off mid-sentence.
 * `releaseAfterMs` is the time below threshold before the gate actually shuts.
 */

const CLOSE_MARGIN_DB = 4
/** Below this the reading is room tone and not worth acting on at all. */
const FLOOR_DB = -70

export function dbFromRms(rms: number): number {
  if (rms <= 0) return FLOOR_DB
  return Math.max(FLOOR_DB, 20 * Math.log10(rms))
}

/** Convert a 0..1 linear position on the meter's scale to dBFS, and back. */
export const LEVEL_MIN_DB = -60
export const LEVEL_MAX_DB = -6

export function dbToFraction(db: number): number {
  return (db - LEVEL_MIN_DB) / (LEVEL_MAX_DB - LEVEL_MIN_DB)
}

export function fractionToDb(fraction: number): number {
  return LEVEL_MIN_DB + fraction * (LEVEL_MAX_DB - LEVEL_MIN_DB)
}

export interface VadOptions {
  stream: MediaStream | null
  enabled: boolean
  openThresholdDb: number
  releaseAfterMs: number
  /** Called when the gate opens or closes. Not called on the first sample. */
  onChange: (open: boolean) => void
}

export interface VadControl {
  /** Subscribe to the gate. The callback runs in a rAF, not in a timer. */
  subscribe: (fn: (state: VadState) => void) => () => void
  /**
   * Force the gate shut, e.g. while muted or during a PTT press. Tears the
   * analyser down, so the caller wants a fresh createVad or useVad to resume.
   */
  close: () => void
  /** Retune threshold and hangback without tearing down the analyser. */
  retune: (next: { openThresholdDb?: number; releaseAfterMs?: number }) => void
}

export function createVad(options: VadOptions): VadControl {
  const listeners = new Set<(state: VadState) => void>()
  // Read at sample time, so retuning the gate must not tear down the analyser.
  // Rebuilding it on every settings keystroke would restart the AudioContext
  // and briefly mute the meter while the user drags the threshold.
  const live = { openThresholdDb: options.openThresholdDb, releaseAfterMs: options.releaseAfterMs }
  let open = false
  let closing = false
  let db = FLOOR_DB
  let frame = 0
  let releaseTimer = 0
  let lastAt = 0

  let context: AudioContext | null = null
  let analyser: AnalyserNode | null = null
  let source: MediaStreamAudioSourceNode | null = null
  let buffer: Float32Array<ArrayBuffer> | null = null
  let monitor: MediaStreamTrack | null = null

  const emit = () => {
    for (const fn of listeners) fn({ open, db, clipping: db >= -3 })
  }

  const openGate = () => {
    closing = false
    window.clearTimeout(releaseTimer)
    if (open) return
    open = true
    options.onChange(true)
    emit()
  }

  const closeGate = () => {
    closing = false
    window.clearTimeout(releaseTimer)
    if (!open) return
    open = false
    options.onChange(false)
    emit()
  }

  const sample = (now: number) => {
    if (!analyser || !buffer) return
    analyser.getFloatTimeDomainData(buffer)

    let sum = 0
    for (let i = 0; i < buffer.length; i++) {
      const v = buffer[i]!
      sum += v * v
    }
    const rms = Math.sqrt(sum / buffer.length)
    const next = dbFromRms(rms)

    // Smooth a little. A raw RMS on speech is jumpy enough that the meter
    // flickers and, worse, the gate sees phantom transients.
    db = lastAt === 0 ? next : next * 0.7 + db * 0.3
    lastAt = now

    const dt = live.releaseAfterMs
    const threshold = live.openThresholdDb
    if (db >= threshold) {
      openGate()
    } else if (open && !closing && db < threshold - CLOSE_MARGIN_DB) {
      // Start the hangback clock. Any sample back above the threshold cancels it.
      closing = true
      releaseTimer = window.setTimeout(() => {
        closing = false
        if (db < live.openThresholdDb - CLOSE_MARGIN_DB) closeGate()
        else openGate()
      }, dt)
    } else if (open && db >= threshold) {
      closing = false
      window.clearTimeout(releaseTimer)
    }

    emit()
  }

  const loop = (now: number) => {
    frame = requestAnimationFrame(loop)
    sample(now)
  }

  // Starting the analyser is implicit in construction and tearing it down is
  // implicit in close(). An explicit lifecycle would only add a way to get the
  // two out of step.
  {
    const stream = options.stream
    if (stream) {
      context = new AudioContext()
      analyser = context.createAnalyser()
      // A short window: long enough to average out a single sample's noise,
      // short enough that the gate reacts inside a syllable.
      analyser.fftSize = 1024
      analyser.smoothingTimeConstant = 0.5
      buffer = new Float32Array(analyser.fftSize)
      // Observed through a clone rather than through the track that is transmitted.
      //
      // A disabled track produces silence, and this gate's whole job is to disable
      // that track when the user stops talking. Tapping the track itself therefore
      // starves the gate's own input: the moment the gate closes, the level reads
      // the floor forever, so it can never see the next word and never opens again.
      // The user is muted for the rest of the session and RTP keeps flowing,
      // carrying silence, which is exactly the shape of "nobody can hear me".
      //
      // A clone shares the capture -- same device, same echo cancellation, noise
      // suppression and gain control, no second getUserMedia and no second stream
      // for the encoder -- but its enabled flag is its own. The gate watches the
      // clone, which stays enabled, and closes the original.
      const captured = stream.getAudioTracks()[0]
      if (captured) {
        monitor = captured.clone()
        monitor.enabled = true
        source = context.createMediaStreamSource(new MediaStream([monitor]))
      } else {
        source = context.createMediaStreamSource(stream)
      }
      source.connect(analyser)
      // Deliberately not connected to the destination. The analyser only needs
      // to observe; routing it out would double the user's own voice back at them.
      frame = requestAnimationFrame(loop)
    }
  }

  const teardown = () => {
    cancelAnimationFrame(frame)
    frame = 0
    window.clearTimeout(releaseTimer)
    releaseTimer = 0
    source?.disconnect()
    source = null
    // The clone holds a second reference to the capture. Left alone it would keep
    // the device open after the session is gone.
    monitor?.stop()
    monitor = null
    analyser = null
    buffer = null
    void context?.close()
    context = null
    lastAt = 0
  }

  return {
    subscribe(fn) {
      listeners.add(fn)
      fn({ open, db, clipping: db >= -3 })
      return () => {
        listeners.delete(fn)
      }
    },
    close() {
      closeGate()
      teardown()
    },
    /** Retune without restarting the analyser. */
    retune(next: { openThresholdDb?: number; releaseAfterMs?: number }) {
      if (typeof next.openThresholdDb === 'number') live.openThresholdDb = next.openThresholdDb
      if (typeof next.releaseAfterMs === 'number') live.releaseAfterMs = next.releaseAfterMs
    },
  }
}

/**
 * React wrapper: returns the live gate state.
 *
 * The analyser and its rAF loop live outside React state entirely. Re-rendering
 * a component tree at 60fps because an input level moved would be a real cost
 * on a machine that is already decoding four audio streams, so the meter
 * subscribes instead.
 */
export function useVad(
  stream: MediaStream | null,
  enabled: boolean,
  openThresholdDb: number,
  releaseAfterMs: number,
  onChange: (open: boolean) => void,
): VadState {
  // Options are read at sample time via retune, so a settings change must not
  // rebuild the analyser. Only the enable flag and the stream tear it down.
  const [control, setControl] = useState<VadControl | null>(null)
  // App re-creates this callback on every render. Holding it in a ref keeps it
  // out of the effect's dependencies, which is what lets the analyser survive
  // a re-render.
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  useEffect(() => {
    if (!enabled || !stream) return
    const created = createVad({
      stream,
      enabled,
      openThresholdDb,
      releaseAfterMs,
      onChange: (open) => onChangeRef.current(open),
    })
    setControl(created)
    return () => {
      created.close()
      setControl(null)
    }
  }, [stream, enabled])

  useEffect(() => {
    control?.retune({ openThresholdDb, releaseAfterMs })
  }, [control, openThresholdDb, releaseAfterMs])

  const [state, setState] = useState<VadState>({ open: false, db: FLOOR_DB, clipping: false })
  useEffect(() => {
    if (!control) {
      setState({ open: false, db: FLOOR_DB, clipping: false })
      return
    }
    return control.subscribe(setState)
  }, [control])

  return state
}
