// The conversation window's pure helpers: the Whisper menu's targets, the
// chat's day headings and the member status line.
import { describe, expect, it } from 'vitest'
import type { User } from '../contracts/domain'
import type { VoiceTargetBinding } from '../settings/store'
import { dayLabels } from './ChatPanel'
import { targetKind, whisperBinding } from './CommandBar'
import { memberStatus } from './MemberList'

const binding = (id: number, targets: VoiceTargetBinding['targets'], key = ''): VoiceTargetBinding => ({ id, label: `t${id}`, key, targets })

describe('Whisper menu', () => {
  it('names what a target reaches', () => {
    expect(targetKind(binding(1, [{ fingerprints: ['a'] }]))).toBe('people')
    expect(targetKind(binding(2, [{ channel: 3, children: true }]))).toBe('shout')
    expect(targetKind(binding(3, [{ currentChannel: true }]))).toBe('shout')
    expect(targetKind(binding(4, [{ fingerprints: ['a'] }, { channel: 1 }]))).toBe('people + shout')
  })

  it('reuses the target that whispers to exactly that user', () => {
    const list = [binding(1, [{ channel: 1 }]), binding(2, [{ fingerprints: ['x'] }], 'F2')]
    expect(whisperBinding(list, 'x', 'mira')).toEqual({ bindings: list, id: 2 })
  })

  it('otherwise adds one on the first free id, named after them, with no key', () => {
    const list = [binding(1, [{ channel: 1 }]), binding(3, [{ fingerprints: ['x', 'y'] }])]
    const r = whisperBinding(list, 'x', 'mira')
    expect(r?.id).toBe(2)
    expect(r?.bindings).toHaveLength(3)
    expect(r?.bindings[2]).toEqual({ id: 2, label: 'mira', key: '', targets: [{ fingerprints: ['x'] }] })
  })

  it('gives up when all 30 ids are taken', () => {
    const full = Array.from({ length: 30 }, (_, i) => binding(i + 1, [{ channel: 1 }]))
    expect(whisperBinding(full, 'x', 'mira')).toBeNull()
  })
})

describe('chat day headings', () => {
  it('heads the first line of each day: Today, Yesterday, then a date', () => {
    const now = new Date(2026, 9, 24, 21, 0).getTime()
    const at = (d: number, h: number) => ({ at: new Date(2026, 9, d, h, 0).getTime() })
    const labels = dayLabels([at(20, 9), at(20, 10), at(23, 22), at(24, 8), at(24, 9)], now)
    // An older day is written in the user's own locale (October 20, 20 de
    // outubro, …), so compare with the same call rather than English text.
    const long = { weekday: 'long', month: 'long', day: 'numeric' } as const
    expect(labels[0]).toBe(new Date(2026, 9, 20, 9, 0).toLocaleDateString([], long))
    expect(labels[0]).toMatch(/20/)
    expect(labels.slice(1)).toEqual([null, 'Yesterday', 'Today', null])
  })
})

describe('member status line', () => {
  const u = (over: Partial<User> = {}) => ({ selfMute: false, selfDeaf: false, mute: false, deaf: false, suppress: false, ...over }) as User
  it('says the silenced state first, then speaking, sharing included', () => {
    expect(memberStatus(u({ deaf: true, mute: true }), true, false)).toBe('Deafened by the server')
    // Self-deafen and self-mute are independent: both show.
    expect(memberStatus(u({ selfDeaf: true, selfMute: true }), false, false)).toBe('Muted · deafened')
    expect(memberStatus(u({ selfDeaf: true }), false, false)).toBe('Deafened')
    expect(memberStatus(u({ selfDeaf: true }), true, false)).toBe('Speaking · deafened')
    expect(memberStatus(u({ mute: true }), false, false)).toBe('Muted by the server')
    expect(memberStatus(u(), true, false)).toBe('Speaking')
    expect(memberStatus(u({ screenShare: { shareId: 1 } as User['screenShare'] }), true, false)).toBe('Speaking · sharing screen')
    expect(memberStatus(u(), false, true)).toBe('Listening in')
    expect(memberStatus(u(), false, false)).toBe('Not speaking')
  })
})
