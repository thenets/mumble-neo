// Camera video inside the engine (worker side), driven by engine/core.ts
// (docs/protocol.md section 12). The screen share's pipeline with a camera
// policy:
//
// Sending:
//   capture (MediaStreamTrackProcessor readable from getUserMedia, or frames
//   posted one by one by the fallback path) -> ShareEncoder with the camera
//   policy (video/cameraRate.ts: the ladder of video/cameraPlan.ts) -> 0x05
//   streams. CameraStart declares the ladder step's size, frame rate and
//   layers, and temporal layers (VP9 L1T3 where the browser can, else none;
//   measured to keep to its bitrate on camera content, unlike screen
//   content). A size step of the controller, a frame rate it changed in place
//   that held, a captured shape that settled on another one, a new quality
//   preset, a new device and every reconnect while the capture is live start
//   the camera again (a new id; viewers keep watching, with their caps). A
//   capture that ended, a refused start, or the server ending your camera
//   (UserState.camera share_id 0: a channel move, admin mute, permission or
//   the setting turned off) stops it and tells the main thread to release
//   the device ('cameraEnded').
//
// Watching:
//   setWatch(wanted) -> CameraWatchPlanner (video/cameraWatch.ts) -> one
//   CameraWatch at a time, at most every WATCH_GAP_MS; a viewer entry in a
//   ShareManager of its own exists before its subscription goes out, so no
//   stream is missed, and goes when it is unsubscribed or the camera ends.
//   0x15 streams -> that ShareManager (the 0x14 parser, one decoder per
//   camera user, any orientation).
//
// Uses only globals common to the DOM and WebWorker libs.

import type { CameraConfig, CameraInfo, SessionId } from '../contracts/domain'
import type { CameraQuality, CameraWatchEntry, EngineEvents, LocalCameraState, ShareStats } from '../contracts/engine'
import type { LinkStats, NetSession } from '../net/session'
import { STREAM_CAMERA_C2S, type VideoRecvStream } from '../net/transport'
import { cameraLadder, type CameraStep } from '../video/cameraPlan'
import { CameraWatchPlanner } from '../video/cameraWatch'
import { ShareEncoder, VP9_CODEC, supportedTemporalLayers, videoEncoderSupported, type RateState, type ShareEncoderStats } from '../video/encoder'
import { ShareManager, type ViewerDebug } from '../video/viewers'
import { commandResult, toClientMessage } from './mapping'

/** Temporal layers a camera asks for: L1T3 (measured: 0.97-1.01x of the target on camera content; docs/protocol.md section 12). */
export const CAMERA_TEMPORAL_LAYERS = 3
/** Periodic keyframes: the top layer, the small one. */
export const CAMERA_KEY_INTERVALS = { top: 4000, small: 2000 } as const
/** Cameras decoded at the same time. */
export const MAX_DECODED_CAMERAS = 25
/** CameraWatch requests at most this often (the server allows 5/s, burst 20). */
export const WATCH_GAP_MS = 250
/** A rate-limited or failed CameraWatch is tried again after this long. */
const WATCH_RETRY_MS = 1000

export interface CameraCapture {
  /** MediaStreamTrackProcessor's readable (transferred); null: frames come through pushFrame(). */
  video: ReadableStream<VideoFrame> | null
  /** The capture's size and frame rate (track settings; 0 when unknown). */
  width: number
  height: number
  fps: number
  /** The main thread's generation for this capture (echoed in 'cameraEnded'). */
  gen: number
  quality: CameraQuality
  /** The device open ('' unknown). */
  device: string
}

/** Worker -> main messages of the camera that are not Engine events. */
export type CameraSide =
  /** The camera of capture gen ended in the engine: stop its tracks (camera light off). */
  | { t: 'cameraEnded'; gen: number }
  /** About once a second while sending or watching (debug hook). */
  | { t: 'cameraDebug'; d: CameraDebugInfo }

export interface CameraDebugInfo {
  outgoing?: ShareEncoderStats & { step: number; steps: number; quality: CameraQuality }
  viewers: Record<SessionId, ViewerDebug>
  /** The caps the server has applied, by camera user. */
  subscriptions: Record<SessionId, { maxShortSide: number; maxFps: number; maxBitrate: number }>
  watchRequests: number
  watchRefused: number
}

export interface CameraEngineDeps {
  net: NetSession
  emit: <K extends keyof EngineEvents>(k: K, e: EngineEvents[K]) => void
  side: (m: CameraSide) => void
  self: () => SessionId
  now?: () => number
  setTimer?: (f: () => void, ms: number) => unknown
}

const NO_CONFIG: CameraConfig = {
  enabled: false,
  maxWidth: 0,
  maxHeight: 0,
  maxFps: 0,
  maxBitrate: 0,
  maxFrameBytes: 0,
  maxCamerasPerChannel: 0,
  transcode: false,
}

interface Capture extends CameraCapture {
  reader: ReadableStreamDefaultReader<VideoFrame> | null
  alive: boolean
  /** A clone of the newest frame: the first frame of the next encoder. */
  last: VideoFrame | null
}

type Outcome = { ok: true } | { ok: false; error: string }

export class CameraEngine {
  private cfg: CameraConfig = NO_CONFIG
  private local: LocalCameraState = { phase: 'idle' }
  private capture: Capture | null = null
  private encoder: ShareEncoder | null = null
  private ladder: CameraStep[] = []
  private step = 0
  private rate: RateState | undefined
  private gen = 0
  private waiter: { cap: Capture; resolve: (r: Outcome) => void } | null = null
  private readonly cameras = new Map<SessionId, CameraInfo>()
  private readonly viewers: ShareManager
  private readonly planner = new CameraWatchPlanner()
  private readonly canvases = new Map<SessionId, OffscreenCanvas>()
  private lastPong: { recv: number; lost: number } | null = null
  // watch requests
  private inFlight = false
  private flushTimer: unknown = null
  private lastWatchAt = -Infinity
  private watchEpoch = 0
  private watchRequests = 0
  private watchRefused = 0
  /** The last tick sent stats: one more goes out when the camera and every viewer are gone, so the UI and the debug hook do not keep the last live numbers. */
  private ticking = false
  private readonly now: () => number
  private readonly setTimer: (f: () => void, ms: number) => unknown

  constructor(private readonly d: CameraEngineDeps) {
    this.now = d.now ?? (() => performance.now())
    this.setTimer = d.setTimer ?? ((f, ms) => setTimeout(f, ms))
    this.viewers = new ShareManager({
      limits: () => this.cfg,
      anyOrientation: true,
      maxDecoded: MAX_DECODED_CAMERAS,
      now: this.now,
      onError: (s, e) => console.warn(`engine: camera ${s}:`, e.message),
    })
  }

  // ─── session events (from core) ─────────────────────────────────────────

  onSync(config: CameraConfig, users: { session: SessionId; camera: CameraInfo | null }[]): void {
    this.cfg = config
    this.lastPong = null
    for (const s of this.viewers.sessions()) this.viewers.unwatch(s)
    this.canvases.clear()
    this.cameras.clear()
    this.planner.reset()
    this.planner.setSelf(this.d.self())
    this.watchEpoch++
    this.inFlight = false
    for (const u of users) {
      if (!u.camera) continue
      this.cameras.set(u.session, u.camera)
      this.planner.setLive(u.session, u.camera.shareId)
    }
    if (this.capture?.alive) void this.begin(this.capture)
    else if (this.capture) this.stop()
    this.flush()
  }

  onConfig(config: CameraConfig): void {
    this.cfg = config
  }

  onDisconnected(final: boolean): void {
    for (const s of this.viewers.sessions()) this.viewers.unwatch(s)
    this.canvases.clear()
    this.cameras.clear()
    this.planner.reset()
    this.watchEpoch++
    this.inFlight = false
    if (!this.capture) return
    if (final) {
      this.stop(false)
      return
    }
    this.gen++
    this.closeEncoder()
    if (this.local.phase !== 'starting') this.setLocal({ phase: 'starting' })
  }

  onUserCamera(session: SessionId, info: CameraInfo | null): void {
    if (session === this.d.self() && session !== 0) {
      // The server ended your camera (move, permission, admin mute, setting off, strikes).
      if (!info && this.local.phase === 'live' && this.capture) this.stop(false, 'Your camera was turned off by the server.')
      return
    }
    if (info) this.cameras.set(session, info)
    else this.cameras.delete(session)
    if (!info) this.canvases.delete(session)
    this.planner.setLive(session, info ? info.shareId : null)
    if (info) this.viewers.update(session, info)
    else this.viewers.unwatch(session)
    this.flush()
  }

  onUserRemoved(session: SessionId): void {
    this.onUserCamera(session, null)
  }

  /** You moved: the server ended your subscriptions. */
  onOwnChannel(): void {
    this.planner.channelChanged()
    for (const s of this.viewers.sessions()) this.viewers.unwatch(s)
    this.flush()
  }

  /** A KeyframeRequest: true when it named this camera. */
  onKeyframeRequest(shareId: number, layer: number): boolean {
    if (!this.encoder || this.encoder.shareId !== shareId) return false
    this.encoder.requestKeyframe(layer)
    return true
  }

  onLink(l: LinkStats): void {
    const p = l.pong
    if (!p || !this.encoder) return
    const link: { rttMs?: number; loss?: number } = {}
    if (p.quicRttUs > 0) link.rttMs = p.quicRttUs / 1000
    if (this.lastPong) {
      const recv = p.dgramRecv - this.lastPong.recv
      const lost = p.dgramLost - this.lastPong.lost
      if (recv >= 0 && lost >= 0 && recv + lost >= 20) link.loss = lost / (recv + lost)
    }
    this.lastPong = { recv: p.dgramRecv, lost: p.dgramLost }
    this.encoder.setLink(link)
  }

  onVideoStream(s: VideoRecvStream): void {
    this.viewers.acceptStream(s)
  }

  // ─── sending ────────────────────────────────────────────────────────────

  start(c: CameraCapture): Promise<Outcome> {
    if (this.capture) this.stop(false)
    const fail = (error: string) => {
      this.stop(false, error)
      return Promise.resolve({ ok: false as const, error })
    }
    const cap: Capture = { ...c, reader: null, alive: true, last: null }
    this.capture = cap
    this.rate = undefined
    if (c.video) {
      cap.reader = c.video.getReader()
      void this.pump(cap, cap.reader)
    }
    if (this.d.self() === 0) return fail('Not connected.')
    if (!this.cfg.enabled) return fail('Cameras are turned off on this server.')
    const settled = new Promise<Outcome>((resolve) => {
      this.waiter = { cap, resolve }
    })
    void this.begin(cap)
    return settled
  }

  /** The fallback capture path: one frame from the main thread. */
  pushFrame(frame: VideoFrame, gen: number): void {
    const cap = this.capture
    if (!cap || cap.gen !== gen) {
      frame.close()
      return
    }
    this.feed(cap, frame)
  }

  /** Another device (or the same one reopened) while live: the new capture replaces the old one. */
  replaceSource(c: CameraCapture): Promise<Outcome> {
    const cap = this.capture
    if (!cap || !cap.alive) {
      c.video?.cancel().catch(() => undefined)
      return Promise.resolve({ ok: false, error: 'Your camera is off.' })
    }
    const old = cap.reader
    cap.reader = null
    old?.cancel().catch(() => undefined)
    cap.gen = c.gen
    cap.width = c.width
    cap.height = c.height
    cap.fps = c.fps
    cap.device = c.device
    cap.last?.close()
    cap.last = null
    if (c.video) {
      cap.reader = c.video.getReader()
      void this.pump(cap, cap.reader)
    }
    return this.restart(cap)
  }

  /** A new sender cap; while live the camera starts again under it, from the top of its ladder. */
  setQuality(q: CameraQuality, capture?: { width: number; height: number; fps: number }): Promise<Outcome> {
    const cap = this.capture
    if (!cap || !cap.alive) return Promise.resolve({ ok: true })
    cap.quality = q
    if (capture && capture.width > 0 && capture.height > 0) {
      cap.width = capture.width
      cap.height = capture.height
      cap.fps = capture.fps
    }
    this.rate = undefined
    return this.restart(cap)
  }

  private async restart(cap: Capture): Promise<Outcome> {
    if (this.d.self() === 0) return { ok: true }
    const why = await this.begin(cap)
    return why === null || why === 'superseded' ? { ok: true } : { ok: false, error: why }
  }

  private feed(cap: Capture, frame: VideoFrame): void {
    cap.last?.close()
    try {
      cap.last = frame.clone()
    } catch {
      cap.last = null
    }
    const enc = this.capture === cap ? this.encoder : null
    if (enc) enc.offer(frame)
    else frame.close()
  }

  private async pump(cap: Capture, reader: ReadableStreamDefaultReader<VideoFrame>): Promise<void> {
    try {
      for (;;) {
        const r = await reader.read()
        if (r.done) break
        if (this.capture === cap && cap.reader === reader) this.feed(cap, r.value)
        else r.value.close()
      }
    } catch {
      /* the track ended or the stream was cancelled */
    }
    // A reader replaced by another device is not the end of the camera.
    if (cap.reader !== reader) return
    cap.alive = false
    if (this.capture === cap) this.stop(true, 'The camera stopped delivering video.')
  }

  /** CameraStart for the capture at the current ladder step and a new encoder. Resolves null when live, else why not. */
  private async begin(cap: Capture): Promise<string | null> {
    const gen = ++this.gen
    this.closeEncoder()
    if (this.local.phase !== 'starting') this.setLocal({ phase: 'starting' })
    const cfg = this.cfg
    if (!cfg.enabled) {
      this.stop(false, 'Cameras are turned off on this server.')
      return 'disabled'
    }
    this.ladder = cameraLadder(cap.width, cap.height, cap.quality, cfg)
    const index = Math.max(0, Math.min(this.ladder.length - 1, this.rate?.scale ?? 0))
    const step = this.ladder[index]!
    this.step = index
    const top = step.layers[0]!
    const vc = { width: step.width, height: step.height, bitrate: top.bitrate, framerate: step.fps, contentHint: 'motion' as const }
    if (!(await videoEncoderSupported(vc))) {
      if (gen !== this.gen) return 'superseded'
      this.stop(true, 'This browser cannot encode VP9 video from the camera.')
      return 'unsupported'
    }
    const temporalLayers = await supportedTemporalLayers({ ...vc, temporalLayers: CAMERA_TEMPORAL_LAYERS })
    if (gen !== this.gen) return 'superseded'
    const cmd = {
      type: 'cameraStart',
      codec: VP9_CODEC,
      width: step.width,
      height: step.height,
      framerate: step.fps,
      layers: step.layers,
      temporalLayers,
    } as const
    const r = commandResult(cmd, await this.d.net.request(toClientMessage(cmd)))
    if (gen !== this.gen) return 'superseded'
    if (!r.ok) {
      if (r.error.code === 'disconnected') return 'superseded'
      this.stop(false, r.error.message)
      return r.error.message
    }
    const maxBitrate = step.layers.reduce((a, l) => a + l.bitrate, 0)
    this.encoder = new ShareEncoder({
      shareId: r.value.shareId,
      width: step.width,
      height: step.height,
      maxFps: step.fps,
      maxBitrate,
      layers: step.layers,
      temporalLayers,
      mode: 'fast',
      pacing: 'clock',
      camera: { ladder: this.ladder, index },
      streamKind: STREAM_CAMERA_C2S,
      keyIntervals: CAMERA_KEY_INTERVALS,
      ...(cfg.maxBitrate > 0 ? { bucket: { bitsPerSecond: cfg.maxBitrate, maxFrameBytes: cfg.maxFrameBytes } } : {}),
      maxFrameBytes: cfg.maxFrameBytes || undefined,
      ...(this.rate ? { rate: this.rate } : {}),
      openStream: (h, budget) => this.d.net.openVideoStream(h, budget),
      onRescale: (rate) => {
        this.rate = rate
        if (this.capture === cap && cap.alive) void this.begin(cap)
      },
      onReshape: (w, h) => {
        if (this.capture !== cap || !cap.alive) return
        cap.width = w
        cap.height = h
        void this.begin(cap)
      },
      onError: (e) => console.warn('engine: camera encoder', e.message),
      ...(this.d.now ? { now: this.d.now } : {}),
    })
    if (cap.last) {
      try {
        this.encoder.offer(cap.last.clone())
      } catch {
        /* closed meanwhile */
      }
    }
    this.setLocal({ phase: 'live', shareId: r.value.shareId, width: step.width, height: step.height, framerate: step.fps, quality: cap.quality, device: cap.device })
    return null
  }

  /** Turn the camera off. tell: also send CameraStop. */
  stop(tell = true, error?: string): void {
    const cap = this.capture
    this.gen++
    this.closeEncoder()
    this.rate = undefined
    if (cap) {
      this.capture = null
      cap.alive = false
      cap.last?.close()
      cap.last = null
      cap.reader?.cancel().catch(() => undefined)
      cap.reader = null
      this.d.side({ t: 'cameraEnded', gen: cap.gen })
    }
    if (cap && tell && this.d.self() !== 0) void this.d.net.request(toClientMessage({ type: 'cameraStop' }))
    if (error !== undefined) this.setLocal({ phase: 'idle', error })
    else if (this.local.phase !== 'idle') this.setLocal({ phase: 'idle' })
  }

  private closeEncoder(): void {
    this.encoder?.close()
    this.encoder = null
  }

  private setLocal(s: LocalCameraState): void {
    this.local = s
    this.d.emit('localCamera', s)
    const w = this.waiter
    if (w && (s.phase === 'live' || s.phase === 'idle')) {
      this.waiter = null
      w.resolve(s.phase === 'live' ? { ok: true } : { ok: false, error: s.error ?? 'The camera stopped.' })
    }
  }

  localState(): LocalCameraState {
    return this.local
  }

  // ─── watching ───────────────────────────────────────────────────────────

  /** The cameras the UI wants, with their caps (the whole set). */
  setWatch(entries: CameraWatchEntry[]): void {
    this.planner.setWanted(entries)
    this.flush()
  }

  /**
   * The tile's canvas for session's camera. Kept for the session's life: a
   * tile scrolled away and back (unsubscribed, subscribed again) keeps its
   * element, so the new viewer draws into the same canvas.
   */
  attachCanvas(session: SessionId, canvas: OffscreenCanvas): void {
    this.canvases.set(session, canvas)
    this.viewers.attachCanvas(session, canvas)
  }

  /** Viewers follow the planner's target: one for each camera to subscribe, none for the others. */
  private syncViewers(): void {
    const target = this.planner.target()
    for (const s of this.viewers.sessions()) if (!target.has(s)) this.viewers.unwatch(s)
    for (const s of target.keys()) {
      if (this.viewers.has(s)) continue
      const info = this.cameras.get(s)
      if (!info || !this.viewers.watch(s, info)) continue
      const c = this.canvases.get(s)
      if (c) this.viewers.attachCanvas(s, c)
    }
  }

  /** Send the next CameraWatch the planner asks for, one at a time and at most every WATCH_GAP_MS. */
  private flush(): void {
    this.syncViewers()
    if (this.inFlight || this.flushTimer !== null || this.d.self() === 0) return
    const batch = this.planner.next()
    if (!batch) return
    const wait = this.lastWatchAt + WATCH_GAP_MS - this.now()
    if (wait > 0) {
      this.flushTimer = this.setTimer(() => {
        this.flushTimer = null
        this.flush()
      }, wait)
      return
    }
    this.inFlight = true
    this.lastWatchAt = this.now()
    this.watchRequests++
    const epoch = this.watchEpoch
    const cmd = { type: 'cameraWatch', subscriptions: batch } as const
    void this.d.net.request(toClientMessage(cmd)).then((o) => {
      if (epoch !== this.watchEpoch) return
      this.inFlight = false
      const r = commandResult(cmd, o)
      const out = this.planner.onResult(batch, r.ok ? { ok: true } : { ok: false, error: r.error })
      if (out === 'refused') this.watchRefused++
      if (out === 'later') {
        this.flushTimer = this.setTimer(() => {
          this.flushTimer = null
          this.flush()
        }, WATCH_RETRY_MS)
        return
      }
      if (out !== 'lost') this.flush()
    })
  }

  // ─── stats / debug ──────────────────────────────────────────────────────

  tick(): void {
    const enc = this.encoder
    const watching = this.viewers.sessions().length > 0
    if (!enc && !watching) {
      if (!this.ticking) return
      this.ticking = false
    } else this.ticking = true
    const ev: EngineEvents['cameraStats'] = { incoming: this.viewers.stats() }
    let es: ShareEncoderStats | undefined
    if (enc) {
      es = enc.stats()
      const out: ShareStats = {
        session: this.d.self(),
        fps: es.fps,
        bitrate: es.bitrate,
        dropped: es.dropped,
        width: es.width,
        height: es.height,
        keyframes: es.keyframes,
        layers: es.layers.map((l) => ({ width: l.width, height: l.height, fps: l.fps, bitrate: l.bitrate, paused: l.paused })),
      }
      ev.outgoing = out
    }
    this.d.emit('cameraStats', ev)
    const dbg: CameraDebugInfo = {
      viewers: this.viewers.debug(),
      subscriptions: this.planner.appliedCaps(),
      watchRequests: this.watchRequests,
      watchRefused: this.watchRefused,
    }
    if (es) dbg.outgoing = { ...es, step: this.encoder ? (enc!.rate.scale ?? this.step) : this.step, steps: this.ladder.length, quality: this.capture?.quality ?? 'auto' }
    this.d.side({ t: 'cameraDebug', d: dbg })
  }

  samplePixels(session: SessionId, points: [number, number][]): number[][] | null {
    return this.viewers.samplePixels(session, points)
  }

  dispose(): void {
    this.stop(false)
    this.viewers.dispose()
  }
}
