// Screen share encoding through WebCodecs VideoEncoder, on the engine worker
// (docs/protocol.md section 9). One ShareEncoder per live share id:
//
//   VideoFrame (from the capture) -> offer() -> VideoEncoder (VP9, realtime)
//     -> one 0x04 stream per keyframe: [0x04][share_id][gop] then frames
//
// Drop, never queue: a frame is closed without encoding when it comes too
// soon for the target frame rate, when the encoder already has more than one
// frame queued, or when the current GOP stream's byte budget is used up
// (QUIC is not taking the bytes). Dropping before encode() keeps the
// bitstream intact; a frame lost after encoding (too big, failed write) ends
// the GOP and the next frame is a keyframe on a new stream.
//
// A keyframe is encoded every 5 s, on KeyframeRequest (requestKeyframe) and
// after a failed stream, at most once per second. When a new GOP starts while
// the previous stream still has unsent bytes, that stream is reset
// (superseded): its frames would only arrive late.
//
// RateController adapts to the link once a second: backpressure (frames
// dropped for the budget, bytes stuck in the stream) and the Pong's QUIC RTT
// and datagram loss lower the bitrate first, then the frame rate; only when
// both are at their floor and the link is still congested is the resolution
// stepped down, which needs a new ScreenShareStart (the declared size is
// fixed per share), so it is reported through onRescale.
//
// Shape changes: the coded size is fixed per share (every keyframe must
// match it), but the captured surface is not: the user resizes the shared
// window or the tab switches. Handing VideoEncoder a frame of another aspect
// would stretch it to the coded size, so such a frame is first scaled to fit
// inside the coded size, centred on black (letterbox or pillarbox), on an
// OffscreenCanvas; frames that already match go straight through and cost
// nothing extra. Viewers keep watching without a gap. Once the new shape has
// held for RESHAPE_SETTLE_MS, onReshape asks for a new ScreenShareStart at
// the shape's own size, so the bars do not stay for the rest of the share.
//
// Compiles under the app and worker tsconfigs (WebCodecs is in both libs).

import type { VideoSendStream } from '../net/transport'
import { VIDEO_RESET_SUPERSEDED } from '../net/transport'
import { DEFAULT_MAX_FRAME_BYTES, encodeVideoChunk, encodeVideoUpHeader } from './framing'

/** VP9 profile 0, level 1.0, 8-bit: what we send (validate.ts accepts any two-digit level). */
export const VP9_CODEC = 'vp09.00.10.08'
export const KEYFRAME_INTERVAL_MS = 5000
/** Keyframes (requested or after a failure) at most this often. */
export const MIN_KEYFRAME_GAP_MS = 1000
/** Used when the server announces no max_bitrate. */
export const DEFAULT_SHARE_BITRATE = 2_500_000
export const DEFAULT_SHARE_FPS = 30
/** Smallest coded size the server accepts. */
export const MIN_DIM = 16
/** Resolution steps (scale factors) the controller may take. */
export const SCALE_STEPS = [1, 0.75, 0.5, 0.375] as const
const FPS_STEPS = [30, 24, 20, 15, 10, 5]
/** A letterboxed source shape held this long asks for a restart at its own size. */
export const RESHAPE_SETTLE_MS = 2000

/**
 * Where a srcW x srcH source lands when scaled to fit inside w x h (centred,
 * even offsets for 4:2:0), or null when it fills it within a pixel or two of
 * rounding: no bars needed.
 */
export function letterboxRect(srcW: number, srcH: number, w: number, h: number): { x: number; y: number; width: number; height: number } | null {
  if (!(srcW > 0 && srcH > 0)) return null
  const k = Math.min(w / srcW, h / srcH)
  const dw = Math.min(w, Math.round(srcW * k))
  const dh = Math.min(h, Math.round(srcH * k))
  const tol = (n: number) => Math.max(2, n * 0.01)
  if (w - dw <= tol(w) && h - dh <= tol(h)) return null
  return { x: Math.floor((w - dw) / 4) * 2, y: Math.floor((h - dh) / 4) * 2, width: dw, height: dh }
}

/** Fit src into max keeping the aspect ratio, times scale; even, >= MIN_DIM. */
export function fitDims(
  srcW: number,
  srcH: number,
  maxW: number,
  maxH: number,
  scale = 1,
): { width: number; height: number } {
  const w0 = srcW > 0 ? srcW : maxW || 1280
  const h0 = srcH > 0 ? srcH : maxH || 720
  let k = Math.min(1, maxW > 0 ? maxW / w0 : 1, maxH > 0 ? maxH / h0 : 1) * scale
  if (!(k > 0)) k = 1
  const even = (v: number, cap: number) => {
    let x = Math.max(MIN_DIM, Math.floor((v * k) / 2) * 2)
    if (cap > 0) x = Math.min(x, cap - (cap % 2))
    return x
  }
  return { width: even(w0, maxW), height: even(h0, maxH) }
}

export interface ShareVideoConfig {
  width: number
  height: number
  bitrate: number
  framerate: number
}

export function videoEncoderConfig(c: ShareVideoConfig): VideoEncoderConfig {
  const cfg: VideoEncoderConfig & { contentHint?: string } = {
    codec: VP9_CODEC,
    width: c.width,
    height: c.height,
    bitrate: Math.round(c.bitrate),
    framerate: c.framerate,
    latencyMode: 'realtime',
    bitrateMode: 'variable',
    hardwareAcceleration: 'no-preference',
    // Text and UI: keep detail rather than motion (ignored where unknown).
    contentHint: 'detail',
  }
  return cfg
}

/** Whether this browser can encode the share the way we need. */
export async function videoEncoderSupported(c: ShareVideoConfig): Promise<boolean> {
  if (typeof VideoEncoder === 'undefined') return false
  try {
    const r = await VideoEncoder.isConfigSupported(videoEncoderConfig(c))
    return r.supported === true
  } catch {
    return false
  }
}

// ─── rate control ─────────────────────────────────────────────────────────

/** What the controller looks at once a second. */
export interface LinkSample {
  /** Frames dropped because the stream budget was used up, since the last sample. */
  budgetDrops: number
  /** Seconds of video queued in the streams, at the current target bitrate. */
  fill: number
  /** How much that backlog grew since the last sample, seconds. */
  growth?: number
  /** QUIC RTT from the last Pong, ms. */
  rttMs?: number
  /** Datagram loss the server saw since the last Pong, 0..1. */
  loss?: number
}

export interface RateState {
  bitrate: number
  fps: number
  /** Index into SCALE_STEPS. */
  scale: number
}

export class RateController {
  state: RateState
  private readonly maxBitrate: number
  private readonly maxFps: number
  private readonly minBitrate: number
  private congested = 0
  private clean = 0
  private baseRtt = Infinity
  private lastRescale = -Infinity

  constructor(maxBitrate: number, maxFps: number, initial?: RateState) {
    this.maxBitrate = maxBitrate
    this.maxFps = maxFps
    this.minBitrate = Math.min(maxBitrate, Math.max(150_000, maxBitrate * 0.1))
    this.state = initial ? { ...initial } : { bitrate: maxBitrate, fps: maxFps, scale: 0 }
  }

  /**
   * One sample; returns what changed: 'rate' (bitrate or fps: reconfigure),
   * 'scale' (resolution: restart the share) or null.
   */
  sample(s: LinkSample, now: number): 'rate' | 'scale' | null {
    if (s.rttMs !== undefined && s.rttMs > 0) this.baseRtt = Math.min(this.baseRtt, s.rttMs)
    const rttHigh = s.rttMs !== undefined && Number.isFinite(this.baseRtt) && s.rttMs > 150 && s.rttMs > this.baseRtt * 2 + 50
    const congested = s.budgetDrops > 0 || s.fill > 0.2 || (s.growth ?? 0) > 0.05 || (s.loss ?? 0) > 0.05 || rttHigh
    const st = this.state
    if (congested) {
      this.clean = 0
      this.congested++
      if (st.bitrate > this.minBitrate) {
        st.bitrate = Math.max(this.minBitrate, Math.round(st.bitrate * 0.7))
        return 'rate'
      }
      const lower = FPS_STEPS.find((f) => f < st.fps)
      if (lower !== undefined && lower >= 5) {
        st.fps = lower
        return 'rate'
      }
      if (this.congested >= 3 && st.scale < SCALE_STEPS.length - 1 && now - this.lastRescale > 10_000) {
        st.scale++
        this.congested = 0
        this.lastRescale = now
        return 'scale'
      }
      return null
    }
    this.congested = 0
    // Only an empty queue counts as room to grow.
    if (s.fill > 0.05) {
      this.clean = 0
      return null
    }
    this.clean++
    if (this.clean < 3) return null
    if (st.bitrate < this.maxBitrate) {
      st.bitrate = Math.min(this.maxBitrate, Math.round(st.bitrate * 1.15))
      return 'rate'
    }
    if (st.fps < this.maxFps) {
      st.fps = Math.min(this.maxFps, FPS_STEPS.slice().reverse().find((f) => f > st.fps) ?? this.maxFps)
      return 'rate'
    }
    if (st.scale > 0 && this.clean >= 20 && now - this.lastRescale > 10_000) {
      st.scale--
      this.clean = 0
      this.lastRescale = now
      return 'scale'
    }
    return null
  }
}

// ─── encoder ──────────────────────────────────────────────────────────────

export interface ShareEncoderStats {
  /** Frames encoded in the last second. */
  fps: number
  /** Bits written to streams in the last second. */
  bitrate: number
  /** Frames dropped (budget, encoder queue, oversize) since start. */
  dropped: number
  keyframes: number
  framesEncoded: number
  /** GOP streams reset because a newer GOP superseded them. */
  superseded: number
  /** Frames encoded letterboxed (source shape differed from the coded size). */
  letterboxed: number
  /** Time spent drawing those frames (the synchronous part), ms in total. */
  letterboxMs: number
  /** The captured surface's size, as of the last frame. */
  sourceWidth: number
  sourceHeight: number
  width: number
  height: number
  targetBitrate: number
  targetFps: number
}

export interface ShareEncoderOptions {
  shareId: number
  /** Coded size, as declared in ScreenShareStart. */
  width: number
  height: number
  /** Declared frame rate: the ceiling. */
  maxFps: number
  maxBitrate: number
  maxFrameBytes?: number
  /** Start from this rate state (after a rescale or reconnect). */
  rate?: RateState
  /** Open a 0x04 stream (NetSession.openVideoStream); null when not connected. */
  openStream: (header: Uint8Array<ArrayBuffer>, budget: number) => VideoSendStream | null
  /** The controller wants another resolution step (index into SCALE_STEPS). */
  onRescale?: (rate: RateState) => void
  /**
   * The source has had a shape other than the coded size's for
   * RESHAPE_SETTLE_MS (it is being letterboxed): share again at this size.
   * Asked once per source size.
   */
  onReshape?: (srcWidth: number, srcHeight: number) => void
  onError?: (e: Error) => void
  now?: () => number
}

interface Gop {
  stream: VideoSendStream
  /** Encoder timestamp (us) of its keyframe. */
  startUs: number
}

export class ShareEncoder {
  readonly shareId: number
  readonly width: number
  readonly height: number
  private enc: VideoEncoder | null = null
  private readonly now: () => number
  private readonly maxFrameBytes: number
  private readonly rc: RateController
  private cur: Gop | null = null
  private prev: Gop | null = null
  private gop = 0
  private needKey = true
  private lastKeyAt = -Infinity
  private lastAcceptAt = -Infinity
  private lastTsUs = -1
  private closed = false
  private budgetDrops = 0
  private secFrames = 0
  private secBytes = 0
  private statsAt: number
  private last = { fps: 0, bitrate: 0 }
  private link: { rttMs?: number; loss?: number } = {}
  private lastBacklog = 0
  private readonly counters = { dropped: 0, keyframes: 0, framesEncoded: 0, superseded: 0, letterboxed: 0, letterboxMs: 0 }
  // The captured surface's size and since when it has had it.
  private srcW = 0
  private srcH = 0
  private srcSince = 0
  private reshapeAsked = false
  /** The letterbox canvas, made on first need; rect: where the source was last drawn. */
  private box: { canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D; rect: string } | null = null

  constructor(private readonly options: ShareEncoderOptions) {
    this.shareId = options.shareId
    this.width = options.width
    this.height = options.height
    this.now = options.now ?? (() => performance.now())
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES
    this.rc = new RateController(options.maxBitrate, options.maxFps, options.rate)
    this.statsAt = this.now()
  }

  get rate(): RateState {
    return { ...this.rc.state }
  }

  /**
   * The stream byte budget: about 0.4 s at the current target, at least
   * 96 KiB. Keyframes always go out (only deltas check it), so a large
   * keyframe may overshoot it; the deltas after it wait for room.
   */
  private budget(): number {
    return Math.min(4 << 20, Math.max(96 << 10, Math.round((this.rc.state.bitrate * 0.4) / 8)))
  }

  /** KeyframeRequest from the server (or a new viewer): the next frame is a keyframe, rate limited. */
  requestKeyframe(): void {
    this.needKey = true
  }

  /** The last Pong: QUIC RTT and the server's view of our datagram loss. */
  setLink(l: { rttMs?: number; loss?: number }): void {
    this.link = { ...l }
  }

  /** Take one captured frame: encode it or drop it. Always closes frame. */
  offer(frame: VideoFrame): void {
    if (this.closed) {
      frame.close()
      return
    }
    const now = this.now()
    this.tick(now)
    this.watchShape(frame, now)
    // Frame rate: the capture may run faster than the target.
    const interval = 1000 / this.rc.state.fps
    if (now - this.lastAcceptAt < interval * 0.85) {
      frame.close()
      return
    }
    let enc: VideoEncoder
    try {
      enc = this.ensure()
    } catch (e) {
      frame.close()
      this.fail(e)
      return
    }
    if (enc.encodeQueueSize > 1) return this.drop(frame)
    const s = this.cur?.stream
    const streamOk = s !== undefined && s.desiredSize !== null
    if (!streamOk) this.needKey = true
    const wantKey = this.needKey || now - this.lastKeyAt >= KEYFRAME_INTERVAL_MS
    const key = wantKey && (now - this.lastKeyAt >= MIN_KEYFRAME_GAP_MS || this.lastKeyAt === -Infinity)
    if (!key) {
      // Deltas need a working stream with room.
      if (!streamOk) return this.drop(frame)
      if ((s.desiredSize ?? 0) <= 0) {
        this.budgetDrops++
        return this.drop(frame)
      }
    }
    this.lastAcceptAt = now
    // A monotonic timestamp of our own: capture timestamps may repeat or be 0 (the fallback path).
    const ts = Math.max(this.lastTsUs + 1, Math.round(now * 1000))
    this.lastTsUs = ts
    let f: VideoFrame
    try {
      f = this.letterbox(frame, ts) ?? new VideoFrame(frame, { timestamp: ts })
    } catch {
      frame.close()
      return
    }
    frame.close()
    try {
      enc.encode(f, { keyFrame: key })
      if (key) {
        this.needKey = false
        this.lastKeyAt = now
      }
    } catch (e) {
      this.fail(e)
    } finally {
      f.close()
    }
  }

  /** Track the source size; ask for a reshape once a letterboxed shape has settled. */
  private watchShape(frame: VideoFrame, now: number): void {
    const w = frame.displayWidth
    const h = frame.displayHeight
    if (w !== this.srcW || h !== this.srcH) {
      this.srcW = w
      this.srcH = h
      this.srcSince = now
      this.reshapeAsked = false
      return
    }
    if (this.reshapeAsked || !this.options.onReshape || now - this.srcSince < RESHAPE_SETTLE_MS) return
    if (!letterboxRect(w, h, this.width, this.height)) return
    this.reshapeAsked = true
    this.options.onReshape(w, h)
  }

  /**
   * frame fitted inside the coded size on black, as a new frame stamped ts;
   * null when it already has the coded size's shape (or there is no
   * OffscreenCanvas: it is then stretched, as before).
   */
  private letterbox(frame: VideoFrame, ts: number): VideoFrame | null {
    const r = letterboxRect(frame.displayWidth, frame.displayHeight, this.width, this.height)
    if (!r || typeof OffscreenCanvas === 'undefined') return null
    const t0 = this.now()
    let b = this.box
    if (!b) {
      const canvas = new OffscreenCanvas(this.width, this.height)
      const ctx = canvas.getContext('2d', { alpha: false })
      if (!ctx) return null
      b = this.box = { canvas, ctx, rect: '' }
    }
    // The bars only need painting when the picture moved; drawImage covers the rest.
    const key = `${r.x},${r.y},${r.width},${r.height}`
    if (b.rect !== key) {
      b.ctx.fillStyle = '#000'
      b.ctx.fillRect(0, 0, this.width, this.height)
      b.rect = key
    }
    b.ctx.drawImage(frame, r.x, r.y, r.width, r.height)
    const out = new VideoFrame(b.canvas, { timestamp: ts })
    this.counters.letterboxed++
    this.counters.letterboxMs += this.now() - t0
    return out
  }

  private drop(frame: VideoFrame): void {
    this.counters.dropped++
    frame.close()
  }

  private config(): VideoEncoderConfig {
    return videoEncoderConfig({ width: this.width, height: this.height, bitrate: this.rc.state.bitrate, framerate: this.rc.state.fps })
  }

  private ensure(): VideoEncoder {
    if (this.enc && this.enc.state === 'configured') return this.enc
    const enc = new VideoEncoder({
      output: (chunk) => this.onChunk(chunk),
      error: (e) => this.fail(e),
    })
    enc.configure(this.config())
    this.enc = enc
    this.needKey = true
    return enc
  }

  private fail(e: unknown): void {
    // A failed encoder is closed for good: a new one (and a keyframe) on the next frame.
    if (this.enc && this.enc.state !== 'closed') {
      try {
        this.enc.close()
      } catch {
        /* closed */
      }
    }
    this.enc = null
    this.needKey = true
    this.lastKeyAt = -Infinity
    this.options.onError?.(e instanceof Error ? e : new Error(String(e)))
  }

  private onChunk(chunk: EncodedVideoChunk): void {
    if (this.closed) return
    const data = new Uint8Array(chunk.byteLength)
    chunk.copyTo(data)
    const key = chunk.type === 'key'
    if (data.length === 0 || data.length > this.maxFrameBytes) {
      // Lost after encoding: the GOP is broken from here on.
      this.counters.dropped++
      this.endGop()
      this.needKey = true
      this.lastKeyAt = -Infinity
      return
    }
    if (key) this.startGop(chunk.timestamp)
    const g = this.cur
    if (!g) {
      this.counters.dropped++
      this.needKey = true
      return
    }
    const tsUs = Math.max(0, chunk.timestamp - g.startUs)
    let bytes: Uint8Array<ArrayBuffer>
    try {
      bytes = encodeVideoChunk({ key, tsUs: Math.min(tsUs, 0xffffffff), data }, this.maxFrameBytes)
    } catch {
      this.counters.dropped++
      this.endGop()
      this.needKey = true
      return
    }
    if (!g.stream.write(bytes)) {
      this.counters.dropped++
      this.endGop()
      this.needKey = true
      return
    }
    if (key) this.counters.keyframes++
    this.counters.framesEncoded++
    this.secFrames++
    this.secBytes += bytes.length
    if (tsUs > 0xf0000000) this.needKey = true // ts_us is a u32: start a new GOP well before it wraps
  }

  private startGop(startUs: number): void {
    // The finishing GOP is superseded when a good part of it is still unsent
    // (a frame or two in flight is normal).
    const behind = this.budget() / 4
    const old = this.cur
    if (this.prev) {
      // Never more than two open 0x04 streams.
      if (this.prev.stream.buffered > 0) {
        this.prev.stream.reset(VIDEO_RESET_SUPERSEDED)
        this.counters.superseded++
      }
      this.prev = null
    }
    if (old) {
      if (old.stream.buffered > behind && old.stream.desiredSize !== null) {
        old.stream.reset(VIDEO_RESET_SUPERSEDED)
        this.counters.superseded++
      } else {
        old.stream.finish()
        this.prev = old
      }
    }
    this.cur = null
    this.gop = (this.gop + 1) >>> 0
    const stream = this.options.openStream(encodeVideoUpHeader({ shareId: this.shareId, gop: this.gop }), this.budget())
    if (stream) this.cur = { stream, startUs }
  }

  /** The current GOP cannot continue: FIN it. */
  private endGop(): void {
    const g = this.cur
    this.cur = null
    if (g) g.stream.finish()
  }

  /** Once a second: stats and rate control. */
  private tick(now: number): void {
    const dt = now - this.statsAt
    if (dt < 1000) return
    this.last = { fps: (this.secFrames * 1000) / dt, bitrate: (this.secBytes * 8000) / dt }
    this.secFrames = 0
    this.secBytes = 0
    this.statsAt = now
    let queued = 0
    for (const g of [this.prev, this.cur]) if (g && g.stream.desiredSize !== null) queued += g.stream.buffered
    const fill = (queued * 8) / this.rc.state.bitrate
    const sample: LinkSample = { budgetDrops: this.budgetDrops, fill, growth: fill - this.lastBacklog }
    this.lastBacklog = fill
    if (this.link.rttMs !== undefined) sample.rttMs = this.link.rttMs
    if (this.link.loss !== undefined) sample.loss = this.link.loss
    this.budgetDrops = 0
    this.link = {}
    const change = this.rc.sample(sample, now)
    if (change === 'rate' && this.enc && this.enc.state === 'configured') {
      try {
        this.enc.configure(this.config())
      } catch (e) {
        this.fail(e)
      }
    } else if (change === 'scale') {
      this.options.onRescale?.(this.rate)
    }
  }

  stats(): ShareEncoderStats {
    this.tick(this.now())
    return {
      fps: this.last.fps,
      bitrate: this.last.bitrate,
      ...this.counters,
      sourceWidth: this.srcW,
      sourceHeight: this.srcH,
      width: this.width,
      height: this.height,
      targetBitrate: this.rc.state.bitrate,
      targetFps: this.rc.state.fps,
    }
  }

  /** Stop: FIN the current GOP (resetting nothing), close the encoder. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.prev = null
    this.box = null
    this.endGop()
    if (this.enc && this.enc.state !== 'closed') {
      try {
        this.enc.close()
      } catch {
        /* closed */
      }
    }
    this.enc = null
  }
}
