import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BITRATE, MIN_BITRATE, PACKET_OVERHEAD_BYTES, VoiceEncoder, bitrateFor, type EncodedVoice } from './encoder'

// WebCodecs does not exist in Node: a fake Opus encoder that emits a 3-byte
// packet per frame after 5 ms, in order, and whose flush() waits for them.
class FakeAudioData {
  readonly timestamp: number
  constructor(init: { timestamp: number }) {
    this.timestamp = init.timestamp
  }
  close() {}
}

const configs: AudioEncoderConfig[] = []
class FakeEncoder {
  state = 'unconfigured'
  private last: Promise<void> = Promise.resolve()
  constructor(private readonly init: { output: (c: unknown) => void }) {}
  configure(c: AudioEncoderConfig) {
    configs.push(c)
    this.state = 'configured'
  }
  encode(d: FakeAudioData) {
    const ts = d.timestamp
    this.last = new Promise((resolve) =>
      setTimeout(() => {
        this.init.output({ timestamp: ts, byteLength: 3, copyTo: (dst: Uint8Array) => dst.set([1, 2, 3]) })
        resolve()
      }, 5),
    )
  }
  flush() {
    return this.last
  }
  close() {
    this.state = 'closed'
  }
}

const frame = () => new Float32Array(960)
const brief = (p: EncodedVoice) => `${p.terminator ? 'T' : 'f'}${p.seq}${p.payload.length ? '' : '.'}`

describe('encoderConfig', () => {
  it('is mono voip by default and stereo music for screen share audio', async () => {
    const { encoderConfig } = await import('./encoder')
    const voice = encoderConfig(40_000)
    expect(voice).toMatchObject({ numberOfChannels: 1, bitrate: 40_000 })
    expect((voice.opus as { application?: string }).application).toBeUndefined()
    const share = encoderConfig(96_000, 2, 'audio')
    expect(share).toMatchObject({ numberOfChannels: 2, bitrate: 96_000, opus: { application: 'audio', signal: 'music', usedtx: false } })
  })
})

describe('bitrateFor', () => {
  it('caps the bitrate by max_bandwidth minus per-packet overhead', () => {
    expect(bitrateFor(40_000, undefined)).toBe(40_000)
    expect(bitrateFor(40_000, 0)).toBe(40_000)
    expect(bitrateFor(40_000, 72_000)).toBe(72_000 - PACKET_OVERHEAD_BYTES * 8 * 50)
    expect(bitrateFor(40_000, 1000)).toBe(MIN_BITRATE)
  })
})

describe('VoiceEncoder', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('AudioEncoder', FakeEncoder)
    vi.stubGlobal('AudioData', FakeAudioData)
    configs.length = 0
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('configures Opus 48k mono 20 ms with FEC and without DTX', () => {
    const e = new VoiceEncoder({ onPacket: () => {}, maxBandwidth: 200_000 })
    e.encode(frame())
    expect(configs[0]).toEqual({
      codec: 'opus',
      sampleRate: 48000,
      numberOfChannels: 1,
      bitrate: DEFAULT_BITRATE,
      opus: { frameDuration: 20000, useinbandfec: true, packetlossperc: 10, usedtx: false },
    })
    e.close()
  })

  it('advances seq by 2 per frame, wrapping at 16 bits', async () => {
    const out: EncodedVoice[] = []
    const e = new VoiceEncoder({ seq: 65532, onPacket: (p) => out.push(p) })
    for (let i = 0; i < 4; i++) e.encode(frame())
    await vi.advanceTimersByTimeAsync(10)
    expect(out.map(brief)).toEqual(['f65532', 'f65534', 'f0', 'f2'])
    e.close()
  })

  it('sends the terminator twice, 20 ms apart, after the last frame', async () => {
    const out: EncodedVoice[] = []
    const e = new VoiceEncoder({ seq: 100, onPacket: (p) => out.push(p) })
    e.encode(frame())
    e.encode(frame())
    e.end()
    await vi.advanceTimersByTimeAsync(6)
    expect(out.map(brief)).toEqual(['f100', 'f102', 'T104.'])
    await vi.advanceTimersByTimeAsync(20)
    expect(out.map(brief)).toEqual(['f100', 'f102', 'T104.', 'T104.'])
    e.end() // already ended: nothing more
    await vi.advanceTimersByTimeAsync(50)
    expect(out).toHaveLength(4)
    e.close()
  })

  it('holds a new spurt back until the previous terminator is out', async () => {
    const out: EncodedVoice[] = []
    const e = new VoiceEncoder({ seq: 0, onPacket: (p) => out.push(p) })
    e.encode(frame())
    e.end()
    e.encode(frame()) // the gate reopened before the flush finished
    e.encode(frame())
    await vi.advanceTimersByTimeAsync(10)
    expect(out.map(brief)).toEqual(['f0', 'T2.', 'f4', 'f6'])
    e.close()
  })

  it('reconfigures when the server cap changes', () => {
    const e = new VoiceEncoder({ onPacket: () => {} })
    e.encode(frame())
    e.setBitrate(undefined, 50_000)
    expect(e.currentBitrate).toBe(50_000 - PACKET_OVERHEAD_BYTES * 400)
    expect(configs.at(-1)!.bitrate).toBe(e.currentBitrate)
    e.close()
  })
})
