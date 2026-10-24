// The quiet-voice fixture (integration/wav.mjs carol) through the real capture
// chain: RNNoise 0.2 (the vendored WASM), then automatic audio. The browser
// suite default-voice-e2e.mjs only passes if automatic audio lifts carol to a
// talking level, which it does only for frames RNNoise calls speech. Where her
// burst starts relative to RNNoise's 10 ms frames depends on when the capture
// happened to start, so it has to hold at every offset, not just one.

import { describe, expect, it } from 'vitest'
import { render, VOICES } from '../../integration/wav.mjs'
import create from '../../vendor/rnnoise/rnnoise.js'
import { AutoLevel, analysisDb, framePeakDb } from './autoLevel'
import { Denoiser, type RnnoiseModule } from './denoise'

const FRAME = 960
/** What default-voice-e2e.mjs counts as talking (SPEECH_DB.min), dBFS after gain. */
const TALKING_DB = -45
/**
 * How long automatic audio may take here. The browser suite allows 25 s from
 * after both peers joined; this leaves it most of that as slack.
 */
const WITHIN_S = 12
/** Capture start offsets, in samples: across RNNoise's frame grid and the burst cadence. */
const OFFSETS = Array.from({ length: 40 }, (_, i) => i * 1801)

/** Seconds until automatic audio has carol's speech at a talking level, or null. */
function secondsToTalking(m: RnnoiseModule, pcm: Float32Array, offset: number): number | null {
  const dn = new Denoiser(m)
  const auto = new AutoLevel()
  try {
    for (let f = 0; f < (WITHIN_S * 1000) / 20; f++) {
      const at = offset + f * FRAME
      const frame = pcm.slice(at, at + FRAME)
      const p = dn.process(frame)
      const s = auto.analyse(analysisDb(frame), p, framePeakDb(frame))
      if (s.speechDb !== null && s.speechDb >= TALKING_DB) return (f * 20) / 1000
    }
    return null
  } finally {
    dn.destroy()
  }
}

describe('the quiet-voice fixture through RNNoise and automatic audio', () => {
  it('reaches a talking level wherever the capture starts', async () => {
    const fs = (await import('node:fs' as string)) as { readFileSync(p: string): { toString(e: 'base64'): string } }
    const wasm = fs.readFileSync(new URL('../../vendor/rnnoise/rnnoise.wasm', import.meta.url).pathname)
    // The module fetches its .wasm; Node's fetch reads a data: URL but not a file path.
    const m = (await create({ locateFile: () => `data:application/wasm;base64,${wasm.toString('base64')}` })) as RnnoiseModule
    const bytes = render({ ...VOICES.carol, seconds: WITHIN_S + 3 })
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const pcm = new Float32Array(bytes.byteLength / 2)
    for (let i = 0; i < pcm.length; i++) pcm[i] = view.getInt16(i * 2, true) / 32768

    const slow = OFFSETS.filter((offset) => secondsToTalking(m, pcm, offset) === null)
    expect(slow, `capture offsets (samples) where automatic audio never got carol to ${TALKING_DB} dBFS within ${WITHIN_S} s`).toEqual([])
  }, 60_000)
})
