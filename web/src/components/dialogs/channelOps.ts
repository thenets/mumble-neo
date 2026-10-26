// Creating and saving a channel, shared by the channel dialog and the
// Administration > Channels section: the ChannelCreate / ChannelUpdate
// requests, a long description going up as a description blob, and the
// description of an existing channel loaded from its blob once.

import { useEffect, useState } from 'react'
import type { Channel, ChannelId } from '../../contracts/domain'
import type { Engine } from '../../contracts/engine'
import { toast, toastError, toastResult } from '../Toast'
import type { ErrorContext } from './resultText'
import { utf8Length } from './ui'

/** Descriptions longer than this (UTF-8 bytes) go up as a blob, unless the server says otherwise. */
export const DEFAULT_INLINE = 128

export interface ChannelFields {
  name: string
  /** As typed; blank means none. */
  description: string
  position: number
  maxUsers: number
}

/** The description to send: '' when it is only whitespace. */
function cleanDescription(d: string): string {
  return d.trim() ? d : ''
}

/** Upload a long description as the channel's description blob. False (toasted) on failure. */
async function putDescription(engine: Engine, channel: ChannelId, desc: string): Promise<boolean> {
  try {
    await engine.putBlob('description', new TextEncoder().encode(desc), 'text/markdown', channel)
    return true
  } catch (e) {
    toastError(e, 'Uploading the description')
    return false
  }
}

/**
 * Create a channel; toasts the outcome. Resolves with its id, or null when
 * the server refused. A long description that fails to upload still leaves
 * the channel created (and says so).
 */
export async function createChannel(
  engine: Engine,
  ctx: ErrorContext,
  parent: ChannelId,
  f: ChannelFields & { temporary: boolean },
  inlineMax: number,
): Promise<ChannelId | null> {
  const desc = cleanDescription(f.description)
  const long = utf8Length(desc) > inlineMax
  const r = await engine.send({
    type: 'channelCreate',
    parent,
    name: f.name,
    ...(desc && !long ? { description: desc } : {}),
    position: f.position,
    temporary: f.temporary,
    maxUsers: Math.max(0, f.maxUsers),
  })
  if (!toastResult(r, 'Creating the channel', { ctx })) return null
  const id = r.value.channel
  if (desc && long) await putDescription(engine, id, desc)
  toast(`Created #${f.name}.`, { kind: 'success' })
  return id
}

/**
 * Save an existing channel: only what changed goes in the ChannelUpdate.
 * `description` undefined leaves it alone (e.g. its blob never loaded).
 * Resolves true when everything was saved; toasts the outcome.
 */
export async function updateChannel(
  engine: Engine,
  ctx: ErrorContext,
  cur: Channel,
  f: Partial<ChannelFields> & { parent?: ChannelId; linksAdd?: ChannelId[]; linksRemove?: ChannelId[] },
  inlineMax: number,
  opts: { quiet?: boolean } = {},
): Promise<boolean> {
  const patch: { name?: string; description?: string; position?: number; maxUsers?: number; parent?: ChannelId; linksAdd?: ChannelId[]; linksRemove?: ChannelId[] } = {}
  if (f.name !== undefined && f.name !== cur.name) patch.name = f.name
  if (f.position !== undefined && f.position !== cur.position) patch.position = f.position
  if (f.maxUsers !== undefined && Math.max(0, f.maxUsers) !== cur.maxUsers) patch.maxUsers = Math.max(0, f.maxUsers)
  if (f.parent !== undefined && f.parent !== cur.parent && cur.parent !== null) patch.parent = f.parent
  if (f.linksAdd?.length) patch.linksAdd = f.linksAdd
  if (f.linksRemove?.length) patch.linksRemove = f.linksRemove
  const desc = f.description === undefined ? undefined : cleanDescription(f.description)
  const long = desc !== undefined && utf8Length(desc) > inlineMax
  if (desc !== undefined && !long) patch.description = desc
  if (Object.keys(patch).length) {
    const r = await engine.send({ type: 'channelUpdate', channel: cur.id, ...patch })
    if (!toastResult(r, 'Saving the channel', { ctx })) return false
  }
  if (desc !== undefined && long && !(await putDescription(engine, cur.id, desc))) return false
  if (!opts.quiet) toast(`Saved #${f.name ?? cur.name}.`, { kind: 'success' })
  return true
}

/**
 * A channel's description: inline, or fetched once from its blob. `loaded`
 * stays false until the text is known (so a save cannot blank it).
 */
export function useChannelDescription(engine: Engine, ch: Channel | undefined): { text: string; loaded: boolean } {
  const inline = ch?.description
  const hash = ch?.descriptionHash
  const needsBlob = !!hash && inline === undefined
  const [fetched, setFetched] = useState<{ hash: Uint8Array; text: string } | null>(null)
  const [failed, setFailed] = useState<Uint8Array | null>(null)
  useEffect(() => {
    if (!needsBlob || !hash || fetched?.hash === hash) return
    let live = true
    engine
      .fetchBlob(hash)
      .then((b) => b.text())
      .then((text) => {
        if (live) setFetched({ hash, text })
      })
      .catch((e) => {
        if (!live) return
        setFailed(hash)
        toastError(e, 'Loading the description')
      })
    return () => {
      live = false
    }
  }, [engine, hash, needsBlob, fetched])
  if (!ch) return { text: '', loaded: false }
  if (!needsBlob) return { text: inline ?? '', loaded: true }
  if (fetched?.hash === hash) return { text: fetched.text, loaded: true }
  return { text: '', loaded: failed === hash }
}
