import { describe, expect, it } from 'vitest'
import type { RequestOutcome } from '../net/session'
import { bodyKey } from './crypto'
import type { FakePeer } from './fakeServer'
import { opus, recv, sleep, talk, world } from './e2eeTestkit'

// docs/e2ee.md end to end, with real E2ee instances behind a fake server
// that relays (and, where a test says so, tampers with) what a real one
// would. Contexts: 0 normal, 1 shout, 2 whisper, 3 listen, 31 loopback.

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
    const oldKey = bodyKey(before.body)!.keyId
    const dave = await srv.join(4, 'dave', 1)
    // Opening Dave's voice proves Alice has verified his agreement key.
    expect(await recv(alice, dave, await talk(dave, 0, 201), 201)).not.toBeNull()

    let releaseAck!: () => void
    const ack = new Promise<void>((resolve) => { releaseAck = resolve })
    let recordKey!: (value: { keyId: number; reply: Promise<RequestOutcome> }) => void
    const distributed = new Promise<{ keyId: number; reply: Promise<RequestOutcome> }>((resolve) => { recordKey = resolve })
    srv.senderKeysAck = (from, keyId, reply) => {
      if (from !== alice.session || keyId === oldKey) return
      recordKey({ keyId, reply })
      return ack
    }
    try {
      // Bob can open the first frame while the replacement is unacknowledged.
      const during = await talk(alice, 0, 202)
      expect(bodyKey(during.body)?.keyId).toBe(oldKey)
      expect(await recv(bob, alice, during, 202)).not.toBeNull()
      const { keyId, reply } = await distributed
      releaseAck()
      expect((await reply).ok).toBe(true)
      const after = await talk(alice, 0, 204)
      expect(bodyKey(after.body)?.keyId).toBe(keyId)
      expect(alice.e2ee.stats().streams[0]!.audience).toBe(2)
      expect((await recv(dave, alice, after, 204))?.opus).toEqual(opus(204))
      expect(await recv(bob, alice, after, 204)).not.toBeNull()
      // Dave never had the key for what was said before he joined.
      expect(await recv(dave, alice, before, 200)).toBeNull()
    } finally {
      releaseAck()
    }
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
