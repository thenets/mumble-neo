// The words and numbers on the chat's transfer items (ChatTransfers.tsx):
// the design's file-copy progress ("Copying 24 items (1.2 GB)", "About 20
// seconds remaining", "1.4 MB of 6.4 MB · 820 KB/s"). Pure.

import { formatBytes } from './dialogs/attachModel'

/** Whole percent of done/total (0 when the size is unknown), at most 100. */
export function percent(done: number, total: number): number {
  if (total <= 0) return 0
  return Math.min(100, Math.floor((done / total) * 100))
}

/** "Sending photo.jpg (1.2 MB)", "Sending 3 images (4.1 MB)". */
export function sendingTitle(names: readonly string[], total: number): string {
  const what = names.length === 1 ? names[0]! : `${names.length} images`
  return `Sending ${what} (${formatBytes(total)})`
}

/** "Receiving image-ab12cd34.png from jonas" ("a picture" before its type is known). */
export function receivingTitle(name: string | null, from: string): string {
  return `Receiving ${name ?? 'a picture'} from ${from}`
}

/** "1.4 MB of 6.4 MB", then " · 820 KB/s" once there is a second to measure. */
export function progressDetail(done: number, total: number, elapsedMs: number): string {
  const head = `${formatBytes(done)} of ${formatBytes(total)}`
  if (elapsedMs < 1000 || done <= 0) return head
  return `${head} · ${formatBytes(Math.round(done / (elapsedMs / 1000)))}/s`
}

/** "About 20 seconds remaining", from the average speed so far. */
export function remainingLabel(done: number, total: number, elapsedMs: number): string {
  if (total > 0 && done >= total) return 'Waiting for the server to take it…'
  if (done <= 0 || elapsedMs < 300) return 'Working out the time left…'
  const secs = ((total - done) / done) * (elapsedMs / 1000)
  if (secs < 90) {
    const s = Math.max(1, Math.round(secs))
    return `About ${s} ${s === 1 ? 'second' : 'seconds'} remaining`
  }
  const m = Math.round(secs / 60)
  return `About ${m} minutes remaining`
}
