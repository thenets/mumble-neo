import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VoiceDecoder } from './decoder'

// A fake WebCodecs decoder: each packet decodes to (first byte x 480) samples,
// i.e. its first byte is the duration in 10 ms units.
class FakeChunk {
  readonly timestamp: number
  readonly data: Uint8Array
  constructor(init: { timestamp: number; data: Uint8Array }) {
    this.timestamp = init.timestamp
    this.data = init.data
  }
}
class FakeDecoder {
  state = 'unconfigured'
  decodeQueueSize = 0
  constructor(private readonly init: { output: (d: unknown) => void }) {}
  configure() {
    this.state = 'configured'
  }
  decode(chunk: FakeChunk) {
    const n = chunk.data[0]! * 480
    queueMicrotask(() =>
      this.init.output({
        timestamp: chunk.timestamp,
        numberOfFrames: n,
        copyTo: (dst: Float32Array) => dst.fill(0.5),
        close: () => {},
      }),
    )
  }
  close() {
    this.state = 'closed'
  }
}

describe('VoiceDecoder', () => {
  beforeEach(() => {
    vi.stubGlobal('AudioDecoder', FakeDecoder)
    vi.stubGlobal('EncodedAudioChunk', FakeChunk)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('passes 20 ms frames and skips packets of any other length', async () => {
    const frames: [number, number][] = []
    const skipped: [number, number][] = []
    const d = new VoiceDecoder({
      onFrame: (seq, pcm) => frames.push([seq, pcm.length]),
      onSkip: (seq, samples) => skipped.push([seq, samples]),
    })
    d.decode(10, Uint8Array.of(2)) // 20 ms
    d.decode(12, Uint8Array.of(4)) // 40 ms: not part of the protocol
    d.decode(14, Uint8Array.of(1)) // 10 ms: neither
    d.decode(16, Uint8Array.of(2))
    await new Promise((r) => setTimeout(r, 0))
    expect(frames).toEqual([
      [10, 960],
      [16, 960],
    ])
    expect(skipped).toEqual([
      [12, 1920],
      [14, 480],
    ])
    expect(d.stats).toMatchObject({ decoded: 2, skipped: 2 })
  })
})
