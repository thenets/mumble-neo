import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlaybackIn } from '../contracts/worklet'
import { SpeakerManager } from './speakers'

// WebCodecs does not exist in Node: a fake decoder that "decodes" each packet
// into a frame filled with its first byte, asynchronously (like the real one).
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
  constructor(private readonly init: { output: (d: unknown) => void; error: (e: unknown) => void }) {}
  configure() {
    this.state = 'configured'
  }
  decode(chunk: FakeChunk) {
    const v = chunk.data[0]!
    this.decodeQueueSize++
    setTimeout(() => {
      this.decodeQueueSize--
      if (this.state === 'closed') return
      this.init.output({
        timestamp: chunk.timestamp,
        // A two-byte payload stands for a (non-protocol) 40 ms packet.
        numberOfFrames: chunk.data.length > 1 ? 1920 : 960,
        sampleRate: 48000,
        copyTo: (dst: Float32Array) => dst.fill(v),
        close: () => {},
      })
    }, 5)
  }
  close() {
    this.state = 'closed'
  }
}

function fakePort() {
  const sent: PlaybackIn[] = []
  const port = {
    onmessage: null as unknown,
    postMessage: (m: PlaybackIn) => sent.push(m),
    close: vi.fn(),
    start: () => {},
  }
  return { port: port as unknown as MessagePort, sent }
}

const trace = (sent: PlaybackIn[]) =>
  sent.map((m) => (m.t === 'pcm' ? `p${m.seq}:${m.pcm[0]}` : m.t === 'lost' ? `l${m.seq}` : m.t))

const pkt = (seq: number, v = seq, terminator = false) => ({
  seq,
  payload: terminator ? new Uint8Array(0) : new Uint8Array([v]),
  terminator,
})

describe('SpeakerManager', () => {
  let now = 0
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('AudioDecoder', FakeDecoder)
    vi.stubGlobal('EncodedAudioChunk', FakeChunk)
    now = 0
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const make = (o: Partial<ConstructorParameters<typeof SpeakerManager>[0]> = {}) => {
    const need: number[] = []
    const released: number[] = []
    const spurts: string[] = []
    const m = new SpeakerManager({
      needSpeaker: (s) => need.push(s),
      releaseSpeaker: (s) => released.push(s),
      onSpurt: (s, on) => spurts.push(`${s}:${on}`),
      now: () => now,
      ...o,
    })
    return { m, need, released, spurts }
  }

  it('keeps decoded frames and loss marks in sequence order', () => {
    const { m, need } = make()
    const { port, sent } = fakePort()
    m.receive(7, pkt(0))
    m.attachPort(7, port)
    m.receive(7, pkt(2))
    m.receive(7, pkt(6)) // 4 missing
    m.receive(7, pkt(8)) // two held: 4 declared lost while 0..2 are still decoding
    expect(need).toEqual([7])
    vi.advanceTimersByTime(50)
    expect(trace(sent)).toEqual(['p0:0', 'p2:2', 'l4', 'p6:6', 'p8:8'])
    m.dispose()
  })

  it('buffers until the port is attached, then sends config first', () => {
    const { m } = make()
    m.setPlayout(60, 200)
    m.receive(3, pkt(10))
    m.receive(3, pkt(12))
    m.receive(3, pkt(14, 0, true))
    vi.advanceTimersByTime(50)
    const { port, sent } = fakePort()
    m.attachPort(3, port)
    expect(sent[0]).toEqual({ t: 'config', minMs: 60, maxMs: 200 })
    expect(trace(sent.slice(1))).toEqual(['p10:10', 'p12:12', 'end'])
    m.dispose()
  })

  it('runs every mono frame through the processor, in order, and swaps it live', () => {
    const { m } = make()
    const seen: number[] = []
    const destroyed: number[] = []
    let n = 0
    m.setProcessor((session) => {
      const id = ++n
      return {
        gainDb: 3,
        process: (pcm: Float32Array) => {
          seen.push(pcm[0]!)
          pcm.fill(pcm[0]! * 2)
        },
        destroy: () => destroyed.push(id * 100 + session),
      }
    })
    const { port, sent } = fakePort()
    m.attachPort(4, port)
    m.receive(4, pkt(0, 1))
    m.receive(4, pkt(2, 2))
    vi.advanceTimersByTime(50)
    expect(seen).toEqual([1, 2])
    expect(trace(sent.slice(0))).toEqual(['p0:2', 'p2:4'])
    expect(m.stats()[4]!.levelDb).toBe(3)
    m.setProcessor(null)
    expect(destroyed).toEqual([104])
    expect(m.stats()[4]!.levelDb).toBeUndefined()
    m.receive(4, pkt(4, 3))
    vi.advanceTimersByTime(50)
    expect(trace(sent).at(-1)).toBe('p4:3')
    m.dispose()
  })

  it('reports spurt edges', () => {
    const { m, spurts } = make()
    m.receive(1, pkt(0))
    m.receive(1, pkt(2, 2, true))
    m.receive(1, pkt(50))
    expect(spurts).toEqual(['1:true', '1:false', '1:true'])
    m.dispose()
  })

  it('declares a gap lost after the hold time even with no later packets', () => {
    const { m } = make({ now: () => Date.now() })
    const { port, sent } = fakePort()
    m.attachPort(2, port)
    m.receive(2, pkt(0))
    m.receive(2, pkt(4))
    vi.advanceTimersByTime(25)
    vi.advanceTimersByTime(25)
    expect(trace(sent)).toEqual(['p0:0', 'l2', 'p4:4'])
    m.dispose()
  })

  it('tells the worklet to end when a speaker is removed or replaced', () => {
    const { m } = make()
    const a = fakePort()
    const b = fakePort()
    m.receive(4, pkt(0))
    m.attachPort(4, a.port)
    m.attachPort(4, b.port) // the UI rebuilt the node: the old processor must end
    expect(a.sent.at(-1)).toEqual({ t: 'dispose' })
    m.remove(4)
    expect(b.sent.at(-1)).toEqual({ t: 'dispose' })
    m.dispose()
  })

  it('turns a packet that does not decode to 20 ms into a loss mark', () => {
    const { m } = make()
    const { port, sent } = fakePort()
    m.attachPort(9, port)
    m.receive(9, pkt(0))
    m.receive(9, { seq: 2, payload: new Uint8Array([2, 2]), terminator: false })
    m.receive(9, pkt(4))
    vi.advanceTimersByTime(10) // decoded, well before the decode timeout
    expect(trace(sent)).toEqual(['p0:0', 'l2', 'p4:4'])
    m.dispose()
  })

  it('releases idle speakers', () => {
    const { m, released } = make({ idleMs: 30_000 })
    const { port } = fakePort()
    m.receive(5, pkt(0))
    m.attachPort(5, port)
    now = 29_000
    m.sweep()
    expect(released).toEqual([])
    now = 31_000
    m.sweep()
    expect(released).toEqual([5])
    expect(port.close).toHaveBeenCalled()
    expect(m.has(5)).toBe(false)
    m.dispose()
  })

  it('reset drops buffered audio and tells the worklet', () => {
    const { m } = make()
    const { port, sent } = fakePort()
    m.attachPort(4, port)
    m.receive(4, pkt(0))
    m.receive(4, pkt(2))
    m.reset(4)
    vi.advanceTimersByTime(50)
    expect(trace(sent)).toEqual(['reset'])
    m.receive(4, pkt(100))
    vi.advanceTimersByTime(50)
    expect(trace(sent)).toEqual(['reset', 'p100:100'])
    m.dispose()
  })
})
