// Camera video through EngineCore over a FakeTransport, with fake WebCodecs
// (docs/protocol.md section 12). The harness follows share.test.ts.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { EngineEvents, LocalCameraState } from '../contracts/engine'
import { FakeTransport } from '../net/fakeTransport'
import { loadIdentity, memoryStore, type Identity } from '../net/identity'
import type { ServerInfo } from '../net/info'
import type { ClientMessage } from '../net/proto/gen/neo/v1/neo_pb'
import { EngineCore } from './core'
import type { CameraSide } from './camera'
import type { ShareSide } from './share'
import { transportPeers, type UserInit } from '../e2ee/fakeServer'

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
  }
  clone() {
    if (this.closed) throw new Error('clone of a closed frame')
    return new FakeFrame(this, { timestamp: this.timestamp })
  }
  close() {
    this.closed = true
  }
}

const videoEncoders: FakeVideoEncoder[] = []
class FakeVideoEncoder {
  /** Scalability modes isConfigSupported refuses. */
  static noScalability = false
  state = 'unconfigured'
  encodeQueueSize = 0
  readonly keys: boolean[] = []
  readonly configs: { framerate?: number; width?: number; height?: number; scalabilityMode?: string }[] = []
  constructor(readonly init: { output: (c: unknown) => void }) {
    videoEncoders.push(this)
  }
  static async isConfigSupported(c: { scalabilityMode?: string }) {
    return { supported: !(FakeVideoEncoder.noScalability && c.scalabilityMode), config: c }
  }
  configure(c: { framerate?: number }) {
    this.configs.push(c)
    this.state = 'configured'
  }
  encode(f: FakeFrame, o?: { keyFrame?: boolean }) {
    if (f.closed) throw new Error('encode of a closed frame')
    const key = o?.keyFrame ?? false
    this.keys.push(key)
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

class FakeOffscreenCanvas {
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
  getContext() {
    return null
  }
}

beforeAll(() => {
  vi.stubGlobal('VideoFrame', FakeFrame)
  vi.stubGlobal('VideoEncoder', FakeVideoEncoder)
  vi.stubGlobal('VideoDecoder', FakeVideoDecoder)
  vi.stubGlobal('EncodedVideoChunk', class {})
})

afterEach(() => {
  videoEncoders.length = 0
  FakeVideoEncoder.noScalability = false
})

let identity: Identity
beforeAll(async () => {
  identity = await loadIdentity({ store: memoryStore(), persist: async () => undefined })
})

// ─── harness ────────────────────────────────────────────────────────────────

const INFO: ServerInfo = { name: 't', version: 'v', protocol: 1, url: 'https://e.test:1/neo/v1', certHashes: [], passwordRequired: false, maxUsers: 9 }
const SHARE_CFG = { enabled: true, maxWidth: 1920, maxHeight: 1080, maxFps: 30, maxBitrate: 2_000_000, maxFrameBytes: 1 << 20, maxAudioBitrate: 138_000, maxSharesPerChannel: 2 }
const CAMERA_CFG = { enabled: true, maxWidth: 1280, maxHeight: 720, maxFps: 30, maxBitrate: 2_000_000, maxFrameBytes: 1 << 20, maxCamerasPerChannel: 8 }
const ALICE_SHARE = {
  shareId: 9,
  codec: 'vp09.00.10.08',
  width: 1280,
  height: 720,
  framerate: 30,
  hasAudio: false,
  audioChannels: 0,
  layers: [{ width: 1280, height: 720, bitrate: 2_000_000, transcoded: false }],
  temporalLayers: 3,
}
function cam(shareId: number) {
  return {
    shareId,
    codec: 'vp09.00.10.08',
    width: 1280,
    height: 720,
    framerate: 30,
    layers: [
      { width: 1280, height: 720, bitrate: 1_500_000, transcoded: false },
      { width: 640, height: 360, bitrate: 500_000, transcoded: false },
    ],
    temporalLayers: 3,
  }
}

const ME = 7
const ALICE = 50 // camera 31, and a screen share (9)
const BOB = 51 // camera 32
const CAROL = 52 // no camera

const CAP_A = { maxShortSide: 360, maxFps: 30, maxBitrate: 0 }
const CAP_B = { maxShortSide: 720, maxFps: 0, maxBitrate: 0 }

type Ev = { [K in keyof EngineEvents]: { k: K; e: EngineEvents[K] } }[keyof EngineEvents]

function harness() {
  const h = {
    events: [] as Ev[],
    side: [] as (ShareSide | CameraSide)[],
    transports: [] as FakeTransport[],
    core: null as unknown as EngineCore,
    of<K extends keyof EngineEvents>(k: K): EngineEvents[K][] {
      return h.events.filter((e) => e.k === k).map((e) => e.e) as never
    },
    local(): LocalCameraState[] {
      return h.of('localCamera')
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
      if (m.t !== 'cameraDebug') h.side.push(m)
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

interface ServeOpts {
  cameraCfg?: Partial<typeof CAMERA_CFG>
  /** Your own camera in the snapshot. */
  myCamera?: number
}

/** Answers the handshake and syncs: me (7), alice (50, camera 31 + screen share), bob (51, camera 32), carol (52). Returns the transport and the Hello. */
async function serve(h: ReturnType<typeof harness>, index: number, o: ServeOpts = {}): Promise<{ t: FakeTransport; hello: ClientMessage }> {
  await until(() => h.transports.length > index)
  const t = h.transports[index]!
  const hello = await t.next()
  expect(hello.msg.case).toBe('hello')
  t.push({ msg: { case: 'serverHello', value: { protoMajor: 2, challenge: new Uint8Array(32), serverId: new Uint8Array(16) } } })
  const auth = await t.next()
  if (auth.msg.case !== 'authenticate') throw new Error('expected authenticate')
  const { users } = await transportPeers(t, { session: ME, identity, key: auth.msg.value.e2eeKey! }, [], new Uint8Array(16))
  const me = { ...users.get(ME)!, name: 'me', channelId: 0, ...(o.myCamera ? { camera: cam(o.myCamera) } : {}) } as UserInit
  t.push({ msg: { case: 'serverConfig', value: { serverName: 'S', maxVoiceDatagram: 1000, screenShare: SHARE_CFG, camera: { ...CAMERA_CFG, ...o.cameraCfg } } } })
  t.push({ msg: { case: 'channelState', value: { channelId: 0, name: 'Root' } } })
  t.push({ msg: { case: 'channelState', value: { channelId: 1, name: 'One', parent: 0 } } })
  t.push({ msg: { case: 'userState', value: me } })
  t.push({ msg: { case: 'userState', value: { session: ALICE, name: 'alice', channelId: 0, screenShare: ALICE_SHARE, camera: cam(31) } } })
  t.push({ msg: { case: 'userState', value: { session: BOB, name: 'bob', channelId: 0, camera: cam(32) } } })
  t.push({ msg: { case: 'userState', value: { session: CAROL, name: 'carol', channelId: 0 } } })
  t.push({ stateVersion: 5n, msg: { case: 'serverSync', value: { session: ME } } })
  await until(() => h.core.status().phase === 'connected')
  return { t, hello }
}

/** The next control message of a case (skipping others, e.g. pings). */
async function expectMsg(t: FakeTransport, kind: string): Promise<ClientMessage> {
  for (;;) {
    const m = await t.next()
    if (m.msg.case === kind) return m
  }
}

/** The next CameraWatch's entries (cap fields as plain numbers; none for an unwatch). */
async function expectWatch(t: FakeTransport): Promise<{ req: number; subs: { session: number; watch: boolean; cap?: { maxShortSide: number; maxFps: number; maxBitrate: number } }[] }> {
  const m = await expectMsg(t, 'cameraWatch')
  if (m.msg.case !== 'cameraWatch') throw new Error()
  return {
    req: m.req,
    subs: m.msg.value.subscriptions.map((s) => ({
      session: s.session,
      watch: s.watch,
      ...(s.cap ? { cap: { maxShortSide: s.cap.maxShortSide, maxFps: s.cap.maxFps, maxBitrate: s.cap.maxBitrate } } : {}),
    })),
  }
}

function ok(t: FakeTransport, req: number): void {
  t.push({ req, msg: { case: 'result', value: { code: 0 } } })
}

/** No CameraWatch arrives within ms (longer than WATCH_GAP_MS). */
async function noWatch(t: FakeTransport, ms = 400): Promise<void> {
  await sleep(ms)
  expect(t.drain().filter((m) => m.msg.case === 'cameraWatch')).toEqual([])
}

/** A capture whose frames the test pushes. */
function capture() {
  let ctl!: ReadableStreamDefaultController<VideoFrame>
  const video = new ReadableStream<VideoFrame>({ start: (c) => void (ctl = c) })
  return {
    video,
    frame: (size: [number, number] = [1280, 720]) =>
      ctl.enqueue(new FakeFrame({ displayWidth: size[0], displayHeight: size[1] }) as unknown as VideoFrame),
    end: () => ctl.close(),
  }
}

/** A 0x14/0x15 header: sender (uvarint), share id (u32 BE), layer, gop (u32 BE). */
function videoHeader(sender: number, shareId: number, layer = 0): Uint8Array {
  return Uint8Array.of(sender, 0, 0, 0, shareId, layer, 0, 0, 0, 1)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ─── tests ──────────────────────────────────────────────────────────────────

describe('camera: Hello capability', () => {
  it('offers "camera-v1" only where VideoDecoder and OffscreenCanvas exist, and not with camera:false', async () => {
    const caps = async (camera: boolean | undefined): Promise<string[]> => {
      const h = harness()
      h.core.connect({ address: 'a', name: 'me', ...(camera === undefined ? {} : { camera }) })
      const { hello } = await serve(h, 0)
      h.core.dispose()
      if (hello.msg.case !== 'hello') throw new Error()
      return hello.msg.value.capabilities
    }
    // VideoDecoder but no OffscreenCanvas (as in this environment).
    expect(typeof (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas).toBe('undefined')
    expect(await caps(undefined)).not.toContain('camera-v1')
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas)
    try {
      expect(await caps(undefined)).toContain('camera-v1')
      expect(await caps(true)).toContain('camera-v1')
      expect(await caps(false)).not.toContain('camera-v1')
      // OffscreenCanvas but no VideoDecoder.
      vi.stubGlobal('VideoDecoder', undefined)
      expect(await caps(undefined)).not.toContain('camera-v1')
    } finally {
      vi.stubGlobal('VideoDecoder', FakeVideoDecoder)
      vi.stubGlobal('OffscreenCanvas', undefined)
    }
  })
})

describe('camera: watching', () => {
  it('sends one CameraWatch for the wanted live cameras (not yours, not dead ones), then cap changes and unwatches', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const { t } = await serve(h, 0, { myCamera: 40 })
    // Yourself and carol (no camera) are left out.
    h.core.camera.setWatch([
      { session: ALICE, cap: CAP_A },
      { session: BOB, cap: CAP_B },
      { session: ME, cap: CAP_A },
      { session: CAROL, cap: CAP_A },
    ])
    const w1 = await expectWatch(t)
    expect(w1.subs).toEqual([
      { session: ALICE, watch: true, cap: CAP_A },
      { session: BOB, watch: true, cap: CAP_B },
    ])
    ok(t, w1.req)

    // A new cap for alice: one watch entry with it; bob unchanged is not sent again.
    h.core.camera.setWatch([
      { session: ALICE, cap: CAP_B },
      { session: BOB, cap: CAP_B },
    ])
    const w2 = await expectWatch(t)
    expect(w2.subs).toEqual([{ session: ALICE, watch: true, cap: CAP_B }])
    ok(t, w2.req)

    // bob no longer wanted: watch false (no cap).
    h.core.camera.setWatch([{ session: ALICE, cap: CAP_B }])
    const w3 = await expectWatch(t)
    expect(w3.subs).toEqual([{ session: BOB, watch: false }])
    ok(t, w3.req)

    // The same set again: nothing to send.
    h.core.camera.setWatch([{ session: ALICE, cap: CAP_B }])
    await noWatch(t)
    h.core.dispose()
  })

  it('serialises requests: a change while one is in flight waits for its reply', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const { t } = await serve(h, 0)
    h.core.camera.setWatch([{ session: ALICE, cap: CAP_A }])
    const w1 = await expectWatch(t)
    expect(w1.subs).toEqual([{ session: ALICE, watch: true, cap: CAP_A }])
    h.core.camera.setWatch([
      { session: ALICE, cap: CAP_B },
      { session: BOB, cap: CAP_A },
    ])
    h.core.camera.setWatch([
      { session: ALICE, cap: CAP_B },
      { session: BOB, cap: CAP_B },
    ])
    await noWatch(t) // well past WATCH_GAP_MS: still waiting for w1's reply
    ok(t, w1.req)
    const w2 = await expectWatch(t)
    // Only the latest wanted set, as a diff against what the server applied.
    expect(w2.subs).toEqual([
      { session: ALICE, watch: true, cap: CAP_B },
      { session: BOB, watch: true, cap: CAP_B },
    ])
    ok(t, w2.req)
    await noWatch(t)
    h.core.dispose()
  })

  it('a NOT_FOUND batch applies nothing, goes again without that camera, which waits for a new share id', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const { t } = await serve(h, 0)
    h.core.camera.setWatch([
      { session: ALICE, cap: CAP_A },
      { session: BOB, cap: CAP_A },
    ])
    const w1 = await expectWatch(t)
    expect(w1.subs.map((s) => s.session)).toEqual([ALICE, BOB])
    t.push({ req: w1.req, msg: { case: 'result', value: { code: 14, session: BOB, message: 'no camera' } } })
    // At once (after the request gap) the same batch without bob: alice was not applied.
    const w2 = await expectWatch(t)
    expect(w2.subs).toEqual([{ session: ALICE, watch: true, cap: CAP_A }])
    ok(t, w2.req)
    await noWatch(t)
    // A new cap for alice: bob is still left out.
    h.core.camera.setWatch([
      { session: ALICE, cap: CAP_B },
      { session: BOB, cap: CAP_A },
    ])
    const w3 = await expectWatch(t)
    expect(w3.subs).toEqual([{ session: ALICE, watch: true, cap: CAP_B }])
    ok(t, w3.req)
    // The same share id again (another field changed) does not retry him either.
    t.push({ msg: { case: 'userState', value: { session: BOB, camera: { ...cam(32), framerate: 24 } } } })
    await noWatch(t)
    // bob's camera restarts with a new id: tried again.
    t.push({ msg: { case: 'userState', value: { session: BOB, camera: cam(33) } } })
    const w4 = await expectWatch(t)
    expect(w4.subs).toEqual([{ session: BOB, watch: true, cap: CAP_A }])
    ok(t, w4.req)
    h.core.dispose()
  })

  it('a camera ending is dropped without an unwatch; your channel move subscribes again to the wanted set', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const { t } = await serve(h, 0)
    h.core.camera.setWatch([
      { session: ALICE, cap: CAP_A },
      { session: BOB, cap: CAP_B },
    ])
    const w1 = await expectWatch(t)
    ok(t, w1.req)
    // alice's camera ends: the server dropped the subscription itself.
    t.push({ msg: { case: 'userState', value: { session: ALICE, camera: { shareId: 0 } } } })
    await noWatch(t)
    // A 0x15 for her old camera is no longer taken.
    const s = t.pushVideo(0x15)
    s.push(videoHeader(ALICE, 31))
    await until(() => s.cancelled === 0x13)
    // Her camera back (still wanted): subscribed again.
    t.push({ msg: { case: 'userState', value: { session: ALICE, camera: cam(34) } } })
    const w2 = await expectWatch(t)
    expect(w2.subs).toEqual([{ session: ALICE, watch: true, cap: CAP_A }])
    ok(t, w2.req)
    await noWatch(t)

    // You move: every subscription ended on the server; the wanted ones go out again, no unwatches.
    t.push({ msg: { case: 'userState', value: { session: ME, channelId: 1 } } })
    const w3 = await expectWatch(t)
    expect(w3.subs).toEqual([
      { session: ALICE, watch: true, cap: CAP_A },
      { session: BOB, watch: true, cap: CAP_B },
    ])
    ok(t, w3.req)
    await noWatch(t)
    h.core.dispose()
  })

  it('0x15 streams go to the camera viewers, 0x14 to the screen share viewers', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const { t } = await serve(h, 0)
    // Watch alice's screen share (share 9) and bob's camera (32); not alice's camera.
    const w = h.core.watch(ALICE)
    const sw = await expectMsg(t, 'screenShareWatch')
    ok(t, sw.req)
    expect((await w).ok).toBe(true)
    h.core.camera.setWatch([{ session: BOB, cap: CAP_A }])
    const cw = await expectWatch(t)
    ok(t, cw.req)

    const share14 = t.pushVideo(0x14)
    share14.push(videoHeader(ALICE, 9))
    const bob15 = t.pushVideo(0x15)
    bob15.push(videoHeader(BOB, 32))
    // A 0x15 with alice's screen share header: no camera viewer for her.
    const alice15 = t.pushVideo(0x15)
    alice15.push(videoHeader(ALICE, 9))
    // A 0x15 for alice's camera, which is not watched.
    const aliceCam15 = t.pushVideo(0x15)
    aliceCam15.push(videoHeader(ALICE, 31))
    // A 0x14 with bob's camera header: the screen share side has no viewer for him.
    const bob14 = t.pushVideo(0x14)
    bob14.push(videoHeader(BOB, 32))
    await until(() => alice15.cancelled !== undefined && aliceCam15.cancelled !== undefined && bob14.cancelled !== undefined)
    expect([alice15.cancelled, aliceCam15.cancelled, bob14.cancelled]).toEqual([0x13, 0x13, 0x13])
    await sleep(20)
    expect(share14.cancelled).toBeUndefined()
    expect(bob15.cancelled).toBeUndefined()
    h.core.dispose()
  })
})

describe('camera: sending', () => {
  it('refuses to start when the server has cameras turned off', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    await serve(h, 0, { cameraCfg: { enabled: false } })
    const r = await h.core.startCamera({ video: capture().video, width: 1280, height: 720, fps: 30, gen: 4, quality: 'auto', device: 'd' })
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/turned off/) })
    expect(h.local().at(-1)).toEqual({ phase: 'idle', error: expect.stringMatching(/turned off/) })
    expect(h.side).toContainEqual({ t: 'cameraEnded', gen: 4 })
    expect(videoEncoders).toHaveLength(0)
    h.core.dispose()
  })

  it('declares ladder step 0 with two layers and L1T3, goes live, and the server ending it goes idle', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const { t } = await serve(h, 0)
    const p = h.core.startCamera({ video: capture().video, width: 1280, height: 720, fps: 30, gen: 2, quality: 'auto', device: 'cam0' })
    const start = await expectMsg(t, 'cameraStart')
    if (start.msg.case !== 'cameraStart') throw new Error()
    const v = start.msg.value
    expect(v).toMatchObject({ codec: 'vp09.00.10.08', codedWidth: 1280, codedHeight: 720, framerate: 30, temporalLayers: 3 })
    expect(v.layers.map((l) => [l.width, l.height, l.bitrate, l.transcoded])).toEqual([
      [1280, 720, 1_500_000, false],
      [640, 360, 500_000, false],
    ])
    expect(v.layers.reduce((a, l) => a + l.bitrate, 0)).toBeLessThanOrEqual(CAMERA_CFG.maxBitrate)
    expect(h.local().at(-1)).toEqual({ phase: 'starting' })
    t.push({ req: start.req, msg: { case: 'cameraStarted', value: { shareId: 41 } } })
    expect(await p).toEqual({ ok: true })
    expect(h.local().at(-1)).toMatchObject({ phase: 'live', shareId: 41, width: 1280, height: 720, framerate: 30, quality: 'auto', device: 'cam0' })

    // The server ends your camera (a move, permission, admin mute...).
    t.push({ msg: { case: 'userState', value: { session: ME, camera: { shareId: 0 } } } })
    await until(() => h.local().at(-1)?.phase === 'idle')
    expect(h.local().at(-1)).toEqual({ phase: 'idle', error: expect.any(String) })
    expect(h.side).toContainEqual({ t: 'cameraEnded', gen: 2 })
    // Ended by the server: no CameraStop.
    await sleep(20)
    expect(t.drain().filter((m) => m.msg.case === 'cameraStop')).toEqual([])
    h.core.dispose()
  })

  it('declares no temporal layers where the browser cannot encode L1T3', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const { t } = await serve(h, 0)
    FakeVideoEncoder.noScalability = true
    const p = h.core.startCamera({ video: capture().video, width: 1280, height: 720, fps: 30, gen: 1, quality: 'auto', device: '' })
    const start = await expectMsg(t, 'cameraStart')
    if (start.msg.case !== 'cameraStart') throw new Error()
    expect(start.msg.value.temporalLayers).toBe(1)
    t.push({ req: start.req, msg: { case: 'cameraStarted', value: { shareId: 41 } } })
    expect(await p).toEqual({ ok: true })
    h.core.dispose()
  })

  it('a KeyframeRequest with the camera\'s id goes to the camera encoder, not the screen share', async () => {
    const h = harness()
    h.core.connect({ address: 'a', name: 'me' })
    const { t } = await serve(h, 0)
    const share = (h.core as unknown as { share: { onKeyframeRequest: (id: number, layer: number) => void } }).share
    const shareKf = vi.spyOn(share, 'onKeyframeRequest')
    const camKf = vi.spyOn(h.core.camera, 'onKeyframeRequest')
    const cap = capture()
    const p = h.core.startCamera({ video: cap.video, width: 1280, height: 720, fps: 30, gen: 1, quality: 'auto', device: '' })
    const start = await expectMsg(t, 'cameraStart')
    t.push({ req: start.req, msg: { case: 'cameraStarted', value: { shareId: 41 } } })
    await p
    cap.frame()
    await until(() => videoEncoders.length === 2 && videoEncoders.every((e) => e.keys.length >= 1))
    expect(videoEncoders.map((e) => e.keys[0])).toEqual([true, true])

    // The camera's id: handled by the camera (layer 1, the small one), not passed on.
    t.push({ msg: { case: 'keyframeRequest', value: { shareId: 41, layer: 1 } } })
    await until(() => camKf.mock.calls.length === 1)
    expect(camKf.mock.results[0]!.value).toBe(true)
    expect(shareKf).not.toHaveBeenCalled()
    // Keyframes at most 1/s: the small layer's comes about a second after its first (before its 2 s periodic one).
    await until(() => videoEncoders[1]!.keys.slice(1).includes(true), 1800)
    expect(videoEncoders[0]!.keys.slice(1)).not.toContain(true)

    // Another id: not the camera's, passed to the screen share.
    t.push({ msg: { case: 'keyframeRequest', value: { shareId: 9, layer: 0 } } })
    await until(() => shareKf.mock.calls.length === 1)
    expect(camKf.mock.results[1]!.value).toBe(false)
    expect(shareKf).toHaveBeenCalledWith(9, 0)
    h.core.dispose()
  })
})
