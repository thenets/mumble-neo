import { describe, expect, it } from 'vitest'
import { FAKE_CONFIG, fakeChannels, fakeUsers } from '../contracts/fakeEngine'
import { PERM_ALL, type ServerEvent } from '../contracts/domain'
import { initialState, reduce, type AppState } from './reducer'
import { presenceCue } from './presence'

// You (1) are in channel 1 with Alice (2) and Bob (3); Carol (4) is in 2.
const synced = reduce(initialState, {
  type: 'event',
  event: { kind: 'sync', session: 1, welcomeText: '', rootPermissions: PERM_ALL, config: FAKE_CONFIG, channels: fakeChannels(), users: fakeUsers('Zed'), version: 10 },
})

function cue(event: ServerEvent, from: AppState = synced) {
  return presenceCue(from, reduce(from, { type: 'event', event }))
}

describe('presence cue', () => {
  it('chimes when someone moves into or out of your channel', () => {
    expect(cue({ kind: 'userState', user: { session: 4, channel: 1 }, actor: 4, version: 11 })).toBe('join')
    expect(cue({ kind: 'userState', user: { session: 2, channel: 2 }, actor: 2, version: 11 })).toBe('leave')
  })

  it('chimes when someone connects into or disconnects from your channel', () => {
    expect(cue({ kind: 'userState', user: { session: 9, name: 'Eve', channel: 1 }, actor: 0, version: 11 })).toBe('join')
    expect(cue({ kind: 'userRemoved', session: 3, reason: 'left', actor: 0, message: '', version: 11 })).toBe('leave')
  })

  it('stays quiet for other channels, other changes and your own moves', () => {
    expect(cue({ kind: 'userState', user: { session: 9, name: 'Eve', channel: 2 }, actor: 0, version: 11 })).toBeNull()
    expect(cue({ kind: 'userRemoved', session: 4, reason: 'left', actor: 0, message: '', version: 11 })).toBeNull()
    expect(cue({ kind: 'userState', user: { session: 2, selfMute: true }, actor: 2, version: 11 })).toBeNull()
    expect(cue({ kind: 'userState', user: { session: 1, channel: 2 }, actor: 1, version: 11 })).toBeNull()
  })

  it('stays quiet before the first sync', () => {
    expect(presenceCue(initialState, synced)).toBeNull()
  })
})
