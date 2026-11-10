// An avatar: the user's uploaded image (a blob fetched by hash through the
// engine) when there is one, else initials on a colour derived from the
// session, on a Vista tile (.v-tile). Speaking draws the green border and glow
// (.v-speak: in fast, out slow); green means speaking and nothing else.

import { useEffect, useState } from 'react'
import type { AppEngine } from '../engineFactory'
import { useEngine } from '../state/engine'
import { useTalking } from '../state/talking'
import { markCancelled, reportIncoming } from '../state/transfers'
import { colorFor, initials } from './avatarStyle'
import { LiveBadge } from '../vista'

export function hex(hash: Uint8Array): string {
  let s = ''
  for (const b of hash) s += b.toString(16).padStart(2, '0')
  return s
}

export interface BlobInfo {
  url: string
  type: string
  /** Bytes. */
  size: number
  /** The blob itself (copying a picture to the clipboard reads it). */
  blob: Blob
}

/**
 * Fetched blobs, by hash, bounded by bytes (least recently used first out).
 * A blob's object URL exists while someone holds it (retainBlob) and is
 * revoked when the last holder releases it; a blob in use is never evicted.
 */
interface Entry {
  blob: Promise<Blob | null>
  size: number
  refs: number
  url: string | null
  /** Cancels the download (cancelBlob). */
  ctl: AbortController
}

let maxCachedBytes = 32 * 1024 * 1024
let cachedBytes = 0
const cache = new Map<string, Entry>()

/** @internal Tests: change the byte budget. */
export function setBlobCacheLimit(bytes: number): void {
  maxCachedBytes = bytes
  trim()
}

function trim(): void {
  for (const [k, e] of cache) {
    if (cachedBytes <= maxCachedBytes) break
    if (e.refs > 0) continue
    cache.delete(k)
    cachedBytes -= e.size
  }
}

/**
 * Hold a blob: `info` resolves with its object URL and MIME type (null when
 * it cannot be fetched). Call release() when done; the URL is revoked once
 * nobody holds it.
 */
export function retainBlob(engine: AppEngine, hash: Uint8Array): { info: Promise<BlobInfo | null>; release: () => void } {
  const key = hex(hash)
  let e = cache.get(key)
  if (e) {
    cache.delete(key) // most recently used last
    cache.set(key, e)
  } else {
    const entry: Entry = { blob: Promise.resolve(null), size: 0, refs: 0, url: null, ctl: new AbortController() }
    markCancelled(key, false)
    // How far it has got, for the chat's "Receiving …" item (state/transfers.ts).
    entry.blob = engine.fetchBlob(hash, { signal: entry.ctl.signal, onProgress: (p) => reportIncoming(key, p) }).then(
      (b) => {
        reportIncoming(key, null)
        if (cache.get(key) === entry) {
          entry.size = b.size
          cachedBytes += b.size
          trim()
        }
        return b
      },
      () => {
        reportIncoming(key, null)
        if (cache.get(key) === entry) cache.delete(key)
        return null
      },
    )
    cache.set(key, entry)
    e = entry
  }
  const entry = e
  entry.refs++
  let held = true
  const info = entry.blob.then((b) => {
    if (!b || !held) return null
    entry.url ??= URL.createObjectURL(b)
    return { url: entry.url, type: b.type, size: b.size, blob: b }
  })
  const release = () => {
    if (!held) return
    held = false
    if (--entry.refs > 0) return
    if (entry.url) URL.revokeObjectURL(entry.url)
    entry.url = null
    trim()
  }
  return { info, release }
}

/**
 * Stop downloading a blob (the chat's Cancel on a picture being received):
 * its holders get null (unavailable) and it is marked cancelled until it is
 * fetched again.
 */
export function cancelBlob(hash: Uint8Array): void {
  const key = hex(hash)
  const e = cache.get(key)
  if (!e || e.size > 0) return
  markCancelled(key, true)
  cache.delete(key)
  e.ctl.abort()
}

/**
 * A blob's object URL and type while the component is mounted: null while
 * loading, 'error' when unavailable. A new `attempt` fetches it again (after
 * a cancel or a failure).
 */
export function useBlob(hash: Uint8Array | undefined, attempt = 0): BlobInfo | 'error' | null {
  const engine = useEngine()
  const [info, setInfo] = useState<BlobInfo | 'error' | null>(null)
  const key = hash && hash.length ? hex(hash) : ''
  useEffect(() => {
    setInfo(null)
    if (!key || !hash) return
    const r = retainBlob(engine, hash)
    let live = true
    void r.info.then((b) => live && setInfo(b ?? 'error'))
    return () => {
      live = false
      r.release()
    }
    // key stands for hash's contents.
  }, [engine, key, attempt])
  return info
}

export function useBlobUrl(hash: Uint8Array | undefined): string | null {
  const b = useBlob(hash)
  return b && b !== 'error' ? b.url : null
}

interface Props {
  name: string
  session: number
  avatarHash?: Uint8Array | undefined
  /** Speaking ring; when omitted the avatar subscribes to the talking store itself. */
  speaking?: boolean
  /** The LIVE corner badge: this user shares their screen. */
  live?: boolean
  /** 18px in the tree, 32px in lists and the chat, 52px for you in the voice bar. */
  size?: 'small' | 'normal' | 'large'
  /** An image URL shown instead of the avatar blob (the avatar dialog's preview). */
  src?: string | undefined
}

export function Avatar({ name, session, avatarHash, speaking, live = false, size = 'normal', src }: Props) {
  const blobUrl = useBlobUrl(src ? undefined : avatarHash)
  const url = src ?? blobUrl
  const ring = useTalking(session) !== null
  const on = speaking ?? ring
  const cls = ['avatar', 'v-tile', 'v-speak', 'conv-tile', `conv-tile--${size}`, on ? 'is-speaking' : '', url ? 'has-image' : '']
  return (
    <div className={cls.filter(Boolean).join(' ')} style={url ? undefined : { backgroundColor: colorFor(session) }} aria-hidden="true">
      {url ? <img src={url} alt="" draggable={false} /> : size === 'small' ? initials(name).slice(0, 1) : initials(name)}
      {live ? <LiveBadge variant="corner" large={size === 'large'} /> : null}
    </div>
  )
}
