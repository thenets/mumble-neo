import { describe, expect, it } from 'vitest'
import { fakeChannels, fakeUsers } from '../contracts/fakeEngine'
import type { Channel, ChannelId, User } from '../contracts/domain'
import { ancestors, buildTree, canReparent, channelPath, compareMembers, isWithin, subtree, type TreeNode } from './tree'

const chans = (list: Channel[]) => new Map<ChannelId, Channel>(list.map((c) => [c.id, c]))
const users = (list: User[]) => new Map(list.map((u) => [u.session, u]))
const names = (nodes: TreeNode[]) => nodes.map((n) => n.channel.name)

describe('tree', () => {
  it('nests channels by position then name, with users under their channel', () => {
    const t = buildTree(chans(fakeChannels()), users(fakeUsers('Zed')))
    expect(t.root?.channel.name).toBe('Root')
    expect(names(t.root!.children)).toEqual(['Lobby', 'Gaming', 'Music', 'Admins'])
    expect(names(t.root!.children[1]!.children)).toEqual(['AFK'])
    expect(t.root!.children[0]!.users.map((u) => u.name)).toEqual(['Alice', 'Bob', 'Zed'])
    expect(t.root!.children[1]!.children[0]!.depth).toBe(2)
    expect(t.orphans).toEqual([])
  })

  it('lists listeners under the channel they listen to, not the one they are in', () => {
    const us = fakeUsers('Zed')
    us[0] = { ...us[0]!, listening: [4, 1] } // 1 is their own channel: ignored
    const t = buildTree(chans(fakeChannels()), users(us))
    const music = t.root!.children.find((n) => n.channel.name === 'Music')!
    expect(music.listeners.map((u) => u.name)).toEqual(['Zed'])
    expect(t.root!.children[0]!.listeners).toEqual([])
  })

  it('puts users of an unknown channel at the root', () => {
    const t = buildTree(chans(fakeChannels()), users([{ ...fakeUsers('Zed')[0]!, channel: 777 }]))
    expect(t.root!.users.map((u) => u.name)).toEqual(['Zed'])
  })

  it('survives cycles and missing parents: every channel appears exactly once', () => {
    const list = fakeChannels()
    // 10 <-> 11 form a cycle; 12 hangs off a parent that does not exist.
    list.push({ ...list[1]!, id: 10, parent: 11, name: 'A' }, { ...list[1]!, id: 11, parent: 10, name: 'B' }, { ...list[1]!, id: 12, parent: 99, name: 'Lost' })
    // and a self-parented one
    list.push({ ...list[1]!, id: 13, parent: 13, name: 'Self' })
    const t = buildTree(chans(list), new Map())
    const all: string[] = []
    const walk = (n: TreeNode) => {
      all.push(n.channel.name)
      n.children.forEach(walk)
    }
    walk(t.root!)
    t.orphans.forEach(walk)
    expect(all.sort()).toEqual(['A', 'AFK', 'Admins', 'B', 'Gaming', 'Lobby', 'Lost', 'Music', 'Root', 'Self'])
    expect(names(t.orphans)[0]).toBe('Lost') // a missing parent starts its own subtree first
  })

  it('walks ancestors and subtrees with cycle guards', () => {
    const list = fakeChannels()
    list.push({ ...list[1]!, id: 10, parent: 11, name: 'A' }, { ...list[1]!, id: 11, parent: 10, name: 'B' })
    const m = chans(list)
    expect(ancestors(m, 3)).toEqual([2, 0])
    expect(ancestors(m, 10)).toEqual([11])
    expect(subtree(m, 2).sort()).toEqual([2, 3])
    expect(subtree(m, 10).sort()).toEqual([10, 11])
    expect(isWithin(m, 3, 2)).toBe(true)
    expect(isWithin(m, 2, 3)).toBe(false)
    expect(channelPath(m, 3)).toBe('Root / Gaming / AFK')
  })

  it('refuses to reparent a channel into itself, its subtree, or the root move', () => {
    const m = chans(fakeChannels())
    expect(canReparent(m, 2, 3)).toBe(false) // into its own child
    expect(canReparent(m, 2, 2)).toBe(false)
    expect(canReparent(m, 0, 1)).toBe(false) // root never moves
    expect(canReparent(m, 3, 0)).toBe(true)
    expect(canReparent(m, 3, 2)).toBe(false) // already there
  })
})

describe('compareMembers', () => {
  it('orders by name and puts yourself last', () => {
    const list = fakeUsers('Alex')
    const self = list.find((u) => u.name === 'Alex')!.session
    const order = [...list].sort(compareMembers(self)).map((u) => u.name)
    expect(order.at(-1)).toBe('Alex')
    expect(order.slice(0, -1)).toEqual([...order.slice(0, -1)].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })))
    expect([...list].sort(compareMembers(null)).map((u) => u.name)[0]).toBe('Alex')
  })
})
