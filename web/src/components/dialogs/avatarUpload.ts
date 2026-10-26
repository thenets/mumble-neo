// Your avatar's pipeline, shared by the avatar dialog (crop, then Upload) and
// the voice bar's photo menu (pick a file, centre crop, upload at once): read
// the image, crop it square, downscale to 128 px WebP (PNG when the browser
// cannot encode WebP) on a canvas, refuse it over the server's
// maxAvatarBytes, and upload with putBlob('avatar'). Removing it is
// userState.resetAvatar. Outcomes are toasts, as the dialog has always shown
// them.

import type { Engine } from '../../contracts/engine'
import { toast, toastError, toastResult } from '../Toast'
import type { ErrorContext } from './resultText'

export const AVATAR_SIZE = 128
export const MAX_ZOOM = 4

export interface Crop {
  /** Zoom ≥ 1: 1 = the short side fills the square. */
  zoom: number
  /** Centre of the crop in image pixels. */
  cx: number
  cy: number
}

/** Clamp a crop so the square stays inside the image (pure; tested). */
export function clampCrop(c: Crop, w: number, h: number): Crop {
  const zoom = Math.min(MAX_ZOOM, Math.max(1, c.zoom))
  const side = Math.min(w, h) / zoom
  const half = side / 2
  return { zoom, cx: Math.min(w - half, Math.max(half, c.cx)), cy: Math.min(h - half, Math.max(half, c.cy)) }
}

/** The source square [sx, sy, side] for a crop. */
export function cropRect(c: Crop, w: number, h: number): { sx: number; sy: number; side: number } {
  const k = clampCrop(c, w, h)
  const side = Math.min(w, h) / k.zoom
  return { sx: k.cx - side / 2, sy: k.cy - side / 2, side }
}

/** The largest centred square: what a picked image starts as. */
export function centreCrop(w: number, h: number): Crop {
  return { zoom: 1, cx: w / 2, cy: h / 2 }
}

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality))
}

/** Render the crop to size×size and encode (WebP, falling back to PNG). */
export async function encodeAvatar(img: CanvasImageSource, w: number, h: number, crop: Crop, size = AVATAR_SIZE): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  const g = canvas.getContext('2d')
  if (!g) throw new Error('Canvas is unavailable.')
  g.imageSmoothingEnabled = true
  g.imageSmoothingQuality = 'high'
  const { sx, sy, side } = cropRect(crop, w, h)
  g.drawImage(img, sx, sy, side, side, 0, 0, size, size)
  const webp = await canvasBlob(canvas, 'image/webp', 0.86)
  if (webp && webp.type === 'image/webp') return webp
  const png = await canvasBlob(canvas, 'image/png')
  if (!png) throw new Error('Could not encode the image.')
  return png
}

/** Load a picked file as an image; rejects with the sentence to show. */
export function readImage(f: File): Promise<HTMLImageElement> {
  if (!f.type.startsWith('image/')) return Promise.reject(new Error('Choose an image file.'))
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(f)
    const el = new Image()
    el.onload = () => {
      URL.revokeObjectURL(url)
      resolve(el)
    }
    el.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('That image could not be read.'))
    }
    el.src = url
  })
}

/** Encode the crop and upload it as your avatar. True once the server has it; failures are toasted. */
export async function uploadAvatar(engine: Pick<Engine, 'putBlob'>, img: HTMLImageElement, crop: Crop, maxBytes: number): Promise<boolean> {
  try {
    const blob = await encodeAvatar(img, img.naturalWidth, img.naturalHeight, crop)
    if (maxBytes && blob.size > maxBytes) {
      toast(`The image is ${Math.ceil(blob.size / 1024)} KiB; the server allows ${Math.floor(maxBytes / 1024)} KiB.`, { kind: 'error' })
      return false
    }
    await engine.putBlob('avatar', new Uint8Array(await blob.arrayBuffer()), blob.type)
    toast('Avatar updated.', { kind: 'success' })
    return true
  } catch (e) {
    toastError(e, 'Uploading the avatar')
    return false
  }
}

/** The voice bar's direct pick: the file, centre-cropped, uploaded. */
export async function uploadAvatarFile(engine: Pick<Engine, 'putBlob'>, f: File, maxBytes: number): Promise<boolean> {
  let img: HTMLImageElement
  try {
    img = await readImage(f)
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e), { kind: 'error' })
    return false
  }
  return uploadAvatar(engine, img, centreCrop(img.naturalWidth, img.naturalHeight), maxBytes)
}

/** Clear your avatar (back to initials). True on success; a refusal is toasted. */
export async function removeAvatar(engine: Pick<Engine, 'send'>, ctx?: ErrorContext): Promise<boolean> {
  const r = await engine.send({ type: 'userState', resetAvatar: true })
  return toastResult(r, 'Removing the avatar', { ...(ctx ? { ctx } : {}), success: 'Avatar removed.' })
}
