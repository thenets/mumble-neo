import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionStatus } from '../contracts/engine'
import {
  decodeClientShareAudio,
  decodeClientVoice,
  decodePing,
  encodePing,
  encodeServerShareAudio,
  encodeServerVoice,
  type ShareAudioFrame,
} from './datagram'
import { encodeVideoChunk, readVideoChunk, readVideoDownHeader } from '../video/framing'
import type { VideoRecvStream } from './transport'
import { FakeTransport } from './fakeTransport'
import { authTranscript, loadIdentity, memoryStore, verifySignature, type Identity } from './identity'
import { NetError, type ServerInfo } from './info'
import { Code, KeyType, RejectReason, RemoveReason } from './proto/gen/neo/v1/neo_pb'
import { NetSession, backoffDelay, uiOutdated, type SessionDeps, type SyncSnapshot } from './session'

let identity: Identity
beforeAll(async () => {
  identity = await loadIdentity({ store: memoryStore(), persist: async () => undefined })
})

const INFO: ServerInfo = {
  name: 'test',
  version: 'v0',
  protocol: 1,
  url: 'https://example.test:8443/neo/v1',
  certHashes: [],
  passwordRequired: false,
  maxUsers: 10,
}

interface Harness {
  s: NetSession
  statuses: ConnectionStatus[]
  syncs: SyncSnapshot[]
  transports: FakeTransport[]
  /** Called for each dial; default: a fresh FakeTransport. */
  dial: { fail?: NetError }
  infoFail: { err?: NetError }
}

function harness(extra: Partial<SessionDeps> = {}): Harness {
  const h: Harness = { s: null!, statuses: [], syncs: [], transports: [], dial: {}, infoFail: {} }
  h.s = new NetSession({
    identity: async () => identity,
    fetchInfo: async () => {
      if (h.infoFail.err) throw h.infoFail.err
      return INFO
    },
    dial: async () => {
      if (h.dial.fail) throw h.dial.fail
      const t = new FakeTransport()
      h.transports.push(t)
      return t
    },
    random: () => 0.5,
    wallNow: () => 1_000_000,
    handshakeTimeoutMs: 2000,
    ...extra,
  })
  h.s.on('status', (st) => h.statuses.push(st))
  h.s.on('sync', (sn) => h.syncs.push(sn))
  return h
}

async function until(f: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms
  while (!f()) {
    if (Date.now() > end) throw new Error('until: timed out')
    await new Promise((r) => setTimeout(r, 1))
  }
}

/** Run the server half of the handshake on the newest transport. */
async function serve(h: Harness, index: number, session = 7, opts: { reject?: RejectReason } = {}) {
  await until(() => h.transports.length > index)
  const t = h.transports[index]!
  const hello = await t.next()
  expect(hello.msg.case).toBe('hello')
  t.push({
    msg: {
      case: 'serverHello',
      value: { protoMajor: 2, challenge: new Uint8Array(32).fill(1), serverId: new Uint8Array(16).fill(2) },
    },
  })
  const auth = await t.next()
  expect(auth.msg.case).toBe('authenticate')
  if (opts.reject !== undefined) {
    t.push({ msg: { case: 'reject', value: { reason: opts.reject } } })
    t.end(100 + opts.reject)
    return { t, hello, auth }
  }
  t.push({ msg: { case: 'serverConfig', value: { serverName: 'test', maxVoiceDatagram: 1000 } } })
  t.push({ msg: { case: 'channelState', value: { channelId: 0, name: 'Root' } } })
  t.push({ msg: { case: 'channelState', value: { channelId: 1, parent: 0, name: 'Lobby' } } })
  t.push({ msg: { case: 'userState', value: { session, name: 'me', channelId: 0 } } })
  t.push({ msg: { case: 'permission', value: { channelId: 0, permissions: 0xf0en } } })
  t.push({ stateVersion: 10n, msg: { case: 'serverSync', value: { session, welcomeText: 'hi' } } })
  await until(() => h.s.status().phase === 'connected')
  return { t, hello, auth }
}

const phases = (h: Harness) => h.statuses.map((s) => s.phase)

describe('NetSession handshake', () => {
  it('walks the phases, signs the transcript and emits the snapshot', async () => {
    const h = harness({ client: { version: '1.2.3', os: 'test-os' } })
    const extra: string[] = []
    h.s.on('message', (m) => extra.push(m.msg.case ?? ''))
    h.s.connect({ address: 'example.test:8443', name: 'me', password: 'pw', tokens: ['t1'], adminToken: 'adm' })
    const { hello, auth } = await serve(h, 0)
    expect(phases(h)).toEqual(['fetching-info', 'connecting', 'authenticating', 'syncing', 'connected'])
    expect(h.statuses.at(-1)).toEqual({ phase: 'connected', session: 7 })
    expect(h.statuses[0]).toEqual({ phase: 'fetching-info', attempt: 1 })

    if (hello.msg.case !== 'hello') throw new Error()
    expect(hello.msg.value).toMatchObject({ protoMajor: 2, clientVersion: '1.2.3', os: 'test-os', maxDatagramSize: 1000 })
    expect(hello.msg.value.capabilities).toEqual(['screen-share-v2', 'e2ee-audio-v1'])

    if (auth.msg.case !== 'authenticate') throw new Error()
    const a = auth.msg.value
    expect(a).toMatchObject({ keyType: KeyType.ECDSA_P256_SHA256, username: 'me', serverPassword: 'pw', tokens: ['t1'], adminBootstrapToken: 'adm' })
    expect(a.publicKeySpki).toEqual(identity.spki)
    const transcript = authTranscript('example.test:8443', new Uint8Array(32).fill(1), new Uint8Array(16).fill(2))
    expect(await verifySignature(new Uint8Array(a.publicKeySpki), transcript, new Uint8Array(a.signature))).toBe(true)

    expect(h.syncs).toHaveLength(1)
    const snap = h.syncs[0]!
    expect(snap.channels.map((c) => c.name)).toEqual(['Root', 'Lobby'])
    expect(snap.users.map((u) => u.session)).toEqual([7])
    expect(snap.sync.welcomeText).toBe('hi')
    expect(snap.stateVersion).toBe(10n)
    expect(snap.reconnect).toBe(false)
    expect(extra).toEqual(['permission']) // non-snapshot message during sync is delivered after it
    expect(h.s.sessionId()).toBe(7)
    h.s.disconnect()
    expect(h.s.status()).toEqual({ phase: 'idle' })
  })

  it.each([
    [RejectReason.WRONG_SERVER_PASSWORD, 'wrong-password', 'password'],
    [RejectReason.USERNAME_IN_USE, 'name-taken', 'name'],
    [RejectReason.INVALID_USERNAME, 'name-invalid', 'name'],
    [RejectReason.SERVER_FULL, 'server-full', undefined],
    [RejectReason.INVALID_LINK_CODE, 'invalid-link-code', 'linkCode'],
  ])('a pre-sync Reject %i goes idle with %s', async (reason, code, field) => {
    const h = harness()
    h.s.connect({ address: 'a:1', name: 'me' })
    const { t } = await serve(h, 0, 7, { reject: reason })
    await until(() => h.s.status().phase === 'idle')
    const st = h.s.status()
    if (st.phase !== 'idle') throw new Error()
    expect(st.error?.code).toBe(code)
    expect(st.error?.field).toBe(field)
    expect(t.isEnded).toBe(true)
    expect(h.transports).toHaveLength(1) // no retry before a first sync
  })

  it('a close code without Reject still maps the reason', async () => {
    const h = harness()
    h.s.connect({ address: 'a:1', name: 'me' })
    await until(() => h.transports.length === 1)
    const t = h.transports[0]!
    await t.next()
    t.end(103, '')
    await until(() => h.s.status().phase === 'idle')
    expect(h.s.status()).toMatchObject({ error: { code: 'wrong-password', field: 'password' } })
  })

  it('unreachable info goes idle with the address field', async () => {
    const h = harness()
    h.infoFail.err = new NetError({ code: 'unreachable', message: 'down', retriable: true, field: 'address' })
    h.s.connect({ address: 'a:1', name: 'me' })
    await until(() => h.s.status().phase === 'idle')
    expect(h.s.status()).toMatchObject({ phase: 'idle', error: { code: 'unreachable', field: 'address' } })
  })

  it('a garbage frame during the handshake is a protocol error', async () => {
    const h = harness()
    h.s.connect({ address: 'a:1', name: 'me' })
    await until(() => h.transports.length === 1)
    const t = h.transports[0]!
    await t.next()
    t.pushRaw(Uint8Array.of(3, 0xff, 0xff, 0xff))
    await until(() => h.s.status().phase === 'idle')
    expect(h.s.status()).toMatchObject({ error: { code: 'protocol-error' } })
  })

  it('times out a silent server', async () => {
    const h = harness({ handshakeTimeoutMs: 30 })
    h.s.connect({ address: 'a:1', name: 'me' })
    await until(() => h.s.status().phase === 'idle')
    expect(h.s.status()).toMatchObject({ error: { code: 'protocol-error', message: expect.stringContaining('timed out') } })
  })

  it('connect is a no-op while busy', async () => {
    const h = harness()
    h.s.connect({ address: 'a:1', name: 'me' })
    h.s.connect({ address: 'a:1', name: 'me' })
    await serve(h, 0)
    expect(h.transports).toHaveLength(1)
    h.s.disconnect()
  })
})

describe('NetSession reconnect', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** until() with fake timers: advance in small steps. */
  async function tick(f: () => boolean, maxMs = 60000): Promise<void> {
    for (let i = 0; i < maxMs && !f(); i += 5) await vi.advanceTimersByTimeAsync(5)
    if (!f()) throw new Error('tick: condition never met')
  }

  async function serveFake(h: Harness, index: number, session = 7) {
    await tick(() => h.transports.length > index)
    const t = h.transports[index]!
    await t.next()
    t.push({ msg: { case: 'serverHello', value: { protoMajor: 2, challenge: new Uint8Array(32), serverId: new Uint8Array(16) } } })
    await t.next()
    t.push({ msg: { case: 'serverConfig', value: {} } })
    t.push({ msg: { case: 'userState', value: { session } } })
    t.push({ stateVersion: 1n, msg: { case: 'serverSync', value: { session } } })
    await tick(() => h.s.status().phase === 'connected')
    return t
  }

  it('reconnects after a post-sync drop with backoff and a fresh snapshot', async () => {
    const h = harness()
    h.s.connect({ address: 'a:1', name: 'me' })
    const t0 = await serveFake(h, 0)
    t0.end(205) // server shutdown: retriable
    await tick(() => h.s.status().phase === 'reconnecting')
    const st = h.s.status()
    expect(st).toMatchObject({ phase: 'reconnecting', attempt: 2, retryAt: 1_000_000 + 500, lastError: { code: 'closed' } })
    await vi.advanceTimersByTimeAsync(470) // tick() may already have used a few ms
    expect(h.transports).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(40)
    await serveFake(h, 1, 9)
    expect(h.syncs).toHaveLength(2)
    expect(h.syncs[1]!.reconnect).toBe(true)
    expect(h.syncs[1]!.attempt).toBe(2)
    expect(h.s.status()).toEqual({ phase: 'connected', session: 9 })
    h.s.disconnect()
  })

  it('a reconnect does not present the one-time admin token or link code again', async () => {
    const h = harness()
    h.s.connect({ address: 'a:1', name: 'me', tokens: ['t1'], adminToken: 'adm', linkCode: 'link' })
    await tick(() => h.transports.length > 0)
    const t0 = h.transports[0]!
    await t0.next()
    t0.push({ msg: { case: 'serverHello', value: { protoMajor: 2, challenge: new Uint8Array(32), serverId: new Uint8Array(16) } } })
    const first = await t0.next()
    if (first.msg.case !== 'authenticate') throw new Error(first.msg.case)
    expect(first.msg.value).toMatchObject({ adminBootstrapToken: 'adm', keyLinkCode: 'link', tokens: ['t1'] })
    t0.push({ msg: { case: 'serverConfig', value: {} } })
    t0.push({ msg: { case: 'userState', value: { session: 7 } } })
    t0.push({ stateVersion: 1n, msg: { case: 'serverSync', value: { session: 7 } } })
    await tick(() => h.s.status().phase === 'connected')
    t0.end(205)
    await tick(() => h.transports.length > 1)
    const t1 = h.transports[1]!
    await t1.next()
    t1.push({ msg: { case: 'serverHello', value: { protoMajor: 2, challenge: new Uint8Array(32), serverId: new Uint8Array(16) } } })
    const again = await t1.next()
    if (again.msg.case !== 'authenticate') throw new Error(again.msg.case)
    // Spent on the first sync: the server would refuse the whole join.
    expect(again.msg.value).toMatchObject({ adminBootstrapToken: '', keyLinkCode: '', tokens: ['t1'] })
    h.s.disconnect()
  })

  it('backs off further while reconnect attempts fail, and resets after success', async () => {
    const h = harness()
    h.s.connect({ address: 'a:1', name: 'me' })
    const t0 = await serveFake(h, 0)
    h.infoFail.err = new NetError({ code: 'unreachable', message: 'down', retriable: true, field: 'address' })
    t0.end()
    await tick(() => h.s.status().phase === 'reconnecting')
    const delays: number[] = []
    for (let i = 0; i < 6; i++) {
      const st = h.s.status()
      if (st.phase !== 'reconnecting') throw new Error(st.phase)
      delays.push(st.retryAt - 1_000_000)
      h.s.retryNow()
      await tick(() => h.s.status().phase === 'reconnecting')
    }
    expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 15000])
    h.infoFail.err = undefined
    h.s.retryNow()
    const t1 = await serveFake(h, 1)
    t1.end()
    await tick(() => h.s.status().phase === 'reconnecting')
    expect(h.s.status()).toMatchObject({ retryAt: 1_000_500 })
    h.s.disconnect()
    expect(h.s.status()).toEqual({ phase: 'idle' })
  })

  it.each([
    [201, 'kicked'],
    [202, 'banned'],
    [204, 'session-replaced'],
    [106, 'banned'],
    [103, 'wrong-password'],
  ])('close %i after sync is fatal (%s)', async (code, name) => {
    const h = harness()
    h.s.connect({ address: 'a:1', name: 'me' })
    const t = await serveFake(h, 0)
    t.end(code)
    await tick(() => h.s.status().phase === 'idle')
    expect(h.s.status()).toMatchObject({ phase: 'idle', error: { code: name, retriable: false } })
    await vi.advanceTimersByTimeAsync(30000)
    expect(h.transports).toHaveLength(1)
  })

  it('UserRemoved for yourself wins over an abrupt close', async () => {
    const h = harness()
    h.s.connect({ address: 'a:1', name: 'me' })
    const t = await serveFake(h, 0)
    t.push({ msg: { case: 'userRemoved', value: { session: 7, reason: RemoveReason.KICKED, message: 'bye' } } })
    await vi.advanceTimersByTimeAsync(5)
    t.end() // no close code
    await tick(() => h.s.status().phase === 'idle')
    expect(h.s.status()).toMatchObject({ error: { code: 'kicked', message: 'bye' } })
  })

  it('a fatal error on a reconnect attempt stops', async () => {
    const h = harness()
    h.s.connect({ address: 'a:1', name: 'me' })
    const t0 = await serveFake(h, 0)
    t0.end()
    await tick(() => h.s.status().phase === 'reconnecting')
    h.s.wake()
    await tick(() => h.transports.length === 2)
    const t1 = h.transports[1]!
    await t1.next()
    t1.push({ msg: { case: 'serverHello', value: { protoMajor: 2, challenge: new Uint8Array(32), serverId: new Uint8Array(16) } } })
    await t1.next()
    t1.push({ msg: { case: 'reject', value: { reason: RejectReason.BANNED, banExpiresUnix: 99n } } })
    await tick(() => h.s.status().phase === 'idle')
    expect(h.s.status()).toMatchObject({ error: { code: 'banned', banExpires: 99000 } })
  })

  it('a reconnect to a server with a newer UI stops before dialling (ui-outdated), not re-joining with stale code', async () => {
    let ui = 'aaa'
    const h = harness({ fetchInfo: async () => ({ ...INFO, ui }) })
    h.s.connect({ address: 'a:1', name: 'me', uiBuild: 'aaa' })
    const t0 = await serveFake(h, 0)
    ui = 'bbb' // the server restarted with a new build
    t0.end(205)
    await tick(() => h.s.status().phase === 'reconnecting')
    h.s.wake()
    await tick(() => h.s.status().phase === 'idle')
    expect(h.s.status()).toMatchObject({ phase: 'idle', error: { code: 'ui-outdated', retriable: false, uiBuild: 'bbb' } })
    expect(h.transports).toHaveLength(1) // never dialled
  })

  it('ping watchdog: three unanswered pings reconnect', async () => {
    const h = harness({ pingIntervalMs: 5000 })
    h.s.connect({ address: 'a:1', name: 'me' })
    const t = await serveFake(h, 0)
    await vi.advanceTimersByTimeAsync(15000)
    const pings = t.drain().filter((m) => m.msg.case === 'ping')
    expect(pings).toHaveLength(3)
    expect(h.s.status().phase).toBe('connected')
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.s.status()).toMatchObject({ phase: 'reconnecting', lastError: { message: expect.stringContaining('stopped responding') } })
    h.s.disconnect()
  })

  it('pongs keep the session alive and carry datagram stats', async () => {
    const h = harness({ pingIntervalMs: 5000, voiceQuality: () => ({ lost: 4, late: 5, reordered: 6 }), monoNow: () => 2000 })
    const links: number[] = []
    h.s.on('link', (l) => links.push(l.rttMs ?? -1))
    h.s.connect({ address: 'a:1', name: 'me' })
    const t = await serveFake(h, 0)
    t.deliver(encodeServerVoice({ context: 0, sender: 3, seq: 0, terminator: false, body: Uint8Array.of(1) }))
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(5000)
      const ping = t.drain().find((m) => m.msg.case === 'ping')
      if (!ping || ping.msg.case !== 'ping') throw new Error('no ping')
      expect(ping.req).not.toBe(0)
      expect(ping.msg.value).toMatchObject({ dgramRecv: 1, dgramLost: 4, dgramLate: 5, dgramReordered: 6 })
      t.push({ req: ping.req, msg: { case: 'pong', value: { clientTimeUs: ping.msg.value.clientTimeUs - 30000n } } })
    }
    await vi.advanceTimersByTimeAsync(1)
    expect(h.s.status().phase).toBe('connected')
    expect(links.at(-1)).toBe(30)
    // A ping datagram goes out with each control ping.
    expect(t.datagrams.filter((d) => decodePing(d) !== null).length).toBeGreaterThanOrEqual(6)
    h.s.disconnect()
  })
})

describe('NetSession requests and voice', () => {
  it('correlates replies and maps Result codes', async () => {
    const h = harness({ requestTimeoutMs: 50 })
    h.s.connect({ address: 'a:1', name: 'me' })
    const { t } = await serve(h, 0)
    t.drain()

    const p1 = h.s.request({ case: 'permissionQuery', value: { channelId: 3 } })
    const p2 = h.s.request({ case: 'channelRemove', value: { channelId: 4 } })
    const p3 = h.s.request({ case: 'channelCreate', value: { parent: 0, name: 'x' } })
    const p4 = h.s.request({ case: 'kick', value: { session: 2 } })
    const reqs: number[] = []
    for (let i = 0; i < 4; i++) reqs.push((await t.next()).req)
    expect(new Set(reqs).size).toBe(4)
    expect(reqs.every((r) => r !== 0)).toBe(true)

    // Out of order replies; a delta in between is emitted as a message.
    const msgs: string[] = []
    h.s.on('message', (m) => msgs.push(m.msg.case ?? ''))
    t.push({ req: reqs[1], msg: { case: 'result', value: { code: Code.PERMISSION_DENIED, permission: 0x1n, channelId: 4, message: 'no' } } })
    t.push({ stateVersion: 11n, msg: { case: 'channelState', value: { channelId: 9, name: 'x' } } })
    t.push({ req: reqs[2], msg: { case: 'result', value: { code: Code.OK, channelId: 9 } } })
    t.push({ req: reqs[0], msg: { case: 'permission', value: { channelId: 3, permissions: 0x20en } } })

    const r1 = await p1
    expect(r1.ok && r1.reply.msg.case === 'permission' && r1.reply.msg.value.channelId).toBe(3)
    expect(await p2).toEqual({ ok: false, error: { code: 'permission-denied', message: 'no', permission: 1, channel: 4 } })
    const r3 = await p3
    expect(r3.ok && r3.reply.msg.case === 'result' && r3.reply.msg.value.channelId).toBe(9)
    expect(await p4).toEqual({ ok: false, error: { code: 'timeout', message: expect.any(String) } })
    expect(msgs).toEqual(['channelState'])
    expect(h.s.lastStateVersion()).toBe(11n)

    // Pending requests fail with disconnected when the session drops.
    const p5 = h.s.request({ case: 'userListGet', value: {} })
    h.s.disconnect()
    expect(await p5).toMatchObject({ ok: false, error: { code: 'disconnected' } })
    expect(await h.s.request({ case: 'keyList', value: {} })).toMatchObject({ ok: false, error: { code: 'disconnected' } })
    expect(h.s.send({ case: 'tokens', value: { tokens: [] } })).toBe(false)
  })

  it('routes voice: datagram, fallback when oversize, drop under backpressure; receives voice and ping echoes', async () => {
    let mono = 1000
    const h = harness({ monoNow: () => mono })
    h.s.connect({ address: 'a:1', name: 'me' })
    const { t } = await serve(h, 0)
    expect(h.s.sendVoice({ target: 0, seq: 2, terminator: false, body: new Uint8Array(100) })).toBe(true)
    expect(t.datagrams).toHaveLength(1)
    expect(decodeClientVoice(t.datagrams[0]!)).toMatchObject({ target: 0, seq: 2 })

    expect(h.s.sendVoice({ target: 1, seq: 4, terminator: false, body: new Uint8Array(1200) })).toBe(true)
    expect(t.fallback).toHaveLength(1)
    expect(h.s.linkStats()).toMatchObject({ datagramsSent: 1, fallbackSent: 1, fallbackStream: true })

    t.writable = false
    expect(h.s.sendVoice({ target: 0, seq: 6, terminator: false, body: new Uint8Array(10) })).toBe(false)
    expect(h.s.linkStats().voiceDropped).toBe(1)

    t.maxDatagramSize = 0 // no datagram support: everything goes to the fallback stream
    t.writable = true
    expect(h.s.sendVoice({ target: 0, seq: 8, terminator: true, body: new Uint8Array(10) })).toBe(true)
    expect(t.fallback).toHaveLength(2)

    const got: number[] = []
    h.s.on('voice', (v) => got.push(v.sender))
    t.deliver(encodeServerVoice({ context: 2, sender: 5, seq: 1, terminator: false, body: Uint8Array.of(1) }))
    t.deliver(Uint8Array.of(0x0f, 0, 0)) // malformed: ignored
    expect(got).toEqual([5])

    t.deliver(encodePing(800_000)) // sent at mono 800 ms, now 1000 ms
    mono = 1100
    t.deliver(encodePing(1_000_000))
    const ls = h.s.linkStats()
    expect(ls.voiceRttMs).toBeCloseTo(0.875 * 200 + 0.125 * 100)
    h.s.disconnect()
  })
})

describe('NetSession screen sharing', () => {
  it('sends share audio as type 2 and demuxes received type 2 from datagrams and fallback bodies', async () => {
    const h = harness()
    h.s.connect({ address: 'a:1', name: 'me' })
    const { t } = await serve(h, 0)
    expect(h.s.sendShareAudio({ seq: 4, terminator: false, body: new Uint8Array(200) })).toBe(true)
    expect(decodeClientShareAudio(t.datagrams[0]!)).toMatchObject({ seq: 4, terminator: false })
    expect(h.s.sendShareAudio({ seq: 6, terminator: false, body: new Uint8Array(1500) })).toBe(true)
    expect(decodeClientShareAudio(t.fallback[0]!)?.body.length).toBe(1500)
    t.writable = false
    expect(h.s.sendShareAudio({ seq: 8, terminator: true, body: new Uint8Array(0) })).toBe(false)
    expect(h.s.linkStats()).toMatchObject({ shareAudioSent: 2, shareAudioDropped: 1 })

    const got: ShareAudioFrame[] = []
    const voice: number[] = []
    h.s.on('shareAudio', (a) => got.push(a))
    h.s.on('voice', (v) => voice.push(v.sender))
    t.deliver(encodeServerShareAudio({ sender: 9, seq: 2, terminator: false, body: Uint8Array.of(1, 2) }))
    t.deliver(Uint8Array.of(0x22, 9, 0, 0)) // reserved flag: ignored
    t.deliver(encodeServerShareAudio({ sender: 9, seq: 4, terminator: true, body: new Uint8Array(0) }))
    expect(got.map((a) => [a.sender, a.seq, a.terminator])).toEqual([
      [9, 2, false],
      [9, 4, true],
    ])
    expect(voice).toEqual([])
    h.s.disconnect()
  })

  it('hands 0x14 streams to the listener and cancels them without one or after the session', async () => {
    const h = harness()
    h.s.connect({ address: 'a:1', name: 'me' })
    const { t } = await serve(h, 0)
    const orphan = t.pushVideo()
    await until(() => orphan.cancelled !== undefined)
    expect(orphan.cancelled).toBe(0x13)

    const streams: VideoRecvStream[] = []
    h.s.on('videoStream', (v) => streams.push(v))
    const down = t.pushVideo()
    down.push(Uint8Array.of(5, 0, 0, 0, 1, 1, 0, 0, 0, 2))
    down.push(encodeVideoChunk({ key: true, tsUs: 0, data: Uint8Array.of(0x82) }))
    expect(streams).toHaveLength(1)
    expect(await readVideoDownHeader(streams[0]!.reader)).toEqual({ sender: 5, shareId: 1, layer: 1, gop: 2 })
    expect(await readVideoChunk(streams[0]!.reader)).toEqual({ key: true, temporal: 0, tsUs: 0, data: Uint8Array.of(0x82) })
    streams[0]!.cancel(0x11)
    await until(() => down.cancelled !== undefined)
    expect(down.cancelled).toBe(0x11)

    const up = h.s.openVideoStream(Uint8Array.of(4, 0, 0, 0, 1, 0, 0, 0, 0, 0), 1000)!
    expect(up.write(Uint8Array.of(1, 2, 3))).toBe(true)
    await until(() => t.videoUp[0]!.writes.length === 2)
    up.reset(0x12)
    await until(() => t.videoUp[0]!.resetCode !== undefined)
    expect(t.videoUp[0]!.resetCode).toBe(0x12)
    expect(up.write(Uint8Array.of(4))).toBe(false)
    expect(up.desiredSize).toBeNull()

    h.s.disconnect()
    expect(h.s.openVideoStream(Uint8Array.of(4), 10)).toBeNull()
  })

  it('a video stream reports backpressure while writes are in flight', async () => {
    const h = harness()
    h.s.connect({ address: 'a:1', name: 'me' })
    const { t } = await serve(h, 0)
    t.videoStall = true
    const up = h.s.openVideoStream(new Uint8Array(9), 100)!
    expect(up.desiredSize).toBe(91)
    up.write(new Uint8Array(91))
    expect(up.desiredSize).toBe(0)
    t.videoUp[0]!.release()
    await until(() => up.desiredSize === 100)
    up.finish()
    await until(() => t.videoUp[0]!.finished)
    expect(up.write(new Uint8Array(1))).toBe(false)
    h.s.disconnect()
  })
})

describe('uiOutdated', () => {
  it('stops only when both ids exist, differ, and the server one is not ignored', () => {
    expect(uiOutdated({ uiBuild: 'a' }, { ui: 'b' })).toMatchObject({ code: 'ui-outdated', retriable: false, uiBuild: 'b' })
    expect(uiOutdated({ uiBuild: 'a' }, { ui: 'a' })).toBeNull()
    expect(uiOutdated({}, { ui: 'b' })).toBeNull() // another server, or a dev page
    expect(uiOutdated({ uiBuild: 'a' }, {})).toBeNull() // the server has no id
    expect(uiOutdated({ uiBuild: 'a', uiIgnore: 'b' }, { ui: 'b' })).toBeNull() // loop guard
    expect(uiOutdated({ uiBuild: 'a', uiIgnore: 'b' }, { ui: 'c' })).not.toBeNull()
  })

  it('an initial connect to a newer server goes idle with ui-outdated', async () => {
    const h = harness({ fetchInfo: async () => ({ ...INFO, ui: 'new' }) })
    h.s.connect({ address: 'a:1', name: 'me', uiBuild: 'old' })
    await until(() => h.s.status().phase === 'idle')
    expect(h.s.status()).toMatchObject({ error: { code: 'ui-outdated', uiBuild: 'new' } })
    expect(h.transports).toHaveLength(0)
  })
})

describe('backoffDelay', () => {
  it('doubles from 500 ms to a 15 s cap with ±20 % jitter', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 20].map((n) => backoffDelay(n, () => 0.5))).toEqual([500, 1000, 2000, 4000, 8000, 15000, 15000, 15000])
    expect(backoffDelay(0, () => 0)).toBe(400)
    expect(backoffDelay(0, () => 0.999999)).toBe(600)
    expect(backoffDelay(10, () => 0)).toBe(12000)
  })
})
