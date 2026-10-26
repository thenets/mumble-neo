// The photo viewer's pure parts (PhotoViewer.tsx draws them): the pictures of
// a conversation in message order and stepping through them (prev / next and
// the slide show wrap around), the fit / zoom / pan maths with rotation, and
// the labels of the Info pane.
//
// Geometry: the stage is the box the picture sits in; the picture is centred
// in it, offset by `pan` (stage pixels, from the centre) and rotated about its
// own centre in quarter turns. `zoom` null means "fit": as large as fits the
// stage less a margin, never above 100 %.

import type { ChatLine } from '../../contracts/domain'

/** Smallest and largest display size (the slider's 10–800 %). */
export const ZOOM_MIN = 0.1
export const ZOOM_MAX = 8
/** One + / - key press or wheel notch. */
export const ZOOM_STEP = 1.25
export const WHEEL_STEP = 1.15
/** Space kept around a fitted picture, per side. */
export const FIT_MARGIN = 24
/** The slide show's pace. */
export const SLIDE_MS = 3000

export interface Size {
  w: number
  h: number
}

export interface Point {
  x: number
  y: number
}

export interface View {
  /** Display scale; null = fit to the stage. */
  zoom: number | null
  /** Degrees, a multiple of 90 (negative = counterclockwise). */
  rot: number
  pan: Point
}

export const FIT_VIEW: View = { zoom: null, rot: 0, pan: { x: 0, y: 0 } }

/** The picture's footprint once rotated: a quarter turn swaps its sides. */
export function rotatedSize(img: Size, rot: number): Size {
  return ((rot % 180) + 180) % 180 === 90 ? { w: img.h, h: img.w } : img
}

/** The fitted scale: the whole picture in the stage less the margin, never upscaled. */
export function fitScale(img: Size, stage: Size, rot: number): number {
  const r = rotatedSize(img, rot)
  if (r.w <= 0 || r.h <= 0) return 1
  const s = Math.min(1, (stage.w - 2 * FIT_MARGIN) / r.w, (stage.h - 2 * FIT_MARGIN) / r.h)
  return s > 0 ? s : Math.min(1, ZOOM_MIN)
}

export function clampZoom(z: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z))
}

/** The scale a view draws at. */
export function scaleOf(view: View, img: Size, stage: Size): number {
  return view.zoom ?? fitScale(img, stage, view.rot)
}

/** Only a picture larger than the stage moves, and only until its edge meets the stage's. */
export function clampPan(pan: Point, img: Size, scale: number, rot: number, stage: Size): Point {
  const r = rotatedSize(img, rot)
  const mx = Math.max(0, (r.w * scale - stage.w) / 2)
  const my = Math.max(0, (r.h * scale - stage.h) / 2)
  return { x: Math.min(mx, Math.max(-mx, pan.x)), y: Math.min(my, Math.max(-my, pan.y)) }
}

/** True when dragging would move the picture (it is larger than the stage somewhere). */
export function pannable(img: Size, scale: number, rot: number, stage: Size): boolean {
  const r = rotatedSize(img, rot)
  return r.w * scale > stage.w + 0.5 || r.h * scale > stage.h + 0.5
}

/**
 * Zoom to `next` keeping the picture point under `at` (stage pixels from the
 * centre; omit for the centre) where it is. Landing on the fitted scale
 * returns to fit, which also recentres.
 */
export function zoomTo(view: View, next: number, img: Size, stage: Size, at: Point = { x: 0, y: 0 }): View {
  const fit = fitScale(img, stage, view.rot)
  const from = scaleOf(view, img, stage)
  const to = clampZoom(next)
  if (Math.abs(to - fit) < 0.005) return { ...view, zoom: null, pan: { x: 0, y: 0 } }
  const k = to / from
  const pan = { x: at.x - (at.x - view.pan.x) * k, y: at.y - (at.y - view.pan.y) * k }
  return { ...view, zoom: to, pan: clampPan(pan, img, to, view.rot, stage) }
}

/** Fit ↔ actual size (the Fit button, double-click, and 0 for fit). */
export function toggleFit(view: View, img: Size, stage: Size): View {
  return view.zoom === null ? zoomTo(view, 1, img, stage) : { ...view, zoom: null, pan: { x: 0, y: 0 } }
}

/** A quarter turn (dir 1 clockwise, -1 counterclockwise); the picture fits again. */
export function rotate(view: View, dir: 1 | -1): View {
  return { zoom: null, rot: view.rot + 90 * dir, pan: { x: 0, y: 0 } }
}

/** Move by a drag delta, clamped. */
export function panBy(view: View, d: Point, img: Size, stage: Size): View {
  const scale = scaleOf(view, img, stage)
  return { ...view, pan: clampPan({ x: view.pan.x + d.x, y: view.pan.y + d.y }, img, scale, view.rot, stage) }
}

/** The label that flashes on the stage ("Fit · 42%", "100%"). */
export function zoomLabel(view: View, img: Size, stage: Size): string {
  const pct = Math.round(scaleOf(view, img, stage) * 100)
  return view.zoom === null ? `Fit · ${pct}%` : `${pct}%`
}

/* ── The conversation's pictures ─────────────────────────────────────────── */

/** One attachment of one chat line. `key` is stable across renders ("<line id>:<index>"). */
export interface PhotoRef {
  key: string
  line: ChatLine
  index: number
  hash: Uint8Array
}

export function photoKey(lineId: number, index: number): string {
  return `${lineId}:${index}`
}

/** Every attachment in the log, in message order (the log is the conversation shown). */
export function conversationPhotos(lines: readonly ChatLine[]): PhotoRef[] {
  const out: PhotoRef[] = []
  for (const line of lines) {
    if (line.scope === 'system' || !line.attachments) continue
    line.attachments.forEach((hash, index) => out.push({ key: photoKey(line.id, index), line, index, hash }))
  }
  return out
}

/** The picture `delta` steps from `key`, wrapping at both ends; null when `key` is gone. */
export function stepPhoto(list: readonly PhotoRef[], key: string, delta: number): string | null {
  const i = list.findIndex((p) => p.key === key)
  if (i < 0 || !list.length) return null
  return list[(((i + delta) % list.length) + list.length) % list.length]!.key
}

/** The slide show's next picture, or null when there is nothing to move to. */
export function nextSlide(list: readonly PhotoRef[], key: string): string | null {
  if (list.length < 2) return null
  return stepPhoto(list, key, 1)
}

/** "2 of 5 pictures in this conversation". */
export function positionLabel(list: readonly PhotoRef[], key: string): string {
  const i = list.findIndex((p) => p.key === key)
  const n = list.length
  return i < 0 ? '' : `${i + 1} of ${n} ${n === 1 ? 'picture' : 'pictures'} in this conversation`
}

/* ── Labels ─────────────────────────────────────────────────────────────── */

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }
const TYPE: Record<string, string> = { 'image/png': 'PNG image', 'image/jpeg': 'JPEG image', 'image/gif': 'GIF image', 'image/webp': 'WebP image' }

/**
 * The name a picture is shown and saved under. Attachments carry no file
 * name on the wire (only the blob hash), so it is made from the hash: the
 * same picture always gets the same name.
 */
export function photoFileName(hash: Uint8Array, mime: string): string {
  let hex = ''
  for (const b of hash.subarray(0, 4)) hex += b.toString(16).padStart(2, '0')
  return `image-${hex || 'attachment'}.${EXT[mime] ?? 'bin'}`
}

/** "PNG image"; null for a type the viewer does not name. */
export function typeLabel(mime: string): string | null {
  return TYPE[mime] ?? null
}

/** "412 KB" (KB = 1024 bytes, as the attachment limit is shown). */
export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** "Today, 9:05 PM", "Yesterday, 9:05 PM", or the date. */
export function whenLabel(at: number, now = Date.now()): string {
  const d = new Date(at)
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const day = d.toDateString()
  if (day === new Date(now).toDateString()) return `Today, ${time}`
  if (day === new Date(now - 86_400_000).toDateString()) return `Yesterday, ${time}`
  return `${d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}, ${time}`
}

/** "1920 × 1080 pixels". */
export function dimensionsLabel(img: Size): string {
  return `${img.w} × ${img.h} pixels`
}
