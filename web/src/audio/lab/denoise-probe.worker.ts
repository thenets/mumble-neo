// The audio lab's check that RNNoise loads inside a module Worker, which is
// where the engine runs it: bundling, the .wasm URL and instantiation all
// differ from the main thread. Posts { ok, p } or { ok: false, error } once.

import { Denoiser } from '../denoise'

const post = (m: { ok: boolean; p?: number; error?: string }) => (self as unknown as { postMessage(m: unknown): void }).postMessage(m)

Denoiser.load().then(
  (d) => {
    // A 440 Hz tone, one 20 ms frame: what matters is that the call works.
    const pcm = new Float32Array(960).map((_, i) => 0.1 * Math.sin((2 * Math.PI * 440 * i) / 48000))
    const p = d.process(pcm)
    d.destroy()
    post({ ok: Number.isFinite(p), p })
  },
  (e: unknown) => post({ ok: false, error: e instanceof Error ? e.message : String(e) }),
)
