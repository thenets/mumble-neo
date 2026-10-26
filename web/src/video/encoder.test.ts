import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { FakeTransport } from '../net/fakeTransport'
import { FrameReader } from '../net/framing'
import {
  RESHAPE_SETTLE_MS,
  RateController,
  SCALE_STEPS,
  ShareEncoder,
  fitDims,
  intervalStats,
  letterboxRect,
  modeContentHint,
  modeFramerate,
  videoEncoderConfig,
} from './encoder'
import { readVideoChunk, readVideoUpHeader, type VideoChunk } from './framing'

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
  vi.stubGlobal('OffscreenCanvas', FakeCanvas)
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
    expect(enc.configs[0]).toMatchObject({ framerate: 5, contentHint: 'detail', bitrate: 2_000_000 })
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
