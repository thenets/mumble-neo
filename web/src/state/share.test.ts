import { describe, expect, it } from 'vitest'
import { FAKE_CONFIG, fakeChannels, fakeUsers } from '../contracts/fakeEngine'
import { Perm, PERM_ALL } from '../contracts/domain'
import { initialState, reduce } from './reducer'
import { ownShare, resolveViewing, shareBlocker, watchBlocker } from './share'

const synced = reduce(initialState, {
  type: 'event',
  event: { kind: 'sync', session: 1, welcomeText: '', rootPermissions: PERM_ALL, config: FAKE_CONFIG, channels: fakeChannels(), users: fakeUsers('Zed'), version: 1 },
})
const state = reduce(synced, { type: 'status', status: { phase: 'connected', session: 1 } })
const ok = { encode: true, decode: true }

describe('own share', () => {
  const live = { phase: 'live', shareId: 1, width: 1, height: 1, framerate: 30, mode: 'fast', hasAudio: true, audioCaptured: true } as const
  const info = { shareId: 1, codec: 'vp09.00.10.08', width: 1, height: 1, framerate: 30, hasAudio: false, audioChannels: 2, layers: [{ width: 1, height: 1, bitrate: 0, transcoded: false }], temporalLayers: 1 }

  it('is live only when the engine and the server agree, with the server’s audio flag', () => {
    expect(ownShare({ phase: 'idle' }, null)).toEqual({ phase: 'idle' })
    expect(ownShare({ phase: 'starting' }, { screenShare: null })).toEqual({ phase: 'starting' })
    // The engine thinks it is live, the server has not announced it (or forgot it in a reconnect).
    expect(ownShare(live, { screenShare: null })).toEqual({ phase: 'starting' })
    expect(ownShare(live, { screenShare: info })).toEqual({ phase: 'live', hasAudio: false, audioCaptured: true, mode: 'fast', framerate: 30 })
  })
})

describe('share gates', () => {
  it('starting needs a connection, the server switch, an encoder and the permission', () => {
    expect(shareBlocker(state, ok)).toBeNull()
    expect(shareBlocker(state, null)).toMatch(/Checking/)
    expect(shareBlocker(state, { encode: false, decode: true, reason: 'No VP9 encoder.' })).toBe('No VP9 encoder.')
    expect(shareBlocker({ ...state, config: { ...FAKE_CONFIG, screenShare: { ...FAKE_CONFIG.screenShare, enabled: false } } }, ok)).toMatch(/turned off/)
    const denied = reduce(state, { type: 'permission', channel: 1, permissions: PERM_ALL & ~Perm.ScreenShare })
    expect(shareBlocker(denied, ok)).toMatch(/permission/)
    expect(shareBlocker(reduce(state, { type: 'status', status: { phase: 'idle' } }), ok)).toBe('Not connected')
  })

  it('watching needs a sharer in your channel and a decoder', () => {
    expect(watchBlocker(state, 2, ok)).toBeNull()
    expect(watchBlocker(state, 3, ok)).toBe('Not sharing') // Bob
    expect(watchBlocker(state, 4, ok)).toMatch(/Join their channel/) // Carol, in Gaming
    expect(watchBlocker(state, 2, { encode: true, decode: false })).toMatch(/decode/)
  })

  it('resolveViewing finds the sharer by session, then by fingerprint, never yourself', () => {
    const alice = state.users.get(2)!
    expect(resolveViewing(state, 2, alice.fingerprint!)?.session).toBe(2)
    expect(resolveViewing(state, 99, alice.fingerprint!)?.session).toBe(2)
    expect(resolveViewing(state, 99, 'session:99')).toBeNull()
    expect(resolveViewing(state, 4, state.users.get(4)!.fingerprint!)).toBeNull() // other channel
  })
})
