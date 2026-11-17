import { describe, expect, it } from 'vitest'
import { CameraWatchPlanner, MAX_BATCH } from './cameraWatch'

const cap = (s = 0, f = 0, b = 0) => ({ maxShortSide: s, maxFps: f, maxBitrate: b })
const OK = { ok: true } as const

describe('CameraWatchPlanner', () => {
  it('subscribes wanted live cameras in one batch, never your own, and nothing more once applied', () => {
    const p = new CameraWatchPlanner()
    p.setSelf(1)
    for (const s of [1, 2, 3, 4]) p.setLive(s, 100 + s)
    p.setWanted([1, 2, 3, 5].map((session) => ({ session, cap: cap(360) })))
    const b = p.next()!
    expect(b).toEqual([
      { session: 2, watch: true, cap: cap(360) },
      { session: 3, watch: true, cap: cap(360) },
    ])
    expect(p.onResult(b, OK)).toBe('ok')
    expect(p.next()).toBeNull()
    expect(p.isApplied(2)).toBe(true)
  })

  it('a changed cap is one watch entry; an unwanted camera is unsubscribed (first)', () => {
    const p = new CameraWatchPlanner()
    for (const s of [2, 3]) p.setLive(s, s)
    p.setWanted([{ session: 2, cap: cap(360) }, { session: 3, cap: cap(360) }])
    p.onResult(p.next()!, OK)
    p.setWanted([{ session: 2, cap: cap(180) }])
    const b = p.next()!
    expect(b).toEqual([
      { session: 3, watch: false },
      { session: 2, watch: true, cap: cap(180) },
    ])
    p.onResult(b, OK)
    expect(p.appliedCaps()).toEqual({ 2: cap(180) })
  })

  it('splits more than 64 entries into several batches', () => {
    const p = new CameraWatchPlanner()
    const wanted = Array.from({ length: 70 }, (_, i) => ({ session: 10 + i, cap: cap() }))
    for (const w of wanted) p.setLive(w.session, w.session)
    p.setWanted(wanted)
    const b1 = p.next()!
    expect(b1.length).toBe(MAX_BATCH)
    p.onResult(b1, OK)
    expect(p.next()!.length).toBe(6)
  })

  it('NOT_FOUND applies nothing: that camera is set aside and the rest goes again', () => {
    const p = new CameraWatchPlanner()
    for (const s of [2, 3, 4]) p.setLive(s, s)
    p.setWanted([2, 3, 4].map((session) => ({ session, cap: cap() })))
    const b = p.next()!
    expect(p.onResult(b, { ok: false, error: { code: 'not-found', message: 'gone', session: 3 } })).toBe('refused')
    expect(p.isApplied(2)).toBe(false)
    const again = p.next()!
    expect(again.map((e) => e.session)).toEqual([2, 4])
    p.onResult(again, OK)
    expect(p.next()).toBeNull()
    // The same camera stays out; a new share id brings it back.
    p.setLive(3, 3)
    expect(p.next()).toBeNull()
    p.setLive(3, 33)
    expect(p.next()).toEqual([{ session: 3, watch: true, cap: cap() }])
  })

  it('a refused camera is tried again once it is no longer wanted and wanted again, or after a channel change', () => {
    const p = new CameraWatchPlanner()
    p.setLive(2, 2)
    p.setWanted([{ session: 2, cap: cap() }])
    p.onResult(p.next()!, { ok: false, error: { code: 'invalid-argument', message: 'not in your channel', session: 2 } })
    expect(p.next()).toBeNull()
    p.channelChanged()
    expect(p.next()).not.toBeNull()
    p.onResult(p.next()!, { ok: false, error: { code: 'not-found', message: '', session: 2 } })
    p.setWanted([])
    p.setWanted([{ session: 2, cap: cap() }])
    expect(p.next()).not.toBeNull()
  })

  it('rate limits and lost sessions keep the batch for later; a camera that ends is no longer applied', () => {
    const p = new CameraWatchPlanner()
    p.setLive(2, 2)
    p.setWanted([{ session: 2, cap: cap() }])
    const b = p.next()!
    expect(p.onResult(b, { ok: false, error: { code: 'rate-limited', message: '' } })).toBe('later')
    expect(p.next()).toEqual(b)
    expect(p.onResult(b, { ok: false, error: { code: 'disconnected', message: '' } })).toBe('lost')
    p.onResult(b, OK)
    p.setLive(2, null)
    expect(p.isApplied(2)).toBe(false)
    expect(p.next()).toBeNull()
  })

  it('a channel change forgets what the server had applied (it ended them)', () => {
    const p = new CameraWatchPlanner()
    p.setLive(2, 2)
    p.setWanted([{ session: 2, cap: cap() }])
    p.onResult(p.next()!, OK)
    p.channelChanged()
    expect(p.next()).toEqual([{ session: 2, watch: true, cap: cap() }])
  })
})
