// Wave 2 (agent 10: UI core) owns this file.
//
// An avatar: the user's uploaded image (a blob fetched by hash through the
// engine) when there is one, else initials on a colour derived from the
// session. The speaking ring is the one animated thing (DESIGN.md).

import { useEffect, useState } from 'react'
import type { AppEngine } from '../engineFactory'
import { useEngine } from '../state/engine'
import { useTalking } from '../state/talking'
import { colorFor, initials } from './avatar'
import { Icon } from './icons'

export function hex(hash: Uint8Array): string {
  let s = ''
  for (const b of hash) s += b.toString(16).padStart(2, '0')
  return s
}

const MAX_CACHED = 300
export interface BlobInfo {
  url: string
  type: string
}

const cache = new Map<string, Promise<BlobInfo | null>>()

/** An object URL (and MIME type) for a blob, fetched once per hash. */
export function blobInfo(engine: AppEngine, hash: Uint8Array): Promise<BlobInfo | null> {
  const key = hex(hash)
  let p = cache.get(key)
  if (!p) {
    p = engine.fetchBlob(hash).then(
      (b) => ({ url: URL.createObjectURL(b), type: b.type }),
      () => {
        cache.delete(key)
        return null
      },
    )
    cache.set(key, p)
    if (cache.size > MAX_CACHED) {
      const [oldest, op] = cache.entries().next().value as [string, Promise<BlobInfo | null>]
      cache.delete(oldest)
      void op.then((b) => b && URL.revokeObjectURL(b.url))
    }
  }
  return p
}

export function useBlobUrl(hash: Uint8Array | undefined): string | null {
  const engine = useEngine()
  const [url, setUrl] = useState<string | null>(null)
  const key = hash && hash.length ? hex(hash) : ''
  useEffect(() => {
    if (!key || !hash) {
      setUrl(null)
      return
    }
    let live = true
    void blobInfo(engine, hash).then((b) => live && setUrl(b?.url ?? null))
    return () => {
      live = false
    }
    // key stands for hash's contents.
  }, [engine, key])
  return url
}

interface Props {
  name: string
  session: number
  avatarHash?: Uint8Array | undefined
  /** Speaking ring; when omitted the avatar subscribes to the talking store itself. */
  speaking?: boolean
  /** Corner badge: muted, suppressed or deafened. `own` paints it red (your own silenced state). */
  badge?: 'muted' | 'suppressed' | 'deafened' | null
  own?: boolean
  size?: 'small' | 'normal' | 'large'
}

const BADGE_TITLE = { muted: 'Muted', suppressed: 'Suppressed: cannot speak in this channel', deafened: 'Deafened' } as const

export function Avatar({ name, session, avatarHash, speaking, badge, own, size = 'normal' }: Props) {
  const url = useBlobUrl(avatarHash)
  const ring = useTalking(session) !== null
  const on = speaking ?? ring
  const cls = ['avatar', size === 'large' ? 'is-large' : size === 'small' ? 'is-small' : '', url ? 'has-image' : '']
  return (
    <div className={cls.filter(Boolean).join(' ')} style={url ? undefined : { background: colorFor(session) }} aria-hidden="true">
      {url ? <img src={url} alt="" draggable={false} /> : initials(name)}
      <span className={`avatar-ring${on ? ' is-visible' : ''}`} />
      {badge ? (
        <span className={`avatar-badge${own ? ' is-own' : ''}`} title={BADGE_TITLE[badge]}>
          <Icon name={badge === 'deafened' ? 'headphones-off' : 'mic-off'} size={11} />
        </span>
      ) : null}
    </div>
  )
}
