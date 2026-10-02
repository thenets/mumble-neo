/**
 * Synthetic voice fixtures.
 *
 * The point of feeding each browser a *different* file is attribution. Chromium's
 * built-in fake capture device emits the same tone for every instance, so two
 * peers are indistinguishable and any content check can only prove "some audio
 * arrived", which is the same weakness the packet-counting tests had.
 *
 * Each fixture is a pair of tones an octave-and-a-bit apart from the other peer's,
 * gated at a different rate, so a receiver can name the speaker by frequency alone:
 *
 *   alice   440 Hz + 1760 Hz, on for 400ms of every second
 *   bob     660 Hz + 2640 Hz, on for 200ms of every 400ms
 *
 * Two tones rather than one, because the browser runs this through echo
 * cancellation and automatic gain control on the way in -- the same processing a
 * real microphone gets -- and a single tone is exactly the kind of steady signal an
 * echo canceller is best at suppressing. A harmonic pair survives when the
 * fundamental does not.
 *
 * The gating is a second discriminator: a burst that is audible only 40% of the
 * time cannot be confused with one audible 20% of the time.
 *
 * Written by hand rather than shelling out to ffmpeg: it is a header and a loop
 * over a sine function, and adding a dependency or a build step to produce six
 * hundred bytes would be worse than the twenty lines.
 */
import { writeFileSync } from 'node:fs'

/** Chromium wants 16-bit PCM; 48kHz is what the Opus encoder expects anyway. */
const SAMPLE_RATE = 48000
const BITS_PER_SAMPLE = 16
const CHANNELS = 1

/**
 * render builds one peer's fixture.
 *
 * @param {object} opts
 * @param {number[]} opts.frequencies  tones to mix, in Hz
 * @param {number} opts.onMs            how long the burst lasts
 * @param {number} opts.periodMs        how often a burst starts
 * @param {number} opts.seconds         total length
 * @param {number} opts.amplitude       peak amplitude, 0..1
 */
export function render({ frequencies, onMs, periodMs, seconds, amplitude = 0.32 }) {
  const frames = Math.round(seconds * SAMPLE_RATE)
  const onFrames = Math.round((onMs / 1000) * SAMPLE_RATE)
  const periodFrames = Math.round((periodMs / 1000) * SAMPLE_RATE)
  const data = Buffer.alloc(frames * CHANNELS * (BITS_PER_SAMPLE / 8))

  for (let i = 0; i < frames; i++) {
    // Bursts start on the period boundary, so the cadence is exact rather than
    // drifting with the sample rate.
    const phase = i % periodFrames
    let sample = 0
    if (phase < onFrames) {
      for (const f of frequencies) {
        sample += Math.sin((2 * Math.PI * f * i) / SAMPLE_RATE)
      }
      sample /= frequencies.length
      // A short fade in and out on each burst, so the signal has edges without
      // which the encoder's onset behaviour and the level detector both behave
      // differently from real speech.
      const fade = Math.min(1, phase / 480, (onFrames - phase) / 480)
      sample *= fade * amplitude
    }
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample * 32767))), i * 2)
  }
  return data
}

/** wav wraps PCM samples in a RIFF/WAVE header Chromium will accept. */
export function wav(samples) {
  const byteRate = (SAMPLE_RATE * CHANNELS * BITS_PER_SAMPLE) / 8
  const blockAlign = (CHANNELS * BITS_PER_SAMPLE) / 8
  const header = Buffer.alloc(44)

  header.write('RIFF', 0)
  header.writeUInt32LE(36 + samples.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16) // PCM header length
  header.writeUInt16LE(1, 20) // format: PCM
  header.writeUInt16LE(CHANNELS, 22)
  header.writeUInt32LE(SAMPLE_RATE, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(BITS_PER_SAMPLE, 34)
  header.write('data', 36)
  header.writeUInt32LE(samples.length, 40)

  return Buffer.concat([header, samples])
}

/** The two fixtures, written to disk and returned by path. */
export const VOICES = {
  // 440 and its fourth harmonic: 1760.
  alice: { frequencies: [440, 1760], onMs: 400, periodMs: 1000, seconds: 30 },
  // 660 and its fourth harmonic: 2640.
  bob: { frequencies: [660, 2640], onMs: 200, periodMs: 400, seconds: 30 },
}

/** Signature tones the detector looks for, keyed by peer name. */
export const SIGNATURES = {
  alice: [440, 1760],
  bob: [660, 2640],
}

/**
 * writeVoices writes both fixtures into a directory.
 *
 * The files are regenerated per run rather than committed: a fixture that is edited
 * in place would invalidate every recorded expectation, and 30 seconds of 48kHz
 * audio is about 2.9MB, which does not belong in git either.
 */
export function writeVoices(dir) {
  const paths = {}
  for (const [name, spec] of Object.entries(VOICES)) {
    const path = `${dir}/${name}.wav`
    writeFileSync(path, wav(render(spec)))
    paths[name] = path
  }
  return paths
}