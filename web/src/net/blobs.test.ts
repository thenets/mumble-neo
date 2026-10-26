import { describe, expect, it } from 'vitest'
import { create, fromBinary } from '@bufbuild/protobuf'
import { BlobClient, BlobError, type BlobCache, type BlobData } from './blobs'
import { FakeTransport, type FakeServerStream } from './fakeTransport'
import { encodeMessageFrame } from './framing'
import { toHex } from './identity'
import {
  BlobGetSchema,
  BlobHeaderSchema,
  BlobPurpose,
  BlobPutSchema,
  Code,
  ResultSchema,
} from './proto/gen/neo/v1/neo_pb'
import { STREAM_BLOB_GET, STREAM_BLOB_PUT } from './transport'

const sha = async (b: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest('SHA-256', b))

/** A fake blob server over FakeTransport streams. */
function server(t: FakeTransport, store: Map<string, BlobData>, opts: { corrupt?: boolean; maxAvatar?: number } = {}) {
  const log = { gets: 0, puts: [] as { purpose: BlobPurpose; targetId: number; mime: string }[], maxActive: 0, active: 0 }
  t.onStream = (s: FakeServerStream) => {
    void (async () => {
      log.active++
      log.maxActive = Math.max(log.maxActive, log.active)
      await new Promise((r) => setTimeout(r, 5))
      try {
        if (s.kind === STREAM_BLOB_GET) {
          log.gets++
          const get = fromBinary(BlobGetSchema, (await s.reader.read())!)
          const d = store.get(toHex(get.hash))
          if (!d) {
            await s.writer.write(encodeMessageFrame(BlobHeaderSchema, create(BlobHeaderSchema, { hash: get.hash, code: Code.NOT_FOUND })))
          } else {
            const bytes = opts.corrupt ? d.bytes.map((x) => x ^ 1) : d.bytes
            await s.writer.write(
              encodeMessageFrame(BlobHeaderSchema, create(BlobHeaderSchema, { hash: get.hash, size: BigInt(bytes.length), mime: d.mime, code: Code.OK })),
            )
            // Split the body into odd chunks.
            for (let off = 0; off < bytes.length; off += 333) await s.writer.write(bytes.slice(off, off + 333))
          }
          log.active--
          await s.writer.close()
        } else if (s.kind === STREAM_BLOB_PUT) {
          const put = fromBinary(BlobPutSchema, (await s.reader.read())!)
          log.puts.push({ purpose: put.purpose, targetId: put.targetId, mime: put.mime })
          const bytes = (await s.reader.readBytes(Number(put.size))) as Uint8Array<ArrayBuffer>
          const atEnd = await s.reader.atEnd()
          let res
          if (!atEnd) res = { code: Code.INVALID_ARGUMENT }
          else if (opts.maxAvatar !== undefined && bytes.length > opts.maxAvatar) res = { code: Code.BLOB_TOO_LARGE, message: 'too big' }
          else {
            const h = await sha(bytes)
            if (toHex(h) !== toHex(put.sha256)) res = { code: Code.INVALID_ARGUMENT }
            else {
              store.set(toHex(h), { bytes, mime: put.mime })
              res = { code: Code.OK, hash: h }
            }
          }
          await s.writer.write(encodeMessageFrame(ResultSchema, create(ResultSchema, res)))
          log.active--
          await s.writer.close()
        }
      } catch {
        log.active--
      }
    })()
  }
  return log
}

function client(t: FakeTransport | null, cache?: BlobCache) {
  return new BlobClient({ open: async (k) => (t ? t.openStream(k) : null), cache, progressMs: 0 })
}

describe('BlobClient', () => {
  it('uploads, then fetches and caches', async () => {
    const t = new FakeTransport()
    const store = new Map<string, BlobData>()
    const log = server(t, store)
    const c = client(t)
    const bytes = Uint8Array.from({ length: 5000 }, (_, i) => (i * 7) & 0xff)
    const hash = await c.put('avatar', bytes, 'image/png', 4)
    expect(hash).toEqual(await sha(bytes))
    expect(log.puts).toEqual([{ purpose: BlobPurpose.AVATAR, targetId: 4, mime: 'image/png' }])

    const c2 = client(t)
    const got = await c2.fetch(hash)
    expect(got.bytes).toEqual(bytes)
    expect(got.mime).toBe('image/png')
    await c2.fetch(hash)
    expect(log.gets).toBe(1) // second fetch from the LRU
  })

  it('maps blob kinds to purposes', async () => {
    const t = new FakeTransport()
    const log = server(t, new Map())
    const c = client(t)
    await c.put('comment', Uint8Array.of(1), 'text/markdown')
    await c.put('description', Uint8Array.of(2), 'text/markdown', 3)
    await c.put('attachment', Uint8Array.of(3), 'image/jpeg')
    expect(log.puts.map((p) => p.purpose)).toEqual([BlobPurpose.COMMENT, BlobPurpose.CHANNEL_DESCRIPTION, BlobPurpose.ATTACHMENT])
  })

  it('surfaces Result and header codes as BlobError', async () => {
    const t = new FakeTransport()
    server(t, new Map(), { maxAvatar: 10 })
    const c = client(t)
    await expect(c.put('avatar', new Uint8Array(11), 'image/png')).rejects.toMatchObject({ code: 'blob-too-large', message: 'too big' })
    await expect(c.fetch(new Uint8Array(32))).rejects.toMatchObject({ code: 'not-found' })
  })

  it('rejects content that does not match the hash', async () => {
    const t = new FakeTransport()
    const store = new Map<string, BlobData>()
    const bytes = Uint8Array.of(1, 2, 3)
    const hash = await sha(bytes)
    store.set(toHex(hash), { bytes, mime: 'x' })
    server(t, store, { corrupt: true })
    await expect(client(t).fetch(hash)).rejects.toBeInstanceOf(BlobError)
  })

  it('dedupes concurrent fetches and caps open streams at 4', async () => {
    const t = new FakeTransport()
    const store = new Map<string, BlobData>()
    const hashes: Uint8Array<ArrayBuffer>[] = []
    for (let i = 0; i < 10; i++) {
      const b = Uint8Array.of(i, i, i)
      const h = await sha(b)
      store.set(toHex(h), { bytes: b, mime: '' })
      hashes.push(h)
    }
    const log = server(t, store)
    const c = client(t)
    const all = await Promise.all([...hashes, ...hashes].map((h) => c.fetch(h)))
    expect(all).toHaveLength(20)
    expect(log.gets).toBe(10)
    expect(log.maxActive).toBeLessThanOrEqual(4)
  })

  it('uses the persistent cache and fails cleanly when disconnected', async () => {
    const bytes = Uint8Array.of(9, 9)
    const hash = await sha(bytes)
    const persisted = new Map<string, BlobData>([[toHex(hash), { bytes, mime: 'a/b' }]])
    const cache: BlobCache = {
      get: async (k) => persisted.get(k),
      put: async (k, d) => void persisted.set(k, d),
    }
    expect((await client(null, cache).fetch(hash)).mime).toBe('a/b')
    await expect(client(null).fetch(hash)).rejects.toMatchObject({ code: 'disconnected' })
    await expect(client(null).put('avatar', bytes, 'x')).rejects.toMatchObject({ code: 'disconnected' })
  })
})

describe('BlobClient upload refused from the header', () => {
  /**
   * A server that answers from the BlobPut alone and stops reading the body
   * (STOP_SENDING), as the real one does for permission, rate, quota and
   * size refusals. `resultFirst`: the Result goes out before the stop.
   */
  function refusing(t: FakeTransport, code: Code, resultFirst: boolean) {
    t.onStream = (s: FakeServerStream) => {
      void (async () => {
        await s.reader.read() // the BlobPut header only
        const result = () => s.writer.write(encodeMessageFrame(ResultSchema, create(ResultSchema, { code, message: 'no' })))
        if (resultFirst) await result()
        await s.reader.cancel('stop sending')
        if (!resultFirst) {
          await new Promise((r) => setTimeout(r, 10))
          await result()
        }
        await s.writer.close()
      })()
    }
  }
  const body = new Uint8Array(512 * 1024)

  it.each([
    [Code.RATE_LIMITED, 'rate-limited', true],
    [Code.PERMISSION_DENIED, 'permission-denied', true],
    [Code.BLOB_TOO_LARGE, 'blob-too-large', false],
    [Code.RATE_LIMITED, 'rate-limited', false],
  ] as const)('surfaces the Result code %s (%s), result before the stop: %s', async (code, name, first) => {
    const t = new FakeTransport()
    refusing(t, code, first)
    await expect(client(t).put('attachment', body, 'application/octet-stream')).rejects.toMatchObject({ code: name })
  })
})

describe('BlobClient progress and cancel', () => {
  // Uploads go in PUT_CHUNK (128 KiB) pieces; the fake server sends downloads in 333-byte pieces.
  const big = Uint8Array.from({ length: 300 * 1024 }, (_, i) => (i * 13) & 0xff)
  const mid = Uint8Array.from({ length: 24 * 1024 }, (_, i) => (i * 7) & 0xff)

  it('reports an upload chunk by chunk, ending at the size', async () => {
    const t = new FakeTransport()
    server(t, new Map())
    const seen: number[] = []
    await client(t).put('attachment', big, 'image/png', 0, { onProgress: (p) => seen.push(p.done) })
    expect(seen.length).toBeGreaterThan(2)
    expect(seen[seen.length - 1]).toBe(big.length)
    expect([...seen].sort((a, b) => a - b)).toEqual(seen)
  })

  it('reports a download as its bytes arrive, with the size and type from the header', async () => {
    const t = new FakeTransport()
    const store = new Map<string, BlobData>()
    server(t, store)
    const hash = await client(t).put('attachment', mid, 'image/png')
    const seen: { done: number; total: number; mime?: string }[] = []
    const got = await client(t).fetch(hash, { onProgress: (p) => seen.push(p) })
    expect(got.bytes).toEqual(mid)
    expect(seen.length).toBeGreaterThan(2)
    expect(seen.every((p) => p.total === mid.length && p.mime === 'image/png')).toBe(true)
    expect(seen[seen.length - 1]!.done).toBe(mid.length)
  })

  it('cancels a download (AbortError) and the next fetch starts afresh', async () => {
    const t = new FakeTransport()
    const store = new Map<string, BlobData>()
    server(t, store)
    const hash = await client(t).put('attachment', mid, 'image/png')
    const c = client(t)
    const ctl = new AbortController()
    const p = c.fetch(hash, { signal: ctl.signal, onProgress: () => ctl.abort() })
    await expect(p).rejects.toMatchObject({ name: 'AbortError' })
    expect((await c.fetch(hash)).bytes).toEqual(mid)
  })

  it('a cancelled waiter does not cancel another waiting on the same blob', async () => {
    const t = new FakeTransport()
    const store = new Map<string, BlobData>()
    server(t, store)
    const hash = await client(t).put('attachment', mid, 'image/png')
    const c = client(t)
    const ctl = new AbortController()
    const a = c.fetch(hash, { signal: ctl.signal })
    const b = c.fetch(hash)
    ctl.abort()
    await expect(a).rejects.toMatchObject({ name: 'AbortError' })
    expect((await b).bytes).toEqual(mid)
  })

  it('cancels an upload (AbortError)', async () => {
    const t = new FakeTransport()
    server(t, new Map())
    const ctl = new AbortController()
    const p = client(t).put('attachment', big, 'image/png', 0, { signal: ctl.signal, onProgress: () => ctl.abort() })
    await expect(p).rejects.toMatchObject({ name: 'AbortError' })
  })
})
