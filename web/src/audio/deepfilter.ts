// DeepFilterNet 3 noise removal for the capture path, in the engine worker:
// the "DeepFilterNet" noise suppression setting. A larger network than
// RNNoise (denoise.ts) that removes more noise with less damage to the voice,
// at several times the CPU and with more delay. Wraps libDF (MIT/Apache-2.0),
// built to WebAssembly by scripts/build-deepfilter-wasm.sh into
// web/vendor/deepfilter/: the wasm-bindgen glue, its .wasm and the model
// archive, which Vite emits as assets and this loads on first use.
//
// DeepFilterNet works on 480-sample (10 ms) frames of plain floats, so a
// 20 ms capture frame is two calls. Its per-frame local SNR estimate stands in
// for a speech probability; automatic audio does not use this denoiser (it
// needs RNNoise's), so nothing depends on how good a one that is.
//
// The engine cannot afford a denoiser slower than real time: once the
// average frame takes more than OVERLOAD_MS, overloaded() says so and the
// engine falls back to RNNoise.
//
// Uses only globals common to the DOM and WebWorker libs.

/** DeepFilterNet's frame: 10 ms at 48 kHz. */
export const DF_FRAME = 480
/** Mean processing time per 20 ms frame above which the denoiser is too slow. */
export const OVERLOAD_MS = 12
/** Frames left out of the average: the first ones include compilation. */
const OVERLOAD_WARMUP = 50
/** The average's time constant, in frames (100: 2 s), so a stall or two does not count. */
const OVERLOAD_FRAMES = 100

/** The parts of the wasm-bindgen module the denoiser uses (a stub in tests). */
export interface DeepFilterModule {
  /** Loads a model (the bytes of its .tar.gz); `attenLimDb` caps the attenuation (100: no cap). Throws on a bad model. */
  df_create(model: Uint8Array, attenLimDb: number): number
  df_destroy(state: number): void
  df_get_frame_length(state: number): number
  /** Denoises a frame of df_get_frame_length() samples in place; returns its local SNR, dB. */
  df_process_frame(state: number, frame: Float32Array): number
}

let modulePromise: Promise<{ m: DeepFilterModule; model: Uint8Array }> | null = null

/** Load the WASM module and the model once per scope; a failure is not cached, so a later call retries. */
function loadModule(): Promise<{ m: DeepFilterModule; model: Uint8Array }> {
  if (!modulePromise) {
    modulePromise = (async () => {
      const [glue, { default: wasmUrl }, { default: modelUrl }] = await Promise.all([
        import('../../vendor/deepfilter/df.js'),
        import('../../vendor/deepfilter/df_bg.wasm?url'),
        // .bin, not .tar.gz: see scripts/build-deepfilter-wasm.sh.
        import('../../vendor/deepfilter/DeepFilterNet3_onnx.tar.gz.bin?url'),
      ])
      const [, model] = await Promise.all([
        glue.default(wasmUrl),
        fetch(modelUrl).then(async (r) => {
          if (!r.ok) throw new Error(`DeepFilterNet model: HTTP ${r.status}`)
          return new Uint8Array(await r.arrayBuffer())
        }),
      ])
      return { m: glue as DeepFilterModule, model }
    })()
    modulePromise.catch(() => (modulePromise = null))
  }
  return modulePromise
}

/** Map a local SNR estimate (dB, about -15..35) onto 0..1. */
function snrToProbability(db: number): number {
  return Math.min(1, Math.max(0, (db + 5) / 20))
}

export class DeepFilter {
  private state: number
  private readonly frame = new Float32Array(DF_FRAME)
  private destroyed = false
  private frames = 0
  /** Exponential mean of the time per process() call, ms. */
  private meanMs = 0

  /** Load DeepFilterNet and make a denoiser; rejects where WASM, the module or the model is unavailable. */
  static async load(module?: DeepFilterModule, model: Uint8Array = new Uint8Array()): Promise<DeepFilter> {
    if (module) return new DeepFilter(module, model)
    const l = await loadModule()
    return new DeepFilter(l.m, l.model)
  }

  constructor(
    private readonly m: DeepFilterModule,
    model: Uint8Array,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.state = m.df_create(model, 100)
    const n = m.df_get_frame_length(this.state)
    if (n !== DF_FRAME) {
      m.df_destroy(this.state)
      throw new Error(`DeepFilterNet: unexpected frame length ${n}`)
    }
  }

  /**
   * Denoise a frame in place (any multiple of DF_FRAME samples; a ragged tail
   * is left as is) and return a speech probability from its local SNR: the
   * highest of its 10 ms parts.
   */
  process(pcm: Float32Array): number {
    if (this.destroyed) return 0
    const t0 = this.now()
    let snr = -Infinity
    for (let off = 0; off + DF_FRAME <= pcm.length; off += DF_FRAME) {
      this.frame.set(pcm.subarray(off, off + DF_FRAME))
      const s = this.m.df_process_frame(this.state, this.frame)
      pcm.set(this.frame, off)
      if (s > snr) snr = s
    }
    const ms = this.now() - t0
    const n = ++this.frames - OVERLOAD_WARMUP
    if (n === 1) this.meanMs = ms
    else if (n > 1) this.meanMs += (ms - this.meanMs) / OVERLOAD_FRAMES
    return snrToProbability(snr)
  }

  /** The average frame has been too slow for real time. */
  overloaded(): boolean {
    return this.frames >= OVERLOAD_WARMUP + OVERLOAD_FRAMES && this.meanMs > OVERLOAD_MS
  }

  /** Free the WASM state. process() returns 0 and leaves frames untouched afterwards. */
  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.m.df_destroy(this.state)
  }
}
