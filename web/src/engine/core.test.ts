import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CaptureOut, PlaybackIn } from '../contracts/worklet'
import type { DenoiserKind, EngineEvents } from '../contracts/engine'
import { VoiceEncoder } from '../audio/encoder'
import { SpeakerManager, type SpeakerManagerOptions } from '../audio/speakers'
import { decodeClientVoice, encodeServerVoice } from '../net/datagram'
import { FakeTransport } from '../net/fakeTransport'
import { loadIdentity, memoryStore, type Identity } from '../net/identity'
import type { ServerInfo } from '../net/info'
import { create } from '@bufbuild/protobuf'
import { ChannelStateSchema, ServerMessageSchema, UserStateSchema, type ClientMessage } from '../net/proto/gen/neo/v1/neo_pb'
import type { ClientMsgInit } from '../net/session'
import { E2ee } from '../e2ee/e2ee'
import { FakeEngine } from '../contracts/fakeEngine'
import { EngineCore, type CoreDeps, type DenoiserLike } from './core'
import { debugSnapshot, installDebugHook } from './debug'
import { createPublicApi, MAX_PLUGIN_DATA } from '../api/public'

// ─── fake WebCodecs (Node has none) ─────────────────────────────────────────

class FakeAudioData {
  readonly timestamp: number
  readonly numberOfFrames: number
  constructor(init: { timestamp: number; numberOfFrames?: number }) {
    this.timestamp = init.timestamp
    this.numberOfFrames = init.numberOfFrames ?? 960
  }
  close() {}
}

class FakeEncoder {
  state = 'unconfigured'
  constructor(private readonly init: { output: (c: unknown) => void }) {}
  configure() {
    this.state = 'configured'
  }
  encode(d: FakeAudioData) {
    const ts = d.timestamp
    queueMicrotask(() => this.init.output({ timestamp: ts, byteLength: 3, copyTo: (dst: Uint8Array) => dst.set([1, 2, 3]) }))
  }
  flush() {
    return new Promise<void>((r) => setTimeout(r, 0))
  }
  close() {
    this.state = 'closed'
  }
}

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
    queueMicrotask(() => {
      if (this.state === 'closed') return
      this.init.output({ timestamp: chunk.timestamp, numberOfFrames: 960, copyTo: (dst: Float32Array) => dst.fill(0.1), close() {} })
    })
  }
  close() {
    this.state = 'closed'
  }
}

beforeAll(() => {
  vi.stubGlobal('AudioData', FakeAudioData)
  vi.stubGlobal('AudioEncoder', FakeEncoder)
  vi.stubGlobal('AudioDecoder', FakeDecoder)
  vi.stubGlobal('EncodedAudioChunk', FakeChunk)
})

// ─── harness ────────────────────────────────────────────────────────────────

let identity: Identity
/** The other users in every snapshot: 50 alice and 51 bob, each a real E2ee peer. */
const PEERS = [50, 51] as const
const peerIdentity = new Map<number, Identity>()
beforeAll(async () => {
  identity = await loadIdentity({ store: memoryStore(), persist: async () => undefined })
  for (const s of PEERS) peerIdentity.set(s, await loadIdentity({ store: memoryStore(), persist: async () => undefined }))
})

const INFO: ServerInfo = { name: 't', version: 'v', protocol: 1, url: 'https://e.test:1/neo/v1', certHashes: [], passwordRequired: false, maxUsers: 9 }

type Ev = { [K in keyof EngineEvents]: { k: K; e: EngineEvents[K] } }[keyof EngineEvents]

interface H {
  core: EngineCore
  events: Ev[]
  transports: FakeTransport[]
  encoders: number
  of<K extends keyof EngineEvents>(k: K): EngineEvents[K][]
  /** The latest session's peers (the server relays sender keys between them and the engine). */
  peers: Map<number, E2ee>
  self: number
}

function harness(extra: Partial<CoreDeps> = {}): H {
  const h: H = {
    core: null!,
    events: [],
    transports: [],
    encoders: 0,
    of: (k) => h.events.filter((e) => e.k === k).map((e) => e.e) as never,
    peers: new Map(),
    self: 0,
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
    encoder: (o) => {
      h.encoders++
      return new VoiceEncoder({ ...o, seq: 100 })
    },
    statsIntervalMs: 0,
    talkTimeoutMs: 60,
    positionsBatchMs: 10,
    e2ee: { minRekeyMs: 0 },
    ...extra,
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Serve the handshake and snapshot on transport index; returns it. */
const CHANNELS = [
  { channelId: 1, parent: 0, name: 'Lobby' },
  { channelId: 2, parent: 0, name: 'Games' },
]

async function serve(
  h: H,
  index: number,
  session: number,
  self: Record<string, unknown> = {},
  channels: { channelId: number; parent: number; name: string }[] = CHANNELS,
): Promise<FakeTransport> {
  await until(() => h.transports.length > index)
  const t = h.transports[index]!
  expect((await t.next()).msg.case).toBe('hello')
  t.push({ msg: { case: 'serverHello', value: { protoMajor: 2, challenge: new Uint8Array(32), serverId: new Uint8Array(16) } } })
  const auth = await t.next()
  if (auth.msg.case !== 'authenticate') throw new Error(`expected authenticate, got ${auth.msg.case}`)
  // Every session announces an agreement key (docs/e2ee.md); alice and bob
  // are real E2ee peers, and this "server" relays sender keys between them
  // and the engine, out of sight of next()/drain().
  const ek = auth.msg.value.e2eeKey!
  expect(ek.dhPublic.length).toBe(65)
  const peers = new Map<number, E2ee>()
  const keys = new Map<number, { dhPublic: Uint8Array; signature: Uint8Array }>()
  const relay = (from: number, msg: ClientMsgInit): boolean => {
    if (msg.case === 'senderKeys') {
      for (const e of msg.value.entries ?? []) {
        const value = { sender: from, stream: msg.value.stream ?? 0, keyId: msg.value.keyId ?? 0, wrapped: e.wrapped ?? new Uint8Array() }
        if (e.session === session) t.push({ msg: { case: 'senderKey', value } })
        else peers.get(e.session ?? 0)?.onMessage(create(ServerMessageSchema, { msg: { case: 'senderKey', value } }))
      }
      return true
    }
    if (msg.case === 'keyRequest') {
      if (msg.value.session === session) t.push({ msg: { case: 'keyRequest', value: { session: from } } })
      else peers.get(msg.value.session ?? 0)?.onMessage(create(ServerMessageSchema, { msg: { case: 'keyRequest', value: { session: from } } }))
      return true
    }
    return false
  }
  for (const s of PEERS) {
    const e = new E2ee({ minRekeyMs: 0, warn: () => undefined, request: async (msg) => (relay(s, msg), { ok: true, reply: create(ServerMessageSchema) }) })
    keys.set(s, await e.newConnection(peerIdentity.get(s)!, new Uint8Array(16)))
    peers.set(s, e)
  }
  t.intercept = (m) => {
    if (!relay(session, m.msg as ClientMsgInit)) return false
    t.push({ req: m.req, msg: { case: 'result', value: {} } })
    return true
  }
  const key = (s: number) => ({ ...keys.get(s)!, identitySpki: peerIdentity.get(s)!.spki })
  const users = [
    { session, name: 'me', channelId: 0, fingerprint: identity.fingerprint, e2eeKey: { ...ek, identitySpki: identity.spki }, ...self },
    { session: 50, name: 'alice', channelId: 0, fingerprint: peerIdentity.get(50)!.fingerprint, e2eeKey: key(50) },
    { session: 51, name: 'bob', channelId: 0, fingerprint: peerIdentity.get(51)!.fingerprint, e2eeKey: key(51) },
  ]
  const chans = [{ channelId: 0, name: 'Root' }, ...channels]
  t.push({ msg: { case: 'serverConfig', value: { serverName: 'S', maxBandwidth: 72000, maxVoiceDatagram: 1000 } } })
  for (const c of chans) t.push({ msg: { case: 'channelState', value: c } })
  for (const u of users) t.push({ msg: { case: 'userState', value: u } })
  t.push({ stateVersion: 5n, msg: { case: 'serverSync', value: { session } } })
  for (const [s, e] of peers) e.onSync(s, users.map((u) => create(UserStateSchema, u)), chans.map((c) => create(ChannelStateSchema, c)))
  h.peers = peers
  h.self = session
  await until(() => h.core.status().phase === 'connected')
  return t
}

/** Frames the engine has finished with (opened or dropped). */
function processed(): number {
  const s = h.core.e2ee.stats()
  return s.framesOpened + s.authFailed + s.replayed + s.wrongContext + s.badPacket + s.noKey
}

/** A 20 ms CELT packet carrying seq. */
const opusFor = (seq: number) => new Uint8Array([31 << 3, seq & 0xff, 1, 2])

/**
 * Peer `from` seals a voice frame (target 0, or a whisper for context 1/2)
 * and the server delivers it to the engine.
 */
async function voiceFrom(t: FakeTransport, from: number, seq: number, o: { ctx?: number; term?: boolean; pos?: { x: number; y: number; z: number } } = {}) {
  const peer = h.peers.get(from)!
  const ctx = o.ctx ?? 0
  const stream = ctx === 1 || ctx === 2 ? 1 : 0
  if (stream === 1) peer.proposeTarget(1, [{ sessions: [h.self] }])
  const s = await peer.seal(stream, { type: 0, seq, terminator: o.term ?? false, opus: o.term ? new Uint8Array(0) : opusFor(seq), ...(o.pos ? { pos: o.pos } : {}) })
  if (!s) throw new Error('peer could not seal')
  t.deliver(encodeServerVoice({ context: ctx, sender: from, seq, terminator: o.term ?? false, body: s.body, ...(s.pos ? { pos: s.pos } : {}) }))
}

/** voiceFrom, then wait until the engine has opened (or dropped) it. */
async function heard(t: FakeTransport, from: number, seq: number, o: Parameters<typeof voiceFrom>[3] = {}) {
  const n = processed()
  await voiceFrom(t, from, seq, o)
  await until(() => processed() > n)
}

/** Everything the client wrote on the control stream, after a short settle. */
async function written(t: FakeTransport, ms = 20): Promise<ClientMessage[]> {
  await sleep(ms)
  return t.drain()
}

function capturePort() {
  const sent: unknown[] = []
  const port = {
    onmessage: null as ((ev: { data: CaptureOut }) => void) | null,
    postMessage: (m: unknown) => sent.push(m),
    start() {},
    close() {},
  }
  return {
    port: port as unknown as MessagePort,
    sent,
    frame(db: number, sample = 0) {
      port.onmessage!({ data: { t: 'frame', pcm: new Float32Array(960).fill(sample), db, clip: false } })
    },
  }
}

function playbackPort() {
  const sent: PlaybackIn[] = []
  const port = { onmessage: null, postMessage: (m: PlaybackIn) => sent.push(m), start() {}, close() {} }
  return { port: port as unknown as MessagePort, sent }
}

let h: H
beforeEach(() => {
  h = harness()
})
afterEach(() => {
  h.core.dispose()
})

// ─── tests ──────────────────────────────────────────────────────────────────

describe('EngineCore sync', () => {
  it('maps the snapshot and deltas to events', async () => {
    h.core.connect({ address: 'e.test:1', name: 'me' })
    const t = await serve(h, 0, 7)
    expect(h.of('status').map((s) => s.phase)).toEqual(['fetching-info', 'connecting', 'authenticating', 'syncing', 'connected'])
    const sync = h.of('event').find((e) => e.kind === 'sync')
    expect(sync).toMatchObject({ kind: 'sync', session: 7, version: 5, config: { serverName: 'S' } })
    if (sync?.kind !== 'sync') throw new Error()
    expect(sync.channels.map((c) => c.name)).toEqual(['Root', 'Lobby', 'Games'])
    expect(sync.users.map((u) => u.name)).toEqual(['me', 'alice', 'bob'])

    t.push({ stateVersion: 6n, msg: { case: 'userState', value: { session: 50, selfMute: true, actor: 50 } } })
    await until(() => h.of('event').some((e) => e.kind === 'userState'))
    expect(h.of('event').at(-1)).toEqual({ kind: 'userState', user: { session: 50, selfMute: true }, actor: 50, version: 6 })
    expect(h.encoders).toBe(1)
  })

  it('answers commands and also emits typed replies as events', async () => {
    h.core.connect({ address: 'e.test:1', name: 'me' })
    const t = await serve(h, 0, 7)
    await written(t)
    const p = h.core.send({ type: 'permissionQuery', channel: 1 })
    const req = await t.next()
    expect(req.msg).toMatchObject({ case: 'permissionQuery', value: { channelId: 1 } })
    t.push({ req: req.req, msg: { case: 'permission', value: { channelId: 1, permissions: 0xen } } })
    expect(await p).toEqual({ ok: true, value: { channel: 1, permissions: 14 } })
    expect(h.of('event').at(-1)).toEqual({ kind: 'permission', channel: 1, permissions: 14, flush: false })
  })

  it('re-applies own state after a reconnect, with a fresh encoder', async () => {
    const cap = capturePort()
    h.core.attachCapturePort(cap.port)
    expect(cap.sent).toEqual([{ t: 'start' }])
    h.core.connect({ address: 'e.test:1', name: 'me' })
    const t0 = await serve(h, 0, 7)
    await written(t0)

    h.core.setTransmit({ selfMute: true })
    void h.core.send({ type: 'voiceTarget', id: 2, targets: [{ sessions: [50] }] })
    void h.core.send({ type: 'tokens', tokens: ['tok'] })
    h.core.setPosition({ pos: { x: 1, y: 2, z: 3 }, context: 'game', identity: 'p1' })
    const first = await written(t0)
    expect(first.map((m) => m.msg.case)).toEqual(['userState', 'voiceTarget', 'tokens', 'userState'])
    expect(first[0]!.msg.value).toMatchObject({ selfMute: true, selfDeaf: false })
    // The server moves us and confirms a listen.
    t0.push({ stateVersion: 6n, msg: { case: 'userState', value: { session: 7, channelId: 2, selfMute: true, listeningAdd: [1] } } })
    await until(() => h.of('event').filter((e) => e.kind === 'userState').length === 1)

    t0.end(205) // server restarting: retriable
    await until(() => h.core.status().phase === 'reconnecting')
    h.core.retryNow()
    const t1 = await serve(h, 1, 9)
    const again = await written(t1)
    const byCase = (c: string) => again.filter((m) => m.msg.case === c).map((m) => m.msg.value as unknown as Record<string, unknown>)
    // Self flags, plugin context and listens go in separate requests, so a
    // rejected listen cannot take the self-mute down with it.
    const states = byCase('userState')
    expect(states).toHaveLength(4)
    expect(states[0]).toMatchObject({ selfMute: true, selfDeaf: false, listeningAdd: [] })
    expect(states[0]!.pluginContext).toBeUndefined()
    expect(states[1]).toMatchObject({ pluginContext: new TextEncoder().encode('game'), pluginIdentity: 'p1', listeningAdd: [] })
    expect(states[1]!.selfMute).toBeUndefined()
    expect(states[2]).toMatchObject({ listeningAdd: [1] })
    expect(states[2]!.selfMute).toBeUndefined()
    expect(states[3]).toMatchObject({ channelId: 2 })
    // Voice targets name sessions, which are new after a reconnect: bind.ts
    // re-resolves them by fingerprint, the engine must not replay stale ids.
    expect(byCase('voiceTarget')).toEqual([])
    expect(byCase('tokens')).toEqual([expect.objectContaining({ tokens: ['tok'] })])
    expect(h.encoders).toBe(2)

    // Unmute and talk: the new encoder starts again at seq 100.
    h.core.setTransmit({ selfMute: false })
    h.core.setGate({ mode: 'vad', thresholdDb: -40, releaseMs: 0, preRollFrames: 0 })
    cap.frame(-10)
    await until(() => t1.datagrams.length > 0)
    const v = decodeClientVoice(t1.datagrams[0]!)!
    expect(v).toMatchObject({ seq: 100, target: 0, terminator: false })
    // The position is sealed, and alice (in our channel) opens frame and position.
    expect(v.pos?.length).toBe(28)
    const o = await h.peers.get(50)!.open({ type: 0, context: 0, sender: 9, seq: v.seq, terminator: false, body: v.body, pos: v.pos! })
    expect(o?.pos).toEqual({ x: 1, y: 2, z: 3 })
    expect(o?.opus).toEqual(new Uint8Array([1, 2, 3])) // the fake encoder's packet (TOC: two 10 ms frames)
  })
})

describe('EngineCore listen restore', () => {
  type Req = { req: number; value: Record<string, unknown> }
  async function userStates(t: FakeTransport): Promise<Req[]> {
    return (await written(t))
      .filter((m) => m.msg.case === 'userState')
      .map((m) => ({ req: m.req, value: m.msg.value as unknown as Record<string, unknown> }))
  }
  const deny = (t: FakeTransport, req: number, channelId: number) =>
    t.push({ req, msg: { case: 'result', value: { code: 1, permission: 0x800n, channelId } } })
  const ok = (t: FakeTransport, req: number) => t.push({ req, msg: { case: 'result', value: { code: 0 } } })

  async function listeningTo(channels: number[]) {
    h.core.connect({ address: 'e.test:1', name: 'me' })
    const t0 = await serve(h, 0, 7)
    await written(t0)
    t0.push({ stateVersion: 6n, msg: { case: 'userState', value: { session: 7, listeningAdd: channels } } })
    await until(() => h.of('event').some((e) => e.kind === 'userState'))
    t0.end(205)
    await until(() => h.core.status().phase === 'reconnecting')
    h.core.retryNow()
  }

  it('drops listens whose channel id now names a different channel', async () => {
    await listeningTo([1, 2])
    // The server restarted: id 1 is reused for another channel.
    const t1 = await serve(h, 1, 9, {}, [
      { channelId: 1, parent: 0, name: 'Lounge' },
      { channelId: 2, parent: 0, name: 'Games' },
    ])
    const states = await userStates(t1)
    expect(states.map((s) => s.value.listeningAdd)).toEqual([[2]])
  })

  it('keeps self-mute when a listen is rejected, prunes the rejected one and reports it', async () => {
    h.core.setTransmit({ selfMute: true })
    await listeningTo([1, 2])
    const t1 = await serve(h, 1, 9)
    const [self, listen] = await userStates(t1)
    expect(self!.value).toMatchObject({ selfMute: true, listeningAdd: [] })
    expect(listen!.value).toMatchObject({ listeningAdd: [1, 2] })
    ok(t1, self!.req)
    deny(t1, listen!.req, 2)
    // The batch failed: each listen is retried alone, and only the denied one is dropped.
    const retries = await userStates(t1)
    expect(retries.map((r) => r.value.listeningAdd)).toEqual([[1], [2]])
    ok(t1, retries[0]!.req)
    deny(t1, retries[1]!.req, 2)
    await until(() => h.of('restoreFailed').length > 0)
    expect(h.of('restoreFailed')).toEqual([
      { what: 'Listening to “Games” again', error: expect.objectContaining({ code: 'permission-denied', channel: 2 }) },
    ])

    // Next reconnect only tries channel 1.
    t1.end(205)
    await until(() => h.core.status().phase === 'reconnecting')
    h.core.retryNow()
    const t2 = await serve(h, 2, 11)
    const again = await userStates(t2)
    expect(again.map((s) => s.value.listeningAdd)).toEqual([[], [1]])
  })

  it('reports a rejected self-mute restore', async () => {
    h.core.setTransmit({ selfMute: true })
    h.core.connect({ address: 'e.test:1', name: 'me' })
    const t = await serve(h, 0, 7)
    const [self] = await userStates(t)
    t.push({ req: self!.req, msg: { case: 'result', value: { code: 1, permission: 0x10n, channelId: 0 } } })
    await until(() => h.of('restoreFailed').length > 0)
    expect(h.of('restoreFailed')[0]).toMatchObject({ what: 'Restoring your mute/deafen state' })
    // The server kept us unmuted: so does the gate, and the next mute is a
    // fresh request.
    await sleep(5)
    const cap = capturePort()
    h.core.attachCapturePort(cap.port)
    h.core.setGate({ mode: 'vad', thresholdDb: -30, releaseMs: 0, preRollFrames: 0 })
    cap.frame(-5)
    await until(() => t.datagrams.length > 0)
    h.core.setTransmit({ selfMute: true })
    const again = await userStates(t)
    expect(again.map((s) => s.value)).toMatchObject([{ selfMute: true }])
  })
})

describe('EngineCore voice in', () => {
  async function connected() {
    h.core.connect({ address: 'e.test:1', name: 'me' })
    const t = await serve(h, 0, 7)
    await written(t)
    return t
  }

  it('emits talking edges with the datagram context, ends on terminator or timeout', async () => {
    const t = await connected()
    await heard(t, 50, 10, { ctx: 2 })
    await heard(t, 50, 12, { ctx: 2 })
    expect(h.of('talking')).toEqual([{ session: 50, on: true, ctx: 'whisper' }])
    expect(h.of('needSpeaker')).toEqual([{ session: 50 }])
    await heard(t, 50, 14, { ctx: 2, term: true })
    expect(h.of('talking').at(-1)).toEqual({ session: 50, on: false, ctx: 'whisper' })

    await heard(t, 51, 1)
    expect(h.of('talking').at(-1)).toEqual({ session: 51, on: true, ctx: 'normal' })
    await sleep(100) // > talkTimeoutMs without a terminator
    expect(h.of('talking').at(-1)).toEqual({ session: 51, on: false, ctx: 'normal' })
    expect(h.core.e2ee.stats().framesOpened).toBe(4)
  })

  it('a frame that decrypts after its spurt ended does not light the talking indicator again', async () => {
    const t = await connected()
    await heard(t, 50, 10)
    const peer = h.peers.get(50)!
    const late = (await peer.seal(0, { type: 0, seq: 12, terminator: false, opus: opusFor(12) }))!
    const term = (await peer.seal(0, { type: 0, seq: 14, terminator: true, opus: new Uint8Array(0) }))!
    let n = processed()
    t.deliver(encodeServerVoice({ context: 0, sender: 50, seq: 14, terminator: true, body: term.body }))
    await until(() => processed() > n)
    expect(h.of('talking').at(-1)).toEqual({ session: 50, on: false, ctx: 'normal' })
    n = processed()
    t.deliver(encodeServerVoice({ context: 0, sender: 50, seq: 12, terminator: false, body: late.body }))
    await until(() => processed() > n)
    await sleep(5)
    expect(h.of('talking').at(-1)).toEqual({ session: 50, on: false, ctx: 'normal' })
    // The next spurt lights it again.
    await heard(t, 50, 300)
    expect(h.of('talking').at(-1)).toEqual({ session: 50, on: true, ctx: 'normal' })
  })

  it('feeds the speaker port and reports per-speaker stats', async () => {
    const t = await connected()
    const pb = playbackPort()
    await heard(t, 50, 10)
    h.core.attachSpeakerPort(50, pb.port)
    await heard(t, 50, 12)
    await heard(t, 50, 14)
    await until(() => pb.sent.filter((m) => m.t === 'pcm').length >= 2, 2000)
    const st = h.core.stats()
    expect(Object.keys(st)).toEqual(expect.arrayContaining(['transport', 'connected', 'datagramsSent', 'datagramsRecv', 'framesEncoded', 'gateOpen', 'inputDb', 'speakers', 'e2ee']))
    expect(st).toMatchObject({ transport: 'quic', connected: true, datagramsRecv: 3 })
    expect(st.speakers[50]).toEqual({
      framesDecoded: expect.any(Number), lost: 0, late: 0, concealedMs: 0, bufferedMs: 0, targetMs: 0, underruns: 0,
    })
    expect(st.speakers[50]!.framesDecoded).toBeGreaterThanOrEqual(2)
    expect(st.e2ee).toMatchObject({ framesOpened: 3, keysReceived: 1, peersVerified: expect.any(Number) })
    // The debug hook gets the counters, never key material.
    const hook = debugSnapshot('connected', 'v', 'fp', st)
    expect(hook.stats.e2ee).toEqual(st.e2ee)
    expect(JSON.stringify(hook)).not.toMatch(/"[0-9a-f]{32,}"/)
  })

  it('drops what does not authenticate: a frame from nobody it knows, a forged one, a replay', async () => {
    const t = await connected()
    await heard(t, 50, 10)
    const peer = h.peers.get(50)!
    const s = (await peer.seal(0, { type: 0, seq: 12, terminator: false, opus: opusFor(12) }))!
    const forged = new Uint8Array(s.body)
    forged[forged.length - 1]! ^= 1
    let n = processed()
    t.deliver(encodeServerVoice({ context: 0, sender: 50, seq: 12, terminator: false, body: forged }))
    await until(() => processed() > n)
    n = processed()
    t.deliver(encodeServerVoice({ context: 0, sender: 50, seq: 12, terminator: false, body: s.body }))
    await until(() => processed() > n)
    n = processed()
    t.deliver(encodeServerVoice({ context: 0, sender: 50, seq: 12, terminator: false, body: s.body }))
    await until(() => processed() > n)
    // A plaintext frame (what an unencrypted client would send) never plays.
    n = processed()
    t.deliver(encodeServerVoice({ context: 0, sender: 51, seq: 1, terminator: false, body: opusFor(1) }))
    await until(() => processed() > n)
    expect(h.core.e2ee.stats()).toMatchObject({ framesOpened: 2, authFailed: 2, replayed: 1 })
    expect(h.of('talking').filter((x) => x.session === 51)).toEqual([])
  })

  it('stats name the path the session rides', async () => {
    h.core.dispose()
    const relayH: H = (h = harness({
      session: {
        fetchInfo: async () => INFO,
        dial: async () => {
          const t = new FakeTransport()
          t.path = 'relay'
          t.fallbackReason = 'Cannot open https://127.0.0.1:8443/neo/v1: WebTransportError'
          relayH.transports.push(t)
          return t
        },
        random: () => 0.5,
        handshakeTimeoutMs: 2000,
      },
    }))
    expect(h.core.stats().transport).toBe('quic')
    expect(h.core.stats().fallbackReason).toBeUndefined()
    h.core.connect({ address: 'e.test:1', name: 'me' })
    await serve(h, 0, 7)
    expect(h.core.stats().transport).toBe('relay')
    // Why not QUIC rides along, for the diagnostics bar and window.__mumbleNeo.stats.
    expect(h.core.stats().fallbackReason).toBe('Cannot open https://127.0.0.1:8443/neo/v1: WebTransportError')
    expect(debugSnapshot('connected', 'v', 'fp', h.core.stats()).stats.transport).toBe('relay')
    expect(debugSnapshot('connected', 'v', 'fp', h.core.stats()).stats.fallbackReason).toBe('Cannot open https://127.0.0.1:8443/neo/v1: WebTransportError')
  })

  it('batches positions, decrypted', async () => {
    const t = await connected()
    await heard(t, 50, 10, { pos: { x: 1, y: 0, z: 0 } })
    await heard(t, 50, 12, { pos: { x: 2, y: 0, z: 0 } })
    await heard(t, 51, 12, { pos: { x: 3, y: 0, z: 0 } })
    // Batches flush on a timer, so under load the two may land in separate ones.
    await until(() => h.of('positions').flat().some((p) => p.session === 51))
    expect(h.of('positions').flat()).toEqual(expect.arrayContaining([{ session: 50, x: 2, y: 0, z: 0 }, { session: 51, x: 3, y: 0, z: 0 }]))
  })

  it('drops everything while self-deafened', async () => {
    const t = await connected()
    await heard(t, 50, 10)
    h.core.setTransmit({ selfDeaf: true })
    expect(h.of('talking').at(-1)).toMatchObject({ session: 50, on: false })
    const sent = await written(t)
    // Deafening leaves self-mute alone.
    expect(sent[0]!.msg.value).toMatchObject({ selfMute: false, selfDeaf: true })
    const n = h.events.length
    await voiceFrom(t, 51, 10)
    await voiceFrom(t, 50, 12)
    await sleep(20)
    expect(h.events.slice(n)).toEqual([])
    h.core.setTransmit({ selfDeaf: false })
    await heard(t, 51, 12)
    expect(h.of('talking').at(-1)).toMatchObject({ session: 51, on: true })
  })

  it('drops a locally muted speaker only', async () => {
    const t = await connected()
    h.core.setLocal(50, { muted: true })
    await voiceFrom(t, 50, 10)
    await heard(t, 51, 10)
    await sleep(10)
    expect(h.of('needSpeaker')).toEqual([{ session: 51 }])
    expect(h.of('talking').map((x) => x.session)).toEqual([51])
    h.core.setLocal(50, { muted: false })
    await heard(t, 50, 12)
    expect(h.of('needSpeaker')).toEqual([{ session: 51 }, { session: 50 }])
  })

  it('releases a speaker when its user leaves, and all on reconnect', async () => {
    const t = await connected()
    await heard(t, 50, 10)
    await heard(t, 51, 10)
    t.push({ stateVersion: 6n, msg: { case: 'userRemoved', value: { session: 50 } } })
    await until(() => h.of('releaseSpeaker').length === 1)
    expect(h.of('releaseSpeaker')).toEqual([{ session: 50 }])
    t.end(205)
    await until(() => h.core.status().phase === 'reconnecting')
    expect(h.of('releaseSpeaker')).toEqual([{ session: 50 }, { session: 51 }])
  })
})

describe('EngineCore automatic playback', () => {
  it('gives every speaker a processor while it is on, and only switches on a change', () => {
    const calls: (string | null)[] = []
    const speakers = (o: SpeakerManagerOptions) => {
      const m = new SpeakerManager(o)
      const set = m.setProcessor.bind(m)
      m.setProcessor = (f) => {
        calls.push(f ? 'on' : null)
        f?.(5)
        set(f)
      }
      return m
    }
    const made: string[] = []
    const h = harness({
      speakers,
      voiceProcessor: (o) => (made.push(`${o.denoise}/${o.level}`), { process: () => {}, destroy: () => {} }),
    })
    h.core.setPlayout({ minMs: 40, maxMs: 300 })
    h.core.setPlayout({ minMs: 40, maxMs: 300, denoise: true, level: true })
    h.core.setPlayout({ minMs: 60, maxMs: 300, denoise: true, level: true })
    // Each half alone is a change too.
    h.core.setPlayout({ minMs: 60, maxMs: 300, denoise: false, level: true })
    h.core.setPlayout({ minMs: 60, maxMs: 300, denoise: false, level: false })
    expect(calls).toEqual(['on', 'on', null])
    // Each speaker's processor is told which halves to run.
    expect(made).toEqual(['true/true', 'false/true'])
    h.core.dispose()
  })
})

describe('EngineCore capture port', () => {
  it('ends the old capture processor when a new port replaces it, and on dispose', () => {
    const a = capturePort()
    const b = capturePort()
    h.core.attachCapturePort(a.port)
    h.core.attachCapturePort(b.port)
    expect(a.sent).toEqual([{ t: 'start' }, { t: 'dispose' }])
    h.core.dispose()
    expect(b.sent.at(-1)).toEqual({ t: 'dispose' })
  })
})

describe('EngineCore voice out', () => {
  it('sends while the gate is open, a held binding forces it open in VAD, own talking is not emitted', async () => {
    const cap = capturePort()
    h.core.attachCapturePort(cap.port)
    h.core.setGate({ mode: 'vad', thresholdDb: -30, releaseMs: 0, preRollFrames: 0 })
    h.core.connect({ address: 'e.test:1', name: 'me' })
    const t = await serve(h, 0, 7)
    await written(t)

    cap.frame(-60) // below threshold
    await sleep(5)
    expect(t.datagrams).toHaveLength(0)
    expect(h.of('level').at(-1)).toMatchObject({ db: -60, open: false })

    h.core.setTransmit({ pttDown: true, target: 3 })
    cap.frame(-60)
    cap.frame(-60)
    await until(() => t.datagrams.length >= 2)
    // Sealing is asynchronous (WebCrypto), but packets go out in encode order.
    const sent = t.datagrams.slice(0, 2).map((d) => decodeClientVoice(d)!)
    expect(sent[0]).toMatchObject({ target: 3, seq: 100 })
    expect(sent[1]).toMatchObject({ target: 3, seq: 102 })
    expect(h.core.stats()).toMatchObject({ gateOpen: true, framesEncoded: 2, datagramsSent: 2 })

    h.core.setTransmit({ pttDown: false, target: 0 })
    cap.frame(-60)
    await until(() => t.datagrams.some((d) => decodeClientVoice(d)?.terminator))
    expect(h.of('talking').filter((x) => x.session === 7)).toEqual([])
  })

  it('does not transmit while self-muted', async () => {
    const cap = capturePort()
    h.core.attachCapturePort(cap.port)
    h.core.setGate({ mode: 'vad', thresholdDb: -30, releaseMs: 0, preRollFrames: 0 })
    h.core.connect({ address: 'e.test:1', name: 'me' })
    const t = await serve(h, 0, 7, { selfMute: true })
    // The snapshot says muted but we never asked: the engine re-applies "unmuted".
    const w = await written(t)
    expect(w[0]?.msg.value).toMatchObject({ selfMute: false })
    h.core.setTransmit({ selfMute: true })
    cap.frame(-5)
    await sleep(10)
    expect(t.datagrams).toHaveLength(0)
  })

  it('keeps a whisper on its target to the end: frames still encoding and both terminators', async () => {
    const cap = capturePort()
    h.core.attachCapturePort(cap.port)
    h.core.setGate({ mode: 'vad', thresholdDb: -30, releaseMs: 0, preRollFrames: 0 })
    h.core.connect({ address: 'e.test:1', name: 'me' })
    const t = await serve(h, 0, 7)
    await written(t)
    h.core.setPosition({ pos: { x: 1, y: 2, z: 3 }, context: 'g', identity: 'p' })

    h.core.setTransmit({ pttDown: true, target: 3 })
    cap.frame(-60)
    cap.frame(-60)
    // The key comes up (and the game leaves) before the encoder delivers.
    h.core.setTransmit({ pttDown: false, target: 0 })
    h.core.setPosition(null)
    cap.frame(-60) // the gate closes: the spurt ends
    await until(() => t.datagrams.filter((d) => decodeClientVoice(d)?.terminator).length >= 2)
    const sent = t.datagrams.map((d) => decodeClientVoice(d)!)
    expect(sent.map((v) => [v.seq, v.terminator, v.target])).toEqual([
      [100, false, 3],
      [102, false, 3],
      [104, true, 3],
      [104, true, 3],
    ])
    for (const v of sent) expect(v.pos?.length).toBe(28) // sealed, and kept to the end of the spurt
  })

  it('sends in encode order even when sealing finishes out of order', async () => {
    // A voice frame's encryption is slow, a terminator's (empty payload)
    // fast, as can happen under load: the terminator must still not go out
    // before the spurt's last frame.
    const real = crypto.subtle
    const subtle = new Proxy(real, {
      get: (target, prop) => {
        if (prop === 'encrypt') {
          return async (alg: AlgorithmIdentifier, key: CryptoKey, data: BufferSource) => {
            if (data.byteLength > 0) await sleep(30)
            return target.encrypt(alg, key, data)
          }
        }
        const v = Reflect.get(target, prop) as unknown
        return typeof v === 'function' ? v.bind(target) : v
      },
    })
    const h2 = harness({ e2ee: { minRekeyMs: 0, subtle } })
    const cap = capturePort()
    h2.core.attachCapturePort(cap.port)
    h2.core.setGate({ mode: 'vad', thresholdDb: -30, releaseMs: 0, preRollFrames: 0 })
    h2.core.connect({ address: 'e.test:1', name: 'me' })
    const t = await serve(h2, 0, 7)
    await written(t)

    h2.core.setTransmit({ pttDown: true, target: 3 })
    cap.frame(-60)
    cap.frame(-60)
    h2.core.setTransmit({ pttDown: false, target: 0 })
    cap.frame(-60)
    await until(() => t.datagrams.length >= 4)
    expect(t.datagrams.map((d) => decodeClientVoice(d)!).map((v) => [v.seq, v.terminator])).toEqual([
      [100, false],
      [102, false],
      [104, true],
      [104, true],
    ])
    h2.core.dispose()
  })

  it('reverts a self-mute the server refused, so the next toggle asks again', async () => {
    h.core.connect({ address: 'e.test:1', name: 'me' })
    const t = await serve(h, 0, 7)
    await written(t)
    const cap = capturePort()
    h.core.attachCapturePort(cap.port)
    h.core.setGate({ mode: 'vad', thresholdDb: -30, releaseMs: 0, preRollFrames: 0 })

    h.core.setTransmit({ selfMute: true })
    const [req] = (await written(t)).filter((m) => m.msg.case === 'userState')
    expect(req?.msg.value).toMatchObject({ selfMute: true })
    t.push({ req: req!.req, msg: { case: 'result', value: { code: 1, permission: 0x10n, channelId: 0 } } })
    await sleep(10)

    // The server still has us unmuted, and so does the gate.
    cap.frame(-5)
    await until(() => t.datagrams.length > 0)

    // Muting again is a real request, not a no-op against the stale wish.
    h.core.setTransmit({ selfMute: true })
    const again = (await written(t)).filter((m) => m.msg.case === 'userState')
    expect(again.map((m) => m.msg.value)).toMatchObject([{ selfMute: true }])
  })

  it('keeps transmitting while self-deafened, and mute and deafen stay independent', async () => {
    h.core.connect({ address: 'e.test:1', name: 'me' })
    const t = await serve(h, 0, 7)
    await written(t)
    const cap = capturePort()
    h.core.attachCapturePort(cap.port)
    h.core.setGate({ mode: 'vad', thresholdDb: -30, releaseMs: 0, preRollFrames: 0 })

    h.core.setTransmit({ selfDeaf: true })
    h.core.setTransmit({ selfMute: true })
    h.core.setTransmit({ selfMute: false })
    const reqs = (await written(t)).filter((m) => m.msg.case === 'userState').map((m) => m.msg.value)
    // Unmuting does not undeafen.
    expect(reqs).toMatchObject([
      { selfMute: false, selfDeaf: true },
      { selfMute: true, selfDeaf: true },
      { selfMute: false, selfDeaf: true },
    ])
    // Deafened but not muted: the gate opens and voice goes out.
    cap.frame(-5)
    await until(() => t.datagrams.length > 0)
  })

  it('a refused mute does not undo a newer toggle', async () => {
    h.core.connect({ address: 'e.test:1', name: 'me' })
    const t = await serve(h, 0, 7)
    await written(t)
    h.core.setTransmit({ selfMute: true })
    h.core.setTransmit({ selfDeaf: true })
    const reqs = (await written(t)).filter((m) => m.msg.case === 'userState')
    expect(reqs).toHaveLength(2)
    t.push({ req: reqs[0]!.req, msg: { case: 'result', value: { code: 1, permission: 0x10n, channelId: 0 } } })
    await sleep(10)
    // The refused mute is not undone by the newer deafen: no gate traffic.
    const cap = capturePort()
    h.core.attachCapturePort(cap.port)
    h.core.setGate({ mode: 'vad', thresholdDb: -30, releaseMs: 0, preRollFrames: 0 })
    cap.frame(-5)
    await sleep(10)
    expect(t.datagrams).toHaveLength(0)
  })
})

describe('EngineCore capture processing', () => {
  /** An encoder that keeps a copy of every frame it is handed. */
  const recording = () => {
    const frames: Float32Array[] = []
    const encoder: CoreDeps['encoder'] = () => ({
      encode: (pcm) => void frames.push(pcm.slice()),
      end() {},
      close() {},
      setBitrate() {},
    })
    return { frames, encoder }
  }
  /** Halves every sample and calls everything speech. */
  const halving = (): DenoiserLike & { destroyed: boolean } => ({
    destroyed: false,
    process(pcm) {
      for (let i = 0; i < pcm.length; i++) pcm[i] = pcm[i]! / 2
      return 0.95
    },
    destroy() {
      this.destroyed = true
    },
  })

  it('denoises, then applies the manual gain before the encoder', async () => {
    h.core.dispose()
    const rec = recording()
    const dn = halving()
    h = harness({ encoder: rec.encoder, denoiser: async () => dn })
    const cap = capturePort()
    h.core.attachCapturePort(cap.port)
    h.core.setGate({ mode: 'ptt', thresholdDb: -30, releaseMs: 0, preRollFrames: 0 })
    h.core.setCapture({ auto: false, gainDb: 6, denoise: 'rnnoise', device: '' })
    await until(() => h.of('denoiser').length > 0)
    expect(h.of('denoiser')).toEqual([{ kind: 'rnnoise', available: true }])
    h.core.connect({ address: 'e.test:1', name: 'me' })
    const t = await serve(h, 0, 7)
    await written(t)
    h.core.setTransmit({ pttDown: true })
    cap.frame(-40, 0.01)
    cap.frame(-40, 0.01)
    expect(rec.frames).toHaveLength(2)
    // 0.01, halved by the denoiser, then +6 dB (the first frame ramps up to it from 0 dB).
    expect(rec.frames[0]![0]!).toBeLessThan(rec.frames[0]![959]!)
    expect(rec.frames[1]![500]).toBeCloseTo(0.005 * 10 ** (6 / 20), 6)
    expect(h.of('level').at(-1)).toMatchObject({ gainDb: 6, thresholdDb: -30, open: true })
    // Switching RNNoise off frees it.
    h.core.setCapture({ auto: false, gainDb: 0, denoise: 'browser', device: '' })
    expect(dn.destroyed).toBe(true)
  })

  it('automatic audio: the level event carries threshold, gain, noise and voicing, and the gain starts at the learned one', async () => {
    h.core.dispose()
    h = harness({ denoiser: async () => halving(), levelEvery: 1 })
    const cap = capturePort()
    h.core.attachCapturePort(cap.port)
    h.core.setGate({ mode: 'vad', thresholdDb: -30, releaseMs: 0, preRollFrames: 0, requireVoiced: true })
    h.core.setCapture({ auto: true, gainDb: 5, denoise: 'off', device: 'mic-1' })
    await until(() => h.of('denoiser').length > 0)
    cap.frame(-40, 0.02)
    const l = h.of('level').at(-1)!
    expect(l.gainDb).toBe(5)
    expect(typeof l.thresholdDb).toBe('number')
    expect(l.thresholdDb).not.toBe(-30) // automatic audio's own, not the setting
    expect(typeof l.noiseDb).toBe('number')
    expect(l.voiced).toBe(true)
    expect(h.core.stats()).toMatchObject({ gainDb: 5, rnnoise: true })
  })

  it('without RNNoise, says so once and keeps processing', async () => {
    h.core.dispose()
    h = harness({ denoiser: () => Promise.reject(new Error('no wasm')), levelEvery: 1 })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const cap = capturePort()
    h.core.attachCapturePort(cap.port)
    h.core.setCapture({ auto: true, gainDb: 0, denoise: 'rnnoise', device: '' })
    await until(() => h.of('denoiser').length > 0)
    h.core.setCapture({ auto: true, gainDb: 0, denoise: 'rnnoise', device: 'other' })
    await sleep(5)
    expect(h.of('denoiser')).toEqual([{ kind: 'rnnoise', available: false }])
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
    cap.frame(-50, 0.003)
    expect(h.of('level').at(-1)).toMatchObject({ gainDb: 0 })
    expect(h.core.stats().rnnoise).toBe(false)
  })

  /** A denoiser that records which kind it was loaded as and scales samples by `by`. */
  const scaling = (kind: DenoiserKind, by: number, made: { kind: DenoiserKind; d: ReturnType<typeof halving> }[]) => {
    const d = { ...halving(), slow: false }
    d.process = (pcm) => {
      for (let i = 0; i < pcm.length; i++) pcm[i] = pcm[i]! * by
      return 0.9
    }
    if (kind === 'deepfilter') (d as DenoiserLike).overloaded = () => d.slow
    made.push({ kind, d })
    return d
  }

  it('DeepFilterNet: loaded for its setting, it processes the frames; switching keeps RNNoise running until it is ready', async () => {
    h.core.dispose()
    const made: { kind: DenoiserKind; d: ReturnType<typeof halving> & { slow?: boolean } }[] = []
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => (release = r))
    h = harness({
      levelEvery: 1,
      denoiser: async (kind) => {
        if (kind === 'deepfilter') await gate
        return scaling(kind, kind === 'rnnoise' ? 0.5 : 0.25, made)
      },
    })
    const cap = capturePort()
    h.core.attachCapturePort(cap.port)
    h.core.setCapture({ auto: false, gainDb: 0, denoise: 'rnnoise', device: '' })
    await until(() => h.of('denoiser').length === 1)
    h.core.setCapture({ auto: false, gainDb: 0, denoise: 'deepfilter', device: '' })
    // Still loading: RNNoise goes on processing.
    cap.frame(-20, 0.1)
    expect(h.of('level').at(-1)!.db).toBeCloseTo(20 * Math.log10(0.05), 1)
    expect(made[0]!.d.destroyed).toBe(false)
    release()
    await until(() => h.of('denoiser').length === 2)
    expect(h.of('denoiser')).toEqual([
      { kind: 'rnnoise', available: true },
      { kind: 'deepfilter', available: true },
    ])
    expect(made.map((m) => m.kind)).toEqual(['rnnoise', 'deepfilter'])
    expect(made[0]!.d.destroyed).toBe(true)
    cap.frame(-20, 0.1)
    expect(h.of('level').at(-1)!.db).toBeCloseTo(20 * Math.log10(0.025), 1)
    expect(h.core.stats()).toMatchObject({ rnnoise: false, deepfilter: true })
    // Automatic audio needs RNNoise's speech probability, whatever the manual setting.
    h.core.setCapture({ auto: true, gainDb: 0, denoise: 'deepfilter', device: '' })
    await until(() => h.of('denoiser').length === 3)
    expect(made.map((m) => m.kind)).toEqual(['rnnoise', 'deepfilter', 'rnnoise'])
    expect(made[1]!.d.destroyed).toBe(true)
    expect(h.core.stats()).toMatchObject({ rnnoise: true, deepfilter: false })
  })

  it('DeepFilterNet falls back to RNNoise where it cannot load', async () => {
    h.core.dispose()
    const made: { kind: DenoiserKind; d: ReturnType<typeof halving> }[] = []
    h = harness({
      denoiser: async (kind) => {
        if (kind === 'deepfilter') throw new Error('no SIMD')
        return scaling(kind, 0.5, made)
      },
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    h.core.setCapture({ auto: false, gainDb: 0, denoise: 'deepfilter', device: '' })
    await until(() => h.of('denoiser').length === 2)
    expect(h.of('denoiser')).toEqual([
      { kind: 'deepfilter', available: false },
      { kind: 'rnnoise', available: true },
    ])
    expect(h.core.stats()).toMatchObject({ rnnoise: true, deepfilter: false })
    // Not tried again.
    h.core.setCapture({ auto: false, gainDb: 0, denoise: 'off', device: '' })
    h.core.setCapture({ auto: false, gainDb: 0, denoise: 'deepfilter', device: '' })
    await until(() => h.of('denoiser').length === 3)
    expect(h.of('denoiser').at(-1)).toEqual({ kind: 'rnnoise', available: true })
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('DeepFilterNet too slow for real time is dropped for RNNoise, for good', async () => {
    h.core.dispose()
    const made: { kind: DenoiserKind; d: ReturnType<typeof halving> & { slow?: boolean } }[] = []
    h = harness({ levelEvery: 1, denoiser: async (kind) => scaling(kind, kind === 'rnnoise' ? 0.5 : 0.25, made) })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const cap = capturePort()
    h.core.attachCapturePort(cap.port)
    h.core.setCapture({ auto: false, gainDb: 0, denoise: 'deepfilter', device: '' })
    await until(() => h.of('denoiser').length === 1)
    made[0]!.d.slow = true
    // Two frames before RNNoise has loaded: dropped once, not once per frame.
    cap.frame(-20, 0.1)
    cap.frame(-20, 0.1)
    await until(() => h.of('denoiser').length === 3)
    expect(h.of('denoiser')).toEqual([
      { kind: 'deepfilter', available: true },
      { kind: 'deepfilter', available: false },
      { kind: 'rnnoise', available: true },
    ])
    expect(made[0]!.d.destroyed).toBe(true)
    cap.frame(-20, 0.1)
    expect(h.of('level').at(-1)!.db).toBeCloseTo(20 * Math.log10(0.05), 1)
    expect(h.core.stats()).toMatchObject({ rnnoise: true, deepfilter: false })
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
})

describe('debug hook', () => {
  it('publishes the documented shape', async () => {
    const e = new FakeEngine({ phaseDelayMs: 1, script: false })
    const target: { __mumbleNeo?: unknown } = {}
    const off = installDebugHook(e, 'test', target as never)
    e.connect({ name: 'me' })
    await until(() => (target.__mumbleNeo as { phase: string }).phase === 'connected')
    await until(() => (target.__mumbleNeo as { identity: { fingerprint: string } }).identity.fingerprint !== '')
    const hook = target.__mumbleNeo as Record<string, unknown>
    expect(Object.keys(hook).sort()).toEqual(['identity', 'phase', 'speakers', 'stats', 'ui', 'version'])
    expect(hook.version).toBe('test')
    off()
    e.dispose()

    const snap = debugSnapshot('connected', 'v', 'fp', {
      transport: 'quic', connected: true, rttMs: 3, datagramsSent: 1, datagramsRecv: 2, framesEncoded: 3,
      gateOpen: true, inputDb: -20, fallbackStream: false,
      speakers: { 5: { framesDecoded: 9, lost: 1, late: 0, concealedMs: 20, bufferedMs: 40, targetMs: 60, underruns: 0 } },
    })
    expect(snap).toEqual({
      phase: 'connected', version: 'v', identity: { fingerprint: 'fp' },
      stats: { transport: 'quic', connected: true, rttMs: 3, datagramsSent: 1, datagramsRecv: 2, framesEncoded: 3, gateOpen: true, inputDb: -20, fallbackStream: false },
      speakers: { 5: { framesDecoded: 9, lost: 1, late: 0, concealedMs: 20, bufferedMs: 40, targetMs: 60, underruns: 0 } },
    })
  })
})

describe('public API', () => {
  it('limits plugin data size and rate, and tracks users', async () => {
    const e = new FakeEngine({ phaseDelayMs: 1, script: false })
    const sent: unknown[] = []
    const realSend = e.send.bind(e)
    e.send = ((c: never) => {
      sent.push(c)
      return realSend(c)
    }) as never
    let now = 0
    const { api, uninstall } = createPublicApi(e, { now: () => now })
    const seen: unknown[] = []
    api.on('users', (u) => seen.push(u))
    e.connect({ name: 'me' })
    await until(() => e.status().phase === 'connected')
    expect(api.getUsers().map((u) => u.name)).toContain('Alice')
    expect(seen.length).toBeGreaterThan(0)

    expect(() => api.sendPluginData({ id: 'x', data: new Uint8Array(MAX_PLUGIN_DATA + 1) })).toThrow(RangeError)
    let ok = 0
    for (let i = 0; i < 40; i++) {
      try {
        api.sendPluginData({ id: 'x', data: new Uint8Array([1]), to: [2] })
        ok++
      } catch {
        /* rate limited */
      }
    }
    expect(ok).toBe(15) // the fake's plugin burst
    now += 1000
    api.sendPluginData({ id: 'x', data: new Uint8Array([1]) }) // default: my channel
    expect(sent.at(-1)).toMatchObject({ type: 'pluginData', dataId: 'x', receivers: [2, 3] })

    // Orientation goes to the engine itself (part of the Engine contract).
    const orient = vi.spyOn(e, 'setOrientation')
    api.setPosition({ x: 1, y: 2, z: 3 }, { forward: { x: 1, y: 0, z: 0 } })
    expect(orient).toHaveBeenCalledWith({ x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 })
    uninstall()
    e.dispose()
  })
})
