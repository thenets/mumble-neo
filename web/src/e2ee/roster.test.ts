import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { ChannelStateSchema, UserStateSchema } from '../net/proto/gen/neo/v1/neo_pb'
import { Roster } from './roster'

// The audiences of docs/e2ee.md section 4, against the router's rules
// (server/internal/voice/build.go and its router_test.go worlds): always a
// superset of who the server can route a stream to.

//   0 root
//   ├─ 1 A  (linked to 2; 2 linked to 4: transitive)
//   │   └─ 5 A1
//   │       └─ 6 A1a
//   ├─ 2 B
//   ├─ 3 C
//   └─ 4 D
function roster(): Roster {
  const r = new Roster()
  const ch = (channelId: number, parent: number, links: number[] = []) => create(ChannelStateSchema, { channelId, parent, name: `c${channelId}`, links })
  const u = (session: number, channelId: number, listening: number[] = []) => create(UserStateSchema, { session, channelId, listening, fingerprint: `fp${session}` })
  r.reset(
    1,
    [u(1, 1), u(2, 1), u(3, 2), u(4, 3, [4]), u(5, 4), u(6, 5), u(7, 6), u(8, 3, [5]), u(9, 0)],
    [create(ChannelStateSchema, { channelId: 0, name: 'root' }), ch(1, 0, [2]), ch(2, 0, [4]), ch(3, 0), ch(4, 0), ch(5, 1), ch(6, 5)],
  )
  return r
}

const sorted = (s: Set<number>) => [...s].sort((a, b) => a - b)

describe('Roster audiences', () => {
  it('target 0: the link closure (both directions, transitive) and its listeners, not yourself', () => {
    const r = roster()
    // 1 A links 2 B links 4 D: users 2 (A), 3 (B), 5 (D), and 4 listening to D.
    expect(sorted(r.audience(0))).toEqual([2, 3, 4, 5])
  })

  it('target 0 follows links and moves', () => {
    const r = roster()
    r.channel(create(ChannelStateSchema, { channelId: 2, linksRemove: [4] }))
    expect(sorted(r.audience(0))).toEqual([2, 3])
    r.channel(create(ChannelStateSchema, { channelId: 3, linksAdd: [1] })) // linked from the other end
    expect(sorted(r.audience(0))).toEqual([2, 3, 4, 8])
    r.user(create(UserStateSchema, { session: 1, channelId: 6 }))
    expect(sorted(r.audience(0))).toEqual([7])
    r.removeUser(7)
    expect(sorted(r.audience(0))).toEqual([])
  })

  it('a whisper to sessions: the online ones only', () => {
    const r = roster()
    expect(sorted(r.audience(1, [{ sessions: [3, 99, 1] }]))).toEqual([3])
  })

  it('a shout: the channel, its links when asked, its own descendants when asked, and listeners', () => {
    const r = roster()
    expect(sorted(r.audience(2, [{ channel: 1 }]))).toEqual([2])
    expect(sorted(r.audience(2, [{ channel: 1, children: true }]))).toEqual([2, 6, 7, 8])
    expect(sorted(r.audience(2, [{ channel: 1, links: true }]))).toEqual([2, 3, 4, 5])
    // Children of the shouted channel only, not of the linked ones.
    expect(sorted(r.audience(2, [{ channel: 2, links: true, children: true }]))).toEqual([2, 3, 4, 5])
    expect(sorted(r.audience(2, [{ channel: 42 }]))).toEqual([])
    expect(sorted(r.audience(2))).toEqual([])
  })

  it('share audio: your channel only; loopback: nobody', () => {
    const r = roster()
    expect(sorted(r.audience(32))).toEqual([2])
    expect(sorted(r.audience(31))).toEqual([])
  })

  it('an agreement key is never replaced', () => {
    const r = roster()
    const k1 = { dhPublic: new Uint8Array([4, 1]), signature: new Uint8Array([1]), identitySpki: new Uint8Array([1]) }
    expect(r.user(create(UserStateSchema, { session: 2, e2eeKey: k1 }))).toBe(true)
    expect(r.user(create(UserStateSchema, { session: 2, e2eeKey: k1 }))).toBe(true)
    expect(r.user(create(UserStateSchema, { session: 2, e2eeKey: { ...k1, dhPublic: new Uint8Array([4, 2]) } }))).toBe(false)
    expect(r.users.get(2)!.key!.dhPublic).toEqual(new Uint8Array([4, 1]))
  })
})
