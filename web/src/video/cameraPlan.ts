// Camera video policy (docs/protocol.md section 12, "Client behaviour"):
// what the web client sends and asks for, as pure functions.
//
// Sending: the encoder works through a ladder of operating points, each a
// size (by its short side) and a frame rate with a bitrate budget, in the
// order a talking head degrades best ("balanced"): the bitrate first (inside
// a point, video/cameraRate.ts), then 30 -> 24 fps, then the size, and only
// at 360p the frame rate further down to 15 fps; 180p at 15 fps is the last
// point. Frame rate matters more than size for faces (below ~15 fps a face
// reads as a slide show and loses lip sync), so the frame rate stays at 24
// or more until the picture is down to 360p.
//
//   720p30 2.0M -> 720p24 1.6M -> 540p30 1.2M -> 540p24 1.0M -> 360p30 700k
//     -> 360p24 560k -> 360p20 450k -> 360p15 350k -> 180p15 150k (one layer)
//
// Each point above 180p sends two layers (simulcast): its size and half of it
// (720p + 360p, 540p + 270p, 360p + 180p), the top layer getting 3/4 of the
// budget. A quality preset (the sender's cap) and the server's limits remove
// the top of the ladder and cap every budget; the adaptation runs below that.
//
// Watching: a viewer preset maps to CameraViewCap; Auto takes the largest
// short side from the tile the camera is drawn in (device pixels), rounded up
// to a step of SHORT_SIDE_STEPS so a resize does not send a new cap for every
// pixel.
//
// Pure module: compiles under the app and worker projects.

import type { CameraConfig } from '../contracts/domain'
import type { CameraViewCap } from '../contracts/commands'
import type { CameraQuality } from '../contracts/engine'
import { MIN_DIM, type LayerPlan } from './encoder'

export type { CameraQuality }

export const CAMERA_QUALITIES: readonly CameraQuality[] = ['auto', 'high', 'mid', 'low', 'verylow']

/** The most a sender sends: the largest short side, frame rate and bitrate (whole camera). */
export interface SendCap {
  maxShort: number
  maxFps: number
  maxBitrate: number
}

/** The sender caps ("Camera quality"). Auto and High differ only in what the viewer side does. */
export const SEND_PRESETS: Readonly<Record<CameraQuality, SendCap>> = {
  auto: { maxShort: 720, maxFps: 30, maxBitrate: 2_000_000 },
  high: { maxShort: 720, maxFps: 30, maxBitrate: 2_000_000 },
  mid: { maxShort: 540, maxFps: 30, maxBitrate: 1_000_000 },
  low: { maxShort: 360, maxFps: 30, maxBitrate: 500_000 },
  verylow: { maxShort: 180, maxFps: 15, maxBitrate: 150_000 },
}

/** The viewer caps ("Incoming video quality"); auto's maxShortSide comes from the tile (autoShortSide). */
export const VIEW_PRESETS: Readonly<Record<CameraQuality, CameraViewCap>> = {
  auto: { maxShortSide: 0, maxFps: 0, maxBitrate: 0 },
  high: { maxShortSide: 0, maxFps: 0, maxBitrate: 0 },
  mid: { maxShortSide: 540, maxFps: 30, maxBitrate: 1_200_000 },
  low: { maxShortSide: 360, maxFps: 15, maxBitrate: 500_000 },
  verylow: { maxShortSide: 180, maxFps: 8, maxBitrate: 150_000 },
}

/** One operating point of the send ladder: short side, frame rate and the whole camera's budget. */
export interface CameraPoint {
  short: number
  fps: number
  bitrate: number
}

/** The full ladder, best first (see the header). */
export const CAMERA_POINTS: readonly CameraPoint[] = [
  { short: 720, fps: 30, bitrate: 2_000_000 },
  { short: 720, fps: 24, bitrate: 1_600_000 },
  { short: 540, fps: 30, bitrate: 1_200_000 },
  { short: 540, fps: 24, bitrate: 1_000_000 },
  { short: 360, fps: 30, bitrate: 700_000 },
  { short: 360, fps: 24, bitrate: 560_000 },
  { short: 360, fps: 20, bitrate: 450_000 },
  { short: 360, fps: 15, bitrate: 350_000 },
  { short: 180, fps: 15, bitrate: 150_000 },
]

/** A point's top layer gets this part of its budget when it sends two. */
export const CAMERA_TOP_SHARE = 0.75
/** A layer whose short side is below this is not split again (the 180p point is one layer). */
const MIN_SIMULCAST_SHORT = 360
/** Used when the server announces no limits. */
export const DEFAULT_CAMERA = { maxWidth: 1280, maxHeight: 720, maxFps: 30, maxBitrate: 2_000_000 } as const

/** One step of a ladder made for a capture: what a CameraStart declares. */
export interface CameraStep {
  width: number
  height: number
  fps: number
  /** Largest first; layers[0] is width x height; bitrates sum to the step's budget. */
  layers: LayerPlan[]
}

const even = (v: number) => Math.max(MIN_DIM, Math.floor(v / 2) * 2)

/**
 * The coded size for a capture of srcW x srcH at a short side of `short`:
 * the capture's shape, never upscaled, its long side within maxLong and its
 * short side within maxShort (the server's max_width x max_height in either
 * orientation), even.
 */
export function cameraDims(srcW: number, srcH: number, short: number, maxLong = 0, maxShort = 0): { width: number; height: number } {
  const w0 = srcW > 0 ? srcW : 1280
  const h0 = srcH > 0 ? srcH : 720
  const s0 = Math.min(w0, h0)
  const l0 = Math.max(w0, h0)
  let k = Math.min(1, short / s0)
  if (maxShort > 0) k = Math.min(k, maxShort / s0)
  if (maxLong > 0) k = Math.min(k, maxLong / l0)
  const w = even(w0 * k)
  const h = even(h0 * k)
  return { width: w, height: h }
}

/** The second layer of a step: half the size, when the top is large enough and that is strictly smaller. */
function smallLayer(width: number, height: number): { width: number; height: number } | null {
  if (Math.min(width, height) < MIN_SIMULCAST_SHORT) return null
  const w = even(width / 2)
  const h = even(height / 2)
  return w < width && h < height ? { width: w, height: h } : null
}

/**
 * The send ladder for a capture of srcW x srcH under a preset and the
 * server's limits, best first: the points within the cap, each sized for the
 * capture (a point whose size and rate equal an earlier one's, as a small
 * capture's do, is left out), budgets capped by the preset and max_bitrate.
 * Never empty: at worst the last point.
 */
export function cameraLadder(srcW: number, srcH: number, preset: CameraQuality, cfg: Pick<CameraConfig, 'maxWidth' | 'maxHeight' | 'maxFps' | 'maxBitrate'>): CameraStep[] {
  const cap = SEND_PRESETS[preset] ?? SEND_PRESETS.auto
  const maxLong = cfg.maxWidth > 0 ? cfg.maxWidth : DEFAULT_CAMERA.maxWidth
  const maxShort = cfg.maxHeight > 0 ? cfg.maxHeight : DEFAULT_CAMERA.maxHeight
  const serverFps = cfg.maxFps > 0 ? cfg.maxFps : DEFAULT_CAMERA.maxFps
  const serverRate = cfg.maxBitrate > 0 ? cfg.maxBitrate : DEFAULT_CAMERA.maxBitrate
  const within = CAMERA_POINTS.filter((p) => p.short <= cap.maxShort && p.fps <= cap.maxFps)
  const points = within.length > 0 ? within : [CAMERA_POINTS[CAMERA_POINTS.length - 1]!]
  const out: CameraStep[] = []
  for (const p of points) {
    const dims = cameraDims(srcW, srcH, p.short, maxLong, maxShort)
    const fps = Math.max(1, Math.min(p.fps, serverFps))
    const budget = Math.max(50_000, Math.min(p.bitrate, cap.maxBitrate, serverRate))
    if (out.some((o) => o.width === dims.width && o.height === dims.height && o.fps === fps)) continue
    const small = smallLayer(dims.width, dims.height)
    const layers: LayerPlan[] = small
      ? [
          { ...dims, bitrate: Math.round(budget * CAMERA_TOP_SHARE) },
          { ...small, bitrate: budget - Math.round(budget * CAMERA_TOP_SHARE) },
        ]
      : [{ ...dims, bitrate: budget }]
    out.push({ ...dims, fps, layers })
  }
  return out
}

/** What to ask getUserMedia for under a preset: the preset's box (16:9, landscape), within the server's. */
export function captureConstraints(preset: CameraQuality, cfg: Pick<CameraConfig, 'maxWidth' | 'maxHeight' | 'maxFps'>): { width: number; height: number; frameRate: number } {
  const cap = SEND_PRESETS[preset] ?? SEND_PRESETS.auto
  const maxShort = Math.min(cap.maxShort, cfg.maxHeight > 0 ? cfg.maxHeight : DEFAULT_CAMERA.maxHeight)
  // A capture below 360p is still taken at 360p: the encoder scales it down, and a webcam's smallest modes are poor.
  const short = Math.max(360, maxShort)
  const long = Math.min(Math.round((short * 16) / 9), cfg.maxWidth > 0 ? cfg.maxWidth : DEFAULT_CAMERA.maxWidth)
  const frameRate = Math.min(cap.maxFps, cfg.maxFps > 0 ? cfg.maxFps : DEFAULT_CAMERA.maxFps)
  return { width: long, height: short, frameRate }
}

// ─── watching ───────────────────────────────────────────────────────────────

/**
 * The short sides Auto asks for (a layer is allowed when its short side is at
 * most the cap's): the layer sizes cameras send (180p is the 360p point's
 * small layer and the transcoded one, 360p the 720p point's small layer), so
 * a tile gets the smallest layer that is not upscaled much, never a smaller
 * one (a 160 or 200 px tile gets 360p, not the transcoded 180p at 10 fps;
 * 180p only for a picture of SMALL_TILE_SHORT or less).
 */
export const SHORT_SIDE_STEPS = [180, 360, 540, 720] as const
/** Auto asks for 180p only for a picture this small (device pixels) or smaller. */
export const SMALL_TILE_SHORT = 120

/**
 * Auto's max_short_side for a camera of camW x camH drawn to fit (contain) a
 * tile of tileW x tileH CSS pixels at devicePixelRatio dpr: the picture's
 * short side in device pixels: 180 up to SMALL_TILE_SHORT, else rounded up to
 * the next of 360, 540, 720 (10% over a step still counts as that step: a
 * slightly soft picture beats four times the bits), and 0 (no limit) above. 0 for an
 * unknown or empty tile.
 */
export function autoShortSide(tileW: number, tileH: number, dpr: number, camW: number, camH: number): number {
  if (!(tileW > 0 && tileH > 0)) return 0
  const aspect = camW > 0 && camH > 0 ? camW / camH : 16 / 9
  const k = Math.min(tileW / aspect, tileH)
  const shown = Math.min(k * aspect, k) * (dpr > 0 ? dpr : 1)
  // 180p is the smallest layer (often the server's transcoded one at 10 fps):
  // only for a really small tile; a grid tile of 160-200 px still gets 360p.
  if (shown <= SMALL_TILE_SHORT) return 180
  for (const s of SHORT_SIDE_STEPS) if (s > 180 && shown <= s * 1.1) return s
  return 0
}

/**
 * The cap of one subscription: the preset's, with Auto's short side from the
 * tile (autoShort, from autoShortSide; 0 = no limit).
 */
export function viewCap(preset: CameraQuality, autoShort: number): CameraViewCap {
  const p = VIEW_PRESETS[preset] ?? VIEW_PRESETS.auto
  if (preset === 'auto') return { ...p, maxShortSide: Math.max(0, autoShort) }
  return { ...p }
}

export function sameCap(a: CameraViewCap | undefined, b: CameraViewCap | undefined): boolean {
  return (a?.maxShortSide ?? 0) === (b?.maxShortSide ?? 0) && (a?.maxFps ?? 0) === (b?.maxFps ?? 0) && (a?.maxBitrate ?? 0) === (b?.maxBitrate ?? 0)
}
