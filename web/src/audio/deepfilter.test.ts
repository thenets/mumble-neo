import { describe, expect, it } from 'vitest'
import { DeepFilter, DF_FRAME, OVERLOAD_MS, type DeepFilterModule } from './deepfilter'

/** A stand-in for the WASM module: halves every sample and reports a local SNR per call from `snrs`. */
function stubModule(snrs = [0, 15], frameLength = DF_FRAME) {
  const calls: number[] = []
  let destroys = 0
  const m: DeepFilterModule = {
    df_create: (model, lim) => {
      expect(model).toEqual(new Uint8Array([1, 2, 3]))
      expect(lim).toBe(100)
      return 9
    },
    df_destroy: (st) => {
      expect(st).toBe(9)
      destroys++
    },
    df_get_frame_length: () => frameLength,
    df_process_frame(st, frame) {
      expect(st).toBe(9)
      expect(frame).toHaveLength(DF_FRAME)
      calls.push(frame[0]!)
      for (let i = 0; i < frame.length; i++) frame[i] = frame[i]! / 2
      return snrs[(calls.length - 1) % snrs.length]!
    },
  }
  return { m, calls, destroys: () => destroys }
}

const model = new Uint8Array([1, 2, 3])

describe('DeepFilter', () => {
  it('runs a 20 ms frame as two 480-sample calls, in place, unscaled', async () => {
    const s = stubModule()
    const d = await DeepFilter.load(s.m, model)
    const pcm = new Float32Array(960)
    pcm[0] = 0.5
    pcm[480] = -0.25
    const p = d.process(pcm)
    expect(s.calls).toEqual([0.5, -0.25])
    expect(pcm[0]).toBeCloseTo(0.25, 6)
    expect(pcm[480]).toBeCloseTo(-0.125, 6)
    // The higher local SNR of the two halves, 15 dB, mapped onto 0..1.
    expect(p).toBe(1)
  })

  it('maps a low local SNR to a low probability', async () => {
    const d = await DeepFilter.load(stubModule([-15, -10]).m, model)
    expect(d.process(new Float32Array(960))).toBe(0)
  })

  it('refuses a model with another frame length', async () => {
    const s = stubModule([0], 512)
    await expect(DeepFilter.load(s.m, model)).rejects.toThrow(/frame length 512/)
    expect(s.destroys()).toBe(1)
  })

  it('says it is overloaded only after the warm-up, once the average frame is too slow', () => {
    let t = 0
    let cost = 0
    // Each call moves the clock on by `cost`: process() reads it before and after the frame.
    const d = new DeepFilter(stubModule().m, model, () => (t += cost))
    const pcm = new Float32Array(960)
    cost = 1000 // slow first frames (compilation) do not count
    for (let i = 0; i < 20; i++) d.process(pcm)
    cost = 2
    for (let i = 0; i < 200; i++) d.process(pcm)
    expect(d.overloaded()).toBe(false)
    // A stall or two does not count either.
    cost = 100
    d.process(pcm)
    d.process(pcm)
    cost = 2
    d.process(pcm)
    expect(d.overloaded()).toBe(false)
    cost = OVERLOAD_MS * 2
    for (let i = 0; i < 20; i++) d.process(pcm)
    expect(d.overloaded()).toBe(false) // the mean takes a while to rise
    for (let i = 0; i < 200; i++) d.process(pcm)
    expect(d.overloaded()).toBe(true)
  })

  it('frees its state once and leaves frames alone afterwards', async () => {
    const s = stubModule()
    const d = await DeepFilter.load(s.m, model)
    d.destroy()
    d.destroy()
    expect(s.destroys()).toBe(1)
    const pcm = new Float32Array(960).fill(0.5)
    expect(d.process(pcm)).toBe(0)
    expect(pcm[0]).toBe(0.5)
  })
})
