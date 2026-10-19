// AudioWorklet processors with the worklet globals faked. A processor whose
// process() keeps returning true is never collected, so every removed speaker
// and stopped capture must make it return false.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { CaptureIn, PlaybackIn } from '../contracts/worklet'

class FakeWorkletPort {
  onmessage: ((ev: { data: unknown }) => void) | null = null
  readonly sent: unknown[] = []
  postMessage(m: unknown) {
    this.sent.push(m)
  }
  deliver(m: unknown) {
    this.onmessage?.({ data: m })
  }
}

type Ctor = new (o?: { processorOptions?: unknown }) => {
  port: FakeWorkletPort
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean
}

const processors = new Map<string, Ctor>()

beforeAll(async () => {
  vi.stubGlobal(
    'AudioWorkletProcessor',
    class {
      readonly port = new FakeWorkletPort()
    },
  )
  vi.stubGlobal('registerProcessor', (name: string, c: Ctor) => processors.set(name, c))
  vi.stubGlobal('sampleRate', 48000)
  vi.stubGlobal('currentTime', 0)
  // Through a variable: the worklet files belong to tsconfig.worklet.json, not
  // to the app project that type-checks this test.
  const load = (m: string) => import(/* @vite-ignore */ m)
  await load('./playback.worklet.ts')
  await load('./capture.worklet.ts')
})
afterAll(() => {
  vi.unstubAllGlobals()
})

const out = () => [[new Float32Array(128)]]

describe('neo-playback processor', () => {
  it('keeps running until disposed, then lets itself be collected', () => {
    const P = processors.get('neo-playback')!
    const p = new P({ processorOptions: { session: 5, name: 'x' } })
    expect(p.process([], out())).toBe(true)
    p.port.deliver({ t: 'dispose' } satisfies PlaybackIn)
    expect(p.process([], out())).toBe(false)
  })
})

describe('neo-capture processor', () => {
  const input = () => [[new Float32Array(128).fill(0.1)]]

  it('stops on dispose', () => {
    const C = processors.get('neo-capture')!
    const c = new C()
    c.port.deliver({ t: 'start' } satisfies CaptureIn)
    expect(c.process(input(), out())).toBe(true)
    c.port.deliver({ t: 'dispose' } satisfies CaptureIn)
    expect(c.process(input(), out())).toBe(false)
  })

  it('also ends once its source is disconnected', () => {
    const C = processors.get('neo-capture')!
    const c = new C()
    // Not connected yet: keep waiting.
    expect(c.process([[]], out())).toBe(true)
    expect(c.process(input(), out())).toBe(true)
    // graph.stopCapture disconnected the source: no input channels any more.
    expect(c.process([[]], out())).toBe(false)
  })
})
