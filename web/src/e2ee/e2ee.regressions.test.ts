import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { ServerMessageSchema } from '../net/proto/gen/neo/v1/neo_pb'
import { FakeE2eeServer, type FakePeer } from './fakeServer'
import { frame, opus, recv, sleep, talk, world } from './e2eeTestkit'

// docs/e2ee.md end to end, with real E2ee instances behind a fake server
// that relays (and, where a test says so, tampers with) what a real one
// would. Contexts: 0 normal, 1 shout, 2 whisper, 3 listen, 31 loopback.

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
