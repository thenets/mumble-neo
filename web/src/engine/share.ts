// Screen sharing inside the engine (worker side), driven by engine/core.ts.
//
// Sending:
//   capture (ReadableStream<VideoFrame> from MediaStreamTrackProcessor, or
//   frames posted one by one by the fallback path) -> ShareEncoder -> 0x04
//   streams; the share audio capture port -> VoiceEncoder (stereo music, no
//   gate) -> datagram type 2.
//   ScreenShareStart declares the size (fitted into the server's limits) and
//   the frame rate of the share's mode (high quality: 5; fast: 30, capped by
//   max_fps), the layers (video/encoder.ts simulcastPlan: a second one
//   fitted into 1280x720 when the size is larger, the budget split between
//   them) and the temporal layers (fast: 3 when the browser can encode L1T3,
//   else 1); ScreenShareStarted gives the share id, and a KeyframeRequest
//   names the layer that needs one. A resolution step from
//   the rate controller, a captured surface that settled on another shape
//   (letterboxed by the encoder meanwhile), a switch to the other mode, and
//   every reconnect while the capture is still live, start the share again
//   (a new id; the server keeps its viewers); a capture that ended, or a
//   refused restart, ends it, so you are never shown as live with nothing
//   being sent. The newest captured frame is kept (a clone) and handed to
//   each new encoder, so a restart has a picture even when the screen is
//   still and the capture delivers nothing new.
//
// Watching:
//   watch() -> ShareManager entry, then ScreenShareWatch; 0x14 streams ->
//   ShareManager; type 2 datagrams of watched sharers -> a SpeakerManager of
//   its own (share speakers are keyed by the sharer's session but are not
//   voice: they never light the talking indicator, and their playback nodes
//   are asked for with a 'shareSpeaker' message, not needSpeaker).
//
// Uses only globals common to the DOM and WebWorker libs.

import type { CommandError, CommandResult, ScreenShareUpdateCommand, ScreenShareWatchCommand } from '../contracts/commands'
import type { ScreenShareConfig, ScreenShareInfo, SessionId } from '../contracts/domain'
import type { EngineEvents, LocalShareState, ShareMode, ShareStats } from '../contracts/engine'
import type { CaptureIn, CaptureOut } from '../contracts/worklet'
import { VoiceEncoder } from '../audio/encoder'
import { SpeakerManager, type SpeakerStatsSnapshot } from '../audio/speakers'
import { DGRAM_TYPE_SHARE_AUDIO, type ShareAudioFrame } from '../net/datagram'
import { STREAM_SHARE_AUDIO } from '../e2ee/crypto'
import type { E2ee } from '../e2ee/e2ee'
import type { LinkStats, NetSession } from '../net/session'
import type { VideoRecvStream } from '../net/transport'
import {
  DEFAULT_SHARE_BITRATE,
  DEFAULT_SHARE_MODE,
  SCALE_STEPS,
  ShareEncoder,
  VP9_CODEC,
  fitDims,
  modeContentHint,
  modeFramerate,
  modeTemporalLayers,
  simulcastPlan,
  supportedTemporalLayers,
  videoEncoderSupported,
  type RateState,
  type ShareEncoderStats,
} from '../video/encoder'
import { ShareManager, type ViewerDebug } from '../video/viewers'
import { commandResult, toClientMessage } from './mapping'

/** Share audio: Opus music at this bitrate (capped by max_audio_bitrate). */
export const SHARE_AUDIO_BITRATE = 96_000

/** What the main thread hands over to start a share. */
export interface ShareCapture {
  /** MediaStreamTrackProcessor's readable (transferred); null: frames come through pushFrame(). */
  video: ReadableStream<VideoFrame> | null
  /** The capture's size and frame rate (track settings; 0 when unknown). */
  width: number
  height: number
  fps: number
  /** The share audio capture worklet's port (transferred), when the capture has audio. */
  audioPort?: MessagePort
  /** 1 or 2; 0 without audio. */
  audioChannels: number
  /** Send share audio from the start. */
  audio: boolean
  /** The main thread's generation for this capture (echoed in 'shareEnded'). */
  gen: number
  /** Default 'fast'. */
  mode?: ShareMode
}

/** Worker -> main messages that are not Engine events. */
export type ShareSide =
  /** Build (on) or drop (off) the playback node for session's share audio; attach with 'shareSpeakerPort'. */
  | { t: 'shareSpeaker'; session: SessionId; on: boolean }
  /** The share of capture gen ended in the engine: stop the tracks. */
  | { t: 'shareEnded'; gen: number }
  /** About once a second while sharing or watching (debug hook). */
  | { t: 'shareDebug'; d: ShareDebugInfo }

export interface ShareDebugInfo {
  outgoing?: ShareEncoderStats & { shareAudioSent: number; shareAudioDropped: number; shareAudioDb: number }
  viewers: Record<SessionId, ViewerDebug>
  shareSpeakers: Record<SessionId, SpeakerStatsSnapshot>
}

export interface ShareEngineDeps {
  net: NetSession
  /** Share audio is end-to-end encrypted on stream 32 (docs/e2ee.md). */
  e2ee: Pick<E2ee, 'seal' | 'open'>
  emit: <K extends keyof EngineEvents>(k: K, e: EngineEvents[K]) => void
  side: (m: ShareSide) => void
  /** Own session (0 when not connected). */
  self: () => SessionId
  deafened: () => boolean
  now?: () => number
}

const NO_CONFIG: ScreenShareConfig = {
  enabled: false,
  maxWidth: 0,
  maxHeight: 0,
  maxFps: 0,
  maxBitrate: 0,
  maxFrameBytes: 0,
  maxAudioBitrate: 0,
  maxSharesPerChannel: 0,
  transcode: false,
}

interface Capture extends ShareCapture {
  reader: ReadableStreamDefaultReader<VideoFrame> | null
  /** The capture is still delivering (its stream has not ended). */
  alive: boolean
  audioOn: boolean
  audioDb: number
  mode: ShareMode
  /** A clone of the newest captured frame: the first frame of the next encoder. */
  last: VideoFrame | null
}

function err(code: CommandError['code'], message: string): { ok: false; error: CommandError } {
  return { ok: false, error: { code, message } }
}

export class ShareEngine {
  private cfg: ScreenShareConfig = NO_CONFIG
  private local: LocalShareState = { phase: 'idle' }
  private capture: Capture | null = null
  private encoder: ShareEncoder | null = null
  private audioEnc: VoiceEncoder | null = null
  private rate: RateState | undefined
  /** Bumped on every start/stop; async steps of an older one give up. */
  private gen = 0
  /** Users' live shares (from the snapshot and deltas). */
  private readonly shares = new Map<SessionId, ScreenShareInfo>()
  private readonly viewers: ShareManager
  private readonly speakers: SpeakerManager
  private lastPong: { recv: number; lost: number } | null = null
  /** Canvases attached before their watch() registered the viewer. */
  private readonly canvases = new Map<SessionId, OffscreenCanvas>()

  constructor(private readonly d: ShareEngineDeps) {
    const now = d.now ?? (() => performance.now())
    this.viewers = new ShareManager({
      limits: () => this.cfg,
      now,
      onError: (s, e) => console.warn(`engine: share ${s}:`, e.message),
    })
    this.speakers = new SpeakerManager({
      needSpeaker: (session) => d.side({ t: 'shareSpeaker', session, on: true }),
      releaseSpeaker: (session) => d.side({ t: 'shareSpeaker', session, on: false }),
      onError: (session, e) => console.warn(`engine: share audio ${session}:`, e.message),
      // Stereo shares decode to stereo; the share playback nodes are always stereo.
      channels: (session) => (this.shares.get(session)?.audioChannels === 2 ? 2 : 1),
      now,
    })
  }

  // ─── session events (from core) ─────────────────────────────────────────

  onSync(config: ScreenShareConfig, users: { session: SessionId; screenShare: ScreenShareInfo | null }[]): void {
    this.cfg = config
    this.lastPong = null
    // Subscriptions do not survive the session (and session ids change).
    for (const s of this.viewers.sessions()) this.dropViewer(s)
    this.canvases.clear()
    this.shares.clear()
    for (const u of users) if (u.screenShare) this.shares.set(u.session, u.screenShare)
    // A live capture shares again on the new session.
    if (this.capture?.alive) void this.begin(this.capture)
    else if (this.capture) this.stop()
  }

  onConfig(config: ScreenShareConfig): void {
    this.cfg = config
  }

  /**
   * The session is gone: nothing is being sent now. Reconnecting, a live
   * capture waits ('starting') to share again; for good (idle), it ends.
   */
  onDisconnected(final: boolean): void {
    for (const s of this.viewers.sessions()) this.dropViewer(s)
    this.canvases.clear()
    this.shares.clear()
    if (!this.capture) return
    if (final) {
      this.stop(false)
      return
    }
    this.gen++ // a ScreenShareStart in flight belongs to the old session
    this.closeEncoders()
    if (this.local.phase !== 'starting') this.setLocal({ phase: 'starting' })
  }

  onUserShare(session: SessionId, info: ScreenShareInfo | null): void {
    if (session === this.d.self() && session !== 0) {
      // The server ended your share (channel move, permission, admin mute,
      // strikes): stop the capture. Ignored while a restart is under way.
      const l = this.local
      if (!info && l.phase === 'live' && this.capture) {
        this.stop(false, 'Your screen share was ended by the server.')
      }
      return
    }
    if (info) this.shares.set(session, info)
    else this.shares.delete(session)
    if (!this.viewers.has(session)) return
    if (info) {
      this.viewers.update(session, info)
      // A restarted share may declare other audio channels: decode afresh.
      const ch = this.speakers.channels(session)
      if (ch !== null && ch !== (info.audioChannels === 2 ? 2 : 1)) this.speakers.remove(session)
    } else {
      this.dropViewer(session)
    }
  }

  onUserRemoved(session: SessionId): void {
    this.shares.delete(session)
    this.dropViewer(session)
  }

  /** You moved: the server ended your watches (and your own share). */
  onOwnChannel(): void {
    for (const s of this.viewers.sessions()) this.dropViewer(s)
  }

  onKeyframeRequest(shareId: number, layer: number): void {
    if (this.encoder && this.encoder.shareId === shareId) this.encoder.requestKeyframe(layer)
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

  onShareAudio(a: ShareAudioFrame): void {
    if (this.d.deafened() || !this.viewers.has(a.sender)) return
    void this.d.e2ee.open({ type: DGRAM_TYPE_SHARE_AUDIO, context: -1, sender: a.sender, seq: a.seq, terminator: a.terminator, body: a.body }).then((o) => {
      if (!o || this.d.deafened() || !this.viewers.has(a.sender)) return
      this.speakers.receive(a.sender, { seq: a.seq, payload: o.opus, terminator: a.terminator })
    })
  }

  /** Deafened: drop buffered share audio. */
  silence(): void {
    this.speakers.resetAll()
  }

  // ─── sending ────────────────────────────────────────────────────────────

  async start(c: ShareCapture): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.capture) this.stop(false)
    const fail = (error: string) => {
      this.stop(true, error)
      return { ok: false as const, error }
    }
    if (this.d.self() === 0) return fail('Not connected.')
    if (!this.cfg.enabled) return fail('Screen sharing is turned off on this server.')
    const cap: Capture = { ...c, reader: null, alive: true, audioOn: c.audio && !!c.audioPort, audioDb: -100, mode: c.mode ?? DEFAULT_SHARE_MODE, last: null }
    this.capture = cap
    this.rate = undefined
    if (c.video) {
      cap.reader = c.video.getReader()
      void this.pump(cap, cap.reader)
    }
    if (c.audioPort) this.listenAudio(cap, c.audioPort)
    // Settles when this capture goes live or ends, even if a reconnect in
    // between makes begin() start over.
    const settled = new Promise<{ ok: true } | { ok: false; error: string }>((resolve) => {
      this.waiter = { cap, resolve }
    })
    void this.begin(cap)
    return settled
  }

  private waiter: { cap: Capture; resolve: (r: { ok: true } | { ok: false; error: string }) => void } | null = null

  /** The fallback capture path: one frame from the main thread. */
  pushFrame(frame: VideoFrame, gen: number): void {
    const cap = this.capture
    if (!cap || cap.gen !== gen) {
      frame.close()
      return
    }
    this.feed(cap, frame)
  }

  /** A captured frame: keep a clone as the newest, hand it to the encoder (or close it). */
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

  /**
   * Switch the live share to another mode: share again with the mode's
   * frame rate (fps: what the capture reports after the main thread changed
   * its constraints; 0 keeps the last). Resolves once live again.
   */
  async setMode(mode: ShareMode, fps = 0): Promise<{ ok: true } | { ok: false; error: string }> {
    const cap = this.capture
    if (!cap || !cap.alive || this.local.phase === 'idle') return { ok: false, error: 'You are not sharing your screen.' }
    if (fps > 0) cap.fps = fps
    if (cap.mode === mode && this.local.phase === 'live' && this.local.mode === mode) return { ok: true }
    cap.mode = mode
    // The other mode starts from its own ceiling, not this one's adaptation.
    this.rate = undefined
    // While reconnecting, the share comes back in the new mode by itself.
    if (this.d.self() === 0) return { ok: true }
    const why = await this.begin(cap)
    if (why === null || why === 'superseded') return { ok: true }
    return { ok: false, error: why }
  }

  /**
   * ScreenShareStart for the capture (again after a reconnect or a
   * resolution step) and a new encoder. Resolves null when live, else why not.
   */
  private async begin(cap: Capture): Promise<string | null> {
    const gen = ++this.gen
    this.closeEncoders()
    this.setLocal({ phase: 'starting' })
    const cfg = this.cfg
    const scale = SCALE_STEPS[this.rate?.scale ?? 0] ?? 1
    const dims = fitDims(cap.width, cap.height, cfg.maxWidth, cfg.maxHeight, scale)
    const mode = cap.mode
    const maxFps = modeFramerate(mode, cfg.maxFps, cap.fps)
    // Both modes may use the server's whole budget: at a sixth of the frames,
    // high quality spends about six times the bits on each.
    const maxBitrate = cfg.maxBitrate || DEFAULT_SHARE_BITRATE
    const layers = simulcastPlan(dims.width, dims.height, maxBitrate)
    const vc = { ...dims, bitrate: layers[0]!.bitrate, framerate: maxFps, contentHint: modeContentHint(mode) }
    if (!(await videoEncoderSupported(vc))) {
      if (gen !== this.gen) return 'superseded'
      this.stop(false, 'This browser cannot encode VP9 at that size.')
      return 'unsupported'
    }
    // Temporal layers where the browser can encode them; otherwise none (declared 1).
    const temporalLayers = await supportedTemporalLayers({ ...vc, temporalLayers: modeTemporalLayers(mode) })
    if (gen !== this.gen) return 'superseded'
    const audioChannels = cap.audioPort ? cap.audioChannels : 0
    const cmd = {
      type: 'screenShareStart',
      codec: VP9_CODEC,
      width: dims.width,
      height: dims.height,
      framerate: maxFps,
      hasAudio: cap.audioOn && audioChannels > 0,
      audioChannels,
      layers,
      temporalLayers,
    } as const
    const r = commandResult(cmd, await this.d.net.request(toClientMessage(cmd)))
    if (gen !== this.gen) return 'superseded'
    if (!r.ok) {
      // A request lost with the session is retried by the next sync.
      if (r.error.code === 'disconnected') return 'superseded'
      this.stop(false, r.error.message)
      return r.error.message
    }
    const shareId = r.value.shareId
    this.encoder = new ShareEncoder({
      shareId,
      width: dims.width,
      height: dims.height,
      maxFps,
      maxBitrate,
      layers,
      temporalLayers,
      mode,
      pacing: mode === 'fast' ? 'clock' : 'gate',
      // The server's per-share cap, mirrored so it never has to reset a GOP.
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
        const next = fitDims(w, h, cfg.maxWidth, cfg.maxHeight, scale)
        cap.width = w
        cap.height = h
        if (next.width !== dims.width || next.height !== dims.height) void this.begin(cap)
      },
      onError: (e) => console.warn('engine: share encoder', e.message),
      ...(this.d.now ? { now: this.d.now } : {}),
    })
    if (audioChannels > 0) this.audioEnc = this.newAudioEncoder(audioChannels)
    // The picture so far: a still screen delivers no new frame for a while.
    if (cap.last) {
      try {
        this.encoder.offer(cap.last.clone())
      } catch {
        /* closed meanwhile */
      }
    }
    this.setLocal({
      phase: 'live',
      shareId,
      width: dims.width,
      height: dims.height,
      framerate: maxFps,
      mode,
      hasAudio: cmd.hasAudio,
      audioCaptured: audioChannels > 0,
    })
    return null
  }


  private newAudioEncoder(channels: number): VoiceEncoder | null {
    if (typeof AudioEncoder === 'undefined') return null
    const max = this.cfg.maxAudioBitrate
    return new VoiceEncoder({
      channels: channels === 2 ? 2 : 1,
      application: 'audio',
      bitrate: SHARE_AUDIO_BITRATE,
      ...(max > 0 ? { maxBandwidth: max } : {}),
      onPacket: (p) => {
        const frame = { type: DGRAM_TYPE_SHARE_AUDIO, seq: p.seq, terminator: p.terminator, opus: p.payload as Uint8Array<ArrayBuffer> }
        void this.d.e2ee.seal(STREAM_SHARE_AUDIO, frame).then((s) => {
          if (s) this.d.net.sendShareAudio({ seq: p.seq, terminator: p.terminator, body: s.body })
        })
      },
      onError: (e) => console.warn('engine: share audio encoder', e.message),
    })
  }

  private async pump(cap: Capture, reader: ReadableStreamDefaultReader<VideoFrame>): Promise<void> {
    try {
      for (;;) {
        const r = await reader.read()
        if (r.done) break
        if (this.capture === cap) this.feed(cap, r.value)
        else r.value.close()
      }
    } catch {
      /* the track ended or the stream was cancelled */
    }
    cap.alive = false
    if (this.capture === cap) this.stop()
  }

  private listenAudio(cap: Capture, port: MessagePort): void {
    port.onmessage = (ev: MessageEvent<CaptureOut>) => {
      const m = ev.data
      if (!m || m.t !== 'frame' || this.capture !== cap) return
      cap.audioDb = m.db
      if (!cap.audioOn) return
      try {
        this.audioEnc?.encode(m.pcm)
      } catch (e) {
        console.warn('engine: share audio encode failed', e)
      }
    }
    port.start?.()
    port.postMessage({ t: 'start' } satisfies CaptureIn)
  }

  async setAudio(on: boolean): Promise<CommandResult<ScreenShareUpdateCommand>> {
    const cap = this.capture
    const l = this.local
    if (!cap || l.phase !== 'live') return err('not-found', 'You are not sharing your screen.')
    if (!cap.audioPort || cap.audioChannels === 0) {
      return err('invalid-argument', 'This share was started without audio; share again to include it.')
    }
    const cmd = { type: 'screenShareUpdate', hasAudio: on } as const
    const r = commandResult(cmd, await this.d.net.request(toClientMessage(cmd)))
    if (!r.ok || this.capture !== cap) return r
    cap.audioOn = on
    if (!on) this.audioEnc?.end()
    const cur = this.local
    if (cur.phase === 'live') this.setLocal({ ...cur, hasAudio: on })
    return r
  }

  /** End your share. tell: also send ScreenShareStop (false when a new start replaces it). */
  stop(tell = true, error?: string): void {
    const cap = this.capture
    this.gen++
    const wasSharing = cap !== null
    this.closeEncoders()
    this.rate = undefined
    if (cap) {
      this.capture = null
      cap.alive = false
      cap.last?.close()
      cap.last = null
      cap.reader?.cancel().catch(() => undefined)
      if (cap.audioPort) {
        cap.audioPort.onmessage = null
        cap.audioPort.postMessage({ t: 'dispose' } satisfies CaptureIn)
        cap.audioPort.close()
      }
      this.d.side({ t: 'shareEnded', gen: cap.gen })
    }
    if (wasSharing && tell && this.d.self() !== 0) void this.d.net.request(toClientMessage({ type: 'screenShareStop' }))
    if (error !== undefined) this.setLocal({ phase: 'idle', error })
    else if (this.local.phase !== 'idle') this.setLocal({ phase: 'idle' })
  }

  private closeEncoders(): void {
    this.encoder?.close()
    this.encoder = null
    this.audioEnc?.close()
    this.audioEnc = null
  }

  private setLocal(s: LocalShareState): void {
    this.local = s
    this.d.emit('localShare', s)
    const w = this.waiter
    if (w && (s.phase === 'live' || s.phase === 'idle')) {
      this.waiter = null
      w.resolve(s.phase === 'live' ? { ok: true } : { ok: false, error: s.error ?? 'The share ended.' })
    }
  }

  localState(): LocalShareState {
    return this.local
  }

  // ─── watching ───────────────────────────────────────────────────────────

  async watch(session: SessionId): Promise<CommandResult<ScreenShareWatchCommand>> {
    if (this.d.self() === 0) return err('disconnected', 'Not connected.')
    if (session === this.d.self()) return err('invalid-argument', 'That is your own screen.')
    const info = this.shares.get(session)
    if (!info) return err('not-found', 'That user is not sharing their screen.')
    if (!this.viewers.watch(session, info)) return err('conflict', 'You are already watching as many screens as this browser can show.')
    const c = this.canvases.get(session)
    if (c) {
      this.canvases.delete(session)
      this.viewers.attachCanvas(session, c)
    }
    const cmd = { type: 'screenShareWatch', session, watch: true } as const
    const r = commandResult(cmd, await this.d.net.request(toClientMessage(cmd)))
    if (!r.ok) this.dropViewer(session)
    return r
  }

  unwatch(session: SessionId): void {
    this.canvases.delete(session)
    if (!this.viewers.has(session)) return
    this.dropViewer(session)
    if (this.d.self() !== 0) void this.d.net.request(toClientMessage({ type: 'screenShareWatch', session, watch: false }))
  }

  private dropViewer(session: SessionId): void {
    this.viewers.unwatch(session)
    this.speakers.remove(session)
  }

  /** Before or after watch(): a canvas that comes first waits for the viewer. */
  attachCanvas(session: SessionId, canvas: OffscreenCanvas): void {
    if (!this.viewers.attachCanvas(session, canvas)) this.canvases.set(session, canvas)
  }

  attachSpeakerPort(session: SessionId, port: MessagePort): void {
    if (!this.speakers.has(session)) {
      // Released meanwhile: end the node's processor.
      port.postMessage({ t: 'dispose' })
      port.close()
      return
    }
    this.speakers.attachPort(session, port)
  }

  // ─── stats / debug ──────────────────────────────────────────────────────

  /** Once a second (core's stats timer). */
  tick(): void {
    const enc = this.encoder
    const watching = this.viewers.sessions().length > 0
    if (!enc && !watching) return
    const ev: EngineEvents['shareStats'] = { incoming: this.viewers.stats() }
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
    this.d.emit('shareStats', ev)
    const l = this.d.net.linkStats()
    const dbg: ShareDebugInfo = { viewers: this.viewers.debug(), shareSpeakers: this.speakers.stats() }
    if (es) dbg.outgoing = { ...es, shareAudioSent: l.shareAudioSent, shareAudioDropped: l.shareAudioDropped, shareAudioDb: this.capture?.audioDb ?? -100 }
    this.d.side({ t: 'shareDebug', d: dbg })
  }

  inject(session: SessionId, data: Uint8Array, opts: { key?: boolean; live?: boolean }): { rejected: boolean; reachedDecode: boolean } | null {
    const before = this.viewers.debug()[session]?.injectedDecoded ?? 0
    const r = this.viewers.inject(session, data, opts)
    if (!r) return null
    return { rejected: r.rejected, reachedDecode: (this.viewers.debug()[session]?.injectedDecoded ?? 0) > before }
  }

  samplePixels(session: SessionId, points: [number, number][]): number[][] | null {
    return this.viewers.samplePixels(session, points)
  }

  dispose(): void {
    this.stop(false)
    this.viewers.dispose()
    this.speakers.dispose()
  }
}
