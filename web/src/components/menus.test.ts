import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ClientCommand } from '../contracts/commands'
import { FAKE_CONFIG, fakeChannels, fakeUsers } from '../contracts/fakeEngine'
import { Perm, PERM_ALL, PERM_DEFAULT, ROOT_CHANNEL, type ChannelId, type ServerEvent } from '../contracts/domain'
import type { AppEngine } from '../engineFactory'
import { appStore, dispatch } from '../state/app'
import { contextMenuStore, hideContextMenu, showContextMenu, type MenuItem } from '../state/contextMenu'
import { initialState } from '../state/reducer'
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
