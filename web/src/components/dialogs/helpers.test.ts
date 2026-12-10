// Smaller pure helpers: voice targets, links, crop, menu clamping, error text.

import { describe, expect, it } from 'vitest'
import { Perm } from '../../contracts/domain'
import { clampMenu } from '../ContextMenu'
import { clampCrop, cropRect } from './avatarImage'
import { linkDiff } from './ChannelLinkDialog'
import { describeError } from './resultText'
import { cleanBindings, cleanEntry, isPeople, keyConflict, keyFromEvent, nextFreeTargetId, splitEntries } from './voiceTargets'

describe('voice targets (settings model)', () => {
  it('keys are bare KeyboardEvent codes', () => {
    expect(keyFromEvent({ code: 'ShiftLeft' })).toBeNull()
    expect(keyFromEvent({ code: '' })).toBeNull()
    expect(keyFromEvent({ code: 'KeyW' })).toBe('KeyW')
    expect(keyFromEvent({ code: 'F13' })).toBe('F13')
    expect(keyConflict([{ id: 1, key: 'F1' }, { id: 2, key: 'F2' }], 3, 'F2')).toBe(2)
    expect(keyConflict([{ id: 1, key: 'F1' }], 1, 'F1')).toBeUndefined()
    expect(keyConflict([{ id: 1, key: '' }], 2, '')).toBeUndefined()
  })

  it('ids', () => {
    expect(nextFreeTargetId([])).toBe(1)
    expect(nextFreeTargetId([{ id: 1 }, { id: 3 }])).toBe(2)
    expect(nextFreeTargetId(Array.from({ length: 30 }, (_, i) => ({ id: i + 1 })))).toBeNull()
  })

  it('cleans entries', () => {
    expect(cleanEntry({ fingerprints: [] })).toBeNull()
    expect(cleanEntry({ fingerprints: ['ab', 'ab', 'cd'] })).toEqual({ fingerprints: ['ab', 'cd'] })
    expect(cleanEntry({ channel: 0, group: ' ', links: false, children: true })).toEqual({ channel: 0, children: true })
    expect(cleanEntry({ currentChannel: true, channel: 3, group: ' admin ' })).toEqual({ currentChannel: true, group: 'admin' })
  })

  it('splits mixed entries into people and channel cards', () => {
    const split = splitEntries([{ fingerprints: ['ab'], channel: 2, links: true }, { currentChannel: true }])
    expect(split).toEqual([{ fingerprints: ['ab'] }, { channel: 2, links: true }, { currentChannel: true }])
    expect(split.map(isPeople)).toEqual([true, false, false])
  })

  it('cleanBindings sorts, labels and drops empty entries', () => {
    expect(
      cleanBindings([
        { id: 4, label: ' ', key: '', targets: [{ fingerprints: [] }] },
        { id: 2, label: 'Team', key: 'KeyT', targets: [{ channel: 1 }] },
      ]),
    ).toEqual([
      { id: 2, label: 'Team', key: 'KeyT', targets: [{ channel: 1 }] },
      { id: 4, label: 'Target 4', key: '', targets: [] },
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
    expect(describeError({ code: 'registration-limit', message: 'the server already has its limit of 1000 registered users' }, 'Registering')).toBe(
      'Registering failed. The server has reached its limit of registered accounts. Ask an administrator. (the server already has its limit of 1000 registered users)',
    )
  })
})

