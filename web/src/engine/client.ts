// The real Engine, main-thread half. The heavy lifting (WebTransport, Opus,
// jitter buffers, talking detection, stats) runs in engine.worker.ts; this
// file is a typed postMessage proxy to it plus everything that has to stay on
// the main thread:
//
//   - the AudioGraph (AudioContext + worklet nodes), created inside connect(),
//     which the UI calls from the Join click (a user gesture);
//   - the microphone (getUserMedia) and the output device;
//   - wiring worklet MessagePorts to the worker (capture, and one playback
//     node per speaker on needSpeaker);
//   - local volume/mute on the speaker gain, priority-speaker ducking and
//     positional panning;
//   - online / visibilitychange -> wake() (reconnect at once);
//   - the camera: getUserMedia (the chosen device, constrained to the
//     quality preset), its frames handed to the worker like the screen's,
//     the local stream kept for the self preview, released on every end
//     (the engine's 'cameraEnded', the track ending, page hide, dispose);
//   - screen capture: getDisplayMedia, the video track's frames handed to
//     the worker (a transferred MediaStreamTrackProcessor readable, or
//     VideoFrames from a hidden <video> without it), the share audio track
//     into its own capture worklet, viewers' canvases transferred as
//     OffscreenCanvas, and one playback node per watched share's audio
//     (gain = setShareVolume).
//
// `?engine=main` runs the worker module on the main thread instead (debug).
//
// UI code reaches this through engineFactory.ts: createEngine() (also the
// default export).

import { installPublicApi } from '../api/public'
import { applyMicrophoneOptions, closeMicrophone, microphoneOptions, openMicrophone } from '../audio/devices'
import { AudioGraph, shareKey } from '../audio/graph'
import { probeShare, type ShareProbeEnv } from '../compat/probe'
import type { DebugCamera, DebugShare } from '../contracts/api'
import type { CameraConfig, ScreenShareConfig } from '../contracts/domain'
import { captureConstraints } from '../video/cameraPlan'
import type { ClientCommand, CommandResult, ScreenShareUpdateCommand, ScreenShareWatchCommand } from '../contracts/commands'
import type { SessionId, Vec3 } from '../contracts/domain'
import type {
  BlobKind,
  BlobProgress,
  BlobTransferOptions,
  CaptureConfig,
  ConnectionStatus,
  ConnectOptions,
  TransportPath,
  DeviceSettings,
  Engine,
  EngineEvents,
  GateConfig,
  IdentityInfo,
  LocalUserSettings,
  PlayoutSettings,
  PositionUpdate,
  TransmitState,
  LocalShareState,
  MicStatus,
  ShareCanvas,
  ShareMode,
  ShareStartOptions,
  ShareSupport,
  ShareVolume,
  CameraPreviewStream,
  CameraQuality,
  CameraStartOptions,
  CameraSupport,
  CameraWatchEntry,
  LocalCameraState,
} from '../contracts/engine'
import { abortError } from '../net/blobs'
import { Emitter } from '../net/emitter'
import { micProblem } from '../audio/micModel'
import { installDebugHook } from './debug'
import type { Endpoint, FromWorker, ReplyValues, RpcError, ToWorker } from './rpc'
import type { ShareCapture, ShareDebugInfo, ShareSide } from './share'
import type { CameraCapture, CameraDebugInfo, CameraSide } from './camera'

/** A screen capture this thread holds while it is shared. */
interface LocalCapture {
  gen: number
  stream: MediaStream
  video: MediaStreamTrack
  audio: MediaStreamTrack | null
  stopFallback: (() => void) | null
}

type DisplaySource = (o: ShareStartOptions) => Promise<MediaStream>

/** The camera this thread holds while it is on. */
interface LocalCamera {
  gen: number
  stream: MediaStream
  track: MediaStreamTrack
  stopFallback: (() => void) | null
}

export interface CreateEngineOptions {
  /** 'worker' (default) or 'main' (also selected by ?engine=main). */
  mode?: 'worker' | 'main'
  /** Install window.__mumbleNeo (default true). */
  debugHook?: boolean
  /** Install window.mumbleNeo (default true). */
  publicApi?: boolean
  /**
   * Extra origins for the window.mumbleNeo postMessage bridge, read on every
   * message (the app passes the `pluginOrigins` setting). Default: none.
   */
  allowedOrigins?: () => string[]
  /** Reported as window.__mumbleNeo.version. */
  version?: string
}

/** The real engine adds a few main-thread extras on top of the contract. */
export interface ClientEngine extends Engine {
  /** The audio graph, once connect() created it (tests, audio taps). */
  readonly audio: AudioGraph | null
}

/** @internal Exported for tests; the app goes through createEngine(). */
export class RpcEngine implements ClientEngine {
  private readonly events = new Emitter<EngineEvents>()
  private current: ConnectionStatus = { phase: 'idle' }
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: RpcError) => void }>()
  /** Progress listeners of blob transfers in flight, by request id. */
  private readonly progress = new Map<number, (p: BlobProgress) => void>()
  private micState: MicStatus = { state: 'off' }
  /** navigator.permissions' microphone status, watched once (null: not available). */
  private micPermission: PermissionStatus | null = null
  private micPermissionWatched = false
  private graph: AudioGraph | null = null
  private mic: MediaStream | null = null
  private micGen = 0
  private devices: DeviceSettings = { inputDeviceId: '', outputDeviceId: '', autoGain: true }
  private capture: Pick<CaptureConfig, 'auto' | 'denoise'> = { auto: false, denoise: 'off' }
  /** Until the worker says one failed to load, assume each noise remover runs. */
  private readonly denoisers = { rnnoise: true, deepfilter: true }
  /** The browser processing the open mic was opened or last re-applied with. */
  private micOptions = ''
  private readonly speakerGen = new Map<SessionId, number>()
  private readonly local = new Map<SessionId, LocalUserSettings>()
  private readonly users = new Map<SessionId, { name: string; priority: boolean }>()
  private readonly talking = new Set<SessionId>()
  private suggestPositional = false
  /** The user's positional-audio setting; null follows the server's suggestion. */
  private userPositional: boolean | null = null
  private ownPosition = false
  private orientation: { forward: Vec3; up: Vec3 } = { forward: { x: 0, y: 0, z: 1 }, up: { x: 0, y: 1, z: 0 } }
  private disposed = false
  /** connect() was called and the worker has not reported a non-idle phase yet. */
  private starting = false
  private readonly cleanups: (() => void)[] = []
  // ---- screen sharing ----
  private shareCapture: LocalCapture | null = null
  private shareGen = 0
  private shareSupportP: Promise<ShareSupport> | null = null
  private shareCfg: ScreenShareConfig | null = null
  private localShare: LocalShareState = { phase: 'idle' }
  private readonly shareVol = new Map<SessionId, ShareVolume>()
  private readonly shareSpeakerGen = new Map<SessionId, number>()
  private shareDebug: ShareDebugInfo | null = null
  /** Debug hook: replaces getDisplayMedia. */
  private displaySource: DisplaySource | null = null
  // ---- camera ----
  private cam: LocalCamera | null = null
  private camGen = 0
  private camSupportP: Promise<CameraSupport> | null = null
  private camCfg: CameraConfig | null = null
  private localCam: LocalCameraState = { phase: 'idle' }
  private camQuality: CameraQuality = 'auto'
  private camDebug: CameraDebugInfo | null = null

  constructor(
    private readonly ep: Endpoint,
    private readonly terminate: () => void,
  ) {
    ep.addEventListener('message', (ev: MessageEvent<FromWorker>) => this.onMessage(ev.data))
    if (typeof window !== 'undefined') {
      const wake = () => this.post({ t: 'wake' })
      const visible = () => {
        if (document.visibilityState === 'visible') wake()
      }
      // Leaving the page (or it being frozen) turns the camera off: the light never stays on behind it.
      const hide = () => {
        if (this.cam) this.stopCamera()
      }
      window.addEventListener('online', wake)
      window.addEventListener('pagehide', hide)
      document.addEventListener('visibilitychange', visible)
      this.cleanups.push(() => {
        window.removeEventListener('online', wake)
        window.removeEventListener('pagehide', hide)
        document.removeEventListener('visibilitychange', visible)
      })
    }
  }

  get audio(): AudioGraph | null {
    return this.graph
  }

  // ─── RPC ────────────────────────────────────────────────────────────────

  private post(m: ToWorker, transfer: Transferable[] = []): void {
    if (this.disposed) return
    this.ep.postMessage(m, transfer)
  }

  private call<K extends keyof ReplyValues>(build: (id: number) => ToWorker, transfer: Transferable[] = []): Promise<ReplyValues[K]> {
    if (this.disposed) return Promise.reject({ code: 'disconnected', message: 'The engine was disposed.' } satisfies RpcError)
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      this.post(build(id), transfer)
    })
  }

  /** call() for a blob transfer: progress replies go to o.onProgress, o.signal cancels it (AbortError). */
  private transfer<K extends 'fetchBlob' | 'putBlob'>(build: (id: number, progress: boolean) => ToWorker, transfer: Transferable[], o: BlobTransferOptions): Promise<ReplyValues[K]> {
    if (o.signal?.aborted) return Promise.reject(abortError())
    let reqId = 0
    const p = this.call<K>((id) => {
      reqId = id
      if (o.onProgress) this.progress.set(id, o.onProgress)
      return build(id, !!o.onProgress)
    }, transfer)
    const signal = o.signal
    if (!signal) return p.finally(() => this.progress.delete(reqId))
    return new Promise<ReplyValues[K]>((resolve, reject) => {
      const onAbort = () => {
        this.progress.delete(reqId)
        if (this.pending.delete(reqId)) this.post({ t: 'cancelBlob', id: reqId })
        reject(abortError())
      }
      signal.addEventListener('abort', onAbort, { once: true })
      p.then(resolve, reject).finally(() => {
        signal.removeEventListener('abort', onAbort)
        this.progress.delete(reqId)
      })
    })
  }

  private onMessage(m: FromWorker): void {
    if (m.t === 'progress') {
      this.progress.get(m.id)?.(m.p)
      return
    }
    if (m.t === 'reply') {
      const p = this.pending.get(m.id)
      if (!p) return
      this.pending.delete(m.id)
      if (m.ok) p.resolve(m.value)
      else p.reject(m.error)
      return
    }
    if (m.t !== 'event') {
      this.onShareSide(m)
      return
    }
    this.observe(m)
    this.events.emit(m.k, m.e as never)
  }

  private onShareSide(m: ShareSide | CameraSide): void {
    switch (m.t) {
      case 'cameraEnded':
        if (this.cam?.gen === m.gen) this.endCamera()
        break
      case 'cameraDebug':
        this.camDebug = m.d
        break
      case 'shareSpeaker':
        if (m.on) void this.addShareSpeaker(m.session)
        else {
          this.shareSpeakerGen.set(m.session, (this.shareSpeakerGen.get(m.session) ?? 0) + 1)
          this.graph?.removeSpeaker(shareKey(m.session))
        }
        break
      case 'shareEnded':
        if (this.shareCapture?.gen === m.gen) this.endCapture()
        break
      case 'shareDebug':
        this.shareDebug = m.d
        break
    }
  }

  /** Main-thread side effects of engine events. */
  private observe(m: Extract<FromWorker, { t: 'event' }>): void {
    switch (m.k) {
      case 'status':
        this.current = m.e
        if (m.e.phase !== 'connected') {
          this.talking.clear()
          this.applyPriority()
        }
        // The session ended for good (kicked, refused, gave up): nothing will
        // send what the mic hears, so release it. A reconnect keeps it open.
        // An idle that was already in flight when connect() was called (a quick
        // disconnect + connect) belongs to the old session and is ignored.
        if (m.e.phase !== 'idle') this.starting = false
        else if (!this.starting) this.stopMic()
        break
      case 'localCamera':
        this.localCam = m.e
        break
      case 'event': {
        const ev = m.e
        if (ev.kind === 'sync') {
          this.users.clear()
          this.talking.clear()
          this.local.clear()
          for (const u of ev.users) this.users.set(u.session, { name: u.name, priority: u.prioritySpeaker })
          // Session ids are new: the UI sets share volumes again after each watch.
          this.shareVol.clear()
          this.shareCfg = ev.config.screenShare
          this.camCfg = ev.config.camera
          this.suggestPositional = ev.config.suggestPositional
          this.applyPositional()
          this.applyPriority()
        } else if (ev.kind === 'config') {
          this.shareCfg = ev.config.screenShare
          this.camCfg = ev.config.camera
          this.suggestPositional = ev.config.suggestPositional
          this.applyPositional()
        } else if (ev.kind === 'userState') {
          const cur = this.users.get(ev.user.session) ?? { name: '', priority: false }
          if (ev.user.name !== undefined) cur.name = ev.user.name
          if (ev.user.prioritySpeaker !== undefined) cur.priority = ev.user.prioritySpeaker
          this.users.set(ev.user.session, cur)
          if (ev.user.prioritySpeaker !== undefined) this.applyPriority()
        } else if (ev.kind === 'userRemoved') {
          this.users.delete(ev.session)
          this.talking.delete(ev.session)
          this.local.delete(ev.session)
          this.applyPriority()
        }
        break
      }
      case 'talking':
        if (m.e.on) this.talking.add(m.e.session)
        else this.talking.delete(m.e.session)
        if (this.users.get(m.e.session)?.priority) this.applyPriority()
        break
      case 'denoiser':
        this.denoisers[m.e.kind] = m.e.available
        this.reapplyMic()
        break
      case 'needSpeaker':
        void this.addSpeaker(m.e.session)
        break
      case 'releaseSpeaker':
        this.speakerGen.set(m.e.session, (this.speakerGen.get(m.e.session) ?? 0) + 1)
        this.graph?.removeSpeaker(m.e.session)
        break
      case 'localShare':
        this.localShare = m.e
        break
      case 'positions':
        if (this.graph && this.positional()) {
          for (const p of m.e) this.graph.setSpeakerPosition(p.session, p.x, p.y, p.z)
        }
        break
      default:
        break
    }
  }

  // ─── audio ──────────────────────────────────────────────────────────────

  private ensureAudio(): void {
    if (this.graph || typeof AudioContext === 'undefined') return
    try {
      const opts: ConstructorParameters<typeof AudioGraph>[0] = { positional: this.positional() }
      if (this.devices.outputDeviceId) opts.sinkId = this.devices.outputDeviceId
      this.graph = new AudioGraph(opts)
      this.graph.setOutputVolume(this.devices.outputVolume ?? 1)
    } catch (e) {
      console.warn('mumble-neo: no audio output', e)
      this.graph = null
    }
  }

  private async startMic(): Promise<void> {
    const graph = this.graph
    if (!graph) return
    const gen = ++this.micGen
    closeMicrophone(this.mic)
    this.mic = null
    // A retry after a failure keeps the problem, so the bar stays (busy) until it settles.
    this.setMic({ state: 'opening', ...(this.micState.problem ? { problem: this.micState.problem } : {}) })
    const o = this.micOptionsNow()
    let stream: MediaStream
    try {
      stream = await openMicrophone(o)
    } catch (e) {
      if (gen !== this.micGen || this.disposed) return
      console.warn('mumble-neo: no microphone (listen-only)', e)
      const message = e instanceof Error ? e.message : String(e)
      this.setMic({ state: 'failed', problem: micProblem(e), ...(message ? { message } : {}) })
      this.watchMicPermission()
      return
    }
    try {
      if (gen !== this.micGen || this.disposed) {
        closeMicrophone(stream)
        return
      }
      this.mic = stream
      this.micOptions = JSON.stringify(o)
      this.setMic({ state: 'open' })
      const port = await graph.startCapture(stream)
      if (gen !== this.micGen) return
      this.post({ t: 'capturePort', port }, [port])
    } catch (e) {
      console.warn('mumble-neo: no microphone capture (listen-only)', e)
    }
  }

  private setMic(m: MicStatus): void {
    const permission = this.micPermission?.state
    this.micState = { ...m, ...(permission === 'granted' || permission === 'denied' || permission === 'prompt' ? { permission } : {}) }
    this.events.emit('mic', this.micState)
  }

  micStatus(): MicStatus {
    return this.micState
  }

  /** Ask for the microphone again (Try again on the bar: a click, so the browser may prompt). */
  retryMic(): void {
    if (this.disposed) return
    this.ensureAudio()
    void this.graph?.resume().catch(() => undefined)
    void this.startMic()
  }

  /**
   * Where the browser has navigator.permissions: follow the microphone
   * permission, so the bar says the right thing and the mic opens by itself
   * once it is allowed (from the address bar or the site settings).
   */
  private watchMicPermission(): void {
    if (this.micPermissionWatched || typeof navigator === 'undefined' || !navigator.permissions?.query) return
    this.micPermissionWatched = true
    navigator.permissions
      .query({ name: 'microphone' as PermissionName })
      .then((st) => {
        if (this.disposed) return
        this.micPermission = st
        const changed = () => {
          if (this.disposed) return
          const failed = this.micState.state === 'failed'
          this.setMic(this.micState)
          if (st.state === 'granted' && failed && this.graph && !this.mic) void this.startMic()
        }
        st.addEventListener('change', changed)
        this.cleanups.push(() => st.removeEventListener('change', changed))
        changed()
      })
      .catch(() => {
        // Firefox before 131 and others: no 'microphone' permission to watch; Try again still works.
      })
  }

  private micOptionsNow() {
    // DeepFilterNet falls back to RNNoise in the engine; only automatic audio insists on RNNoise.
    const d = this.denoisers
    const engineDenoise = this.capture.denoise === 'deepfilter' && !this.capture.auto ? d.deepfilter || d.rnnoise : d.rnnoise
    return microphoneOptions(this.devices, this.capture, engineDenoise)
  }

  /** Re-apply the browser's processing to the open mic if it changed; reopen it if that fails. */
  private reapplyMic(): void {
    const mic = this.mic
    if (!mic) return
    const o = this.micOptionsNow()
    const key = JSON.stringify(o)
    if (key === this.micOptions) return
    this.micOptions = key
    applyMicrophoneOptions(mic, o).catch(() => {
      if (this.mic === mic) void this.startMic()
    })
  }

  private stopMic(): void {
    this.micGen++
    this.graph?.stopCapture()
    closeMicrophone(this.mic)
    this.mic = null
    if (this.micState.state !== 'off') this.setMic({ state: 'off' })
  }

  private async addSpeaker(session: SessionId): Promise<void> {
    const graph = this.graph
    if (!graph) return
    const gen = (this.speakerGen.get(session) ?? 0) + 1
    this.speakerGen.set(session, gen)
    try {
      const port = await graph.addSpeaker(session, this.users.get(session)?.name ?? '')
      if (!port) return // released while the worklet modules loaded
      if (this.speakerGen.get(session) !== gen || this.disposed) {
        graph.removeSpeaker(session)
        return
      }
      const v = this.local.get(session)
      if (v) graph.setLocal(session, v)
      this.post({ t: 'speakerPort', session, port }, [port])
      if (this.positional()) graph.setPositional(true)
      this.applyPriority()
    } catch (e) {
      console.warn(`mumble-neo: no playback node for ${session}`, e)
    }
  }

  private positional(): boolean {
    return this.userPositional ?? (this.suggestPositional || this.ownPosition)
  }

  private applyPositional(): void {
    this.graph?.setPositional(this.positional())
  }

  private applyPriority(): void {
    if (!this.graph) return
    const on = [...this.talking].filter((s) => this.users.get(s)?.priority)
    this.graph.setPriorityTalking(on)
  }

  // ─── Engine ─────────────────────────────────────────────────────────────

  connect(o: ConnectOptions): void {
    if (this.disposed) return
    const missing: string[] = []
    const g = globalThis as { WebTransport?: unknown; WebSocket?: unknown }
    // Either path will do: QUIC, or the WebSocket relay when the browser has no WebTransport.
    if (typeof g.WebTransport === 'undefined' && typeof g.WebSocket === 'undefined') missing.push('WebTransport or WebSocket')
    if (missing.length > 0) {
      this.current = { phase: 'unsupported', missing }
      this.post({ t: 'unsupported', missing })
      this.events.emit('status', this.current)
      return
    }
    // Inside the Join click: the AudioContext may start.
    this.ensureAudio()
    void this.graph?.resume().catch(() => undefined)
    // Joined without a gesture (the resume after a UI update reload): a
    // browser that held the AudioContext back starts it on the next click or key.
    if (typeof window !== 'undefined' && navigator.userActivation?.isActive === false) {
      const kick = () => {
        window.removeEventListener('pointerdown', kick, true)
        window.removeEventListener('keydown', kick, true)
        void this.graph?.resume().catch(() => undefined)
      }
      window.addEventListener('pointerdown', kick, true)
      window.addEventListener('keydown', kick, true)
    }
    if (!this.mic) void this.startMic()
    this.starting = true
    const forced = forcedTransport()
    const camera = o.camera ?? new URLSearchParams(location.search).get('camera') !== '0'
    this.post({ t: 'connect', o: { ...o, camera, address: o.address || location.host, ...(forced && !o.transport ? { transport: forced } : {}) } })
  }

  disconnect(): void {
    this.post({ t: 'disconnect' })
    this.stopMic()
  }

  retryNow(): void {
    this.post({ t: 'retryNow' })
  }

  async send<C extends ClientCommand>(cmd: C): Promise<CommandResult<C>> {
    try {
      return (await this.call<'send'>((id) => ({ t: 'send', id, cmd }))) as CommandResult<C>
    } catch (e) {
      const err = e as RpcError
      return { ok: false, error: { code: 'disconnected', message: err.message ?? String(e) } }
    }
  }

  setGate(cfg: GateConfig): void {
    this.post({ t: 'gate', cfg })
  }

  setCapture(cfg: CaptureConfig): void {
    this.capture = { auto: cfg.auto, denoise: cfg.denoise }
    this.post({ t: 'capture', cfg })
    this.reapplyMic()
  }

  setTransmit(t: TransmitState): void {
    this.post({ t: 'transmit', s: t })
  }

  setLocal(session: SessionId, v: LocalUserSettings): void {
    const cur = { ...this.local.get(session), ...v }
    this.local.set(session, cur)
    this.graph?.setLocal(session, v)
    this.post({ t: 'local', session, v })
  }

  setPosition(p: PositionUpdate | null): void {
    this.ownPosition = p !== null
    if (p && this.graph) this.graph.setListener(p.pos, this.orientation.forward, this.orientation.up)
    this.applyPositional()
    this.post({ t: 'position', p })
  }

  setOrientation(forward: Vec3, up: Vec3): void {
    this.orientation = { forward, up }
  }

  setDevices(d: DeviceSettings): void {
    const prev = this.devices
    this.devices = { ...d }
    const g = this.graph
    if (!g) return
    if (prev.outputDeviceId !== d.outputDeviceId) {
      g.setOutputDevice(d.outputDeviceId).catch((e: unknown) => console.warn('mumble-neo: output device', e))
    }
    if (prev.outputVolume !== d.outputVolume) g.setOutputVolume(d.outputVolume ?? 1)
    if (prev.inputDeviceId !== d.inputDeviceId) {
      // Also while it is still opening (this.mic is null then): that open
      // asked for the previous device, and startMic discards it.
      if (this.mic || this.micState.state === 'opening') void this.startMic()
    } else {
      this.reapplyMic()
    }
  }

  setPlayout(p: PlayoutSettings): void {
    this.post({ t: 'playout', p })
  }

  /** Force positional panning on or off; null follows the server's suggestion (and your own position). */
  setPositional(on: boolean | null): void {
    this.userPositional = on
    this.applyPositional()
  }

  /** What you hear, mixed, for a local recording; null before connect() made the audio graph. */
  recordOutput(): MediaStream | null {
    return this.graph?.outputStream() ?? null
  }

  stopRecordOutput(): void {
    this.graph?.closeOutputStream()
  }

  attachSpeakerPort(session: SessionId, port: MessagePort): void {
    this.post({ t: 'speakerPort', session, port }, [port])
  }

  attachCapturePort(port: MessagePort): void {
    this.post({ t: 'capturePort', port }, [port])
  }

  async fetchBlob(hash: Uint8Array, o: BlobTransferOptions = {}): Promise<Blob> {
    const h = new Uint8Array(hash)
    try {
      const d = await this.transfer<'fetchBlob'>((id, progress) => ({ t: 'fetchBlob', id, hash: h, ...(progress ? { progress } : {}) }), [], o)
      return new Blob([d.bytes as Uint8Array<ArrayBuffer>], { type: safeBlobType(d.mime) })
    } catch (e) {
      throw rpcToError(e)
    }
  }

  async putBlob(kind: BlobKind, bytes: Uint8Array, mime: string, targetId?: number, o: BlobTransferOptions = {}): Promise<Uint8Array> {
    const b = new Uint8Array(bytes)
    try {
      return await this.transfer<'putBlob'>(
        (id, progress) => ({ t: 'putBlob', id, kind, bytes: b, mime, ...(targetId !== undefined ? { targetId } : {}), ...(progress ? { progress } : {}) }),
        [b.buffer],
        o,
      )
    } catch (e) {
      throw rpcToError(e)
    }
  }

  // ─── screen sharing ─────────────────────────────────────────────────────

  shareSupport(): Promise<ShareSupport> {
    this.shareSupportP ??= probeShare(shareProbeEnv(this.displaySource !== null))
    return this.shareSupportP
  }

  async startShare(o: ShareStartOptions): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.disposed) return { ok: false, error: 'The engine was disposed.' }
    if (this.current.phase !== 'connected') return { ok: false, error: 'Not connected.' }
    const support = await this.shareSupport()
    if (!support.encode) return { ok: false, error: support.reason ?? 'This browser cannot share its screen.' }
    this.endCapture()
    const gen = ++this.shareGen
    const idle = (error?: string) => {
      if (gen !== this.shareGen) return
      this.localShare = error ? { phase: 'idle', error } : { phase: 'idle' }
      this.events.emit('localShare', this.localShare)
    }
    this.localShare = { phase: 'starting' }
    this.events.emit('localShare', this.localShare)
    let stream: MediaStream
    try {
      stream = await this.openDisplay(o)
    } catch (e) {
      const name = (e as { name?: string })?.name
      if (name === 'NotAllowedError' || name === 'AbortError') {
        idle()
        return { ok: false, error: 'Screen sharing was cancelled.' }
      }
      const error = `Could not capture the screen: ${e instanceof Error ? e.message : String(e)}`
      idle(error)
      return { ok: false, error }
    }
    const video = stream.getVideoTracks()[0]
    if (gen !== this.shareGen || this.disposed || !video) {
      for (const t of stream.getTracks()) t.stop()
      if (!video) idle('The capture has no video.')
      return { ok: false, error: video ? 'Superseded by another share.' : 'The capture has no video.' }
    }
    const mode: ShareMode = o.mode ?? 'fast'
    setContentHint(video, mode)
    let audio = stream.getAudioTracks()[0] ?? null
    if (audio && !o.audio) {
      audio.stop()
      audio = null
    }
    const cap: LocalCapture = { gen, stream, video, audio, stopFallback: null }
    this.shareCapture = cap
    video.addEventListener('ended', () => {
      if (this.shareCapture === cap) this.stopShare()
    })
    const transfer: Transferable[] = []
    let audioPort: MessagePort | undefined
    let channels: 1 | 2 = 2
    if (audio && this.graph) {
      channels = (audio.getSettings().channelCount ?? 2) >= 2 ? 2 : 1
      try {
        audioPort = await this.graph.startShareCapture(new MediaStream([audio]), channels)
        transfer.push(audioPort)
      } catch (e) {
        console.warn('mumble-neo: no share audio', e)
      }
    }
    let readable: ReadableStream<VideoFrame> | null = null
    const Processor = (globalThis as { MediaStreamTrackProcessor?: new (o: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> } })
      .MediaStreamTrackProcessor
    if (Processor) {
      readable = new Processor({ track: video }).readable
      transfer.push(readable as unknown as Transferable)
    } else {
      cap.stopFallback = this.fallbackFrames(video, gen)
    }
    const st = video.getSettings()
    const c: ShareCapture = {
      video: readable,
      width: st.width ?? 0,
      height: st.height ?? 0,
      fps: st.frameRate ?? 0,
      audioChannels: audioPort ? channels : 0,
      audio: audioPort !== undefined,
      gen,
      mode,
      ...(audioPort ? { audioPort } : {}),
    }
    let r: { ok: true } | { ok: false; error: string }
    try {
      r = await this.call<'startShare'>((id) => ({ t: 'startShare', id, c }), transfer)
    } catch (e) {
      r = { ok: false, error: (e as RpcError).message ?? String(e) }
    }
    if (!r.ok && this.shareCapture === cap) this.endCapture()
    return r
  }

  /** getDisplayMedia with the options the plan asks for (or the debug hook's source). */
  private openDisplay(o: ShareStartOptions): Promise<MediaStream> {
    if (this.displaySource) return this.displaySource(o)
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined
    if (!md?.getDisplayMedia) return Promise.reject(new Error('This browser cannot capture the screen.'))
    const supported = (md.getSupportedConstraints?.() ?? {}) as Record<string, boolean | undefined>
    const audio: Record<string, unknown> = { suppressLocalAudioPlayback: false }
    // Do not capture this tab's own output (everyone's voices) along with the screen.
    if (supported.restrictOwnAudio) audio.restrictOwnAudio = true
    const opts = {
      video: { frameRate: captureFrameRate(o.mode ?? 'fast', this.shareCfg?.maxFps ?? 0) },
      audio: o.audio ? audio : false,
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
    }
    return md.getDisplayMedia(opts as DisplayMediaStreamOptions)
  }

  /** Without MediaStreamTrackProcessor: frames from a hidden <video> of the capture, one message each. */
  private fallbackFrames(track: MediaStreamTrack, gen: number, t: 'shareFrame' | 'cameraFrame' = 'shareFrame'): () => void {
    const v = document.createElement('video')
    v.muted = true
    v.playsInline = true
    v.style.cssText = 'position:fixed;left:-10px;top:-10px;width:1px;height:1px;opacity:0;pointer-events:none'
    v.srcObject = new MediaStream([track])
    document.body.appendChild(v)
    void v.play().catch(() => undefined)
    let stopped = false
    const onFrame = () => {
      if (stopped) return
      try {
        const frame = new VideoFrame(v, { timestamp: Math.round(performance.now() * 1000) })
        this.post({ t, frame, gen }, [frame as unknown as Transferable])
      } catch {
        // no frame yet
      }
      v.requestVideoFrameCallback(onFrame)
    }
    v.requestVideoFrameCallback(onFrame)
    return () => {
      stopped = true
      v.pause()
      v.srcObject = null
      v.remove()
    }
  }

  /** Release this thread's side of the capture (tracks, audio node, fallback). */
  private endCapture(): void {
    const cap = this.shareCapture
    if (!cap) return
    this.shareCapture = null
    cap.stopFallback?.()
    for (const t of cap.stream.getTracks()) t.stop()
    this.graph?.stopShareCapture()
  }

  stopShare(): void {
    this.shareGen++
    this.post({ t: 'stopShare' })
    this.endCapture()
  }

  async setShareMode(mode: ShareMode): Promise<{ ok: true } | { ok: false; error: string }> {
    const cap = this.shareCapture
    if (!cap) return { ok: false, error: 'You are not sharing your screen.' }
    // The capture follows the mode where the browser lets it (screen tracks
    // do; a canvas source may ignore it): the encoder enforces the rate anyway.
    setContentHint(cap.video, mode)
    try {
      await cap.video.applyConstraints({ frameRate: captureFrameRate(mode, this.shareCfg?.maxFps ?? 0) })
    } catch {
      // over-constrained or unsupported: keep the capture as it is
    }
    if (this.shareCapture !== cap) return { ok: false, error: 'The share ended.' }
    const fps = cap.video.getSettings?.().frameRate ?? 0
    try {
      return await this.call<'setShareMode'>((id) => ({ t: 'setShareMode', id, mode, fps }))
    } catch (e) {
      return { ok: false, error: (e as RpcError).message ?? String(e) }
    }
  }

  async setShareAudio(on: boolean): Promise<CommandResult<ScreenShareUpdateCommand>> {
    try {
      return await this.call<'setShareAudio'>((id) => ({ t: 'setShareAudio', id, on }))
    } catch (e) {
      return { ok: false, error: { code: 'disconnected', message: (e as RpcError).message ?? String(e) } }
    }
  }

  async watch(session: SessionId): Promise<CommandResult<ScreenShareWatchCommand>> {
    try {
      return await this.call<'watch'>((id) => ({ t: 'watch', id, session }))
    } catch (e) {
      return { ok: false, error: { code: 'disconnected', message: (e as RpcError).message ?? String(e) } }
    }
  }

  unwatch(session: SessionId): void {
    this.post({ t: 'unwatch', session })
  }

  attachShareCanvas(session: SessionId, canvas: ShareCanvas): void {
    let off: OffscreenCanvas
    try {
      off = canvas.transferControlToOffscreen()
    } catch (e) {
      console.warn('mumble-neo: cannot take over the share canvas', e)
      return
    }
    this.post({ t: 'shareCanvas', session, canvas: off }, [off])
  }

  setShareVolume(session: SessionId, v: ShareVolume): void {
    const cur = { ...this.shareVol.get(session), ...v }
    if (cur.volume !== undefined) cur.volume = Math.max(0, Math.min(2, cur.volume))
    this.shareVol.set(session, cur)
    this.graph?.setLocal(shareKey(session), cur)
  }

  private async addShareSpeaker(session: SessionId): Promise<void> {
    const graph = this.graph
    if (!graph) return
    const gen = (this.shareSpeakerGen.get(session) ?? 0) + 1
    this.shareSpeakerGen.set(session, gen)
    try {
      const port = await graph.addSpeaker(shareKey(session), this.users.get(session)?.name ?? '')
      if (!port) return
      if (this.shareSpeakerGen.get(session) !== gen || this.disposed) {
        graph.removeSpeaker(shareKey(session))
        return
      }
      const v = this.shareVol.get(session)
      if (v) graph.setLocal(shareKey(session), v)
      this.post({ t: 'shareSpeakerPort', session, port }, [port])
      this.applyPriority()
    } catch (e) {
      console.warn(`mumble-neo: no share audio node for ${session}`, e)
    }
  }

  // ─── camera ─────────────────────────────────────────────────────────────

  cameraSupport(): Promise<CameraSupport> {
    this.camSupportP ??= probeCamera()
    return this.camSupportP
  }

  /** getUserMedia for the camera under a preset; device '' = default (an exact device that is gone falls back to the default). */
  private async openCamera(device: string, q: CameraQuality): Promise<MediaStream> {
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined
    if (!md?.getUserMedia) throw Object.assign(new Error('This browser cannot open a camera.'), { name: 'NotSupportedError' })
    const c = captureConstraints(q, this.camCfg ?? { maxWidth: 0, maxHeight: 0, maxFps: 0 })
    // No device chosen: the front camera where there is one (a phone; ideal,
    // so a webcam that reports no facing is still taken).
    const video = (dev: string): MediaTrackConstraints => ({
      ...(dev ? { deviceId: { exact: dev } } : { facingMode: { ideal: 'user' } }),
      width: { ideal: c.width },
      height: { ideal: c.height },
      frameRate: { ideal: c.frameRate, max: c.frameRate },
    })
    try {
      return await md.getUserMedia({ video: video(device), audio: false })
    } catch (e) {
      const name = (e as { name?: string })?.name
      if (device && (name === 'OverconstrainedError' || name === 'NotFoundError')) return md.getUserMedia({ video: video(''), audio: false })
      throw e
    }
  }

  async startCamera(o: CameraStartOptions): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.disposed) return { ok: false, error: 'The engine was disposed.' }
    if (this.current.phase !== 'connected') return { ok: false, error: 'Not connected.' }
    const support = await this.cameraSupport()
    if (!support.encode) return { ok: false, error: support.reason ?? 'This browser cannot send camera video.' }
    this.endCamera()
    const gen = ++this.camGen
    const q = o.quality ?? 'auto'
    this.camQuality = q
    this.setLocalCamera({ phase: 'starting' })
    const idle = (error?: string) => {
      if (gen === this.camGen) this.setLocalCamera(error ? { phase: 'idle', error } : { phase: 'idle' })
    }
    let stream: MediaStream
    try {
      stream = await this.openCamera(o.device ?? '', q)
    } catch (e) {
      const error = cameraError(e)
      idle(error)
      return { ok: false, error }
    }
    const track = stream.getVideoTracks()[0]
    if (gen !== this.camGen || this.disposed || !track) {
      for (const t of stream.getTracks()) t.stop()
      if (!track) idle('The camera gave no video.')
      return { ok: false, error: track ? 'Superseded.' : 'The camera gave no video.' }
    }
    const cam: LocalCamera = { gen, stream, track, stopFallback: null }
    this.cam = cam
    this.watchTrack(cam)
    const { c, transfer } = this.cameraCapture(cam, q)
    // The self preview can show from here on.
    this.events.emit('localCamera', this.localCam)
    let r: { ok: true } | { ok: false; error: string }
    try {
      r = await this.call<'startCamera'>((id) => ({ t: 'startCamera', id, c }), transfer)
    } catch (e) {
      r = { ok: false, error: (e as RpcError).message ?? String(e) }
    }
    if (!r.ok && this.cam === cam) this.endCamera()
    return r
  }

  /** The track ending (unplugged, revoked, taken by the system) ends the camera. */
  private watchTrack(cam: LocalCamera): void {
    cam.track.addEventListener('ended', () => {
      if (this.cam === cam) this.stopCamera('The camera was disconnected.')
    })
  }

  /** What the worker needs of a capture (the track's frames transferred, or the fallback path). */
  private cameraCapture(cam: LocalCamera, q: CameraQuality): { c: CameraCapture; transfer: Transferable[] } {
    const transfer: Transferable[] = []
    try {
      cam.track.contentHint = 'motion'
    } catch {
      /* not supported */
    }
    let readable: ReadableStream<VideoFrame> | null = null
    const Processor = (globalThis as { MediaStreamTrackProcessor?: new (o: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> } })
      .MediaStreamTrackProcessor
    if (Processor) {
      readable = new Processor({ track: cam.track }).readable
      transfer.push(readable as unknown as Transferable)
    } else {
      cam.stopFallback = this.fallbackFrames(cam.track, cam.gen, 'cameraFrame')
    }
    const st = cam.track.getSettings()
    return {
      c: { video: readable, width: st.width ?? 0, height: st.height ?? 0, fps: st.frameRate ?? 0, gen: cam.gen, quality: q, device: st.deviceId ?? '' },
      transfer,
    }
  }

  private setLocalCamera(s: LocalCameraState): void {
    this.localCam = s
    this.events.emit('localCamera', s)
  }

  /** Release this thread's side of the camera (tracks: the light goes off). */
  private endCamera(): void {
    const cam = this.cam
    if (!cam) return
    this.cam = null
    cam.stopFallback?.()
    for (const t of cam.stream.getTracks()) t.stop()
  }

  stopCamera(error?: string): void {
    this.camGen++
    this.post(error ? { t: 'stopCamera', error } : { t: 'stopCamera' })
    const had = this.cam !== null
    this.endCamera()
    if (had && this.localCam.phase !== 'idle') this.setLocalCamera(error ? { phase: 'idle', error } : { phase: 'idle' })
  }

  async setCameraQuality(q: CameraQuality): Promise<{ ok: true } | { ok: false; error: string }> {
    this.camQuality = q
    const cam = this.cam
    if (!cam) return { ok: true }
    const c = captureConstraints(q, this.camCfg ?? { maxWidth: 0, maxHeight: 0, maxFps: 0 })
    try {
      await cam.track.applyConstraints({ width: { ideal: c.width }, height: { ideal: c.height }, frameRate: { ideal: c.frameRate, max: c.frameRate } })
    } catch {
      // keep the capture as it is: the encoder scales it
    }
    if (this.cam !== cam) return { ok: false, error: 'The camera was turned off.' }
    const st = cam.track.getSettings()
    try {
      return await this.call<'cameraQuality'>((id) => ({ t: 'cameraQuality', id, q, capture: { width: st.width ?? 0, height: st.height ?? 0, fps: st.frameRate ?? 0 } }))
    } catch (e) {
      return { ok: false, error: (e as RpcError).message ?? String(e) }
    }
  }

  async setCameraDevice(device: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const old = this.cam
    if (!old) return { ok: true }
    if ((old.track.getSettings().deviceId ?? '') === device && device) return { ok: true }
    let stream: MediaStream
    try {
      // The old one first: many cameras open only once.
      old.stopFallback?.()
      for (const t of old.stream.getTracks()) t.stop()
      stream = await this.openCamera(device, this.camQuality)
    } catch (e) {
      const error = cameraError(e)
      if (this.cam === old) this.stopCamera(error)
      return { ok: false, error }
    }
    const track = stream.getVideoTracks()[0]
    if (this.cam !== old || !track) {
      for (const t of stream.getTracks()) t.stop()
      return { ok: false, error: 'The camera was turned off.' }
    }
    const cam: LocalCamera = { gen: ++this.camGen, stream, track, stopFallback: null }
    this.cam = cam
    this.watchTrack(cam)
    const { c, transfer } = this.cameraCapture(cam, this.camQuality)
    this.events.emit('localCamera', this.localCam)
    try {
      return await this.call<'cameraSource'>((id) => ({ t: 'cameraSource', id, c }), transfer)
    } catch (e) {
      return { ok: false, error: (e as RpcError).message ?? String(e) }
    }
  }

  cameraPreview(): CameraPreviewStream | null {
    return this.cam?.stream ?? null
  }

  setCameraWatch(entries: CameraWatchEntry[]): void {
    this.post({ t: 'cameraWatch', entries: entries.map((e) => ({ session: e.session, cap: { ...e.cap } })) })
  }

  attachCameraCanvas(session: SessionId, canvas: ShareCanvas): void {
    let off: OffscreenCanvas
    try {
      off = canvas.transferControlToOffscreen()
    } catch (e) {
      console.warn('mumble-neo: cannot take over the camera canvas', e)
      return
    }
    this.post({ t: 'cameraCanvas', session, canvas: off }, [off])
  }

  /** @internal The camera half of window.__mumbleNeo (engine/debug.ts). */
  cameraDebugSnapshot(): DebugCamera {
    const d = this.camDebug
    const out: DebugCamera = {
      local: this.localCam,
      preview: this.cam !== null,
      viewers: d?.viewers ?? {},
      subscriptions: d?.subscriptions ?? {},
      watchRequests: d?.watchRequests ?? 0,
      watchRefused: d?.watchRefused ?? 0,
      samplePixels: (session, points) => this.call<'cameraSample'>((id) => ({ t: 'cameraSample', id, session, points })),
    }
    if (d?.outgoing) {
      const o = d.outgoing
      out.outgoing = {
        fps: o.fps,
        bitrate: o.bitrate,
        width: o.width,
        height: o.height,
        keyframes: o.keyframes,
        framesEncoded: o.framesEncoded,
        dropped: o.dropped,
        targetBitrate: o.targetBitrate,
        targetFps: o.targetFps,
        temporalLayers: o.temporalLayers,
        step: o.step,
        steps: o.steps,
        quality: o.quality,
        layers: o.layers.map((l) => ({ ...l })),
      }
    }
    return out
  }

  /** @internal The screen sharing half of window.__mumbleNeo (engine/debug.ts). */
  shareDebugSnapshot(): DebugShare {
    const d = this.shareDebug
    const audio: DebugShare['audio'] = {}
    const sessions = new Set<SessionId>([...this.shareVol.keys(), ...Object.keys(d?.shareSpeakers ?? {}).map(Number)])
    for (const s of sessions) {
      const v = this.shareVol.get(s)
      audio[s] = {
        volume: v?.volume ?? 1,
        muted: v?.muted ?? false,
        gain: this.graph?.speakerGain(shareKey(s)) ?? null,
        levelDb: this.graph?.speakerLevelDb(shareKey(s)) ?? -100,
        framesDecoded: d?.shareSpeakers[s]?.framesDecoded ?? 0,
      }
    }
    const out: DebugShare = {
      local: this.localShare,
      incoming: {},
      viewers: d?.viewers ?? {},
      audio,
      setDisplaySource: (src, opts = {}) => this.setDisplaySource(src, opts),
      injectFrame: async (session, bytes, opts = {}) => {
        const b = new Uint8Array(bytes)
        return this.call<'shareInject'>((id) => ({ t: 'shareInject', id, session, bytes: b, ...opts }), [b.buffer])
      },
      samplePixels: (session, points) => this.call<'shareSample'>((id) => ({ t: 'shareSample', id, session, points })),
      shareAudioLevel: (session) => this.graph?.speakerLevelDb(shareKey(session)) ?? -100,
      watch: async (session) => {
        const r = await this.watch(session)
        return r.ok ? { ok: true } : { ok: false, code: r.error.code, message: r.error.message }
      },
    }
    if (d?.outgoing) {
      const o = d.outgoing
      out.outgoing = {
        session: this.current.phase === 'connected' ? this.current.session : 0,
        fps: o.fps,
        bitrate: o.bitrate,
        dropped: o.dropped,
        width: o.width,
        height: o.height,
        keyframes: o.keyframes,
        framesEncoded: o.framesEncoded,
        sourceWidth: o.sourceWidth,
        sourceHeight: o.sourceHeight,
        superseded: o.superseded,
        targetBitrate: o.targetBitrate,
        targetFps: o.targetFps,
        mode: o.mode,
        bytesPerFrame: o.bytesPerFrame,
        repeated: o.repeated,
        clockMissed: o.clockMissed,
        sendIntervalMs: o.sendIntervalMs,
        sendJitterMs: o.sendJitterMs,
        slotLateJitterMs: o.slotLateJitterMs,
        offGridMs: o.offGridMs,
        shareAudioSent: o.shareAudioSent,
        shareAudioDropped: o.shareAudioDropped,
        shareAudioDb: o.shareAudioDb,
        temporalLayers: o.temporalLayers,
        layers: o.layers.map((l) => ({ ...l })),
      }
    }
    return out
  }

  /** Debug hook: share a given stream or canvas instead of asking getDisplayMedia. */
  private setDisplaySource(
    src: MediaStream | HTMLCanvasElement | null,
    opts: { fps?: number; audio?: boolean; toneHz?: number },
  ): void {
    this.shareSupportP = null
    if (!src) {
      this.displaySource = null
      return
    }
    this.displaySource = async (o) => {
      const video =
        src instanceof MediaStream ? src.getVideoTracks().map((t) => t.clone()) : src.captureStream(opts.fps ?? 30).getVideoTracks()
      const tracks = [...video]
      if (o.audio && opts.audio) {
        if (src instanceof MediaStream && src.getAudioTracks().length > 0) tracks.push(...src.getAudioTracks().map((t) => t.clone()))
        else tracks.push(this.fakeShareAudio(opts.toneHz ?? 660))
      }
      return new MediaStream(tracks)
    }
  }

  /** A stereo tone track for the debug display source (left tone, right a fifth above). */
  private fakeShareAudio(hz: number): MediaStreamTrack {
    const ctx = this.graph?.ctx ?? new AudioContext()
    const dest = ctx.createMediaStreamDestination()
    dest.channelCount = 2
    const merger = ctx.createChannelMerger(2)
    for (const [i, f] of [hz, hz * 1.5].entries()) {
      const osc = ctx.createOscillator()
      osc.frequency.value = f
      const g = ctx.createGain()
      g.gain.value = 0.3
      osc.connect(g)
      g.connect(merger, 0, i)
      osc.start()
    }
    merger.connect(dest)
    return dest.stream.getAudioTracks()[0]!
  }

  async getIdentity(): Promise<IdentityInfo> {
    try {
      return await this.call<'identity'>((id) => ({ t: 'identity', id }))
    } catch (e) {
      throw rpcToError(e)
    }
  }

  on<K extends keyof EngineEvents>(k: K, f: (e: EngineEvents[K]) => void): () => void {
    return this.events.on(k, f)
  }

  status(): ConnectionStatus {
    return this.current
  }

  dispose(): void {
    if (this.disposed) return
    this.post({ t: 'dispose' })
    this.disposed = true
    for (const c of this.cleanups.splice(0)) c()
    for (const p of this.pending.values()) p.reject({ code: 'disconnected', message: 'The engine was disposed.' })
    this.pending.clear()
    this.stopMic()
    this.endCapture()
    this.endCamera()
    void this.graph?.close()
    this.graph = null
    this.terminate()
    this.events.clear()
  }

  /** @internal */
  addCleanup(f: () => void): void {
    this.cleanups.push(f)
  }
}

const SAFE_BLOB_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/**
 * The type a server-supplied blob gets. The MIME comes from whoever uploaded
 * the blob, and an object URL is same-origin: text/html or image/svg+xml
 * opened from one would run script as this app. Only raster images keep
 * their type; everything else becomes an opaque download.
 */
export function safeBlobType(mime: string): string {
  const m = mime.trim().toLowerCase()
  return SAFE_BLOB_TYPES.has(m) ? m : 'application/octet-stream'
}

/** A thrown error carrying the RPC code (e.g. BlobError codes). */
export class EngineRequestError extends Error {
  readonly code: string
  constructor(e: RpcError) {
    super(e.message)
    this.name = 'EngineRequestError'
    this.code = e.code
  }
}

function rpcToError(e: unknown): Error {
  if (e instanceof Error) return e
  const r = e as RpcError
  return new EngineRequestError({ code: r?.code ?? 'error', message: r?.message ?? String(e) })
}

/** Endpoint of a MessagePort that may be used before its listener is attached. */
function portEndpoint(port: MessagePort): Endpoint {
  return {
    postMessage: (m, transfer) => port.postMessage(m, transfer ?? []),
    addEventListener: (type, f) => {
      port.addEventListener(type, f)
      port.start()
    },
  }
}

/** The capture's frameRate constraint for a share mode: high quality needs 5, fast up to 30. */
function captureFrameRate(mode: ShareMode, serverMaxFps: number): ConstrainDouble {
  if (mode === 'quality') return { ideal: 5, max: 5 }
  return { ideal: Math.min(serverMaxFps || 30, 30) }
}

/** The track's contentHint for a share mode (read-only in some browsers). */
function setContentHint(track: MediaStreamTrack, mode: ShareMode): void {
  try {
    track.contentHint = mode === 'quality' ? 'detail' : 'motion'
  } catch {
    // read-only
  }
}

/** ?transport=quic|relay: dial only that path (debug and the e2e suites). */
function forcedTransport(): TransportPath | undefined {
  if (typeof location === 'undefined') return undefined
  const v = new URLSearchParams(location.search).get('transport')
  return v === 'quic' || v === 'relay' ? v : undefined
}

/** The real engine (Worker-hosted unless ?engine=main). */
export function createEngine(o: CreateEngineOptions = {}): ClientEngine {
  const search = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams()
  const mode = o.mode ?? (search.get('engine') === 'main' ? 'main' : 'worker')
  let engine: RpcEngine
  if (mode === 'worker') {
    const worker = new Worker(new URL('./engine.worker.ts', import.meta.url), { type: 'module', name: 'mumble-neo-engine' })
    worker.addEventListener('error', (e) => console.error('mumble-neo: engine worker error', e.message))
    engine = new RpcEngine(worker, () => worker.terminate())
  } else {
    const ch = new MessageChannel()
    let core: { dispose(): void } | null = null
    void import('./serve').then((m) => {
      core = m.serveEngine(portEndpoint(ch.port2))
    })
    engine = new RpcEngine(portEndpoint(ch.port1), () => {
      core?.dispose()
      ch.port1.close()
      ch.port2.close()
    })
  }
  if (typeof window !== 'undefined') {
    if (o.debugHook !== false) {
      engine.addCleanup(
        installDebugHook(engine, o.version ?? import.meta.env.MODE, window, () => engine.shareDebugSnapshot(), () => engine.cameraDebugSnapshot()),
      )
    }
    if (o.publicApi !== false) {
      engine.addCleanup(
        installPublicApi(engine, o.allowedOrigins ? { allowedOrigins: o.allowedOrigins } : {}),
      )
    }
  }
  return engine
}

export default createEngine

/** What probeShare needs, read off this page. */
function shareProbeEnv(debugSource: boolean): ShareProbeEnv {
  const g = globalThis as unknown as Record<string, unknown>
  const env: ShareProbeEnv = {
    displayCapture:
      debugSource || (typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function'),
    frameSource:
      typeof g.MediaStreamTrackProcessor === 'function' ||
      (typeof HTMLVideoElement !== 'undefined' && 'requestVideoFrameCallback' in HTMLVideoElement.prototype),
    offscreenCanvas: typeof HTMLCanvasElement !== 'undefined' && 'transferControlToOffscreen' in HTMLCanvasElement.prototype,
  }
  if (g.VideoEncoder) env.VideoEncoder = g.VideoEncoder as NonNullable<ShareProbeEnv['VideoEncoder']>
  if (g.VideoDecoder) env.VideoDecoder = g.VideoDecoder as NonNullable<ShareProbeEnv['VideoDecoder']>
  return env
}

/** getUserMedia's refusal, as the camera button's error says it. */
export function cameraError(e: unknown): string {
  const name = (e as { name?: string })?.name
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Camera access was denied. Allow it in the browser’s site settings and try again.'
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No camera was found.'
    case 'NotReadableError':
    case 'AbortError':
      return 'The camera is in use by another app, or could not be started.'
    case 'NotSupportedError':
      return 'This browser cannot open a camera.'
    default:
      return `Could not open the camera: ${e instanceof Error ? e.message : String(e)}`
  }
}

/** What this page can do with cameras: decode needs VideoDecoder and OffscreenCanvas; encode also getUserMedia and VideoEncoder. */
async function probeCamera(): Promise<CameraSupport> {
  const g = globalThis as unknown as Record<string, unknown>
  const offscreen = typeof HTMLCanvasElement !== 'undefined' && 'transferControlToOffscreen' in HTMLCanvasElement.prototype
  const supported = async (C: unknown, cfg: object) => {
    try {
      const r = await (C as { isConfigSupported(c: object): Promise<{ supported?: boolean }> }).isConfigSupported(cfg)
      return r.supported === true
    } catch {
      return false
    }
  }
  const decode = offscreen && typeof g.VideoDecoder === 'function' && (await supported(g.VideoDecoder, { codec: 'vp09.00.10.08', codedWidth: 640, codedHeight: 360 }))
  const gum = typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function'
  const frames = typeof g.MediaStreamTrackProcessor === 'function' || (typeof HTMLVideoElement !== 'undefined' && 'requestVideoFrameCallback' in HTMLVideoElement.prototype)
  const encode =
    decode && gum && frames && typeof g.VideoEncoder === 'function' &&
    (await supported(g.VideoEncoder, { codec: 'vp09.00.10.08', width: 640, height: 360, bitrate: 500_000, framerate: 30, latencyMode: 'realtime' }))
  const out: CameraSupport = { encode, decode }
  if (!decode) out.reason = offscreen ? 'This browser cannot decode VP9 video, so it cannot show cameras.' : 'This browser cannot draw video off the main thread (OffscreenCanvas).'
  else if (!encode) out.reason = gum ? 'This browser cannot encode VP9 video, so it can show cameras but not send one.' : 'This browser cannot open a camera.'
  return out
}
