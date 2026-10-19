import { describe, expect, it } from 'vitest'
import { FAKE_CONFIG, fakeChannels, fakeUsers } from '../contracts/fakeEngine'
import { PERM_ALL } from '../contracts/domain'
import { resolveVoiceTargets } from './bind'
import { initialState, reduce } from './reducer'
import { hideContextMenu, contextMenuStore, showContextMenu } from './contextMenu'
import { closeDialog, dialogStore, openDialog } from './dialogs'
import { can } from './app'

const state = reduce(initialState, {
  type: 'event',
  event: { kind: 'sync', session: 1, welcomeText: '', rootPermissions: PERM_ALL, config: FAKE_CONFIG, channels: fakeChannels(), users: fakeUsers('Zed'), version: 1 },
})

describe('voice-target resolution', () => {
  it('maps fingerprints to current sessions and "current channel" to yours', () => {
    const alice = state.users.get(2)!.fingerprint!
    const cmds = resolveVoiceTargets(
      [
        { id: 1, label: 'Alice', key: 'KeyF', targets: [{ fingerprints: [alice, 'ff'.repeat(32)] }] },
        { id: 2, label: 'Shout', key: 'KeyG', targets: [{ currentChannel: true, children: true }] },
        { id: 3, label: 'Gone', key: '', targets: [{ channel: 999 }] },
      ],
      state,
    )
    expect(cmds).toEqual([
      { type: 'voiceTarget', id: 1, targets: [{ sessions: [2] }] },
      { type: 'voiceTarget', id: 2, targets: [{ channel: 1, children: true }] },
      { type: 'voiceTarget', id: 3, targets: [] },
    ])
  })
})

describe('ui stores', () => {
  it('showContextMenu trims stray separators and ignores empty menus', () => {
    const prevented: string[] = []
    showContextMenu({ clientX: 5, clientY: 6, preventDefault: () => prevented.push('x') }, [
      { separator: true },
      { label: 'A', onSelect: () => {} },
      { separator: true },
      { separator: true },
      { label: 'B', onSelect: () => {} },
      { separator: true },
    ])
    const m = contextMenuStore.get()!
    expect(prevented).toEqual(['x'])
    expect(m.x).toBe(5)
    expect(m.items.map((i) => ('separator' in i ? '-' : i.label))).toEqual(['A', '-', 'B'])
    hideContextMenu()
    showContextMenu({ clientX: 0, clientY: 0 }, [{ separator: true }])
    expect(contextMenuStore.get()).toBeNull()
  })

  it('openDialog replaces the open dialog; closeDialog clears it', () => {
    openDialog({ kind: 'acl', channelId: 2 })
    openDialog({ kind: 'kickBan', session: 3, ban: true })
    expect(dialogStore.get()).toEqual({ kind: 'kickBan', session: 3, ban: true })
    closeDialog()
    expect(dialogStore.get()).toBeNull()
  })

  it('permission checks use root for root-only bits and channel masks otherwise', () => {
    const s = reduce(state, { type: 'permission', channel: 2, permissions: 0x4 })
    expect(can(s, 2, 0x4)).toBe(true) // Enter, from the channel mask
    expect(can(s, 2, 0x1)).toBe(false) // Write, denied in the channel
    expect(can(s, 2, 0x10000)).toBe(true) // Kick: root-only, root has it
    expect(can(s, 3, 0x1)).toBe(true) // unknown channel: falls back to root
  })
})
