// The channel tree index. Every walk is guarded against cycles and dangling
// parents: the server never sends a cycle on purpose, but a reordered delta
// or a bug must degrade the rail, not hang the tab.

import { ROOT_CHANNEL, type Channel, type ChannelId, type User } from '../contracts/domain'

export interface TreeNode {
  channel: Channel
  children: TreeNode[]
  /** Users in this channel, sorted by name. */
  users: User[]
  /** Users listening to this channel (not in it). */
  listeners: User[]
  depth: number
}

export interface Tree {
  /** The root channel, or null before sync. */
  root: TreeNode | null
  /** Channels whose parent is missing or that sit in a cycle, each with its subtree. */
  orphans: TreeNode[]
}

export function compareChannels(a: Channel, b: Channel): number {
  return a.position - b.position || a.name.localeCompare(b.name) || a.id - b.id
}

export function compareUsers(a: User, b: User): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.session - b.session
}

/**
 * The member list's order: everyone by name, then yourself last (the design
 * lists "alex (you)" at the foot of the list).
 */
export function compareMembers(self: number | null): (a: User, b: User) => number {
  return (a, b) => Number(a.session === self) - Number(b.session === self) || compareUsers(a, b)
}

/** Children of every channel, sorted for display. */
export function childIndex(channels: ReadonlyMap<ChannelId, Channel>): Map<ChannelId, Channel[]> {
  const byParent = new Map<ChannelId, Channel[]>()
  for (const ch of channels.values()) {
    if (ch.parent === null || ch.parent === ch.id) continue
    const list = byParent.get(ch.parent)
    if (list) list.push(ch)
    else byParent.set(ch.parent, [ch])
  }
  for (const list of byParent.values()) list.sort(compareChannels)
  return byParent
}

/** Users grouped by channel, each list sorted by name. Users in unknown channels go to the root. */
export function usersByChannel(
  users: ReadonlyMap<number, User>,
  channels: ReadonlyMap<ChannelId, Channel>,
): Map<ChannelId, User[]> {
  const out = new Map<ChannelId, User[]>()
  for (const u of users.values()) {
    const ch = channels.has(u.channel) ? u.channel : ROOT_CHANNEL
    const list = out.get(ch)
    if (list) list.push(u)
    else out.set(ch, [u])
  }
  for (const list of out.values()) list.sort(compareUsers)
  return out
}

function listenersByChannel(users: ReadonlyMap<number, User>): Map<ChannelId, User[]> {
  const out = new Map<ChannelId, User[]>()
  for (const u of users.values()) {
    for (const ch of u.listening) {
      if (ch === u.channel) continue
      const list = out.get(ch)
      if (list) list.push(u)
      else out.set(ch, [u])
    }
  }
  for (const list of out.values()) list.sort(compareUsers)
  return out
}

export function buildTree(channels: ReadonlyMap<ChannelId, Channel>, users: ReadonlyMap<number, User>): Tree {
  const kids = childIndex(channels)
  const members = usersByChannel(users, channels)
  const listening = listenersByChannel(users)
  const seen = new Set<ChannelId>()

  const build = (ch: Channel, depth: number): TreeNode => {
    seen.add(ch.id)
    const children: TreeNode[] = []
    for (const child of kids.get(ch.id) ?? []) {
      if (!seen.has(child.id)) children.push(build(child, depth + 1))
    }
    return { channel: ch, children, users: members.get(ch.id) ?? [], listeners: listening.get(ch.id) ?? [], depth }
  }

  const rootChannel = channels.get(ROOT_CHANNEL) ?? [...channels.values()].find((c) => c.parent === null)
  const root = rootChannel ? build(rootChannel, 0) : null

  // Anything not reached from the root: a missing parent, or a cycle. Start
  // each orphan subtree at a channel whose parent is absent when there is
  // one, otherwise anywhere in the cycle.
  const orphans: TreeNode[] = []
  const rest = [...channels.values()].filter((c) => !seen.has(c.id)).sort(compareChannels)
  for (const ch of rest) if (!seen.has(ch.id) && (ch.parent === null || !channels.has(ch.parent))) orphans.push(build(ch, 0))
  for (const ch of rest) if (!seen.has(ch.id)) orphans.push(build(ch, 0))
  return { root, orphans }
}

/** Ancestors of a channel, nearest first (the channel itself excluded). */
export function ancestors(channels: ReadonlyMap<ChannelId, Channel>, id: ChannelId): ChannelId[] {
  const out: ChannelId[] = []
  const seen = new Set<ChannelId>([id])
  for (let c = channels.get(id); c && c.parent !== null; c = channels.get(c.parent)) {
    if (seen.has(c.parent)) break
    seen.add(c.parent)
    out.push(c.parent)
  }
  return out
}

/** Whether `id` is `ancestor` or below it. */
export function isWithin(channels: ReadonlyMap<ChannelId, Channel>, id: ChannelId, ancestor: ChannelId): boolean {
  return id === ancestor || ancestors(channels, id).includes(ancestor)
}

/** The channel and everything below it. */
export function subtree(channels: ReadonlyMap<ChannelId, Channel>, id: ChannelId): ChannelId[] {
  const kids = childIndex(channels)
  const out: ChannelId[] = []
  const seen = new Set<ChannelId>()
  const stack = [id]
  while (stack.length) {
    const c = stack.pop()!
    if (seen.has(c) || !channels.has(c)) continue
    seen.add(c)
    out.push(c)
    for (const k of kids.get(c) ?? []) stack.push(k.id)
  }
  return out
}

/** "Root / Gaming / AFK". */
export function channelPath(channels: ReadonlyMap<ChannelId, Channel>, id: ChannelId): string {
  const ids = [id, ...ancestors(channels, id)].reverse()
  return ids.map((c) => channels.get(c)?.name ?? `#${c}`).join(' / ')
}

/** Whether moving `channel` under `parent` is structurally possible. */
export function canReparent(channels: ReadonlyMap<ChannelId, Channel>, channel: ChannelId, parent: ChannelId): boolean {
  const ch = channels.get(channel)
  if (!ch || ch.parent === null || !channels.has(parent)) return false
  if (ch.parent === parent) return false
  return !isWithin(channels, parent, channel)
}
