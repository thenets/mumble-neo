// ShareManager with fake WebCodecs and a stand-in validator (the real one is
// tested against the shared corpus in validate.test.ts): first byte 1 is a
// keyframe, 2 an inter frame, anything else is malformed; flag T must be
// below the stream's temporal layer count and 0 on keyframes, as in the real
// one.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ScreenShareInfo } from '../contracts/domain'
import { FakeTransport, type FakeVideoDown } from '../net/fakeTransport'
import type { VideoRecvStream } from '../net/transport'
import { encodeVideoChunk, encodeVideoDownHeader } from './framing'
import { ShareManager } from './viewers'

vi.mock('./validate', async (importOriginal) => {
  const real = await importOriginal<typeof import('./validate')>()
  const parse = (b: Uint8Array) => (b[0] === 1 ? { keyframe: true, shown: true, frames: 1 } : b[0] === 2 ? { keyframe: false, shown: true, frames: 1 } : null)
  class GopChecker {
    private n = 0
    check(markedKey: boolean, b: Uint8Array, _decl: unknown, temporal = 0, temporalLayers = 1) {
      if (temporal >= Math.max(1, temporalLayers) || (markedKey && temporal !== 0)) return null
      const i = parse(b)
      if (!i) return null
      if (this.n === 0 ? !markedKey || !i.keyframe : markedKey || i.keyframe) return null
      this.n++
      return i
    }
  }
  return { GopChecker, parseFrame: parse, codecAllowed: (c: string) => /^vp09\.00\.[0-9]{2}\.08$/.test(c), layerDecl: real.layerDecl }
})

// ─── fake WebCodecs / canvas ────────────────────────────────────────────────

const decoders: FakeDecoder[] = []
let supportQueries: VideoDecoderConfig[] = []

class FakeFrame {
  closed = false
  constructor(
    readonly timestamp: number,
    readonly displayWidth = 640,
    readonly displayHeight = 360,
  ) {}
  close() {
    this.closed = true
  }
}

const frames: FakeFrame[] = []

class FakeDecoder {
  state = 'unconfigured'
  decodeQueueSize = 0
  config: VideoDecoderConfig | null = null
  readonly configs: VideoDecoderConfig[] = []
  readonly sizes: string[] = []
  readonly chunks: { type: string; timestamp: number; data: Uint8Array }[] = []
  constructor(readonly init: { output: (f: unknown) => void; error: (e: unknown) => void }) {
    decoders.push(this)
  }
  static async isConfigSupported(c: VideoDecoderConfig) {
    supportQueries.push(c)
    return { supported: true, config: c }
  }
  configure(c: VideoDecoderConfig) {
    this.config = c
    this.configs.push(c)
    this.state = 'configured'
  }
  decode(c: { type: string; timestamp: number; data: Uint8Array }) {
    this.chunks.push(c)
    // Frames come out at the size the decoder was configured for when the chunk went in.
    const w = this.config?.codedWidth ?? 640
    const hh = this.config?.codedHeight ?? 360
    this.sizes.push(`${w}x${hh}`)
    queueMicrotask(() => {
      if (this.state === 'closed') return
      const f = new FakeFrame(c.timestamp, w, hh)
      frames.push(f)
      this.init.output(f)
    })
  }
  close() {
    this.state = 'closed'
  }
}

class FakeChunk {
  readonly type: string
  readonly timestamp: number
  readonly data: Uint8Array
  constructor(init: { type: string; timestamp: number; data: Uint8Array }) {
    this.type = init.type
    this.timestamp = init.timestamp
    this.data = init.data
  }
}

class FakeCanvas {
  width = 300
  height = 150
  readonly drawn: FakeFrame[] = []
  /** Each draw: the frame's size and the rectangle it was drawn into. */
  readonly rects: string[] = []
  getContext() {
    return {
      drawImage: (f: FakeFrame, x = 0, y = 0, w = f.displayWidth, h = f.displayHeight) => {
        if (f.closed) throw new Error('drew a closed frame')
        this.drawn.push(f)
        this.rects.push(`${f.displayWidth}x${f.displayHeight} -> ${x},${y},${w}x${h}`)
      },
      getImageData: () => ({ data: Uint8ClampedArray.of(1, 2, 3, 255) }),
    }
  }
}

beforeAll(() => {
  vi.stubGlobal('VideoDecoder', FakeDecoder)
  vi.stubGlobal('EncodedVideoChunk', FakeChunk)
})

afterEach(() => {
  decoders.length = 0
  frames.length = 0
  supportQueries = []
})

// ─── harness ────────────────────────────────────────────────────────────────

const INFO: ScreenShareInfo = {
  shareId: 11,
  codec: 'vp09.00.10.08',
  width: 640,
  height: 360,
  framerate: 30,
  hasAudio: false,
  audioChannels: 0,
  layers: [{ width: 640, height: 360, bitrate: 2_000_000, transcoded: false }],
  temporalLayers: 1,
}
/** Two client layers with three temporal layers, and a transcoded third. */
const LAYERED: ScreenShareInfo = {
  ...INFO,
  layers: [
    { width: 640, height: 360, bitrate: 1_500_000, transcoded: false },
    { width: 320, height: 180, bitrate: 500_000, transcoded: false },
    { width: 160, height: 90, bitrate: 200_000, transcoded: true },
  ],
  temporalLayers: 3,
}
const LIMITS = { maxWidth: 1920, maxHeight: 1080, maxFrameBytes: 1 << 20 }

const flush = () => new Promise((r) => setTimeout(r, 0))
const key = (n = 10) => encodeVideoChunk({ key: true, tsUs: 0, data: Uint8Array.of(1, ...new Array<number>(n).fill(0)) })
const delta = (ts: number, temporal = 0) => encodeVideoChunk({ key: false, temporal, tsUs: ts, data: Uint8Array.of(2, 0, 0) })

interface H {
  m: ShareManager
  t: FakeTransport
  draws: (() => void)[]
  errors: string[]
  /** Open a s->c stream with its header written. */
  open(gop: number, opts?: { sender?: number; shareId?: number; layer?: number }): FakeVideoDown
  draw(): void
}

function harness(limits = LIMITS, maxDecoded?: number): H {
  const t = new FakeTransport()
  const draws: (() => void)[] = []
  const errors: string[] = []
  const m = new ShareManager({
    limits: () => limits,
    schedule: (f) => void draws.push(f),
    onError: (_s, e) => errors.push(e.message),
    ...(maxDecoded !== undefined ? { maxDecoded } : {}),
  })
  t.onVideoStream((s: VideoRecvStream) => m.acceptStream(s))
  return {
    m,
    t,
    draws,
    errors,
    open(gop, opts = {}) {
      const d = t.pushVideo()
      d.push(encodeVideoDownHeader({ sender: opts.sender ?? 5, shareId: opts.shareId ?? INFO.shareId, layer: opts.layer ?? 0, gop }).subarray(1))
      return d
    },
    draw() {
      for (const f of draws.splice(0)) f()
    },
  }
}

describe('ShareManager', () => {
  it('configures the decoder only after isConfigSupported, with the declared codec and size', async () => {
    const h = harness()
    expect(h.m.watch(5, INFO)).toBe(true)
    expect(decoders).toHaveLength(0)
    expect(supportQueries).toEqual([expect.objectContaining({ codec: 'vp09.00.10.08', codedWidth: 640, codedHeight: 360 })])
    await flush()
    expect(decoders).toHaveLength(1)
    expect(decoders[0]!.config).toMatchObject({ codec: 'vp09.00.10.08', codedWidth: 640, codedHeight: 360 })
    h.m.dispose()
  })

  it('refuses declared shares outside the codec allowlist or the server limits without touching WebCodecs', async () => {
    for (const bad of [
      { ...INFO, codec: 'vp8' },
      { ...INFO, codec: 'vp09.02.10.10' },
      { ...INFO, width: 3840 },
      { ...INFO, height: 361 },
      { ...INFO, width: 8 },
      // Layer 0 must be the declared size, and every layer within the limits.
      { ...INFO, layers: [{ width: 1280, height: 720, bitrate: 0, transcoded: false }] },
      { ...INFO, layers: [...INFO.layers, { width: 321, height: 180, bitrate: 0, transcoded: false }] },
    ]) {
      const h = harness()
      h.m.watch(5, bad)
      const s = h.open(1)
      s.push(key())
      await flush()
      expect(supportQueries).toEqual([])
      expect(decoders).toHaveLength(0)
      expect(h.errors).toHaveLength(1)
      h.m.dispose()
    }
  })

  it('decodes a GOP, draws only the newest frame and closes every frame (a high quality share: not paced)', async () => {
    const h = harness()
    h.m.watch(5, { ...INFO, framerate: 5 })
    const canvas = new FakeCanvas()
    h.m.attachCanvas(5, canvas as unknown as OffscreenCanvas)
    await flush()
    const s = h.open(1)
    s.push(key())
    s.push(delta(33_000))
    s.push(delta(66_000))
    await flush()
    await flush()
    const d = decoders[0]!
    expect(d.chunks.map((c) => c.type)).toEqual(['key', 'delta', 'delta'])
    expect(d.chunks[1]!.timestamp - d.chunks[0]!.timestamp).toBe(33_000)
    h.draw()
    expect(canvas.drawn).toHaveLength(1)
    expect(canvas.drawn[0]!.timestamp).toBe(d.chunks[2]!.timestamp)
    expect([canvas.width, canvas.height]).toEqual([640, 360])
    expect(frames.every((f) => f.closed)).toBe(true)
    expect(h.m.debug()[5]).toMatchObject({ decodeCalls: 3, framesDecoded: 3, framesRendered: 1, rejected: 0 })
    expect(h.m.samplePixels(5, [[0.5, 0.5]])).toEqual([[1, 2, 3, 255]])
    h.m.dispose()
  })

  it('holds a GOP that arrives while the decoder is still being configured', async () => {
    const h = harness()
    h.m.watch(5, INFO)
    const s = h.open(1)
    s.push(key())
    s.push(delta(1))
    await new Promise((r) => queueMicrotask(() => r(null)))
    await flush()
    expect(decoders[0]!.chunks.map((c) => c.type)).toEqual(['key', 'delta'])
    h.m.dispose()
  })

  it('a malformed frame cancels its stream and nothing more is decoded until the next keyframe', async () => {
    const h = harness()
    h.m.watch(5, INFO)
    await flush()
    const s1 = h.open(1)
    s1.push(key())
    s1.push(encodeVideoChunk({ key: false, tsUs: 1, data: Uint8Array.of(9, 9) }))
    s1.push(delta(2))
    await flush()
    expect(s1.cancelled).toBe(0x10)
    expect(decoders[0]!.chunks).toHaveLength(1)
    expect(h.m.debug()[5]).toMatchObject({ rejected: 1, waitingKey: true })

    // A delta marked K, or a keyframe without K, is just as bad.
    const s2 = h.open(2)
    s2.push(encodeVideoChunk({ key: false, tsUs: 0, data: Uint8Array.of(1) }))
    await flush()
    expect(s2.cancelled).toBe(0x10)

    const s3 = h.open(3)
    s3.push(key())
    s3.push(delta(5))
    await flush()
    expect(decoders[0]!.chunks.map((c) => c.type)).toEqual(['key', 'key', 'delta'])
    expect(h.m.debug()[5]!.waitingKey).toBe(false)
    h.m.dispose()
  })

  it('cancels streams of another share, stale GOPs, bad framing and oversize frames', async () => {
    const h = harness({ ...LIMITS, maxFrameBytes: 100 })
    h.m.watch(5, INFO)
    await flush()
    const other = h.open(1, { shareId: 99 })
    const stranger = h.open(1, { sender: 6 })
    await flush()
    expect(other.cancelled).toBe(0x13)
    expect(stranger.cancelled).toBe(0x13)
    const s = h.open(4)
    s.push(key())
    await flush()
    const stale = h.open(3)
    await flush()
    expect(stale.cancelled).toBe(0x11)
    const big = h.open(5)
    big.push(key(200))
    await flush()
    expect(big.cancelled).toBe(0x10)
    const flags = h.open(6)
    flags.push(Uint8Array.of(1, 0x80, 0, 0, 0, 0, 1))
    await flush()
    expect(flags.cancelled).toBe(0x10)
    expect(decoders[0]!.chunks).toHaveLength(1)
    h.m.dispose()
  })

  it('a newer GOP supersedes the old stream at its keyframe; the old tail plays until then', async () => {
    const h = harness()
    h.m.watch(5, INFO)
    await flush()
    const s1 = h.open(1)
    s1.push(key())
    await flush()
    const s2 = h.open(2)
    await flush()
    s1.push(delta(10)) // still the current GOP
    await flush()
    s2.push(key())
    await flush()
    expect(s1.cancelled).toBe(0x11)
    s2.push(delta(20))
    await flush()
    expect(decoders[0]!.chunks.map((c) => c.type)).toEqual(['key', 'delta', 'key', 'delta'])
    h.m.dispose()
  })

  it('a stream reset by the server waits for the next keyframe', async () => {
    const h = harness()
    h.m.watch(5, INFO)
    await flush()
    const s1 = h.open(1)
    s1.push(key())
    await flush()
    s1.reset(0x12)
    await flush()
    expect(h.m.debug()[5]).toMatchObject({ waitingKey: true, streamsLost: 1 })
    const s2 = h.open(2)
    s2.push(delta(1)) // the first frame must be a keyframe
    await flush()
    expect(s2.cancelled).toBe(0x10)
    h.m.dispose()
  })

  it('rebuilds the decoder after an error and waits for a keyframe', async () => {
    const h = harness()
    h.m.watch(5, INFO)
    await flush()
    const s1 = h.open(1)
    s1.push(key())
    await flush()
    decoders[0]!.state = 'closed'
    decoders[0]!.init.error(new Error('decode failed'))
    expect(decoders).toHaveLength(2)
    expect(s1.cancelled).toBe(0x13)
    const s2 = h.open(2)
    s2.push(key())
    await flush()
    expect(decoders[1]!.chunks.map((c) => c.type)).toEqual(['key'])
    expect(h.m.debug()[5]!.decoderErrors).toBe(1)
    h.m.dispose()
  })

  it('caps concurrently decoded shares, follows share changes and tears down idle decoders', async () => {
    let now = 0
    const h = harness(LIMITS, 2)
    const m = new ShareManager({ limits: () => LIMITS, maxDecoded: 2, now: () => now, schedule: () => undefined, idleMs: 1000 })
    expect(m.watch(1, INFO)).toBe(true)
    expect(m.watch(2, INFO)).toBe(true)
    expect(m.canWatch(3)).toBe(false)
    expect(m.watch(3, INFO)).toBe(false)
    expect(m.canWatch(1)).toBe(true)
    await flush()
    expect(decoders).toHaveLength(2)
    m.update(1, { ...INFO, shareId: 12, width: 1280, height: 720, layers: [{ width: 1280, height: 720, bitrate: 0, transcoded: false }] })
    await flush()
    expect(decoders[0]!.state).toBe('closed')
    expect(decoders[2]!.config).toMatchObject({ codedWidth: 1280, codedHeight: 720 })
    m.update(2, null)
    expect(m.has(2)).toBe(false)
    now = 5000
    m.sweep()
    expect(decoders[2]!.state).toBe('closed')
    expect(m.debug()[1]!.waitingKey).toBe(true)
    m.dispose()
    h.m.dispose()
  })

  it('injected malformed frames never reach decode(), live or on their own stream', async () => {
    const h = harness()
    h.m.watch(5, INFO)
    await flush()
    const s = h.open(1)
    s.push(key())
    await flush()
    for (const bad of [Uint8Array.of(9), Uint8Array.of(0), new Uint8Array(0)]) {
      expect(h.m.inject(5, bad, { key: true })).toEqual({ rejected: true })
    }
    expect(h.m.inject(5, Uint8Array.of(1, 0), { key: false })).toEqual({ rejected: true }) // keyframe without K
    expect(h.m.inject(5, Uint8Array.of(7), { live: true })).toEqual({ rejected: true })
    expect(s.cancelled).toBe(0x10) // the live GOP is gone with it
    expect(h.m.debug()[5]).toMatchObject({ injectedDecoded: 0, decodeCalls: 1, rejected: 5 })
    expect(h.m.inject(6, Uint8Array.of(1))).toBeNull()
    h.m.dispose()
  })
})

describe('ShareManager: layers', () => {
  it('switches layer mid-share: reconfigures the decoder at the keyframe, keeps the picture size', async () => {
    const h = harness()
    h.m.watch(5, { ...LAYERED, framerate: 5 })
    const canvas = new FakeCanvas()
    h.m.attachCanvas(5, canvas as unknown as OffscreenCanvas)
    await flush()
    const d = decoders[0]!
    expect(d.config).toMatchObject({ codedWidth: 640, codedHeight: 360 })
    const s1 = h.open(1, { layer: 0 })
    s1.push(key())
    s1.push(delta(33_000, 2))
    await flush()
    await flush()
    h.draw()
    expect(h.m.debug()[5]).toMatchObject({ layer: 0, layerWidth: 640, layerHeight: 360, layerSwitches: 0, reconfigures: 0 })
    // The server moves this viewer down: a new stream of layer 1, opening with its keyframe.
    const s2 = h.open(2, { layer: 1 })
    s1.push(delta(66_000, 1)) // the old layer's tail still plays until then
    await flush()
    s2.push(key())
    s2.push(delta(33_000))
    await flush()
    await flush()
    expect(s1.cancelled).toBe(0x11)
    expect(d.configs.map((c) => `${c.codedWidth}x${c.codedHeight}`)).toEqual(['640x360', '320x180'])
    expect(d.sizes).toEqual(['640x360', '640x360', '640x360', '320x180', '320x180'])
    h.draw()
    // Drawn at the share's declared size whatever the layer: no jump on the page.
    expect([canvas.width, canvas.height]).toEqual([640, 360])
    expect(canvas.rects.at(-1)).toBe('320x180 -> 0,0,640x360')
    expect(h.m.debug()[5]).toMatchObject({ layer: 1, layerWidth: 320, layerHeight: 180, layerSwitches: 1, reconfigures: 1, rejected: 0 })
    expect(h.m.stats()[5]).toMatchObject({ layer: 1, width: 320, height: 180 })
    // And back up.
    const s3 = h.open(3, { layer: 0 })
    s3.push(key())
    await flush()
    await flush()
    expect(s2.cancelled).toBe(0x11)
    expect(d.configs.map((c) => `${c.codedWidth}x${c.codedHeight}`)).toEqual(['640x360', '320x180', '640x360'])
    expect(h.m.debug()[5]).toMatchObject({ layer: 0, layerSwitches: 2, reconfigures: 2, decoderErrors: 0 })
    expect(decoders).toHaveLength(1)
    h.m.dispose()
    expect(frames.every((f) => f.closed)).toBe(true)
  })

  it('orders streams by the per-viewer gop, whatever their layer', async () => {
    const h = harness()
    h.m.watch(5, LAYERED)
    await flush()
    const s5 = h.open(5, { layer: 1 })
    s5.push(key())
    await flush()
    const s4 = h.open(4, { layer: 0 }) // older, though of another layer
    await flush()
    expect(s4.cancelled).toBe(0x11)
    const s6 = h.open(6, { layer: 0 })
    s6.push(key())
    await flush()
    expect(s5.cancelled).toBe(0x11)
    expect(decoders[0]!.chunks).toHaveLength(2)
    h.m.dispose()
  })

  it('cancels a stream of a layer the share does not have', async () => {
    const h = harness()
    h.m.watch(5, LAYERED)
    await flush()
    const bad = h.open(1, { layer: 3 })
    await flush()
    expect(bad.cancelled).toBe(0x10)
    // A share without a layer list is one layer: layer 1 does not exist.
    h.m.update(5, { ...INFO, shareId: 12, layers: [] })
    await flush()
    const bad2 = h.open(2, { layer: 1, shareId: 12 })
    await flush()
    expect(bad2.cancelled).toBe(0x10)
    const ok = h.open(3, { layer: 0, shareId: 12 })
    ok.push(key())
    await flush()
    expect(ok.cancelled).toBeUndefined()
    h.m.dispose()
  })

  it('checks flag T against the temporal layer count of the stream\'s layer', async () => {
    const h = harness()
    h.m.watch(5, LAYERED)
    await flush()
    // T 2 is fine on a client layer of a 3-temporal-layer share; T 3 is not.
    const s1 = h.open(1, { layer: 1 })
    s1.push(key())
    s1.push(delta(1, 2))
    s1.push(delta(2, 3))
    await flush()
    expect(s1.cancelled).toBe(0x10)
    expect(decoders[0]!.chunks).toHaveLength(2)
    // A transcoded layer has one temporal layer.
    const s2 = h.open(2, { layer: 2 })
    s2.push(key())
    s2.push(delta(1, 1))
    await flush()
    expect(s2.cancelled).toBe(0x10)
    // A keyframe with T set is invalid.
    const s3 = h.open(3, { layer: 0 })
    s3.push(Uint8Array.of(2, 0x03, 0, 0, 0, 0, 1, 0))
    await flush()
    expect(s3.cancelled).toBe(0x10)
    // Without temporal layers, any T is.
    h.m.update(5, { ...INFO, shareId: 12 })
    await flush()
    const s4 = h.open(4, { shareId: 12 })
    s4.push(key())
    s4.push(delta(1, 1))
    await flush()
    expect(s4.cancelled).toBe(0x10)
    expect(h.m.debug()[5]!.rejected).toBe(4)
    h.m.dispose()
  })

  it('reports the highest temporal layer received over the last second', async () => {
    let now = 0
    const m = new ShareManager({ limits: () => LIMITS, now: () => now, schedule: () => undefined })
    const t = new FakeTransport()
    t.onVideoStream((s: VideoRecvStream) => m.acceptStream(s))
    m.watch(5, LAYERED)
    await flush()
    const d = t.pushVideo()
    d.push(encodeVideoDownHeader({ sender: 5, shareId: LAYERED.shareId, layer: 0, gop: 1 }).subarray(1))
    d.push(key())
    d.push(delta(1, 1))
    await flush()
    now = 1000
    expect(m.debug()[5]!.maxTemporal).toBe(1)
    now = 2000
    expect(m.debug()[5]!.maxTemporal).toBe(-1)
    m.dispose()
  })
})

describe('ShareManager: paced playout (fast shares)', () => {
  const I = 1e6 / 30

  /** A 30 fps share watched with manual time; draws run on a 60 Hz refresh. */
  function paced(framerate = 30) {
    let now = 1000
    const t = new FakeTransport()
    const draws: (() => void)[] = []
    const m = new ShareManager({ limits: () => LIMITS, schedule: (f) => void draws.push(f), now: () => now })
    t.onVideoStream((s: VideoRecvStream) => m.acceptStream(s))
    const info = { ...INFO, framerate, temporalLayers: 3 }
    m.watch(5, info)
    const drawnAt: number[] = []
    const canvas = new FakeCanvas()
    const ctx = canvas.getContext()
    const draw = ctx.drawImage
    ctx.drawImage = (f: FakeFrame) => {
      draw(f)
      drawnAt.push(now)
    }
    ;(canvas as unknown as { getContext: () => unknown }).getContext = () => ctx
    m.attachCanvas(5, canvas as unknown as OffscreenCanvas)
    return {
      m,
      t,
      canvas,
      drawnAt,
      get now() {
        return now
      },
      /** Advance time on a 60 Hz refresh, running the draws scheduled. */
      async to(ms: number) {
        while (now < ms) {
          now = Math.min(ms, now + 1000 / 60)
          for (const f of draws.splice(0)) f()
        }
        await flush()
      },
      open(gop: number) {
        const d = t.pushVideo()
        d.push(encodeVideoDownHeader({ sender: 5, shareId: info.shareId, layer: 0, gop }).subarray(1))
        return d
      },
    }
  }

  const stats = (xs: number[]) => {
    const g = xs.slice(1).map((x, i) => x - xs[i]!)
    const mean = g.reduce((a, b) => a + b, 0) / g.length
    return { mean, sd: Math.sqrt(g.reduce((a, b) => a + (b - mean) ** 2, 0) / g.length), min: Math.min(...g), max: Math.max(...g) }
  }

  it('frames bunched three at a time (a stalling relay) are drawn evenly at 30 fps', async () => {
    const h = paced()
    await flush()
    const s = h.open(1)
    s.push(key())
    await flush()
    await flush()
    // 90 frames: the path delivers them in bunches of three every 100 ms.
    for (let k = 1; k < 90; k++) {
      s.push(delta(Math.round(k * I)))
      if (k % 3 === 0) {
        await flush()
        await flush()
        await h.to(1000 + (k / 3) * 100)
      }
    }
    await flush()
    await h.to(h.now + 500)
    const d = h.m.debug()[5]!
    expect(d.paced).toBe(true)
    expect(d.framesDecoded).toBe(90)
    const out = stats(h.drawnAt.slice(15))
    expect(out.mean).toBeCloseTo(1000 / 30, 0)
    expect(out.sd).toBeLessThan(6)
    expect(out.min).toBeGreaterThan(10)
    expect(d.playoutDelayMs).toBeGreaterThan(0)
    expect(d.playoutDelayMs).toBeLessThanOrEqual(100)
    expect(d.lateDrops).toBeLessThan(5)
    // The decoder output came in bursts; what was drawn did not.
    expect(d.arrivalJitterMs).toBeGreaterThan(20)
    expect(d.renderJitterMs).toBeLessThan(d.arrivalJitterMs)
    // Judged on what the viewer controls: nothing drawn ahead of its time,
    // nothing decoded after it, drawn on (the test's 60 Hz) draw callbacks.
    expect(d.pacedFrames).toBe(90)
    expect(d.earlyDraws).toBe(0)
    expect(d.lateArrivals).toBe(0)
    expect(d.renderMedianMs).toBeCloseTo(1000 / 30, 0)
    expect(d.callbackMedianMs).toBeCloseTo(1000 / 60, 0)
    h.m.dispose()
    expect(frames.every((f) => f.closed)).toBe(true)
  })

  it('a new GOP continues the timeline on the frame grid', async () => {
    const h = paced()
    await flush()
    const s1 = h.open(1)
    s1.push(key())
    await flush()
    await flush()
    // The first GOP arrives on time, a frame every 33 ms.
    for (let k = 1; k < 10; k++) {
      await h.to(1000 + k * (1000 / 30))
      s1.push(delta(Math.round(k * I)))
      await flush()
      await flush()
    }
    await h.to(1000 + 10 * (1000 / 30))
    const s2 = h.open(2)
    s2.push(key())
    s2.push(delta(Math.round(I)))
    await flush()
    await flush()
    await flush()
    const ts = decoders[0]!.chunks.map((c) => c.timestamp)
    expect(ts).toHaveLength(12)
    // The second keyframe lands one slot after the first GOP's last frame.
    expect(Math.abs(ts[10]! - ts[9]! - I)).toBeLessThanOrEqual(1)
    expect(Math.abs(ts[11]! - ts[10]! - I)).toBeLessThanOrEqual(1)
    h.m.dispose()
  })

  /** Frames of a 30 fps share arriving on time, only every `every`-th one (the server dropping temporal layers). */
  async function thinned(h: ReturnType<typeof paced>, every: number, frames: number, from = 0, s?: FakeVideoDown): Promise<FakeVideoDown> {
    if (!s) {
      s = h.open(1)
      s.push(key())
      await flush()
      await flush()
    }
    for (let k = from + 1; k < from + frames; k++) {
      if (k % every !== 0) continue
      await h.to(1000 + k * (1000 / 30))
      s.push(delta(Math.round(k * I), every >= 4 ? 0 : every === 2 ? 1 : 2))
      await flush()
      await flush()
    }
    return s
  }

  for (const [every, fps] of [
    [2, 15],
    [4, 7.5],
  ] as const) {
    it(`a 30 fps share thinned to ${fps} fps (temporal layers dropped) is drawn evenly, nothing late or skipped`, async () => {
      const h = paced()
      await flush()
      await thinned(h, every, 120)
      await h.to(h.now + 500)
      const d = h.m.debug()[5]!
      expect(d.framesDecoded).toBe(1 + Math.floor(119 / every))
      expect(d.framesRendered).toBe(d.framesDecoded)
      expect(d.lateDrops).toBe(0)
      expect(d.lateArrivals).toBe(0)
      expect(d.earlyDraws).toBe(0)
      // Not mistaken for lateness: the delay stays about one 30 fps interval.
      expect(d.playoutDelayMs).toBeLessThanOrEqual(1000 / 30 + 12)
      const out = stats(h.drawnAt.slice(3))
      expect(out.mean).toBeCloseTo((1000 / 30) * every, 0)
      expect(out.sd).toBeLessThan(6)
      h.m.dispose()
      expect(frames.every((f) => f.closed)).toBe(true)
    })
  }

  it('a share stepping 30 -> 15 -> 7.5 -> 30 fps mid-GOP keeps drawing every frame', async () => {
    const h = paced()
    await flush()
    const s = await thinned(h, 1, 60)
    await thinned(h, 2, 60, 60, s)
    await thinned(h, 4, 60, 120, s)
    await thinned(h, 1, 60, 180, s)
    await h.to(h.now + 500)
    const d = h.m.debug()[5]!
    expect(d.framesRendered).toBe(d.framesDecoded)
    expect(d.lateDrops).toBe(0)
    expect(d.lateArrivals).toBe(0)
    expect(d.playoutDelayMs).toBeLessThanOrEqual(1000 / 30 + 12)
    h.m.dispose()
  })

  it('a share that restarts at 5 fps (high quality) stops pacing and draws at once', async () => {
    const h = paced()
    await flush()
    expect(h.m.debug()[5]!.paced).toBe(true)
    h.m.update(5, { ...INFO, shareId: 12, framerate: 5 })
    await flush()
    expect(h.m.debug()[5]!.paced).toBe(false)
    h.m.dispose()
  })
})
