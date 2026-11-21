import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { FakeTransport } from '../net/fakeTransport'
import { FrameReader } from '../net/framing'
import {
  PAUSE_PROBE_MS,
  PROBE_CAPACITY_TRUST_MS,
  ShareBucket,
  RESHAPE_SETTLE_MS,
  RateController,
  SCALE_STEPS,
  SEVERE_FILL_S,
  ShareEncoder,
  fitDims,
  intervalStats,
  letterboxRect,
  modeContentHint,
  modeFramerate,
  modeTemporalLayers,
  simulcastPlan,
  supportedTemporalLayers,
  videoEncoderConfig,
  type LayerPlan,
} from './encoder'
import { readVideoChunk, readVideoUpHeader, type VideoChunk } from './framing'
import type { VideoSendStream } from '../net/transport'

// ─── fake WebCodecs ─────────────────────────────────────────────────────────

class FakeFrame {
  closed = false
  readonly timestamp: number
  displayWidth: number
  displayHeight: number
  /** Made from the letterbox canvas (a snapshot of its draw calls). */
  readonly drawn: string[] | null
  constructor(src?: FakeFrame | FakeCanvas | null, init?: { timestamp: number; size?: [number, number] }) {
    this.timestamp = init?.timestamp ?? (src instanceof FakeFrame ? src.timestamp : 0)
    const size = init?.size ?? (src instanceof FakeCanvas ? [src.width, src.height] : src ? [src.displayWidth, src.displayHeight] : [0, 0])
    this.displayWidth = size[0]
    this.displayHeight = size[1]
    this.drawn = src instanceof FakeCanvas ? [...src.calls] : null
    live.add(this)
  }
  close() {
    this.closed = true
    live.delete(this)
  }
}
const live = new Set<FakeFrame>()

class FakeCanvas {
  static made = 0
  readonly calls: string[] = []
  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    FakeCanvas.made++
  }
  getContext() {
    const calls = this.calls
    return {
      fillStyle: '',
      fillRect: (x: number, y: number, w: number, h: number) => calls.push(`fill ${x},${y},${w},${h}`),
      drawImage: (f: FakeFrame, x: number, y: number, w: number, h: number) => {
        if (f.closed) throw new Error('draw of a closed frame')
        calls.push(`draw ${f.displayWidth}x${f.displayHeight} at ${x},${y},${w},${h}`)
      },
    }
  }
}

const encoders: FakeEncoder[] = []
let chunkBytes = 100
/** Keyframes' size when set (else chunkBytes). */
let keyChunkBytes: number | null = null
/** Chunk sizes by the encoder's configured width (overrides the two above when set). */
let sizeFor: ((width: number, key: boolean) => number) | null = null
/** Overrides the temporal layer id the fake encoder reports (null: the L1T3 pattern). */
let forceTid: number | null = null
/** Unsupported scalability modes (isConfigSupported says no). */
let noScalability = false

class FakeEncoder {
  state = 'unconfigured'
  encodeQueueSize = 0
  readonly configs: VideoEncoderConfig[] = []
  readonly encoded: { key: boolean; ts: number; frame: FakeFrame; tid?: number }[] = []
  /** Frames since the last keyframe (the temporal pattern's position). */
  private sinceKey = 0
  constructor(readonly init: { output: (c: unknown, meta?: unknown) => void; error: (e: unknown) => void }) {
    encoders.push(this)
  }
  static async isConfigSupported(c: VideoEncoderConfig) {
    return { supported: !(noScalability && c.scalabilityMode), config: c }
  }
  configure(c: VideoEncoderConfig) {
    this.configs.push(c)
    this.state = 'configured'
  }
  encode(f: FakeFrame, o?: { keyFrame?: boolean }) {
    if (f.closed) throw new Error('encode of a closed frame')
    const key = o?.keyFrame ?? false
    const ts = f.timestamp
    if (key) this.sinceKey = 0
    const mode = this.configs.at(-1)?.scalabilityMode
    // VP9 L1T3: 0 2 1 2 0 2 1 2 ...; L1T2: 0 1 0 1.
    const tid = mode === 'L1T3' ? [0, 2, 1, 2][this.sinceKey % 4]! : mode === 'L1T2' ? this.sinceKey % 2 : undefined
    this.sinceKey++
    this.encoded.push({ key, ts, frame: f, ...(tid !== undefined ? { tid } : {}) })
    const w = this.configs.at(-1)?.width ?? 0
    const n = sizeFor ? sizeFor(w, key) : key && keyChunkBytes !== null ? keyChunkBytes : chunkBytes
    const meta = tid !== undefined ? { svc: { temporalLayerId: forceTid ?? tid } } : undefined
    this.init.output({ type: key ? 'key' : 'delta', timestamp: ts, byteLength: n, copyTo: (d: Uint8Array) => d.fill(key ? 1 : 2) }, meta)
  }
  close() {
    this.state = 'closed'
  }
}

beforeAll(() => {
  vi.stubGlobal('VideoEncoder', FakeEncoder)
  vi.stubGlobal('VideoFrame', FakeFrame)
  vi.stubGlobal('OffscreenCanvas', FakeCanvas)
})

afterEach(() => {
  encoders.length = 0
  chunkBytes = 100
  keyChunkBytes = null
  sizeFor = null
  forceTid = null
  noScalability = false
  live.clear()
})

async function parse(writes: Uint8Array[]): Promise<{ shareId: number; layer: number; gop: number; frames: VideoChunk[] }> {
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
  const reshapes: [number, number][] = []
  const e = new ShareEncoder({
    shareId: 42,
    width: 1280,
    height: 720,
    maxFps: opts.maxFps ?? 30,
    maxBitrate: opts.maxBitrate ?? 2_000_000,
    ...(opts.maxFrameBytes !== undefined ? { maxFrameBytes: opts.maxFrameBytes } : {}),
    openStream: (h, budget) => t.openVideoStream(h, budget),
    onRescale: (r) => rescales.push(r.scale),
    onReshape: (w, h) => reshapes.push([w, h]),
    now: () => now,
  })
  return {
    e,
    t,
    rescales,
    reshapes,
    /** Source size of the frames offered (0 x 0: unknown). */
    size: [0, 0] as [number, number],
    /** Offer one frame at time ms. */
    at(ms: number) {
      now = ms
      const f = new FakeFrame(null, { timestamp: 0, size: this.size })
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

describe('letterboxRect', () => {
  it('fits a source of another shape inside the coded size, centred on even offsets', () => {
    // Portrait window in a landscape share: pillarbox.
    expect(letterboxRect(1080, 1920, 1920, 1080)).toEqual({ x: 656, y: 0, width: 608, height: 1080 })
    // Wider than the share: letterbox.
    expect(letterboxRect(2560, 1080, 1280, 720)).toEqual({ x: 0, y: 90, width: 1280, height: 540 })
    // Same shape at any size, or off by rounding only: no bars.
    expect(letterboxRect(3840, 2160, 1280, 720)).toBeNull()
    expect(letterboxRect(1001, 777, 1000, 776)).toBeNull()
    expect(letterboxRect(0, 0, 1280, 720)).toBeNull()
  })
})

describe('RateController', () => {
  const bad = { budgetDrops: 3, fill: 0.9 }
  const good = { budgetDrops: 0, fill: 0 }

  it('high quality: never above 5 fps; lowers bitrate, then fps 5 -> 3 -> 2 -> 1, then resolution; recovers in reverse', () => {
    const rc = new RateController(2_000_000, 30, undefined, 'quality')
    expect(rc.state).toEqual({ bitrate: 2_000_000, fps: 5, scale: 0 })
    let t = 0
    const log: { change: string | null; fps: number; bitrate: number; scale: number }[] = []
    for (let i = 0; i < 40; i++) {
      const change = rc.sample(bad, (t += 1000))
      log.push({ change, ...rc.state })
    }
    expect(rc.state.bitrate).toBe(200_000)
    expect(rc.state.fps).toBe(1)
    // The fps steps come only once the bitrate is at its floor, and in order.
    const fpsSeen = [...new Set(log.map((l) => l.fps))]
    expect(fpsSeen).toEqual([5, 3, 2, 1])
    const firstFpsDrop = log.findIndex((l) => l.fps < 5)
    expect(log[firstFpsDrop]!.bitrate).toBe(200_000)
    // Resolution is the last resort: no scale step before fps reached 1.
    const firstScale = log.findIndex((l) => l.change === 'scale')
    expect(firstScale).toBeGreaterThan(log.findIndex((l) => l.fps === 1))
    expect(rc.state.scale).toBeGreaterThan(0)
    expect(rc.state.scale).toBeLessThan(SCALE_STEPS.length)
    expect(log.every((l) => l.fps <= 5)).toBe(true)
    for (let i = 0; i < 200; i++) {
      rc.sample(good, (t += 1000))
      expect(rc.state.fps).toBeLessThanOrEqual(5)
    }
    expect(rc.state).toEqual({ bitrate: 2_000_000, fps: 5, scale: 0 })
  })

  it('high quality: a carried-over rate state above 5 fps is clamped to 5', () => {
    const rc = new RateController(2_000_000, 30, { bitrate: 1_000_000, fps: 30, scale: 1 }, 'quality')
    expect(rc.state).toEqual({ bitrate: 1_000_000, fps: 5, scale: 1 })
    expect(new RateController(2_000_000, 3, undefined, 'quality').state.fps).toBe(3)
  })

  it('fast: holds the frame rate; lowers bitrate, then resolution; recovers bitrate, then resolution', () => {
    const rc = new RateController(2_000_000, 30, undefined, 'fast')
    let t = 0
    const changes: string[] = []
    for (let i = 0; i < 40; i++) {
      changes.push(String(rc.sample(bad, (t += 1000))))
      expect(rc.state.fps).toBe(30)
    }
    expect(rc.state.bitrate).toBe(200_000)
    expect(changes.indexOf('scale')).toBeGreaterThan(changes.lastIndexOf('rate'))
    expect(rc.state.scale).toBe(SCALE_STEPS.length - 1)
    for (let i = 0; i < 200; i++) {
      rc.sample(good, (t += 1000))
      expect(rc.state.fps).toBe(30)
    }
    expect(rc.state).toEqual({ bitrate: 2_000_000, fps: 30, scale: 0 })
    // A carried-over lower fps (another mode's) comes back to the declared rate.
    expect(new RateController(2_000_000, 30, { bitrate: 500_000, fps: 5, scale: 0 }, 'fast').state.fps).toBe(30)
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

  it('letterboxes a source whose shape changed, without a new GOP, and passes matching frames through', async () => {
    const h = harness()
    FakeCanvas.made = 0
    h.size = [1920, 1080]
    h.run(0, 500)
    expect(FakeCanvas.made).toBe(0) // same shape: straight to the encoder
    h.size = [1080, 1920] // the shared window turned portrait
    h.run(500, 1500)
    h.size = [1600, 900] // back to 16:9 at another size: scaled, no bars
    h.run(1500, 2000)
    const enc = encoders[0]!
    expect(enc.configs).toHaveLength(1)
    expect(FakeCanvas.made).toBe(1)
    const st = h.e.stats()
    expect(st.letterboxed).toBeGreaterThanOrEqual(28)
    expect(st.letterboxed).toBeLessThanOrEqual(31)
    expect(st.width).toBe(1280)
    expect(st.sourceWidth).toBe(1600)
    // One GOP throughout: the viewers never wait for a keyframe.
    expect(enc.encoded.filter((e) => e.key)).toHaveLength(1)
    expect(h.t.videoUp).toHaveLength(1)
    expect(live.size).toBe(0)
    h.e.close()
  })

  it('draws the bars once and the picture centred, at its own aspect', () => {
    let last: FakeFrame | null = null
    vi.stubGlobal('VideoFrame', class extends FakeFrame {
      constructor(src?: FakeFrame | FakeCanvas | null, init?: { timestamp: number; size?: [number, number] }) {
        super(src, init)
        if (src instanceof FakeCanvas) last = this
      }
    })
    try {
      const h = harness()
      h.size = [720, 1280]
      h.run(0, 100)
      expect(last!.drawn).toEqual([
        'fill 0,0,1280,720',
        'draw 720x1280 at 436,0,405,720',
        'draw 720x1280 at 436,0,405,720',
        'draw 720x1280 at 436,0,405,720',
      ])
      expect([last!.displayWidth, last!.displayHeight]).toEqual([1280, 720])
      h.e.close()
    } finally {
      vi.stubGlobal('VideoFrame', FakeFrame)
    }
  })

  it('asks to share again at the new shape once it has settled, once per shape', () => {
    const h = harness()
    h.size = [1280, 720]
    h.run(0, 3000)
    expect(h.reshapes).toEqual([])
    h.size = [800, 800]
    h.run(3000, 3000 + RESHAPE_SETTLE_MS - 100)
    h.size = [1000, 1000] // still being resized: the clock starts again
    h.run(3000 + RESHAPE_SETTLE_MS - 100, 3000 + 2 * RESHAPE_SETTLE_MS - 200)
    expect(h.reshapes).toEqual([])
    h.run(3000 + 2 * RESHAPE_SETTLE_MS - 200, 10_000)
    expect(h.reshapes).toEqual([[1000, 1000]])
    h.e.close()
  })
})

describe('share modes', () => {
  it('declare 5 fps (quality) or 30 capped by the server (fast); a still capture does not cap fast', () => {
    expect(modeFramerate('quality', 30, 30)).toBe(5)
    expect(modeFramerate('quality', 3, 30)).toBe(3)
    expect(modeFramerate('quality', 0, 0)).toBe(5)
    expect(modeFramerate('fast', 30, 30)).toBe(30)
    expect(modeFramerate('fast', 60, 60)).toBe(30)
    expect(modeFramerate('fast', 20, 30)).toBe(20)
    expect(modeFramerate('fast', 0, 0)).toBe(30)
    expect(modeFramerate('fast', 30, 24)).toBe(24)
    // A capture reporting 5 fps (constrained for high quality, say): the clock fills in.
    expect(modeFramerate('fast', 30, 5)).toBe(30)
  })

  it('hint detail for quality and motion for fast, on the encoder config', () => {
    expect(modeContentHint('quality')).toBe('detail')
    expect(modeContentHint('fast')).toBe('motion')
    const c = videoEncoderConfig({ width: 640, height: 360, bitrate: 1e6, framerate: 30, contentHint: 'motion' }) as VideoEncoderConfig & { contentHint?: string }
    expect(c.contentHint).toBe('motion')
  })
})

/** A ShareEncoder on a frame clock, with manual time and timers. */
function clocked(opts: { mode?: 'fast' | 'quality'; maxBitrate?: number } = {}) {
  let now = 0
  let seq = 0
  const timers = new Map<number, { at: number; f: () => void }>()
  const t = new FakeTransport()
  const e = new ShareEncoder({
    shareId: 7,
    width: 1280,
    height: 720,
    maxFps: 30,
    maxBitrate: opts.maxBitrate ?? 2_000_000,
    mode: opts.mode ?? 'fast',
    pacing: 'clock',
    openStream: (h, budget) => t.openVideoStream(h, budget),
    now: () => now,
    setTimer: (f, ms) => {
      timers.set(++seq, { at: now + ms, f })
      return seq
    },
    clearTimer: (h) => void timers.delete(h as number),
  })
  const to = (ms: number) => {
    for (;;) {
      let next: [number, { at: number; f: () => void }] | null = null
      for (const x of timers) if (x[1].at <= ms && (!next || x[1].at < next[1].at)) next = x
      if (!next) break
      timers.delete(next[0])
      now = Math.max(now, next[1].at)
      next[1].f()
    }
    now = ms
  }
  return {
    e,
    t,
    to,
    timers,
    offer(ms: number) {
      to(ms)
      e.offer(new FakeFrame(null, { timestamp: 0, size: [1280, 720] }) as unknown as VideoFrame)
    },
  }
}

describe('ShareEncoder: the fast frame clock', () => {
  it('encodes an irregular capture at an even 30 fps, timestamps on the grid, repeating the last frame when idle', () => {
    const h = clocked()
    // Bursts and pauses, as a screen capture delivers them.
    for (const ms of [0, 2, 4, 6, 8, 100, 101, 102, 450, 451, 900, 905, 910]) h.offer(ms)
    h.to(2000)
    const enc = encoders[0]!
    const ts = enc.encoded.map((x) => x.ts)
    expect(ts.length).toBeGreaterThanOrEqual(60)
    expect(ts.length).toBeLessThanOrEqual(61)
    const gaps = ts.slice(1).map((x, i) => x - ts[i]!)
    for (const g of gaps) expect(Math.abs(g - 1e6 / 30)).toBeLessThanOrEqual(1)
    const st = h.e.stats()
    expect(st.mode).toBe('fast')
    expect(st.targetFps).toBe(30)
    expect(st.repeated).toBeGreaterThan(40)
    expect(st.sendJitterMs).toBeLessThan(0.5)
    expect(st.sendIntervalMs).toBeCloseTo(1000 / 30, 1)
    expect(st.slotLateJitterMs).toBeLessThan(0.5)
    expect(st.offGridMs).toBeLessThan(0.01)
    expect(enc.configs[0]).toMatchObject({ framerate: 30, contentHint: 'motion' })
    h.e.close()
    // Every captured frame and every clone handed to the encoder is closed.
    expect(live.size).toBe(0)
  })

  it('a slot lost to the encoder queue is a drop: no catch-up burst afterwards', () => {
    const h = clocked()
    h.offer(0)
    h.to(500)
    const enc = encoders[0]!
    const before = enc.encoded.length
    enc.encodeQueueSize = 5
    h.to(800)
    expect(enc.encoded.length).toBe(before)
    enc.encodeQueueSize = 0
    h.to(1000)
    const ts = enc.encoded.map((x) => x.ts)
    const gaps = ts.slice(1).map((x, i) => x - ts[i]!)
    // Nothing closer than one slot; the stall is one long gap, then the cadence resumes.
    for (const g of gaps) expect(g).toBeGreaterThanOrEqual(1e6 / 30 - 1)
    expect(Math.max(...gaps)).toBeGreaterThan(250_000)
    expect(h.e.stats().dropped).toBeGreaterThanOrEqual(8)
    h.e.close()
    expect(live.size).toBe(0)
  })

  it('a congested link lowers the bitrate but never the frame rate', async () => {
    const h = clocked()
    h.t.videoStall = true
    chunkBytes = 20_000
    h.offer(0)
    for (let ms = 0; ms < 20_000; ms += 250) h.to(ms)
    await flush()
    const st = h.e.stats()
    expect(st.targetBitrate).toBeLessThan(2_000_000)
    expect(st.targetFps).toBe(30)
    expect(encoders[0]!.configs.every((c) => c.framerate === 30)).toBe(true)
    h.e.close()
  })
})

describe('ShareEncoder: high quality', () => {
  it('never encodes faster than 5 fps, even from a 60 fps capture, with contentHint detail', () => {
    let now = 0
    const t = new FakeTransport()
    const e = new ShareEncoder({
      shareId: 1,
      width: 1280,
      height: 720,
      maxFps: 30,
      maxBitrate: 2_000_000,
      mode: 'quality',
      openStream: (hd, b) => t.openVideoStream(hd, b),
      now: () => now,
    })
    for (now = 0; now < 3000; now += 1000 / 60) e.offer(new FakeFrame(null, { timestamp: 0, size: [1280, 720] }) as unknown as VideoFrame)
    const enc = encoders[0]!
    expect(enc.encoded.length).toBeGreaterThanOrEqual(14)
    expect(enc.encoded.length).toBeLessThanOrEqual(16)
    const ts = enc.encoded.map((x) => x.ts)
    for (const g of ts.slice(1).map((x, i) => x - ts[i]!)) expect(g).toBeGreaterThanOrEqual(0.85 * 200_000)
    // Below the declared budget: headroom for VBR overshoot and keyframes in the server's bucket.
    expect(enc.configs[0]).toMatchObject({ framerate: 5, contentHint: 'detail', bitrate: 1_700_000 })
    expect(e.stats().mode).toBe('quality')
    e.close()
  })
})

describe('intervalStats', () => {
  it('mean and standard deviation of the gaps', () => {
    expect(intervalStats([])).toEqual({ mean: 0, stddev: 0 })
    expect(intervalStats([0, 10, 20, 30])).toEqual({ mean: 10, stddev: 0 })
    const r = intervalStats([0, 10, 30])
    expect(r.mean).toBe(15)
    expect(r.stddev).toBeCloseTo(5, 6)
  })
})

// ─── layers ─────────────────────────────────────────────────────────────────

describe('simulcastPlan', () => {
  it('adds a layer fitted into 1280x720 above it, with a quarter of the budget', () => {
    expect(simulcastPlan(1920, 1080, 4_000_000)).toEqual([
      { width: 1920, height: 1080, bitrate: 3_000_000 },
      { width: 1280, height: 720, bitrate: 1_000_000 },
    ])
    expect(simulcastPlan(2560, 1080, 2_500_001)).toEqual([
      { width: 2560, height: 1080, bitrate: 1_875_001 },
      { width: 1280, height: 540, bitrate: 625_000 },
    ])
    expect(simulcastPlan(1440, 900, 1_000_000)[1]).toEqual({ width: 1152, height: 720, bitrate: 250_000 })
    // The sum never exceeds the budget.
    for (const b of [1, 999, 2_500_000, 3_333_333]) {
      const p = simulcastPlan(1920, 1080, b)
      expect(p[0]!.bitrate + p[1]!.bitrate).toBe(b)
    }
  })

  it('keeps one layer at 1280x720 or below, and when the small one would barely be smaller', () => {
    expect(simulcastPlan(1280, 720, 1e6)).toEqual([{ width: 1280, height: 720, bitrate: 1e6 }])
    // Portrait of the same pixel count does not fit the box: fitted into it by height.
    expect(simulcastPlan(720, 1280, 1e6)[1]).toMatchObject({ width: 404, height: 720 })
    expect(simulcastPlan(1366, 768, 1e6)).toHaveLength(1) // 1280x718: 88% of the pixels
    expect(simulcastPlan(1300, 16, 1e6)).toHaveLength(1) // could not be smaller in both
    expect(simulcastPlan(1080, 1920, 1e6)[1]).toMatchObject({ width: 404, height: 720 })
  })
})

describe('temporal layers', () => {
  it('neither mode asks for temporal layers (they cost 2-3x on screen content); the config carries a scalability mode when asked', async () => {
    expect(modeTemporalLayers('fast')).toBe(1)
    expect(modeTemporalLayers('quality')).toBe(1)
    expect(videoEncoderConfig({ width: 640, height: 360, bitrate: 1e6, framerate: 30, temporalLayers: 3 }).scalabilityMode).toBe('L1T3')
    expect(videoEncoderConfig({ width: 640, height: 360, bitrate: 1e6, framerate: 30, temporalLayers: 1 }).scalabilityMode).toBeUndefined()
    const c = { width: 640, height: 360, bitrate: 1e6, framerate: 30, temporalLayers: 3 }
    expect(await supportedTemporalLayers(c)).toBe(3)
    noScalability = true
    expect(await supportedTemporalLayers(c)).toBe(1)
    expect(await supportedTemporalLayers({ ...c, temporalLayers: 1 })).toBe(1)
  })
})

describe('RateController: simulcast', () => {
  const bad = { budgetDrops: 3, fill: 0.9 }
  const good = { budgetDrops: 0, fill: 0 }

  it('lowers layer 0 to its floor, then pauses it, then lowers the small layer; never rescales', () => {
    const rc = new RateController(3_000_000, 30, undefined, 'fast', 1_000_000)
    expect(rc.state).toEqual({ bitrate: 3_000_000, fps: 30, scale: 0, small: 1_000_000, paused: false })
    let t = 0
    const log: { change: string | null; bitrate: number; small: number; paused: boolean }[] = []
    for (let i = 0; i < 30; i++) {
      const change = rc.sample(bad, (t += 1000))
      log.push({ change, bitrate: rc.state.bitrate, small: rc.state.small!, paused: rc.state.paused! })
    }
    const pausedAt = log.findIndex((l) => l.paused)
    expect(pausedAt).toBeGreaterThan(0)
    // Layer 0 reached its floor (10%) before the pause, the small layer untouched until then.
    expect(log[pausedAt - 1]!.bitrate).toBe(300_000)
    expect(log.slice(0, pausedAt + 1).every((l) => l.small === 1_000_000)).toBe(true)
    // One more second at the floor before pausing.
    expect(log[pausedAt - 1]!.change).toBeNull()
    expect(rc.state.small).toBe(100_000)
    expect(log.every((l) => l.change !== 'scale')).toBe(true)
    expect(rc.state.scale).toBe(0)
  })

  it('recovers the small layer, then probes layer 0 after a quiet period, from its floor; backs off when it fails again', () => {
    const rc = new RateController(3_000_000, 30, undefined, 'fast', 1_000_000)
    let t = 0
    while (!rc.state.paused) rc.sample(bad, (t += 1000))
    const pausedAt = t
    for (let i = 0; i < 5; i++) rc.sample(bad, (t += 1000))
    let resumedAt = -1
    for (let i = 0; i < 60 && resumedAt < 0; i++) {
      rc.sample(good, (t += 1000))
      if (!rc.state.paused) resumedAt = t
    }
    expect(resumedAt).toBeGreaterThanOrEqual(pausedAt + PAUSE_PROBE_MS)
    expect(rc.state.small).toBe(1_000_000) // the small layer came back first
    expect(rc.state.bitrate).toBe(300_000)
    // It fails again at once: paused, and the next probe waits twice as long.
    while (!rc.state.paused) rc.sample(bad, (t += 1000))
    const paused2 = t
    let resumed2 = -1
    for (let i = 0; i < 120 && resumed2 < 0; i++) {
      rc.sample(good, (t += 1000))
      if (!rc.state.paused) resumed2 = t
    }
    expect(resumed2 - paused2).toBeGreaterThanOrEqual(2 * PAUSE_PROBE_MS)
    // A clean link from there: layer 0 climbs back to its ceiling.
    for (let i = 0; i < 200; i++) rc.sample(good, (t += 1000))
    expect(rc.state).toMatchObject({ bitrate: 3_000_000, small: 1_000_000, paused: false })
  })

  it('keeps layer 0 paused while the small layer alone still keeps a frame queued (the 1.5M uplink step), and probes it once the queue empties', () => {
    // screenshare-net's uplink phase: 10M for 15 s, 1.5M for 25 s, then 10M.
    // On 1.5M only the small layer (~1.1 Mbit/s) fits: with layer 0 paused,
    // every sample still finds about one frame of it waiting (0.03-0.045 s
    // at its rate, just under the 0.05 "clean" mark), and its keyframe
    // every 2 s a bit more. That is a link with no room for layer 0's floor
    // on top; resuming it there only fills the queue and pauses it again.
    const rc = new RateController(4_000_000, 30, undefined, 'fast', 1_100_000)
    let t = 0
    for (; t < 15_000; ) rc.sample(good, (t += 1000))
    expect(rc.state.paused).toBe(false)
    // The drop: seconds of video stuck in the streams, two samples running.
    while (!rc.state.paused && t < 25_000) rc.sample({ budgetDrops: 0, fill: 1.5 }, (t += 1000))
    expect(rc.state.paused).toBe(true)
    expect(rc.state.small).toBe(1_100_000)
    const saturated = [0.12, 0.04, 0.035, 0.045]
    const resumedAt: number[] = []
    for (let i = 0; t < 40_000; i++) {
      rc.sample({ budgetDrops: 0, fill: saturated[i % saturated.length]!, growth: 0 }, (t += 1000))
      if (!rc.state.paused) resumedAt.push(t)
    }
    expect(resumedAt).toEqual([])
    expect(rc.state.paused).toBe(true)
    // Back on 10M: the queue empties between frames, and layer 0 is probed again.
    let probed = -1
    for (let i = 0; i < 20 && probed < 0; i++) {
      rc.sample(good, (t += 1000))
      if (!rc.state.paused) probed = t
    }
    expect(probed).toBeGreaterThan(40_000)
    expect(probed - 40_000).toBeLessThanOrEqual(PAUSE_PROBE_MS)
    expect(rc.state.bitrate).toBe(400_000)
  })

  it('does not probe layer 0 on a link measured to carry only the small layer, even through a run of empty samples', () => {
    // The 1.5M uplink step again, now with the throughput the transport took
    // each second. While the streams were backed up (the drop) it measured
    // the link: ~1.4 Mbit/s, short of the small layer (1.1M) plus layer 0's
    // floor (0.4M). An empty queue three samples running happens by chance
    // there; it is no evidence of room for layer 0.
    const rc = new RateController(4_000_000, 30, undefined, 'fast', 1_100_000)
    let t = 0
    for (; t < 15_000; ) rc.sample({ budgetDrops: 0, fill: 0, throughput: 5_000_000 }, (t += 1000))
    while (!rc.state.paused && t < 25_000) rc.sample({ budgetDrops: 0, fill: 1.5, throughput: 1_400_000 }, (t += 1000))
    expect(rc.state.paused).toBe(true)
    const pausedAt = t
    // The rest of the step: the queue drains, the small layer is all that is sent.
    const resumedAt: number[] = []
    for (; t < 40_000; ) {
      rc.sample({ budgetDrops: 0, fill: 0, growth: 0, throughput: 1_050_000 }, (t += 1000))
      if (!rc.state.paused) resumedAt.push(t)
    }
    expect(t - pausedAt).toBeGreaterThan(PAUSE_PROBE_MS + 3000)
    expect(resumedAt).toEqual([])
    // The measurement goes stale: layer 0 is probed again (the link may have recovered).
    let probed = -1
    for (let i = 0; i < 30 && probed < 0; i++) {
      rc.sample({ budgetDrops: 0, fill: 0, throughput: 1_100_000 }, (t += 1000))
      if (!rc.state.paused) probed = t
    }
    expect(probed).toBeGreaterThan(0)
    expect(probed - pausedAt).toBeLessThanOrEqual(PROBE_CAPACITY_TRUST_MS + 1000)
  })

  it('probes layer 0 at once when the measured throughput shows room for the small layer plus its floor', () => {
    const rc = new RateController(4_000_000, 30, undefined, 'fast', 1_100_000)
    let t = 0
    // Backed up, but the link carried 2.5 Mbit/s: enough for 1.1M + 0.4M with a margin.
    while (!rc.state.paused) rc.sample({ budgetDrops: 0, fill: 1.5, throughput: 2_500_000 }, (t += 1000))
    const pausedAt = t
    let probed = -1
    for (let i = 0; i < 20 && probed < 0; i++) {
      rc.sample({ budgetDrops: 0, fill: 0, throughput: 1_100_000 }, (t += 1000))
      if (!rc.state.paused) probed = t
    }
    expect(probed - pausedAt).toBeGreaterThanOrEqual(PAUSE_PROBE_MS)
    expect(probed - pausedAt).toBeLessThanOrEqual(PAUSE_PROBE_MS + 3000)
  })

  it('a probe that re-congests at once backs off, even when the pause itself comes late', () => {
    const rc = new RateController(3_000_000, 30, undefined, 'fast', 1_000_000)
    let t = 0
    while (!rc.state.paused) rc.sample(bad, (t += 1000))
    for (let i = 0; i < 60 && rc.state.paused; i++) rc.sample(good, (t += 1000))
    expect(rc.state.paused).toBe(false)
    const resumedAt = t
    // A marginal link: congested every other second, never two in a row, so
    // layer 0 at its floor is not paused by the floor rule until much later.
    for (let i = 0; t - resumedAt < 12_000; i++) rc.sample(i % 2 === 0 ? bad : good, (t += 1000))
    expect(rc.state.paused).toBe(false)
    while (!rc.state.paused) rc.sample(bad, (t += 1000))
    const paused2 = t
    let resumed2 = -1
    for (let i = 0; i < 120 && resumed2 < 0; i++) {
      rc.sample(good, (t += 1000))
      if (!rc.state.paused) resumed2 = t
    }
    expect(resumed2 - paused2).toBeGreaterThanOrEqual(2 * PAUSE_PROBE_MS)
    // And again: the wait keeps doubling, up to its cap.
    while (!rc.state.paused) rc.sample(bad, (t += 1000))
    const paused3 = t
    let resumed3 = -1
    for (let i = 0; i < 120 && resumed3 < 0; i++) {
      rc.sample(good, (t += 1000))
      if (!rc.state.paused) resumed3 = t
    }
    expect(resumed3 - paused3).toBeGreaterThanOrEqual(4 * PAUSE_PROBE_MS)
    // A probe that holds resets the wait.
    for (let i = 0; i < 30; i++) rc.sample(good, (t += 1000))
    while (!rc.state.paused) rc.sample(bad, (t += 1000))
    const paused4 = t
    let resumed4 = -1
    for (let i = 0; i < 120 && resumed4 < 0; i++) {
      rc.sample(good, (t += 1000))
      if (!rc.state.paused) resumed4 = t
    }
    expect(resumed4 - paused4).toBeLessThan(2 * PAUSE_PROBE_MS)
  })

  it('severe congestion (a second of video stuck, two samples running) pauses layer 0 at once, then halves the small layer', () => {
    const rc = new RateController(3_000_000, 30, undefined, 'fast', 1_000_000)
    let t = 0
    const severe = { budgetDrops: 5, fill: SEVERE_FILL_S + 0.1 }
    // A mild backlog: the usual 30% step.
    expect(rc.sample(bad, (t += 1000))).toBe('rate')
    expect(rc.state).toMatchObject({ bitrate: 2_100_000, paused: false })
    // One sample with a second backed up (a keyframe passing through looks
    // the same): still the usual step.
    expect(rc.sample(severe, (t += 1000))).toBe('rate')
    expect(rc.state).toMatchObject({ bitrate: 1_470_000, paused: false })
    // Still backed up a second later: the uplink fell far below the target.
    expect(rc.sample(severe, (t += 1000))).toBe('rate')
    expect(rc.state).toMatchObject({ paused: true, bitrate: 300_000, small: 1_000_000 })
    expect(rc.sample({ budgetDrops: 5, fill: 1.5 }, (t += 1000))).toBe('rate')
    expect(rc.state.small).toBe(500_000)
    // Recovery is the usual one: the small layer first, then a probe of layer 0 from its floor.
    let resumedAt = -1
    for (let i = 0; i < 60 && resumedAt < 0; i++) {
      rc.sample(good, (t += 1000))
      if (!rc.state.paused) resumedAt = t
    }
    expect(resumedAt).toBeGreaterThan(0)
    expect(rc.state).toMatchObject({ small: 1_000_000, bitrate: 300_000 })
  })

  it('severe congestion on a single layer halves the bitrate instead of the 30% step', () => {
    const rc = new RateController(2_000_000, 30, undefined, 'fast')
    expect(rc.sample({ budgetDrops: 5, fill: 2 }, 1000)).toBe('rate')
    expect(rc.state.bitrate).toBe(1_400_000)
    expect(rc.sample({ budgetDrops: 5, fill: 2 }, 2000)).toBe('rate')
    expect(rc.state.bitrate).toBe(700_000)
  })

  it('high quality keyframes filling the streams for seconds do not pause layer 0 at once', () => {
    const rc = new RateController(3_000_000, 30, undefined, 'quality', 1_000_000)
    let t = 0
    // A keyframe every sample, each over a second at the bitrate: the usual 30% steps, no pause.
    expect(rc.sample({ budgetDrops: 0, fill: 1.5 }, (t += 1000))).toBe('rate')
    expect(rc.sample({ budgetDrops: 0, fill: 1.5 }, (t += 1000))).toBe('rate')
    expect(rc.state).toMatchObject({ bitrate: 1_470_000, paused: false })
  })

  it('a resumed layer 0 whose keyframe briefly fills the streams is not paused again by it', () => {
    const rc = new RateController(3_000_000, 30, undefined, 'fast', 1_000_000)
    let t = 0
    while (!rc.state.paused) rc.sample(bad, (t += 1000))
    for (let i = 0; i < 60 && rc.state.paused; i++) rc.sample(good, (t += 1000))
    expect(rc.state.paused).toBe(false)
    // The resume keyframe: two seconds' worth of fill at the floor's rate, gone by the next sample.
    rc.sample({ budgetDrops: 0, fill: 2 }, (t += 1000))
    rc.sample(good, (t += 1000))
    expect(rc.state.paused).toBe(false)
  })

  it('high quality simulcast lowers the fps only after both layers gave way', () => {
    const rc = new RateController(3_000_000, 30, undefined, 'quality', 1_000_000)
    let t = 0
    for (let i = 0; i < 40; i++) {
      rc.sample(bad, (t += 1000))
      if (rc.state.fps < 5) {
        expect(rc.state.paused).toBe(true)
        expect(rc.state.small).toBe(100_000)
      }
    }
    expect(rc.state.fps).toBe(1)
  })
})

/** A ShareEncoder of the given layers on a frame clock, with manual time; stalls streams of the layers in `stall`. */
function layered(opts: {
  layers: LayerPlan[]
  temporalLayers?: number
  mode?: 'fast' | 'quality'
  maxBitrate?: number
  bucket?: { bitsPerSecond: number; maxFrameBytes: number }
  open?: (h: Uint8Array<ArrayBuffer>, budget: number) => VideoSendStream | null
}) {
  let now = 0
  let seq = 0
  const timers = new Map<number, { at: number; f: () => void }>()
  const t = new FakeTransport()
  const stall = new Set<number>()
  const layerOf = new Map<unknown, number>()
  const top = opts.layers[0]!
  const e = new ShareEncoder({
    shareId: 3,
    width: top.width,
    height: top.height,
    maxFps: 30,
    maxBitrate: opts.maxBitrate ?? opts.layers.reduce((a, l) => a + l.bitrate, 0),
    layers: opts.layers,
    temporalLayers: opts.temporalLayers ?? 1,
    mode: opts.mode ?? 'fast',
    pacing: 'clock',
    ...(opts.bucket ? { bucket: opts.bucket } : {}),
    openStream: (h, budget) => {
      if (opts.open) return opts.open(h, budget)
      t.videoStall = stall.has(h[5]!)
      const s = t.openVideoStream(h, budget)
      layerOf.set(t.videoUp.at(-1), h[5]!)
      return s
    },
    now: () => now,
    setTimer: (f, ms) => {
      timers.set(++seq, { at: now + ms, f })
      return seq
    },
    clearTimer: (h) => void timers.delete(h as number),
  })
  const to = (ms: number) => {
    for (;;) {
      let next: [number, { at: number; f: () => void }] | null = null
      for (const x of timers) if (x[1].at <= ms && (!next || x[1].at < next[1].at)) next = x
      if (!next) break
      timers.delete(next[0])
      now = Math.max(now, next[1].at)
      next[1].f()
    }
    now = ms
  }
  const streams = async (layer: number) => {
    const out = []
    for (const v of t.videoUp) {
      if (layerOf.get(v) !== layer) continue
      out.push({ ...(await parse(v.writes)), up: v })
    }
    return out
  }
  /** Like to(), letting the transport take the bytes every 50 ms. */
  const run = async (ms: number) => {
    while (now < ms) {
      to(Math.min(ms, now + 50))
      await flush()
    }
  }
  return {
    e,
    t,
    to,
    run,
    stall,
    streams,
    upOf: (layer: number) => t.videoUp.filter((v) => layerOf.get(v) === layer),
    offer(ms: number) {
      to(ms)
      e.offer(new FakeFrame(null, { timestamp: 0, size: [top.width, top.height] }) as unknown as VideoFrame)
    },
  }
}

const SIMULCAST: LayerPlan[] = [
  { width: 1920, height: 1080, bitrate: 3_000_000 },
  { width: 1280, height: 720, bitrate: 1_000_000 },
]

describe('ShareEncoder: simulcast', () => {
  it('encodes each frame on both layers, at their sizes and budgets, from the same frame', () => {
    const h = layered({ layers: SIMULCAST })
    h.offer(0)
    h.to(1000)
    expect(encoders).toHaveLength(2)
    const [e0, e1] = encoders as [FakeEncoder, FakeEncoder]
    expect(e0.configs[0]).toMatchObject({ width: 1920, height: 1080, bitrate: 2_550_000, framerate: 30 })
    expect(e1.configs[0]).toMatchObject({ width: 1280, height: 720, bitrate: 850_000, framerate: 30 })
    expect(e0.encoded.map((x) => x.ts)).toEqual(e1.encoded.map((x) => x.ts))
    // One VideoFrame per slot, handed to both encoders: the small one scales it.
    expect(e0.encoded.every((x, i) => x.frame === e1.encoded[i]!.frame)).toBe(true)
    expect(e0.encoded[0]!.frame.displayWidth).toBe(1920)
    const st = h.e.stats()
    expect(st.layers.map((l) => [l.width, l.height, l.targetBitrate, l.paused])).toEqual([
      [1920, 1080, 2_550_000, false],
      [1280, 720, 850_000, false],
    ])
    expect(st.width).toBe(1920)
    expect(st.targetBitrate).toBe(3_400_000)
    h.e.close()
    expect(live.size).toBe(0)
  })

  it('gives each layer its own streams and GOP sequence: keyframes every 5 s on layer 0, every 2 s on layer 1', async () => {
    const h = layered({ layers: SIMULCAST })
    h.offer(0)
    await h.run(6100)
    const s0 = await h.streams(0)
    const s1 = await h.streams(1)
    expect(s0.map((s) => [s.shareId, s.layer, s.gop])).toEqual([
      [3, 0, 1],
      [3, 0, 2],
    ])
    expect(s1.map((s) => s.gop)).toEqual([1, 2, 3, 4])
    for (const s of [...s0, ...s1]) {
      expect(s.frames[0]!.key).toBe(true)
      expect(s.frames.slice(1).every((f) => !f.key)).toBe(true)
    }
    const keys1 = encoders[1]!.encoded.filter((x) => x.key).map((x) => Math.round(x.ts / 1e6))
    expect(keys1).toEqual([0, 2, 4, 6])
    h.e.close()
  })

  it('a KeyframeRequest for one layer gives a keyframe on that layer only', () => {
    const h = layered({ layers: SIMULCAST })
    h.offer(0)
    h.to(1500)
    h.e.requestKeyframe(1)
    h.to(1600)
    expect(encoders[0]!.encoded.filter((x) => x.key)).toHaveLength(1)
    expect(encoders[1]!.encoded.filter((x) => x.key)).toHaveLength(2)
    h.e.requestKeyframe()
    h.to(2700)
    expect(encoders[0]!.encoded.filter((x) => x.key)).toHaveLength(2)
    expect(encoders[1]!.encoded.filter((x) => x.key)).toHaveLength(3)
    h.e.close()
  })

  it('letterboxes once at layer 0 size; both layers encode the boxed frame', () => {
    FakeCanvas.made = 0
    const h = layered({ layers: SIMULCAST })
    h.to(0)
    h.e.offer(new FakeFrame(null, { timestamp: 0, size: [1080, 1920] }) as unknown as VideoFrame)
    h.to(500)
    expect(FakeCanvas.made).toBe(1)
    const f = encoders[1]!.encoded.at(-1)!.frame
    expect(f.drawn).not.toBeNull()
    expect([f.displayWidth, f.displayHeight]).toEqual([1920, 1080])
    expect(encoders[0]!.encoded.at(-1)!.frame).toBe(f)
    h.e.close()
    expect(live.size).toBe(0)
  })

  it('under congestion pauses layer 0 (its stream finished, nothing more encoded) and resumes it with a keyframe on a new stream', async () => {
    const h = layered({ layers: SIMULCAST })
    // Layer 0's streams do not drain (its share of the link is gone); layer 1's do.
    h.stall.add(0)
    chunkBytes = 30_000
    h.offer(0)
    let pausedAt = -1
    for (let ms = 0; ms < 40_000 && pausedAt < 0; ms += 250) {
      await h.run(ms)
      if (h.e.stats().layers[0]!.paused) pausedAt = ms
    }
    expect(pausedAt).toBeGreaterThan(0)
    const st = h.e.stats()
    expect(st.layers[0]!.targetBitrate).toBe(255_000)
    expect(st.targetBitrate).toBe(st.layers[1]!.targetBitrate)
    const n0 = encoders[0]!.encoded.length
    const n1 = encoders[1]!.encoded.length
    const gops0 = st.layers[0]!.gops
    await h.run(pausedAt + 3000)
    expect(encoders[0]!.encoded.length).toBe(n0)
    expect(encoders[1]!.encoded.length).toBeGreaterThan(n1 + 60)
    expect(encoders[0]!.state).toBe('configured') // kept for the resume
    // The link recovers: after the probe period layer 0 comes back with a keyframe on a new stream.
    h.stall.clear()
    chunkBytes = 100
    const up0 = h.upOf(0)
    for (const v of up0) v.release()
    await h.run(pausedAt + 3200)
    // Its streams were ended (FIN once their bytes left, or reset), not left open.
    expect(up0.every((v) => v.finished || v.resetCode !== undefined)).toBe(true)
    expect(h.e.stats().layers[0]!.paused).toBe(true)
    await h.run(pausedAt + 3000 + 30_000)
    const st2 = h.e.stats()
    expect(st2.layers[0]!.paused).toBe(false)
    expect(st2.layers[0]!.gops).toBeGreaterThan(gops0)
    const resumed = encoders[0]!.encoded.slice(n0)
    expect(resumed[0]!.key).toBe(true)
    // Not before the probe period (counted from the pause), nor before the link is clean again.
    expect(resumed[0]!.ts / 1000).toBeGreaterThanOrEqual(Math.max(pausedAt + PAUSE_PROBE_MS, pausedAt + 3000))
    const s0 = await h.streams(0)
    expect(s0[gops0]!.gop).toBe(gops0 + 1)
    expect(s0[gops0]!.frames[0]!.key).toBe(true)
    expect(encoders).toHaveLength(2) // no new encoder, no restart
    h.e.close()
    expect(live.size).toBe(0)
  })
})

describe('ShareEncoder: temporal layers', () => {
  it('fast with L1T3: each frame carries its temporal id in flag T, keyframes T 0', async () => {
    const h = layered({ layers: [{ width: 1280, height: 720, bitrate: 2_000_000 }], temporalLayers: 3 })
    h.offer(0)
    h.to(1000)
    await flush()
    expect(encoders[0]!.configs[0]!.scalabilityMode).toBe('L1T3')
    const [s] = await h.streams(0)
    const ts = s!.frames.map((f) => f.temporal)
    expect(ts.slice(0, 8)).toEqual([0, 2, 1, 2, 0, 2, 1, 2])
    expect(s!.frames[0]).toMatchObject({ key: true, temporal: 0 })
    expect(h.e.stats().temporalLayers).toBe(3)
    h.e.close()
  })

  it('no temporal layers: no scalability mode, T always 0', async () => {
    const h = layered({ layers: [{ width: 1280, height: 720, bitrate: 2_000_000 }], temporalLayers: 1 })
    h.offer(0)
    h.to(500)
    await flush()
    expect(encoders[0]!.configs[0]!.scalabilityMode).toBeUndefined()
    const [s] = await h.streams(0)
    expect(s!.frames.every((f) => f.temporal === 0)).toBe(true)
    h.e.close()
  })

  it('a temporal id beyond the declared count ends the GOP; the next frame is a keyframe', async () => {
    const h = layered({ layers: [{ width: 1280, height: 720, bitrate: 2_000_000 }], temporalLayers: 3 })
    h.offer(0)
    h.to(1100)
    forceTid = 3
    h.to(1150)
    forceTid = null
    h.to(1300)
    await flush()
    const s = await h.streams(0)
    expect(s).toHaveLength(2)
    expect(s[0]!.up.finished).toBe(true)
    expect(s[0]!.frames.every((f) => f.temporal < 3)).toBe(true)
    expect(s[1]!.frames[0]).toMatchObject({ key: true, temporal: 0 })
    h.e.close()
  })
})

describe('ShareEncoder: big frames', () => {
  it('a keyframe larger than the stream budget does not hold back the deltas after it', async () => {
    const h = layered({ layers: [{ width: 1920, height: 1080, bitrate: 2_000_000 }] })
    h.stall.add(0) // nothing drains: only the budget decides
    let n = 0
    chunkBytes = 300_000 // the keyframe: three times the budget
    h.offer(0)
    chunkBytes = 3_000
    for (let ms = 0; ms < 600; ms += 50) {
      h.to(ms)
      n = encoders[0]!.encoded.length
    }
    // 0.6 s at 30 fps: every slot encoded, none dropped for the budget.
    expect(n).toBeGreaterThanOrEqual(17)
    expect(h.e.stats().dropped).toBe(0)
    h.e.close()
  })

  it('high quality: the budget holds a few of its large frames', () => {
    let now = 0
    const t = new FakeTransport()
    t.videoStall = true
    const e = new ShareEncoder({
      shareId: 1,
      width: 1920,
      height: 1080,
      maxFps: 5,
      maxBitrate: 4_000_000,
      mode: 'quality',
      openStream: (hd, b) => t.openVideoStream(hd, b),
      now: () => now,
    })
    chunkBytes = 120_000 // ~ the average frame at 3.4 Mbit/s and 5 fps (85 KB), and then some
    for (now = 0; now < 1000; now += 200) e.offer(new FakeFrame(null, { timestamp: 0, size: [1920, 1080] }) as unknown as VideoFrame)
    expect(encoders[0]!.encoded.length).toBeGreaterThanOrEqual(3)
    e.close()
  })
})

// ─── the server's cap (mirrored) ──────────────────────────────────────────────

/** The server's bucket exactly (server/internal/voice Bucket, video/up.go newShare), to check the sender never trips it. */
function serverBucket(bitsPerSecond: number, maxFrame: number) {
  const rate = bitsPerSecond / 8 / 1000 // bytes per ms
  const windowMs = Math.max(1000, (maxFrame + 10) / rate + 1)
  const cap = rate * windowMs
  let tokens = cap
  let last: number | null = null
  return (n: number, now: number): boolean => {
    if (last !== null && now > last) tokens = Math.min(cap, tokens + Math.min(now - last, windowMs) * rate)
    last = now
    if (n > tokens) return false
    tokens -= n
    return true
  }
}

/** A VideoSendStream that takes everything at once; fail() makes it fail as a peer STOP_SENDING would. */
class StubStream implements VideoSendStream {
  failed = false
  peerCode: number | undefined
  readonly frames: Uint8Array[] = []
  constructor(readonly header: Uint8Array) {}
  write(b: Uint8Array<ArrayBuffer>): boolean {
    if (this.failed) return false
    this.frames.push(b)
    return true
  }
  get desiredSize(): number | null {
    return this.failed ? null : 1 << 20
  }
  get buffered(): number {
    return 0
  }
  finish(): void {}
  reset(): void {
    this.failed = true
  }
  fail(code: number): void {
    this.failed = true
    this.peerCode = code
  }
}

describe('ShareBucket', () => {
  it('mirrors the server: a second (or one largest frame) of burst, a little stricter', () => {
    const b = new ShareBucket(4_000_000, 1 << 20)
    // 500 KB/s; a 1 MiB frame needs 2.1 s of burst; 75% of it.
    expect(b.capacity).toBeCloseTo(500 * ((1048586 / 500) + 1) * 0.75, 0)
    expect(b.rate).toBeCloseTo(500 * 0.95, 6)
    const small = new ShareBucket(8_000_000, 100_000)
    expect(small.capacity).toBeCloseTo(1_000_000 * 0.75, 0)
    expect(small.level(0)).toBeCloseTo(small.capacity, 0)
    small.take(800_000, 0)
    expect(small.level(0)).toBeLessThan(0)
    expect(small.level(100)).toBeCloseTo(-50_000 + 95_000, 0)
    expect(small.level(1e6)).toBeCloseTo(small.capacity, 0)
  })
})

describe('ShareEncoder: under the server\'s cap', () => {
  const CAP = { bitsPerSecond: 1_000_000, maxFrameBytes: 100_000 }

  it('skips frames before encoding so the server never resets a GOP, starving layer 0 first', () => {
    const streams: StubStream[] = []
    const h = layered({
      layers: SIMULCAST,
      bucket: CAP,
      open: (hd) => {
        const s = new StubStream(hd)
        streams.push(s)
        return s
      },
    })
    // Each frame costs 3 KB on either layer: 2 x 720 kbit/s at 30 fps, against a 1 Mbit/s cap.
    chunkBytes = 3000
    keyChunkBytes = 20_000
    h.offer(0)
    const allow = serverBucket(CAP.bitsPerSecond, CAP.maxFrameBytes)
    let refused = 0
    const seen = new Set<Uint8Array>()
    for (let ms = 0; ms <= 20_000; ms += 10) {
      h.to(ms)
      for (const s of streams) {
        for (const f of s.frames) {
          if (seen.has(f)) continue
          seen.add(f)
          if (!allow(f.length - 6 + 10, ms)) refused++
        }
      }
    }
    expect(refused).toBe(0)
    const st = h.e.stats()
    const [l0, l1] = st.layers as [(typeof st.layers)[0], (typeof st.layers)[0]]
    // Every frame encoded went out (nothing lost after encoding)...
    expect(l0.dropped + l1.dropped).toBe(l0.bucketSkips + l1.bucketSkips)
    // ...the small layer kept (nearly) its full rate, layer 0 gave way.
    expect(l1.framesEncoded).toBeGreaterThan(l0.framesEncoded * 2)
    expect(l1.framesEncoded).toBeGreaterThan(20 * 30 * 0.8)
    expect(l0.bucketSkips).toBeGreaterThan(l1.bucketSkips)
    h.e.close()
  })

  it('a keyframe waits until the bucket can afford it; the GOP goes on with deltas meanwhile', async () => {
    const streams: StubStream[] = []
    const h = layered({
      layers: [{ width: 1280, height: 720, bitrate: 2_000_000 }],
      bucket: { bitsPerSecond: 2_000_000, maxFrameBytes: 400_000 },
      open: (hd) => {
        const s = new StubStream(hd)
        streams.push(s)
        return s
      },
    })
    chunkBytes = 2000
    keyChunkBytes = 250_000 // the bucket holds 300 KB
    h.offer(0)
    h.to(1500)
    h.e.requestKeyframe() // affordable: the bucket refilled
    h.to(1600)
    h.e.requestKeyframe() // not before ~2.6 s: 50 KB left, refilling at 237 KB/s
    h.to(2550)
    const keys = encoders[0]!.encoded.filter((x) => x.key).map((x) => x.ts / 1000)
    // The first keyframe, one requested 1 s+ later; the second request
    // waits (the bucket cannot afford a third keyframe yet) while deltas flow.
    expect(keys, JSON.stringify(keys)).toHaveLength(2)
    const deltasAfter = encoders[0]!.encoded.filter((x) => !x.key && x.ts / 1000 > 1600).length
    expect(deltasAfter).toBeGreaterThan(25)
    // The bucket fills: the requested keyframe comes once it can be afforded, never two in a row.
    h.to(6000)
    const keys2 = encoders[0]!.encoded.filter((x) => x.key).map((x) => x.ts / 1000)
    expect(keys2.length).toBeGreaterThanOrEqual(3)
    for (let i = 1; i < keys2.length; i++) expect(keys2[i]! - keys2[i - 1]!).toBeGreaterThanOrEqual(1000)
    h.e.close()
  })

  it("layer 0's keyframe gets through when the layers together spend the whole refill", () => {
    // Measured in headless Chromium on macOS, busy 2560x1440 screen
    // shared at 1920x1080 under the default 4 Mbit/s cap: layer 1 overshoots
    // its target (~1.5 Mbit/s for 0.85) whatever it is configured with, layer
    // 0's deltas take the rest of the bucket's refill, and its 240 KB keyframe
    // waited for good: the deltas went on while the bucket still held half a
    // keyframe, so it hovered there and never reached a whole one. No layer 0
    // keyframe, no switch to layer 0: every viewer stayed on 1280x720.
    const h = layered({ layers: SIMULCAST, bucket: { bitsPerSecond: 4_000_000, maxFrameBytes: 1 << 20 }, open: (hd) => new StubStream(hd) })
    sizeFor = (w, key) => (w === 1920 ? (key ? 240_000 : 13_000) : key ? 90_000 : 5_000)
    h.offer(0)
    h.to(30_000)
    const keysAt = (i: number) => encoders[i]!.encoded.filter((x) => x.key).map((x) => Math.round(x.ts / 1000))
    // Layer 0 keeps its 5 s keyframes, each at most 3 s late (2 s of waiting
    // with deltas, then the bucket fills): measured 0, 8, 16, 24 s...
    const k0 = keysAt(0)
    expect(k0.length, JSON.stringify(k0)).toBeGreaterThanOrEqual(4)
    for (let i = 1; i < k0.length; i++) expect(k0[i]! - k0[i - 1]!, JSON.stringify(k0)).toBeLessThanOrEqual(5000 + 3000)
    // ...and a requested one (the server switching a viewer up) comes within a few seconds.
    const before = k0.length
    h.e.requestKeyframe(0)
    h.to(33_000)
    expect(keysAt(0).length).toBeGreaterThan(before)
    // Layer 1 is not starved for it (a few deltas give way right after a big keyframe).
    const l1 = h.e.stats().layers[1]!
    expect(l1.framesEncoded).toBeGreaterThan(33 * 30 * 0.95)
    h.e.close()
  })

  it('a requested keyframe on layer 0 comes within 2 s when the layers fill the cap', () => {
    // The server asks for one when it switches a viewer up to layer 0. It
    // waited 2 s with deltas going on, then the time to fill the bucket:
    // 2.5-3 s in e2e-screenshare-net, past the 30 s recovery budget. A
    // requested keyframe (someone waits for it) is banked at once.
    const h = layered({ layers: SIMULCAST, bucket: { bitsPerSecond: 4_000_000, maxFrameBytes: 1 << 20 }, open: (hd) => new StubStream(hd) })
    sizeFor = (w, key) => (w === 1920 ? (key ? 240_000 : 13_000) : key ? 90_000 : 5_000)
    h.offer(0)
    h.to(10_000)
    const keys = () => encoders[0]!.encoded.filter((x) => x.key).map((x) => x.ts / 1000)
    const late: number[] = []
    // Requests at every phase of layer 0's keyframe cycle, each at least the
    // 1 s keyframe gap after the last keyframe.
    for (let t = 10_000; t < 40_000; t += 3_700) {
      h.to(t)
      if (t - keys().at(-1)! < 1000) continue
      h.e.requestKeyframe(0)
      h.to(t + 3_500)
      const next = keys().find((k) => k >= t)
      late.push(next === undefined ? Infinity : Math.round(next - t))
    }
    expect(late.length).toBeGreaterThanOrEqual(5)
    // Measured 2767-3000 ms before; now ~1.5 s (REQUEST_BANK_MS: the deltas
    // bank it, thinning out, rather than stopping).
    expect(Math.max(...late), JSON.stringify(late)).toBeLessThanOrEqual(1700)
    h.e.close()
  })

  it('a requested keyframe that only a full bucket affords does not stop the deltas at once (high quality)', () => {
    // A high-quality 1080p keyframe (~740 KB) is nearly the whole bucket:
    // holding the deltas at once until it fit stopped layer 0 for 1.2-1.5 s
    // on each request (every up probe of a viewer asks for one), and its
    // unlimited viewer fell to 4.1 fps in e2e-screenshare-net. Such a
    // keyframe waits KEY_WAIT_MS with the deltas going on, as a periodic one.
    const h = layered({ layers: SIMULCAST, mode: 'quality', bucket: { bitsPerSecond: 4_000_000, maxFrameBytes: 1 << 20 }, open: (hd) => new StubStream(hd) })
    sizeFor = (w, key) => (w === 1920 ? (key ? 740_000 : 50_000) : key ? 90_000 : 19_000)
    h.offer(0)
    h.to(8_000)
    const keys0 = encoders[0]!.encoded.filter((x) => x.key).length
    h.e.requestKeyframe(0)
    h.to(16_000)
    const at = encoders[0]!.encoded.map((x) => x.ts / 1000).filter((t) => t >= 7_000 && t <= 10_000)
    let gap = 0
    for (let i = 1; i < at.length; i++) gap = Math.max(gap, at[i]! - at[i - 1]!)
    expect(gap, 'longest time without a layer 0 frame, ms').toBeLessThanOrEqual(600)
    expect(encoders[0]!.encoded.filter((x) => x.key).length).toBeGreaterThan(keys0)
    h.e.close()
  })

  it('a keyframe a full bucket cannot afford does not hold back the deltas (high quality)', () => {
    // Measured: a high-quality 1080p keyframe of ~776 KB against a full
    // bucket of 787 KB minus the small layer's reserve. Holding the deltas
    // back cannot fill the bucket any further: they go on, layer 0 is not
    // starved into a pause.
    const h = layered({ layers: SIMULCAST, bucket: { bitsPerSecond: 4_000_000, maxFrameBytes: 1 << 20 }, open: (hd) => new StubStream(hd) })
    sizeFor = (w, key) => (w === 1920 ? (key ? 780_000 : 3_000) : key ? 20_000 : 2_000)
    h.offer(0)
    h.to(6_000) // the first keyframe and a while of deltas
    const enc0 = h.e.stats().layers[0]!.framesEncoded
    h.e.requestKeyframe(0)
    h.to(20_000)
    const l0 = h.e.stats().layers[0]!
    expect(l0.paused).toBe(false)
    expect(l0.framesEncoded - enc0).toBeGreaterThan(14 * 30 * 0.8)
    h.e.close()
  })

  it('corrects an encoder that overshoots its target: the configured bitrate comes down by target/actual', () => {
    const h = layered({ layers: [{ width: 1280, height: 720, bitrate: 2_000_000 }], open: (hd) => new StubStream(hd) })
    // 1.7 Mbit/s target (85% of 2): every frame 14 KB = 3.4 Mbit/s, twice it.
    chunkBytes = 14_000
    h.offer(0)
    h.to(12_000)
    const enc = encoders[0]!
    const last = enc.configs.at(-1)!.bitrate!
    expect(last).toBeLessThan(1_700_000 * 0.75)
    expect(last).toBeGreaterThanOrEqual(1_700_000 * 0.3)
    expect(h.e.stats().layers[0]!.correction).toBeLessThan(0.75)
    // Back on target: it relaxes towards 1 again.
    chunkBytes = 2_000
    h.to(60_000)
    expect(h.e.stats().layers[0]!.correction).toBeGreaterThan(0.9)
    h.e.close()
  })

  it('a 0x14 reset of its own stream cuts the bitrate at once', () => {
    const streams: StubStream[] = []
    const h = layered({
      layers: SIMULCAST,
      open: (hd) => {
        const s = new StubStream(hd)
        streams.push(s)
        return s
      },
    })
    h.offer(0)
    h.to(500)
    const before = h.e.rate
    streams[0]!.fail(0x14)
    h.to(600)
    const after = h.e.rate
    expect(after.bitrate).toBeLessThanOrEqual(Math.round(before.bitrate * 0.6))
    expect(after.small).toBeLessThan(before.small!)
    expect(h.e.stats().layers[0]!.bandwidthResets).toBe(1)
    // Another code (an invalid frame, say) is not that signal.
    const r2 = h.e.rate
    const cur = streams.filter((s) => !s.failed)
    cur.at(-1)!.fail(0x10)
    h.to(700)
    expect(h.e.rate.small).toBe(r2.small)
    h.e.close()
  })
})
