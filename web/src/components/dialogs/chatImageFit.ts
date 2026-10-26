// The chat image pipeline's arithmetic (chatImage.ts does the decoding and
// encoding): which pictures go out exactly as they are, the sizes a picture
// that does not is tried at (the aspect kept, its long side never past the
// limit, three quarters smaller each step), the output type, and the fit
// under the server's live max_attachment_bytes. Pure, so it is tested
// without a browser. The quality search is the avatar's (avatarImage.ts
// fitAvatar), with "px" meaning the long side; chat pictures are not cropped.

import { fitAvatar, type Encoded, type Encoder, type Fit, type ImageInfo } from './avatarImage'
import { formatBytes } from './attachModel'

/**
 * The longest side a chat picture is sent at. The server bounds attachments
 * by bytes only (max_attachment_bytes); this keeps a 50 MP photo from going
 * out at a size no screen shows, and inside every browser's canvas limits.
 */
export const CHAT_MAX_SIDE = 4096
/** The smallest long side tried before giving up. */
export const CHAT_MIN_SIDE = 256
/** Each step down is this much of the one before. */
export const CHAT_STEP = 0.75

/** The types the server takes as attachments, by the name sniffImage gives them. */
const SENDABLE: Record<string, string> = { PNG: 'image/png', JPEG: 'image/jpeg', WebP: 'image/webp', GIF: 'image/gif' }

export interface ChatLimits {
  /** The server's live max_attachment_bytes (0: attachments are off). */
  maxBytes: number
  /** The longest side, px. */
  maxSide: number
}

/**
 * The type to send the file as, unchanged, or null when it has to be
 * converted: a type the server takes, its stated size within maxSide, under
 * maxBytes, and upright (a JPEG turned by EXIF is re-encoded upright, as not
 * every viewer honours the tag). A GIF sent this way keeps its animation.
 */
export function sendAsIs(info: ImageInfo, size: number, limits: ChatLimits): string | null {
  const type = SENDABLE[info.format]
  if (!type || size <= 0 || size > limits.maxBytes) return null
  if (!info.width || !info.height || Math.max(info.width, info.height) > limits.maxSide) return null
  if (info.orientation !== undefined && info.orientation > 1) return null
  return type
}

/** w×h scaled down (never up) so its long side is at most maxSide. */
export function fitWithin(w: number, h: number, maxSide: number): { width: number; height: number; scaled: boolean } {
  const s = Math.min(1, maxSide / Math.max(w, h))
  if (s >= 1) return { width: w, height: h, scaled: false }
  return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)), scaled: true }
}

/** w×h at a long side of `long`, aspect kept. */
export function sizeAt(w: number, h: number, long: number): { width: number; height: number } {
  const s = long / Math.max(w, h)
  return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) }
}

/** The long sides to try, largest first: the picture's own (at most maxSide), then CHAT_STEP smaller down to CHAT_MIN_SIDE. */
export function chatSides(w: number, h: number, maxSide: number): number[] {
  const first = Math.max(1, Math.min(maxSide, Math.max(w, h)))
  const out = [first]
  for (let s = Math.round(first * CHAT_STEP); s >= CHAT_MIN_SIDE; s = Math.round(s * CHAT_STEP)) out.push(s)
  return out
}

/**
 * The fit's passes, [types, sides] each. A photo: JPEG (every viewer and
 * file manager opens it; WebP when the browser has no JPEG encoder). A
 * transparent picture: WebP (small, keeps alpha), else PNG, at every size;
 * flattened to JPEG only if neither fits even the smallest.
 */
export function chatPasses(alpha: boolean, sides: readonly number[]): [string[], number[]][] {
  if (!alpha) return [[['image/jpeg', 'image/webp'], [...sides]]]
  return [
    [['image/webp', 'image/png'], [...sides]],
    [['image/jpeg'], [...sides]],
  ]
}

/** The best encoding under maxBytes over chatPasses (fitAvatar per pass), or null when nothing fits. */
export async function fitChatImage<B extends Encoded>(encode: Encoder<B>, maxBytes: number, alpha: boolean, sides: readonly number[]): Promise<Fit<B> | null> {
  if (maxBytes <= 0) return null
  for (const [types, s] of chatPasses(alpha, sides)) {
    const fit = await fitAvatar(encode, maxBytes, types, s)
    if (fit) return fit
  }
  return null
}

/** Why a picture cannot go, with the limit. */
export function tooLargeMessage(maxBytes: number): string {
  if (maxBytes <= 0) return 'This server does not take attachments.'
  return `This picture does not fit the server’s ${formatBytes(maxBytes)} limit, even made smaller.`
}

/** "WebP", "JPEG", "PNG", "GIF". */
export function chatTypeLabel(type: string): string {
  return type === 'image/webp' ? 'WebP' : type === 'image/jpeg' ? 'JPEG' : type === 'image/png' ? 'PNG' : type === 'image/gif' ? 'GIF' : type
}

/** The file name a converted picture is shown with: the original's, with the new type's extension ("photo.heic" → "photo.jpg"). */
export function convertedName(name: string, type: string): string {
  const ext = type === 'image/jpeg' ? 'jpg' : type === 'image/webp' ? 'webp' : type === 'image/png' ? 'png' : 'gif'
  const base = name.replace(/\.[a-z0-9]{1,5}$/i, '') || 'image'
  return `${base}.${ext}`
}
