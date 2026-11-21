// Screen share encoding through WebCodecs VideoEncoder, on the engine worker
// (docs/protocol.md section 9). One ShareEncoder per live share id:
//
//   VideoFrame (from the capture) -> offer() -> one VideoEncoder per layer
//     (VP9, realtime) -> per layer, one 0x04 stream per keyframe:
//     [0x04][share_id][layer][gop] then frames [n][flags K|T][ts_us][vp9]
//
// Layers (simulcastPlan): a share whose coded size is larger than 1280x720
// is sent twice, simulcast: layer 0 at the coded size and layer 1, the same
// picture fitted into 1280x720 (even dims), when that is clearly smaller.
// Layer 1 gets a quarter of the budget (max_bitrate), layer 0 the rest. Both
// encoders take the same VideoFrame: it is letterboxed once (see below) at
// layer 0's size, and VideoEncoder scales it down for layer 1 itself
// (measured in headless Chromium at 1080p -> 720p: no synchronous cost,
// against 6-7 ms per frame for an OffscreenCanvas downscale, and the encode
// itself was faster too). Each layer has its own GOP sequence, streams,
// keyframes and stream budget. The server picks a layer per viewer.
//
// Temporal layers: a share can encode with scalabilityMode 'L1T2'/'L1T3'
// (when isConfigSupported accepts it; else none, and the share declares 1):
// 30, 15 and 7.5 fps in one stream, each frame's temporal id (the encoder's
// metadata.svc.temporalLayerId) in flag T, so the server can forward only
// the lower ones to a slow viewer. Keyframes are T 0. Neither mode asks for
// them by default (FAST_TEMPORAL_LAYERS): measured in Chromium on busy
// screen content, VP9 L1T3 costs 2-3x the bits of plain VP9 at the same
// target and its rate control ignores low targets (1080p: ~4.3 Mbit/s
// whatever is asked, against ~2 Mbit/s without), which no per-share cap
// survives; slow viewers get the small layer or the server's transcoded one.
//
// Two modes (ShareMode, docs/protocol.md section 9):
//
//   quality: at most 5 fps (QUALITY_MAX_FPS); the bitrate goes into sharpness
//     (contentHint 'detail'). Frames are taken as the capture offers them, the
//     first one at least 1/fps after the last (the gate).
//   fast: a fixed frame clock (video/clock.ts) at the declared rate, 30 fps
//     (contentHint 'motion'): every slot encodes the newest captured frame,
//     or the last one again when the screen did not change, stamped with the
//     slot's grid time, so frames leave evenly spaced. The frame rate is held.
//
// Drop, never queue: a frame is closed without encoding on a layer when it
// comes too soon for the target frame rate (quality), when that layer's
// encoder already has more than one frame queued, or when its current GOP
// stream's byte budget is used up (QUIC is not taking the bytes); in fast
// mode that slot is lost on that layer, never caught up later. Dropping
// before encode() keeps the bitstream intact (VP9's temporal pattern follows
// the frames it is given); a frame lost after encoding (too big, failed
// write, a temporal id out of range) ends the layer's GOP and its next frame
// is a keyframe on a new stream.
//
// Keyframes: every 5 s on layer 0 (and on a single-layer share), every 2 s on
// layer 1, so a viewer the server moves down waits little; on KeyframeRequest
// (requestKeyframe, for one layer or all) and after a failed stream, at most
// once per second per layer. When a new GOP starts while the previous stream
// of that layer still has unsent bytes, that stream is reset (superseded):
// its frames would only arrive late.
//
// The server's bandwidth cap (ShareBucket): the server polices each share
// with a token bucket (max_bitrate for all layers together, a burst of one
// second or one max_frame_bytes frame, each frame costing its VP9 bytes plus
// a 10-byte header allowance) and resets a GOP that exceeds it (0x14), which
// costs every viewer a GOP and the sharer a keyframe. The encoder keeps its
// own copy of that bucket, a little stricter (95% of the rate, 75% of the
// burst), and decides before encoding: a frame whose expected size (that
// layer's recent deltas, or its recent keyframes) the bucket cannot afford
// is skipped, the small layer first served, so layer 0 starves first. A
// keyframe that cannot be afforded waits (a periodic or requested one while
// the GOP goes on with deltas, which after 2 s must leave the whole
// keyframe's size in the bucket, so it fills, until it is full; for a
// requested one that fits the bucket, they leave it a growing part of the
// bucket at once, the whole keyframe after 1.5 s). Encoders overshoot their configured bitrate (VP9
// realtime VBR, keyframes): each layer's output over 2 s, scaled to every
// slot it was offered, is compared with its target, and the bitrate it is
// configured with is scaled down by target/actual (smoothed, at least
// 0.3x), relaxing back by 5% a second while it stays under. A 0x14 reset of
// our own stream all the same is a hard signal: RateController.cut().
//
// RateController adapts to the uplink once a second: backpressure (frames
// dropped for the budget, bytes stuck in the streams) and the Pong's QUIC
// RTT and datagram loss count as congestion.
//
//   single layer: the bitrate goes down first, then (quality only) the frame
//     rate (5, 3, 2, 1); only when those are at their floor and the link is
//     still congested is the resolution stepped down, which needs a new
//     ScreenShareStart (the declared size is fixed per share), so it is
//     reported through onRescale. Recovery goes back the same way.
//   simulcast: layer 0's bitrate goes down first; at its floor, still
//     congested, layer 0 is paused: nothing more is encoded on it (its
//     encoder and GOP counter are kept; its open stream is finished) and the
//     server moves its viewers to layer 1. Severe congestion in fast mode
//     (SEVERE_FILL_S of video stuck in the streams, two seconds running) pauses layer 0 at
//     once, without the steps, and halves the bitrates that remain. Then
//     layer 1's bitrate goes down, then (quality) the frame rate. No
//     resolution restart. Recovery: frame rate, layer 1's bitrate, then,
//     PAUSE_PROBE_MS after the pause and on a clean link, layer 0 resumes
//     at its floor with a keyframe on a new stream, and its
//     bitrate climbs back. A layer 0 that has to pause again within 10 s of
//     resuming, or before it held a clean link for 5 s, waits twice as long
//     before the next probe (at most 60 s). A link measured, while the
//     streams were backed up, to carry less than the small layer plus layer
//     0's floor (with a margin) gets no probe until that measure is
//     PROBE_CAPACITY_TRUST_MS old.
//
// Shape changes: the coded size is fixed per share (every keyframe must
// match it), but the captured surface is not: the user resizes the shared
// window or the tab switches. Handing VideoEncoder a frame of another aspect
// would stretch it to the coded size, so such a frame is first scaled to fit
// inside layer 0's size, centred on black (letterbox or pillarbox), on an
// OffscreenCanvas; both layers encode that frame. Frames that already match
// go straight through and cost nothing extra. Viewers keep watching without a
// gap. Once the new shape has held for RESHAPE_SETTLE_MS, onReshape asks for
// a new ScreenShareStart at the shape's own size, so the bars do not stay
// for the rest of the share.
//
// Camera video (docs/protocol.md section 12) runs on this same encoder with
// a policy of its own (ShareEncoderOptions.camera): its own stream kind
// (0x05), contentHint 'motion', its keyframe intervals, temporal layers, a
// frame clock at the step's rate, and video/cameraRate.ts's controller in
// place of RateController, which walks the camera ladder (bitrate, frame
// rate, size) instead. A frame rate it lowers in place is declared with a new
// CameraStart once it has held REDECLARE_MS (onRescale), as is every size
// step at once. Everything else (layers, the bucket copy, the overshoot
// loop, keyframe policy and requests, pausing the top layer) is shared.
//
// Compiles under the app and worker tsconfigs (WebCodecs is in both libs).

import type { ShareMode } from '../contracts/engine'
import type { VideoSendStream } from '../net/transport'
import { VIDEO_RESET_BANDWIDTH, VIDEO_RESET_SUPERSEDED } from '../net/transport'
import { CameraRateController } from './cameraRate'
import type { CameraStep } from './cameraPlan'
import { FrameClock } from './clock'
import { DEFAULT_MAX_FRAME_BYTES, MAX_TEMPORAL_LAYERS, encodeVideoChunk, encodeVideoUpHeader } from './framing'

/** VP9 profile 0, level 1.0, 8-bit: what we send (validate.ts accepts any two-digit level). */
export const VP9_CODEC = 'vp09.00.10.08'
/** Periodic keyframes on layer 0 (and on a single-layer share). */
export const KEYFRAME_INTERVAL_MS = 5000
/** Periodic keyframes on the small simulcast layer. */
export const SMALL_KEYFRAME_INTERVAL_MS = 2000
/** Keyframes (requested or after a failure) at most this often, per layer. */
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
/** Resolution steps (scale factors) the controller may take (single-layer shares). */
export const SCALE_STEPS = [1, 0.75, 0.5, 0.375] as const
/** Send times kept for the interval statistics (about 3 s at 30 fps). */
const SEND_TIMES = 90
/** A letterboxed source shape held this long asks for a restart at its own size. */
export const RESHAPE_SETTLE_MS = 2000
/** A coded size larger than this gets a second, smaller layer fitted into it. */
export const SIMULCAST_BOX = { width: 1280, height: 720 } as const
/** The small layer's part of the budget. */
export const SMALL_LAYER_SHARE = 0.25
/** The small layer must have at most this fraction of layer 0's pixels to be worth sending. */
const SMALL_LAYER_MAX_AREA = 0.75
/** Temporal layers fast shares ask for: none (see the header; 3 would be VP9 L1T3: 30, 15, 7.5 fps). */
export const FAST_TEMPORAL_LAYERS = 1
/** A paused layer 0 is tried again this long after the pause, once the link is clean (doubling, see RateController). */
export const PAUSE_PROBE_MS = 8000
export const PAUSE_PROBE_MAX_MS = 60_000
/**
 * The probe also wants the queue empty, not just clean: at most this many
 * seconds (at the small layer's rate) waiting, three samples running. Less
 * than one small frame (~0.03 s at 30 fps): an uplink that only just carries
 * the small layer always holds about one frame of it, so its samples land
 * under the 0.05 clean mark by chance; resuming layer 0 there only fills the
 * queue and pauses it again.
 */
export const PAUSE_PROBE_FILL_S = 0.02
/**
 * Headroom check of the probe: when the link was measured (the
 * throughput the transport took while the streams stayed backed up, see
 * RateController), layer 0 is probed only if that measure carries the small
 * layer plus layer 0's floor with this margin. An empty queue alone is no
 * proof: on a link that only just carries the small layer it happens by chance.
 */
export const PROBE_HEADROOM = 1.2
/**
 * A link measure that says "no room" holds back the probe this long after it
 * was taken. While layer 0 is paused only the small layer is sent, which
 * cannot show a faster link, so the measure has to go stale for a better
 * link to get its probe at all.
 */
export const PROBE_CAPACITY_TRUST_MS = 30_000
/** A resumed layer 0 has held once it has this many clean samples in a row; until then a pause counts as a failed probe. */
const PROBE_HELD_SAMPLES = 5
/**
 * Severe uplink congestion (fast shares): this many seconds of video (at the
 * target bitrate) waiting in the streams, two samples (seconds) running. Simulcast
 * pauses layer 0 at once instead of stepping it down; otherwise bitrates
 * halve instead of losing 30%.
 */
export const SEVERE_FILL_S = 1
/** The encoders' ceilings, as a fraction of the declared (layer) bitrates. */
export const ENCODE_HEADROOM = 0.85
/** What the server counts per frame on top of its VP9 bytes (wire.VideoFrameHeaderMax). */
export const FRAME_OVERHEAD = 10
/** The server's bucket burst: a second, or one largest frame when that is more. */
export const BUCKET_WINDOW_MS = 1000
/** A periodic keyframe waiting this long for the bucket stops its layer's deltas so the bucket can fill. */
const KEY_WAIT_MS = 2000
/** A camera's frame rate changed in place is declared (a new CameraStart) once it has held this long. */
export const REDECLARE_MS = 5000
/** A requested keyframe that fits the bucket is banked by its layer's deltas over this long (then they stop until it is affordable). */
const REQUEST_BANK_MS = 1500

/**
 * The server's per-share video bucket (server/internal/video/up.go newShare),
 * mirrored by the sender, a little stricter (rate and burst factors) so that
 * network jitter and estimation error never make the server reset a GOP.
 * Tokens are bytes; they may go below 0 when a frame came out larger than
 * expected (then nothing is affordable until the debt is repaid).
 */
export class ShareBucket {
  /** Bytes per ms. */
  readonly rate: number
  readonly capacity: number
  private tokens: number
  private last: number | null = null

  constructor(bitsPerSecond: number, maxFrameBytes: number, rateFactor = 0.95, burstFactor = 0.75) {
    const bytesPerMs = bitsPerSecond / 8 / 1000
    const windowMs = Math.max(BUCKET_WINDOW_MS, (maxFrameBytes + FRAME_OVERHEAD) / bytesPerMs + 1)
    this.rate = bytesPerMs * rateFactor
    this.capacity = bytesPerMs * windowMs * burstFactor
    this.tokens = this.capacity
  }

  private refill(now: number): void {
    if (this.last !== null && now > this.last) this.tokens = Math.min(this.capacity, this.tokens + (now - this.last) * this.rate)
    if (this.last === null || now > this.last) this.last = now
  }

  /** Tokens now (bytes). */
  level(now: number): number {
    this.refill(now)
    return this.tokens
  }

  /** A frame of n bytes (overhead included) went out. */
  take(n: number, now: number): void {
    this.refill(now)
    this.tokens -= n
  }
}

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

/** One layer the sharer encodes: its coded size and its bitrate ceiling. */
export interface LayerPlan {
  width: number
  height: number
  bitrate: number
}

/**
 * The layers for a share of this coded size, largest first: one, or, when
 * the size does not fit SIMULCAST_BOX, a second one fitted into it (even,
 * strictly smaller in both dimensions, and at most 3/4 of the pixels, or it
 * is not worth its bits). The budget is split: the small layer gets
 * SMALL_LAYER_SHARE of it, layer 0 the rest (the sum is maxBitrate).
 */
export function simulcastPlan(width: number, height: number, maxBitrate: number): LayerPlan[] {
  const top = { width, height, bitrate: maxBitrate }
  if (width <= SIMULCAST_BOX.width && height <= SIMULCAST_BOX.height) return [top]
  const small = fitDims(width, height, SIMULCAST_BOX.width, SIMULCAST_BOX.height)
  const smaller = small.width < width && small.height < height && small.width >= MIN_DIM && small.height >= MIN_DIM
  if (!smaller || small.width * small.height > SMALL_LAYER_MAX_AREA * width * height) return [top]
  const b1 = Math.floor(maxBitrate * SMALL_LAYER_SHARE)
  return [
    { width, height, bitrate: maxBitrate - b1 },
    { ...small, bitrate: b1 },
  ]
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

/** Temporal layers a mode asks for (before the browser is asked whether it can). */
export function modeTemporalLayers(mode: ShareMode): number {
  return mode === 'fast' ? FAST_TEMPORAL_LAYERS : 1
}

export interface ShareVideoConfig {
  width: number
  height: number
  bitrate: number
  framerate: number
  /** Default 'detail'. */
  contentHint?: 'detail' | 'motion'
  /** 2 or 3: scalabilityMode L1T2 / L1T3; otherwise none. */
  temporalLayers?: number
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
  const t = c.temporalLayers ?? 1
  if (t >= 2) cfg.scalabilityMode = `L1T${Math.min(MAX_TEMPORAL_LAYERS, t)}`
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

/**
 * The temporal layers this browser can encode c with: c.temporalLayers when
 * isConfigSupported accepts that scalabilityMode, else 1 (none).
 */
export async function supportedTemporalLayers(c: ShareVideoConfig): Promise<number> {
  const want = Math.min(MAX_TEMPORAL_LAYERS, Math.max(1, c.temporalLayers ?? 1))
  if (want < 2) return 1
  return (await videoEncoderSupported({ ...c, temporalLayers: want })) ? want : 1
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
  /**
   * Bits per second the transport took from the streams since the last
   * sample. While the streams stay backed up, that is what the link carries.
   */
  throughput?: number
  /** QUIC RTT from the last Pong, ms. */
  rttMs?: number
  /** Datagram loss the server saw since the last Pong, 0..1. */
  loss?: number
}

export interface RateState {
  /** Layer 0's target bitrate (a single-layer share's whole). */
  bitrate: number
  fps: number
  /** Index into SCALE_STEPS (single-layer shares only); a camera's: its ladder step. */
  scale: number
  /** Simulcast: the small layer's target bitrate. */
  small?: number
  /** Simulcast: layer 0 is paused. */
  paused?: boolean
  /** Camera: how long the next step up waits (doubling after failed ones), when the last up step was taken, and the last step. */
  upWaitMs?: number
  upAt?: number | undefined
  stepAt?: number
}

/** What ShareEncoder needs of a rate controller (RateController; a camera's CameraRateController). */
export interface RateControl {
  state: RateState
  readonly simulcast: boolean
  /** One sample: 'rate' (bitrates, fps or the pause: reconfigure), 'scale' (a new start) or null. */
  sample(s: LinkSample, now: number): 'rate' | 'scale' | null
  pauseTop(now: number): boolean
  cut(): void
}

/** The floor a layer's bitrate may come down to. */
function floorOf(max: number, least: number): number {
  return Math.min(max, Math.max(least, max * 0.1))
}

/**
 * Single layer: quality: bitrate, then fps (5, 3, 2, 1), then resolution;
 * fast: bitrate, then resolution, the fps staying at maxFps.
 * Simulcast (smallMax > 0): layer 0's bitrate, then pause layer 0, then the
 * small layer's bitrate, then (quality) the fps; never the resolution.
 */
export class RateController implements RateControl {
  state: RateState
  readonly mode: ShareMode
  private readonly maxBitrate: number
  private readonly maxFps: number
  private readonly minBitrate: number
  private readonly smallMax: number
  private readonly smallMin: number
  private congested = 0
  /** Congested samples in a row with layer 0 already at its floor. */
  private atFloor = 0
  /** Samples in a row with SEVERE_FILL_S or more of fill. */
  private severeRun = 0
  private clean = 0
  /** Samples in a row with at most PAUSE_PROBE_FILL_S of fill (the pause probe's streak). */
  private empty = 0
  private baseRtt = Infinity
  private lastRescale = -Infinity
  private pausedAt = -Infinity
  private resumedAt = -Infinity
  private probeMs = PAUSE_PROBE_MS
  /** The last resumed layer 0 held (PROBE_HELD_SAMPLES clean samples in a row) before it paused again. */
  private probeHeld = true
  /** The previous sample's fill (a sample backed up at both ends measures the link). */
  private lastFill = 0
  /** What the link was measured to carry (bits/s), and when; see linkMeasure(). */
  private capacity = Infinity
  private capacityAt = -Infinity

  /**
   * maxBitrate: layer 0's ceiling (a single layer's whole); smallMax: the
   * small layer's ceiling, 0 without one.
   */
  constructor(maxBitrate: number, maxFps: number, initial?: RateState, mode: ShareMode = DEFAULT_SHARE_MODE, smallMax = 0) {
    this.mode = mode
    this.maxBitrate = maxBitrate
    this.maxFps = mode === 'quality' ? Math.max(1, Math.min(maxFps, QUALITY_MAX_FPS)) : maxFps
    this.minBitrate = floorOf(maxBitrate, 150_000)
    this.smallMax = Math.max(0, smallMax)
    this.smallMin = floorOf(this.smallMax, 100_000)
    const st: RateState = initial ? { ...initial } : { bitrate: maxBitrate, fps: this.maxFps, scale: 0 }
    st.bitrate = Math.min(st.bitrate, maxBitrate)
    // Fast holds its frame rate; quality starts no higher than its ceiling.
    st.fps = mode === 'fast' ? this.maxFps : Math.min(st.fps, this.maxFps)
    if (this.smallMax > 0) {
      st.small = Math.min(this.smallMax, st.small ?? this.smallMax)
      st.paused = false
      st.scale = 0
    } else {
      delete st.small
      delete st.paused
    }
    this.state = st
  }

  get simulcast(): boolean {
    return this.smallMax > 0
  }

  /** The next lower quality frame rate, or undefined at the floor. */
  private lowerFps(): number | undefined {
    if (this.mode !== 'quality') return undefined
    return QUALITY_FPS_STEPS.find((f) => f < this.state.fps)
  }

  /**
   * One sample; returns what changed: 'rate' (bitrates, fps or layer 0's
   * pause: reconfigure), 'scale' (resolution: restart the share) or null.
   */
  sample(s: LinkSample, now: number): 'rate' | 'scale' | null {
    if (s.rttMs !== undefined && s.rttMs > 0) this.baseRtt = Math.min(this.baseRtt, s.rttMs)
    const rttHigh = s.rttMs !== undefined && Number.isFinite(this.baseRtt) && s.rttMs > 150 && s.rttMs > this.baseRtt * 2 + 50
    const congested = s.budgetDrops > 0 || s.fill > 0.2 || (s.growth ?? 0) > 0.05 || (s.loss ?? 0) > 0.05 || rttHigh
    // Two samples running: one keyframe sitting in the streams (a resumed
    // layer 0 at its floor) counts as seconds of fill for a moment. Fast
    // only: high quality sends a big keyframe every second or two at a few
    // fps, each worth more than a second at its bitrate, so its fill sits
    // above the mark on a clean link (measured: layer 0 paused for good on
    // an unlimited uplink, viewers left on 720p).
    this.severeRun = this.mode === 'fast' && s.fill >= SEVERE_FILL_S ? this.severeRun + 1 : 0
    this.linkMeasure(s, now)
    return congested ? this.down(now, this.severeRun >= 2) : this.up(s, now)
  }

  /**
   * The link's capacity, from the throughput: in a sample backed up at both
   * ends (fill over 0.2 s now and a second ago) the streams never ran dry,
   * so what the transport took is what the link carries. Any throughput
   * above the measure raises it (the link carried at least that).
   */
  private linkMeasure(s: LinkSample, now: number): void {
    const backed = s.fill > 0.2 && this.lastFill > 0.2
    this.lastFill = s.fill
    if (s.throughput === undefined || !(s.throughput >= 0)) return
    if (backed || s.throughput > this.capacity) {
      this.capacity = s.throughput
      this.capacityAt = now
    }
  }

  /** Evidence of room for layer 0 on top of the small layer (or no measure saying otherwise, or one gone stale). */
  private headroom(now: number): boolean {
    if (now - this.capacityAt >= PROBE_CAPACITY_TRUST_MS) return true
    return this.capacity >= ((this.state.small ?? 0) + this.minBitrate) * PROBE_HEADROOM
  }

  private down(now: number, severe: boolean): 'rate' | 'scale' | null {
    const st = this.state
    this.clean = 0
    this.empty = 0
    this.congested++
    if (severe && this.simulcast && !st.paused) {
      // A second or more of video stuck in the streams, and still a second
      // later (not one keyframe passing through): the uplink carries
      // a fraction of what we send. Stepping layer 0 down 30% a second to
      // its floor would take ~8 s, all the while starving the small layer
      // too (measured: viewers at 0-10 fps for 10 s after a 10 -> 1 Mbit/s
      // drop). Pause it now; the small layer keeps the viewers watching.
      this.atFloor = 0
      st.bitrate = this.minBitrate
      this.pauseTop(now)
      return 'rate'
    }
    const factor = severe ? 0.5 : 0.7
    if (!st.paused && st.bitrate > this.minBitrate) {
      st.bitrate = Math.max(this.minBitrate, Math.round(st.bitrate * factor))
      return 'rate'
    }
    if (this.simulcast) {
      if (!st.paused) {
        // Give the floor one more second, then stop sending layer 0.
        if (++this.atFloor < 2) return null
        this.atFloor = 0
        this.pauseTop(now)
        return 'rate'
      }
      if ((st.small ?? 0) > this.smallMin) {
        st.small = Math.max(this.smallMin, Math.round((st.small ?? 0) * factor))
        return 'rate'
      }
    }
    const lower = this.lowerFps()
    if (lower !== undefined) {
      st.fps = lower
      return 'rate'
    }
    if (!this.simulcast && this.congested >= 3 && st.scale < SCALE_STEPS.length - 1 && now - this.lastRescale > 10_000) {
      st.scale++
      this.congested = 0
      this.lastRescale = now
      return 'scale'
    }
    return null
  }

  private up(s: LinkSample, now: number): 'rate' | 'scale' | null {
    const st = this.state
    this.congested = 0
    this.atFloor = 0
    // Only an empty queue counts as room to grow.
    if (s.fill > 0.05) {
      this.clean = 0
      this.empty = 0
      return null
    }
    this.clean++
    this.empty = s.fill <= PAUSE_PROBE_FILL_S ? this.empty + 1 : 0
    if (!st.paused && this.clean >= PROBE_HELD_SAMPLES) this.probeHeld = true
    if (this.clean < 3) return null
    if (this.simulcast) {
      if (this.mode === 'quality' && st.fps < this.maxFps) return this.raiseFps()
      if ((st.small ?? 0) < this.smallMax) {
        st.small = Math.min(this.smallMax, Math.round((st.small ?? 0) * 1.15))
        return 'rate'
      }
      if (st.paused) {
        if (now - this.pausedAt < this.probeMs || this.empty < 3 || !this.headroom(now)) return null
        // Probe: layer 0 again, from its floor.
        st.paused = false
        st.bitrate = this.minBitrate
        this.resumedAt = now
        this.probeHeld = false
        this.clean = 0
        return 'rate'
      }
    }
    if (st.bitrate < this.maxBitrate) {
      st.bitrate = Math.min(this.maxBitrate, Math.round(st.bitrate * 1.15))
      return 'rate'
    }
    if (this.mode === 'quality' && st.fps < this.maxFps) return this.raiseFps()
    if (!this.simulcast && st.scale > 0 && this.clean >= 20 && now - this.lastRescale > 10_000) {
      st.scale--
      this.clean = 0
      this.lastRescale = now
      return 'scale'
    }
    return null
  }

  /**
   * Pause layer 0 (simulcast): congestion at its floor, or the server's cap
   * leaving it too few frames. Probed again after a quiet period, which
   * doubles (at most PAUSE_PROBE_MAX_MS) after a failed probe: a pause
   * within 10 s of a resume, or one before the resumed layer ever held
   * (PROBE_HELD_SAMPLES clean samples in a row; a probe congesting every
   * other second reaches the floor rule's pause only late). False when
   * there is nothing to pause.
   */
  pauseTop(now: number): boolean {
    const st = this.state
    if (!this.simulcast || st.paused) return false
    st.paused = true
    const failed = now - this.resumedAt < 10_000 || !this.probeHeld
    this.probeMs = failed ? Math.min(PAUSE_PROBE_MAX_MS, this.probeMs * 2) : PAUSE_PROBE_MS
    this.pausedAt = now
    return true
  }

  /**
   * The server reset one of our streams for exceeding the bandwidth cap: a
   * hard signal, whatever the samples say. Layer 0 drops to 60% (at least
   * its floor), the small layer to 80%; the clean streak starts over.
   */
  cut(): void {
    const st = this.state
    st.bitrate = Math.max(this.minBitrate, Math.round(st.bitrate * 0.6))
    if (st.small !== undefined) st.small = Math.max(this.smallMin, Math.round(st.small * 0.8))
    this.clean = 0
  }

  private raiseFps(): 'rate' {
    const st = this.state
    st.fps = Math.min(this.maxFps, [...QUALITY_FPS_STEPS].reverse().find((f) => f > st.fps) ?? this.maxFps)
    return 'rate'
  }
}

// ─── encoder ──────────────────────────────────────────────────────────────

/** One layer of the outgoing share, for stats and the debug hook. */
export interface EncoderLayerStats {
  width: number
  height: number
  /** Frames written in the last second. */
  fps: number
  /** Bits written to streams in the last second. */
  bitrate: number
  targetBitrate: number
  /** Not being encoded (the rate controller paused it under congestion). */
  paused: boolean
  keyframes: number
  framesEncoded: number
  /** Frames dropped on this layer (budget, encoder queue, oversize) since start. */
  dropped: number
  /** Streams (GOPs) opened on this layer. */
  gops: number
  /** Slots skipped because the server's cap (mirrored) could not afford them. */
  bucketSkips: number
  /** Streams the server reset for exceeding its cap (0x14). */
  bandwidthResets: number
  /** Configured bitrate / target: the measured overshoot correction. */
  correction: number
  /**
   * Frames dropped because this layer's encoder still had more than one frame
   * queued: it is not keeping up (CPU), WebRTC's qualityLimitationReason
   * 'cpu' (the link has nothing to do with it). Part of dropped.
   */
  queueDrops: number
  /** Encode latency, encode() to its chunk, ms (smoothed). */
  encodeMs: number
}

export interface ShareEncoderStats {
  /** Frames handed to the encoders in the last second (one per captured slot, whatever the layers). */
  fps: number
  /** Bits written to streams in the last second, all layers. */
  bitrate: number
  /** Frames dropped (budget, encoder queue, oversize) since start, all layers. */
  dropped: number
  /** Keyframes, all layers. */
  keyframes: number
  /** Frames handed to the encoders (one per slot, whatever the layers). */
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
  /** Layer 0's (the coded) size. */
  width: number
  height: number
  /** Sum of the active layers' targets. */
  targetBitrate: number
  targetFps: number
  mode: ShareMode
  /** Bytes per slot over the last second, all layers. */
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
  /** Temporal layers per layer (1: none). */
  temporalLayers: number
  /** Each layer, largest first. */
  layers: EncoderLayerStats[]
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
  /** Coded size, as declared in ScreenShareStart (layer 0). */
  width: number
  height: number
  /** Declared frame rate: the ceiling (and, in fast mode, the clock's rate). */
  maxFps: number
  /** The whole share's budget (all layers). */
  maxBitrate: number
  /**
   * The layers, largest first (layers[0] must be width x height), with their
   * bitrate ceilings, as declared in ScreenShareStart. Default: one layer of
   * the coded size at maxBitrate.
   */
  layers?: LayerPlan[]
  /** Temporal layers per layer, 1..3 (declared; the encoder is configured with L1T<n>). Default 1. */
  temporalLayers?: number
  /** Default 'fast'. Sets the rate policy and the encoder's contentHint. */
  mode?: ShareMode
  /**
   * Camera video: the ladder this encoder's step belongs to and its index
   * (the CameraRateController takes over from RateController), the 0x05
   * stream kind, contentHint 'motion' and the camera's keyframe intervals.
   */
  camera?: { ladder: readonly CameraStep[]; index: number }
  /** The c->s stream kind byte (default 0x04; a camera's 0x05). */
  streamKind?: number
  /** Periodic keyframes, ms: the top layer (and a single one) and the small layer. Default KEYFRAME_INTERVAL_MS / SMALL_KEYFRAME_INTERVAL_MS. */
  keyIntervals?: { top: number; small: number }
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
  /**
   * The server's per-share bandwidth cap (ServerConfig.screen_share
   * max_bitrate and max_frame_bytes): mirrored before encoding so the server
   * never has to reset a GOP. Absent or 0: no cap.
   */
  bucket?: { bitsPerSecond: number; maxFrameBytes: number }
  /** Open a 0x04 stream (NetSession.openVideoStream); null when not connected. */
  openStream: (header: Uint8Array<ArrayBuffer>, budget: number) => VideoSendStream | null
  /**
   * The controller wants another resolution step (index into SCALE_STEPS; a
   * camera's ladder step), or, for a camera, a frame rate it lowered or
   * raised in place has held REDECLARE_MS: start again with rate.
   */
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
  /** Bytes of its keyframe: room the deltas after it get on top of the budget. */
  keyBytes: number
  /** Its failure has been looked at (noteFailed). */
  noted?: boolean
}

/** One layer's encoder and stream state. */
class Layer {
  enc: VideoEncoder | null = null
  /** What enc was last configured with. */
  configured = ''
  cur: Gop | null = null
  prev: Gop | null = null
  gop = 0
  needKey = true
  lastKeyAt = -Infinity
  paused = false
  bitrate: number
  secFrames = 0
  secBytes = 0
  last = { fps: 0, bitrate: 0 }
  readonly counters = { keyframes: 0, framesEncoded: 0, dropped: 0, gops: 0, bucketSkips: 0, bandwidthResets: 0, queueDrops: 0 }
  /** Encode latency (encode() to its chunk), ms, smoothed. */
  encodeMs = 0
  /** Expected sizes (overhead included), from recent frames: deltas and keyframes. */
  avgDelta = 0
  avgKey = 0
  /**
   * Expected sizes of the frames handed to the encoder and not out yet, in
   * order (an encoder may drop a frame and never answer: entries older than
   * a second are forgotten).
   */
  pending: { cost: number; at: number }[] = []
  /** Configured bitrate = bitrate x correction (the encoder's overshoot, measured). */
  correction = 1
  /** Over the overshoot window: bytes written, frames written, slots offered. */
  winBytes = 0
  winFrames = 0
  winOffered = 0
  winSkips = 0
  winStart = 0
  /** The last stream that failed, until its failure has been looked at. */
  failed: Gop | null = null
  /** Since when a wanted keyframe has been waiting for the bucket (null: none). */
  keyWaitSince: number | null = null

  constructor(
    readonly index: number,
    readonly width: number,
    readonly height: number,
    readonly keyIntervalMs: number,
    bitrate: number,
  ) {
    this.bitrate = bitrate
  }
}

export class ShareEncoder {
  readonly shareId: number
  readonly width: number
  readonly height: number
  readonly temporalLayers: number
  private readonly layers: Layer[]
  private readonly now: () => number
  private readonly maxFrameBytes: number
  private readonly rc: RateControl
  /** The declared frame rate (the camera re-declares one that changed in place), and since when the rate has differed from it. */
  private readonly declaredFps: number
  private fpsOffSince: number | null = null
  private redeclared = false
  private readonly bucket: ShareBucket | null
  /** Gate pacing: when the next frame is due (ms). */
  private nextDue = -Infinity
  private lastTsUs = -1
  private closed = false
  private budgetDrops = 0
  private secSlots = 0
  private statsAt: number
  private last = { fps: 0 }
  private link: { rttMs?: number; loss?: number } = {}
  private lastBacklog = 0
  /** Per open stream: its buffered bytes at the last tick and the bytes written to it since (the throughput sample). */
  private taken = new Map<VideoSendStream, { buf: number; written: number }>()
  private readonly counters = { superseded: 0, letterboxed: 0, letterboxMs: 0, repeated: 0, slots: 0 }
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
    this.temporalLayers = Math.min(MAX_TEMPORAL_LAYERS, Math.max(1, Math.floor(options.temporalLayers ?? 1)))
    const plan = options.layers && options.layers.length > 0 ? options.layers.slice(0, 2) : [{ width: this.width, height: this.height, bitrate: options.maxBitrate }]
    const simulcast = plan.length > 1
    // The encoders aim below the declared bitrates: VBR overshoot and
    // keyframes must stay inside the server's max_bitrate bucket, which
    // resets streams that exceed it (a lost GOP and a new keyframe).
    const ceil = plan.map((l) => Math.round(l.bitrate * ENCODE_HEADROOM))
    const cam = options.camera
    this.rc = cam
      ? new CameraRateController(cam.ladder, cam.index, options.rate)
      : new RateController(ceil[0]!, options.maxFps, options.rate, this.mode, simulcast ? ceil[1]! : 0)
    this.declaredFps = options.maxFps
    const keys = options.keyIntervals ?? { top: KEYFRAME_INTERVAL_MS, small: SMALL_KEYFRAME_INTERVAL_MS }
    this.layers = plan.map((l, i) => new Layer(i, l.width, l.height, simulcast && i > 0 ? keys.small : keys.top, ceil[i]!))
    const b = options.bucket
    this.bucket = b && b.bitsPerSecond > 0 ? new ShareBucket(b.bitsPerSecond, b.maxFrameBytes || DEFAULT_MAX_FRAME_BYTES) : null
    this.applyRate()
    this.statsAt = this.now()
    for (const l of this.layers) l.winStart = this.statsAt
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

  /** Layers in this share (1 or 2). */
  get layerCount(): number {
    return this.layers.length
  }

  /** The rate state's bitrates and pause onto the layers. */
  private applyRate(): void {
    const st = this.rc.state
    const l0 = this.layers[0]!
    l0.bitrate = st.bitrate
    const l1 = this.layers[1]
    if (l1) l1.bitrate = st.small ?? l1.bitrate
    const pause = st.paused === true
    if (pause && !l0.paused) {
      // Paused: nothing more on its stream; a keyframe on a new one when it resumes.
      l0.paused = true
      this.endGop(l0)
      if (l0.prev && l0.prev.stream.buffered > 0 && l0.prev.stream.desiredSize !== null) {
        l0.prev.stream.reset(VIDEO_RESET_SUPERSEDED)
        this.counters.superseded++
      }
      l0.prev = null
    } else if (!pause && l0.paused) {
      l0.paused = false
      l0.needKey = true
      l0.lastKeyAt = -Infinity
    }
  }

  /**
   * The stream byte budget of a layer: about 0.4 s at its target, and at
   * least 2.5 average frames (high quality's frames are large) and 96 KiB.
   * Keyframes always go out (only deltas check it); the deltas after one get
   * its size on top (room()), so a large keyframe does not hold them back
   * (a freeze, and false congestion for the rate controller).
   */
  private budget(l: Layer): number {
    const frame = l.bitrate / Math.max(1, this.rc.state.fps) / 8
    return Math.min(4 << 20, Math.max(96 << 10, Math.round((l.bitrate * 0.4) / 8), Math.round(frame * 2.5)))
  }

  /** Bytes a delta may still queue on g's stream. */
  private room(g: Gop): number {
    return (g.stream.desiredSize ?? 0) + g.keyBytes
  }

  /**
   * KeyframeRequest from the server (or a new viewer): the next frame of
   * that layer (every layer when undefined) is a keyframe, rate limited.
   */
  requestKeyframe(layer?: number): void {
    for (const l of this.layers) if (layer === undefined || l.index === layer) l.needKey = true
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

  /**
   * Whether layer l takes this frame, and as a keyframe; null when it drops
   * it (counted). Throws when its encoder cannot be made.
   */
  /** Expected sizes of a layer's next delta and keyframe, overhead included. */
  private expected(l: Layer): { delta: number; key: number } {
    const delta = l.avgDelta || (l.bitrate * l.correction) / Math.max(1, this.rc.state.fps) / 8 + FRAME_OVERHEAD
    const key = l.avgKey || Math.max(delta * 6, (l.bitrate * l.correction * 0.25) / 8)
    return { delta, key }
  }

  /**
   * Whether layer l takes this frame, and as a keyframe; null when it drops
   * it (counted). avail: what the bucket can still spend on this slot
   * (Infinity without a cap). Throws when its encoder cannot be made.
   */
  private decide(l: Layer, now: number, avail: number): { enc: VideoEncoder; key: boolean; cost: number } | null {
    const enc = this.ensure(l)
    l.winOffered++
    if (enc.encodeQueueSize > 1) {
      // The encoder is not keeping up (CPU): WebRTC's qualityLimitationReason 'cpu'.
      l.counters.queueDrops++
      return this.drop(l)
    }
    const s = l.cur?.stream
    const streamOk = s !== undefined && s.desiredSize !== null
    if (!streamOk) {
      this.noteFailed(l)
      l.needKey = true
    }
    const wantKey = l.needKey || now - l.lastKeyAt >= l.keyIntervalMs
    let key = wantKey && (now - l.lastKeyAt >= MIN_KEYFRAME_GAP_MS || l.lastKeyAt === -Infinity)
    const exp = this.expected(l)
    // What this layer's deltas leave in the bucket for a keyframe that waits.
    let bank = 0
    if (key && exp.key > avail) {
      // The keyframe waits for the bucket; the GOP goes on meanwhile (viewers
      // keep their stream). Only a broken stream has nothing to send instead.
      l.keyWaitSince ??= now
      key = false
      if (!streamOk) return this.skip(l)
      const b = this.bucket
      const waited = now - l.keyWaitSince
      // A requested keyframe (a viewer waits for it to switch up, or after
      // a lost stream) that fits the bucket beside a delta is banked at
      // once: the deltas leave it a growing part of the bucket, the whole
      // keyframe after REQUEST_BANK_MS, thinning out rather than stopping.
      // It came 2.5-3 s after the request, waiting 2 s with deltas and then
      // the time to fill, which put the 600k -> 20M recovery of
      // e2e-screenshare-net past its budget. Not on the small layer
      // of a simulcast share, served first (its viewers are the ones on slow
      // links, its keyframes small), nor for a keyframe only a full bucket
      // affords (a high quality one: holding the deltas at once for it
      // stopped layer 0 for 1.2-1.5 s on every request). Periodic keyframes
      // are not banked: thinning layer 0 for seconds before each one left
      // it under a third of its frames and paused it (seen in
      // e2e-screenshare-net, viewers sent to 720p on an unlimited link).
      const small = this.layers.length > 1 && l.index === this.layers.length - 1
      const fits = l.needKey && !small && b !== null && exp.key + (b.level(now) - avail) + exp.delta <= b.capacity
      if (fits && waited < REQUEST_BANK_MS) bank = (exp.key * waited) / REQUEST_BANK_MS
      // Then (otherwise after KEY_WAIT_MS), deltas only from what the
      // bucket holds beyond the keyframe, so it fills. Leaving half a
      // keyframe was not enough: when the layers together spend the whole
      // refill, the level settled just above that mark and the keyframe
      // never came. Not once the bucket is full: holding them back
      // cannot raise it further (a high quality keyframe may be larger than
      // what a full bucket leaves after the small layer's reserve), and
      // would only starve the layer.
      else if ((fits || waited >= KEY_WAIT_MS) && b && exp.delta > avail - exp.key && b.level(now) < b.capacity - exp.delta) return this.skip(l)
    }
    if (key) l.keyWaitSince = null
    if (!key) {
      // Deltas need a working stream with room, and the bucket's.
      if (!streamOk) return this.drop(l)
      if (this.room(l.cur!) <= 0) {
        this.budgetDrops++
        return this.drop(l)
      }
      if (exp.delta > avail - bank) return this.skip(l)
    }
    return { enc, key, cost: key ? exp.key : exp.delta }
  }

  /** A slot the bucket cannot afford on layer l: skipped before encoding (the bitstream stays intact). */
  private skip(l: Layer): null {
    // Not backpressure: the link may be fine; the encoder makes more than the
    // cap allows (the overshoot loop works on that), and meanwhile the frame
    // rate gives way, not the layer.
    l.counters.bucketSkips++
    return this.drop(l)
  }

  /** Layer l's stream failed: a 0x14 reset (over the server's cap) is a hard signal. */
  private noteFailed(l: Layer): void {
    const g = l.cur && l.cur.stream.desiredSize === null ? l.cur : l.failed
    // The code may only be known a moment after the failure: looked at again until then.
    if (!g || g.noted || g.stream.peerCode === undefined) return
    g.noted = true
    if (g.stream.peerCode !== VIDEO_RESET_BANDWIDTH) return
    l.counters.bandwidthResets++
    this.rc.cut()
    for (const x of this.layers) x.correction = Math.max(0.3, x.correction * 0.8)
    this.applyRate()
    this.reconfigure()
  }

  /** Encode src on every active layer that takes it (or count drops) at timestamp ts. Never closes src. */
  private encodeFrame(src: VideoFrame, now: number, ts: number): void {
    const takes: { l: Layer; enc: VideoEncoder; key: boolean; cost: number }[] = []
    // What the bucket can spend: its tokens minus what is already being encoded.
    let avail = Infinity
    if (this.bucket) {
      avail = this.bucket.level(now)
      for (const l of this.layers) {
        if (l.pending.length > 0 && now - l.pending[0]!.at > 1000) l.pending = l.pending.filter((p) => now - p.at <= 1000)
        for (const p of l.pending) avail -= p.cost
      }
    }
    // Encoders made in layer order (decide() below goes the other way).
    for (const l of this.layers) {
      if (l.paused || (l.enc && l.enc.state === 'configured')) continue
      try {
        this.ensure(l)
      } catch (e) {
        this.fail(l, e)
      }
    }
    // The small layer is served first, and a larger layer spends only what
    // leaves the smaller ones a quarter second of their frames: under the
    // cap, layer 0 starves first, never layer 1.
    let reserve = 0
    for (let i = this.layers.length - 1; i >= 0; i--) {
      const l = this.layers[i]!
      if (l.paused) continue
      const exp = this.expected(l)
      try {
        const d = this.decide(l, now, avail - reserve)
        reserve += exp.delta * Math.max(1, this.rc.state.fps / 4)
        if (d) {
          takes.push({ l, ...d })
          avail -= d.cost
        }
      } catch (e) {
        this.fail(l, e)
      }
    }
    if (takes.length === 0) return
    takes.reverse()
    const interval = 1000 / this.rc.state.fps
    // No credit piles up while the screen is still: at most half an interval.
    this.nextDue = this.nextDue === -Infinity ? now + interval : Math.max(this.nextDue + interval, now + interval / 2)
    this.lastTsUs = ts
    // One frame for every layer: letterboxed once at layer 0's size; the
    // small layer's encoder scales it down itself.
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
    this.counters.slots++
    this.secSlots++
    try {
      for (const { l, enc, key, cost } of takes) {
        // Counted as pending before encode(): its output may come at once.
        const p = { cost, at: now }
        l.pending.push(p)
        try {
          enc.encode(f, { keyFrame: key })
          if (key) {
            l.needKey = false
            l.lastKeyAt = now
          }
        } catch (e) {
          this.fail(l, e)
        }
      }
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

  private drop(l: Layer): null {
    l.counters.dropped++
    return null
  }

  private config(l: Layer): VideoEncoderConfig {
    return videoEncoderConfig({
      width: l.width,
      height: l.height,
      bitrate: Math.max(50_000, l.bitrate * l.correction),
      framerate: this.rc.state.fps,
      contentHint: this.options.camera ? 'motion' : modeContentHint(this.mode),
      temporalLayers: this.temporalLayers,
    })
  }

  private ensure(l: Layer): VideoEncoder {
    if (l.enc && l.enc.state === 'configured') return l.enc
    const enc = new VideoEncoder({
      output: (chunk, meta) => this.onChunk(l, chunk, meta),
      error: (e) => this.fail(l, e),
    })
    const cfg = this.config(l)
    enc.configure(cfg)
    l.enc = enc
    l.configured = `${cfg.bitrate}/${cfg.framerate}`
    l.needKey = true
    return enc
  }

  /** Reconfigure the layers whose bitrate or frame rate changed. */
  private reconfigure(): void {
    for (const l of this.layers) {
      if (!l.enc || l.enc.state !== 'configured') continue
      const cfg = this.config(l)
      const sig = `${cfg.bitrate}/${cfg.framerate}`
      if (sig === l.configured) continue
      try {
        l.enc.configure(cfg)
        l.configured = sig
      } catch (e) {
        this.fail(l, e)
      }
    }
  }

  private fail(l: Layer, e: unknown): void {
    // A failed encoder is closed for good: a new one (and a keyframe) on the next frame.
    if (l.enc && l.enc.state !== 'closed') {
      try {
        l.enc.close()
      } catch {
        /* closed */
      }
    }
    l.enc = null
    l.pending = []
    l.needKey = true
    l.lastKeyAt = -Infinity
    this.options.onError?.(e instanceof Error ? e : new Error(String(e)))
  }

  /** The GOP of layer l is broken from here on: FIN it, the next frame is a keyframe. */
  private lost(l: Layer): void {
    l.counters.dropped++
    // A stream that failed may say why a moment later (noteFailed).
    if (l.cur && l.cur.stream.desiredSize === null) l.failed = l.cur
    this.endGop(l)
    l.needKey = true
  }

  private onChunk(l: Layer, chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata): void {
    if (this.closed) return
    const data = new Uint8Array(chunk.byteLength)
    chunk.copyTo(data)
    const key = chunk.type === 'key'
    const p = l.pending.shift()
    if (p) {
      const ms = this.now() - p.at
      l.encodeMs = l.encodeMs ? l.encodeMs * 0.9 + ms * 0.1 : ms
    }
    // Whatever happens to it below, the size teaches the estimates.
    const cost = chunk.byteLength + FRAME_OVERHEAD
    if (key) l.avgKey = l.avgKey ? l.avgKey * 0.5 + cost * 0.5 : cost
    else l.avgDelta = l.avgDelta ? l.avgDelta * 0.9 + cost * 0.1 : cost
    // A keyframe is always the base temporal layer.
    const temporal = key ? 0 : ((meta as { svc?: { temporalLayerId?: number } } | undefined)?.svc?.temporalLayerId ?? 0)
    if (data.length === 0 || data.length > this.maxFrameBytes || temporal >= this.temporalLayers) {
      // Lost after encoding: the GOP is broken from here on.
      this.lost(l)
      l.lastKeyAt = -Infinity
      return
    }
    // A chunk still coming out of a paused layer's encoder is not sent.
    if (l.paused) return
    if (key) this.startGop(l, chunk.timestamp)
    const g = l.cur
    if (!g) {
      l.counters.dropped++
      l.needKey = true
      return
    }
    const tsUs = Math.max(0, chunk.timestamp - g.startUs)
    let bytes: Uint8Array<ArrayBuffer>
    try {
      bytes = encodeVideoChunk({ key, temporal, tsUs: Math.min(tsUs, 0xffffffff), data }, this.maxFrameBytes)
    } catch {
      this.lost(l)
      return
    }
    if (!g.stream.write(bytes)) {
      this.noteFailed(l)
      this.lost(l)
      return
    }
    this.bucket?.take(cost, this.now())
    const tk = this.taken.get(g.stream)
    if (tk) tk.written += bytes.length
    else this.taken.set(g.stream, { buf: 0, written: bytes.length })
    l.winBytes += cost
    l.winFrames++
    if (key) {
      g.keyBytes = bytes.length
      l.counters.keyframes++
    }
    l.counters.framesEncoded++
    l.secFrames++
    l.secBytes += bytes.length
    if (tsUs > 0xf0000000) l.needKey = true // ts_us is a u32: start a new GOP well before it wraps
  }

  private startGop(l: Layer, startUs: number): void {
    // The finishing GOP is superseded when a good part of it is still unsent
    // (a frame or two in flight is normal).
    const behind = this.budget(l) / 4
    const old = l.cur
    if (l.prev) {
      // Never more than two open 0x04 streams per layer.
      if (l.prev.stream.buffered > 0) {
        l.prev.stream.reset(VIDEO_RESET_SUPERSEDED)
        this.counters.superseded++
      }
      l.prev = null
    }
    if (old) {
      if (old.stream.buffered > behind && old.stream.desiredSize !== null) {
        old.stream.reset(VIDEO_RESET_SUPERSEDED)
        this.counters.superseded++
      } else {
        old.stream.finish()
        l.prev = old
      }
    }
    l.cur = null
    l.gop = (l.gop + 1) >>> 0
    const stream = this.options.openStream(encodeVideoUpHeader({ shareId: this.shareId, layer: l.index, gop: l.gop }, this.options.streamKind), this.budget(l))
    if (stream) {
      l.cur = { stream, startUs, keyBytes: 0 }
      l.counters.gops++
    }
  }

  /** The current GOP of layer l cannot continue: FIN it. */
  private endGop(l: Layer): void {
    const g = l.cur
    l.cur = null
    if (g) g.stream.finish()
  }

  /** Sum of the active layers' targets. */
  private activeBitrate(): number {
    let b = 0
    for (const l of this.layers) if (!l.paused) b += l.bitrate
    return Math.max(1, b)
  }

  /** Once a second: stats and rate control. */
  private tick(now: number): void {
    const dt = now - this.statsAt
    if (dt < 1000) return
    for (const l of this.layers) {
      l.last = { fps: (l.secFrames * 1000) / dt, bitrate: (l.secBytes * 8000) / dt }
      l.secFrames = 0
      l.secBytes = 0
    }
    this.last = { fps: (this.secSlots * 1000) / dt }
    this.secSlots = 0
    this.statsAt = now
    let corrected = false
    let starved = false
    for (const l of this.layers) {
      const r = this.correct(l, now)
      corrected = r.changed || corrected
      // Layer 0 the cap leaves under a third of its frames: viewers are better
      // off on the small layer at full rate, which gets the whole cap.
      if (l.index === 0 && this.layers.length > 1 && r.share !== null && r.share < 1 / 3) starved = true
    }
    if (starved && this.rc.pauseTop(now)) {
      this.applyRate()
      corrected = true
    }
    let queued = 0
    // What the transport took from each stream still open since the last
    // tick: its backlog then, plus what was written, minus its backlog now.
    // A stream gone meanwhile (reset, superseded) is left out: the measure
    // errs low, never high.
    let took = 0
    const taken = new Map<VideoSendStream, { buf: number; written: number }>()
    for (const l of this.layers) {
      for (const g of [l.prev, l.cur]) {
        if (!g || g.stream.desiredSize === null) continue
        const buf = g.stream.buffered
        queued += buf
        const tk = this.taken.get(g.stream)
        if (tk) took += Math.max(0, tk.buf + tk.written - buf)
        taken.set(g.stream, { buf, written: 0 })
      }
    }
    this.taken = taken
    const fill = (queued * 8) / this.activeBitrate()
    const sample: LinkSample = { budgetDrops: this.budgetDrops, fill, growth: fill - this.lastBacklog, throughput: (took * 8000) / dt }
    this.lastBacklog = fill
    if (this.link.rttMs !== undefined) sample.rttMs = this.link.rttMs
    if (this.link.loss !== undefined) sample.loss = this.link.loss
    this.budgetDrops = 0
    this.link = {}
    const change = this.rc.sample(sample, now)
    if (change === 'rate') {
      this.applyRate()
      this.clock?.setInterval(1000 / this.rc.state.fps)
      this.reconfigure()
    } else if (change === 'scale') {
      this.options.onRescale?.(this.rate)
      return
    } else if (corrected) {
      this.reconfigure()
    }
    this.watchDeclared(now)
  }

  /**
   * Camera: a frame rate the controller changed in place is declared (a
   * new CameraStart, through onRescale) once it has held REDECLARE_MS, so
   * the server's frame rate arithmetic (viewer caps, the 15 fps floor) uses
   * the rate actually sent.
   */
  private watchDeclared(now: number): void {
    if (!this.options.camera || this.redeclared) return
    if (this.rc.state.fps === this.declaredFps) {
      this.fpsOffSince = null
      return
    }
    this.fpsOffSince ??= now
    if (now - this.fpsOffSince < REDECLARE_MS) return
    this.redeclared = true
    this.options.onRescale?.(this.rate)
  }

  /**
   * The overshoot loop: every ~2 s, layer l's output rate, scaled to every
   * slot it was offered (skipped ones would have cost as much), against its
   * target. Over it: the correction goes down by target/actual (the square
   * root, so it settles without swinging; at least 0.3); under it, back up
   * 5% a step towards 1. Returns whether the correction changed.
   */
  private correct(l: Layer, now: number): { changed: boolean; share: number | null } {
    const span = now - l.winStart
    if (span < 2000) return { changed: false, share: null }
    const { winBytes, winFrames, winOffered } = l
    const skips = l.counters.bucketSkips - l.winSkips
    l.winSkips = l.counters.bucketSkips
    l.winBytes = l.winFrames = l.winOffered = 0
    l.winStart = now
    if (l.paused || winOffered < 10) return { changed: false, share: null }
    // The share of its slots the cap let through (only when the cap is why).
    const share = skips > 0 ? winFrames / winOffered : null
    if (winFrames < 5) return { changed: false, share }
    const actual = ((winBytes * 8000) / span) * Math.max(1, winOffered / winFrames)
    const before = l.correction
    if (actual > l.bitrate * 1.05) l.correction = Math.max(0.3, l.correction * Math.sqrt(l.bitrate / actual))
    else l.correction = Math.min(1, l.correction * 1.05)
    return { changed: Math.abs(l.correction - before) > 0.01, share }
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
    const layers: EncoderLayerStats[] = this.layers.map((l) => ({
      width: l.width,
      height: l.height,
      fps: l.last.fps,
      bitrate: l.last.bitrate,
      targetBitrate: l.bitrate,
      paused: l.paused,
      correction: l.correction,
      encodeMs: l.encodeMs,
      ...l.counters,
    }))
    const sum = (k: 'bitrate' | 'dropped' | 'keyframes') => layers.reduce((a, l) => a + l[k], 0)
    const bitrate = sum('bitrate')
    return {
      fps: this.last.fps,
      bitrate,
      bytesPerFrame: this.last.fps > 0 ? bitrate / 8 / this.last.fps : 0,
      dropped: sum('dropped'),
      keyframes: sum('keyframes'),
      framesEncoded: this.counters.slots,
      superseded: this.counters.superseded,
      letterboxed: this.counters.letterboxed,
      letterboxMs: this.counters.letterboxMs,
      repeated: this.counters.repeated,
      mode: this.mode,
      clockMissed: this.clock?.stats.missed ?? 0,
      sendIntervalMs: iv.mean,
      sendJitterMs: iv.stddev,
      ...this.clockStats(),
      sourceWidth: this.srcW,
      sourceHeight: this.srcH,
      width: this.width,
      height: this.height,
      targetBitrate: this.layers.reduce((a, l) => a + (l.paused ? 0 : l.bitrate), 0),
      targetFps: this.rc.state.fps,
      temporalLayers: this.temporalLayers,
      layers,
    }
  }

  /** Stop: FIN the current GOPs (resetting nothing), close the encoders. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.clock?.close()
    this.box = null
    for (const l of this.layers) {
      l.prev = null
      this.endGop(l)
      if (l.enc && l.enc.state !== 'closed') {
        try {
          l.enc.close()
        } catch {
          /* closed */
        }
      }
      l.enc = null
    }
  }
}
