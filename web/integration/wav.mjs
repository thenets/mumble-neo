/**
 * Synthetic voice fixtures.
 *
 * The point of feeding each browser a *different* file is attribution. Chromium's
 * built-in fake capture device emits the same tone for every instance, so two
 * peers are indistinguishable and any content check can only prove "some audio
 * arrived", which is the same weakness the packet-counting tests had.
 *
 * Each fixture is a set of tones an octave-and-a-bit apart from the other peers',
 * gated at a different rate, so a receiver can name the speaker by frequency alone:
 *
 *   alice   440 Hz + 1760 Hz, on for 400ms of every second
 *   bob     660 Hz + 2640 Hz, on for 200ms of every 400ms
 *   carol   300 + 900 + 2100 Hz (over a 100 Hz voice), on for 900ms of every 1500ms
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
 * carol is the odd one out and exists because of level. alice and bob are recorded
 * at a peak of about -10 dBFS, which is a *loud* microphone: nobody talks that far
 * from a laptop mic, and a fixture at that level is happy to open a voice-activity
 * gate that a real voice never reaches. carol is twenty times quieter (about
 * -52 dBFS RMS in the file, peaks near -46 dBFS) and the browser's automatic
 * gain control has to lift it, which is what actually happens to a real capture
 * chain and lands the signal around -26 dBFS RMS -- an ordinary talking level. The
 * cadence is speech-shaped rather than metronomic: a long burst and a shorter gap,
 * the way somebody talks between clauses.
 *
 * carol is also *voiced*: her tones are the loudest harmonics of a full 100 Hz
 * harmonic stack rather than three bare sines. Automatic audio raises the gain only
 * on frames RNNoise calls speech, and RNNoise 0.2 calls a bare three-tone chord
 * speech only by chance: depending on where the capture happened to start against
 * its 10 ms frames, the same file is speech from the first burst, or after half a
 * minute, or never (src/audio/voiceFixture.test.ts runs it through both). A
 * harmonic stack is speech to it at every offset, and the signature tones still
 * outweigh the other fixtures' by more than twenty times.
 *
 * Written by hand rather than shelling out to ffmpeg: it is a header and a loop
 * over a sine function, and adding a dependency or a build step to produce six
 * hundred bytes would be worse than the twenty lines.
 *
 * LENGTH IS LOAD-BEARING, and the reason is worth stating before anyone shortens
 * it. Chromium's `--use-file-for-fake-audio-capture` plays the file ONCE and then
 * goes quiet: it does not loop, and what follows the end of the file is a steady
 * -44 dBFS floor that is not silence but also is not the fixture. So a run that
 * outlasts its fixture stops being able to fail for the reason it is testing, and
 * every later assertion in it measures the floor instead. The fixtures below are
 * sized for the slowest script that uses them (default-voice-e2e.mjs, which opens
 * three separate measurement windows) rather than for the file size they need, and
 * the way to check is to time a run against `FIXTURE_SECONDS`.
 */
import { writeFileSync } from 'node:fs'

/** Chromium wants 16-bit PCM; 48kHz is what the Opus encoder expects anyway. */
const SAMPLE_RATE = 48000
const BITS_PER_SAMPLE = 16
const CHANNELS = 1

/** A voiced fixture's harmonics stop here (a telephone-band voice). */
const VOICE_TOP_HZ = 4000
/** How much stronger a voiced fixture's signature harmonics are than the rest. */
const SIGNATURE_BOOST = 3

/**
 * The partials one burst is made of, as [frequency, weight]: the bare tones,
 * or with `f0` every harmonic of it up to VOICE_TOP_HZ falling off as 1/h, the
 * signature tones (which must be harmonics) SIGNATURE_BOOST times stronger.
 * Weights are scaled so a burst has the same RMS as the bare tones would.
 */
function partials(frequencies, f0) {
  const tones = frequencies.map((f) => [f, 1 / frequencies.length])
  if (!f0) return tones
  for (const f of frequencies) if (f % f0 !== 0) throw new Error(`${f} Hz is not a harmonic of ${f0} Hz`)
  const stack = []
  for (let h = 1; h * f0 < VOICE_TOP_HZ; h++) stack.push([h * f0, (frequencies.includes(h * f0) ? SIGNATURE_BOOST : 1) / h])
  const power = (ps) => ps.reduce((sum, [, w]) => sum + (w * w) / 2, 0)
  const scale = Math.sqrt(power(tones) / power(stack))
  return stack.map(([f, w]) => [f, w * scale])
}

/**
 * render builds one peer's fixture.
 *
 * @param {object} opts
 * @param {number[]} opts.frequencies  tones to mix, in Hz
 * @param {number} opts.onMs            how long the burst lasts
 * @param {number} opts.periodMs        how often a burst starts
 * @param {number} opts.seconds         total length
 * @param {number} opts.amplitude       peak amplitude of the bare tones, 0..1
 * @param {number} [opts.f0]            voice it: a harmonic stack on this
 *                                      fundamental, as loud (RMS) as the bare
 *                                      tones; `frequencies` must be harmonics
 */
export function render({ frequencies, onMs, periodMs, seconds, amplitude = 0.32, f0 }) {
  const frames = Math.round(seconds * SAMPLE_RATE)
  const onFrames = Math.round((onMs / 1000) * SAMPLE_RATE)
  const periodFrames = Math.round((periodMs / 1000) * SAMPLE_RATE)
  const data = Buffer.alloc(frames * CHANNELS * (BITS_PER_SAMPLE / 8))
  const parts = partials(frequencies, f0)
  // The mix repeats exactly: a whole number of Hz is back in phase after
  // SAMPLE_RATE / gcd(f, SAMPLE_RATE) samples. Sum one cycle of it once
  // instead of every partial at every sample (carol's 39 partials over two
  // minutes took seconds).
  const cycle = parts.every(([f]) => Number.isInteger(f)) ? parts.reduce((c, [f]) => lcm(c, SAMPLE_RATE / gcd(f, SAMPLE_RATE)), 1) : 0
  const mix = (i) => parts.reduce((sum, [f, w]) => sum + w * Math.sin((2 * Math.PI * f * i) / SAMPLE_RATE), 0)
  const table = cycle && cycle <= frames ? Float64Array.from({ length: cycle }, (_, i) => mix(i)) : null

  for (let i = 0; i < frames; i++) {
    // Bursts start on the period boundary, so the cadence is exact rather than
    // drifting with the sample rate.
    const phase = i % periodFrames
    let sample = 0
    if (phase < onFrames) {
      sample = table ? table[i % cycle] : mix(i)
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

function gcd(a, b) {
  while (b) [a, b] = [b, a % b]
  return a
}

function lcm(a, b) {
  return (a / gcd(a, b)) * b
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

/** How long every fixture is. See the note at the top: the fake capture is one-shot. */
export const FIXTURE_SECONDS = 120

/** The three fixtures, written to disk and returned by path. */
export const VOICES = {
  // 440 and its fourth harmonic: 1760.
  alice: { frequencies: [440, 1760], onMs: 400, periodMs: 1000, seconds: FIXTURE_SECONDS },
  // 660 and its fourth harmonic: 2640.
  bob: { frequencies: [660, 2640], onMs: 200, periodMs: 400, seconds: FIXTURE_SECONDS },
  // A quiet voice with a speech-shaped cadence. The low amplitude is the whole
  // point of this one; see the note at the top of the file. Voiced on 100 Hz
  // (300, 900 and 2100 are its 3rd, 9th and 21st harmonics) so RNNoise hears speech.
  carol: { frequencies: [300, 900, 2100], f0: 100, onMs: 900, periodMs: 1500, seconds: FIXTURE_SECONDS, amplitude: 0.006 },
}

/** Signature tones the detector looks for, keyed by peer name. */
export const SIGNATURES = {
  alice: [440, 1760],
  bob: [660, 2640],
  carol: [300, 900, 2100],
}

/**
 * writeVoices writes the requested fixtures into a directory.
 *
 * The files are regenerated per run rather than committed: a fixture that is edited
 * in place would invalidate every recorded expectation, and a couple of minutes of
 * 48kHz audio is megabytes per voice, which does not belong in git either.
 *
 * `only` is there because each script needs two of the three, and writing an unused
 * voice is not free.
 */
export function writeVoices(dir, only) {
  const paths = {}
  for (const [name, spec] of Object.entries(VOICES)) {
    if (only && !only.includes(name)) continue
    const path = `${dir}/${name}.wav`
    writeFileSync(path, wav(render(spec)))
    paths[name] = path
  }
  return paths
}