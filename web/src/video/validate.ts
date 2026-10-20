// VP9 frame validation on the receiving side (docs/protocol.md section 9):
// the TypeScript port of server/internal/vp9. Every frame a viewer gets is
// checked again here before any VideoDecoder sees it; both implementations
// must agree on every vector in server/internal/vp9/testdata/.
//
// SKELETON: the API is final; the body below is a minimal placeholder that
// the validator lane replaces with the full rules.

/** What a share declared (ScreenShareInfo). */
export interface ShareDecl {
  codec: string
  /** Coded size; every keyframe must have exactly this size. */
  width: number
  height: number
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

/** Validate one encoded frame (single or superframe) against decl; null = drop it. */
export function parseFrame(b: Uint8Array, decl: ShareDecl): FrameInfo | null {
  if (b.length === 0) return null
  let pos = 0
  let over = false
  const f = (n: number): number => {
    let v = 0
    for (let i = 0; i < n; i++) {
      if (pos >= b.length * 8) {
        over = true
        v *= 2
        continue
      }
      v = v * 2 + ((b[pos >> 3]! >> (7 - (pos & 7))) & 1)
      pos++
    }
    return v
  }
  if (f(2) !== 2) return null
  const lo = f(1)
  const hi = f(1)
  if (((hi << 1) | lo) !== 0) return null
  if (f(1) === 1) {
    f(3)
    return over ? null : { keyframe: false, shown: true, frames: 1 }
  }
  const keyframe = f(1) === 0
  const shown = f(1) === 1
  f(1)
  if (keyframe) {
    if (f(24) !== 0x498342) return null
    if (f(3) === 7) return null
    f(1)
    const w = f(16) + 1
    const h = f(16) + 1
    if (w !== decl.width || h !== decl.height) return null
  }
  return over ? null : { keyframe, shown, frames: 1 }
}

/**
 * The rules of one video stream (one GOP): the first frame is a keyframe
 * marked K, every later one an inter frame without K. One per stream.
 */
export class GopChecker {
  private frames = 0

  /** Validate the next frame on the stream; null = reset the stream. */
  check(markedKey: boolean, b: Uint8Array, decl: ShareDecl): FrameInfo | null {
    const info = parseFrame(b, decl)
    if (!info) return null
    if (this.frames === 0) {
      if (!markedKey || !info.keyframe) return null
    } else if (markedKey || info.keyframe) return null
    this.frames++
    return info
  }
}
