import { describe, expect, it, vi } from 'vitest'
import { Denoiser, RNNOISE_FRAME, quietly, type RnnoiseModule } from './denoise'

/** A stand-in for the WASM module: halves every sample and reports the frame's index as its speech probability. */
function stubModule() {
  const calls: { first: number }[] = []
  let frees = 0
  let destroys = 0
  const m: RnnoiseModule = {
    HEAPF32: new Float32Array(4096),
    _malloc: () => 1024, // byte offset: float index 256
    _free: () => void frees++,
    _rnnoise_create: () => 7,
    _rnnoise_destroy: () => void destroys++,
    _rnnoise_process_frame(state, out, input) {
      expect(state).toBe(7)
      expect(out).toBe(input)
      const at = input >> 2
      calls.push({ first: m.HEAPF32[at]! })
      for (let i = 0; i < RNNOISE_FRAME; i++) m.HEAPF32[at + i] = m.HEAPF32[at + i]! / 2
      return calls.length === 1 ? 0.2 : 0.8
    },
  }
  return { m, calls, frees: () => frees, destroys: () => destroys }
}

describe('Denoiser', () => {
  it('runs a 20 ms frame as two 480-sample calls, scaled to 16-bit and back', async () => {
    const s = stubModule()
    const d = await Denoiser.load(s.m)
    const pcm = new Float32Array(960)
    pcm[0] = 0.5
    pcm[480] = -0.25
    const p = d.process(pcm)
    expect(s.calls).toEqual([{ first: 0.5 * 32768 }, { first: -0.25 * 32768 }])
    expect(pcm[0]).toBeCloseTo(0.25, 6)
    expect(pcm[480]).toBeCloseTo(-0.125, 6)
    // The frame's probability is the higher of its two halves.
    expect(p).toBe(0.8)
  })

  it('frees its state once and leaves frames alone afterwards', async () => {
    const s = stubModule()
    const d = await Denoiser.load(s.m)
    d.destroy()
    d.destroy()
    expect(s.frees()).toBe(1)
    expect(s.destroys()).toBe(1)
    const pcm = new Float32Array(960).fill(0.5)
    expect(d.process(pcm)).toBe(0)
    expect(pcm[0]).toBe(0.5)
  })
})

describe('quietly', () => {
  it("puts the Emscripten glue's messages on console.warn, even those logged after it returns", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      // Like the glue: console.error is bound as the factory starts, used later.
      const factory = async () => {
        const err = console.error.bind(console)
        await Promise.resolve()
        err('wasm streaming compile failed: TypeError: Failed to fetch')
        err('falling back to ArrayBuffer instantiation')
        return 'module'
      }
      const p = quietly(factory)
      expect(console.error).toBe(error) // restored at once
      expect(await p).toBe('module')
      expect(error).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledWith('rnnoise:', 'falling back to ArrayBuffer instantiation')
    } finally {
      error.mockRestore()
      warn.mockRestore()
    }
  })
})
