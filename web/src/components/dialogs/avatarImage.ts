// The avatar pipeline's arithmetic, pure so it is tested without a browser:
// what a picked file is (format, stored size, EXIF orientation, read from its
// first bytes), the working size it is decoded at, the square crop, the
// formats the server takes and the order to try them in, and the fit: the
// best size and quality whose encoding stays under the server's live
// max_avatar_bytes. avatarUpload.ts does the decoding and encoding.

/** The media types the server takes as an avatar (session/blob_server.go avatarMimes; it sniffs the bytes too). */
export const AVATAR_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp']

/**
 * The output side, px. The largest avatar on screen is your 52 px tile on the
 * voice bar (Settings > Profile too); 256 covers it at any device pixel ratio
 * a phone has, and a WebP that size is a few tens of KB.
 */
export const AVATAR_SIZE = 256
/** The sides tried, largest first, when the output does not fit; the last is the smallest the server is sent. */
export const AVATAR_SIZES: readonly number[] = [256, 192, 128, 96, 64, 48, 32]
export const MAX_ZOOM = 4

/** The decoded copy's short side: enough for AVATAR_SIZE at MAX_ZOOM, small enough that a 50 MP photo costs a few MB. */
export const WORK_SHORT = AVATAR_SIZE * MAX_ZOOM
/** The decoded copy's long side, at most (a panorama; canvas limits). */
export const WORK_LONG = 8192

/** Lossy quality: tried first, the lowest at a size before going a size down, the lowest at the last size. */
export const Q_MAX = 0.9
export const Q_MIN = 0.5
export const Q_FLOOR = 0.1

// ── What a file is ─────────────────────────────────────────────────────────

export interface ImageInfo {
  /** A short name for messages ("PNG", "HEIC"), '' when unknown. */
  format: string
  /** The stored size (before EXIF orientation), when the header says it. */
  width?: number
  height?: number
  /** EXIF orientation 1–8 (JPEG). */
  orientation?: number
  /** A vector image: rasterised, not decoded. */
  svg?: boolean
}

/** The formats a browser opens; a file of one that will not open is damaged, not unsupported. */
const COMMON = new Set(['PNG', 'JPEG', 'GIF', 'WebP', 'BMP', 'ICO', 'SVG'])

const EXTENSIONS: Record<string, string> = {
  png: 'PNG', jpg: 'JPEG', jpeg: 'JPEG', jfif: 'JPEG', gif: 'GIF', webp: 'WebP', bmp: 'BMP', ico: 'ICO', svg: 'SVG',
  avif: 'AVIF', heic: 'HEIC', heif: 'HEIF', tif: 'TIFF', tiff: 'TIFF', jxl: 'JPEG XL', psd: 'Photoshop (PSD)',
  dng: 'RAW', cr2: 'RAW', cr3: 'RAW', nef: 'RAW', arw: 'RAW', orf: 'RAW', rw2: 'RAW', raf: 'RAW', pdf: 'PDF',
}

/** The format a file name's extension claims ('' when none or unknown). */
export function extensionFormat(name: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(name)
  return (m && EXTENSIONS[m[1]!.toLowerCase()]) || ''
}

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8)
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0
const i32le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24)
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n))

/** The EXIF orientation in a JPEG APP1 segment's body (from "Exif\0\0"), or undefined. */
export function exifOrientation(b: Uint8Array, start: number, end: number): number | undefined {
  if (end - start < 14 || ascii(b, start, 6) !== 'Exif\0\0') return undefined
  const t = start + 6
  const le = ascii(b, t, 2) === 'II'
  const r16 = (i: number) => (le ? u16le(b, i) : u16be(b, i))
  const r32 = (i: number) => (le ? i32le(b, i) >>> 0 : u32be(b, i))
  if (r16(t + 2) !== 42) return undefined
  const ifd = t + r32(t + 4)
  if (ifd + 2 > end) return undefined
  const n = r16(ifd)
  for (let k = 0; k < n; k++) {
    const e = ifd + 2 + k * 12
    if (e + 12 > end) break
    if (r16(e) === 0x0112) {
      const o = r16(e + 8)
      return o >= 1 && o <= 8 ? o : undefined
    }
  }
  return undefined
}

function sniffJpeg(b: Uint8Array): ImageInfo {
  const info: ImageInfo = { format: 'JPEG' }
  let p = 2
  while (p + 4 <= b.length) {
    if (b[p] !== 0xff) break
    const m = b[p + 1]!
    if (m === 0xff) {
      p++ // fill byte
      continue
    }
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) {
      p += 2
      continue
    }
    if (m === 0xd9 || m === 0xda) break // end, or the scan: no header past it
    const len = u16be(b, p + 2)
    const body = p + 4
    if (m === 0xe1 && info.orientation === undefined) {
      const o = exifOrientation(b, body, Math.min(b.length, p + 2 + len))
      if (o !== undefined) info.orientation = o
    }
    // SOF0–15, less DHT (C4), JPG (C8) and DAC (CC).
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc && body + 5 <= b.length) {
      info.height = u16be(b, body + 1)
      info.width = u16be(b, body + 3)
      break
    }
    p += 2 + len
  }
  return info
}

function sniffWebp(b: Uint8Array): ImageInfo {
  const info: ImageInfo = { format: 'WebP' }
  const chunk = ascii(b, 12, 4)
  if (chunk === 'VP8 ' && b.length >= 30) {
    info.width = u16le(b, 26) & 0x3fff
    info.height = u16le(b, 28) & 0x3fff
  } else if (chunk === 'VP8L' && b.length >= 25) {
    const [b0, b1, b2, b3] = [b[21]!, b[22]!, b[23]!, b[24]!]
    info.width = 1 + (((b1 & 0x3f) << 8) | b0)
    info.height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6))
  } else if (chunk === 'VP8X' && b.length >= 30) {
    info.width = 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16))
    info.height = 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16))
  }
  return info
}

/** ISO BMFF (HEIF family): the major brand, then the compatible ones, name it. */
function sniffBmff(b: Uint8Array): ImageInfo {
  const size = Math.min(b.length, u32be(b, 0))
  const brands: string[] = []
  for (let i = 8; i + 4 <= size; i += 4) if (i !== 12) brands.push(ascii(b, i, 4))
  if (brands.some((x) => x === 'avif' || x === 'avis')) return { format: 'AVIF' }
  if (brands.some((x) => /^(heic|heix|hevc|hevx|heim|heis)$/.test(x))) return { format: 'HEIC' }
  if (brands.some((x) => x === 'mif1' || x === 'msf1')) return { format: 'HEIF' }
  return { format: '' }
}

function looksSvg(b: Uint8Array): boolean {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(b.subarray(0, 4096)).replace(/^﻿/, '').trimStart()
  return (text.startsWith('<') && /<svg[\s>]/i.test(text))
}

/**
 * What a file is, from its first bytes (a few hundred KB, so a JPEG's EXIF
 * block and frame header are in it), falling back to its MIME type and name.
 */
export function sniffImage(b: Uint8Array, name = '', type = ''): ImageInfo {
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 3) === 'PNG') return { format: 'PNG', width: u32be(b, 16), height: u32be(b, 20) }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return sniffJpeg(b)
  if (b.length >= 10 && ascii(b, 0, 4) === 'GIF8') return { format: 'GIF', width: u16le(b, 6), height: u16le(b, 8) }
  if (b.length >= 16 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return sniffWebp(b)
  if (b.length >= 26 && ascii(b, 0, 2) === 'BM') return { format: 'BMP', width: Math.abs(i32le(b, 18)), height: Math.abs(i32le(b, 22)) }
  if (b.length >= 6 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return { format: 'ICO' }
  if (b.length >= 12 && ascii(b, 4, 4) === 'ftyp') {
    const info = sniffBmff(b)
    if (info.format) return info
  }
  if (b.length >= 4 && (ascii(b, 0, 4) === 'II*\0' || ascii(b, 0, 4) === 'MM\0*')) return { format: extensionFormat(name) === 'RAW' ? 'RAW' : 'TIFF' }
  if ((b.length >= 2 && b[0] === 0xff && b[1] === 0x0a) || (b.length >= 12 && ascii(b, 4, 8) === 'JXL \r\n\x87\n')) return { format: 'JPEG XL' }
  if (b.length >= 4 && ascii(b, 0, 4) === '8BPS') return { format: 'Photoshop (PSD)' }
  if (b.length >= 4 && ascii(b, 0, 4) === '%PDF') return { format: 'PDF' }
  if (type === 'image/svg+xml' || looksSvg(b)) return { format: 'SVG', svg: true }
  return { format: extensionFormat(name) }
}

/** The sentence for a file the browser would not decode. */
export function undecodableMessage(info: ImageInfo): string {
  const f = info.format
  if (!f) return 'That file is not an image this browser can open. Choose a PNG, JPEG, WebP or GIF image.'
  if (f === 'PDF') return 'That is a PDF, not an image. Choose a PNG, JPEG, WebP or GIF image.'
  if (COMMON.has(f)) return `That ${f} image could not be read; the file may be damaged. Try another image.`
  return `This browser cannot open ${f} images. Save the picture as PNG or JPEG and choose it again.`
}

// ── Sizes ──────────────────────────────────────────────────────────────────

/** The displayed size of a stored w×h under EXIF orientation o (5–8 turn it a quarter). */
export function orientedSize(w: number, h: number, o = 1): { width: number; height: number } {
  return o >= 5 && o <= 8 ? { width: h, height: w } : { width: w, height: h }
}

/** The size to decode a w×h image at: scaled down (never up) to WORK_SHORT / WORK_LONG. */
export function workingSize(w: number, h: number): { width: number; height: number; scaled: boolean } {
  const s = Math.min(1, WORK_SHORT / Math.min(w, h), WORK_LONG / Math.max(w, h))
  if (s >= 1) return { width: w, height: h, scaled: false }
  return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)), scaled: true }
}

/** The size to rasterise a vector at: its short side WORK_SHORT, its long side at most WORK_LONG / 2. */
export function rasterSize(w: number, h: number): { width: number; height: number } {
  const s = Math.min(WORK_SHORT / Math.min(w, h), WORK_LONG / 2 / Math.max(w, h))
  return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) }
}

/** The sides to try for a crop whose source square is `side` px: no upscaling past the source, AVATAR_SIZES below it. */
export function outputSizes(side: number): number[] {
  const last = AVATAR_SIZES[AVATAR_SIZES.length - 1]!
  const first = Math.max(last, Math.min(AVATAR_SIZE, Math.round(side)))
  return [first, ...AVATAR_SIZES.filter((s) => s < first)]
}

// ── Crop ───────────────────────────────────────────────────────────────────

export interface Crop {
  /** Zoom ≥ 1: 1 = the short side fills the square. */
  zoom: number
  /** Centre of the crop in image pixels. */
  cx: number
  cy: number
}

/** Clamp a crop so the square stays inside the image. */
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

/** The largest centred square: what a picked image starts as (centred, covering). */
export function centreCrop(w: number, h: number): Crop {
  return { zoom: 1, cx: w / 2, cy: h / 2 }
}

/** Move the crop by (dx, dy) view pixels of a view `view` px wide (dragging right moves the picture right). */
export function panCrop(c: Crop, dx: number, dy: number, view: number, w: number, h: number): Crop {
  const k = clampCrop(c, w, h)
  const per = Math.min(w, h) / k.zoom / view
  return clampCrop({ ...k, cx: k.cx - dx * per, cy: k.cy - dy * per }, w, h)
}

/** Zoom by a factor about the crop's centre. */
export function zoomCrop(c: Crop, factor: number, w: number, h: number): Crop {
  const k = clampCrop(c, w, h)
  return clampCrop({ ...k, zoom: k.zoom * factor }, w, h)
}

// ── Format and fit ─────────────────────────────────────────────────────────

/** The types to try, best first: WebP (alpha and small), then PNG for transparency or JPEG for a photo; only those the server allows. */
export function avatarFormats(allowed: readonly string[], alpha: boolean): string[] {
  const pref = alpha ? ['image/webp', 'image/png', 'image/jpeg'] : ['image/webp', 'image/jpeg', 'image/png']
  return pref.filter((t) => allowed.includes(t))
}

/** Transparency is kept down to this side before a picture is flattened into a larger JPEG. */
export const ALPHA_MIN = 128

/**
 * The fit's passes, [types, sides] each: a transparent picture tries the
 * types that keep alpha down to ALPHA_MIN first, then everything; an opaque
 * one, everything at once.
 */
export function fitPasses(allowed: readonly string[], alpha: boolean, sizes: readonly number[]): [string[], number[]][] {
  const all = avatarFormats(allowed, alpha)
  const every: [string[], number[]] = [all, [...sizes]]
  if (!alpha) return [every]
  const keep = all.filter(keepsAlpha)
  const big = sizes.filter((s) => s >= ALPHA_MIN)
  return keep.length && big.length && keep.length < all.length ? [[keep, big], every] : [every]
}

/** Whether a type has a quality knob (PNG has none). */
export function isLossy(type: string): boolean {
  return type === 'image/jpeg' || type === 'image/webp'
}

/** Whether a type keeps transparency (JPEG is flattened). */
export function keepsAlpha(type: string): boolean {
  return type !== 'image/jpeg'
}

export interface Encoded {
  size: number
  type: string
}

/** Encode the crop at px×px as type (quality for lossy types); null, or another type back, when the browser cannot. */
export type Encoder<B extends Encoded> = (px: number, type: string, quality?: number) => Promise<B | null>

export interface Fit<B extends Encoded> {
  blob: B
  px: number
  type: string
  quality?: number
}

/**
 * The best encoding under maxBytes: at each side (largest first), each type
 * in order; a lossy type at Q_MAX, else the highest quality down to Q_MIN
 * (Q_FLOOR at the last side) that fits, by bisection. A type the browser
 * does not encode (toBlob hands back PNG for WebP in Safari) is skipped from
 * then on. Null when nothing fits.
 */
export async function fitAvatar<B extends Encoded>(encode: Encoder<B>, maxBytes: number, formats: readonly string[], sizes: readonly number[] = AVATAR_SIZES): Promise<Fit<B> | null> {
  if (maxBytes <= 0) return null
  const skip = new Set<string>()
  const fits = (b: B | null, type: string): b is B => {
    if (!b || b.type !== type) {
      skip.add(type)
      return false
    }
    return b.size <= maxBytes
  }
  for (let i = 0; i < sizes.length; i++) {
    const px = sizes[i]!
    for (const type of formats) {
      if (skip.has(type)) continue
      if (!isLossy(type)) {
        const b = await encode(px, type)
        if (fits(b, type)) return { blob: b, px, type }
        continue
      }
      const top = await encode(px, type, Q_MAX)
      if (fits(top, type)) return { blob: top, px, type, quality: Q_MAX }
      if (skip.has(type)) continue
      let lo = i === sizes.length - 1 ? Q_FLOOR : Q_MIN
      const low = await encode(px, type, lo)
      if (!fits(low, type)) continue
      let best: Fit<B> = { blob: low, px, type, quality: lo }
      let hi = Q_MAX
      for (let k = 0; k < 5; k++) {
        const q = Math.round(((lo + hi) / 2) * 1000) / 1000
        const b = await encode(px, type, q)
        if (b && b.type === type && b.size <= maxBytes) {
          best = { blob: b, px, type, quality: q }
          lo = q
        } else hi = q
      }
      return best
    }
  }
  return null
}

// ── Words ──────────────────────────────────────────────────────────────────

/** Bytes as KB (1024), one decimal under 10 KB: "38 KB", "2.5 KB". */
export function kb(bytes: number): string {
  const k = bytes / 1024
  return `${k < 10 ? Math.round(k * 10) / 10 : Math.round(k)} KB`
}

export function typeLabel(type: string): string {
  return type === 'image/webp' ? 'WebP' : type === 'image/jpeg' ? 'JPEG' : type === 'image/png' ? 'PNG' : type
}

/** "256 × 256 · WebP · 38 KB" */
export function readout(px: number, type: string, bytes: number): string {
  return `${px} × ${px} · ${typeLabel(type)} · ${kb(bytes)}`
}

/** Why nothing fits, with the limit. */
export function tooSmallMessage(maxBytes: number): string {
  if (maxBytes <= 0) return 'This server does not accept avatars.'
  const px = AVATAR_SIZES[AVATAR_SIZES.length - 1]!
  return `The server allows avatars of ${kb(maxBytes)} at most; even a ${px} × ${px} picture does not fit.`
}
