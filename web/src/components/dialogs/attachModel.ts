// Files offered to the chat (pasted into the composer, dropped on the
// conversation window, picked with the paperclip): which files a paste or a
// drop carries, whether each one can go out as an attachment (the server's
// raster types and size limit, its 16 per message), and the list the
// confirmation dialog edits. Pure; AttachDialog and FileDrop use it.

/** The raster types the server takes as attachments (session/blob_server.go). */
export const ATTACHMENT_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/** Attachments in one message (state/handle_text.go maxAttachments). */
export const MAX_ATTACHMENTS = 16

/** What a ClipboardEvent's clipboardData or a DragEvent's dataTransfer offers (a DataTransfer, or a test double). */
export interface TransferLike {
  readonly files?: ArrayLike<File> | null
  readonly items?: ArrayLike<{ readonly kind: string; getAsFile(): File | null }> | null
  readonly types?: ArrayLike<string> | null
}

/** The files a paste or a drop carries ([] for text, links and HTML). */
export function transferFiles(dt: TransferLike | null | undefined): File[] {
  if (!dt) return []
  const files = dt.files ? Array.from(dt.files) : []
  if (files.length) return files
  // Some browsers leave .files empty on paste and list the files only as items.
  const out: File[] = []
  for (const it of Array.from(dt.items ?? [])) {
    if (it.kind !== 'file') continue
    const f = it.getAsFile()
    if (f) out.push(f)
  }
  return out
}

/**
 * Whether a drag carries files. While it is still over the page the files
 * themselves are hidden; only the "Files" type (and file items) say so.
 * Dragged text and links carry neither.
 */
export function carriesFiles(dt: TransferLike | null | undefined): boolean {
  if (!dt) return false
  if (Array.from(dt.types ?? []).includes('Files')) return true
  return Array.from(dt.items ?? []).some((it) => it.kind === 'file')
}

/** Why this file cannot be attached (the attach button's wording), or null. */
export function attachmentError(file: Pick<File, 'type' | 'size'>, maxBytes: number): string | null {
  if (!ATTACHMENT_TYPES.includes(file.type)) return 'Only PNG, JPEG, WebP and GIF images can be attached.'
  if (file.size === 0) return 'This file is empty.'
  if (file.size > maxBytes) return `Attachments are limited to ${Math.floor(maxBytes / 1024)} KB.`
  return null
}

/** Why the offer as a whole cannot be sent (attachments off, too many files), or null. */
export function offerError(count: number, maxBytes: number): string | null {
  if (maxBytes <= 0) return 'This server does not take attachments.'
  if (count > MAX_ATTACHMENTS) return `A message takes at most ${MAX_ATTACHMENTS} images. Remove ${count - MAX_ATTACHMENTS} to send the rest.`
  return null
}

/** True when every file can go out in one message. */
export function canSendFiles(files: readonly Pick<File, 'type' | 'size'>[], maxBytes: number): boolean {
  return files.length > 0 && offerError(files.length, maxBytes) === null && files.every((f) => attachmentError(f, maxBytes) === null)
}

/** The list without its i-th entry (the dialog's Remove). */
export function removeAt<T>(list: readonly T[], i: number): T[] {
  return list.filter((_, j) => j !== i)
}

/** Whether the dialog tries a picture for it (anything else gets a file icon). */
export function previewable(file: Pick<File, 'type'>): boolean {
  return file.type.startsWith('image/')
}

/** "512 bytes", "12 KB", "1.5 MB". */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} ${n === 1 ? 'byte' : 'bytes'}`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  const mb = n / (1024 * 1024)
  return `${mb < 10 ? mb.toFixed(1).replace(/\.0$/, '') : Math.round(mb)} MB`
}
