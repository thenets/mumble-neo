// RNNoise noise removal for the capture path, in the engine worker. Wraps
// RNNoise 0.2 (xiph, BSD-3-Clause; the 2024 model), built to WebAssembly by
// scripts/build-rnnoise-wasm.sh into web/vendor/rnnoise/: a 1.5 MB .wasm,
// model included, loaded on first use and emitted by Vite as its own asset.
// RNNoise works on 480-sample (10 ms) frames of 16-bit-scaled floats, so a
// 20 ms capture frame is two calls, scaled by 32768 on the way in and back on
// the way out. Each call also returns
// RNNoise's voice activity estimate, which the automatic level controller
// (autoLevel.ts) uses as its speech probability.
//
// Uses only globals common to the DOM and WebWorker libs. The module itself
// is a dynamic import, so tests and browsers that never ask for it do not
// load it.

/** RNNoise's frame: 10 ms at 48 kHz. */
export const RNNOISE_FRAME = 480
const SCALE = 32768

/** The parts of the Emscripten module the denoiser uses (a stub in tests). */
export interface RnnoiseModule {
  HEAPF32: Float32Array
  _malloc(bytes: number): number
  _free(ptr: number): void
  _rnnoise_create(model: number): number
  _rnnoise_destroy(state: number): void
  /** Denoises `input` into `output` (may be the same buffer); returns the speech probability, 0..1. */
  _rnnoise_process_frame(state: number, output: number, input: number): number
}

let modulePromise: Promise<RnnoiseModule> | null = null

/**
 * Run the Emscripten factory with its messages on console.warn. The glue binds
 * console.error for them as the factory starts (synchronously), and none is
 * an error of its own: a download cut short (the server restarting mid-load,
 * say for an update) logs "wasm streaming compile failed" and "falling back
 * to ArrayBuffer instantiation", then fetches the bytes again and loads
 * fine; a load that really fails also rejects the factory's promise,
 * which the caller reports (the engine warns and goes without RNNoise).
 */
export function quietly<T>(run: () => T): T {
  const error = console.error
  console.error = (...args: unknown[]) => console.warn('rnnoise:', ...args)
  try {
    return run()
  } finally {
    console.error = error
  }
}

/** Load the WASM module once per scope; a failure is not cached, so a later call retries. */
function loadModule(): Promise<RnnoiseModule> {
  if (!modulePromise) {
    modulePromise = (async () => {
      const [{ default: create }, { default: wasmUrl }] = await Promise.all([
        import('../../vendor/rnnoise/rnnoise.js'),
        import('../../vendor/rnnoise/rnnoise.wasm?url'),
      ])
      return (await quietly(() => create({ locateFile: () => wasmUrl }))) as RnnoiseModule
    })()
    modulePromise.catch(() => (modulePromise = null))
  }
  return modulePromise
}

export class Denoiser {
  private state: number
  private buf: number
  private destroyed = false

  /** Load RNNoise and make a denoiser; rejects where WASM or the module is unavailable. */
  static async load(module?: RnnoiseModule): Promise<Denoiser> {
    return new Denoiser(module ?? (await loadModule()))
  }

  constructor(private readonly m: RnnoiseModule) {
    this.state = m._rnnoise_create(0)
    // NULL when its heap is exhausted or corrupt; processing it would crash the tab.
    if (!this.state) throw new Error('RNNoise: no memory for another state')
    this.buf = m._malloc(RNNOISE_FRAME * 4)
  }

  /**
   * Denoise a frame in place (any multiple of RNNOISE_FRAME samples; a ragged
   * tail is left as is) and return its speech probability: the highest of
   * its 10 ms parts.
   */
  process(pcm: Float32Array): number {
    if (this.destroyed) return 0
    let p = 0
    for (let off = 0; off + RNNOISE_FRAME <= pcm.length; off += RNNOISE_FRAME) {
      // HEAPF32 is re-read every time: the heap view is replaced if memory grows.
      const heap = this.m.HEAPF32
      const at = this.buf >> 2
      for (let i = 0; i < RNNOISE_FRAME; i++) heap[at + i] = pcm[off + i]! * SCALE
      const vad = this.m._rnnoise_process_frame(this.state, this.buf, this.buf)
      const out = this.m.HEAPF32
      for (let i = 0; i < RNNOISE_FRAME; i++) pcm[off + i] = out[at + i]! / SCALE
      if (vad > p) p = vad
    }
    return p
  }

  /** Free the WASM state. process() returns 0 and leaves frames untouched afterwards. */
  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.m._free(this.buf)
    this.m._rnnoise_destroy(this.state)
  }
}
