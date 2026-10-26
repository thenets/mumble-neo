// Chat pictures before they go (the attach dialog prepares each one):
//
//   - a PNG, JPEG, WebP or GIF that already fits the server's live limits
//     (max_attachment_bytes, CHAT_MAX_SIDE), upright, goes out as it is
//     (after a decode, so a damaged file is refused here and not sent);
//     a GIF keeps its animation that way
//   - anything else the browser decodes (BMP, AVIF, ICO, SVG, HEIC where the
//     browser opens it, a 50 MP photo, a GIF too big to send) is decoded
//     through the avatar pipeline's loader (EXIF orientation applied, decoded
//     straight to at most the long side), then encoded at the largest size
//     and best type and quality that fit: JPEG for a photo, WebP or PNG to
//     keep transparency (chatImageFit.ts); never cropped
//   - refused, with the sentence to show, only when the browser cannot decode
//     it or even the smallest size does not fit

import { fitWithin, chatSides, convertedName, fitChatImage, sendAsIs, sizeAt, tooLargeMessage, type ChatLimits } from './chatImageFit'
import { canvas, canvasBlob, context, hasAlpha, loadImageSource, sniffFile, type AvatarSource, type SourceSizing } from './avatarUpload'
import { orientedSize, undecodableMessage, type ImageInfo } from './avatarImage'

/** What a refusal asks for instead: any picture will do. */
const CHOOSE = 'Only pictures can be sent.'

/** loadImageSource, refusing in the chat's words. */
async function open(f: File, sizing: SourceSizing, info: ImageInfo): Promise<AvatarSource> {
  try {
    return await loadImageSource(f, sizing, info)
  } catch {
    throw new Error(undecodableMessage(info, CHOOSE))
  }
}

/** The picked picture's size: as stored, turned by EXIF (else the decoded copy's). */
function picked(info: ImageInfo, src: { width: number; height: number }): { width: number; height: number } {
  if (!info.width || !info.height) return { width: src.width, height: src.height }
  return orientedSize(info.width, info.height, info.orientation)
}

/** A picture ready to upload. */
export interface PreparedImage {
  blob: Blob
  /** For the dialog and the progress line ("photo.jpg"). */
  name: string
  type: string
  width: number
  height: number
  /** Re-encoded (false: the file itself goes). */
  converted: boolean
  /** What was picked. */
  source: { name: string; format: string; width: number; height: number; size: number }
  /** An animated GIF re-encoded keeps only its first frame. */
  firstFrameOnly?: boolean
}

/** The background a transparent picture is flattened on when it ends up JPEG. */
const FLATTEN = '#ffffff'
/** Transparency is looked for on a copy at most this big. */
const ALPHA_PROBE = 512
/** Formats that may carry transparency (a JPEG never does). */
const MAY_HAVE_ALPHA = new Set(['PNG', 'WebP', 'GIF', 'AVIF', 'ICO', 'SVG', 'BMP', 'HEIC', 'HEIF', 'JPEG XL', 'TIFF', ''])

const sniffAnimated = async (f: File, info: ImageInfo): Promise<boolean> => {
  if (info.format !== 'GIF') return false
  // More than one image descriptor after the header: a crude but safe test.
  const b = new Uint8Array(await f.slice(0, Math.min(f.size, 1 << 20)).arrayBuffer())
  let frames = 0
  for (let i = 13; i < b.length - 9 && frames < 2; i++) if (b[i] === 0x21 && b[i + 1] === 0xf9 && b[i + 2] === 0x04) frames++
  return frames > 1
}

/** Make a picked file fit the server's live limits; rejects with the sentence to show. */
export async function prepareChatImage(f: File, limits: ChatLimits): Promise<PreparedImage> {
  if (limits.maxBytes <= 0) throw new Error(tooLargeMessage(limits.maxBytes))
  if (f.size === 0) throw new Error('That file is empty.')
  const info = await sniffFile(f)
  const name = f.name || 'Pasted image'
  const asIs = sendAsIs(info, f.size, limits)
  if (asIs) {
    // It decodes (a damaged file is refused here, not sent): open it small.
    const probe = await open(f, { work: (w, h) => fitWithin(w, h, 64), raster: (w, h) => fitWithin(w, h, 64) }, info)
    probe.close()
    const blob = f.type === asIs ? f : new Blob([f], { type: asIs })
    return {
      blob,
      name,
      type: asIs,
      width: info.width!,
      height: info.height!,
      converted: false,
      source: { name, format: info.format, width: info.width!, height: info.height!, size: f.size },
    }
  }

  const src = await open(f, { work: (w, h) => fitWithin(w, h, limits.maxSide), raster: (w, h) => sizeAt(w, h, Math.min(limits.maxSide, 2048)) }, info)
  const drawn = new Map<string, HTMLCanvasElement>()
  try {
    const render = (long: number, flatten: boolean) => {
      const key = `${long}/${flatten}`
      let c = drawn.get(key)
      if (!c) {
        // One canvas at a time: a 4096 px one is 64 MB.
        for (const [k, old] of drawn) {
          old.width = old.height = 0
          drawn.delete(k)
        }
        const s = sizeAt(src.width, src.height, long)
        c = canvas(s.width, s.height)
        const g = context(c)
        if (flatten) {
          g.fillStyle = FLATTEN
          g.fillRect(0, 0, s.width, s.height)
        }
        g.drawImage(src.image, 0, 0, s.width, s.height)
        drawn.set(key, c)
      }
      return c
    }
    let alpha = false
    if (MAY_HAVE_ALPHA.has(info.format)) {
      const s = sizeAt(src.width, src.height, Math.min(ALPHA_PROBE, Math.max(src.width, src.height)))
      const probe = canvas(s.width, s.height)
      context(probe).drawImage(src.image, 0, 0, s.width, s.height)
      alpha = hasAlpha(probe)
      probe.width = probe.height = 0
    }
    const sides = chatSides(src.width, src.height, limits.maxSide)
    const encode = (long: number, type: string, q?: number) => canvasBlob(render(long, alpha && type === 'image/jpeg'), type, q)
    const fit = await fitChatImage(encode, limits.maxBytes, alpha, sides)
    if (!fit) throw new Error(tooLargeMessage(limits.maxBytes))
    const out = sizeAt(src.width, src.height, fit.px)
    const animated = await sniffAnimated(f, info)
    return {
      blob: fit.blob,
      name: convertedName(name, fit.type),
      type: fit.type,
      width: out.width,
      height: out.height,
      converted: true,
      source: { name, format: info.format || 'image', ...picked(info, src), size: f.size },
      ...(animated ? { firstFrameOnly: true } : {}),
    }
  } finally {
    for (const c of drawn.values()) c.width = c.height = 0
    src.close()
  }
}
