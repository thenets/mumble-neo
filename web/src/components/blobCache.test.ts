// The object-URL cache behind avatars and chat attachments.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppEngine } from '../engineFactory'
import { retainBlob, setBlobCacheLimit } from './Avatar'

const h = (n: number) => Uint8Array.of(n, n, n)

function engine(size = 100) {
  const fetched: number[] = []
  const e = {
    fetchBlob: async (hash: Uint8Array) => {
      fetched.push(hash[0]!)
      if (hash[0] === 255) throw new Error('not found')
      return new Blob([new Uint8Array(size)], { type: 'image/png' })
    },
  } as unknown as AppEngine
  return { e, fetched }
}

let revoked: string[]
beforeEach(() => {
  revoked = []
  const real = URL.revokeObjectURL.bind(URL)
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u: string) => {
    revoked.push(u)
    real(u)
  })
  setBlobCacheLimit(0) // empty what earlier tests left
  setBlobCacheLimit(250)
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('blob URL cache', () => {
  it('shares one URL between holders and revokes it when the last lets go', async () => {
    const { e, fetched } = engine()
    const a = retainBlob(e, h(1))
    const b = retainBlob(e, h(1))
    const [ia, ib] = await Promise.all([a.info, b.info])
    expect(ia?.url).toBe(ib?.url)
    expect(fetched).toEqual([1])
    a.release()
    expect(revoked).toEqual([])
    b.release()
    expect(revoked).toEqual([ia!.url])
    // Still cached by bytes: a new holder gets a fresh URL without a fetch.
    const c = retainBlob(e, h(1))
    const ic = await c.info
    expect(ic?.url).not.toBe(ia!.url)
    expect(fetched).toEqual([1])
    c.release()
  })

  it('bounds the cache by bytes, never dropping a blob in use', async () => {
    const { e, fetched } = engine(100)
    const held = retainBlob(e, h(1))
    await held.info
    for (const n of [2, 3, 4]) {
      const r = retainBlob(e, h(n))
      await r.info
      r.release()
    }
    // 250 bytes: 1 (held) and the newest unheld one stay.
    const again1 = retainBlob(e, h(1))
    await again1.info
    const again4 = retainBlob(e, h(4))
    await again4.info
    expect(fetched).toEqual([1, 2, 3, 4])
    const again2 = retainBlob(e, h(2))
    await again2.info
    expect(fetched).toEqual([1, 2, 3, 4, 2])
    for (const r of [held, again1, again4, again2]) r.release()
  })

  it('does not cache a failed fetch', async () => {
    const { e, fetched } = engine()
    const a = retainBlob(e, h(255))
    expect(await a.info).toBeNull()
    a.release()
    const b = retainBlob(e, h(255))
    expect(await b.info).toBeNull()
    b.release()
    expect(fetched).toEqual([255, 255])
  })
})
