/**
 * Measuring audio that has left the browser.
 *
 * web/integration/audio.mjs taps the RTCRtpReceiver tracks from inside the page,
 * which proves the *path* worked and says nothing about the *speaker*: a media
 * element that renders one track of four, or renders nothing at all because
 * autoplay was refused, delivers the same tracks in both cases. Those are exactly
 * the failures a production user reports as "nobody can hear me", and neither is
 * visible from inside the page.
 *
 * So this works the other way round. The browser plays into a PulseAudio null
 * sink; the sink's monitor is recorded to a WAV; and this module asks which
 * frequencies are present in the recording.
 *
 * Goertzel rather than an FFT, for the same reason audio.mjs uses it: the tones
 * are known exactly, and a bin would quantise them and smear energy across
 * neighbours. The measurement is a *peak* across windows plus a duty cycle rather
 * than a single snapshot, because the fixtures are gated -- one burst per second
 * or two -- and a single window has a one-in-three chance of landing in a gap and
 * calling a working path broken.
 */
import { readFileSync } from 'node:fs'

/** Long enough to resolve 60Hz at 48kHz, short enough to follow a burst edge. */
const WINDOW = 4096
const HOP = 2048

/**
 * readWav loads a 16-bit PCM RIFF file and mixes it to mono.
 *
 * Only the format parecord is asked for is supported, deliberately: a general WAV
 * reader in a test harness is a liability, and the recorder's format is chosen a
 * few lines above this one in speaker-container.sh.
 */
export function readWav(path) {
  const buf = readFileSync(path)
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(`${path}: not a RIFF/WAVE file`)
  }
  let pos = 12
  let format = null
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4)
    const size = buf.readUInt32LE(pos + 4)
    if (id === 'fmt ') {
      format = {
        channels: buf.readUInt16LE(pos + 10),
        sampleRate: buf.readUInt32LE(pos + 12),
        bits: buf.readUInt16LE(pos + 22),
      }
    } else if (id === 'data') {
      if (!format) throw new Error(`${path}: data chunk before fmt chunk`)
      if (format.bits !== 16) throw new Error(`${path}: expected 16-bit PCM, got ${format.bits}`)
      const count = Math.floor(Math.min(size, buf.length - pos - 8) / 2 / format.channels)
      const samples = new Float32Array(count)
      for (let i = 0; i < count; i++) {
        let sum = 0
        for (let c = 0; c < format.channels; c++) {
          sum += buf.readInt16LE(pos + 8 + (i * format.channels + c) * 2)
        }
        samples[i] = sum / format.channels / 32768
      }
      return { sampleRate: format.sampleRate, samples, seconds: count / format.sampleRate }
    }
    pos += 8 + size + (size % 2)
  }
  throw new Error(`${path}: no data chunk`)
}

/**
 * HANN, built once. A rectangular window leaks -13dB into its first sidelobe and
 * only falls off 6dB per octave, which is enough to make an absent frequency read
 * 37dB above the noise floor next to a loud neighbour -- the gap frequencies below
 * are there precisely to catch a silent tone being mistaken for a rendered one, so
 * the window has to not manufacture energy of its own. Hann is 31dB and 18dB per
 * octave, which puts leakage tens of dB under the tones being looked for.
 */
const HANN = Float64Array.from({ length: WINDOW }, (_, i) => 0.5 * (1 - Math.cos((2 * Math.PI * i) / WINDOW)))

/** goertzel evaluates one windowed DFT bin, normalised so a full-scale sine reads 1. */
function goertzel(samples, offset, sampleRate, frequency) {
  const k = Math.round((WINDOW * frequency) / sampleRate)
  const omega = (2 * Math.PI * k) / WINDOW
  const coeff = 2 * Math.cos(omega)
  let s1 = 0
  let s2 = 0
  for (let i = 0; i < WINDOW; i++) {
    const s0 = samples[offset + i] * HANN[i] + coeff * s1 - s2
    s2 = s1
    s1 = s0
  }
  // A bin-centred sine of amplitude A gives |X_k| = A*N/4 once the Hann window's
  // coherent gain of 0.5 is accounted for, hence the factor of four. Getting this
  // wrong would put every reading 12dB low and quietly move the thresholds with it.
  return (4 * Math.sqrt(s1 * s1 + s2 * s2 - coeff * s1 * s2)) / WINDOW
}

const toDb = (linear) => 20 * Math.log10(Math.max(linear, 1e-12))

/**
 * analyse reports what the recording contains.
 *
 * Four numbers per frequency, because peak, mean, body and tail answer different
 * questions. A scenario that changes something half way through -- pausing the
 * element, closing it, choosing a different output device -- is only measurable if
 * the recording can be read in two halves, and the body/tail pair is what makes
 * that possible.
 * A tone that is being rendered has a peak; a click has a peak too, at every
 * frequency at once, which is why the gap frequencies cannot be judged by peak --
 * starting playback mid-recording puts a step discontinuity into the signal, and a
 * step has energy everywhere. The mean power of a genuine tone sits within a decibel
 * or two of its peak; the mean power of a click is far lower.
 *
 * @param {object[]} frequencies  {hz, label, floor} -- floor:true means this
 *                                 frequency is expected to be *absent*, and is
 *                                 measured to prove the recording is not merely
 *                                 full of noise at every frequency.
 */
export function analyse(wav, frequencies) {
  const { samples, sampleRate } = wav
  const windows = Math.max(0, Math.floor((samples.length - WINDOW) / HOP) + 1)
  const peaks = new Map(frequencies.map((f) => [f.hz, 0]))
  const power = new Map(frequencies.map((f) => [f.hz, 0]))
  const tail = new Map(frequencies.map((f) => [f.hz, { power: 0, windows: 0 }]))
  const body = new Map(frequencies.map((f) => [f.hz, { power: 0, windows: 0 }]))
  const counts = new Map(frequencies.map((f) => [f.hz, 0]))
  let rmsPeak = 0

  // Where the body of a scenario is and where its tail is, both by window index
  // rather than by time: a recording is often silent for its first seconds while
  // the browser starts, and dividing by its length would put the "tail" in the
  // middle of the audio rather than after it.
  const tailStart = Math.floor(windows * 0.75)
  const bodyEnd = Math.floor(windows * 0.6)

  for (let w = 0; w < windows; w++) {
    const offset = w * HOP
    let energy = 0
    for (let i = 0; i < WINDOW; i++) energy += samples[offset + i] ** 2
    rmsPeak = Math.max(rmsPeak, Math.sqrt(energy / WINDOW))
    for (const f of frequencies) {
      const mag = goertzel(samples, offset, sampleRate, f.hz)
      if (mag > peaks.get(f.hz)) peaks.set(f.hz, mag)
      power.set(f.hz, power.get(f.hz) + mag * mag)
      if (mag > 0.02) counts.set(f.hz, counts.get(f.hz) + 1)
      if (w >= tailStart) {
        const t = tail.get(f.hz)
        t.power += mag * mag
        t.windows++
      } else if (w < bodyEnd) {
        const b = body.get(f.hz)
        b.power += mag * mag
        b.windows++
      }
    }
  }

  const result = frequencies.map((f) => {
    const peak = peaks.get(f.hz)
    const peakDb = toDb(peak)
    const meanDb = toDb(Math.sqrt(power.get(f.hz) / Math.max(windows, 1)))
    const tailStat = tail.get(f.hz)
    const bodyStat = body.get(f.hz)
    return {
      hz: f.hz,
      label: f.label,
      floor: Boolean(f.floor),
      silent: Boolean(f.silent),
      tail: Boolean(f.tail),
      silentTail: Boolean(f.silentTail),
      peakDb: Number(peakDb.toFixed(1)),
      meanDb: Number(meanDb.toFixed(1)),
      bodyDb: Number(toDb(Math.sqrt(bodyStat.power / Math.max(bodyStat.windows, 1))).toFixed(1)),
      tailDb: Number(toDb(Math.sqrt(tailStat.power / Math.max(tailStat.windows, 1))).toFixed(1)),
      // Duty is measured against a fixed fraction of full scale rather than
      // against this tone's own peak: a fixture that is 30dB too quiet would
      // otherwise score a perfect 100%.
      duty: windows ? Number((counts.get(f.hz) / windows).toFixed(3)) : 0,
      windows,
    }
  })

  return { sampleRate, seconds: Number(wav.seconds.toFixed(2)), peakRmsDb: Number(toDb(rmsPeak).toFixed(1)), tones: result }
}