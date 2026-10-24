import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { ServerMessageSchema } from '../net/proto/gen/neo/v1/neo_pb'
import type { OpenInput, Opened, SealInput } from './e2ee'
import { FakeE2eeServer, type FakePeer } from './fakeServer'

// docs/e2ee.md end to end, with real E2ee instances behind a fake server
// that relays (and, where a test says so, tampers with) what a real one
// would. Contexts: 0 normal, 1 shout, 2 whisper, 3 listen, 31 loopback.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A 20 ms CELT packet carrying a marker. */
const opus = (n: number): Uint8Array<ArrayBuffer> => new Uint8Array([31 << 3, n & 0xff, 0xaa, 0xbb])

const frame = (seq: number, o: Partial<SealInput> = {}): SealInput => ({ type: 0, seq, terminator: false, opus: opus(seq), ...o })

async function talk(from: FakePeer, stream: number, seq: number, o: Partial<SealInput> = {}) {
  const s = await from.e2ee.seal(stream, frame(seq, o))
  if (!s) throw new Error('seal refused')
  return s
}

const recv = (to: FakePeer, from: FakePeer, s: { body: Uint8Array; pos?: Uint8Array }, seq: number, o: Partial<OpenInput> = {}): Promise<Opened | null> =>
  to.e2ee.open({ type: 0, context: 0, sender: from.session, seq, terminator: false, body: s.body, ...(s.pos ? { pos: s.pos } : {}), ...o })

async function world(n = 3, opts = {}) {
  const srv = new FakeE2eeServer({ minRekeyMs: 0, holdMs: 300, requestAfterMs: 50, retryMs: 50, ...opts })
  const names = ['alice', 'bob', 'carol', 'dave', 'erin']
  const peers: FakePeer[] = []
  for (let i = 0; i < n; i++) peers.push(await srv.add(i + 1, names[i]!, 1))
  srv.syncAll()
  await sleep(20) // agreement keys verified
  return { srv, peers }
}

describe('E2ee: one channel', () => {
  it('alice talks, bob and carol hear her; the server relays ciphertext', async () => {
    const { srv, peers } = await world()
    const [alice, bob, carol] = peers as [FakePeer, FakePeer, FakePeer]
    const s = await talk(alice, 0, 10)
    expect(s.body.length).toBe(8 + 4 + 16)
    expect([...s.body].join()).not.toContain([31 << 3, 10, 0xaa, 0xbb].join())
    // The key may still be on its way: open waits for it.
    const [b, c] = await Promise.all([recv(bob, alice, s, 10), recv(carol, alice, s, 10)])
    expect(b?.opus).toEqual(opus(10))
    expect(c?.opus).toEqual(opus(10))
    // Exactly one wrapped copy per recipient, never to the sender.
    const keys = srv.log.filter((l) => l.m.msg.case === 'senderKey')
    expect(keys.map((k) => k.to).sort()).toEqual([2, 3])
    expect(alice.e2ee.stats().streams[0]).toEqual({ keyId: expect.any(Number), audience: 2 })
    // Counters only in stats.
    expect(JSON.stringify(alice.e2ee.stats())).not.toMatch(/\[|"[0-9a-f]{32,}"/)
  })

  it('drops replays, tampering, a relabelled sender and a frame of another type', async () => {
    const { peers } = await world()
    const [alice, bob, carol] = peers as [FakePeer, FakePeer, FakePeer]
    const s = await talk(alice, 0, 20)
    expect(await recv(bob, alice, s, 20)).not.toBeNull()
    expect(await recv(bob, alice, s, 20)).toBeNull() // replay
    expect(bob.e2ee.stats().replayed).toBe(1)
    const s2 = await talk(alice, 0, 22)
    const bad = new Uint8Array(s2.body)
    bad[bad.length - 1]! ^= 1
    expect(await recv(bob, alice, { body: bad }, 22)).toBeNull()
    expect(await recv(bob, alice, s2, 24)).toBeNull() // seq changed by the server
    expect(await recv(bob, alice, s2, 22, { terminator: true })).toBeNull()
    expect(await recv(bob, alice, s2, 22, { type: 2 })).toBeNull() // presented as share audio
    expect(await recv(bob, alice, s2, 22, { sender: carol.session })).toBeNull() // relabelled as carol's
    expect(bob.e2ee.stats().authFailed + bob.e2ee.stats().wrongContext + bob.e2ee.stats().noKey).toBeGreaterThanOrEqual(4)
    // The genuine frame still opens after all that.
    expect((await recv(bob, alice, s2, 22))?.opus).toEqual(opus(22))
  })

  it('checks the context against the key: a channel key never shows as a whisper', async () => {
    const { peers } = await world()
    const [alice, bob] = peers as [FakePeer, FakePeer]
    const s = await talk(alice, 0, 30)
    expect(await recv(bob, alice, s, 30, { context: 2 })).toBeNull()
    expect(bob.e2ee.stats().wrongContext).toBe(1)
    expect(await recv(bob, alice, s, 30, { context: 3 })).not.toBeNull() // listen is fine
  })

  it('terminators are empty and every frame is one 20 ms packet', async () => {
    const { peers } = await world()
    const [alice, bob] = peers as [FakePeer, FakePeer]
    const t1 = await talk(alice, 0, 40, { terminator: true, opus: new Uint8Array(0) })
    const t2 = await talk(alice, 0, 40, { terminator: true, opus: new Uint8Array(0) })
    expect(t1.body).not.toEqual(t2.body) // two copies, two counters
    expect(await recv(bob, alice, t1, 40, { terminator: true })).toEqual({ opus: new Uint8Array(0) })
    expect(await recv(bob, alice, t2, 40, { terminator: true })).toEqual({ opus: new Uint8Array(0) })
    const sixty = await talk(alice, 0, 42, { opus: new Uint8Array([11 << 3, 1]) })
    expect(await recv(bob, alice, sixty, 42)).toBeNull()
    const full = await talk(alice, 0, 44, { terminator: true, opus: opus(1) })
    expect(await recv(bob, alice, full, 44, { terminator: true })).toBeNull()
    expect(bob.e2ee.stats().badPacket).toBe(2)
  })

  it('seals and opens positions; a stripped position still opens the frame', async () => {
    const { peers } = await world()
    const [alice, bob] = peers as [FakePeer, FakePeer]
    const s = await talk(alice, 0, 50, { pos: { x: 1, y: -2, z: 3.5 } })
    expect(s.pos?.length).toBe(28)
    expect((await recv(bob, alice, s, 50))?.pos).toEqual({ x: 1, y: -2, z: 3.5 })
    const s2 = await talk(alice, 0, 52, { pos: { x: 1, y: 2, z: 3 } })
    expect((await recv(bob, alice, { body: s2.body }, 52))?.pos).toBeUndefined()
    // A position moved onto another frame does not open.
    const s3 = await talk(alice, 0, 54, { pos: { x: 9, y: 9, z: 9 } })
    expect(await recv(bob, alice, { body: s3.body, pos: s2.pos! }, 54)).toBeNull()
  })

  it('loopback opens only for yourself with context 31', async () => {
    const { peers } = await world()
    const [alice, bob] = peers as [FakePeer, FakePeer]
    const s = await talk(alice, 31, 60)
    expect((await recv(alice, alice, s, 60, { context: 31 }))?.opus).toEqual(opus(60))
    const s2 = await talk(alice, 31, 62)
    expect(await recv(alice, alice, s2, 62, { context: 0 })).toBeNull()
    expect(await recv(bob, alice, s2, 62, { context: 31 })).toBeNull() // nobody else has the key
  })
})

describe('E2ee: audience changes', () => {
  it('a leaver gets no key made after it left and cannot open what follows', async () => {
    const { srv, peers } = await world()
    const [alice, bob, carol] = peers as [FakePeer, FakePeer, FakePeer]
    const s1 = await talk(alice, 0, 100)
    expect(await recv(bob, alice, s1, 100)).not.toBeNull()
    const k1 = alice.e2ee.stats().streams[0]!.keyId
    srv.delta({ session: bob.session, channelId: 2 }) // bob moves away
    const s2 = await talk(alice, 0, 102)
    const k2 = alice.e2ee.stats().streams[0]!.keyId
    expect(k2).toBeGreaterThan(k1) // the old key was retired at once
    expect(alice.e2ee.stats().streams[0]!.audience).toBe(1)
    expect(await recv(carol, alice, s2, 102)).not.toBeNull()
    expect(await recv(bob, alice, s2, 102)).toBeNull() // held, then expired: no key
    expect(srv.log.filter((l) => l.to === bob.session && l.m.msg.case === 'senderKey' && l.m.msg.value.keyId === k2)).toEqual([])
  })

  it('a joiner gets a key made after it joined and cannot open what came before; old listeners keep hearing (make before break)', async () => {
    const { srv, peers } = await world(2)
    const [alice, bob] = peers as [FakePeer, FakePeer]
    const before = await talk(alice, 0, 200)
    expect(await recv(bob, alice, before, 200)).not.toBeNull()
    const dave = await srv.join(4, 'dave', 1)
    await sleep(20) // dave verified
    // The first frame after the join still uses the old key (the new one is
    // being distributed); bob opens it at once.
    const during = await talk(alice, 0, 202)
    expect(await recv(bob, alice, during, 202)).not.toBeNull()
    await sleep(10)
    const after = await talk(alice, 0, 204)
    expect(alice.e2ee.stats().streams[0]!.audience).toBe(2)
    expect((await recv(dave, alice, after, 204))?.opus).toEqual(opus(204))
    expect(await recv(bob, alice, after, 204)).not.toBeNull()
    // dave never had the key of what was said before he joined.
    expect(await recv(dave, alice, before, 200)).toBeNull()
  })

  it('listeners get target 0 keys; a channel that is not linked does not', async () => {
    const { srv, peers } = await world()
    const [alice, bob, carol] = peers as [FakePeer, FakePeer, FakePeer]
    srv.delta({ session: carol.session, channelId: 3 })
    srv.delta({ session: bob.session, channelId: 2, listeningAdd: [1] })
    const s = await talk(alice, 0, 300)
    expect(await recv(bob, alice, s, 300, { context: 3 })).not.toBeNull()
    expect(await recv(carol, alice, s, 300)).toBeNull()
    // Bob stops listening: he is a leaver.
    srv.delta({ session: bob.session, listeningRemove: [1] })
    const s2 = await talk(alice, 0, 302)
    expect(alice.e2ee.stats().streams[0]!.audience).toBe(0)
    expect(await recv(bob, alice, s2, 302, { context: 3 })).toBeNull()
  })

  it('whispers reach the whispered only, from the moment the target is sent; a refusal reverts', async () => {
    const { peers } = await world()
    const [alice, bob, carol] = peers as [FakePeer, FakePeer, FakePeer]
    const settle = alice.e2ee.proposeTarget(1, [{ sessions: [carol.session] }])
    const s = await talk(alice, 1, 400)
    expect(await recv(carol, alice, s, 400, { context: 2 })).not.toBeNull()
    expect(await recv(bob, alice, s, 400, { context: 2 })).toBeNull()
    settle(true)
    // A widening the server refuses: the audience goes back to carol alone.
    const settle2 = alice.e2ee.proposeTarget(1, [{ sessions: [carol.session, bob.session] }])
    await talk(alice, 1, 402)
    await sleep(10)
    await talk(alice, 1, 404)
    expect(alice.e2ee.stats().streams[1]!.audience).toBe(2)
    settle2(false)
    const s3 = await talk(alice, 1, 406)
    expect(alice.e2ee.stats().streams[1]!.audience).toBe(1)
    expect(await recv(bob, alice, s3, 406, { context: 2 })).toBeNull()
  })

  it('a shout to a channel and its children includes their listeners', async () => {
    const { srv, peers } = await world(4)
    const [alice, bob, carol, dave] = peers as [FakePeer, FakePeer, FakePeer, FakePeer]
    srv.delta({ session: bob.session, channelId: 2 })
    srv.delta({ session: carol.session, channelId: 3, listeningAdd: [2] })
    srv.delta({ session: dave.session, channelId: 3 })
    alice.e2ee.proposeTarget(2, [{ channel: 2 }])
    const s = await talk(alice, 2, 500)
    expect(await recv(bob, alice, s, 500, { context: 1 })).not.toBeNull()
    expect(await recv(carol, alice, s, 500, { context: 3 })).not.toBeNull()
    expect(await recv(dave, alice, s, 500, { context: 1 })).toBeNull()
  })

  it('share audio is its own stream for your channel, type 2 only', async () => {
    const { srv, peers } = await world()
    const [alice, bob, carol] = peers as [FakePeer, FakePeer, FakePeer]
    srv.delta({ session: carol.session, channelId: 2, listeningAdd: [1] }) // listeners cannot watch
    const s = await talk(alice, 32, 600, { type: 2 })
    expect(await recv(bob, alice, s, 600, { type: 2 })).not.toBeNull()
    expect(await recv(carol, alice, s, 600, { type: 2 })).toBeNull()
    const v = await talk(alice, 32, 602, { type: 2 })
    expect(await recv(bob, alice, v, 602, { type: 0 })).toBeNull()
  })
})

describe('E2ee: a malicious server', () => {
  it('cannot substitute, relabel or replay sender keys', async () => {
    const { srv, peers } = await world()
    const [alice, bob, carol] = peers as [FakePeer, FakePeer, FakePeer]
    // Every key alice sends bob is tampered with on the way.
    srv.relay = (to, m) => {
      if (to !== bob.session || m.msg.case !== 'senderKey') return m
      const w = new Uint8Array(m.msg.value.wrapped)
      w[20]! ^= 1
      return create(ServerMessageSchema, { msg: { case: 'senderKey', value: { ...m.msg.value, wrapped: w } } })
    }
    const s = await talk(alice, 0, 700)
    expect(await recv(bob, alice, s, 700)).toBeNull()
    expect(bob.e2ee.stats().keysRejected).toBeGreaterThan(0)
    expect(await recv(carol, alice, s, 700)).not.toBeNull()

    // carol's key relayed to bob relabelled as from alice / for another stream.
    srv.relay = (_to, m) => m
    const carolKey = srv.log.find((l) => l.to === carol.session && l.m.msg.case === 'senderKey')!.m
    if (carolKey.msg.case !== 'senderKey') throw new Error()
    const rejected = bob.e2ee.stats().keysRejected
    srv.deliver(bob.session, carolKey) // a key wrapped for carol, given to bob
    srv.deliver(bob.session, create(ServerMessageSchema, { msg: { case: 'senderKey', value: { ...carolKey.msg.value, stream: 5 } } }))
    await sleep(10)
    expect(bob.e2ee.stats().keysRejected).toBe(rejected + 2)
  })

  it('cannot replay an older key after a newer one', async () => {
    const { srv, peers } = await world()
    const [alice, bob] = peers as [FakePeer, FakePeer]
    await recv(bob, alice, await talk(alice, 0, 800), 800)
    const old = srv.log.find((l) => l.to === bob.session && l.m.msg.case === 'senderKey')!.m
    srv.delta({ session: 3, channelId: 2 }) // carol leaves: a new key
    await recv(bob, alice, await talk(alice, 0, 802), 802)
    const rejected = bob.e2ee.stats().keysRejected
    srv.deliver(bob.session, old)
    await sleep(10)
    expect(bob.e2ee.stats().keysRejected).toBe(rejected + 1)
  })

  it('a peer whose agreement key does not match its fingerprint gets no key and is not believed', async () => {
    const srv = new FakeE2eeServer({ minRekeyMs: 0, holdMs: 200 })
    const alice = await srv.add(1, 'alice')
    const bob = await srv.add(2, 'bob')
    const mallory = await srv.add(3, 'mallory')
    // The server shows mallory's agreement key under bob's fingerprint.
    srv.users.get(3)!.fingerprint = bob.identity.fingerprint
    srv.syncAll()
    await sleep(20)
    const s = await talk(alice, 0, 900)
    expect(alice.e2ee.stats().streams[0]!.audience).toBe(1) // bob only
    expect(await recv(mallory, alice, s, 900)).toBeNull()
    expect(alice.e2ee.stats().peersFailed).toBe(1)
    // And what mallory sends is not believed either.
    const m = await talk(mallory, 0, 902)
    expect(await recv(alice, mallory, m, 902)).toBeNull()
  })

  it('refuses an agreement key replayed under a second session', async () => {
    const srv = new FakeE2eeServer({ minRekeyMs: 0, holdMs: 200 })
    const alice = await srv.add(1, 'alice')
    await srv.add(2, 'bob')
    const ghost = await srv.add(3, 'ghost')
    // The ghost session shows bob's identity and agreement key.
    const b = srv.users.get(2)!
    srv.users.get(3)!.fingerprint = b.fingerprint
    srv.users.get(3)!.e2eeKey = b.e2eeKey
    srv.syncAll()
    await sleep(20)
    await talk(alice, 0, 950)
    expect(alice.e2ee.stats().streams[0]!.audience).toBe(0)
    expect(alice.e2ee.stats().peersFailed).toBe(2)
    void ghost
  })
})

describe('E2ee: implementation review regressions', () => {
  it('a fingerprint changed by a later delta makes the peer untrusted, not silently re-labelled', async () => {
    const { srv, peers } = await world()
    const [alice, bob, carol] = peers as [FakePeer, FakePeer, FakePeer]
    await recv(carol, alice, await talk(alice, 0, 1500), 1500)
    expect(alice.e2ee.stats().streams[0]!.audience).toBe(2)
    // The server now shows carol under bob's fingerprint (what the UI would
    // display), while her key was verified against her own.
    srv.delta({ session: carol.session, fingerprint: bob.identity.fingerprint })
    const s = await talk(alice, 0, 1502)
    expect(alice.e2ee.stats().streams[0]!.audience).toBe(1)
    expect(await recv(carol, alice, s, 1502)).toBeNull()
  })

  it('keys of one stream that finish deriving out of order keep the newer one current', async () => {
    // bob's first frame key derivation is slow; alice's next key arrives meanwhile.
    let slow = true
    const subtle = new Proxy(crypto.subtle, {
      get(t, k) {
        const v = Reflect.get(t, k, t) as unknown
        if (k !== 'deriveKey' || typeof v !== 'function') return typeof v === 'function' ? v.bind(t) : v
        return async (...a: Parameters<SubtleCrypto['deriveKey']>) => {
          const info = (a[0] as HkdfParams).info as Uint8Array
          if (slow && new TextDecoder().decode(info).startsWith('mumble-neo/1 e2ee frame')) {
            slow = false
            await sleep(60)
          }
          return t.deriveKey(...a)
        }
      },
    })
    const srv = new FakeE2eeServer({ minRekeyMs: 0, holdMs: 1000, retireMs: 30 })
    const alice = await srv.add(1, 'alice')
    const bob = await srv.add(2, 'bob')
    await srv.add(3, 'carol')
    // bob runs on the slow subtle.
    const { E2ee } = await import('./e2ee')
    const slowBob = new E2ee({ subtle, minRekeyMs: 0, holdMs: 1000, retireMs: 30, warn: () => undefined, request: async () => ({ ok: true, reply: create(ServerMessageSchema) }) })
    bob.key = await slowBob.newConnection(bob.identity, new Uint8Array(16).fill(0xbb))
    srv.users.get(2)!.e2eeKey = { $typeName: 'neo.v1.E2eeKey', ...bob.key, identitySpki: bob.identity.spki }
    bob.e2ee = slowBob
    srv.syncAll()
    await sleep(20)
    await talk(alice, 0, 1600) // key 1 for bob and carol
    srv.delta({ session: 3, channelId: 2 }) // carol leaves
    const s2 = await talk(alice, 0, 1602) // key 2 for bob, while key 1 is still deriving on bob
    await sleep(120) // both derived; key 1 finished last
    const late = await talk(alice, 0, 1604)
    expect((await recv(bob, alice, s2, 1602))?.opus).toEqual(opus(1602))
    expect((await recv(bob, alice, late, 1604))?.opus).toEqual(opus(1604))
  })

  it('frames held for a sender that leaves are dropped and counted', async () => {
    const { srv, peers } = await world(2, { holdMs: 5000 })
    const [alice, bob] = peers as [FakePeer, FakePeer]
    const body = new Uint8Array((await talk(alice, 0, 1800)).body)
    new DataView(body.buffer).setUint32(0, 777) // a key that never comes
    const p = recv(bob, alice, { body }, 1802)
    await sleep(5)
    expect(bob.e2ee.stats().held).toBe(1)
    srv.remove(alice.session)
    expect(await p).toBeNull()
    expect(bob.e2ee.stats().held).toBe(0)
  })

  it('a frame is never sealed under a key retired while it was being sealed', async () => {
    const { srv, peers } = await world()
    const [alice, bob, carol] = peers as [FakePeer, FakePeer, FakePeer]
    await talk(alice, 0, 1700)
    srv.delta({ session: carol.session, channelId: 2 }) // carol leaves: the next frame makes a key for bob
    const p = alice.e2ee.seal(0, frame(1702))
    srv.delta({ session: bob.session, channelId: 2 }) // bob leaves before that frame is sealed
    const s = await p
    expect(s).not.toBeNull()
    expect(await recv(bob, alice, s!, 1702)).toBeNull()
    expect(await recv(carol, alice, s!, 1702)).toBeNull()
  })
})

describe('E2ee: loss and recovery', () => {
  it('a lost key is asked for and re-sent', async () => {
    const { srv, peers } = await world()
    const [alice, bob] = peers as [FakePeer, FakePeer]
    let dropped = 0
    srv.relay = (to, m) => {
      if (to === bob.session && m.msg.case === 'senderKey' && dropped === 0) {
        dropped++
        return null
      }
      return m
    }
    const pending: Promise<Opened | null>[] = []
    for (let i = 0; i < 6; i++) {
      pending.push(recv(bob, alice, await talk(alice, 0, 1000 + 2 * i), 1000 + 2 * i))
      await sleep(15)
    }
    const got = await Promise.all(pending)
    expect(dropped).toBe(1)
    expect(bob.e2ee.stats().keyRequestsSent).toBe(1)
    expect(alice.e2ee.stats().keyRequestsAnswered).toBe(1)
    expect(got.every((o) => o !== null)).toBe(true) // held, then opened
  })

  it('retries a refused distribution', async () => {
    const { srv, peers } = await world()
    const [alice, bob] = peers as [FakePeer, FakePeer]
    let refusals = 1
    srv.refuse = (_from, msg) => msg.case === 'senderKeys' && refusals-- > 0
    const s = await talk(alice, 0, 1100)
    expect((await recv(bob, alice, s, 1100))?.opus).toEqual(opus(1100))
    expect(alice.e2ee.stats().keysRefused).toBe(1)
  })

  it('held frames are bounded and expire', async () => {
    const { peers } = await world(2, { holdMs: 50 })
    const [alice, bob] = peers as [FakePeer, FakePeer]
    const s = await talk(alice, 0, 1200)
    const body = new Uint8Array(s.body)
    new DataView(body.buffer).setUint32(0, 999) // a key id that never comes
    const results = await Promise.all(Array.from({ length: 70 }, (_, i) => recv(bob, alice, { body }, 1300 + 2 * i)))
    expect(results.every((r) => r === null)).toBe(true)
    expect(bob.e2ee.stats().held).toBe(0)
    expect(bob.e2ee.stats().noKey).toBe(70)
  })

  it('a reconnect drops everything: frames from the old connection do not open', async () => {
    const { srv, peers } = await world(2)
    const [alice, bob] = peers as [FakePeer, FakePeer]
    const s = await talk(alice, 0, 1400)
    expect(await recv(bob, alice, s, 1400)).not.toBeNull()
    await bob.e2ee.newConnection(bob.identity, new Uint8Array(16).fill(0xbb))
    expect(await recv(bob, alice, s, 1400)).toBeNull() // not even synced
    expect(await alice.e2ee.seal(0, frame(1))).not.toBeNull()
    void srv
  })
})
