// Smaller pure helpers: voice targets, links, crop, menu clamping, error text,
// and the dialogs' server-state reducer.

import { describe, expect, it } from 'vitest'
import { fakeChannels, fakeUsers, FAKE_CONFIG } from '../../contracts/fakeEngine'
import { Perm, PERM_ALL } from '../../contracts/domain'
import { clampMenu } from '../ContextMenu'
import { clampCrop, cropRect } from './AvatarUploaderDialog'
import { linkDiff } from './ChannelLinkDialog'
import { describeError } from './resultText'
import { reduceServerState, type ServerState } from './serverState'
import { bindingConflict, bindingFromEvent, cleanEntry, formatBinding, nextFreeTargetId, targetCommands } from './voiceTargets'

const key = (code: string, m: Partial<Record<'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey', boolean>> = {}) => ({
  code,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...m,
})

describe('voice targets', () => {
  it('bindings', () => {
    expect(bindingFromEvent(key('ShiftLeft', { shiftKey: true }))).toBeNull()
    expect(bindingFromEvent(key('KeyW', { ctrlKey: true, shiftKey: true }))).toBe('Ctrl+Shift+KeyW')
    expect(bindingFromEvent(key('F13'))).toBe('F13')
    expect(formatBinding('Ctrl+Shift+KeyW')).toBe('Ctrl+Shift+W')
    expect(formatBinding('Digit1')).toBe('1')
    expect(formatBinding('Numpad3')).toBe('Numpad 3')
    expect(bindingConflict({ 1: 'F1', 2: 'F2' }, 3, 'F2')).toBe(2)
    expect(bindingConflict({ 1: 'F1' }, 1, 'F1')).toBeUndefined()
  })

  it('ids', () => {
    expect(nextFreeTargetId([])).toBe(1)
    expect(nextFreeTargetId([{ id: 1, name: '', entries: [] }, { id: 3, name: '', entries: [] }])).toBe(2)
    expect(nextFreeTargetId(Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: '', entries: [] })))).toBeNull()
  })

  it('cleans entries', () => {
    expect(cleanEntry({ sessions: [] })).toBeNull()
    expect(cleanEntry({ sessions: [2, 2, 3] })).toEqual({ sessions: [2, 3] })
    expect(cleanEntry({ channel: 0, group: ' ', links: false, children: true })).toEqual({ channel: 0, children: true })
  })

  it('commands only for changed and removed targets', () => {
    const prev = [
      { id: 1, name: 'a', entries: [{ sessions: [2] }] },
      { id: 2, name: 'b', entries: [{ channel: 1 }] },
      { id: 3, name: 'c', entries: [{ channel: 2 }] },
    ]
    const next = [
      { id: 1, name: 'renamed', entries: [{ sessions: [2] }] }, // name only: no command
      { id: 2, name: 'b', entries: [{ channel: 1, links: true }] },
      { id: 4, name: 'd', entries: [{ sessions: [] }] },
    ]
    expect(targetCommands(prev, next)).toEqual([
      { type: 'voiceTarget', id: 2, targets: [{ channel: 1, links: true }] },
      { type: 'voiceTarget', id: 3, targets: [] },
      { type: 'voiceTarget', id: 4, targets: [] },
    ])
  })
})

describe('links', () => {
  it('diff', () => {
    expect(linkDiff([1, 2], new Set([2, 3]))).toEqual({ add: [3], remove: [1] })
    expect(linkDiff([], new Set())).toEqual({ add: [], remove: [] })
  })
})

describe('avatar crop', () => {
  it('clamps zoom and centre to keep the square inside', () => {
    expect(clampCrop({ zoom: 0.5, cx: 0, cy: 0 }, 400, 200)).toEqual({ zoom: 1, cx: 100, cy: 100 })
    expect(clampCrop({ zoom: 9, cx: 1000, cy: 1000 }, 400, 200)).toEqual({ zoom: 4, cx: 375, cy: 175 })
    expect(cropRect({ zoom: 2, cx: 200, cy: 100 }, 400, 200)).toEqual({ sx: 150, sy: 50, side: 100 })
  })
})

describe('context menu clamp', () => {
  it('flips and clamps into the viewport', () => {
    expect(clampMenu(10, 10, 200, 100, 800, 600)).toEqual({ left: 10, top: 10 })
    expect(clampMenu(750, 580, 200, 100, 800, 600)).toEqual({ left: 550, top: 480 })
    expect(clampMenu(100, 50, 400, 700, 320, 600)).toEqual({ left: 8, top: 8 })
  })
})

describe('error text', () => {
  it('names the missing permission and channel', () => {
    const t = describeError({ code: 'permission-denied', message: 'permission denied: Enter', permission: Perm.Enter, channel: 5 }, 'Joining', {
      channelName: (id) => (id === 5 ? 'Admins' : undefined),
    })
    expect(t).toBe('Joining failed. Permission denied: you need “Enter” in #Admins.')
    expect(describeError({ code: 'rate-limited', message: '' })).toBe('Slow down: too many requests.')
    expect(describeError({ code: 'conflict', message: 'already registered' })).toBe('That conflicts with the current state. (already registered)')
  })
})

describe('server state reducer', () => {
  const synced = (): ServerState =>
    reduceServerState(
      { session: null, config: null, welcomeText: '', channels: new Map(), users: new Map(), permissions: new Map() },
      { kind: 'sync', session: 1, welcomeText: 'hi', rootPermissions: PERM_ALL | Perm.Cached, config: FAKE_CONFIG, channels: fakeChannels(), users: fakeUsers('me'), version: 1 },
    )

  it('sync', () => {
    const s = synced()
    expect(s.session).toBe(1)
    expect(s.channels.size).toBe(6)
    expect(s.permissions.get(0)).toBe(PERM_ALL)
  })

  it('channel deltas mirror links', () => {
    let s = synced()
    s = reduceServerState(s, { kind: 'channelState', channel: { id: 1, linksAdd: [5] }, actor: 1, version: 2 })
    expect(s.channels.get(1)!.links).toEqual([5])
    expect(s.channels.get(5)!.links).toEqual([1])
    s = reduceServerState(s, { kind: 'channelRemoved', id: 5, actor: 1, version: 3 })
    expect(s.channels.get(1)!.links).toEqual([])
  })

  it('user deltas; empty hash clears', () => {
    let s = synced()
    s = reduceServerState(s, { kind: 'userState', user: { session: 1, avatarHash: new Uint8Array([1]) }, actor: 1, version: 2 })
    expect(s.users.get(1)!.avatarHash).toEqual(new Uint8Array([1]))
    s = reduceServerState(s, { kind: 'userState', user: { session: 1, avatarHash: new Uint8Array() }, actor: 1, version: 3 })
    expect(s.users.get(1)).not.toHaveProperty('avatarHash')
    s = reduceServerState(s, { kind: 'userRemoved', session: 2, reason: 'left', actor: 0, message: '', version: 4 })
    expect(s.users.has(2)).toBe(false)
  })

  it('permission flush drops cached masks', () => {
    let s = synced()
    s = reduceServerState(s, { kind: 'permission', channel: 3, permissions: 0xf0e, flush: false })
    expect(s.permissions.size).toBe(2)
    s = reduceServerState(s, { kind: 'permission', channel: 4, permissions: 0x2, flush: true })
    expect([...s.permissions]).toEqual([[4, 0x2]])
  })
})
