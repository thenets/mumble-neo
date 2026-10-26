// Administration > Channels as pure data: the properties form of a channel
// (or of one not created yet), its validation and dirty state, the tree's
// rows and the Move up / Move down position updates. Tested in
// channelModel.test.ts.

import { ROOT_CHANNEL, type Channel, type ChannelId, type SessionId, type User } from '../../contracts/domain'
import { linkDiff } from '../dialogs/ChannelLinkDialog'

export interface ChannelForm {
  name: string
  description: string
  position: string
  maxUsers: string
  /** Only chosen when creating; a channel's temporariness is fixed once it exists. */
  temporary: boolean
  /** Inherit the parent's ACL entries (the channel's AclSet inheritAcls). */
  inheritAcls: boolean
  links: ChannelId[]
}

export type ChannelFormErrors = Partial<Record<'name' | 'position' | 'maxUsers', string>>

/** The form for an existing channel, from what the app knows of it. */
export function formFromChannel(ch: Channel, description: string, inheritAcls: boolean): ChannelForm {
  return {
    name: ch.name,
    description,
    position: String(ch.position),
    maxUsers: String(ch.maxUsers),
    temporary: ch.temporary,
    inheritAcls,
    links: [...ch.links].sort((a, b) => a - b),
  }
}

/** The form for a new channel, last among its siblings. */
export function newChannelForm(channels: ReadonlyMap<ChannelId, Channel>, parent: ChannelId): ChannelForm {
  const last = siblings(channels, parent).reduce((m, c) => Math.max(m, c.position + 1), 0)
  return { name: '', description: '', position: String(last), maxUsers: '0', temporary: false, inheritAcls: true, links: [] }
}

const MAX_NAME = 128

export function validateChannelForm(f: ChannelForm): ChannelFormErrors {
  const e: ChannelFormErrors = {}
  const name = f.name.trim()
  if (!name) e.name = 'A channel needs a name.'
  else if (name.length > MAX_NAME) e.name = `At most ${MAX_NAME} characters.`
  if (!/^-?\d+$/.test(f.position.trim())) e.position = 'A whole number.'
  if (!/^\d+$/.test(f.maxUsers.trim())) e.maxUsers = 'A whole number, 0 or more.'
  return e
}

/** Whether the form differs from `base` in anything Apply sends. */
export function isChannelFormDirty(base: ChannelForm, f: ChannelForm): boolean {
  return (
    base.name !== f.name.trim() ||
    base.description.trim() !== f.description.trim() ||
    Number(base.position) !== Number(f.position.trim()) ||
    Number(base.maxUsers) !== Number(f.maxUsers.trim()) ||
    base.temporary !== f.temporary ||
    base.inheritAcls !== f.inheritAcls ||
    linkChanges(base.links, f.links).add.length + linkChanges(base.links, f.links).remove.length > 0
  )
}

/** linksAdd / linksRemove from the links the channel has to the ones the form wants. */
export function linkChanges(current: readonly ChannelId[], wanted: readonly ChannelId[]): { add: ChannelId[]; remove: ChannelId[] } {
  return linkDiff(current, new Set(wanted))
}

/** A channel's children in tree order (position, then name). */
export function siblings(channels: ReadonlyMap<ChannelId, Channel>, parent: ChannelId | null): Channel[] {
  return [...channels.values()].filter((c) => c.parent === parent).sort((a, b) => a.position - b.position || a.name.localeCompare(b.name))
}

/**
 * Move a channel one place up (-1) or down (+1) among its siblings: the
 * position updates that do it, renumbering the siblings 0, 1, 2, … so ties
 * stop deciding the order. Empty when it cannot move (root, already first
 * or last).
 */
export function moveUpdates(channels: ReadonlyMap<ChannelId, Channel>, id: ChannelId, dir: -1 | 1): { channel: ChannelId; position: number }[] {
  const ch = channels.get(id)
  if (!ch || ch.parent === null) return []
  const order = siblings(channels, ch.parent)
  const i = order.findIndex((c) => c.id === id)
  const j = i + dir
  if (i < 0 || j < 0 || j >= order.length) return []
  ;[order[i], order[j]] = [order[j]!, order[i]!]
  return order.flatMap((c, pos) => (c.position === pos ? [] : [{ channel: c.id, position: pos }]))
}

/** Whether a channel can move up / down among its siblings. */
export function canMove(channels: ReadonlyMap<ChannelId, Channel>, id: ChannelId): { up: boolean; down: boolean } {
  const ch = channels.get(id)
  if (!ch || ch.parent === null) return { up: false, down: false }
  const order = siblings(channels, ch.parent)
  const i = order.findIndex((c) => c.id === id)
  return { up: i > 0, down: i >= 0 && i < order.length - 1 }
}

/** A channel and everything under it. */
export function subtree(channels: ReadonlyMap<ChannelId, Channel>, id: ChannelId): Set<ChannelId> {
  const out = new Set<ChannelId>([id])
  let grew = true
  while (grew) {
    grew = false
    for (const c of channels.values()) {
      if (c.parent !== null && out.has(c.parent) && !out.has(c.id)) {
        out.add(c.id)
        grew = true
      }
    }
  }
  return out
}

export interface TreeRow {
  channel: Channel
  depth: number
  hasChildren: boolean
  /** People in this channel right now. */
  count: number
}

/** The tree's visible rows: depth first, collapsed channels hide their children. */
export function treeRows(channels: ReadonlyMap<ChannelId, Channel>, users: ReadonlyMap<SessionId, User>, collapsed: ReadonlySet<ChannelId>): TreeRow[] {
  const counts = new Map<ChannelId, number>()
  for (const u of users.values()) counts.set(u.channel, (counts.get(u.channel) ?? 0) + 1)
  const out: TreeRow[] = []
  const walk = (parent: ChannelId | null, depth: number) => {
    for (const c of siblings(channels, parent)) {
      const kids = siblings(channels, c.id).length > 0
      out.push({ channel: c, depth, hasChildren: kids, count: counts.get(c.id) ?? 0 })
      if (kids && !collapsed.has(c.id)) walk(c.id, depth + 1)
    }
  }
  walk(null, 0)
  return out
}

/** "3 — alex, mira, sam" or "Nobody". */
export function peopleIn(users: ReadonlyMap<SessionId, User>, channel: ChannelId): string {
  const names = [...users.values()].filter((u) => u.channel === channel).map((u) => u.name).sort((a, b) => a.localeCompare(b))
  return names.length ? `${names.length} — ${names.join(', ')}` : 'Nobody'
}

export function channelLabel(c: Channel | undefined): string {
  if (!c) return 'the channel'
  return c.name || (c.id === ROOT_CHANNEL ? 'Root' : `#${c.id}`)
}

/** Where a dragged channel lands relative to the row it is dropped on. */
export type DropPlace = 'before' | 'after' | 'into'

/** The drop place for a pointer `y` px into a row `height` px tall: the top and bottom quarters reorder, the middle nests. */
export function dropPlace(y: number, height: number): DropPlace {
  if (y < height / 4) return 'before'
  if (y > (height * 3) / 4) return 'after'
  return 'into'
}

/** Whether `id` may be dropped `place` the channel `target` (never root, never into its own subtree, never a no-op). */
export function canDrop(channels: ReadonlyMap<ChannelId, Channel>, id: ChannelId, target: ChannelId, place: DropPlace): boolean {
  return dropUpdates(channels, id, target, place).length > 0
}

/**
 * The ChannelUpdates for dropping `id` `place` the channel `target`: the moved
 * channel first (its new parent when that changes, and its position), then
 * its new siblings renumbered 0, 1, 2, … Empty when it cannot move there or
 * nothing would change.
 */
export function dropUpdates(
  channels: ReadonlyMap<ChannelId, Channel>,
  id: ChannelId,
  target: ChannelId,
  place: DropPlace,
): { channel: ChannelId; parent?: ChannelId; position: number }[] {
  const ch = channels.get(id)
  const t = channels.get(target)
  if (!ch || !t || ch.parent === null || id === target) return []
  const parent = place === 'into' ? t.id : t.parent
  if (parent === null || subtree(channels, id).has(parent)) return []
  const order = siblings(channels, parent).filter((c) => c.id !== id)
  const at = place === 'into' ? order.length : order.findIndex((c) => c.id === t.id) + (place === 'after' ? 1 : 0)
  order.splice(at, 0, ch)
  const out: { channel: ChannelId; parent?: ChannelId; position: number }[] = []
  order.forEach((c, pos) => {
    if (c.id === id) {
      if (parent !== ch.parent || ch.position !== pos) out.unshift({ channel: id, ...(parent !== ch.parent ? { parent } : {}), position: pos })
    } else if (c.position !== pos) out.push({ channel: c.id, position: pos })
  })
  return out
}

/** The channels `id` can be moved into (the keyboard's "Move into…"), in tree order: all outside its subtree but its current parent. */
export function moveTargets(channels: ReadonlyMap<ChannelId, Channel>, id: ChannelId): Channel[] {
  const ch = channels.get(id)
  if (!ch || ch.parent === null) return []
  const inside = subtree(channels, id)
  const out: Channel[] = []
  const walk = (parent: ChannelId | null) => {
    for (const c of siblings(channels, parent)) {
      if (inside.has(c.id)) continue
      if (c.id !== ch.parent) out.push(c)
      walk(c.id)
    }
  }
  walk(null)
  return out
}
