// Screen sharing through EngineCore over a FakeTransport, with fake WebCodecs.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { EngineEvents, LocalShareState } from '../contracts/engine'
import { encodeServerShareAudio, decodeClientShareAudio } from '../net/datagram'
import { FakeTransport } from '../net/fakeTransport'
import { loadIdentity, memoryStore, type Identity } from '../net/identity'
import type { ServerInfo } from '../net/info'
import type { ClientMessage } from '../net/proto/gen/neo/v1/neo_pb'
import { EngineCore } from './core'
import type { ShareSide } from './share'
import type { E2ee } from '../e2ee/e2ee'
import { syncPeers, transportPeers, type UserInit } from '../e2ee/fakeServer'

// ─── fake WebCodecs ─────────────────────────────────────────────────────────

class FakeFrame {
  readonly timestamp: number
  readonly displayWidth: number
  readonly displayHeight: number
  closed = false
  constructor(src?: { displayWidth?: number; displayHeight?: number }, init?: { timestamp: number }) {
    this.timestamp = init?.timestamp ?? 0
    this.displayWidth = src?.displayWidth ?? 0
    this.displayHeight = src?.displayHeight ?? 0
    liveFrames.add(this)
  }
  clone() {
    if (this.closed) throw new Error('clone of a closed frame')
    return new FakeFrame(this, { timestamp: this.timestamp })
  }
  close() {
    this.closed = true
    liveFrames.delete(this)
  }
}
const liveFrames = new Set<FakeFrame>()

const videoEncoders: FakeVideoEncoder[] = []
class FakeVideoEncoder {
  /** Scalability modes isConfigSupported refuses. */
  static noScalability = false
  state = 'unconfigured'
  encodeQueueSize = 0
  readonly keys: boolean[] = []
  readonly configs: { framerate?: number; contentHint?: string; width?: number; height?: number; scalabilityMode?: string }[] = []
  readonly ts: number[] = []
  constructor(readonly init: { output: (c: unknown) => void }) {
    videoEncoders.push(this)
  }
  static async isConfigSupported(c: { scalabilityMode?: string }) {
    return { supported: !(FakeVideoEncoder.noScalability && c.scalabilityMode), config: c }
  }
  configure(c: { framerate?: number; contentHint?: string }) {
    this.configs.push(c)
    this.state = 'configured'
  }
  encode(f: FakeFrame, o?: { keyFrame?: boolean }) {
    if (f.closed) throw new Error('encode of a closed frame')
    const key = o?.keyFrame ?? false
    this.keys.push(key)
    this.ts.push(f.timestamp)
    this.init.output({ type: key ? 'key' : 'delta', timestamp: f.timestamp, byteLength: 10, copyTo: (d: Uint8Array) => d.fill(1) })
  }
  close() {
    this.state = 'closed'
  }
}

class FakeVideoDecoder {
  state = 'unconfigured'
  decodeQueueSize = 0
  constructor(readonly init: { output: (f: unknown) => void }) {}
  static async isConfigSupported(c: unknown) {
    return { supported: true, config: c }
  }
  configure() {
    this.state = 'configured'
  }
  decode() {}
  close() {
    this.state = 'closed'
  }
}

class FakeAudioEncoder {
  state = 'unconfigured'
  static configs: AudioEncoderConfig[] = []
  constructor(readonly init: { output: (c: unknown) => void }) {}
  configure(c: AudioEncoderConfig) {
    FakeAudioEncoder.configs.push(c)
    this.state = 'configured'
  }
  encode(d: { timestamp: number }) {
    const ts = d.timestamp
    queueMicrotask(() => this.init.output({ timestamp: ts, byteLength: 3, copyTo: (dst: Uint8Array) => dst.set([1, 2, 3]) }))
  }
  flush() {
    return Promise.resolve()
  }
  close() {
    this.state = 'closed'
  }
}

class FakeAudioDecoder {
  static configs: AudioDecoderConfig[] = []
  state = 'unconfigured'
  decodeQueueSize = 0
  constructor(private readonly init: { output: (d: unknown) => void }) {}
  configure(c: AudioDecoderConfig) {
    FakeAudioDecoder.configs.push(c)
    this.state = 'configured'
  }
  decode(chunk: { timestamp: number }) {
    queueMicrotask(() =>
      this.init.output({ timestamp: chunk.timestamp, numberOfFrames: 960, copyTo: (d: Float32Array) => d.fill(0.1), close() {} }),
    )
  }
  close() {
    this.state = 'closed'
  }
}

class FakeAudioData {
  readonly timestamp: number
  constructor(init: { timestamp: number }) {
    this.timestamp = init.timestamp
  }
  close() {}
}

beforeAll(() => {
  vi.stubGlobal('VideoFrame', FakeFrame)
  vi.stubGlobal('VideoEncoder', FakeVideoEncoder)
  vi.stubGlobal('VideoDecoder', FakeVideoDecoder)
  vi.stubGlobal('EncodedVideoChunk', class {})
  vi.stubGlobal('AudioEncoder', FakeAudioEncoder)
  vi.stubGlobal('AudioDecoder', FakeAudioDecoder)
  vi.stubGlobal('AudioData', FakeAudioData)
  vi.stubGlobal('EncodedAudioChunk', class {
    readonly timestamp: number
    constructor(i: { timestamp: number }) {
      this.timestamp = i.timestamp
    }
  })
})

afterEach(() => {
  videoEncoders.length = 0
})

let identity: Identity
beforeAll(async () => {
  identity = await loadIdentity({ store: memoryStore(), persist: async () => undefined })
})

// ─── harness ────────────────────────────────────────────────────────────────

const INFO: ServerInfo = { name: 't', version: 'v', protocol: 1, url: 'https://e.test:1/neo/v1', certHashes: [], passwordRequired: false, maxUsers: 9 }
const SHARE_CFG = { enabled: true, maxWidth: 1920, maxHeight: 1080, maxFps: 30, maxBitrate: 2_000_000, maxFrameBytes: 1 << 20, maxAudioBitrate: 138_000, maxSharesPerChannel: 2 }
const ALICE_SHARE = {
  shareId: 9,
  codec: 'vp09.00.10.08',
  width: 1280,
  height: 720,
  framerate: 30,
  hasAudio: true,
  audioChannels: 2,
  layers: [{ width: 1280, height: 720, bitrate: 2_000_000, transcoded: false }],
  temporalLayers: 3,
}

type Ev = { [K in keyof EngineEvents]: { k: K; e: EngineEvents[K] } }[keyof EngineEvents]

function harness() {
  const h = {
    events: [] as Ev[],
    side: [] as ShareSide[],
    transports: [] as FakeTransport[],
    core: null as unknown as EngineCore,
    of<K extends keyof EngineEvents>(k: K): EngineEvents[K][] {
      return h.events.filter((e) => e.k === k).map((e) => e.e) as never
    },
    local(): LocalShareState[] {
      return h.of('localShare')
    },
  }
  h.core = new EngineCore((k, e) => h.events.push({ k, e } as Ev), {
    identity: async () => identity,
    session: {
      fetchInfo: async () => INFO,
      dial: async () => {
        const t = new FakeTransport()
        h.transports.push(t)
        return t
      },
      random: () => 0.5,
      handshakeTimeoutMs: 2000,
    },
    encoder: null,
    statsIntervalMs: 0,
    side: (m) => {
      if (m.t !== 'cameraEnded' && m.t !== 'cameraDebug') h.side.push(m)
    },
  })
  return h
}

async function until(f: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!f()) {
    if (Date.now() > end) throw new Error('until: timed out')
    await new Promise((r) => setTimeout(r, 2))
  }
}

/** alice (50), a real E2ee peer: share audio is end-to-end encrypted (docs/e2ee.md). */
let alice: E2ee
let aliceIdentity: Identity

async function serve(h: ReturnType<typeof harness>, index: number, session: number): Promise<FakeTransport> {
  await until(() => h.transports.length > index)
  const t = h.transports[index]!
  expect((await t.next()).msg.case).toBe('hello')
  t.push({ msg: { case: 'serverHello', value: { protoMajor: 2, challenge: new Uint8Array(32), serverId: new Uint8Array(16) } } })
  const auth = await t.next()
  if (auth.msg.case !== 'authenticate') throw new Error('expected authenticate')
  aliceIdentity ??= await loadIdentity({ store: memoryStore(), persist: async () => undefined })
  const { peers, users } = await transportPeers(t, { session, identity, key: auth.msg.value.e2eeKey! }, [{ session: 50, identity: aliceIdentity }], new Uint8Array(16))
  alice = peers.get(50)!
  const me = { ...users.get(session)!, name: 'me', channelId: 0 } as UserInit
  const a = { ...users.get(50)!, name: 'alice', channelId: 0, screenShare: ALICE_SHARE } as UserInit
  t.push({ msg: { case: 'serverConfig', value: { serverName: 'S', maxVoiceDatagram: 1000, screenShare: SHARE_CFG } } })
  t.push({ msg: { case: 'channelState', value: { channelId: 0, name: 'Root' } } })
  t.push({ msg: { case: 'userState', value: me } })
  t.push({ msg: { case: 'userState', value: a } })
  t.push({ stateVersion: 5n, msg: { case: 'serverSync', value: { session } } })
  syncPeers(peers, [me, a], [{ channelId: 0, name: 'Root' }])
  await until(() => h.core.status().phase === 'connected')
  return t
}

/** The next control message of a case (skipping others, e.g. pings). */
async function expectMsg(t: FakeTransport, kind: string): Promise<ClientMessage> {
  for (;;) {
    const m = await t.next()
    if (m.msg.case === kind) return m
  }
}

/** A capture whose frames the test pushes. */
function capture() {
  let ctl!: ReadableStreamDefaultController<VideoFrame>
  const video = new ReadableStream<VideoFrame>({ start: (c) => void (ctl = c) })
  return {
    video,
    frame: (size: [number, number] = [0, 0]) =>
      ctl.enqueue(new FakeFrame({ displayWidth: size[0], displayHeight: size[1] }) as unknown as VideoFrame),
    end: () => ctl.close(),
  }
}

function audioPort() {
  const sent: unknown[] = []
  const port = { onmessage: null as ((ev: { data: unknown }) => void) | null, postMessage: (m: unknown) => sent.push(m), start() {}, close() {} }
  return { port: port as unknown as MessagePort, sent, frame: () => port.onmessage!({ data: { t: 'frame', pcm: new Float32Array(1920), db: -20, clip: false } }) }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('screen sharing: sending', () => {
  it('declares a fitted size, goes live with the share id and streams GOPs; share audio as type 2', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const t = await serve(h, 0, 7)
    const cap = capture()
    const ap = audioPort()
    const p = h.core.startShare({ video: cap.video, width: 2560, height: 1440, fps: 60, audioChannels: 2, audio: true, audioPort: ap.port, gen: 1 })
    const start = await expectMsg(t, 'screenShareStart')
    if (start.msg.case !== 'screenShareStart') throw new Error()
    expect(start.msg.value).toMatchObject({ codec: 'vp09.00.10.08', codedWidth: 1920, codedHeight: 1080, framerate: 30, hasAudio: true, audioChannels: 2 })
    // Larger than 1280x720: a second layer fitted into it, with a quarter of the budget; no temporal layers (FAST_TEMPORAL_LAYERS).
    expect(start.msg.value.layers.map((l) => [l.width, l.height, l.bitrate, l.transcoded])).toEqual([
      [1920, 1080, 1_500_000, false],
      [1280, 720, 500_000, false],
    ])
    expect(start.msg.value.temporalLayers).toBe(1)
    expect(h.local().at(-1)).toEqual({ phase: 'starting' })
    t.push({ req: start.req, msg: { case: 'screenShareStarted', value: { shareId: 77 } } })
    expect(await p).toEqual({ ok: true })
    expect(h.local().at(-1)).toMatchObject({ phase: 'live', shareId: 77, width: 1920, height: 1080, hasAudio: true, audioCaptured: true })

    cap.frame()
    await until(() => t.videoUp.length === 2 && t.videoUp.every((v) => v.writes.length >= 2))
    // One stream per layer, each its own GOP sequence: [0x04][share 77][layer][gop 1].
    expect(t.videoUp.map((v) => [...v.writes[0]!]).sort()).toEqual([
      [0x04, 0, 0, 0, 77, 0, 0, 0, 0, 1],
      [0x04, 0, 0, 0, 77, 1, 0, 0, 0, 1],
    ])
    expect(videoEncoders.map((e) => [e.configs[0]!.width, e.configs[0]!.height, e.configs[0]!.scalabilityMode])).toEqual([
      [1920, 1080, undefined],
      [1280, 720, undefined],
    ])

    expect(ap.sent).toEqual([{ t: 'start' }])
    ap.frame()
    await until(() => t.datagrams.some((d) => d[0]! >> 4 === 2))
    // Encrypted on the share audio stream; alice, in the channel, opens it.
    const sa = decodeClientShareAudio(t.datagrams.find((d) => d[0]! >> 4 === 2)!)!
    expect(sa.body.length).toBe(8 + 3 + 16)
    expect((await alice.open({ type: 2, context: -1, sender: 7, seq: sa.seq, terminator: false, body: sa.body }))?.opus).toEqual(Uint8Array.of(1, 2, 3))
    expect(FakeAudioEncoder.configs.at(-1)).toMatchObject({ numberOfChannels: 2, bitrate: 96_000 })

    // Share audio off: ScreenShareUpdate, then no more type 2.
    const off = h.core.setShareAudio(false)
    const upd = await expectMsg(t, 'screenShareUpdate')
    t.push({ req: upd.req, msg: { case: 'result', value: { code: 0 } } })
    expect((await off).ok).toBe(true)
    expect(h.local().at(-1)).toMatchObject({ phase: 'live', hasAudio: false })

    // The capture ends: ScreenShareStop, idle, and the main thread is told.
    cap.end()
    await expectMsg(t, 'screenShareStop')
    expect(h.local().at(-1)).toEqual({ phase: 'idle' })
    expect(h.side).toContainEqual({ t: 'shareEnded', gen: 1 })
    h.core.dispose()
  })

  it('a refused start resolves with the error and goes idle', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const t = await serve(h, 0, 7)
    const p = h.core.startShare({ video: capture().video, width: 1280, height: 720, fps: 30, audioChannels: 0, audio: false, gen: 3 })
    const start = await expectMsg(t, 'screenShareStart')
    t.push({ req: start.req, msg: { case: 'result', value: { code: 1, message: 'no ScreenShare permission' } } })
    expect(await p).toEqual({ ok: false, error: 'no ScreenShare permission' })
    expect(h.local().at(-1)).toEqual({ phase: 'idle', error: 'no ScreenShare permission' })
    expect(h.side).toContainEqual({ t: 'shareEnded', gen: 3 })
    h.core.dispose()
  })

  it('declares temporal layers only where the browser can encode them, and none in high quality', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const t = await serve(h, 0, 7)
    FakeVideoEncoder.noScalability = true
    try {
      const p = h.core.startShare({ video: capture().video, width: 1280, height: 720, fps: 30, audioChannels: 0, audio: false, gen: 1, mode: 'fast' })
      const start = await expectMsg(t, 'screenShareStart')
      if (start.msg.case !== 'screenShareStart') throw new Error()
      expect(start.msg.value.temporalLayers).toBe(1)
      // 1280x720: one layer, the whole budget.
      expect(start.msg.value.layers.map((l) => [l.width, l.height, l.bitrate])).toEqual([[1280, 720, 2_000_000]])
      t.push({ req: start.req, msg: { case: 'screenShareStarted', value: { shareId: 5 } } })
      await p
    } finally {
      FakeVideoEncoder.noScalability = false
    }
    const sw = h.core.setShareMode('quality', 5)
    const again = await expectMsg(t, 'screenShareStart')
    if (again.msg.case !== 'screenShareStart') throw new Error()
    expect(again.msg.value.temporalLayers).toBe(1)
    t.push({ req: again.req, msg: { case: 'screenShareStarted', value: { shareId: 6 } } })
    await sw
    h.core.dispose()
  })

  it('a keyframe request names the layer: only that layer\'s encoder makes one', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const t = await serve(h, 0, 7)
    const cap = capture()
    const p = h.core.startShare({ video: cap.video, width: 1920, height: 1080, fps: 30, audioChannels: 0, audio: false, gen: 1, mode: 'quality' })
    const start = await expectMsg(t, 'screenShareStart')
    t.push({ req: start.req, msg: { case: 'screenShareStarted', value: { shareId: 5 } } })
    await p
    cap.frame([1920, 1080])
    await until(() => videoEncoders.length === 2 && videoEncoders.every((e) => e.keys.length === 1))
    t.push({ msg: { case: 'keyframeRequest', value: { shareId: 5, layer: 1 } } })
    await sleep(1100) // keyframes at most 1/s
    cap.frame([1920, 1080])
    await until(() => videoEncoders.every((e) => e.keys.length === 2))
    expect(videoEncoders[0]!.keys).toEqual([true, false])
    expect(videoEncoders[1]!.keys).toEqual([true, true])
    h.core.dispose()
    expect(liveFrames.size).toBe(0)
  })

  it('keyframe requests reach the encoder; the server ending your share goes idle', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const t = await serve(h, 0, 7)
    const cap = capture()
    // High quality: frames are encoded as they come (no frame clock repeating them).
    const p = h.core.startShare({ video: cap.video, width: 1280, height: 720, fps: 30, audioChannels: 0, audio: false, gen: 1, mode: 'quality' })
    const start = await expectMsg(t, 'screenShareStart')
    t.push({ req: start.req, msg: { case: 'screenShareStarted', value: { shareId: 5 } } })
    await p
    cap.frame()
    await until(() => videoEncoders[0]?.keys.length === 1)
    t.push({ msg: { case: 'keyframeRequest', value: { shareId: 5, layer: 0 } } })
    await sleep(1100) // keyframes at most 1/s
    cap.frame()
    await until(() => videoEncoders[0]!.keys.length === 2)
    expect(videoEncoders[0]!.keys).toEqual([true, true])

    t.push({ msg: { case: 'userState', value: { session: 7, screenShare: { shareId: 0 } } } })
    await until(() => h.local().at(-1)?.phase === 'idle')
    expect(h.local().at(-1)).toMatchObject({ phase: 'idle', error: expect.any(String) })
    expect(h.side).toContainEqual({ t: 'shareEnded', gen: 1 })
    h.core.dispose()
  })

  it('a captured surface that settles on another shape is shared again at that shape', async () => {
    const real = performance.now.bind(performance)
    let skew = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => real() + skew)
    try {
      const h = harness()
      h.core.connect({ address: 'a', name: 'me' })
      const t = await serve(h, 0, 7)
      const cap = capture()
      const p = h.core.startShare({ video: cap.video, width: 1280, height: 720, fps: 30, audioChannels: 0, audio: false, gen: 1 })
      const start = await expectMsg(t, 'screenShareStart')
      t.push({ req: start.req, msg: { case: 'screenShareStarted', value: { shareId: 5 } } })
      await p
      cap.frame([1280, 720])
      await until(() => videoEncoders[0]?.keys.length === 1)
      // The shared window turns portrait: letterboxed at first, no restart...
      for (const dt of [100, 100, 1000]) {
        skew += dt
        cap.frame([720, 1280])
        await sleep(5)
      }
      expect(h.local().at(-1)).toMatchObject({ phase: 'live', shareId: 5 })
      // ...and once the shape has held for RESHAPE_SETTLE_MS, a new share at its size.
      skew += 1000
      cap.frame([720, 1280])
      const again = await expectMsg(t, 'screenShareStart')
      if (again.msg.case !== 'screenShareStart') throw new Error()
      expect(again.msg.value).toMatchObject({ codedWidth: 606, codedHeight: 1080 })
      t.push({ req: again.req, msg: { case: 'screenShareStarted', value: { shareId: 6 } } })
      await until(() => h.local().at(-1)?.phase === 'live')
      expect(h.local().at(-1)).toMatchObject({ phase: 'live', shareId: 6, width: 606, height: 1080 })
      h.core.dispose()
    } finally {
      clock.mockRestore()
    }
  })

  it('fast by default: declares 30 fps and sends on an even frame clock, repeating a still screen', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const t = await serve(h, 0, 7)
    const cap = capture()
    const p = h.core.startShare({ video: cap.video, width: 1280, height: 720, fps: 30, audioChannels: 0, audio: false, gen: 1 })
    const start = await expectMsg(t, 'screenShareStart')
    if (start.msg.case !== 'screenShareStart') throw new Error()
    expect(start.msg.value.framerate).toBe(30)
    t.push({ req: start.req, msg: { case: 'screenShareStarted', value: { shareId: 5 } } })
    await p
    expect(h.local().at(-1)).toMatchObject({ phase: 'live', mode: 'fast', framerate: 30 })
    // One captured frame, then nothing (a still screen): it still goes out at 30 fps.
    cap.frame([1280, 720])
    await sleep(400)
    const enc = videoEncoders[0]!
    expect(enc.configs[0]).toMatchObject({ framerate: 30, contentHint: 'motion' })
    expect(enc.keys.length).toBeGreaterThanOrEqual(9)
    const gaps = enc.ts.slice(1).map((x, i) => x - enc.ts[i]!)
    for (const g of gaps) expect(Math.abs(g - 1e6 / 30)).toBeLessThanOrEqual(1)
    h.core.dispose()
    expect(liveFrames.size).toBe(0)
  })

  it('switching mode restarts the share at the new frame rate, with the last picture, and back', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const t = await serve(h, 0, 7)
    const cap = capture()
    const p = h.core.startShare({ video: cap.video, width: 1280, height: 720, fps: 30, audioChannels: 0, audio: false, gen: 1, mode: 'fast' })
    const start = await expectMsg(t, 'screenShareStart')
    t.push({ req: start.req, msg: { case: 'screenShareStarted', value: { shareId: 5 } } })
    await p
    cap.frame([1280, 720])
    await until(() => (videoEncoders[0]?.keys.length ?? 0) >= 2)

    const sw = h.core.setShareMode('quality', 5)
    const again = await expectMsg(t, 'screenShareStart')
    if (again.msg.case !== 'screenShareStart') throw new Error()
    expect(again.msg.value).toMatchObject({ framerate: 5, codedWidth: 1280, codedHeight: 720 })
    expect(h.local().at(-1)).toEqual({ phase: 'starting' })
    t.push({ req: again.req, msg: { case: 'screenShareStarted', value: { shareId: 6 } } })
    expect(await sw).toEqual({ ok: true })
    expect(h.local().at(-1)).toMatchObject({ phase: 'live', shareId: 6, mode: 'quality', framerate: 5 })
    // The new encoder starts from the last captured picture at once (no new capture frame needed).
    const hq = videoEncoders.at(-1)!
    await until(() => hq.keys.length === 1)
    expect(hq.keys).toEqual([true])
    expect(hq.configs[0]).toMatchObject({ framerate: 5, contentHint: 'detail' })
    // High quality does not repeat a still screen.
    await sleep(300)
    expect(hq.keys).toHaveLength(1)
    // Old encoder is done: nothing more on it.
    const n = videoEncoders[0]!.keys.length
    await sleep(100)
    expect(videoEncoders[0]!.keys.length).toBe(n)

    // The same mode again: nothing to do.
    expect(await h.core.setShareMode('quality')).toEqual({ ok: true })
    const back = h.core.setShareMode('fast', 30)
    const third = await expectMsg(t, 'screenShareStart')
    if (third.msg.case !== 'screenShareStart') throw new Error()
    expect(third.msg.value.framerate).toBe(30)
    t.push({ req: third.req, msg: { case: 'screenShareStarted', value: { shareId: 8 } } })
    expect(await back).toEqual({ ok: true })
    expect(h.local().at(-1)).toMatchObject({ phase: 'live', shareId: 8, mode: 'fast', framerate: 30 })
    h.core.dispose()
    expect(liveFrames.size).toBe(0)
  })

  it('switching mode without a share says so', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    await serve(h, 0, 7)
    expect(await h.core.setShareMode('quality')).toEqual({ ok: false, error: expect.stringMatching(/not sharing/) })
    h.core.dispose()
  })

  it('shows starting while reconnecting and shares again on the new session', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const t = await serve(h, 0, 7)
    const p = h.core.startShare({ video: capture().video, width: 1280, height: 720, fps: 30, audioChannels: 0, audio: false, gen: 1 })
    const start = await expectMsg(t, 'screenShareStart')
    t.push({ req: start.req, msg: { case: 'screenShareStarted', value: { shareId: 5 } } })
    await p
    t.end(0)
    await until(() => h.core.status().phase === 'reconnecting')
    expect(h.local().at(-1)).toEqual({ phase: 'starting' })
    h.core.retryNow()
    const t2 = await serve(h, 1, 8)
    const again = await expectMsg(t2, 'screenShareStart')
    t2.push({ req: again.req, msg: { case: 'screenShareStarted', value: { shareId: 6 } } })
    await until(() => h.local().at(-1)?.phase === 'live')
    expect(h.local().at(-1)).toMatchObject({ phase: 'live', shareId: 6 })
    h.core.disconnect()
    await until(() => h.local().at(-1)?.phase === 'idle')
    h.core.dispose()
  })
})

describe('screen sharing: watching', () => {
  it('watches a sharer, routes its streams and share audio, and never lights talking', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const t = await serve(h, 0, 7)
    expect((await h.core.watch(51)).ok).toBe(false) // not sharing
    expect(await h.core.watch(7)).toMatchObject({ ok: false, error: { code: 'invalid-argument' } })

    const w = h.core.watch(50)
    const m = await expectMsg(t, 'screenShareWatch')
    if (m.msg.case !== 'screenShareWatch') throw new Error()
    expect(m.msg.value).toMatchObject({ session: 50, watch: true })
    t.push({ req: m.req, msg: { case: 'result', value: { code: 0 } } })
    expect((await w).ok).toBe(true)

    const sealed = (await alice.seal(32, { type: 2, seq: 2, terminator: false, opus: Uint8Array.of(31 << 3, 1) }))!
    t.deliver(encodeServerShareAudio({ sender: 50, seq: 2, terminator: false, body: sealed.body }))
    t.deliver(encodeServerShareAudio({ sender: 99, seq: 2, terminator: false, body: sealed.body })) // not watched
    await until(() => h.side.some((s) => s.t === 'shareSpeaker'))
    expect(h.side).toContainEqual({ t: 'shareSpeaker', session: 50, on: true })
    expect(h.core.e2ee.stats().framesOpened).toBe(1)
    expect(h.side.filter((s) => s.t === 'shareSpeaker')).toHaveLength(1)
    // alice declared stereo share audio: it is decoded in stereo.
    expect(FakeAudioDecoder.configs.at(-1)).toMatchObject({ codec: 'opus', numberOfChannels: 2 })
    expect(h.of('talking')).toEqual([])
    expect(h.of('needSpeaker')).toEqual([])

    // A stream for the watched share is read (not cancelled); after unwatch it is.
    const s1 = t.pushVideo()
    s1.push(Uint8Array.of(50, 0, 0, 0, 9, 0, 0, 0, 0, 1))
    await sleep(10)
    expect(s1.cancelled).toBeUndefined()
    h.core.unwatch(50)
    expect(await expectMsg(t, 'screenShareWatch')).toMatchObject({ msg: { value: { session: 50, watch: false } } })
    expect(h.side).toContainEqual({ t: 'shareSpeaker', session: 50, on: false })
    await until(() => s1.cancelled !== undefined)
    h.core.dispose()
  })

  it('the share ending, or a refused watch, drops the viewer', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const t = await serve(h, 0, 7)
    const w = h.core.watch(50)
    const m = await expectMsg(t, 'screenShareWatch')
    t.push({ req: m.req, msg: { case: 'result', value: { code: 1, message: 'no' } } })
    expect((await w).ok).toBe(false)
    const s = t.pushVideo()
    s.push(Uint8Array.of(50, 0, 0, 0, 9, 0, 0, 0, 0, 1))
    await until(() => s.cancelled === 0x13)
    h.core.dispose()
  })
})
