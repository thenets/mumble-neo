import { describe, expect, it } from 'vitest'
import type { Opened } from './e2ee'
import type { FakePeer } from './fakeServer'
import { frame, opus, recv, sleep, talk, world } from './e2eeTestkit'

// docs/e2ee.md end to end, with real E2ee instances behind a fake server
// that relays (and, where a test says so, tampers with) what a real one
// would. Contexts: 0 normal, 1 shout, 2 whisper, 3 listen, 31 loopback.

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
