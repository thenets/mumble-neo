// VP9 frame validation on the receiving side (docs/protocol.md section 9):
// the TypeScript port of server/internal/vp9. Every frame a viewer gets is
// checked again here before any VideoDecoder sees it; both implementations
// must agree on every vector in server/internal/vp9/testdata/ (the golden
// vectors and the Go-labelled mutation corpus).
//
// It parses the superframe index (VP9 spec Annex B) and each frame's
// uncompressed header (spec section 6.2) with a bounded bit reader, and
// accepts only well-formed profile 0, 8-bit 4:2:0 frames of the declared
// size. Stateless: an inter frame that takes its size from a reference gets
// the declared size, because every size the decoder could have stored was
// checked against the declaration. A layered share (screen-share-v2) declares
// one size per layer; each stream carries one layer and is checked against
// that layer's size (layerDecl), and its frames' temporal ids (flag T)
// against the share's temporal layer count (GopChecker).
//
// Pure module: compiles under the app and worker projects.

/** What a share declared (ScreenShareInfo). */
export interface ShareDecl {
  codec: string
  /** Coded size; every keyframe must have exactly this size. */
  width: number
  height: number
}

/**
 * The declaration a stream of this layer is checked against: the layer's
 * coded size, or null when the share has no such layer. A share without a
 * layer list is one layer of its declared size.
 */
export function layerDecl(
  info: { codec: string; width: number; height: number; layers?: readonly { width: number; height: number }[] },
  layer: number,
): ShareDecl | null {
  const layers = info.layers && info.layers.length > 0 ? info.layers : [{ width: info.width, height: info.height }]
  const l = Number.isInteger(layer) && layer >= 0 ? layers[layer] : undefined
  return l ? { codec: info.codec, width: l.width, height: l.height } : null
}

/** A frame that passed validation. */
export interface FrameInfo {
  /** The first (or only) frame is a KEY_FRAME. */
  keyframe: boolean
  /** Some frame in it is displayed. */
  shown: boolean
  /** 1 unless it is a superframe. */
  frames: number
}

const CODEC_RE = /^vp09\.00\.[0-9]{2}\.08$/

/** VP9 profile 0, any two-digit level, 8-bit: the only codec strings accepted. */
export function codecAllowed(codec: string): boolean {
  return CODEC_RE.test(codec)
}

/** The most frames a superframe index can list. */
export const MAX_SUPERFRAME_FRAMES = 8

const SYNC_CODE = 0x498342
const CS_RESERVED = 6
const CS_RGB = 7
const MIN_TILE_WIDTH_B64 = 4
const MAX_TILE_WIDTH_B64 = 64
const SEG_FEATURE_BITS = [8 + 1, 6 + 1, 2, 0] // value bits + sign bit

/** The largest dimension VP9 can code (16-bit minus-1 fields). */
const MAX_DIM = 1 << 16
const dimOk = (n: number): boolean => Number.isInteger(n) && n >= 1 && n <= MAX_DIM

/** A superframe marker byte: 0b110mmsss. */
const isMarker = (c: number): boolean => (c & 0xe0) === 0xc0

/**
 * Validate one encoded frame (single or superframe) against decl; null = drop it.
 *
 * A packet whose last byte looks like a superframe marker is a superframe:
 * its index must be well formed, list 1..8 non-empty frames whose sizes add
 * up exactly to the bytes before the index, and each frame is validated.
 * Only the first may be a keyframe, at most one may be shown, and none may
 * itself end in a marker byte (no nesting; libvpx never ends a frame so).
 */
export function parseFrame(b: Uint8Array, decl: ShareDecl): FrameInfo | null {
  if (b.length === 0) return null
  if (!dimOk(decl.width) || !dimOk(decl.height)) return null
  const last = b[b.length - 1]!
  if (!isMarker(last)) {
    const h = parseHeader(b, decl)
    return h && { keyframe: h.key, shown: h.shown, frames: 1 }
  }
  const frames = (last & 7) + 1
  const bytesPerSize = ((last >> 3) & 3) + 1
  const indexLen = 2 + bytesPerSize * frames
  if (indexLen > b.length || b[b.length - indexLen] !== last) return null
  const dataLen = b.length - indexLen
  const info: FrameInfo = { keyframe: false, shown: false, frames }
  let off = 0
  for (let i = 0; i < frames; i++) {
    let size = 0
    for (let j = 0; j < bytesPerSize; j++) size += b[dataLen + 1 + i * bytesPerSize + j]! * 2 ** (8 * j)
    if (size === 0 || size > dataLen - off) return null
    const sub = b.subarray(off, off + size)
    off += size
    if (isMarker(sub[size - 1]!)) return null
    const h = parseHeader(sub, decl)
    if (!h) return null
    if (i === 0) info.keyframe = h.key
    else if (h.key) return null
    if (h.shown) {
      if (info.shown) return null
      info.shown = true
    }
  }
  return off === dataLen ? info : null
}

interface Header {
  key: boolean
  shown: boolean
}

/** Big-endian bit fields; past the end it reads zeros and sets over. */
class BitReader {
  pos = 0
  over = false
  constructor(private readonly b: Uint8Array) {}

  /** An n-bit unsigned field (spec f(n)), n <= 32. */
  f(n: number): number {
    let v = 0
    for (let i = 0; i < n; i++) {
      if (this.pos >= this.b.length * 8) {
        this.over = true
        v *= 2
        continue
      }
      v = v * 2 + ((this.b[this.pos >> 3]! >> (7 - (this.pos & 7))) & 1)
      this.pos++
    }
    return v
  }

  /** frame_size(): must be the declared size. */
  frameSize(decl: ShareDecl): boolean {
    const w = this.f(16) + 1
    const h = this.f(16) + 1
    return this.over || (w === decl.width && h === decl.height)
  }

  /** render_size(): may not exceed the (declared) frame size. */
  renderSize(decl: ShareDecl): boolean {
    if (this.f(1) === 0) return true
    const w = this.f(16) + 1
    const h = this.f(16) + 1
    return this.over || (w <= decl.width && h <= decl.height)
  }

  /** read_prob() of segmentation_params. */
  prob(): void {
    if (this.f(1)) this.f(8)
  }
}

/**
 * One frame (not a superframe): the whole uncompressed header, zero trailing
 * bits, and a header_size_in_bytes that leaves at least one byte of tile data.
 */
function parseHeader(b: Uint8Array, decl: ShareDecl): Header | null {
  if (b.length === 0) return null
  const r = new BitReader(b)
  if (r.f(2) !== 2) return null // frame_marker
  const profileLow = r.f(1)
  if (((r.f(1) << 1) | profileLow) !== 0) return null // profile 0 only
  if (r.f(1)) {
    // show_existing_frame: exactly this one byte.
    r.f(3)
    return b.length === 1 ? { key: false, shown: true } : null
  }
  const key = r.f(1) === 0
  const shown = r.f(1) === 1
  const errorResilient = r.f(1) === 1
  if (key) {
    if (r.f(24) !== SYNC_CODE) return null
    const cs = r.f(3)
    if (cs === CS_RGB || cs === CS_RESERVED) return null
    r.f(1) // color_range
    if (!r.frameSize(decl) || !r.renderSize(decl)) return null
  } else {
    const intraOnly = !shown && r.f(1) === 1
    if (!errorResilient) r.f(2) // reset_frame_context
    if (intraOnly) {
      if (r.f(24) !== SYNC_CODE) return null
      r.f(8) // refresh_frame_flags
      if (!r.frameSize(decl) || !r.renderSize(decl)) return null
    } else {
      r.f(8) // refresh_frame_flags
      r.f(12) // ref_frame_idx[3] + ref_frame_sign_bias
      let found = false
      for (let i = 0; i < 3 && !found; i++) found = r.f(1) === 1
      if (!found && !r.frameSize(decl)) return null
      if (!r.renderSize(decl)) return null
      r.f(1) // allow_high_precision_mv
      if (r.f(1) === 0) r.f(2) // raw_interpolation_filter
    }
  }
  if (!errorResilient) r.f(2) // refresh_frame_context, frame_parallel_decoding_mode
  r.f(2) // frame_context_idx

  // loop_filter_params
  r.f(6 + 3) // level, sharpness
  if (r.f(1) && r.f(1)) {
    for (let i = 0; i < 6; i++) if (r.f(1)) r.f(7)
  }
  // quantization_params
  r.f(8)
  for (let i = 0; i < 3; i++) if (r.f(1)) r.f(5)
  // segmentation_params
  if (r.f(1)) {
    if (r.f(1)) {
      for (let i = 0; i < 7; i++) r.prob()
      if (r.f(1)) for (let i = 0; i < 3; i++) r.prob()
    }
    if (r.f(1)) {
      r.f(1)
      for (let i = 0; i < 8; i++) {
        for (let j = 0; j < 4; j++) if (r.f(1)) r.f(SEG_FEATURE_BITS[j]!)
      }
    }
  }
  // tile_info, bounds from the declared width
  const sb64Cols = (((decl.width + 7) >> 3) + 7) >> 3
  let minLog2 = 0
  while (MAX_TILE_WIDTH_B64 << minLog2 < sb64Cols) minLog2++
  let maxLog2 = 1
  while (sb64Cols >> maxLog2 >= MIN_TILE_WIDTH_B64) maxLog2++
  maxLog2--
  for (let cols = minLog2; cols < maxLog2; cols++) if (!r.f(1)) break
  if (r.f(1)) r.f(1)

  const headerSize = r.f(16)
  if (r.over) return null
  const pad = (8 - (r.pos & 7)) & 7
  if (pad && r.f(pad) !== 0) return null // trailing_bits
  if (headerSize === 0 || headerSize >= b.length - (r.pos >> 3)) return null
  return { key, shown }
}

/**
 * The rules of one video stream (one GOP): the first frame is a keyframe
 * marked K, every later one an inter frame without K; flag T (the temporal
 * layer id) is below the share's temporal layer count and 0 on the keyframe.
 * One per stream; once a frame fails, every later one fails too.
 */
export class GopChecker {
  private frames = 0
  private failed = false

  /**
   * Validate the next frame on the stream; null = reset the stream.
   * temporal: its flag T; temporalLayers: the share's count (0 or 1: none).
   */
  check(markedKey: boolean, b: Uint8Array, decl: ShareDecl, temporal = 0, temporalLayers = 1): FrameInfo | null {
    if (this.failed) return null
    // The frame, then the K rules, then T (the order the server reports them in).
    const info = parseFrame(b, decl)
    const kOk = info !== null && (this.frames === 0 ? markedKey && info.keyframe : !markedKey && !info.keyframe)
    const tOk = Number.isInteger(temporal) && temporal >= 0 && temporal < Math.max(1, temporalLayers) && !(markedKey && temporal !== 0)
    const ok = kOk && tOk
    if (!ok) {
      this.failed = true
      return null
    }
    this.frames++
    return info
  }
}
