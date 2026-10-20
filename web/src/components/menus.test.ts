import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ClientCommand } from '../contracts/commands'
import { FAKE_CONFIG, fakeChannels, fakeUsers } from '../contracts/fakeEngine'
import { Perm, PERM_ALL, PERM_DEFAULT, ROOT_CHANNEL, type ChannelId, type ServerEvent } from '../contracts/domain'
import type { AppEngine } from '../engineFactory'
import { appStore, dispatch } from '../state/app'
import { contextMenuStore, hideContextMenu, showContextMenu, type MenuItem } from '../state/contextMenu'
import { initialState } from '../state/reducer'
import { localShareStore, shareSupportStore } from '../state/share'
import { setUi, uiStore } from '../state/ui'
import { refreshPermissions, userMenu } from './menus'

/** An engine whose permissionQuery replies the test resolves by hand. */
function stubEngine() {
  const queries: { channel: ChannelId; resolve: (permissions: number) => void }[] = []
  const engine = {
    send(cmd: ClientCommand) {
      if (cmd.type !== 'permissionQuery') return Promise.resolve({ ok: true, value: undefined })
      return new Promise((res) => {
        queries.push({ channel: cmd.channel, resolve: (permissions) => res({ ok: true, value: { channel: cmd.channel, permissions } }) })
      })
    },
  } as unknown as AppEngine
  return { engine, queries }
}

const ev = (event: ServerEvent) => dispatch({ type: 'event', event })
const tick = () => new Promise((r) => setTimeout(r, 0))
const label = (items: MenuItem[], l: string) => items.find((i): i is Extract<MenuItem, { label: string }> => 'label' in i && i.label === l)

// Zed (session 1, you) and Alice (session 2) are both in the fake tree.
beforeEach(() => {
  // Keep the epoch moving: queries left unanswered by a previous test stay
  // pending in menus.ts under their (now old) epoch.
  appStore.set({ ...initialState, permEpoch: appStore.get().permEpoch + 100 })
  dispatch({ type: 'status', status: { phase: 'connected', session: 1 } as never })
  ev({ kind: 'sync', session: 1, welcomeText: '', rootPermissions: PERM_ALL, config: FAKE_CONFIG, channels: fakeChannels(), users: fakeUsers('Zed'), version: 1 })
})
afterEach(() => hideContextMenu())

describe('permissions after a flush', () => {
  it('an open context menu re-renders when the permissions it needs arrive', async () => {
    const { engine, queries } = stubEngine()
    const alice = appStore.get().users.get(2)!
    ev({ kind: 'permission', channel: ROOT_CHANNEL, permissions: 0, flush: true }) // bare flush: root unknown
    showContextMenu({ clientX: 1, clientY: 1 }, () => userMenu(engine, 2, { x: 1, y: 1 }))
    expect(label(contextMenuStore.get()!.items, 'Kick…')?.disabled).toBe(true)
    // The menu asked for root (root-only Kick/Ban) and Alice's channel.
    expect(queries.map((q) => q.channel).sort()).toEqual([...new Set([ROOT_CHANNEL, alice.channel])].sort())
    for (const q of queries) q.resolve(PERM_ALL | Perm.Cached)
    await tick()
    const items = contextMenuStore.get()!.items
    expect(label(items, 'Kick…')?.disabled).toBe(false)
    expect(label(items, 'Ban…')?.disabled).toBe(false)
    expect(label(items, 'Mute')?.disabled).toBe(false)
  })

  it('root-only bits come from root even when a channel mask says otherwise', () => {
    const { engine } = stubEngine()
    const alice = appStore.get().users.get(2)!
    dispatch({ type: 'permission', channel: alice.channel, permissions: PERM_DEFAULT }) // no Kick bit here
    const items = userMenu(engine, 2, { x: 0, y: 0 })
    expect(label(items, 'Kick…')?.disabled).toBe(false)
    expect(label(items, 'Register')?.disabled).toBe(alice.userId !== undefined)
  })

  it('refreshPermissions re-queries root and your own channel', () => {
    const { engine, queries } = stubEngine()
    ev({ kind: 'permission', channel: ROOT_CHANNEL, permissions: 0, flush: true })
    refreshPermissions(engine)
    const me = appStore.get().users.get(1)!
    expect(queries.map((q) => q.channel).sort()).toEqual([...new Set([ROOT_CHANNEL, me.channel])].sort())
  })

  it('a reply to a query sent before a flush is dropped and asked again', async () => {
    const { engine, queries } = stubEngine()
    ev({ kind: 'permission', channel: ROOT_CHANNEL, permissions: 0, flush: true })
    refreshPermissions(engine)
    const before = queries.find((q) => q.channel === ROOT_CHANNEL)!
    ev({ kind: 'permission', channel: 3, permissions: 0x3 | Perm.Cached, flush: true }) // another ACL change
    before.resolve(PERM_ALL | Perm.Cached) // computed under the old ACL
    await tick()
    expect(appStore.get().permissions.has(ROOT_CHANNEL)).toBe(false)
    const again = queries.filter((q) => q.channel === ROOT_CHANNEL)
    expect(again).toHaveLength(2)
    again[1]!.resolve(Perm.Kick | Perm.Cached)
    await tick()
    expect(appStore.get().permissions.get(ROOT_CHANNEL)).toBe(Perm.Kick)
  })
})

describe('suppress and recording items', () => {
  /** An engine that records what it is sent. */
  function recordingEngine() {
    const sent: ClientCommand[] = []
    const engine = {
      send(cmd: ClientCommand) {
        sent.push(cmd)
        // Permissions stay as the test set them.
        if (cmd.type === 'permissionQuery') return Promise.resolve({ ok: false, error: { code: 'disconnected', message: '' } })
        return Promise.resolve({ ok: true, value: undefined })
      },
    } as unknown as AppEngine
    return { engine, sent }
  }

  it('Suppress needs MuteDeafen in the user’s channel and sends suppress for that session', () => {
    const { engine, sent } = recordingEngine()
    const alice = appStore.get().users.get(2)!
    dispatch({ type: 'permission', channel: alice.channel, permissions: PERM_DEFAULT }) // no MuteDeafen there
    expect(label(userMenu(engine, 2, { x: 0, y: 0 }), 'Suppress')?.disabled).toBe(true)
    dispatch({ type: 'permission', channel: alice.channel, permissions: PERM_DEFAULT | Perm.MuteDeafen })
    const item = label(userMenu(engine, 2, { x: 0, y: 0 }), 'Suppress')!
    expect(item.disabled).toBe(false)
    item.onSelect()
    expect(sent.filter((c) => c.type === 'userState')).toEqual([{ type: 'userState', session: 2, suppress: true }])
  })

  it('a suppressed user offers Unsuppress; you see it on yourself only while suppressed', () => {
    const { engine, sent } = recordingEngine()
    ev({ kind: 'userState', user: { session: 2, suppress: true }, actor: 0, version: 2 })
    expect(label(userMenu(engine, 2, { x: 0, y: 0 }), 'Unsuppress')).toBeDefined()
    expect(label(userMenu(engine, 1, { x: 0, y: 0 }), 'Unsuppress')).toBeUndefined()
    expect(label(userMenu(engine, 1, { x: 0, y: 0 }), 'Suppress')).toBeUndefined()
    ev({ kind: 'userState', user: { session: 1, suppress: true }, actor: 0, version: 3 })
    label(userMenu(engine, 1, { x: 0, y: 0 }), 'Unsuppress')!.onSelect()
    expect(sent.filter((c) => c.type === 'userState')).toEqual([{ type: 'userState', suppress: false }])
  })

  it('offers recording only when the server allows it', async () => {
    const { engine, sent } = recordingEngine()
    expect(label(userMenu(engine, 1, { x: 0, y: 0 }), 'Start recording')).toBeUndefined()
    ev({ kind: 'config', config: { ...FAKE_CONFIG, allowRecording: true } })
    label(userMenu(engine, 1, { x: 0, y: 0 }), 'Start recording')!.onSelect()
    await tick()
    expect(sent.filter((c) => c.type === 'userState')).toEqual([{ type: 'userState', recording: true }])
    // Nobody else's menu has it.
    expect(label(userMenu(engine, 2, { x: 0, y: 0 }), 'Start recording')).toBeUndefined()
  })

  it('an open menu that grows (a config change adds an item) is rebuilt in place', () => {
    const { engine } = recordingEngine()
    showContextMenu({ clientX: 1, clientY: 1 }, () => userMenu(engine, 1, { x: 1, y: 1 }))
    const before = contextMenuStore.get()!
    ev({ kind: 'config', config: { ...FAKE_CONFIG, allowRecording: true } })
    const after = contextMenuStore.get()!
    expect(after.openId).toBe(before.openId)
    expect(after.items.length).toBe(before.items.length + 1)
  })
})

describe('screen share items', () => {
  const labels = (items: MenuItem[]) => items.flatMap((i) => ('label' in i ? [i.label] : []))
  beforeEach(() => {
    shareSupportStore.set({ encode: true, decode: true })
    setUi({ viewing: null, viewingKey: '', volume: null })
  })

  it('a sharer in your channel offers Watch screen and its audio volume; selecting them opens the viewer and the popover', () => {
    const { engine } = stubEngine()
    const watched: number[] = []
    ;(engine as unknown as { watch: (s: number) => Promise<unknown> }).watch = (s) => {
      watched.push(s)
      return new Promise(() => {})
    }
    const items = userMenu(engine, 2, { x: 3, y: 4 })
    expect(labels(items)).toContain('Watch screen')
    label(items, 'Watch screen')!.onSelect()
    expect(uiStore.get().viewing).toBe(2)
    expect(watched).toEqual([2])
    expect(labels(userMenu(engine, 2, { x: 0, y: 0 }))).toContain('Stop watching')
    label(items, 'Screen audio volume…')!.onSelect()
    expect(uiStore.get().volume).toEqual({ session: 2, x: 3, y: 4, share: true })
  })

  it('nothing for a share you cannot watch: another channel, no decoder, or no share', () => {
    const { engine } = stubEngine()
    expect(labels(userMenu(engine, 4, { x: 0, y: 0 }))).not.toContain('Watch screen') // Carol, Gaming
    expect(labels(userMenu(engine, 3, { x: 0, y: 0 }))).not.toContain('Watch screen') // Bob, not sharing
    shareSupportStore.set({ encode: true, decode: false })
    expect(labels(userMenu(engine, 2, { x: 0, y: 0 }))).not.toContain('Watch screen')
  })

  it('a share without audio has no audio volume item', () => {
    const { engine } = stubEngine()
    ev({ kind: 'userState', user: { session: 2, screenShare: { ...appStore.get().users.get(2)!.screenShare!, audioChannels: 0, hasAudio: false } }, actor: 2, version: 2 })
    const items = labels(userMenu(engine, 2, { x: 0, y: 0 }))
    expect(items).toContain('Watch screen')
    expect(items).not.toContain('Screen audio volume…')
  })

  it('your own menu offers Stop sharing screen while you share', () => {
    const { engine } = stubEngine()
    expect(labels(userMenu(engine, 1, { x: 0, y: 0 }))).not.toContain('Stop sharing screen')
    localShareStore.set({ phase: 'starting' })
    expect(labels(userMenu(engine, 1, { x: 0, y: 0 }))).toContain('Stop sharing screen')
    localShareStore.set({ phase: 'idle' })
  })
})
