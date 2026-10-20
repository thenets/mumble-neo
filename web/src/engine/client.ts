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
//   - online / visibilitychange -> wake() (reconnect at once).
//
// `?engine=main` runs the worker module on the main thread instead (debug).
//
// UI code reaches this through engineFactory.ts: createEngine() (also the
// default export).

import { installPublicApi } from '../api/public'
import { closeMicrophone, openMicrophone, setAutoGain } from '../audio/devices'
import { AudioGraph } from '../audio/graph'
import type { ClientCommand, CommandResult, ScreenShareUpdateCommand, ScreenShareWatchCommand } from '../contracts/commands'
import type { SessionId, Vec3 } from '../contracts/domain'
import type {
  BlobKind,
  ConnectionStatus,
  ConnectOptions,
  DeviceSettings,
  Engine,
  EngineEvents,
  GateConfig,
  IdentityInfo,
  LocalUserSettings,
  PlayoutSettings,
  PositionUpdate,
  TransmitState,
  ShareCanvas,
  ShareStartOptions,
  ShareSupport,
  ShareVolume,
} from '../contracts/engine'
import { Emitter } from '../net/emitter'
import { installDebugHook } from './debug'
import type { Endpoint, FromWorker, ReplyValues, RpcError, ToWorker } from './rpc'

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
  private graph: AudioGraph | null = null
  private mic: MediaStream | null = null
  private micGen = 0
  private devices: DeviceSettings = { inputDeviceId: '', outputDeviceId: '', autoGain: true }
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
      window.addEventListener('online', wake)
      document.addEventListener('visibilitychange', visible)
      this.cleanups.push(() => {
        window.removeEventListener('online', wake)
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

  private onMessage(m: FromWorker): void {
    if (m.t === 'reply') {
      const p = this.pending.get(m.id)
      if (!p) return
      this.pending.delete(m.id)
      if (m.ok) p.resolve(m.value)
      else p.reject(m.error)
      return
    }
    this.observe(m)
    this.events.emit(m.k, m.e as never)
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
      case 'event': {
        const ev = m.e
        if (ev.kind === 'sync') {
          this.users.clear()
          this.talking.clear()
          this.local.clear()
          for (const u of ev.users) this.users.set(u.session, { name: u.name, priority: u.prioritySpeaker })
          this.suggestPositional = ev.config.suggestPositional
          this.applyPositional()
          this.applyPriority()
        } else if (ev.kind === 'config') {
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
      case 'needSpeaker':
        void this.addSpeaker(m.e.session)
        break
      case 'releaseSpeaker':
        this.speakerGen.set(m.e.session, (this.speakerGen.get(m.e.session) ?? 0) + 1)
        this.graph?.removeSpeaker(m.e.session)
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
    try {
      const stream = await openMicrophone({ deviceId: this.devices.inputDeviceId, autoGain: this.devices.autoGain })
      if (gen !== this.micGen || this.disposed) {
        closeMicrophone(stream)
        return
      }
      this.mic = stream
      const port = await graph.startCapture(stream)
      if (gen !== this.micGen) return
      this.post({ t: 'capturePort', port }, [port])
    } catch (e) {
      console.warn('mumble-neo: no microphone (listen-only)', e)
    }
  }

  private stopMic(): void {
    this.micGen++
    this.graph?.stopCapture()
    closeMicrophone(this.mic)
    this.mic = null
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
    if (typeof (globalThis as { WebTransport?: unknown }).WebTransport === 'undefined') missing.push('WebTransport')
    if (missing.length > 0) {
      this.current = { phase: 'unsupported', missing }
      this.post({ t: 'unsupported', missing })
      this.events.emit('status', this.current)
      return
    }
    // Inside the Join click: the AudioContext may start.
    this.ensureAudio()
    void this.graph?.resume().catch(() => undefined)
    if (!this.mic) void this.startMic()
    this.starting = true
    this.post({ t: 'connect', o: { ...o, address: o.address || location.host } })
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
    if (prev.inputDeviceId !== d.inputDeviceId) {
      if (this.mic) void this.startMic()
    } else if (prev.autoGain !== d.autoGain && this.mic) {
      setAutoGain(this.mic, d.autoGain).catch(() => {
        if (this.mic) void this.startMic()
      })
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

  async fetchBlob(hash: Uint8Array): Promise<Blob> {
    const h = new Uint8Array(hash)
    try {
      const d = await this.call<'fetchBlob'>((id) => ({ t: 'fetchBlob', id, hash: h }))
      return new Blob([d.bytes as Uint8Array<ArrayBuffer>], { type: safeBlobType(d.mime) })
    } catch (e) {
      throw rpcToError(e)
    }
  }

  async putBlob(kind: BlobKind, bytes: Uint8Array, mime: string, targetId?: number): Promise<Uint8Array> {
    const b = new Uint8Array(bytes)
    try {
      return await this.call<'putBlob'>(
        (id) => ({ t: 'putBlob', id, kind, bytes: b, mime, ...(targetId !== undefined ? { targetId } : {}) }),
        [b.buffer],
      )
    } catch (e) {
      throw rpcToError(e)
    }
  }

  // Screen sharing: placeholder until the web engine lane implements it.
  async shareSupport(): Promise<ShareSupport> {
    return { encode: false, decode: false, reason: 'Screen sharing is not implemented yet.' }
  }

  async startShare(_o: ShareStartOptions): Promise<{ ok: true } | { ok: false; error: string }> {
    return { ok: false, error: 'Screen sharing is not implemented yet.' }
  }

  stopShare(): void {}

  async setShareAudio(_on: boolean): Promise<CommandResult<ScreenShareUpdateCommand>> {
    return { ok: false, error: { code: 'unimplemented', message: 'Screen sharing is not implemented yet.' } }
  }

  async watch(_session: SessionId): Promise<CommandResult<ScreenShareWatchCommand>> {
    return { ok: false, error: { code: 'unimplemented', message: 'Screen sharing is not implemented yet.' } }
  }

  unwatch(_session: SessionId): void {}

  attachShareCanvas(_session: SessionId, _canvas: ShareCanvas): void {}

  setShareVolume(_session: SessionId, _v: ShareVolume): void {}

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
    if (o.debugHook !== false) engine.addCleanup(installDebugHook(engine, o.version ?? import.meta.env.MODE))
    if (o.publicApi !== false) {
      engine.addCleanup(
        installPublicApi(engine, o.allowedOrigins ? { allowedOrigins: o.allowedOrigins } : {}),
      )
    }
  }
  return engine
}

export default createEngine
