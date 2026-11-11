import { describe, expect, it } from 'vitest'
import { FAKE_CONFIG, fakeChannels, fakeUsers } from '../contracts/fakeEngine'
import { Perm, PERM_ALL, ROOT_CHANNEL, type ServerEvent } from '../contracts/domain'
import { initialState, MAX_CHAT_LINES, reduce, type Action, type AppState } from './reducer'

const ev = (event: ServerEvent): Action => ({ type: 'event', event })

function sync(state: AppState = initialState, welcomeText = 'Hi'): AppState {
  return reduce(
    state,
    ev({ kind: 'sync', session: 1, welcomeText, rootPermissions: PERM_ALL, config: FAKE_CONFIG, channels: fakeChannels(), users: fakeUsers('Zed'), version: 10 }),
  )
}

describe('reducer: snapshot', () => {
  it('replaces the world and records the session, config and root permissions', () => {
    const s = sync()
    expect(s.synced).toBe(true)
    expect(s.session).toBe(1)
    expect(s.users.get(1)?.name).toBe('Zed')
    expect(s.channels.size).toBe(6)
    expect(s.permissions.get(ROOT_CHANNEL)).toBe(PERM_ALL)
    expect(s.version).toBe(10)
    expect(s.chat.map((l) => l.text)).toEqual(['Hi'])
  })

  it('a second snapshot replaces everything and logs "Reconnected." instead of the welcome', () => {
    let s = sync()
    s = reduce(s, ev({ kind: 'userState', user: { session: 99, name: 'Ghost', channel: 1 }, actor: 0, version: 11 }))
    s = reduce(s, { type: 'status', status: { phase: 'reconnecting', attempt: 1, retryAt: 0, lastError: { code: 'closed', message: 'x', retriable: true } } })
    expect(s.users.has(99)).toBe(true) // the stale world stays under the banner
    s = sync(s)
    expect(s.users.has(99)).toBe(false)
    expect(s.version).toBe(10) // a fresh snapshot resets the version
    expect(s.chat[s.chat.length - 1]?.text).toBe('Reconnected.')
    expect(s.chat.filter((l) => l.text === 'Hi')).toHaveLength(1)
  })

  it('opens the chat with the welcome text, marked as such, once per join', () => {
    const s = sync(initialState, '**Hello** there')
    expect(s.chat).toHaveLength(1)
    expect(s.chat[0]).toMatchObject({ scope: 'system', from: 'server', text: '**Hello** there', welcome: true })
    expect(sync(initialState, '  ').chat).toHaveLength(0) // blank: nothing
  })

  it('a reconnect repeats the welcome only when the server changed it', () => {
    const reconnecting = { type: 'status', status: { phase: 'reconnecting', attempt: 1, retryAt: 0, lastError: { code: 'closed', message: 'x', retriable: true } } } as const
    let s = sync(initialState, 'Hi')
    s = sync(reduce(s, reconnecting), 'Hi')
    expect(s.chat.filter((l) => l.welcome)).toHaveLength(1)
    s = sync(reduce(s, reconnecting), 'New rules')
    expect(s.chat.map((l) => l.text)).toEqual(['Hi', 'Reconnected.', 'Reconnected.', 'New rules'])
    expect(s.chat[3]?.welcome).toBe(true)
    // After going back to the join screen the next join shows it again.
    s = reduce(s, { type: 'status', status: { phase: 'idle' } })
    s = sync(s, 'New rules')
    expect(s.chat.map((l) => l.text)).toEqual(['New rules'])
  })

  it('going idle clears the world and keeps the error for the join form', () => {
    let s = sync()
    s = reduce(s, { type: 'status', status: { phase: 'idle', error: { code: 'kicked', message: 'You were kicked.', retriable: false } } })
    expect(s.synced).toBe(false)
    expect(s.users.size).toBe(0)
    expect(s.joinError?.code).toBe('kicked')
    s = reduce(s, { type: 'connecting' })
    expect(s.joinError).toBeNull()
  })
})

describe('reducer: deltas', () => {
  it('upserts users, merging only the fields present', () => {
    let s = sync()
    s = reduce(s, ev({ kind: 'userState', user: { session: 2, channel: 4, selfMute: true }, actor: 2, version: 11 }))
    const alice = s.users.get(2)!
    expect(alice.channel).toBe(4)
    expect(alice.selfMute).toBe(true)
    expect(alice.name).toBe('Alice')
    expect(alice.comment).toBe('Usually around in the evening.')
  })

  it('keeps unchanged user objects identical (rows can memoise)', () => {
    const a = sync()
    const b = reduce(a, ev({ kind: 'userState', user: { session: 2, selfMute: true }, actor: 2, version: 11 }))
    expect(b.users.get(3)).toBe(a.users.get(3))
    expect(b.users.get(2)).not.toBe(a.users.get(2))
  })

  it('adds a joining user with defaults and logs it', () => {
    let s = sync()
    s = reduce(s, ev({ kind: 'userState', user: { session: 7, name: 'Eve', channel: 1 }, actor: 0, version: 11 }))
    expect(s.users.get(7)).toMatchObject({ name: 'Eve', channel: 1, mute: false, listening: [] })
    expect(s.chat[s.chat.length - 1]?.text).toBe('Eve connected.')
  })

  it('applies listening add/remove and treats an empty avatar hash as none', () => {
    let s = sync()
    s = reduce(s, ev({ kind: 'userState', user: { session: 1, listeningAdd: [2, 4], avatarHash: new Uint8Array([1]) }, actor: 1, version: 11 }))
    s = reduce(s, ev({ kind: 'userState', user: { session: 1, listeningRemove: [2], avatarHash: new Uint8Array() }, actor: 1, version: 12 }))
    expect(s.users.get(1)?.listening).toEqual([4])
    expect(s.users.get(1)?.avatarHash).toBeUndefined()
  })

  it('a comment hash replaces a stale inline comment, and inline text replaces a hash', () => {
    const hash = new Uint8Array(32).fill(7)
    let s = sync()
    s = reduce(s, ev({ kind: 'userState', user: { session: 2, comment: 'short', commentHash: new Uint8Array() }, actor: 2, version: 11 }))
    expect(s.users.get(2)?.comment).toBe('short')
    // A long comment arrives as a blob: the server sends only its hash.
    s = reduce(s, ev({ kind: 'userState', user: { session: 2, commentHash: hash }, actor: 2, version: 12 }))
    expect(s.users.get(2)?.commentHash).toEqual(hash)
    expect(s.users.get(2)?.comment).toBeUndefined()
    // Back to a short one: the text plus an empty hash.
    s = reduce(s, ev({ kind: 'userState', user: { session: 2, comment: 'short again', commentHash: new Uint8Array() }, actor: 2, version: 13 }))
    expect(s.users.get(2)?.comment).toBe('short again')
    expect(s.users.get(2)?.commentHash).toBeUndefined()
    // An unrelated delta keeps whichever is current.
    s = reduce(s, ev({ kind: 'userState', user: { session: 2, commentHash: hash }, actor: 2, version: 14 }))
    s = reduce(s, ev({ kind: 'userState', user: { session: 2, selfMute: true }, actor: 2, version: 15 }))
    expect(s.users.get(2)).toMatchObject({ commentHash: hash })
    expect(s.users.get(2)?.comment).toBeUndefined()
  })

  it('a description hash replaces a stale inline description, and back', () => {
    const hash = new Uint8Array(32).fill(9)
    let s = sync()
    s = reduce(s, ev({ kind: 'channelState', channel: { id: 1, description: 'short', descriptionHash: new Uint8Array() }, actor: 1, version: 11 }))
    expect(s.channels.get(1)?.description).toBe('short')
    s = reduce(s, ev({ kind: 'channelState', channel: { id: 1, descriptionHash: hash }, actor: 1, version: 12 }))
    expect(s.channels.get(1)?.descriptionHash).toEqual(hash)
    expect(s.channels.get(1)?.description).toBeUndefined()
    s = reduce(s, ev({ kind: 'channelState', channel: { id: 1, description: 'short again', descriptionHash: new Uint8Array() }, actor: 1, version: 13 }))
    expect(s.channels.get(1)?.description).toBe('short again')
    expect(s.channels.get(1)?.descriptionHash).toBeUndefined()
  })

  it('treats user id 0 as unregistered (the server sends it for guests, and to unregister)', () => {
    let s = sync()
    s = reduce(s, ev({ kind: 'userState', user: { session: 7, name: 'Guest', channel: 1, userId: 0 }, actor: 0, version: 11 }))
    expect(s.users.get(7)?.userId).toBeUndefined()
    s = reduce(s, ev({ kind: 'userState', user: { session: 7, userId: 12 }, actor: 0, version: 12 }))
    expect(s.users.get(7)?.userId).toBe(12)
    s = reduce(s, ev({ kind: 'userState', user: { session: 7, userId: 0 }, actor: 0, version: 13 }))
    expect(s.users.get(7)?.userId).toBeUndefined()
  })

  it('removes users and logs kicks with the actor', () => {
    let s = sync()
    s = reduce(s, ev({ kind: 'userRemoved', session: 3, reason: 'kicked', actor: 2, message: 'spam', version: 11 }))
    expect(s.users.has(3)).toBe(false)
    expect(s.chat[s.chat.length - 1]?.text).toBe('Bob was kicked by Alice: spam.')
  })

  it('ignores stale or duplicate deltas', () => {
    let s = sync()
    s = reduce(s, ev({ kind: 'userState', user: { session: 2, channel: 4 }, actor: 2, version: 11 }))
    s = reduce(s, ev({ kind: 'userState', user: { session: 2, channel: 2 }, actor: 2, version: 11 }))
    s = reduce(s, ev({ kind: 'userState', user: { session: 2, channel: 3 }, actor: 2, version: 5 }))
    expect(s.users.get(2)?.channel).toBe(4)
  })

  it('upserts channels and keeps links symmetric', () => {
    let s = sync()
    s = reduce(s, ev({ kind: 'channelState', channel: { id: 1, linksAdd: [5] }, actor: 1, version: 11 }))
    expect(s.channels.get(1)?.links).toEqual([5])
    expect(s.channels.get(5)?.links).toEqual([1])
    s = reduce(s, ev({ kind: 'channelState', channel: { id: 5, linksRemove: [1] }, actor: 1, version: 12 }))
    expect(s.channels.get(1)?.links).toEqual([])
    expect(s.channels.get(5)?.links).toEqual([])
  })

  it('creates a channel from a full state and renames one in place', () => {
    let s = sync()
    s = reduce(s, ev({ kind: 'channelState', channel: { id: 50, parent: 2, name: 'New' }, actor: 1, version: 11 }))
    expect(s.channels.get(50)).toMatchObject({ parent: 2, name: 'New', links: [], canEnter: true })
    s = reduce(s, ev({ kind: 'channelState', channel: { id: 50, name: 'Renamed' }, actor: 1, version: 12 }))
    expect(s.channels.get(50)).toMatchObject({ parent: 2, name: 'Renamed' })
  })

  it('removing a channel removes its subtree, links to it and its permissions', () => {
    let s = sync()
    s = reduce(s, { type: 'permission', channel: 3, permissions: 1 })
    s = reduce(s, ev({ kind: 'channelRemoved', id: 2, actor: 1, version: 11 }))
    expect(s.channels.has(2)).toBe(false)
    expect(s.channels.has(3)).toBe(false) // AFK was under Gaming
    expect(s.channels.get(4)?.links).toEqual([])
    expect(s.permissions.has(3)).toBe(false)
  })

  it('a permission flush drops every cached mask, then records the one it carries', () => {
    let s = sync()
    const epoch = s.permEpoch
    s = reduce(s, { type: 'permission', channel: 2, permissions: 0xf })
    s = reduce(s, ev({ kind: 'permission', channel: 4, permissions: 0x3 | Perm.Cached, flush: true }))
    expect(s.permissions.has(2)).toBe(false)
    expect(s.permissions.has(ROOT_CHANNEL)).toBe(false) // stale: re-queried by the binding
    expect(s.permissions.get(4)).toBe(0x3)
    expect(s.permEpoch).toBe(epoch + 1)
  })

  it('a flush carrying the root mask replaces root', () => {
    let s = sync()
    s = reduce(s, { type: 'permission', channel: 2, permissions: 0xf })
    s = reduce(s, ev({ kind: 'permission', channel: ROOT_CHANNEL, permissions: Perm.Kick | Perm.Cached, flush: true }))
    expect(s.permissions.get(ROOT_CHANNEL)).toBe(Perm.Kick)
    expect(s.permissions.has(2)).toBe(false)
  })

  it('a bare flush (channel 0, no mask) leaves root unknown, not zero', () => {
    // The server used to send PermissionInfo{flush} with channel 0 and
    // permissions 0; reading that as "root = 0" disabled Kick, Ban,
    // Register and Mute for an admin after any ACL change.
    let s = sync()
    s = reduce(s, ev({ kind: 'permission', channel: ROOT_CHANNEL, permissions: 0, flush: true }))
    expect(s.permissions.has(ROOT_CHANNEL)).toBe(false)
  })

  it('strips the Cached bit from every mask it records', () => {
    let s = reduce(
      initialState,
      ev({ kind: 'sync', session: 1, welcomeText: '', rootPermissions: PERM_ALL | Perm.Cached, config: FAKE_CONFIG, channels: fakeChannels(), users: fakeUsers('Zed'), version: 1 }),
    )
    expect(s.permissions.get(ROOT_CHANNEL)).toBe(PERM_ALL)
    s = reduce(s, ev({ kind: 'permission', channel: 2, permissions: 0xf | Perm.Cached, flush: false }))
    expect(s.permissions.get(2)).toBe(0xf)
    s = reduce(s, { type: 'permission', channel: 3, permissions: 0x3 | Perm.Cached })
    expect(s.permissions.get(3)).toBe(0x3)
  })
})

describe('reducer: chat', () => {
  it('files text by scope, direct lines under the other party', () => {
    let s = sync()
    s = reduce(s, ev({ kind: 'text', message: { actor: 2, sessions: [], channels: [1], trees: [], message: 'hey', attachments: [] } }))
    s = reduce(s, ev({ kind: 'text', message: { actor: 4, sessions: [1], channels: [], trees: [], message: 'psst', attachments: [] } }))
    s = reduce(s, ev({ kind: 'text', message: { actor: 2, sessions: [], channels: [], trees: [0], message: 'all', attachments: [new Uint8Array([9])] } }))
    const [, a, b, c] = s.chat
    expect(a).toMatchObject({ from: 'Alice', scope: 'channel', targetId: 1, text: 'hey' })
    expect(b).toMatchObject({ from: 'Carol', scope: 'direct', targetId: 4 })
    expect(c).toMatchObject({ scope: 'tree', targetId: 0 })
    expect(c?.attachments).toHaveLength(1)
  })

  it(`caps the log at ${MAX_CHAT_LINES} lines with increasing ids`, () => {
    let s = sync(initialState, '')
    for (let i = 0; i < MAX_CHAT_LINES + 25; i++) s = reduce(s, { type: 'system', text: `line ${i}` })
    expect(s.chat).toHaveLength(MAX_CHAT_LINES)
    expect(s.chat[0]?.text).toBe('line 25')
    expect(s.chat[s.chat.length - 1]?.id).toBe(MAX_CHAT_LINES + 25)
  })
})

describe('reducer: server settings', () => {
  it('a re-sent ServerConfig replaces the config; a new welcome text is kept and opens in the chat', () => {
    let s = sync(initialState, 'Hi')
    const config = { ...FAKE_CONFIG, serverName: 'Den', maxUsers: 3 }
    s = reduce(s, ev({ kind: 'config', config, welcomeText: '**New** welcome', actor: 2 }))
    expect(s.config).toEqual(config)
    expect(s.welcomeText).toBe('**New** welcome')
    expect(s.chat.at(-1)).toMatchObject({ text: '**New** welcome', welcome: true, scope: 'system', from: 'server' })
    expect(s.version).toBe(10) // not a state delta
  })

  it('leaves the welcome text alone without one, and logs nothing for an unchanged or empty one', () => {
    let s = sync(initialState, 'Hi')
    const lines = s.chat.length
    s = reduce(s, ev({ kind: 'config', config: { ...FAKE_CONFIG, textMessageLength: 10 } }))
    expect(s.config?.textMessageLength).toBe(10)
    expect(s.welcomeText).toBe('Hi')
    s = reduce(s, ev({ kind: 'config', config: FAKE_CONFIG, welcomeText: 'Hi' }))
    expect(s.chat).toHaveLength(lines)
    s = reduce(s, ev({ kind: 'config', config: FAKE_CONFIG, welcomeText: '' }))
    expect(s.welcomeText).toBe('')
    expect(s.chat).toHaveLength(lines)
    // A reconnect afterwards does not repeat a welcome text that did not change.
    s = sync(s, '')
    expect(s.chat.filter((l) => l.welcome)).toHaveLength(1)
  })
})
