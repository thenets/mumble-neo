import { describe, expect, it } from 'vitest'
import { fakeChannels, fakeUsers, FAKE_CONFIG } from '../contracts/fakeEngine'
import { channelTree, channelViews, initialState, reducer, selfUser, type State } from './store'

function synced(): State {
  return reducer(initialState, {
    type: 'event',
    event: { kind: 'sync', session: 1, welcomeText: '', rootPermissions: 0, config: FAKE_CONFIG, channels: fakeChannels(), users: fakeUsers('Zed'), version: 1 },
  })
}

describe('state/store (Wave 0 minimal reducer)', () => {
  it('applies a snapshot and deltas', () => {
    let s = synced()
    expect(selfUser(s)?.name).toBe('Zed')
    s = reducer(s, { type: 'event', event: { kind: 'userState', user: { session: 1, channel: 4 }, actor: 1, version: 2 } })
    expect(selfUser(s)?.channel).toBe(4)
    s = reducer(s, { type: 'event', event: { kind: 'channelState', channel: { id: 4, linksRemove: [2] }, actor: 1, version: 3 } })
    expect(s.channels.get(4)?.links).toEqual([])
    s = reducer(s, { type: 'event', event: { kind: 'userRemoved', session: 2, reason: 'kicked', actor: 1, message: '', version: 4 } })
    expect(s.users.has(2)).toBe(false)
  })

  it('builds the tree below root, ordered by position', () => {
    const tree = channelTree(channelViews(synced()))
    expect(tree.map((n) => n.channel.name)).toEqual(['Lobby', 'Gaming', 'Music', 'Admins'])
    expect(tree[1]?.children.map((n) => n.channel.name)).toEqual(['AFK'])
  })
})
