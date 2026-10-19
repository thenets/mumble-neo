import { describe, expect, it, vi } from 'vitest'
import { TalkingStore } from './talking'

describe('talking store', () => {
  it('notifies only the session that changed, and only on a real edge', () => {
    const t = new TalkingStore()
    const two = vi.fn()
    const three = vi.fn()
    const any = vi.fn()
    t.subscribe(2, two)
    t.subscribe(3, three)
    t.subscribeAll(any)

    expect(t.set(2, true)).toBe(true)
    expect(t.set(2, true)).toBe(false) // repeat: no edge
    expect(two).toHaveBeenCalledTimes(1)
    expect(three).not.toHaveBeenCalled()
    expect(any).toHaveBeenCalledTimes(1)
    expect(t.get(2)).toBe('normal')

    t.set(2, true, 'whisper') // context change is an edge
    expect(two).toHaveBeenCalledTimes(2)
    expect(t.get(2)).toBe('whisper')

    t.set(3, false) // already silent
    expect(three).not.toHaveBeenCalled()
    t.set(2, false)
    expect(t.get(2)).toBeNull()
    expect(two).toHaveBeenCalledTimes(3)
  })

  it('a burst of edges for one speaker never touches another subscriber', () => {
    const t = new TalkingStore()
    const other = vi.fn()
    t.subscribe(9, other)
    for (let i = 0; i < 500; i++) t.set(4, i % 2 === 0)
    expect(other).not.toHaveBeenCalled()
  })

  it('all() is a stable snapshot between changes; clear() notifies each talker', () => {
    const t = new TalkingStore()
    t.set(1, true)
    t.set(2, true, 'shout')
    const snap = t.all()
    expect(t.all()).toBe(snap)
    expect([...snap.entries()]).toEqual([
      [1, 'normal'],
      [2, 'shout'],
    ])
    const one = vi.fn()
    t.subscribe(1, one)
    t.clear()
    expect(one).toHaveBeenCalledTimes(1)
    expect(t.all().size).toBe(0)
    expect(snap.size).toBe(2) // old snapshots are not mutated
  })

  it('unsubscribe stops notifications', () => {
    const t = new TalkingStore()
    const f = vi.fn()
    const off = t.subscribe(1, f)
    off()
    t.set(1, true)
    expect(f).not.toHaveBeenCalled()
  })
})
