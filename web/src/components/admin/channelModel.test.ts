import { describe, expect, it } from 'vitest'
import type { Channel, ChannelId, SessionId, User } from '../../contracts/domain'
import {
  canDrop,
  canMove,
  dropPlace,
  dropUpdates,
  moveTargets,
  formFromChannel,
  isChannelFormDirty,
  linkChanges,
  moveUpdates,
  newChannelForm,
  peopleIn,
  subtree,
  treeRows,
  validateChannelForm,
} from './channelModel'

const ch = (id: number, parent: number | null, name: string, position = 0, extra: Partial<Channel> = {}): Channel => ({
  id,
  parent,
  name,
  position,
  temporary: false,
  maxUsers: 0,
  links: [],
  canEnter: true,
  enterRestricted: false,
  ...extra,
})

const channels = new Map<ChannelId, Channel>(
  [ch(0, null, 'Root'), ch(1, 0, 'Lobby', 0), ch(2, 0, 'Gaming', 1), ch(3, 2, 'Squad A', 0), ch(4, 2, 'Squad B', 0), ch(5, 0, 'AFK', 1)].map((c) => [c.id, c]),
)
const user = (session: number, name: string, channel: number) => ({ session, name, channel }) as User
const users = new Map<SessionId, User>([user(1, 'mira', 3), user(2, 'alex', 3), user(3, 'ben', 5)].map((u) => [u.session, u]))

describe('channel properties form', () => {
  const base = formFromChannel(ch(3, 2, 'Squad A', 0, { maxUsers: 5, links: [4] }), 'Ranked night', true)

  it('starts clean, and reverting by hand is clean again', () => {
    expect(isChannelFormDirty(base, base)).toBe(false)
    expect(isChannelFormDirty(base, { ...base, name: 'Squad A ' })).toBe(false)
    expect(isChannelFormDirty(base, { ...base, maxUsers: '05' })).toBe(false)
  })

  it('every field Apply sends makes it dirty', () => {
    expect(isChannelFormDirty(base, { ...base, name: 'Squad C' })).toBe(true)
    expect(isChannelFormDirty(base, { ...base, description: 'Casual' })).toBe(true)
    expect(isChannelFormDirty(base, { ...base, position: '3' })).toBe(true)
    expect(isChannelFormDirty(base, { ...base, maxUsers: '0' })).toBe(true)
    expect(isChannelFormDirty(base, { ...base, inheritAcls: false })).toBe(true)
    expect(isChannelFormDirty(base, { ...base, links: [] })).toBe(true)
    expect(isChannelFormDirty(base, { ...base, position: 'x' })).toBe(true)
  })

  it('validates name, position and max users', () => {
    expect(validateChannelForm(base)).toEqual({})
    expect(validateChannelForm({ ...base, position: '-3' })).toEqual({})
    const e = validateChannelForm({ ...base, name: ' ', position: '1.5', maxUsers: '-1' })
    expect(Object.keys(e).sort()).toEqual(['maxUsers', 'name', 'position'])
  })

  it('a new channel goes last among its siblings and inherits', () => {
    const f = newChannelForm(channels, 0)
    expect(f).toMatchObject({ name: '', position: '2', maxUsers: '0', temporary: false, inheritAcls: true, links: [] })
    expect(newChannelForm(channels, 3).position).toBe('0')
  })

  it('link changes are the difference of the two sets', () => {
    expect(linkChanges([4], [5])).toEqual({ add: [5], remove: [4] })
    expect(linkChanges([4], [4])).toEqual({ add: [], remove: [] })
  })
})

describe('channel tree', () => {
  it('lists depth first by position then name, hiding collapsed children', () => {
    const rows = treeRows(channels, users, new Set())
    expect(rows.map((r) => `${'.'.repeat(r.depth)}${r.channel.name}`)).toEqual(['Root', '.Lobby', '.AFK', '.Gaming', '..Squad A', '..Squad B'])
    expect(rows.find((r) => r.channel.id === 3)?.count).toBe(2)
    expect(rows.find((r) => r.channel.id === 2)?.hasChildren).toBe(true)
    expect(treeRows(channels, users, new Set([2])).map((r) => r.channel.name)).toEqual(['Root', 'Lobby', 'AFK', 'Gaming'])
  })

  it('moving renumbers the siblings so ties stop deciding', () => {
    // AFK and Gaming share position 1 (AFK first by name). Moving Gaming up
    // puts it at 1, where it already is, and AFK after it.
    expect(moveUpdates(channels, 2, -1)).toEqual([{ channel: 5, position: 2 }])
    expect(moveUpdates(channels, 1, 1)).toEqual([
      { channel: 5, position: 0 },
      { channel: 1, position: 1 },
      { channel: 2, position: 2 },
    ])
    expect(moveUpdates(channels, 1, -1)).toEqual([])
    expect(moveUpdates(channels, 0, 1)).toEqual([])
  })

  it('knows when a channel can move', () => {
    expect(canMove(channels, 0)).toEqual({ up: false, down: false })
    expect(canMove(channels, 1)).toEqual({ up: false, down: true })
    expect(canMove(channels, 2)).toEqual({ up: true, down: false })
  })

  it('a subtree is the channel and everything under it', () => {
    expect([...subtree(channels, 2)].sort()).toEqual([2, 3, 4])
    expect(subtree(channels, 1).size).toBe(1)
  })

  it('names who is in a channel', () => {
    expect(peopleIn(users, 3)).toBe('2 — alex, mira')
    expect(peopleIn(users, 1)).toBe('Nobody')
  })

  it('drops a channel onto another to nest it, last among its children', () => {
    expect(dropUpdates(channels, 5, 1, 'into')).toEqual([{ channel: 5, parent: 1, position: 0 }])
    expect(dropUpdates(channels, 1, 2, 'into')).toEqual([{ channel: 1, parent: 2, position: 2 }, { channel: 4, position: 1 }])
  })

  it('drops a channel between rows to reorder, renumbering its new siblings', () => {
    // Root's children are Lobby, AFK, Gaming; Squad B lands before Lobby.
    expect(dropUpdates(channels, 4, 1, 'before')).toEqual([
      { channel: 4, parent: 0, position: 0 },
      { channel: 1, position: 1 },
      { channel: 5, position: 2 },
      { channel: 2, position: 3 },
    ])
    expect(dropUpdates(channels, 1, 2, 'after')).toEqual([
      { channel: 1, position: 2 },
      { channel: 5, position: 0 },
    ])
  })

  it('never drops root, onto itself, beside root or into its own subtree', () => {
    expect(canDrop(channels, 0, 1, 'into')).toBe(false)
    expect(canDrop(channels, 1, 1, 'into')).toBe(false)
    expect(canDrop(channels, 1, 0, 'before')).toBe(false)
    expect(canDrop(channels, 2, 3, 'into')).toBe(false)
    expect(canDrop(channels, 2, 3, 'after')).toBe(false)
    expect(canDrop(channels, 3, 1, 'into')).toBe(true)
    expect(canDrop(channels, 1, 0, 'into')).toBe(true) // onto root: last among root's children
  })

  it('the middle of a row nests, its edges reorder', () => {
    expect([dropPlace(2, 22), dropPlace(11, 22), dropPlace(20, 22)]).toEqual(['before', 'into', 'after'])
  })

  it('offers every channel outside the subtree but the current parent to move into', () => {
    expect(moveTargets(channels, 4).map((c) => c.id)).toEqual([0, 1, 5, 3])
    expect(moveTargets(channels, 2).map((c) => c.id)).toEqual([1, 5])
    expect(moveTargets(channels, 0)).toEqual([])
  })
})
