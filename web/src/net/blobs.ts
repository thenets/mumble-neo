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
import type { BlobKind, BlobProgress, BlobTransferOptions } from '../contracts/engine'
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
/** An upload is written in pieces this big, so its progress is real (each resolves as the transport takes it). */
export const PUT_CHUNK = 128 * 1024
/** Progress is reported at most this often by default (and always at the start and the end). */
const PROGRESS_MS = 50

/** What a cancelled transfer rejects with. */
export function abortError(): Error {
  return typeof DOMException === 'function' ? new DOMException('The transfer was cancelled.', 'AbortError') : Object.assign(new Error('The transfer was cancelled.'), { name: 'AbortError' })
}

export function isAbortError(e: unknown): boolean {
  return (e as { name?: unknown } | null)?.name === 'AbortError'
}

/** onProgress, at most every PROGRESS_MS except the final report. */
function throttled(f: ((p: BlobProgress) => void) | undefined, ms: number): (p: BlobProgress) => void {
  if (!f) return () => undefined
  let last = -Infinity
  return (p) => {
    const now = Date.now()
    if (p.done < p.total && p.done > 0 && now - last < ms) return
    last = now
    f(p)
  }
}

/** A download in flight, shared by everyone fetching the same hash. */
interface Inflight {
  p: Promise<BlobData>
  listeners: Set<(p: BlobProgress) => void>
  last: BlobProgress | null
  /** Waiters that could still cancel; at 0 with no uncancellable waiter the stream is aborted. */
  cancellable: number
  pinned: boolean
  ctl: AbortController
}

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
  /** Report progress at most this often, ms (default 50; 0: every chunk). */
  progressMs?: number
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
  private readonly inflight = new Map<string, Inflight>()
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

  /**
   * Fetch a blob by SHA-256 (cache, then the server). Throws BlobError, or
   * an AbortError once o.signal fires. Concurrent fetches of one hash share
   * a stream (and its progress); the stream is only aborted when every
   * waiter on it has cancelled.
   */
  fetch(hash: Uint8Array, o: BlobTransferOptions = {}): Promise<BlobData> {
    const hex = toHex(hash)
    const hit = this.cached(hash)
    if (hit) {
      o.onProgress?.({ done: hit.bytes.length, total: hit.bytes.length, mime: hit.mime })
      return Promise.resolve(hit)
    }
    if (o.signal?.aborted) return Promise.reject(abortError())
    let f = this.inflight.get(hex)
    if (!f) {
      const ctl = new AbortController()
      const listeners = new Set<(p: BlobProgress) => void>()
      const rec: Inflight = { p: Promise.resolve(null as unknown as BlobData), listeners, last: null, cancellable: 0, pinned: false, ctl }
      rec.p = this.fetchUncached(new Uint8Array(hash), hex, ctl.signal, (pr) => {
        rec.last = pr
        for (const l of listeners) l(pr)
      }).finally(() => {
        if (this.inflight.get(hex) === rec) this.inflight.delete(hex)
      })
      this.inflight.set(hex, rec)
      f = rec
    }
    const rec = f
    const listen = o.onProgress
    if (listen) {
      rec.listeners.add(listen)
      if (rec.last) listen(rec.last)
    }
    const signal = o.signal
    if (!signal) {
      rec.pinned = true
      return rec.p.finally(() => listen && rec.listeners.delete(listen))
    }
    rec.cancellable++
    return new Promise<BlobData>((resolve, reject) => {
      let settled = false
      const done = () => {
        settled = true
        signal.removeEventListener('abort', onAbort)
        if (listen) rec.listeners.delete(listen)
      }
      const onAbort = () => {
        if (settled) return
        done()
        reject(abortError())
        if (--rec.cancellable === 0 && !rec.pinned) {
          // Nobody else wants it: stop the stream, and let the next fetch start afresh.
          if (this.inflight.get(hex) === rec) this.inflight.delete(hex)
          rec.ctl.abort()
        }
      }
      signal.addEventListener('abort', onAbort, { once: true })
      rec.p.then(
        (v) => {
          if (settled) return
          done()
          resolve(v)
        },
        (e: unknown) => {
          if (settled) return
          done()
          reject(e)
        },
      )
    })
  }

  private async fetchUncached(hash: Uint8Array<ArrayBuffer>, hex: string, signal: AbortSignal, onProgress: (p: BlobProgress) => void): Promise<BlobData> {
    const persisted = await this.o.cache?.get(hex)
    if (persisted && equal(await sha256(this.subtle, persisted.bytes), hash)) {
      this.remember(hex, persisted)
      return persisted
    }
    const data = await this.slot(async () => {
      if (signal.aborted) throw abortError()
      const s = await this.openOrFail(STREAM_BLOB_GET)
      const stop = () => s.abort(abortError())
      signal.addEventListener('abort', stop, { once: true })
      try {
        await s.write(encodeMessageFrame(BlobGetSchema, create(BlobGetSchema, { hash })))
        await s.finish()
        const hf = await s.reader.read()
        if (!hf) throw new BlobError('internal', 'The server closed the blob stream.')
        const h = fromBinary(BlobHeaderSchema, hf)
        if (h.code !== Code.OK) throw new BlobError(codeName(h.code), `Blob unavailable (${codeName(h.code)}).`)
        const size = Number(h.size)
        if (size > (this.o.maxBlobBytes ?? 32 * 1024 * 1024)) throw new BlobError('blob-too-large', 'Blob too large.')
        const report = throttled(onProgress, this.o.progressMs ?? PROGRESS_MS)
        report({ done: 0, total: size, mime: h.mime })
        const bytes = (await s.reader.readBytes(size, (done) => report({ done, total: size, mime: h.mime }))) as Uint8Array<ArrayBuffer>
        // Hold the slot until the server's FIN: the stream counts against the limit until then.
        if (!(await s.reader.atEnd())) throw new BlobError('internal', 'The server sent more than the blob.')
        return { bytes, mime: h.mime }
      } catch (e) {
        s.abort()
        if (signal.aborted) throw abortError()
        if (e instanceof BlobError) throw e
        throw new BlobError('internal', `Blob fetch failed: ${e instanceof Error ? e.message : String(e)}`)
      } finally {
        signal.removeEventListener('abort', stop)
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
  async put(kind: BlobKind, bytes: Uint8Array<ArrayBuffer>, mime: string, targetId = 0, o: BlobTransferOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
    const signal = o.signal
    if (signal?.aborted) throw abortError()
    const hash = await sha256(this.subtle, bytes)
    const report = throttled(o.onProgress, this.o.progressMs ?? PROGRESS_MS)
    await this.slot(async () => {
      if (signal?.aborted) throw abortError()
      const s = await this.openOrFail(STREAM_BLOB_PUT)
      const stop = () => s.abort(abortError())
      signal?.addEventListener('abort', stop, { once: true })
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
          report({ done: 0, total: bytes.length })
          // In pieces: each write resolves as the transport takes it, so the progress is the bytes really sent.
          for (let off = 0; off < bytes.length; off += PUT_CHUNK) {
            if (signal?.aborted) throw abortError()
            const end = Math.min(bytes.length, off + PUT_CHUNK)
            await s.write(bytes.subarray(off, end))
            report({ done: end, total: bytes.length })
          }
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
        if (signal?.aborted) throw abortError()
        if (e instanceof BlobError) throw e
        throw new BlobError('internal', `Blob upload failed: ${e instanceof Error ? e.message : String(e)}`)
      } finally {
        signal?.removeEventListener('abort', stop)
      }
    })
    this.remember(toHex(hash), { bytes, mime })
    return hash
  }
}
