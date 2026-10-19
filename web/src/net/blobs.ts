// Content-addressed blobs (docs/protocol.md section 6): avatars, long
// comments and descriptions, text attachments.
//
//   fetch  (stream 0x01): BlobGet{hash} → BlobHeader{code,size,mime} + size raw bytes + FIN
//   upload (stream 0x02): BlobPut{…, sha256} + size raw bytes + FIN → Result{hash} + FIN
//
// Fetched blobs are verified against their hash and kept in an in-memory LRU
// (and optionally a persistent BlobCache, e.g. Cache Storage).

import { create, fromBinary } from '@bufbuild/protobuf'
import type { ResultCode } from '../contracts/commands'
import { RESULT_CODES } from '../contracts/commands'
import type { BlobKind } from '../contracts/engine'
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
import { STREAM_BLOB_GET, STREAM_BLOB_PUT, type BlobStreamKind, type ByteStream } from './transport'

export const MAX_BLOB_STREAMS = 4

export interface BlobData {
  bytes: Uint8Array<ArrayBuffer>
  mime: string
}

export class BlobError extends Error {
  readonly code: ResultCode
  constructor(code: ResultCode, message: string) {
    super(message)
    this.name = 'BlobError'
    this.code = code
  }
}

/** Persistent second-level cache. */
export interface BlobCache {
  get(hex: string): Promise<BlobData | undefined>
  put(hex: string, data: BlobData): Promise<void>
}

/** Cache Storage backed BlobCache (available in Workers on secure origins). */
export function cacheStorageBlobCache(name = 'mumble-neo-blobs', storage?: CacheStorage): BlobCache | undefined {
  const cs = storage ?? (globalThis as { caches?: CacheStorage }).caches
  if (!cs) return undefined
  const key = (hex: string) => `https://blob.mumble-neo.invalid/${hex}`
  return {
    async get(hex) {
      try {
        const c = await cs.open(name)
        const r = await c.match(key(hex))
        if (!r) return undefined
        return { bytes: new Uint8Array(await r.arrayBuffer()), mime: r.headers.get('content-type') ?? '' }
      } catch {
        return undefined
      }
    },
    async put(hex, d) {
      try {
        const c = await cs.open(name)
        await c.put(key(hex), new Response(d.bytes, { headers: { 'content-type': d.mime } }))
      } catch {
        /* quota or private mode: memory LRU still works */
      }
    },
  }
}

export const PURPOSE_OF: Record<BlobKind, BlobPurpose> = {
  avatar: BlobPurpose.AVATAR,
  comment: BlobPurpose.COMMENT,
  description: BlobPurpose.CHANNEL_DESCRIPTION,
  attachment: BlobPurpose.ATTACHMENT,
}

export interface BlobClientOptions {
  /** Opens a stream on the live transport; throw (or return null) when disconnected. */
  open: (kind: BlobStreamKind) => Promise<ByteStream | null>
  cache?: BlobCache | undefined
  /** In-memory LRU budget (default 16 MiB). */
  maxCacheBytes?: number
  /** Largest blob accepted from the server (default 32 MiB). */
  maxBlobBytes?: number
  subtle?: SubtleCrypto
}

async function sha256(subtle: SubtleCrypto, b: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await subtle.digest('SHA-256', b))
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function codeName(code: number): ResultCode {
  return RESULT_CODES[code] ?? 'internal'
}

export class BlobClient {
  private readonly o: BlobClientOptions
  private readonly lru = new Map<string, BlobData>()
  private lruBytes = 0
  private readonly inflight = new Map<string, Promise<BlobData>>()
  private active = 0
  private readonly waiters: (() => void)[] = []

  constructor(o: BlobClientOptions) {
    this.o = o
  }

  private get subtle(): SubtleCrypto {
    return this.o.subtle ?? crypto.subtle
  }

  private remember(hex: string, d: BlobData): void {
    const max = this.o.maxCacheBytes ?? 16 * 1024 * 1024
    if (d.bytes.length > max) return
    const old = this.lru.get(hex)
    if (old) {
      this.lru.delete(hex)
      this.lruBytes -= old.bytes.length
    }
    this.lru.set(hex, d)
    this.lruBytes += d.bytes.length
    for (const [k, v] of this.lru) {
      if (this.lruBytes <= max) break
      this.lru.delete(k)
      this.lruBytes -= v.bytes.length
    }
  }

  /** Cached bytes, refreshing LRU order. */
  cached(hash: Uint8Array): BlobData | undefined {
    const hex = toHex(hash)
    const d = this.lru.get(hex)
    if (d) {
      this.lru.delete(hex)
      this.lru.set(hex, d)
    }
    return d
  }

  private async slot<T>(f: () => Promise<T>): Promise<T> {
    while (this.active >= MAX_BLOB_STREAMS) await new Promise<void>((r) => this.waiters.push(r))
    this.active++
    try {
      return await f()
    } finally {
      this.active--
      this.waiters.shift()?.()
    }
  }

  private async openOrFail(kind: BlobStreamKind): Promise<ByteStream> {
    let s: ByteStream | null
    try {
      s = await this.o.open(kind)
    } catch {
      s = null
    }
    if (!s) throw new BlobError('disconnected', 'Not connected.')
    return s
  }

  /** Fetch a blob by SHA-256 (cache, then the server). Throws BlobError. */
  fetch(hash: Uint8Array): Promise<BlobData> {
    const hex = toHex(hash)
    const hit = this.cached(hash)
    if (hit) return Promise.resolve(hit)
    const running = this.inflight.get(hex)
    if (running) return running
    const p = this.fetchUncached(new Uint8Array(hash), hex).finally(() => this.inflight.delete(hex))
    this.inflight.set(hex, p)
    return p
  }

  private async fetchUncached(hash: Uint8Array<ArrayBuffer>, hex: string): Promise<BlobData> {
    const persisted = await this.o.cache?.get(hex)
    if (persisted && equal(await sha256(this.subtle, persisted.bytes), hash)) {
      this.remember(hex, persisted)
      return persisted
    }
    const data = await this.slot(async () => {
      const s = await this.openOrFail(STREAM_BLOB_GET)
      try {
        await s.write(encodeMessageFrame(BlobGetSchema, create(BlobGetSchema, { hash })))
        await s.finish()
        const hf = await s.reader.read()
        if (!hf) throw new BlobError('internal', 'The server closed the blob stream.')
        const h = fromBinary(BlobHeaderSchema, hf)
        if (h.code !== Code.OK) throw new BlobError(codeName(h.code), `Blob unavailable (${codeName(h.code)}).`)
        const size = Number(h.size)
        if (size > (this.o.maxBlobBytes ?? 32 * 1024 * 1024)) throw new BlobError('blob-too-large', 'Blob too large.')
        const bytes = (await s.reader.readBytes(size)) as Uint8Array<ArrayBuffer>
        // Hold the slot until the server's FIN: the stream counts against the limit until then.
        if (!(await s.reader.atEnd())) throw new BlobError('internal', 'The server sent more than the blob.')
        return { bytes, mime: h.mime }
      } catch (e) {
        s.abort()
        if (e instanceof BlobError) throw e
        throw new BlobError('internal', `Blob fetch failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    })
    if (!equal(await sha256(this.subtle, data.bytes), hash)) {
      throw new BlobError('internal', 'Blob content does not match its hash.')
    }
    this.remember(hex, data)
    await this.o.cache?.put(hex, data)
    return data
  }

  /**
   * Upload bytes for purpose; resolves with the server's hash (verified to
   * equal ours). Throws BlobError with the Result code on refusal.
   */
  async put(kind: BlobKind, bytes: Uint8Array<ArrayBuffer>, mime: string, targetId = 0): Promise<Uint8Array<ArrayBuffer>> {
    const hash = await sha256(this.subtle, bytes)
    await this.slot(async () => {
      const s = await this.openOrFail(STREAM_BLOB_PUT)
      try {
        const put = create(BlobPutSchema, {
          purpose: PURPOSE_OF[kind],
          targetId,
          size: BigInt(bytes.length),
          mime,
          sha256: hash,
        })
        // The server may refuse from the BlobPut alone (permission, rate,
        // quota, size) and stop reading the body, so the Result is read while
        // the body is written: a Result that arrives first, or one readable
        // after the write failed, is the answer, not the write error.
        const result = s.reader.read()
        const writing = (async () => {
          await s.write(encodeMessageFrame(BlobPutSchema, put))
          if (bytes.length > 0) await s.write(bytes)
          await s.finish()
        })().then(
          () => ({ werr: null as unknown }),
          (werr: unknown) => ({ werr }),
        )
        const first = await Promise.race([result.then((rf) => ({ rf })), writing])
        let rf: Uint8Array | null
        if ('rf' in first) {
          rf = first.rf
          // Accepted before the body was all out (it never is): let it finish.
          if (rf && fromBinary(ResultSchema, rf).code === Code.OK) {
            const w = await writing
            if (w.werr) throw w.werr
          }
        } else {
          try {
            rf = await result
          } catch (e) {
            throw first.werr ?? e
          }
          if (!rf && first.werr) throw first.werr
        }
        if (!rf) throw new BlobError('internal', 'The server closed the upload stream without a result.')
        const r = fromBinary(ResultSchema, rf)
        if (r.code !== Code.OK) throw new BlobError(codeName(r.code), r.message || `Upload refused (${codeName(r.code)}).`)
        if (!equal(r.hash, hash)) throw new BlobError('internal', 'The server stored a different hash.')
        await s.reader.atEnd()
      } catch (e) {
        s.abort()
        if (e instanceof BlobError) throw e
        throw new BlobError('internal', `Blob upload failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    })
    this.remember(toHex(hash), { bytes, mime })
    return hash
  }
}
