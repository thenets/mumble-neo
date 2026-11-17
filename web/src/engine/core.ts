// The engine proper: everything that runs in the engine Worker (or on the
// main thread with ?engine=main). engine.worker.ts and serve.ts only move
// messages in and out of it; client.ts is the main-thread half.
//
//   capture port --frames--> Denoiser (RNNoise or DeepFilterNet) --> AutoLevel / gain + limiter
//                --> Gate --> VoiceEncoder --> E2ee.seal --> NetSession.sendVoice
//   NetSession 'voice' --> (deafen / local mute filter) --> E2ee.open --> SpeakerManager
//                          (automatic playback: a SpeakerCleaner per voice)
//                      \-> talking edges (250 ms timeout), positions (40 ms batch)
//   NetSession 'sync'/'message' --> mapping --> 'event'
//                               \-> E2ee (roster, sender keys, key requests)
//   screen sharing (send and watch) --> engine/share.ts
//   camera video (send and watch)    --> engine/camera.ts
//
// All audio is end-to-end encrypted (docs/e2ee.md, e2ee/): a frame that
// cannot be sealed is not sent, and only frames that opened reach playback,
// the talking indicators and positional audio.
//
// On every sync (first connect and each reconnect) the voice side is rebuilt
// (speakers released, encoder recreated so seq restarts) and the user's own
// state is re-applied: self mute/deaf, listens, tokens, plugin
// context/identity and the last channel. Voice targets are NOT re-applied
// here: they name session ids, which change on reconnect, so state/bind.ts
// re-resolves them by fingerprint after every sync and is their only sender.
//
// Uses only globals common to the DOM and WebWorker libs.

import type { ClientCommand, CommandResult } from '../contracts/commands'
import type { ServerEvent, SessionId, User, VoiceContext } from '../contracts/domain'
import type {
  BlobKind,
  BlobTransferOptions,
  CaptureConfig,
  ConnectionStatus,
  DenoiserKind,
  EngineEvents,
  EngineStats,
  GateConfig,
  IdentityInfo,
  LocalUserSettings,
  PlayoutSettings,
  PositionUpdate,
  ShareMode,
  TransmitState,
} from '../contracts/engine'
import type { CaptureIn, CaptureOut } from '../contracts/worklet'
import { VoiceEncoder, type EncodedVoice, type VoiceEncoderOptions } from '../audio/encoder'
import { analysisDb, applyGain, AutoLevel, AUTO_RELEASE_MS, framePeakDb, type AutoLevelState } from '../audio/autoLevel'
import { DeepFilter } from '../audio/deepfilter'
import { Denoiser } from '../audio/denoise'
import { frameDb, Gate } from '../audio/gate'
import { SpeakerCleaner } from '../audio/outputAuto'

/** Which halves of playback processing a speaker's processor runs. */
export type VoiceProcessorOptions = { denoise: boolean; level: boolean }
import { SpeakerManager, type SpeakerManagerOptions, type VoiceProcessor } from '../audio/speakers'
import { BlobClient, cacheStorageBlobCache, type BlobCache, type BlobData } from '../net/blobs'
import { contextName, DGRAM_TYPE_VOICE, seqBefore, type IncomingVoice, type Position } from '../net/datagram'
import { loadBrowserIdentity, type Identity } from '../net/identity'
import { CAP_CAMERA, CAP_E2EE_AUDIO, CAP_SCREEN_SHARE, NetSession, type SessionConnectOptions, type SessionDeps, type SyncSnapshot } from '../net/session'
import { E2ee, type E2eeDeps } from '../e2ee/e2ee'
import type { ServerMessage } from '../net/proto/gen/neo/v1/neo_pb'
import { cameraConfig, cameraInfo, commandResult, screenShareConfig, screenShareInfo, serverEvent, syncEvent, toClientMessage, userDelta, userFull } from './mapping'
import { ShareEngine, type ShareCapture, type ShareSide } from './share'
import { CameraEngine, type CameraCapture, type CameraSide } from './camera'
import { STREAM_CAMERA_S2C } from '../net/transport'
import type { CommandResult as Result, ScreenShareUpdateCommand, ScreenShareWatchCommand } from '../contracts/commands'

/** A voice encoder (VoiceEncoder or a test double). */
export interface EncoderLike {
  /** `tag` comes back on the frame's packet (EncodedVoice.tag). */
  encode(pcm: Float32Array, tag?: unknown): void
  end(): void
  close(): void
  setBitrate(requested: number | undefined, maxBandwidth?: number): void
}

/** A noise remover (audio/denoise.ts Denoiser, audio/deepfilter.ts DeepFilter or a test double). */
export interface DenoiserLike {
  /** Denoise a 20 ms frame in place; returns its speech probability, 0..1. */
  process(pcm: Float32Array): number
  /** Too slow for real time: the engine drops it for RNNoise. */
  overloaded?(): boolean
  destroy(): void
}

/** A speaker manager (SpeakerManager or a test double). */
export type SpeakersLike = Pick<
  SpeakerManager,
  'receive' | 'attachPort' | 'reset' | 'resetAll' | 'remove' | 'setPlayout' | 'stats' | 'dispose'
> &
  Partial<Pick<SpeakerManager, 'setProcessor'>>

export interface CoreDeps {
  /** Overrides for the NetSession (tests: dial, fetchInfo, timers). */
  session?: Partial<SessionDeps>
  identity?: () => Promise<Identity>
  blobCache?: BlobCache
  /** null: no encoder (listen-only). Default: VoiceEncoder when WebCodecs has AudioEncoder. */
  encoder?: ((o: VoiceEncoderOptions) => EncoderLike) | null
  speakers?: (o: SpeakerManagerOptions) => SpeakersLike
  now?: () => number
  /** A remote speaker counts as silent this long after its last frame (default 250). */
  talkTimeoutMs?: number
  /** Stats event period (default 1000; 0 disables the timer). */
  statsIntervalMs?: number
  /** Positions are batched this long (default 40). */
  positionsBatchMs?: number
  /** Level events: one every n capture frames (default 3, ~17/s). */
  levelEvery?: number
  /** The per-speaker processor for playback's noise removal and levelling (default: a SpeakerCleaner). */
  voiceProcessor?: (o: VoiceProcessorOptions) => VoiceProcessor
  /** Loads a noise remover (default: Denoiser.load for RNNoise, DeepFilter.load for DeepFilterNet). */
  denoiser?: (kind: DenoiserKind) => Promise<DenoiserLike>
  client?: SessionDeps['client']
  /** Worker -> main messages of screen sharing that are not Engine events. */
  side?: (m: ShareSide | CameraSide) => void
  /** Overrides for end-to-end encryption (tests: timings). */
  e2ee?: Partial<Omit<E2eeDeps, 'request'>>
}

export type Emit = <K extends keyof EngineEvents>(k: K, e: EngineEvents[K]) => void

/** What identifies a channel across a server restart (ids may be reused). */
interface ChannelKey {
  name: string
  parent: number | undefined
}

/** Where an encoded frame goes, fixed when it was captured. */
interface VoiceRoute {
  target: number
  pos: Position | undefined
}

interface SelfState {
  channel: number
  mute: boolean
  deaf: boolean
  suppress: boolean
  /** Self mute/deaf as the server last confirmed them (the wish may differ). */
  selfMute: boolean
  selfDeaf: boolean
  listening: Set<number>
}

const enc = new TextEncoder()

function hasWebCodecsEncoder(): boolean {
  return typeof (globalThis as { AudioEncoder?: unknown }).AudioEncoder !== 'undefined'
}

export class EngineCore {
  readonly net: NetSession
  readonly e2ee: E2ee
  private readonly blobs: BlobClient
  private readonly speakers: SpeakersLike
  private readonly gate: Gate
  private encoder: EncoderLike | null = null
  private readonly now: () => number
  private readonly talkTimeoutMs: number
  private readonly positionsBatchMs: number
  private readonly levelEvery: number
  private identityP: Promise<Identity> | null = null
  private statsTimer: ReturnType<typeof setInterval> | null = null
  private disposed = false

  // ---- desired state (re-applied on every sync) ----
  private gateCfg: GateConfig = { mode: 'vad', thresholdDb: -45, releaseMs: 300, preRollFrames: 2 }
  private pttDown = false
  private target = 0
  private wantSelfMute = false
  private wantSelfDeaf = false
  /** Bumped on every self mute/deaf wish; a refusal only reverts its own. */
  private selfGen = 0
  private tokens: string[] | null = null
  private plugin: { context: string; identity: string } | null = null
  private pos: Position | undefined
  private lastChannel: number | undefined
  private playout: PlayoutSettings | null = null
  private captureCfg: CaptureConfig = { auto: false, gainDb: 0, denoise: 'off', device: '' }

  // ---- live state ----
  private self = 0
  private me: SelfState | null = null
  private names = new Map<SessionId, string>()
  private chans = new Map<number, ChannelKey>()
  /** Bumped on every sync; restore replies from an older session are ignored. */
  private syncEpoch = 0
  private readonly local = new Map<SessionId, LocalUserSettings>()
  private readonly talking = new Map<SessionId, { ctx: VoiceContext; timer: ReturnType<typeof setTimeout> }>()
  private pendingPositions = new Map<SessionId, Position>()
  /** The seq of each sender's last terminator, until its next spurt starts. */
  private readonly spurtEnd = new Map<SessionId, { seq: number; at: number }>()
  private positionsTimer: ReturnType<typeof setTimeout> | null = null
  private capture: MessagePort | null = null
  private frameNo = 0
  private gateOpen = false
  private inputDb = -100
  private framesEncoded = 0
  /** Settles once the last encoded packet was sent or dropped; the next one waits for it. */
  private sendTail: Promise<void> = Promise.resolve()
  // ---- capture processing ----
  private readonly autoLevel = new AutoLevel()
  private denoiser: DenoiserLike | null = null
  /** Which one `denoiser` is. */
  private denoiserKind: DenoiserKind | null = null
  private denoiserLoading = false
  /** Could not be loaded (or, DeepFilterNet, was too slow); not tried again. */
  private readonly denoiserFailed = new Set<DenoiserKind>()
  /** Gain applied to the previous frame (the next one ramps from it). */
  private lastGainDb = 0
  private auto: AutoLevelState | null = null
  /** The learned gain last reported ('autoGain' event) and when. */
  private reportedGainDb = 0
  private reportedAt = -Infinity
  private readonly encoderFactory: ((o: VoiceEncoderOptions) => EncoderLike) | null
  readonly share: ShareEngine
  readonly camera: CameraEngine
  /** Hello carries "camera-v1" (the browser decodes VP9 off the main thread, and connect did not turn it off). */
  private cameraCap = false

  constructor(
    private readonly emit: Emit,
    private readonly deps: CoreDeps = {},
  ) {
    this.now = deps.now ?? (() => performance.now())
    this.talkTimeoutMs = deps.talkTimeoutMs ?? 250
    this.positionsBatchMs = deps.positionsBatchMs ?? 40
    this.levelEvery = Math.max(1, deps.levelEvery ?? 3)
    this.encoderFactory =
      deps.encoder === undefined ? (hasWebCodecsEncoder() ? (o) => new VoiceEncoder(o) : null) : deps.encoder
    this.e2ee = new E2ee({ ...deps.e2ee, request: (msg) => this.net.request(msg) })
    this.net = new NetSession({
      identity: () => this.identity(),
      e2eeKey: (id, serverId) => this.e2ee.newConnection(id, serverId),
      voiceQuality: () => this.voiceQuality(),
      client: deps.client ?? { name: 'mumble-neo-web' },
      capabilities: () => [CAP_SCREEN_SHARE, CAP_E2EE_AUDIO, ...(this.cameraCap ? [CAP_CAMERA] : [])],
      ...deps.session,
    })
    this.blobs = new BlobClient({
      open: async (k) => {
        const t = this.net.transport()
        return t ? t.openStream(k) : null
      },
      cache: deps.blobCache ?? cacheStorageBlobCache(),
    })
    const speakerOpts: SpeakerManagerOptions = {
      needSpeaker: (session) => this.emit('needSpeaker', { session }),
      releaseSpeaker: (session) => this.emit('releaseSpeaker', { session }),
      onError: (session, e) => console.warn(`engine: speaker ${session}:`, e.message),
      now: this.now,
    }
    this.speakers = deps.speakers ? deps.speakers(speakerOpts) : new SpeakerManager(speakerOpts)
    this.gate = new Gate({ ...this.gateCfg })
    this.share = new ShareEngine({
      net: this.net,
      e2ee: this.e2ee,
      emit: this.emit,
      side: deps.side ?? (() => undefined),
      self: () => this.self,
      deafened: () => this.deafened(),
      now: this.now,
    })

    this.net.on('status', (s) => this.onStatus(s))
    this.net.on('sync', (s) => this.onSync(s))
    this.net.on('message', (m) => this.onMessage(m))
    this.net.on('voice', (v) => this.onVoice(v))
    this.net.on('shareAudio', (a) => this.share.onShareAudio(a))
    this.camera = new CameraEngine({
      net: this.net,
      emit: this.emit,
      side: deps.side ?? (() => undefined),
      self: () => this.self,
      now: this.now,
    })
    this.net.on('videoStream', (v) => (v.kind === STREAM_CAMERA_S2C ? this.camera.onVideoStream(v) : this.share.onVideoStream(v)))
    this.net.on('link', (l) => {
      this.share.onLink(l)
      this.camera.onLink(l)
    })

    const period = deps.statsIntervalMs ?? 1000
    if (period > 0) {
      this.statsTimer = setInterval(() => {
        this.emit('stats', this.stats())
        this.share.tick()
        this.camera.tick()
      }, period)
    }
  }

  // ─── connection ─────────────────────────────────────────────────────────

  connect(o: SessionConnectOptions): void {
    this.cameraCap = o.camera !== false && cameraDecodable()
    if (o.lastChannel !== undefined) this.lastChannel = o.lastChannel
    if (o.tokens) this.tokens = null // sent in Authenticate
    this.net.connect(o)
  }

  disconnect(): void {
    this.net.disconnect()
  }

  retryNow(): void {
    this.net.retryNow()
  }

  wake(): void {
    this.net.wake()
  }

  setUnsupported(missing: string[]): void {
    this.net.setUnsupported(missing)
  }

  status(): ConnectionStatus {
    return this.net.status()
  }

  // ─── commands ───────────────────────────────────────────────────────────

  async send<C extends ClientCommand>(cmd: C): Promise<CommandResult<C>> {
    this.track(cmd)
    // A voice target's key audience follows the definition from the moment
    // it is sent, and goes back if the server refuses it (docs/e2ee.md 4.2).
    const settle = cmd.type === 'voiceTarget' ? this.e2ee.proposeTarget(cmd.id, cmd.targets) : null
    const o = await this.net.request(toClientMessage(cmd))
    settle?.(o.ok)
    const r = commandResult(cmd, o)
    if (o.ok) {
      // Typed replies are also events, for components that only listen.
      const ev = serverEvent(o.reply)
      if (ev) this.emit('event', ev)
    }
    return r
  }

  /** Remember what has to be re-applied after a reconnect. */
  private track(cmd: ClientCommand): void {
    switch (cmd.type) {
      case 'tokens':
        this.tokens = [...cmd.tokens]
        break
      case 'userState': {
        if (cmd.session !== undefined && cmd.session !== 0 && cmd.session !== this.self) break
        if (cmd.selfDeaf !== undefined || cmd.selfMute !== undefined) {
          this.applySelf(cmd.selfMute ?? this.wantSelfMute, cmd.selfDeaf ?? this.wantSelfDeaf)
        }
        if (cmd.pluginContext !== undefined || cmd.pluginIdentity !== undefined) {
          this.plugin = {
            context: cmd.pluginContext ? new TextDecoder().decode(cmd.pluginContext) : (this.plugin?.context ?? ''),
            identity: cmd.pluginIdentity ?? this.plugin?.identity ?? '',
          }
        }
        break
      }
      default:
        break
    }
  }

  // ─── transmit / gate ────────────────────────────────────────────────────

  setGate(cfg: GateConfig): void {
    this.gateCfg = { ...cfg }
    this.configureGate()
  }

  private configureGate(): void {
    // A held voice-target binding transmits like push-to-talk, even in VAD mode.
    const forced = this.pttDown && this.target !== 0 && this.gateCfg.mode === 'vad'
    const mode = forced ? 'ptt' : this.gateCfg.mode
    // Automatic audio owns the threshold (moved every frame in onFrame) and the release.
    const auto = this.captureCfg.auto
      ? { thresholdDb: this.autoLevel.state().thresholdDb, releaseMs: AUTO_RELEASE_MS, requireVoiced: true }
      : { requireVoiced: false }
    this.gate.configure({ ...this.gateCfg, ...auto, mode })
    this.gate.setManual({ pttDown: this.pttDown, muted: this.gateMuted() })
  }

  setCapture(cfg: CaptureConfig): void {
    const prev = this.captureCfg
    this.captureCfg = { ...cfg }
    // A new device, or automatic audio switched on: start the analysis over from the gain this device had.
    if (cfg.auto && (!prev.auto || prev.device !== cfg.device)) {
      this.autoLevel.reset(cfg.gainDb)
      this.auto = null
      this.reportedGainDb = this.autoLevel.gainDb
      this.reportedAt = this.now()
    }
    this.syncDenoiser()
    this.configureGate()
  }

  /** The noise remover the capture settings ask for, after fallbacks; null: none. */
  private wantDenoiser(): DenoiserKind | null {
    const cap = this.captureCfg
    if (cap.denoise === 'deepfilter' && !cap.auto && !this.denoiserFailed.has('deepfilter')) return 'deepfilter'
    return cap.auto || cap.denoise === 'rnnoise' || cap.denoise === 'deepfilter' ? 'rnnoise' : null
  }

  /**
   * Load the wanted noise remover, and free the one in use when none is
   * wanted. A switch from one to the other keeps the old one running until
   * the new one has loaded, so no frames go out unprocessed meanwhile.
   */
  private syncDenoiser(): void {
    const want = this.wantDenoiser()
    if (!want) {
      this.denoiser?.destroy()
      this.denoiser = null
      this.denoiserKind = null
      return
    }
    if (this.denoiserKind === want || this.denoiserLoading || this.denoiserFailed.has(want) || this.disposed) return
    this.denoiserLoading = true
    const load = this.deps.denoiser ?? ((k: DenoiserKind) => (k === 'deepfilter' ? DeepFilter.load() : Denoiser.load()))
    load(want).then(
      (d) => {
        this.denoiserLoading = false
        if (this.disposed || this.wantDenoiser() !== want) {
          d.destroy()
        } else {
          this.denoiser?.destroy()
          this.denoiser = d
          this.denoiserKind = want
        }
        this.emit('denoiser', { kind: want, available: true })
        // The settings may have moved on while it loaded.
        this.syncDenoiser()
      },
      (e: unknown) => {
        this.denoiserLoading = false
        this.denoiserFailed.add(want)
        console.warn(
          want === 'deepfilter'
            ? 'engine: DeepFilterNet unavailable, using RNNoise'
            : 'engine: RNNoise unavailable, using the browser noise suppression',
          e,
        )
        this.emit('denoiser', { kind: want, available: false })
        this.syncDenoiser()
      },
    )
  }

  /** Drop a noise remover that cannot keep up with real time, for good. */
  private dropOverloaded(): void {
    const kind = this.denoiserKind
    // Already dropped: it runs on until its replacement has loaded.
    if (!kind || this.denoiserFailed.has(kind)) return
    console.warn(`engine: ${kind} is too slow for real time on this machine, using RNNoise`)
    this.denoiserFailed.add(kind)
    this.emit('denoiser', { kind, available: false })
    this.syncDenoiser()
  }

  setTransmit(t: TransmitState): void {
    if (t.pttDown !== undefined) this.pttDown = t.pttDown
    if (t.target !== undefined) this.target = t.target
    if (t.selfMute !== undefined || t.selfDeaf !== undefined) {
      // Independent flags: deafening only stops what you hear, so you can
      // still talk while deafened.
      const mute = t.selfMute ?? this.wantSelfMute
      const deaf = t.selfDeaf ?? this.wantSelfDeaf
      // Compared against the server's state too: after a refusal or a lost
      // reply, the same toggle must ask again rather than be a no-op.
      const me = this.me
      const stale = me !== null && (me.selfMute !== mute || me.selfDeaf !== deaf)
      if (mute !== this.wantSelfMute || deaf !== this.wantSelfDeaf || stale) {
        this.applySelf(mute, deaf)
        if (this.self !== 0) this.requestSelf(mute, deaf)
      }
    }
    this.configureGate()
  }

  /**
   * Ask the server for a self mute/deaf state. If it refuses, the wish goes
   * back to what the server has, so the gate and the UI agree with it again,
   * unless a newer toggle has replaced the wish meanwhile.
   */
  private requestSelf(mute: boolean, deaf: boolean): void {
    const gen = this.selfGen
    const epoch = this.syncEpoch
    const cmd = { type: 'userState', selfMute: mute, selfDeaf: deaf } as const
    void this.net.request(toClientMessage(cmd)).then((o) => {
      const r = commandResult(cmd, o)
      if (r.ok || this.lostSession(r.error) || gen !== this.selfGen || epoch !== this.syncEpoch || !this.me) return
      this.applySelf(this.me.selfMute, this.me.selfDeaf)
    })
  }

  private applySelf(mute: boolean, deaf: boolean): void {
    const wasDeaf = this.deafened()
    this.selfGen++
    this.wantSelfMute = mute
    this.wantSelfDeaf = deaf
    this.gate.setManual({ muted: this.gateMuted() })
    if (!wasDeaf && this.deafened()) this.silenceAll()
  }

  private gateMuted(): boolean {
    const m = this.me
    return this.wantSelfMute || (m !== null && (m.mute || m.deaf || m.suppress))
  }

  private deafened(): boolean {
    return this.wantSelfDeaf || (this.me?.deaf ?? false)
  }

  setLocal(session: SessionId, v: LocalUserSettings): void {
    const cur = { ...this.local.get(session), ...v }
    this.local.set(session, cur)
    if (v.muted) {
      this.speakers.reset(session)
      this.talkOff(session)
    }
  }

  setPosition(p: PositionUpdate | null): void {
    if (!p) {
      this.pos = undefined
      if (this.plugin) {
        this.plugin = null
        if (this.self !== 0) this.sendPlugin({ context: '', identity: '' })
      }
      return
    }
    this.pos = { x: p.pos.x, y: p.pos.y, z: p.pos.z }
    const plugin = { context: p.context, identity: p.identity }
    if (!this.plugin || this.plugin.context !== plugin.context || this.plugin.identity !== plugin.identity) {
      this.plugin = plugin
      if (this.self !== 0) this.sendPlugin(plugin)
    }
  }

  private sendPlugin(p: { context: string; identity: string }): void {
    void this.net.request(
      toClientMessage({ type: 'userState', pluginContext: enc.encode(p.context), pluginIdentity: p.identity }),
    )
  }

  setPlayout(p: PlayoutSettings): void {
    const was = this.playout
    this.playout = { ...p }
    this.speakers.setPlayout(p.minMs, p.maxMs)
    const denoise = p.denoise ?? false
    const level = p.level ?? false
    if (denoise === (was?.denoise ?? false) && level === (was?.level ?? false)) return
    const make = this.deps.voiceProcessor ?? ((o: VoiceProcessorOptions) => new SpeakerCleaner(o))
    this.speakers.setProcessor?.(denoise || level ? () => make({ denoise, level }) : null)
  }

  // ─── ports ──────────────────────────────────────────────────────────────

  attachSpeakerPort(session: SessionId, port: MessagePort): void {
    this.speakers.attachPort(session, port)
  }

  attachCapturePort(port: MessagePort): void {
    if (this.capture && this.capture !== port) {
      this.capture.postMessage({ t: 'dispose' } satisfies CaptureIn)
      this.capture.onmessage = null
      this.capture.close()
    }
    this.capture = port
    port.onmessage = (ev: MessageEvent<CaptureOut>) => {
      const d = ev.data
      if (d && d.t === 'frame') this.onFrame(d.pcm, d.db, d.clip)
    }
    port.start?.()
    port.postMessage({ t: 'start' } satisfies CaptureIn)
    if (this.gate.reset()) this.endSpurt()
  }

  /**
   * One 20 ms capture frame: noise removal, then gain (automatic or the
   * manual setting) and the limiter, then the gate on the level that results.
   */
  onFrame(pcm: Float32Array, db: number, clip: boolean): void {
    const cap = this.captureCfg
    const dn = this.wantDenoiser() ? this.denoiser : null
    let p: number | null = null
    if (dn) {
      p = dn.process(pcm)
      db = frameDb(pcm)
      if (dn.overloaded?.()) this.dropOverloaded()
    }
    let gain = cap.gainDb
    let voiced = true
    const auto = cap.auto ? this.autoLevel.analyse(analysisDb(pcm), p, framePeakDb(pcm), clip) : null
    this.auto = auto
    if (auto) {
      gain = auto.gainDb
      voiced = auto.voiced
      this.gate.configure({ thresholdDb: auto.thresholdDb })
      this.reportGain(gain)
    }
    if (gain !== 0 || this.lastGainDb !== 0) {
      applyGain(pcm, gain, this.lastGainDb)
      db = frameDb(pcm)
    }
    this.lastGainDb = gain
    this.inputDb = db
    const d = this.gate.push(pcm, db, voiced)
    this.gateOpen = d.open
    if (this.frameNo++ % this.levelEvery === 0 || d.closed || (d.open && d.send.length > 1)) {
      const level: { db: number; clip: boolean; open: boolean; thresholdDb: number; gainDb: number; noiseDb?: number; voiced?: boolean } = {
        db,
        clip,
        open: d.open,
        thresholdDb: auto ? auto.thresholdDb : this.gateCfg.thresholdDb,
        gainDb: gain,
      }
      if (auto) {
        level.noiseDb = auto.noiseDb
        level.voiced = auto.voiced
      }
      this.emit('level', level)
    }
    const encoder = this.encoder
    if (!encoder || this.self === 0) return
    const route: VoiceRoute = { target: this.target, pos: this.pos }
    for (const f of d.send) {
      try {
        encoder.encode(f, route)
      } catch (e) {
        console.warn('engine: encode failed', e)
      }
    }
    if (d.closed) encoder.end()
  }

  /** Tell the UI to remember the learned gain: moved by 1 dB or more, at most every 10 s. */
  private reportGain(gain: number): void {
    const now = this.now()
    if (Math.abs(gain - this.reportedGainDb) < 1 || now - this.reportedAt < 10_000) return
    this.reportedGainDb = gain
    this.reportedAt = now
    this.emit('autoGain', { device: this.captureCfg.device, gainDb: Math.round(gain * 10) / 10 })
  }

  private endSpurt(): void {
    this.encoder?.end()
  }

  private onPacket(p: EncodedVoice): void {
    if (!p.terminator) this.framesEncoded++
    // Encoding is asynchronous: a whisper's last frames and terminators come
    // out after the key is up, and must still go to the whisper target.
    const route = (p.tag as VoiceRoute | undefined) ?? { target: this.target, pos: this.pos }
    // The target is also the stream (0 your channel, 1..30 a voice target, 31 loopback).
    const frame = { type: DGRAM_TYPE_VOICE, seq: p.seq, terminator: p.terminator, opus: p.payload as Uint8Array<ArrayBuffer> }
    // Seals run side by side, but each WebCrypto call finishes when it
    // finishes (a terminator's empty payload is quicker): packets still go
    // out in encode order, or a terminator could precede the spurt's last
    // frame.
    const sealed = this.e2ee.seal(route.target, route.pos ? { ...frame, pos: route.pos } : frame).catch((e: unknown) => {
      console.warn('engine: seal failed', e)
      return null
    })
    this.sendTail = this.sendTail.then(async () => {
      const s = await sealed
      if (!s) return // no session: never sent in clear
      const v = { target: route.target, seq: p.seq, terminator: p.terminator, body: s.body }
      try {
        this.net.sendVoice(s.pos ? { ...v, pos: s.pos } : v)
      } catch (e) {
        console.warn('engine: voice send failed', e) // and the chain goes on
      }
    })
  }

  private newEncoder(maxBandwidth: number): void {
    this.encoder?.close()
    this.encoder = null
    if (!this.encoderFactory) return
    try {
      this.encoder = this.encoderFactory({
        maxBandwidth,
        onPacket: (p) => this.onPacket(p),
        onError: (e) => console.warn('engine: encoder error', e.message),
      })
    } catch (e) {
      console.warn('engine: no encoder (listen-only)', e)
    }
  }

  // ─── camera video (engine/camera.ts) ────────────────────────────────────

  startCamera(c: CameraCapture): Promise<{ ok: true } | { ok: false; error: string }> {
    return this.camera.start(c)
  }

  // ─── screen sharing (engine/share.ts) ───────────────────────────────────

  startShare(c: ShareCapture): Promise<{ ok: true } | { ok: false; error: string }> {
    return this.share.start(c)
  }

  pushShareFrame(frame: VideoFrame, gen: number): void {
    this.share.pushFrame(frame, gen)
  }

  stopShare(): void {
    this.share.stop()
  }

  setShareAudio(on: boolean): Promise<Result<ScreenShareUpdateCommand>> {
    return this.share.setAudio(on)
  }

  setShareMode(mode: ShareMode, fps = 0): Promise<{ ok: true } | { ok: false; error: string }> {
    return this.share.setMode(mode, fps)
  }

  watch(session: SessionId): Promise<Result<ScreenShareWatchCommand>> {
    return this.share.watch(session)
  }

  unwatch(session: SessionId): void {
    this.share.unwatch(session)
  }

  attachShareCanvas(session: SessionId, canvas: OffscreenCanvas): void {
    this.share.attachCanvas(session, canvas)
  }

  attachShareSpeakerPort(session: SessionId, port: MessagePort): void {
    this.share.attachSpeakerPort(session, port)
  }

  // ─── blobs / identity ───────────────────────────────────────────────────

  fetchBlob(hash: Uint8Array, o?: BlobTransferOptions): Promise<BlobData> {
    return this.blobs.fetch(hash, o)
  }

  putBlob(kind: BlobKind, bytes: Uint8Array, mime: string, targetId?: number, o?: BlobTransferOptions): Promise<Uint8Array> {
    return this.blobs.put(kind, new Uint8Array(bytes), mime, targetId, o)
  }

  identity(): Promise<Identity> {
    if (!this.identityP) {
      this.identityP = (this.deps.identity ?? (() => loadBrowserIdentity()))()
      this.identityP.catch(() => (this.identityP = null))
    }
    return this.identityP
  }

  async getIdentity(): Promise<IdentityInfo> {
    const id = await this.identity()
    return { fingerprint: id.fingerprint, created: id.created, ...(id.temporary ? { temporary: true } : {}) }
  }

  // ─── session events ─────────────────────────────────────────────────────

  private onStatus(s: ConnectionStatus): void {
    if (s.phase === 'idle' && s.error && (s.error.code === 'unreachable' || s.error.code === 'cert-untrusted') && !s.error.field) {
      s = { ...s, error: { ...s.error, field: 'address' } }
    }
    if (s.phase !== 'connected') {
      this.dropSession()
      this.share.onDisconnected(s.phase === 'idle' || s.phase === 'unsupported')
      this.camera.onDisconnected(s.phase === 'idle' || s.phase === 'unsupported')
    }
    this.emit('status', s)
  }

  /** The session ended (or is being replaced): voice state goes with it. */
  private dropSession(): void {
    if (this.self === 0 && this.me === null) return
    this.self = 0
    this.me = null
    this.encoder?.close()
    this.encoder = null
    this.e2ee.reset()
    this.releaseAllSpeakers()
  }

  private releaseAllSpeakers(): void {
    for (const id of Object.keys(this.speakers.stats())) this.speakers.remove(Number(id))
    for (const id of [...this.talking.keys()]) this.talkOff(id)
    this.pendingPositions.clear()
    this.spurtEnd.clear()
  }

  private onSync(snap: SyncSnapshot): void {
    this.e2ee.onSync(snap.sync.session, snap.users, snap.channels)
    this.releaseAllSpeakers()
    this.local.clear() // session ids are new; the UI re-applies local volumes
    this.self = snap.sync.session
    this.syncEpoch++
    this.names = new Map(snap.users.map((u) => [u.session, u.name ?? '']))
    // Listens are remembered by id; keep only those whose id still names the
    // same channel (same name and parent) in the new snapshot.
    const remembered = [...this.wantListening].map((id) => ({ id, key: this.chans.get(id) }))
    this.chans = new Map(snap.channels.map((c) => [c.channelId, { name: c.name ?? '', parent: c.parent }]))
    this.wantListening = new Set(
      remembered
        .filter(({ id, key }) => {
          const now = this.chans.get(id)
          return key !== undefined && now !== undefined && now.name === key.name && now.parent === key.parent
        })
        .map(({ id }) => id),
    )
    const own = snap.users.find((u) => u.session === this.self)
    const ownUser: User | null = own ? userFull(own) : null
    this.me = {
      channel: ownUser?.channel ?? 0,
      mute: ownUser?.mute ?? false,
      deaf: ownUser?.deaf ?? false,
      suppress: ownUser?.suppress ?? false,
      selfMute: ownUser?.selfMute ?? false,
      selfDeaf: ownUser?.selfDeaf ?? false,
      listening: new Set(ownUser?.listening ?? []),
    }
    const wantListening = this.wantListening
    // A new encoder: seq restarts, nothing held over from the old session.
    if (this.gate.reset()) this.gateOpen = false
    this.newEncoder(snap.config.maxBandwidth)
    if (this.playout) this.speakers.setPlayout(this.playout.minMs, this.playout.maxMs)

    this.emit('event', syncEvent(snap))
    this.share.onSync(
      screenShareConfig(snap.config.screenShare),
      snap.users.map((u) => ({ session: u.session, screenShare: u.screenShare ? screenShareInfo(u.screenShare) : null })),
    )
    this.camera.onSync(
      cameraConfig(snap.config.camera),
      snap.users.map((u) => ({ session: u.session, camera: u.camera ? cameraInfo(u.camera) : null })),
    )
    this.reapply(snap, wantListening)
    this.configureGate()
  }

  /** Channels we listened to before the reconnect. */
  private wantListening: Set<number> = new Set()

  /**
   * Re-apply own state. Each part is its own request: the server rejects a
   * UserStateChange as a whole, so one denied listen must not also drop the
   * self-mute. Failures are reported as 'restoreFailed'.
   */
  private reapply(snap: SyncSnapshot, wantListening: Set<number>): void {
    const me = this.me!
    const epoch = this.syncEpoch
    const req = <C extends ClientCommand>(cmd: C, what: string): Promise<CommandResult<C> | null> =>
      this.net.request(toClientMessage(cmd)).then((o) => {
        if (epoch !== this.syncEpoch) return null // a newer session took over
        const r = commandResult(cmd, o)
        if (!r.ok && !this.lostSession(r.error)) this.emit('restoreFailed', { what, error: r.error })
        return r
      })
    if (me.selfMute !== this.wantSelfMute || me.selfDeaf !== this.wantSelfDeaf) {
      const gen = this.selfGen
      void req({ type: 'userState', selfMute: this.wantSelfMute, selfDeaf: this.wantSelfDeaf }, 'Restoring your mute/deafen state').then(
        (r) => {
          // Refused: adopt the server's state rather than keep a silent gate.
          if (r && !r.ok && !this.lostSession(r.error) && gen === this.selfGen) this.applySelf(me.selfMute, me.selfDeaf)
        },
      )
    }
    if (this.plugin) {
      void req(
        { type: 'userState', pluginContext: enc.encode(this.plugin.context), pluginIdentity: this.plugin.identity },
        'Restoring your positional audio context',
      )
    }
    const add = [...wantListening].filter((c) => !me.listening.has(c))
    if (add.length > 0) void this.restoreListens(add, epoch)
    if (this.tokens) void req({ type: 'tokens', tokens: this.tokens }, 'Restoring your access tokens')
    if (this.lastChannel !== undefined && this.lastChannel !== me.channel && snap.channels.some((c) => c.channelId === this.lastChannel)) {
      void req({ type: 'userState', channel: this.lastChannel }, 'Rejoining your last channel')
    }
  }

  /** The session went away under the request: the next sync re-applies everything anyway. */
  private lostSession(e: { code: string }): boolean {
    return e.code === 'disconnected'
  }

  /**
   * Re-add listens in one request; if the server rejects it, retry each
   * channel alone, forget the ones that fail and report them.
   */
  private async restoreListens(add: number[], epoch: number): Promise<void> {
    const send = async (channels: number[]) => {
      const cmd = { type: 'userState', listeningAdd: channels } as const
      const o = await this.net.request(toClientMessage(cmd))
      return epoch === this.syncEpoch ? commandResult(cmd, o) : null
    }
    const all = await send(add)
    if (!all || all.ok) return
    const single = add.length === 1 ? [all] : await Promise.all(add.map((c) => send([c])))
    add.forEach((c, i) => {
      const r = single[i]
      if (!r || r.ok || this.lostSession(r.error)) return
      this.wantListening.delete(c)
      const name = this.chans.get(c)?.name
      this.emit('restoreFailed', { what: name ? `Listening to “${name}” again` : `Listening to channel ${c} again`, error: r.error })
    })
  }

  private onMessage(m: ServerMessage): void {
    this.e2ee.onMessage(m)
    const c = m.msg
    if (c.case === 'userState') {
      const u = c.value
      if (u.name !== undefined) this.names.set(u.session, u.name)
      const moved = u.session === this.self && this.me !== null && u.channelId !== undefined && u.channelId !== this.me.channel
      if (u.session === this.self && this.me) this.trackSelf(u)
      if (u.screenShare !== undefined) this.share.onUserShare(u.session, screenShareInfo(u.screenShare))
      if (u.camera !== undefined) this.camera.onUserCamera(u.session, cameraInfo(u.camera))
      if (moved) {
        this.share.onOwnChannel()
        this.camera.onOwnChannel()
      }
    } else if (c.case === 'channelState') {
      const ch = c.value
      const cur = this.chans.get(ch.channelId)
      this.chans.set(ch.channelId, { name: ch.name ?? cur?.name ?? '', parent: ch.parent ?? cur?.parent })
    } else if (c.case === 'channelRemoved') {
      this.chans.delete(c.value.channelId)
    } else if (c.case === 'userRemoved') {
      const s = c.value.session
      this.names.delete(s)
      this.local.delete(s)
      this.speakers.remove(s)
      this.talkOff(s)
      this.spurtEnd.delete(s)
      this.share.onUserRemoved(s)
      this.camera.onUserRemoved(s)
    } else if (c.case === 'keyframeRequest') {
      // One id space: the share id says whether it is the screen share or the camera.
      if (!this.camera.onKeyframeRequest(c.value.shareId, c.value.layer)) this.share.onKeyframeRequest(c.value.shareId, c.value.layer)
    } else if (c.case === 'serverConfig') {
      this.share.onConfig(screenShareConfig(c.value.screenShare))
      this.camera.onConfig(cameraConfig(c.value.camera))
    }
    const ev: ServerEvent | null = serverEvent(m)
    if (ev) this.emit('event', ev)
  }

  private trackSelf(u: Parameters<typeof userDelta>[0]): void {
    const me = this.me!
    const d = userDelta(u)
    const wasDeaf = this.deafened()
    if (d.channel !== undefined) {
      me.channel = d.channel
      this.lastChannel = d.channel
    }
    if (d.mute !== undefined) me.mute = d.mute
    if (d.deaf !== undefined) me.deaf = d.deaf
    if (d.suppress !== undefined) me.suppress = d.suppress
    if (d.selfMute !== undefined) me.selfMute = this.wantSelfMute = d.selfMute
    if (d.selfDeaf !== undefined) me.selfDeaf = this.wantSelfDeaf = d.selfDeaf
    if (d.listening) me.listening = new Set(d.listening)
    for (const c of d.listeningAdd ?? []) me.listening.add(c)
    for (const c of d.listeningRemove ?? []) me.listening.delete(c)
    if (d.listening || d.listeningAdd || d.listeningRemove) this.wantListening = new Set(me.listening)
    this.gate.setManual({ muted: this.gateMuted() })
    if (!wasDeaf && this.deafened()) this.silenceAll()
  }

  // ─── voice in ───────────────────────────────────────────────────────────

  private onVoice(v: IncomingVoice): void {
    if (this.deafened()) return
    if (this.local.get(v.sender)?.muted) return
    const epoch = this.syncEpoch
    const f = { type: DGRAM_TYPE_VOICE, context: v.context, sender: v.sender, seq: v.seq, terminator: v.terminator, body: v.body }
    void this.e2ee.open(v.pos ? { ...f, pos: v.pos } : f).then((o) => {
      // Dropped (no key, forged, replayed), or the world moved on meanwhile.
      if (!o || epoch !== this.syncEpoch || this.deafened() || this.local.get(v.sender)?.muted) return
      this.onOpened(v, o.opus, o.pos)
    })
  }

  /** A voice frame that decrypted and authenticated. */
  private onOpened(v: IncomingVoice, opus: Uint8Array, pos: Position | undefined): void {
    this.speakers.receive(v.sender, { seq: v.seq, payload: opus, terminator: v.terminator })
    if (v.sender !== this.self) {
      // Decryption is asynchronous, so a spurt's last frame can come out
      // after its terminator: it still plays, but does not light the
      // indicator again.
      // (A new spurt may start at any seq: only frames within a second of
      // the terminator are taken for stragglers.)
      const end = this.spurtEnd.get(v.sender)
      if (v.terminator) {
        this.spurtEnd.set(v.sender, { seq: v.seq, at: this.now() })
        this.talkOff(v.sender)
      } else if (end === undefined || !seqBefore(v.seq, end.seq) || this.now() - end.at > 1000) {
        this.spurtEnd.delete(v.sender)
        this.talkOn(v.sender, contextName(v.context) ?? 'normal')
      }
    }
    if (pos) {
      this.pendingPositions.set(v.sender, pos)
      if (this.positionsTimer === null) {
        this.positionsTimer = setTimeout(() => this.flushPositions(), this.positionsBatchMs)
      }
    }
  }

  private flushPositions(): void {
    this.positionsTimer = null
    if (this.pendingPositions.size === 0) return
    const out = [...this.pendingPositions].map(([session, p]) => ({ session, x: p.x, y: p.y, z: p.z }))
    this.pendingPositions.clear()
    this.emit('positions', out)
  }

  private talkOn(session: SessionId, ctx: VoiceContext): void {
    const cur = this.talking.get(session)
    if (cur) clearTimeout(cur.timer)
    const timer = setTimeout(() => this.talkOff(session), this.talkTimeoutMs)
    this.talking.set(session, { ctx, timer })
    if (!cur || cur.ctx !== ctx) this.emit('talking', { session, on: true, ctx })
  }

  private talkOff(session: SessionId): void {
    const cur = this.talking.get(session)
    if (!cur) return
    clearTimeout(cur.timer)
    this.talking.delete(session)
    this.emit('talking', { session, on: false, ctx: cur.ctx })
  }

  /** Deafened: drop everything buffered and everyone's talking state. */
  private silenceAll(): void {
    this.speakers.resetAll()
    this.share.silence()
    for (const id of [...this.talking.keys()]) this.talkOff(id)
  }

  // ─── stats ──────────────────────────────────────────────────────────────

  private voiceQuality(): { lost: number; late: number; reordered: number } {
    let lost = 0
    let late = 0
    for (const s of Object.values(this.speakers.stats())) {
      lost += s.lost
      late += s.late
    }
    return { lost, late, reordered: 0 }
  }

  stats(): EngineStats {
    const l = this.net.linkStats()
    const out: EngineStats = {
      transport: this.net.path(),
      connected: this.net.status().phase === 'connected',
      datagramsSent: l.datagramsSent,
      datagramsRecv: l.datagramsRecv,
      framesEncoded: this.framesEncoded,
      gateOpen: this.gateOpen,
      inputDb: this.inputDb,
      gainDb: this.lastGainDb,
      thresholdDb: this.auto ? this.auto.thresholdDb : this.gateCfg.thresholdDb,
      rnnoise: this.denoiserKind === 'rnnoise',
      deepfilter: this.denoiserKind === 'deepfilter',
      fallbackStream: l.fallbackStream,
      speakers: this.speakers.stats(),
      e2ee: this.e2ee.stats(),
    }
    if (this.auto) out.noiseDb = this.auto.noiseDb
    if (l.rttMs !== undefined) out.rttMs = l.rttMs
    const why = this.net.fallbackReason()
    if (why !== undefined) out.fallbackReason = why
    if (l.voiceRttMs !== undefined) out.voiceRttMs = l.voiceRttMs
    return out
  }

  /** Display name of a session (for the playback worklet's processorOptions). */
  nameOf(session: SessionId): string {
    return this.names.get(session) ?? ''
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.statsTimer !== null) clearInterval(this.statsTimer)
    if (this.positionsTimer !== null) clearTimeout(this.positionsTimer)
    for (const t of this.talking.values()) clearTimeout(t.timer)
    this.talking.clear()
    this.share.dispose()
    this.camera.dispose()
    this.net.dispose()
    this.e2ee.dispose()
    this.encoder?.close()
    this.denoiser?.destroy()
    this.denoiser = null
    this.denoiserKind = null
    this.speakers.dispose()
    if (this.capture) {
      this.capture.postMessage({ t: 'dispose' } satisfies CaptureIn)
      this.capture.onmessage = null
      this.capture.close()
    }
  }
}

/** Whether this scope can decode camera video: VideoDecoder and OffscreenCanvas (what watching needs). */
function cameraDecodable(): boolean {
  const g = globalThis as { VideoDecoder?: unknown; OffscreenCanvas?: unknown }
  return typeof g.VideoDecoder === 'function' && typeof g.OffscreenCanvas === 'function'
}
