import { describe, expect, it } from 'vitest'
import { PullResampler, PushResampler, StereoPullResampler } from './resample'

function sine(n: number, freq: number, rate: number, phase = 0): Float32Array {
  const a = new Float32Array(n)
  for (let i = 0; i < n; i++) a[i] = Math.sin(phase + (2 * Math.PI * freq * i) / rate)
  return a
}

describe('PullResampler', () => {
  it('is an identity (two samples late) at step 1', () => {
    const input = sine(1000, 440, 48000)
    let k = 0
    const src = { next: () => (k < input.length ? input[k++]! : 0) }
    const r = new PullResampler(1)
    const out = new Float32Array(900)
    r.read(out, 0, 450, src)
    r.read(out, 450, 450, src)
    for (let i = 2; i < 900; i++) expect(out[i]).toBe(input[i - 2])
  })

  it('consumes input at the requested rate', () => {
    let k = 0
    const src = { next: () => (k++, 0) }
    const r = new PullResampler(48000 / 44100)
    const out = new Float32Array(128)
    for (let q = 0; q < 44100 / 128; q++) r.read(out, 0, 128, src)
    expect(Math.abs(k - 48000)).toBeLessThan(200) // one second of 48 kHz per second of 44.1 kHz
    const fast = new PullResampler(1.005)
    k = 0
    for (let q = 0; q < 1000; q++) fast.read(out, 0, 128, src)
    expect(k / 128000).toBeCloseTo(1.005, 3)
  })

  it('interpolates a sine accurately', () => {
    const rateIn = 48000
    const rateOut = 44100
    const input = sine(48000, 300, rateIn)
    let k = 0
    const src = { next: () => input[k++] ?? 0 }
    const r = new PullResampler(rateIn / rateOut)
    const out = new Float32Array(40000)
    r.read(out, 0, out.length, src)
    // Output sample j sits at input position j*step - 2 (the pull delay).
    let maxErr = 0
    const step = rateIn / rateOut
    for (let j = 100; j < out.length; j++) {
      const pos = j * step - 2
      const ideal = Math.sin((2 * Math.PI * 300 * pos) / rateIn)
      maxErr = Math.max(maxErr, Math.abs(out[j]! - ideal))
    }
    expect(maxErr).toBeLessThan(0.002)
  })
})

describe('PushResampler', () => {
  it('converts 44.1 kHz to 48 kHz with the right count and frequency', () => {
    const rateIn = 44100
    const input = sine(rateIn, 440, rateIn)
    const out: number[] = []
    const sink = { write: (x: number) => out.push(x) }
    const r = new PushResampler(rateIn / 48000)
    for (let i = 0; i < input.length; i += 128) r.push(input.subarray(i, i + 128), Math.min(128, input.length - i), sink)
    expect(Math.abs(out.length - 48000)).toBeLessThanOrEqual(2)
    let maxErr = 0
    for (let j = 10; j < out.length - 10; j++) {
      // Output j sits at input position j*step - 1.
      const pos = (j * rateIn) / 48000 - 1
      const ideal = Math.sin((2 * Math.PI * 440 * pos) / rateIn)
      maxErr = Math.max(maxErr, Math.abs(out[j]! - ideal))
    }
    expect(maxErr).toBeLessThan(0.005)
  })

  it('passes 48 kHz through unchanged (one sample late)', () => {
    const input = sine(512, 1000, 48000)
    const out: number[] = []
    const r = new PushResampler(1)
    r.push(input, input.length, { write: (x) => out.push(x) })
    expect(out.length).toBe(512)
    for (let i = 1; i < 512; i++) expect(out[i]).toBe(input[i - 1])
  })
})

describe('StereoPullResampler', () => {
  it('moves both channels with one position', () => {
    let k = 0
    const src = {
      right: 0,
      next() {
        const v = k++
        this.right = -v
        return v
      },
    }
    const r = new StereoPullResampler(48000 / 44100)
    const l = new Float32Array(441)
    const rr = new Float32Array(441)
    r.read(l, rr, 0, 441, src)
    for (let i = 0; i < 441; i++) expect(rr[i]).toBeCloseTo(-l[i]!, 4)
    expect(Math.abs(k - 480)).toBeLessThanOrEqual(2)
  })
})
