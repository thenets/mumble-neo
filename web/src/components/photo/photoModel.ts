// The photo viewer's pure parts (PhotoViewer.tsx draws them): the pictures of
// a conversation in message order and stepping through them (prev / next and
// the slide show wrap around), the fit / zoom / pan maths with rotation, and
// the labels of the Info pane.
//
// Geometry: the stage is the box the picture sits in; the picture is centred
// in it, offset by `pan` (stage pixels, from the centre) and rotated about its
// own centre in quarter turns. `zoom` null means "fit": as large as fits the
// stage less a margin, never above 100 %.
//
// Zoom is multiplicative and keeps one point still: the picture point under
// the pointer (wheel, double-click, pinch midpoint) or the stage centre
// (keys, slider, Fit button). Then the pan is clamped: a picture larger than
// the stage leaves no gap at its edges, a smaller one is centred.

import type { ChatLine } from '../../contracts/domain'

/** Smallest and largest display size (the slider's 10–800 %). */
export const ZOOM_MIN = 0.1
export const ZOOM_MAX = 8
/**
 * The display sizes + / - step through (fit joins them wherever it falls),
 * and the ones the slider snaps to.
 */
export const ZOOM_STOPS = [0.1, 0.25, 0.5, 0.67, 1, 1.5, 2, 3, 4, 6, 8] as const
/** One mouse wheel notch (100 px of wheel delta) zooms by this much. */
export const WHEEL_NOTCH = 1.2
/** Wheel delta, in pixels, of one notch (Chromium and Safari: 100; Firefox: 3 lines). */
export const NOTCH_PX = 100
/** The most one wheel event may zoom by, however large its delta. */
export const WHEEL_MAX = 1.25
/**
 * The browser's trackpad pinch arrives as ctrl + wheel with a delta of
 * -100 · ln(scale): following it 1:1 means e^(-deltaY / 100).
 */
export const PINCH_PX = 100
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
  // Within half a percent of fit is fit (the fitted picture is inside the stage: centred).
  if (Math.abs(to / fit - 1) < 0.005) return fitView(view)
  const k = to / from
  const pan = { x: at.x - (at.x - view.pan.x) * k, y: at.y - (at.y - view.pan.y) * k }
  return { ...view, zoom: to, pan: clampPan(pan, img, to, view.rot, stage) }
}

/** Back to fit, centred, keeping the rotation (0, and the second double-click). */
export function fitView(view: View): View {
  return { ...view, zoom: null, pan: { x: 0, y: 0 } }
}

/**
 * Fit ↔ actual size (the Fit button and double-click): actual size keeps the
 * picture point under `at` (the double-click's pointer) where it is.
 */
export function toggleFit(view: View, img: Size, stage: Size, at?: Point): View {
  return view.zoom === null ? zoomTo(view, 1, img, stage, at) : fitView(view)
}

/**
 * The scale one + / - step goes to: the next zoom stop up or down, the
 * fitted scale counting as a stop. Stays put at either end.
 */
export function stepScale(scale: number, fit: number, dir: 1 | -1): number {
  const stops = [...ZOOM_STOPS, fit].sort((a, b) => a - b)
  // A stop within half a percent of where we are is where we are.
  const next = dir > 0 ? stops.find((z) => z > scale * 1.005) : stops.reverse().find((z) => z < scale / 1.005)
  return next ?? scale
}

/** One + / - step around `at` (the stage centre by default). */
export function stepZoom(view: View, dir: 1 | -1, img: Size, stage: Size, at?: Point): View {
  const fit = fitScale(img, stage, view.rot)
  return zoomTo(view, stepScale(scaleOf(view, img, stage), fit, dir), img, stage, at)
}

/** What a wheel event carries: WheelEvent's own fields. */
export interface WheelLike {
  deltaY: number
  deltaMode: number
  ctrlKey: boolean
}

/** A wheel delta in pixels, whatever its unit (pixels, lines, pages). */
export function wheelPixels(e: WheelLike, pageHeight = 800): number {
  if (e.deltaMode === 1) return (e.deltaY * NOTCH_PX) / 3 // Firefox: 3 lines a notch
  if (e.deltaMode === 2) return e.deltaY * pageHeight
  return e.deltaY
}

/**
 * The zoom factor of one wheel event, in proportion to its delta (up is in):
 * a mouse notch (100 px) is ×1.2, a trackpad's stream of small deltas adds
 * up to the same per 100 px, and a pinch (ctrl + wheel with a small delta)
 * follows the fingers. Sideways scrolling (no deltaY) does not zoom. No
 * single event zooms by more than WHEEL_MAX either way.
 */
export function wheelFactor(e: WheelLike, pageHeight?: number): number {
  const px = wheelPixels(e, pageHeight)
  // Ctrl + a real mouse notch is a notch, not a huge pinch.
  const pinch = e.ctrlKey && Math.abs(px) < NOTCH_PX / 2
  const log = pinch ? -px / PINCH_PX : (-px / NOTCH_PX) * Math.log(WHEEL_NOTCH)
  const cap = Math.log(WHEEL_MAX)
  return Math.exp(Math.min(cap, Math.max(-cap, log)))
}

/**
 * A two-finger pinch: from the view when the fingers landed (`start`, their
 * midpoint `from`), the picture point that was under the midpoint follows
 * it to `to` while the scale follows the fingers' spread (`ratio`).
 */
export function pinchView(start: View, from: Point, to: Point, ratio: number, img: Size, stage: Size): View {
  // Carry the picture along with the midpoint, then scale about it.
  const moved = { ...start, pan: { x: start.pan.x + to.x - from.x, y: start.pan.y + to.y - from.y } }
  return zoomTo(moved, scaleOf(start, img, stage) * ratio, img, stage, to)
}

/* The slider: logarithmic, so every part of its travel zooms by the same
   ratio (10 → 20 % takes as far as 400 → 800 %). */
export const SLIDER_STEPS = 100
const LOG_SPAN = Math.log(ZOOM_MAX / ZOOM_MIN)

/** The slider position (0–SLIDER_STEPS) of a scale. */
export function sliderPos(scale: number): number {
  return Math.round((Math.log(clampZoom(scale) / ZOOM_MIN) / LOG_SPAN) * SLIDER_STEPS)
}

/**
 * The scale of a slider position: snapped to a zoom stop or the fitted
 * scale within half a position (so 100 % and fit can be hit exactly).
 */
export function sliderScale(pos: number, fit: number): number {
  const s = ZOOM_MIN * Math.exp((Math.min(SLIDER_STEPS, Math.max(0, pos)) / SLIDER_STEPS) * LOG_SPAN)
  const half = Math.exp(LOG_SPAN / SLIDER_STEPS / 2)
  for (const z of [fit, ...ZOOM_STOPS]) if (s >= z / half && s <= z * half) return z
  return s
}

/**
 * Where the picture's box goes: its layout size and its top left corner in
 * stage pixels, before the quarter turns (made about its centre). The
 * turned footprint's corner lands on a whole pixel, so at 100 % every
 * picture pixel is one screen pixel, sharp.
 */
export function placement(view: View, img: Size, stage: Size): { w: number; h: number; left: number; top: number } {
  const s = scaleOf(view, img, stage)
  const w = img.w * s
  const h = img.h * s
  const r = rotatedSize({ w, h }, view.rot)
  const cx = Math.round(stage.w / 2 + view.pan.x - r.w / 2) + r.w / 2
  const cy = Math.round(stage.h / 2 + view.pan.y - r.h / 2) + r.h / 2
  return { w, h, left: cx - w / 2, top: cy - h / 2 }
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
