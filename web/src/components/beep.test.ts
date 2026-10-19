import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { beep, BEEP_IDLE_CLOSE_MS } from './beep'

const contexts: FakeContext[] = []
class FakeContext {
  state = 'running'
  readonly currentTime = 0
  readonly destination = {}
  constructor() {
    contexts.push(this)
  }
  createOscillator() {
    return { frequency: { value: 0 }, connect: (n: unknown) => n, start() {}, stop() {}, onended: null }
  }
  createGain() {
    const g = { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (n: unknown) => n }
    return g
  }
  close() {
    this.state = 'closed'
    return Promise.resolve()
  }
}

beforeEach(() => {
  contexts.length = 0
  vi.useFakeTimers()
  vi.stubGlobal('AudioContext', FakeContext)
})
afterEach(() => {
  vi.runOnlyPendingTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('notification beep', () => {
  it('reuses one AudioContext for a burst of messages and closes it when idle', () => {
    for (let i = 0; i < 20; i++) beep()
    expect(contexts).toHaveLength(1)
    vi.advanceTimersByTime(BEEP_IDLE_CLOSE_MS - 1)
    expect(contexts[0]!.state).toBe('running')
    beep() // the idle timer starts over
    vi.advanceTimersByTime(BEEP_IDLE_CLOSE_MS - 1)
    expect(contexts[0]!.state).toBe('running')
    vi.advanceTimersByTime(1)
    expect(contexts[0]!.state).toBe('closed')
    beep()
    expect(contexts).toHaveLength(2)
  })
})
