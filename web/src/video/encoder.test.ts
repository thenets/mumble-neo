import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { FakeTransport } from '../net/fakeTransport'
import { FrameReader } from '../net/framing'
import { RateController, SCALE_STEPS, ShareEncoder, fitDims, videoEncoderConfig } from './encoder'
import { readVideoChunk, readVideoUpHeader, type VideoChunk } from './framing'

// ─── fake WebCodecs ─────────────────────────────────────────────────────────

class FakeFrame {
  closed = false
  readonly timestamp: number
  constructor(src?: FakeFrame | null, init?: { timestamp: number }) {
    this.timestamp = init?.timestamp ?? src?.timestamp ?? 0
    live.add(this)
  }
  close() {
    this.closed = true
    live.delete(this)
  }
}
const live = new Set<FakeFrame>()

const encoders: FakeEncoder[] = []
let chunkBytes = 100

class FakeEncoder {
  state = 'unconfigured'
  encodeQueueSize = 0
  readonly configs: VideoEncoderConfig[] = []
  readonly encoded: { key: boolean; ts: number }[] = []
  constructor(readonly init: { output: (c: unknown) => void; error: (e: unknown) => void }) {
    encoders.push(this)
  }
  configure(c: VideoEncoderConfig) {
    this.configs.push(c)
    this.state = 'configured'
  }
  encode(f: FakeFrame, o?: { keyFrame?: boolean }) {
    if (f.closed) throw new Error('encode of a closed frame')
    const key = o?.keyFrame ?? false
    const ts = f.timestamp
    this.encoded.push({ key, ts })
    const n = chunkBytes
    this.init.output({ type: key ? 'key' : 'delta', timestamp: ts, byteLength: n, copyTo: (d: Uint8Array) => d.fill(key ? 1 : 2) })
  }
  close() {
    this.state = 'closed'
  }
}

beforeAll(() => {
  vi.stubGlobal('VideoEncoder', FakeEncoder)
  vi.stubGlobal('VideoFrame', FakeFrame)
})

afterEach(() => {
  encoders.length = 0
  chunkBytes = 100
  live.clear()
})

async function parse(writes: Uint8Array[]): Promise<{ shareId: number; gop: number; frames: VideoChunk[] }> {
  const all = new Uint8Array(writes.reduce((n, w) => n + w.length, 0))
  let off = 0
  for (const w of writes) {
    all.set(w, off)
    off += w.length
  }
  const fr = new FrameReader(new ReadableStream({ start: (c) => (c.enqueue(all), c.close()) }))
  expect(await fr.readByte()).toBe(0x04)
  const h = await readVideoUpHeader(fr)
  const frames: VideoChunk[] = []
  for (;;) {
    const c = await readVideoChunk(fr)
    if (!c) break
    frames.push(c)
  }
  return { ...h, frames }
}

function harness(opts: { maxBitrate?: number; maxFps?: number; maxFrameBytes?: number } = {}) {
  let now = 0
  const t = new FakeTransport()
  const rescales: number[] = []
  const e = new ShareEncoder({
    shareId: 42,
    width: 1280,
    height: 720,
    maxFps: opts.maxFps ?? 30,
    maxBitrate: opts.maxBitrate ?? 2_000_000,
    ...(opts.maxFrameBytes !== undefined ? { maxFrameBytes: opts.maxFrameBytes } : {}),
    openStream: (h, budget) => t.openVideoStream(h, budget),
    onRescale: (r) => rescales.push(r.scale),
    now: () => now,
  })
  return {
    e,
    t,
    rescales,
    /** Offer one frame at time ms. */
    at(ms: number) {
      now = ms
      const f = new FakeFrame(null, { timestamp: 0 })
      e.offer(f as unknown as VideoFrame)
      expect(f.closed).toBe(true)
    },
    /** Frames every 1000/fps ms over [from, to). */
    run(from: number, to: number, fps = 30) {
      for (let ms = from; ms < to; ms += 1000 / fps) this.at(ms)
    },
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('fitDims', () => {
  it('keeps the aspect ratio within the max, even and at least 16', () => {
    expect(fitDims(1920, 1080, 1920, 1080)).toEqual({ width: 1920, height: 1080 })
    expect(fitDims(2560, 1440, 1920, 1080)).toEqual({ width: 1920, height: 1080 })
    expect(fitDims(3000, 1000, 1920, 1080)).toEqual({ width: 1920, height: 640 })
    expect(fitDims(1001, 777, 1920, 1080)).toEqual({ width: 1000, height: 776 })
    expect(fitDims(1920, 1080, 1920, 1080, 0.5)).toEqual({ width: 960, height: 540 })
    expect(fitDims(10, 4, 1920, 1080)).toEqual({ width: 16, height: 16 })
    expect(fitDims(0, 0, 1280, 720)).toEqual({ width: 1280, height: 720 })
    expect(fitDims(1920, 1080, 0, 0)).toEqual({ width: 1920, height: 1080 })
  })

  it('encodes VP9 profile 0 in realtime VBR', () => {
    expect(videoEncoderConfig({ width: 640, height: 360, bitrate: 1e6, framerate: 30 })).toMatchObject({
      codec: 'vp09.00.10.08',
      latencyMode: 'realtime',
      bitrateMode: 'variable',
      width: 640,
      height: 360,
    })
  })
})

describe('RateController', () => {
  it('lowers bitrate, then fps, then resolution; recovers in the reverse order of cost', () => {
    const rc = new RateController(2_000_000, 30)
    const bad = { budgetDrops: 3, fill: 0.9 }
    const good = { budgetDrops: 0, fill: 0 }
    let t = 0
    const changes: string[] = []
    for (let i = 0; i < 30; i++) changes.push(String(rc.sample(bad, (t += 1000))))
    expect(rc.state.bitrate).toBe(200_000)
    expect(rc.state.fps).toBe(5)
    expect(changes.indexOf('scale')).toBeGreaterThan(changes.lastIndexOf('rate'))
    expect(rc.state.scale).toBeGreaterThan(0)
    expect(rc.state.scale).toBeLessThan(SCALE_STEPS.length)
    for (let i = 0; i < 200; i++) rc.sample(good, (t += 1000))
    expect(rc.state).toEqual({ bitrate: 2_000_000, fps: 30, scale: 0 })
  })

  it('treats a QUIC RTT well above the baseline and datagram loss as congestion', () => {
    const rc = new RateController(1_000_000, 30)
    expect(rc.sample({ budgetDrops: 0, fill: 0, rttMs: 40 }, 1000)).toBeNull()
    expect(rc.sample({ budgetDrops: 0, fill: 0, rttMs: 400 }, 2000)).toBe('rate')
    expect(rc.sample({ budgetDrops: 0, fill: 0, loss: 0.2 }, 3000)).toBe('rate')
    expect(rc.state.bitrate).toBe(490_000)
  })
})

describe('ShareEncoder', () => {
  it('starts each GOP on a new 0x04 stream with a keyframe; deltas follow on it', async () => {
    const h = harness()
    h.run(0, 6000)
    await flush()
    expect(h.t.videoUp).toHaveLength(2) // keyframes at 0 and 5 s
    const g1 = await parse(h.t.videoUp[0]!.writes)
    expect(g1).toMatchObject({ shareId: 42, gop: 1 })
    expect(g1.frames[0]!.key).toBe(true)
    expect(g1.frames.slice(1).every((f) => !f.key)).toBe(true)
    expect(g1.frames[1]!.tsUs).toBeGreaterThan(30_000)
    expect(h.t.videoUp[0]!.finished).toBe(true)
    const g2 = await parse(h.t.videoUp[1]!.writes)
    expect(g2.gop).toBe(2)
    expect(g2.frames[0]).toMatchObject({ key: true, tsUs: 0 })
    expect(live.size).toBe(0)
    h.e.close()
  })

  it('paces to the target fps and drops instead of queueing in the encoder', () => {
    const h = harness({ maxFps: 15 })
    h.run(0, 1000, 60)
    expect(encoders[0]!.encoded.length).toBeLessThanOrEqual(16)
    expect(encoders[0]!.encoded.length).toBeGreaterThanOrEqual(14)
    encoders[0]!.encodeQueueSize = 2
    const before = encoders[0]!.encoded.length
    h.run(1000, 1500, 15)
    expect(encoders[0]!.encoded.length).toBe(before)
    expect(h.e.stats().dropped).toBeGreaterThan(0)
    h.e.close()
  })

  it('drops deltas when the stream budget is used up and lowers the bitrate', async () => {
    const h = harness({ maxBitrate: 1_000_000 })
    h.t.videoStall = true
    chunkBytes = 200_000
    h.run(0, 3000)
    const enc = encoders[0]!
    // The budget (96 KiB at the floor) holds the keyframe; the deltas after it were never encoded.
    expect(enc.encoded.length).toBeLessThan(5)
    expect(h.e.stats().dropped).toBeGreaterThan(50)
    expect(enc.configs.at(-1)!.bitrate).toBeLessThan(1_000_000)
    h.e.close()
  })

  it('a KeyframeRequest gives a keyframe at most once a second', () => {
    const h = harness()
    h.run(0, 300)
    h.e.requestKeyframe()
    h.run(300, 1100)
    const keys = encoders[0]!.encoded.filter((e) => e.key)
    expect(keys).toHaveLength(2)
    expect(keys[1]!.ts).toBeGreaterThanOrEqual(1_000_000)
    h.e.close()
  })

  it('a failed stream (STOP_SENDING) or an oversize frame starts a new GOP', async () => {
    const h = harness({ maxFrameBytes: 1000 })
    h.run(0, 1200)
    h.t.videoUp[0]!.stream.reset(0x10) // as if the server reset it
    h.run(1200, 1300)
    expect(h.t.videoUp).toHaveLength(2)
    chunkBytes = 2000
    h.run(1300, 1400)
    chunkBytes = 100
    h.run(1400, 2600)
    expect(h.t.videoUp).toHaveLength(3)
    await flush()
    expect((await parse(h.t.videoUp[2]!.writes)).frames[0]!.key).toBe(true)
    h.e.close()
  })

  it('resets the old GOP stream when it still holds unsent bytes at the next keyframe', async () => {
    const h = harness()
    h.t.videoStall = true
    chunkBytes = 2000
    h.run(0, 5100)
    expect(h.t.videoUp).toHaveLength(2)
    await flush()
    expect(h.t.videoUp[0]!.resetCode).toBe(0x11)
    expect(h.e.stats().superseded).toBe(1)
    h.e.close()
  })
})
