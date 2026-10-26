// Your avatar's pipeline, behind the avatar dialog (every way in: Settings >
// Profile, the Server menu, the voice bar's photo menu with the picked file):
//
//   - open: any image the browser decodes (PNG, JPEG, WebP, GIF's first
//     frame, AVIF, BMP, ICO), EXIF orientation applied, decoded straight to a
//     working copy of at most WORK_SHORT on its short side (createImageBitmap
//     with resizeWidth/Height, from the size the header states, so a 50 MP
//     photo never sits in memory at full size); SVG rasterised; anything else
//     (HEIC on Chrome, TIFF, RAW) refused with a sentence naming the format
//   - encode: the square crop at up to AVATAR_SIZE in the best type the
//     server takes (WebP, else PNG for transparency, JPEG flattened on white
//     for a photo), quality then size stepped down until it fits the live
//     max_avatar_bytes (avatarImage.ts fitAvatar); transparency is kept down
//     to 128 px before a picture is flattened
//   - upload with putBlob('avatar'); remove with userState.resetAvatar
//
// Outcomes are toasts, as the dialog has always shown them.

import type { Engine } from '../../contracts/engine'
import { toast, toastError, toastResult } from '../Toast'
import {
  AVATAR_TYPES,
  cropRect,
  fitAvatar,
  fitPasses,
  keepsAlpha,
  orientedSize,
  outputSizes,
  rasterSize,
  sniffImage,
  tooSmallMessage,
  undecodableMessage,
  workingSize,
  type Crop,
  type ImageInfo,
} from './avatarImage'
import type { ErrorContext } from './resultText'

/** The bytes read to sniff a file: a JPEG's EXIF block (≤ 64 KB) and frame header are in it. */
const HEAD_BYTES = 256 << 10
/** The background a transparent picture is flattened on when the type has no alpha. */
const FLATTEN = '#ffffff'

/** A decoded picture, oriented, at its working size. */
export interface AvatarSource {
  image: CanvasImageSource
  width: number
  height: number
  /** The format it was read as ("JPEG"), for the readout. */
  format: string
  close(): void
}

export interface AvatarResult {
  blob: Blob
  /** The side, px. */
  px: number
  type: string
}

export function canvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return c
}

export function context(c: HTMLCanvasElement): CanvasRenderingContext2D {
  const g = c.getContext('2d')
  if (!g) throw new Error('Canvas is unavailable.')
  g.imageSmoothingEnabled = true
  g.imageSmoothingQuality = 'high'
  return g
}

/** The size to decode a w×h picture at (scaled: smaller than stored), and the size to rasterise a vector at. */
export interface SourceSizing {
  work: (w: number, h: number) => { width: number; height: number; scaled: boolean }
  raster: (w: number, h: number) => { width: number; height: number }
}

const AVATAR_SIZING: SourceSizing = { work: workingSize, raster: rasterSize }

async function fromBitmap(f: File, info: ImageInfo, sizing: SourceSizing): Promise<AvatarSource> {
  if (typeof createImageBitmap !== 'function') throw new Error('no createImageBitmap')
  const opts: ImageBitmapOptions = { imageOrientation: 'from-image' }
  if (info.width && info.height) {
    // The resize applies to the oriented picture.
    const o = orientedSize(info.width, info.height, info.orientation)
    const t = sizing.work(o.width, o.height)
    if (t.scaled) Object.assign(opts, { resizeWidth: t.width, resizeHeight: t.height, resizeQuality: 'high' })
  }
  let bmp = await createImageBitmap(f, opts)
  // The header did not say (AVIF, ICO), or lied: scale the decoded copy.
  const t = sizing.work(bmp.width, bmp.height)
  if (t.scaled) {
    const small = await createImageBitmap(bmp, { resizeWidth: t.width, resizeHeight: t.height, resizeQuality: 'high' })
    bmp.close()
    bmp = small
  }
  const b = bmp
  return { image: b, width: b.width, height: b.height, format: info.format, close: () => b.close() }
}

/** Through an <img>: SVG (rasterised at WORK_SHORT), and what createImageBitmap refused but the element opens (HEIC in Safari). */
async function fromElement(f: File, info: ImageInfo, sizing: SourceSizing): Promise<AvatarSource> {
  const url = URL.createObjectURL(f)
  try {
    const el = new Image()
    el.decoding = 'async'
    el.src = url
    await el.decode()
    let w = el.naturalWidth
    let h = el.naturalHeight
    if (!w || !h) {
      // An SVG with neither width/height nor a viewBox.
      if (!info.svg) throw new Error('no size')
      w = h = 1
    }
    const t = info.svg ? sizing.raster(w, h) : sizing.work(w, h)
    const c = canvas(t.width, t.height)
    context(c).drawImage(el, 0, 0, t.width, t.height)
    return { image: c, width: c.width, height: c.height, format: info.format || 'image', close: () => void (c.width = c.height = 0) }
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** What a file is, from its first bytes (sniffImage). */
export async function sniffFile(f: File): Promise<ImageInfo> {
  return sniffImage(new Uint8Array(await f.slice(0, HEAD_BYTES).arrayBuffer()), f.name, f.type)
}

/**
 * Open a file as a picture, oriented, decoded at sizing.work (SVG
 * rasterised at sizing.raster); rejects with the sentence to show. The avatar
 * dialog and the chat attachments share it.
 */
export async function loadImageSource(f: File, sizing: SourceSizing, sniffed?: ImageInfo): Promise<AvatarSource> {
  if (f.size === 0) throw new Error('That file is empty.')
  const info = sniffed ?? (await sniffFile(f))
  if (!info.svg) {
    try {
      return await fromBitmap(f, info, sizing)
    } catch {
      // The element may still open it.
    }
  }
  try {
    return await fromElement(f, info, sizing)
  } catch {
    throw new Error(undecodableMessage(info))
  }
}

/** Open a picked file as a picture for the avatar crop; rejects with the sentence to show. */
export function loadAvatarSource(f: File): Promise<AvatarSource> {
  return loadImageSource(f, AVATAR_SIZING)
}

export function canvasBlob(c: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => c.toBlob(resolve, type, quality))
}

export function hasAlpha(c: HTMLCanvasElement): boolean {
  const d = context(c).getImageData(0, 0, c.width, c.height).data
  for (let i = 3; i < d.length; i += 4) if (d[i]! < 255) return true
  return false
}

/**
 * The crop, encoded to fit maxBytes: the largest side and best type and
 * quality that do (fitAvatar). Rejects with the sentence to show when even
 * the smallest does not.
 */
export async function encodeAvatar(src: AvatarSource, crop: Crop, maxBytes: number): Promise<AvatarResult> {
  if (maxBytes <= 0) throw new Error(tooSmallMessage(maxBytes))
  const { sx, sy, side } = cropRect(crop, src.width, src.height)
  const drawn = new Map<string, HTMLCanvasElement>()
  const render = (px: number, flatten: boolean) => {
    const key = `${px}/${flatten}`
    let c = drawn.get(key)
    if (!c) {
      c = canvas(px, px)
      const g = context(c)
      if (flatten) {
        g.fillStyle = FLATTEN
        g.fillRect(0, 0, px, px)
      }
      g.drawImage(src.image, sx, sy, side, side, 0, 0, px, px)
      drawn.set(key, c)
    }
    return c
  }
  const sizes = outputSizes(side)
  const alpha = hasAlpha(render(sizes[0]!, false))
  const encode = (px: number, type: string, q?: number) => canvasBlob(render(px, alpha && !keepsAlpha(type)), type, q)
  let fit = null
  for (const [types, sides] of fitPasses(AVATAR_TYPES, alpha, sizes)) {
    fit = await fitAvatar(encode, maxBytes, types, sides)
    if (fit) break
  }
  for (const c of drawn.values()) c.width = c.height = 0
  if (!fit) throw new Error(tooSmallMessage(maxBytes))
  return { blob: fit.blob, px: fit.px, type: fit.type }
}

/** Upload an encoded avatar. True once the server has it; failures are toasted. */
export async function uploadAvatar(engine: Pick<Engine, 'putBlob'>, r: AvatarResult, maxBytes: number): Promise<boolean> {
  // Never send what the server refuses: its types, its live limit.
  if (!AVATAR_TYPES.includes(r.blob.type) || r.blob.size > maxBytes) {
    toast(tooSmallMessage(maxBytes), { kind: 'error' })
    return false
  }
  try {
    await engine.putBlob('avatar', new Uint8Array(await r.blob.arrayBuffer()), r.blob.type)
    toast('Avatar updated.', { kind: 'success' })
    return true
  } catch (e) {
    toastError(e, 'Uploading the avatar')
    return false
  }
}

/** Clear your avatar (back to initials). True on success; a refusal is toasted. */
export async function removeAvatar(engine: Pick<Engine, 'send'>, ctx?: ErrorContext): Promise<boolean> {
  const r = await engine.send({ type: 'userState', resetAvatar: true })
  return toastResult(r, 'Removing the avatar', { ...(ctx ? { ctx } : {}), success: 'Avatar removed.' })
}

/** The file picker's accept: every image, plus the extensions some systems give no image/ type. */
export const AVATAR_ACCEPT = 'image/*,.heic,.heif,.avif,.jxl,.svg,.ico,.bmp,.tif,.tiff'
