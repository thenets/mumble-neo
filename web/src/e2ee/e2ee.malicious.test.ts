import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { ServerMessageSchema } from '../net/proto/gen/neo/v1/neo_pb'
import { FakeE2eeServer, type FakePeer } from './fakeServer'
import { recv, sleep, talk, world } from './e2eeTestkit'

// docs/e2ee.md end to end, with real E2ee instances behind a fake server
// that relays (and, where a test says so, tampers with) what a real one
// would. Contexts: 0 normal, 1 shout, 2 whisper, 3 listen, 31 loopback.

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
