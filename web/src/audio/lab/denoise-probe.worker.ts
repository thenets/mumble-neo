// The audio lab's check that a noise remover (RNNoise or DeepFilterNet) loads
// inside a module Worker, which is where the engine runs it: bundling, the
// .wasm and model URLs and instantiation all differ from the main thread.
// Takes the kind as its one message, then posts a ProbeResult once: 2 s of
// white noise at -30 dBFS through it, how much quieter the second second
// came out, and the mean time per 20 ms frame. Then a second one is made and
// run, as automatic playback does for every voice once the mic's is running.

import type { DenoiserKind } from '../../contracts/engine'
import { DeepFilter } from '../deepfilter'
import { Denoiser } from '../denoise'

export interface ProbeResult {
  ok: boolean
  /** The last frame's speech probability. */
  p?: number
  /** Noise level in minus noise level out over the second second, dB. */
  noiseDropDb?: number
  msPerFrame?: number
  error?: string
  /** A second one, made after the first has run, also processes. */
  secondOk?: boolean
}

const loadKind = (kind: DenoiserKind) => (kind === 'deepfilter' ? DeepFilter.load() : Denoiser.load())

const scope = self as unknown as { postMessage(m: unknown): void; onmessage: ((ev: MessageEvent<DenoiserKind>) => void) | null }
const post = (m: ProbeResult) => scope.postMessage(m)

scope.onmessage = (ev) => {
  loadKind(ev.data).then(
    async (d) => {
      // A fixed LCG, so every run hears the same noise.
      let seed = 1
      const noise = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32 - 0.5) * 2 * 0.0316 * Math.sqrt(3)
      let p = 0
      let inE = 0
      let outE = 0
      let ms = 0
      const frames = 100
      for (let f = 0; f < frames; f++) {
        const pcm = new Float32Array(960).map(noise)
        const e0 = pcm.reduce((a, v) => a + v * v, 0)
        const t0 = performance.now()
        p = d.process(pcm)
        ms += performance.now() - t0
        if (f >= frames / 2) {
          inE += e0
          outE += pcm.reduce((a, v) => a + v * v, 0)
        }
      }
      let secondOk = false
      try {
        const d2 = await loadKind(ev.data)
        for (let f = 0; f < 10; f++) secondOk = Number.isFinite(d2.process(new Float32Array(960).map(noise)))
        d2.destroy()
      } catch {
        secondOk = false
      }
      d.destroy()
      post({ ok: Number.isFinite(p), p, noiseDropDb: 10 * Math.log10(inE / Math.max(outE, 1e-12)), msPerFrame: ms / frames, secondOk })
    },
    (e: unknown) => post({ ok: false, error: e instanceof Error ? e.message : String(e) }),
  )
}
