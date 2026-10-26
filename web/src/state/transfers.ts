// Pictures moving through the chat, for the inline progress items
// (components/ChatTransfers.tsx):
//
//   - outgoing: a message's pictures uploading (putBlob('attachment') with
//     progress, one after another), then the message itself; the item is
//     replaced by the message once the server took it, can be cancelled
//     (the upload stream is aborted), and on a failure says why and offers
//     Try again
//   - incoming: how far each attachment download has got, by hash (fed by
//     Avatar.tsx retainBlob), so a message's picture shows "Receiving … from
//     …" until it arrives; a cancelled one is remembered so it can be fetched
//     again on demand

import type { BlobProgress } from '../contracts/engine'
import type { AppEngine } from '../engineFactory'
import type { PreparedImage } from '../components/dialogs/chatImage'
import { createStore, useStore } from './store'

export interface OutgoingTransfer {
  id: number
  /** Where it goes ("#Lobby", "@Alice"). */
  to: string
  names: string[]
  total: number
  done: number
  phase: 'sending' | 'posting' | 'failed'
  error?: string
  /** When the bytes started moving (ms), for the speed and time left. */
  startedAt: number
}

interface Job {
  engine: AppEngine
  images: readonly PreparedImage[]
  post: (hashes: Uint8Array[]) => Promise<boolean>
  ctl: AbortController
}

export const outgoingStore = createStore<readonly OutgoingTransfer[]>([])
const jobs = new Map<number, Job>()
let nextId = 1

export const useOutgoing = (): readonly OutgoingTransfer[] => useStore(outgoingStore, (s) => s)

function update(id: number, f: (t: OutgoingTransfer) => OutgoingTransfer): void {
  outgoingStore.set((l) => l.map((t) => (t.id === id ? f(t) : t)))
}

function remove(id: number): void {
  jobs.delete(id)
  outgoingStore.set((l) => l.filter((t) => t.id !== id))
}

const isAbort = (e: unknown) => (e as { name?: unknown } | null)?.name === 'AbortError'

async function run(id: number): Promise<void> {
  const job = jobs.get(id)
  if (!job) return
  const { engine, images, ctl } = job
  update(id, (t) => {
    const { error: _, ...rest } = t
    return { ...rest, phase: 'sending', done: 0, startedAt: Date.now() }
  })
  const hashes: Uint8Array[] = []
  let base = 0
  try {
    for (const img of images) {
      const bytes = new Uint8Array(await img.blob.arrayBuffer())
      const at = base
      hashes.push(
        await engine.putBlob('attachment', bytes, img.type, undefined, {
          signal: ctl.signal,
          onProgress: (p: BlobProgress) => update(id, (t) => ({ ...t, done: at + Math.min(p.done, img.blob.size) })),
        }),
      )
      base += img.blob.size
      update(id, (t) => ({ ...t, done: base }))
    }
    if (ctl.signal.aborted) return remove(id)
    update(id, (t) => ({ ...t, phase: 'posting' }))
    if (await job.post(hashes)) remove(id)
    else update(id, (t) => ({ ...t, phase: 'failed', error: 'The message was not sent.' }))
  } catch (e) {
    if (isAbort(e) || ctl.signal.aborted) return remove(id)
    const msg = e instanceof Error ? e.message : String(e)
    update(id, (t) => ({ ...t, phase: 'failed', error: msg || 'The upload failed.' }))
  }
}

/** Upload the pictures, then post: the item shows in the chat until the message is out. Returns the item's id. */
export function startSending(engine: AppEngine, images: readonly PreparedImage[], to: string, post: (hashes: Uint8Array[]) => Promise<boolean>): number {
  const id = nextId++
  jobs.set(id, { engine, images, post, ctl: new AbortController() })
  const total = images.reduce((n, i) => n + i.blob.size, 0)
  outgoingStore.set((l) => [...l, { id, to, names: images.map((i) => i.name), total, done: 0, phase: 'sending', startedAt: Date.now() }])
  void run(id)
  return id
}

/** Cancel: the upload stops and the item goes (nothing is sent). */
export function cancelSending(id: number): void {
  const job = jobs.get(id)
  job?.ctl.abort()
  remove(id)
}

/** Try a failed item again, from the start. */
export function retrySending(id: number): void {
  const job = jobs.get(id)
  if (!job) return
  job.ctl = new AbortController()
  void run(id)
}

/** Every item goes (the chat went away: a disconnect). In-flight uploads are cancelled. */
export function clearSending(): void {
  for (const j of jobs.values()) j.ctl.abort()
  jobs.clear()
  outgoingStore.set([])
}

// ─── incoming ──────────────────────────────────────────────────────────────

export interface IncomingProgress extends BlobProgress {
  startedAt: number
}

/** Downloads in progress by hash (hex); `cancelled` lists the ones stopped by hand. */
export const incomingStore = createStore<{ progress: ReadonlyMap<string, IncomingProgress>; cancelled: ReadonlySet<string> }>({
  progress: new Map(),
  cancelled: new Set(),
})

export function reportIncoming(hex: string, p: BlobProgress | null): void {
  incomingStore.set((s) => {
    const progress = new Map(s.progress)
    if (p) progress.set(hex, { ...p, startedAt: s.progress.get(hex)?.startedAt ?? Date.now() })
    else progress.delete(hex)
    return { ...s, progress }
  })
}

export function markCancelled(hex: string, on: boolean): void {
  incomingStore.set((s) => {
    if (s.cancelled.has(hex) === on) return s
    const cancelled = new Set(s.cancelled)
    if (on) cancelled.add(hex)
    else cancelled.delete(hex)
    return { ...s, cancelled }
  })
}

export const useIncoming = (hex: string): IncomingProgress | null => useStore(incomingStore, (s) => s.progress.get(hex) ?? null)
export const useCancelled = (hex: string): boolean => useStore(incomingStore, (s) => s.cancelled.has(hex))
