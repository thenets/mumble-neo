// Screen share encoding through WebCodecs VideoEncoder, on the engine worker
// (docs/protocol.md section 9). One ShareEncoder per live share id:
//
//   VideoFrame (from the capture) -> offer() -> VideoEncoder (VP9, realtime)
//     -> one 0x04 stream per keyframe: [0x04][share_id][gop] then frames
//
// Two modes (ShareMode, docs/protocol.md section 9):
//
//   quality: at most 5 fps (QUALITY_MAX_FPS); the bitrate goes into sharpness
//     (contentHint 'detail'). Frames are taken as the capture offers them, the
//     first one at least 1/fps after the last (the gate). Under congestion the
//     bitrate goes down first, then the frame rate (5, 3, 2, 1), and only then
//     the resolution.
//   fast: a fixed frame clock (video/clock.ts) at the declared rate, 30 fps
//     (contentHint 'motion'): every slot encodes the newest captured frame,
//     or the last one again when the screen did not change, stamped with the
//     slot's grid time, so frames leave evenly spaced. The frame rate is held:
//     congestion lowers the bitrate, then the resolution, never the fps.
//
// Drop, never queue: a frame is closed without encoding when it comes too
// soon for the target frame rate (quality), when the encoder already has more
// than one frame queued, or when the current GOP stream's byte budget is used
// up (QUIC is not taking the bytes); in fast mode that slot is lost, never
// caught up later. Dropping before encode() keeps the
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
// and datagram loss lower the bitrate first, then (quality only) the frame
// rate; only when those are at their floor and the link is still congested
// is the resolution stepped down, which needs a new ScreenShareStart (the declared size is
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

import type { ShareMode } from '../contracts/engine'
import type { VideoSendStream } from '../net/transport'
import { VIDEO_RESET_SUPERSEDED } from '../net/transport'
import { FrameClock } from './clock'
import { DEFAULT_MAX_FRAME_BYTES, encodeVideoChunk, encodeVideoUpHeader } from './framing'

/** VP9 profile 0, level 1.0, 8-bit: what we send (validate.ts accepts any two-digit level). */
export const VP9_CODEC = 'vp09.00.10.08'
export const KEYFRAME_INTERVAL_MS = 5000
/** Keyframes (requested or after a failure) at most this often. */
export const MIN_KEYFRAME_GAP_MS = 1000
/** Used when the server announces no max_bitrate. */
export const DEFAULT_SHARE_BITRATE = 2_500_000
export const DEFAULT_SHARE_FPS = 30
export const DEFAULT_SHARE_MODE: ShareMode = 'fast'
/** High quality never goes above this. */
export const QUALITY_MAX_FPS = 5
/** The frame rates high quality steps down through under congestion. */
export const QUALITY_FPS_STEPS = [5, 3, 2, 1] as const
/** Smallest coded size the server accepts. */
export const MIN_DIM = 16
/** Resolution steps (scale factors) the controller may take. */
export const SCALE_STEPS = [1, 0.75, 0.5, 0.375] as const
/** Send times kept for the interval statistics (about 3 s at 30 fps). */
const SEND_TIMES = 90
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

/**
 * The frame rate a share in this mode declares: quality at most 5; fast the
 * server's max_fps (30 without one), capped by what the capture reports, but
 * a capture reporting less than 10 fps does not cap it (the frame clock
 * repeats frames: a still screen reports its last change, not its ability).
 */
export function modeFramerate(mode: ShareMode, serverMaxFps: number, captureFps: number): number {
  const server = serverMaxFps > 0 ? serverMaxFps : DEFAULT_SHARE_FPS
  if (mode === 'quality') return Math.max(1, Math.min(server, QUALITY_MAX_FPS))
  const cap = captureFps >= 10 ? Math.ceil(captureFps) : DEFAULT_SHARE_FPS
  return Math.max(1, Math.min(server, DEFAULT_SHARE_FPS, cap))
}

/** MediaStreamTrack.contentHint and VideoEncoderConfig.contentHint for a mode. */
export function modeContentHint(mode: ShareMode): 'detail' | 'motion' {
  return mode === 'quality' ? 'detail' : 'motion'
}

export interface ShareVideoConfig {
  width: number
  height: number
  bitrate: number
  framerate: number
  /** Default 'detail'. */
  contentHint?: 'detail' | 'motion'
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
    // Text and UI keep detail (quality); fast keeps motion (ignored where unknown).
    contentHint: c.contentHint ?? 'detail',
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

/**
 * quality: bitrate, then fps (5, 3, 2, 1), then resolution; never above 5 fps.
 * fast: bitrate, then resolution; the fps stays at maxFps.
 */
export class RateController {
  state: RateState
  readonly mode: ShareMode
  private readonly maxBitrate: number
  private readonly maxFps: number
  private readonly minBitrate: number
  private congested = 0
  private clean = 0
  private baseRtt = Infinity
  private lastRescale = -Infinity

  constructor(maxBitrate: number, maxFps: number, initial?: RateState, mode: ShareMode = DEFAULT_SHARE_MODE) {
    this.mode = mode
    this.maxBitrate = maxBitrate
    this.maxFps = mode === 'quality' ? Math.max(1, Math.min(maxFps, QUALITY_MAX_FPS)) : maxFps
    this.minBitrate = Math.min(maxBitrate, Math.max(150_000, maxBitrate * 0.1))
    this.state = initial ? { ...initial } : { bitrate: maxBitrate, fps: this.maxFps, scale: 0 }
    this.state.bitrate = Math.min(this.state.bitrate, maxBitrate)
    // Fast holds its frame rate; quality starts no higher than its ceiling.
    this.state.fps = mode === 'fast' ? this.maxFps : Math.min(this.state.fps, this.maxFps)
  }

  /** The next lower quality frame rate, or undefined at the floor. */
  private lowerFps(): number | undefined {
    if (this.mode !== 'quality') return undefined
    return QUALITY_FPS_STEPS.find((f) => f < this.state.fps)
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
      const lower = this.lowerFps()
      if (lower !== undefined) {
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
    if (this.mode === 'quality' && st.fps < this.maxFps) {
      st.fps = Math.min(this.maxFps, [...QUALITY_FPS_STEPS].reverse().find((f) => f > st.fps) ?? this.maxFps)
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
  mode: ShareMode
  /** Bytes per encoded frame over the last second. */
  bytesPerFrame: number
  /** Frame clock (fast): slots that sent the last frame again (the screen did not change). */
  repeated: number
  /** Frame clock slots lost to a late timer (never caught up). */
  clockMissed: number
  /** Wall-clock interval between frames handed to the encoder, last ~3 s: mean and standard deviation, ms. */
  sendIntervalMs: number
  sendJitterMs: number
  /**
   * Frame clock: how late after its slot's grid time each of those frames was
   * handed over (the timer's lateness, which a loaded machine adds and the
   * clock cannot take back), standard deviation, ms; 0 without a clock.
   */
  slotLateJitterMs: number
  /** Frame clock: the most any of those frames' timestamps strayed from the slot grid (whole intervals apart), ms. */
  offGridMs: number
}

/** Mean and standard deviation of the intervals between times (ms). */
export function intervalStats(times: readonly number[]): { mean: number; stddev: number } {
  if (times.length < 2) return { mean: 0, stddev: 0 }
  let sum = 0
  let sq = 0
  const n = times.length - 1
  for (let i = 1; i < times.length; i++) {
    const d = times[i]! - times[i - 1]!
    sum += d
    sq += d * d
  }
  const mean = sum / n
  return { mean, stddev: Math.sqrt(Math.max(0, sq / n - mean * mean)) }
}

export interface ShareEncoderOptions {
  shareId: number
  /** Coded size, as declared in ScreenShareStart. */
  width: number
  height: number
  /** Declared frame rate: the ceiling (and, in fast mode, the clock's rate). */
  maxFps: number
  maxBitrate: number
  /** Default 'fast'. Sets the rate policy and the encoder's contentHint. */
  mode?: ShareMode
  /**
   * 'gate' (default): encode a captured frame when it comes at least ~1/fps
   * after the last. 'clock': a FrameClock at the target fps (fast shares).
   */
  pacing?: 'gate' | 'clock'
  /** Timers for the frame clock (tests). */
  setTimer?: (f: () => void, ms: number) => unknown
  clearTimer?: (h: unknown) => void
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
  /** Gate pacing: when the next frame is due (ms). */
  private nextDue = -Infinity
  private lastTsUs = -1
  private closed = false
  private budgetDrops = 0
  private secFrames = 0
  private secBytes = 0
  private statsAt: number
  private last = { fps: 0, bitrate: 0, bytesPerFrame: 0 }
  private link: { rttMs?: number; loss?: number } = {}
  private lastBacklog = 0
  private readonly counters = { dropped: 0, keyframes: 0, framesEncoded: 0, superseded: 0, letterboxed: 0, letterboxMs: 0, repeated: 0 }
  readonly mode: ShareMode
  private readonly clock: FrameClock<VideoFrame> | null
  /** When frames were handed to the encoder (ms), the last SEND_TIMES. */
  private readonly sendTimes: number[] = []
  /** Their timestamps (ms), alongside. */
  private readonly sendStamps: number[] = []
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
    this.mode = options.mode ?? DEFAULT_SHARE_MODE
    this.rc = new RateController(options.maxBitrate, options.maxFps, options.rate, this.mode)
    this.statsAt = this.now()
    this.clock =
      options.pacing === 'clock'
        ? new FrameClock<VideoFrame>({
            intervalMs: 1000 / this.rc.state.fps,
            now: this.now,
            onSlot: (f, slotMs, fresh) => this.onSlot(f, slotMs, fresh),
            ...(options.setTimer ? { setTimer: options.setTimer } : {}),
            ...(options.clearTimer ? { clearTimer: options.clearTimer } : {}),
          })
        : null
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

  /**
   * Take one captured frame (always: it is closed here or by the clock).
   * Gate pacing encodes or drops it now; clock pacing keeps it for the next
   * slot.
   */
  offer(frame: VideoFrame): void {
    if (this.closed) {
      frame.close()
      return
    }
    const now = this.now()
    this.tick(now)
    if (!this.closed) this.watchShape(frame, now)
    // tick() or watchShape() may have ended this encoder (a restart).
    if (this.closed) {
      frame.close()
      return
    }
    if (this.clock) {
      this.clock.push(frame)
      return
    }
    // Frame rate: the capture may run faster than the target. A frame is
    // taken up to 15% early (capture jitter), but each one moves the next due
    // time a whole interval on, so the rate never exceeds the target.
    if (now < this.nextDue - (1000 / this.rc.state.fps) * 0.15) {
      frame.close()
      return
    }
    // A monotonic timestamp of our own: capture timestamps may repeat or be 0 (the fallback path).
    this.encodeFrame(frame, now, Math.max(this.lastTsUs + 1, Math.round(now * 1000)))
    frame.close()
  }

  /** A frame clock slot: the newest frame (borrowed), stamped with the slot's grid time. */
  private onSlot(frame: VideoFrame, slotMs: number, fresh: boolean): void {
    if (this.closed) return
    const now = this.now()
    this.tick(now)
    if (this.closed) return
    if (!fresh) this.counters.repeated++
    this.encodeFrame(frame, now, Math.max(this.lastTsUs + 1, Math.round(slotMs * 1000)))
  }

  /** Encode src (or count a drop) at timestamp ts. Never closes src. */
  private encodeFrame(src: VideoFrame, now: number, ts: number): void {
    let enc: VideoEncoder
    try {
      enc = this.ensure()
    } catch (e) {
      this.fail(e)
      return
    }
    if (enc.encodeQueueSize > 1) return this.drop()
    const s = this.cur?.stream
    const streamOk = s !== undefined && s.desiredSize !== null
    if (!streamOk) this.needKey = true
    const wantKey = this.needKey || now - this.lastKeyAt >= KEYFRAME_INTERVAL_MS
    const key = wantKey && (now - this.lastKeyAt >= MIN_KEYFRAME_GAP_MS || this.lastKeyAt === -Infinity)
    if (!key) {
      // Deltas need a working stream with room.
      if (!streamOk) return this.drop()
      if ((s.desiredSize ?? 0) <= 0) {
        this.budgetDrops++
        return this.drop()
      }
    }
    const interval = 1000 / this.rc.state.fps
    // No credit piles up while the screen is still: at most half an interval.
    this.nextDue = this.nextDue === -Infinity ? now + interval : Math.max(this.nextDue + interval, now + interval / 2)
    this.lastTsUs = ts
    let f: VideoFrame
    try {
      f = this.letterbox(src, ts) ?? new VideoFrame(src, { timestamp: ts })
    } catch {
      return
    }
    this.sendTimes.push(now)
    this.sendStamps.push(ts / 1000)
    if (this.sendTimes.length > SEND_TIMES) this.sendTimes.shift()
    if (this.sendStamps.length > SEND_TIMES) this.sendStamps.shift()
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

  private drop(): void {
    this.counters.dropped++
  }

  private config(): VideoEncoderConfig {
    return videoEncoderConfig({
      width: this.width,
      height: this.height,
      bitrate: this.rc.state.bitrate,
      framerate: this.rc.state.fps,
      contentHint: modeContentHint(this.mode),
    })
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
    this.last = {
      fps: (this.secFrames * 1000) / dt,
      bitrate: (this.secBytes * 8000) / dt,
      bytesPerFrame: this.secFrames > 0 ? this.secBytes / this.secFrames : 0,
    }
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
    if (change === 'rate') this.clock?.setInterval(1000 / this.rc.state.fps)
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

  /** slotLateJitterMs and offGridMs (see ShareEncoderStats). */
  private clockStats(): { slotLateJitterMs: number; offGridMs: number } {
    const clock = this.clock
    if (!clock) return { slotLateJitterMs: 0, offGridMs: 0 }
    const late = this.sendTimes.map((t, i) => t - this.sendStamps[i]!)
    const mean = late.reduce((a, b) => a + b, 0) / Math.max(1, late.length)
    const slotLateJitterMs = Math.sqrt(late.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, late.length))
    let offGridMs = 0
    const I = clock.intervalMs
    for (let i = 1; i < this.sendStamps.length; i++) {
      const d = this.sendStamps[i]! - this.sendStamps[i - 1]!
      offGridMs = Math.max(offGridMs, Math.abs(d - Math.max(1, Math.round(d / I)) * I))
    }
    return { slotLateJitterMs, offGridMs }
  }

  stats(): ShareEncoderStats {
    this.tick(this.now())
    const iv = intervalStats(this.sendTimes)
    return {
      fps: this.last.fps,
      bitrate: this.last.bitrate,
      bytesPerFrame: this.last.bytesPerFrame,
      ...this.counters,
      mode: this.mode,
      clockMissed: this.clock?.stats.missed ?? 0,
      sendIntervalMs: iv.mean,
      sendJitterMs: iv.stddev,
      ...this.clockStats(),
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
    this.clock?.close()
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
