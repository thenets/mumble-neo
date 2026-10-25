import { describe, expect, it } from 'vitest'
import { FAKE_CONFIG, fakeChannels, fakeUsers } from '../contracts/fakeEngine'
import { PERM_ALL, type ServerEvent } from '../contracts/domain'
import { classicAudience, classicUsers, classicVia, linkClosure } from './classic'
import { initialState, reduce, type AppState } from './reducer'

// The fake world: Lobby(1) has Zed (you), Alice, Bob; Gaming(2) has Carol and
// Frank (classic); AFK(3) under Gaming has Dave; Music(4) is linked to Gaming.
function world(): AppState {
  return ev(initialState, { kind: 'sync', session: 1, welcomeText: '', rootPermissions: PERM_ALL, config: FAKE_CONFIG, channels: fakeChannels(), users: fakeUsers('Zed'), version: 1 })
}

let version = 1
function ev(s: AppState, event: ServerEvent): AppState {
  return reduce(s, { type: 'event', event })
}
const move = (s: AppState, session: number, channel: number) => ev(s, { kind: 'userState', user: { session, channel }, actor: session, version: ++version })
const names = (users: { name: string }[]) => users.map((u) => u.name)

describe('classic Mumble users', () => {
  it('the fake world has one, Frank in Gaming', () => {
    expect(names(classicUsers(world()))).toEqual(['Frank'])
  })

  it('linkClosure follows links both ways, transitively, and ignores dangling ones', () => {
    const s = world()
    expect([...linkClosure(s.channels, 2)].sort()).toEqual([2, 4])
    expect([...linkClosure(s.channels, 4)].sort()).toEqual([2, 4])
    expect([...linkClosure(s.channels, 1)]).toEqual([1])
    const dangling = ev(s, { kind: 'channelState', channel: { id: 1, linksAdd: [99] }, actor: 0, version: ++version })
    expect([...linkClosure(dangling.channels, 1)]).toEqual([1])
  })

  it('is in your audience in the same channel, a linked one, or listening to one', () => {
    let s = world()
    expect(classicAudience(s)).toEqual([]) // Lobby: neo clients only
    s = move(s, 1, 2)
    expect(names(classicAudience(s))).toEqual(['Frank'])
    s = move(s, 1, 4) // Music is linked to Gaming
    expect(names(classicAudience(s))).toEqual(['Frank'])
    s = move(s, 1, 3) // AFK is Gaming's child, not linked
    expect(classicAudience(s)).toEqual([])
    s = move(s, 1, 1)
    s = ev(s, { kind: 'userState', user: { session: 6, listeningAdd: [1] }, actor: 6, version: ++version })
    expect(names(classicAudience(s))).toEqual(['Frank']) // he listens to Lobby
    s = ev(s, { kind: 'userState', user: { session: 6, listeningRemove: [1] }, actor: 6, version: ++version })
    expect(classicAudience(s)).toEqual([])
  })

  it('says how each one hears you', () => {
    const s = world()
    const frank = s.users.get(6)!
    expect(classicVia(frank, 2, linkClosure(s.channels, 2))).toBe('here')
    expect(classicVia(frank, 4, linkClosure(s.channels, 4))).toBe('linked')
    expect(classicVia({ ...frank, channel: 3, listening: [4] }, 2, linkClosure(s.channels, 2))).toBe('listening')
    expect(classicVia(frank, 1, linkClosure(s.channels, 1))).toBeNull()
  })

  it('a classic user joining your channel, then leaving the server, shows and hides', () => {
    let s = world()
    s = ev(s, { kind: 'userState', user: { session: 30, name: 'Gus', channel: 1, bridged: true }, actor: 0, version: ++version })
    expect(names(classicAudience(s))).toEqual(['Gus'])
    expect(names(classicUsers(s))).toEqual(['Frank', 'Gus'])
    s = ev(s, { kind: 'userRemoved', session: 30, reason: 'left', actor: 0, message: '', version: ++version })
    expect(classicAudience(s)).toEqual([])
  })

  it('keeps the same array members while nothing relevant changes (cheap re-renders)', () => {
    const s = move(world(), 1, 2)
    const a = classicAudience(s)
    const b = classicAudience(ev(s, { kind: 'userState', user: { session: 2, selfMute: true }, actor: 2, version: ++version }))
    expect(b[0]).toBe(a[0])
  })

  it('is empty before sync', () => {
    expect(classicAudience(initialState)).toEqual([])
  })
})
