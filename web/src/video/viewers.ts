// Worker side of watching screen shares: one entry per watched sharer, holding
// its VideoDecoder, its video streams and the OffscreenCanvas it draws on.
// Mirrors audio/speakers.ts.
//
//   0x14 stream -> header (sender, share id, gop) -> frames (video/framing.ts)
//     -> GopChecker (video/validate.ts) -> VideoDecoder -> newest frame -> canvas
//
// Nothing reaches decode() without passing the validator against the share's
// declared ScreenShareInfo, and the decoder is configured only after
// isConfigSupported() with exactly the allowlisted codec and the declared
// size, which must itself be within ServerConfig's limits. A stream that fails
// a check is cancelled and the viewer drops everything until the next
// validated keyframe; so does a decoder error (the decoder is rebuilt) or a
// reset stream. A newer GOP's keyframe supersedes the stream before it.
//
// Rendering: each decoded VideoFrame is drawn with drawImage() and closed at
// once; when several are waiting only the newest is drawn (on the worker's
// requestAnimationFrame, or a 60 Hz timer without one). No VideoFrame leaves
// this thread; there is no <video>, MSE or blob URL anywhere.
//
// Uses only globals common to the DOM and WebWorker libs, so it also runs on
// the main thread (the video lab).

import type { ShareStats } from '../contracts/engine'
import type { ScreenShareInfo } from '../contracts/domain'
import { VIDEO_RESET_CONGESTION, VIDEO_RESET_ENDED, VIDEO_RESET_INVALID, VIDEO_RESET_SUPERSEDED, type VideoRecvStream } from '../net/transport'
import { frameLimit, readVideoChunk, readVideoDownHeader, type VideoChunk } from './framing'
import { GopChecker, codecAllowed, type ShareDecl } from './validate'

/** Shares decoded at the same time. */
export const MAX_DECODED_SHARES = 4
/** Frames held while the decoder is still being configured. */
const MAX_HELD = 120
/** More than this many chunks waiting in the decoder: give the GOP up. */
const MAX_DECODE_QUEUE = 30
const HEADER_TIMEOUT_MS = 5000

export interface ShareLimits {
  maxWidth: number
  maxHeight: number
  maxFrameBytes: number
}

export interface ShareManagerOptions {
  /** ServerConfig.screen_share (current). */
  limits: () => ShareLimits
  maxDecoded?: number
  /** Close an idle decoder after this long without frames (default 30 s). */
  idleMs?: number
  now?: () => number
  onError?: (session: number, e: Error) => void
  /** Draw scheduler (default: requestAnimationFrame, else a 16 ms timer). */
  schedule?: (f: () => void) => void
}

/** Viewer counters for the debug hook and the lab. */
export interface ViewerDebug {
  /** Chunks passed to VideoDecoder.decode(). */
  decodeCalls: number
  framesDecoded: number
  framesRendered: number
  /** Frames the validator or the framing rejected. */
  rejected: number
  decoderErrors: number
  /** Injected frames (debug) that reached decode(): must stay 0 for malformed ones. */
  injectedDecoded: number
  /** Streams accepted / reset or cancelled. */
  streams: number
  streamsLost: number
  /** Viewer is waiting for a keyframe. */
  waitingKey: boolean
}

interface StreamState {
  s: VideoRecvStream
  gop: number
  checker: GopChecker
  /** Decoder timestamp of this GOP's keyframe. */
  baseUs: number
  dead: boolean
  synthetic: boolean
}

interface Held {
  st: StreamState
  chunk: VideoChunk
  key: boolean
}

class Viewer {
  info: ScreenShareInfo
  decl: ShareDecl
  decoder: VideoDecoder | null = null
  /** null until isConfigSupported answered; false when it refused. */
  supported: boolean | null = null
  configuring: Promise<void> | null = null
  needKey = true
  /** The stream whose GOP is being decoded. */
  current: StreamState | null = null
  readonly streams = new Set<StreamState>()
  maxGop = -1
  lastTsUs = 0
  held: Held[] = []
  canvas: OffscreenCanvas | null = null
  ctx: OffscreenCanvasRenderingContext2D | null = null
  pending: VideoFrame | null = null
  lastActive: number
  width = 0
  height = 0
  /** Config generation: outputs and support answers from an older one are ignored. */
  gen = 0
  readonly dbg: ViewerDebug = {
    decodeCalls: 0,
    framesDecoded: 0,
    framesRendered: 0,
    rejected: 0,
    decoderErrors: 0,
    injectedDecoded: 0,
    streams: 0,
    streamsLost: 0,
    waitingKey: true,
  }
  dropped = 0
  keyframes = 0
  secFrames = 0
  secBytes = 0
  secAt: number
  last = { fps: 0, bitrate: 0 }

  constructor(
    readonly session: number,
    info: ScreenShareInfo,
    now: number,
  ) {
    this.info = info
    this.decl = { codec: info.codec, width: info.width, height: info.height }
    this.lastActive = now
    this.secAt = now
  }
}

export class ShareManager {
  private readonly viewers = new Map<number, Viewer>()
  private readonly maxDecoded: number
  private readonly idleMs: number
  private readonly now: () => number
  private readonly schedule: (f: () => void) => void
  private drawScheduled = false
  private sweeper: ReturnType<typeof setInterval> | null
  private readonly injected = new WeakSet<Uint8Array>()

  constructor(private readonly options: ShareManagerOptions) {
    this.maxDecoded = options.maxDecoded ?? MAX_DECODED_SHARES
    this.idleMs = options.idleMs ?? 30_000
    this.now = options.now ?? (() => performance.now())
    this.schedule = options.schedule ?? defaultSchedule()
    this.sweeper = setInterval(() => this.sweep(), Math.min(5000, this.idleMs))
  }

  /** Whether another share can be watched. */
  canWatch(session: number): boolean {
    return this.viewers.has(session) || this.viewers.size < this.maxDecoded
  }

  has(session: number): boolean {
    return this.viewers.has(session)
  }

  sessions(): number[] {
    return [...this.viewers.keys()]
  }

  /** Start watching session's share (before ScreenShareWatch goes out, so no stream is missed). False at the cap. */
  watch(session: number, info: ScreenShareInfo): boolean {
    const cur = this.viewers.get(session)
    if (cur) {
      this.update(session, info)
      return true
    }
    if (this.viewers.size >= this.maxDecoded) return false
    const v = new Viewer(session, info, this.now())
    this.viewers.set(session, v)
    this.configure(v)
    return true
  }

  /** The share's ScreenShareInfo changed (null: it ended). */
  update(session: number, info: ScreenShareInfo | null): void {
    const v = this.viewers.get(session)
    if (!v) return
    if (!info) {
      this.unwatch(session)
      return
    }
    const same =
      info.shareId === v.info.shareId && info.codec === v.info.codec && info.width === v.info.width && info.height === v.info.height
    v.info = info
    if (same) return
    // A new share (or size): everything from the old one is void.
    for (const st of [...v.streams]) this.endStream(v, st, VIDEO_RESET_ENDED)
    v.maxGop = -1
    v.decl = { codec: info.codec, width: info.width, height: info.height }
    this.closeDecoder(v)
    this.configure(v)
  }

  unwatch(session: number): void {
    const v = this.viewers.get(session)
    if (!v) return
    this.viewers.delete(session)
    for (const st of [...v.streams]) this.endStream(v, st, VIDEO_RESET_ENDED)
    this.closeDecoder(v)
    v.pending?.close()
    v.pending = null
    v.canvas = null
    v.ctx = null
  }

  /** Draw session's share here from now on (replaces the previous canvas). */
  attachCanvas(session: number, canvas: OffscreenCanvas): boolean {
    const v = this.viewers.get(session)
    if (!v) return false
    v.canvas = canvas
    v.ctx = canvas.getContext('2d', { alpha: false }) as OffscreenCanvasRenderingContext2D | null
    return v.ctx !== null
  }

  /** A s->c video stream (kind byte consumed). Reads it to the end; never throws. */
  acceptStream(s: VideoRecvStream): void {
    void this.readStream(s)
  }

  private async readStream(s: VideoRecvStream): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let header
    try {
      header = await Promise.race([
        readVideoDownHeader(s.reader),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('header timeout')), HEADER_TIMEOUT_MS)
        }),
      ])
    } catch {
      s.cancel(VIDEO_RESET_INVALID)
      return
    } finally {
      clearTimeout(timer)
    }
    const v = this.viewers.get(header.sender)
    if (!v || v.supported === false || header.shareId !== v.info.shareId) {
      s.cancel(VIDEO_RESET_ENDED)
      return
    }
    if (header.gop <= v.maxGop) {
      s.cancel(VIDEO_RESET_SUPERSEDED)
      return
    }
    v.maxGop = header.gop
    const st = this.newStream(v, s, header.gop, false)
    const limit = frameLimit(this.options.limits().maxFrameBytes)
    try {
      for (;;) {
        const chunk = await readVideoChunk(s.reader, limit)
        if (st.dead || this.viewers.get(v.session) !== v) return
        if (chunk === null) break
        this.onChunk(v, st, chunk)
      }
      // FIN: the GOP is complete.
      v.streams.delete(st)
      st.dead = true
    } catch {
      // Reset by the server, or framing that is not exactly the protocol's.
      if (st.dead) return
      v.dbg.streamsLost++
      if (v.current === st) this.waitKey(v)
      this.endStream(v, st, VIDEO_RESET_INVALID)
    }
  }

  private newStream(v: Viewer, s: VideoRecvStream, gop: number, synthetic: boolean): StreamState {
    const baseUs = Math.max(v.lastTsUs + 1, Math.round(this.now() * 1000))
    v.lastTsUs = baseUs
    const st: StreamState = { s, gop, checker: new GopChecker(), baseUs, dead: false, synthetic }
    v.streams.add(st)
    if (!synthetic) v.dbg.streams++
    return st
  }

  private endStream(v: Viewer, st: StreamState, code: number): void {
    if (!st.dead) {
      st.dead = true
      st.s.cancel(code)
    }
    v.streams.delete(st)
    if (v.current === st) v.current = null
  }

  private waitKey(v: Viewer): void {
    v.needKey = true
    v.held = []
  }

  /** One frame off a stream: validate, then decode (or hold, or drop). */
  private onChunk(v: Viewer, st: StreamState, chunk: VideoChunk): boolean {
    v.lastActive = this.now()
    v.secBytes += chunk.data.length
    const info = st.checker.check(chunk.key, chunk.data, v.decl)
    if (!info) {
      v.dbg.rejected++
      v.dropped++
      if (v.current === st) this.waitKey(v)
      this.endStream(v, st, VIDEO_RESET_INVALID)
      return false
    }
    if (info.keyframe) {
      // A newer GOP takes over; the one before it is done.
      if (v.current && v.current !== st) this.endStream(v, v.current, VIDEO_RESET_SUPERSEDED)
      v.current = st
      v.keyframes++
    } else if (v.current !== st) {
      return true // a superseded GOP's tail
    }
    if (v.needKey && !info.keyframe) {
      v.dropped++
      return true
    }
    if (v.supported === false) return true
    // Closed while idle: support is known, so it comes back for this keyframe.
    if (!v.decoder && v.supported === true && info.keyframe) this.openDecoder(v)
    if (!v.decoder) {
      // Still configuring: hold this GOP until the decoder is ready.
      if (info.keyframe) v.held = []
      if (v.held.length >= MAX_HELD) {
        this.waitKey(v)
        return true
      }
      v.held.push({ st, chunk, key: info.keyframe })
      if (info.keyframe) v.needKey = false
      return true
    }
    this.decode(v, st, chunk, info.keyframe)
    return true
  }

  private decode(v: Viewer, st: StreamState, chunk: VideoChunk, key: boolean): void {
    const dec = v.decoder!
    if (dec.decodeQueueSize > MAX_DECODE_QUEUE) {
      // The decoder cannot keep up: give this GOP up and wait for the next one.
      v.dropped++
      this.waitKey(v)
      this.endStream(v, st, VIDEO_RESET_CONGESTION)
      return
    }
    if (key) v.needKey = false
    v.dbg.decodeCalls++
    if (this.injected.has(chunk.data)) v.dbg.injectedDecoded++
    const timestamp = st.baseUs + chunk.tsUs
    v.lastTsUs = Math.max(v.lastTsUs, timestamp)
    try {
      dec.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data: chunk.data }))
    } catch (e) {
      this.decoderFailed(v, e)
    }
  }

  // ─── decoder ────────────────────────────────────────────────────────────

  private decoderConfig(v: Viewer): VideoDecoderConfig {
    return {
      codec: v.decl.codec,
      codedWidth: v.decl.width,
      codedHeight: v.decl.height,
      hardwareAcceleration: 'no-preference',
      optimizeForLatency: true,
    }
  }

  /** Why the declared share cannot be decoded here, or null. */
  private refuse(v: Viewer): string | null {
    const { codec, width, height } = v.decl
    const lim = this.options.limits()
    if (!codecAllowed(codec)) return `codec ${JSON.stringify(codec)} is not allowed`
    const bad = (d: number, max: number) => !Number.isInteger(d) || d < 16 || d % 2 !== 0 || d > 8192 || (max > 0 && d > max)
    if (bad(width, lim.maxWidth) || bad(height, lim.maxHeight)) return `size ${width}x${height} is outside the server's limits`
    if (typeof VideoDecoder === 'undefined') return 'no VideoDecoder'
    return null
  }

  private configure(v: Viewer): void {
    const gen = ++v.gen
    v.supported = null
    this.waitKey(v)
    const why = this.refuse(v)
    if (why) {
      v.supported = false
      this.options.onError?.(v.session, new Error(`cannot watch share: ${why}`))
      return
    }
    const cfg = this.decoderConfig(v)
    v.configuring = VideoDecoder.isConfigSupported(cfg).then(
      (r) => {
        if (gen !== v.gen || this.viewers.get(v.session) !== v) return
        v.configuring = null
        if (r.supported !== true) {
          v.supported = false
          this.options.onError?.(v.session, new Error(`this browser cannot decode ${cfg.codec} at ${cfg.codedWidth}x${cfg.codedHeight}`))
          return
        }
        v.supported = true
        this.openDecoder(v)
      },
      (e: unknown) => {
        if (gen !== v.gen) return
        v.configuring = null
        v.supported = false
        this.options.onError?.(v.session, e instanceof Error ? e : new Error(String(e)))
      },
    )
  }

  private openDecoder(v: Viewer): void {
    const gen = v.gen
    try {
      const dec = new VideoDecoder({
        output: (f) => this.onFrame(v, gen, f),
        error: (e) => {
          if (gen === v.gen && v.decoder === dec) this.decoderFailed(v, e)
        },
      })
      dec.configure(this.decoderConfig(v))
      v.decoder = dec
    } catch (e) {
      this.decoderFailed(v, e)
      return
    }
    // Feed what arrived while configuring (a whole GOP from its keyframe).
    const held = v.held
    v.held = []
    for (const h of held) {
      if (!v.decoder) break
      this.decode(v, h.st, h.chunk, h.key)
    }
  }

  private decoderFailed(v: Viewer, e: unknown): void {
    v.dbg.decoderErrors++
    this.closeDecoder(v)
    this.waitKey(v)
    if (v.current) this.endStream(v, v.current, VIDEO_RESET_ENDED)
    this.options.onError?.(v.session, e instanceof Error ? e : new Error(String(e)))
    // Rebuild at once (support is known); it waits for the next keyframe.
    if (v.supported && this.viewers.get(v.session) === v) this.openDecoder(v)
  }

  private closeDecoder(v: Viewer): void {
    const d = v.decoder
    v.decoder = null
    v.gen++
    if (d && d.state !== 'closed') {
      try {
        d.close()
      } catch {
        /* closed */
      }
    }
  }

  // ─── rendering ──────────────────────────────────────────────────────────

  private onFrame(v: Viewer, gen: number, f: VideoFrame): void {
    if (gen !== v.gen || this.viewers.get(v.session) !== v) {
      f.close()
      return
    }
    v.dbg.framesDecoded++
    v.secFrames++
    v.width = f.displayWidth
    v.height = f.displayHeight
    if (!v.ctx) {
      f.close()
      return
    }
    if (v.pending) {
      // Only the newest waiting frame is drawn.
      v.pending.close()
      v.dropped++
    }
    v.pending = f
    if (!this.drawScheduled) {
      this.drawScheduled = true
      this.schedule(() => this.draw())
    }
  }

  private draw(): void {
    this.drawScheduled = false
    for (const v of this.viewers.values()) {
      const f = v.pending
      if (!f) continue
      v.pending = null
      try {
        const c = v.canvas
        const ctx = v.ctx
        if (c && ctx) {
          if (c.width !== f.displayWidth || c.height !== f.displayHeight) {
            c.width = f.displayWidth
            c.height = f.displayHeight
          }
          ctx.drawImage(f, 0, 0, c.width, c.height)
          v.dbg.framesRendered++
        }
      } catch (e) {
        this.options.onError?.(v.session, e instanceof Error ? e : new Error(String(e)))
      } finally {
        f.close()
      }
    }
  }

  // ─── stats / debug ──────────────────────────────────────────────────────

  stats(): Record<number, ShareStats> {
    const now = this.now()
    const out: Record<number, ShareStats> = {}
    for (const [id, v] of this.viewers) {
      const dt = now - v.secAt
      if (dt >= 1000) {
        v.last = { fps: (v.secFrames * 1000) / dt, bitrate: (v.secBytes * 8000) / dt }
        v.secFrames = 0
        v.secBytes = 0
        v.secAt = now
      }
      out[id] = {
        session: id,
        fps: v.last.fps,
        bitrate: v.last.bitrate,
        dropped: v.dropped,
        width: v.width || v.decl.width,
        height: v.height || v.decl.height,
        keyframes: v.keyframes,
      }
    }
    return out
  }

  debug(): Record<number, ViewerDebug> {
    const out: Record<number, ViewerDebug> = {}
    for (const [id, v] of this.viewers) out[id] = { ...v.dbg, waitingKey: v.needKey }
    return out
  }

  /**
   * Debug: feed bytes into session's receive path as one frame, exactly as
   * if a stream had carried it: on a fresh stream of its own (default), or
   * live, as the next frame of the GOP being decoded. Returns whether the
   * frame was rejected before decode().
   */
  inject(session: number, data: Uint8Array, opts: { key?: boolean; live?: boolean } = {}): { rejected: boolean } | null {
    const v = this.viewers.get(session)
    if (!v) return null
    const bytes = new Uint8Array(data)
    this.injected.add(bytes)
    let st = opts.live ? v.current : null
    if (!st) {
      const fake: VideoRecvStream = { reader: null as never, cancel: () => undefined }
      st = this.newStream(v, fake, v.maxGop, true)
    }
    const before = v.dbg.rejected
    this.onChunk(v, st, { key: opts.key ?? false, tsUs: 0, data: bytes })
    if (st.synthetic && v.current !== st) v.streams.delete(st)
    return { rejected: v.dbg.rejected > before }
  }

  /**
   * Debug: RGBA of the drawn canvas at points given as fractions of its
   * size; null without a canvas or before the first frame.
   */
  samplePixels(session: number, points: [number, number][]): number[][] | null {
    const v = this.viewers.get(session)
    const c = v?.canvas
    const ctx = v?.ctx
    if (!c || !ctx || v.dbg.framesRendered === 0) return null
    return points.map(([x, y]) => {
      const px = Math.min(c.width - 1, Math.max(0, Math.floor(x * c.width)))
      const py = Math.min(c.height - 1, Math.max(0, Math.floor(y * c.height)))
      return [...ctx.getImageData(px, py, 1, 1).data]
    })
  }

  /** Close decoders idle for longer than idleMs; the next keyframe opens a new one. */
  sweep(now = this.now()): void {
    for (const v of this.viewers.values()) {
      if (v.decoder && now - v.lastActive > this.idleMs) {
        this.closeDecoder(v)
        this.waitKey(v)
      }
    }
  }

  dispose(): void {
    if (this.sweeper !== null) clearInterval(this.sweeper)
    this.sweeper = null
    for (const id of [...this.viewers.keys()]) this.unwatch(id)
  }
}

function defaultSchedule(): (f: () => void) => void {
  const raf = (globalThis as { requestAnimationFrame?: (f: () => void) => number }).requestAnimationFrame
  if (typeof raf === 'function') return (f) => void raf.call(globalThis, f)
  return (f) => void setTimeout(f, 16)
}
