// The Engine is everything below the UI: WebTransport session, framing,
// identity, Opus encode/decode, jitter buffers, talking detection and stats.
// The real one runs in a Worker (engine/engine.worker.ts) behind a
// main-thread RPC proxy (engine/client.ts); contracts/fakeEngine.ts is a
// scripted stand-in so the UI can be built without a server. UI code depends
// on this interface only.

import type { ClientCommand, CommandError, CommandResult } from './commands'
import type { ClientError } from './errors'
import type { ChannelId, ServerEvent, SessionId, Vec3, VoiceContext } from './domain'

export type ConnectionStatus =
  | { phase: 'idle'; error?: ClientError }
  | { phase: 'fetching-info' | 'connecting' | 'authenticating' | 'syncing'; attempt: number }
  | { phase: 'connected'; session: SessionId }
  /** Only after a first successful sync; retryAt is ms since epoch. */
  | { phase: 'reconnecting'; attempt: number; retryAt: number; lastError: ClientError }
  /** The browser cannot run the client; missing lists e.g. 'WebTransport', 'AudioWorklet'. */
  | { phase: 'unsupported'; missing: string[] }

export type ConnectionPhase = ConnectionStatus['phase']

export interface ConnectOptions {
  /** host:port of the server; default location.host. */
  address?: string
  name: string
  password?: string
  /** Channel to rejoin after sync (the client re-applies it). */
  lastChannel?: ChannelId
  /** One-time admin bootstrap token. */
  adminToken?: string
  /** Account link code from another browser. */
  linkCode?: string
  /** Access tokens (#token groups). */
  tokens?: string[]
}

export type GateMode = 'vad' | 'ptt' | 'ptt-mute'

export interface GateConfig {
  mode: GateMode
  /** VAD open threshold, dBFS. */
  thresholdDb: number
  /** VAD hangover after the level drops, ms. */
  releaseMs: number
  /** 20 ms frames sent from before the gate opened (default 2 = 40 ms). */
  preRollFrames: number
  /** VAD opens only on frames that sound like speech (automatic audio). */
  requireVoiced?: boolean
}

/** Who removes background noise: RNNoise in the engine, the browser, or nobody. */
export type DenoiseMode = 'rnnoise' | 'browser' | 'off'

/** How captured audio is processed before the gate. */
export interface CaptureConfig {
  /**
   * Automatic audio: RNNoise, plus gain, open threshold and release from the
   * engine's own analysis of the mic. The gate's threshold and release and
   * the gain/denoise below are then ignored (gainDb is only where it starts).
   */
  auto: boolean
  /** Input gain, dB. With auto, the gain learned for this device, used when the analysis starts over. */
  gainDb: number
  /** Ignored with auto (always RNNoise, the browser's if it cannot load). */
  denoise: DenoiseMode
  /** The input device ('' = default). A change starts the automatic analysis over. */
  device: string
}

export interface TransmitState {
  /** Push-to-talk key held. */
  pttDown?: boolean
  /** Voice target for outgoing audio: 0 normal, 1..30 VoiceTarget, 31 loopback. */
  target?: number
  selfMute?: boolean
  /** Implies selfMute. */
  selfDeaf?: boolean
}

export interface LocalUserSettings {
  /** Linear gain, 1 = unchanged. */
  volume?: number
  /** Locally muted (not sent to the server). */
  muted?: boolean
}

export interface PositionUpdate {
  pos: Vec3
  /** Plugin context; positions are only shared between equal contexts. */
  context: string
  identity: string
}

export type BlobKind = 'avatar' | 'comment' | 'description' | 'attachment'

export interface IdentityInfo {
  /** Lowercase hex SHA-256 of the SPKI. */
  fingerprint: string
  /** When the key pair was created (ms since epoch). */
  created: number
  /** In memory only (IndexedDB unavailable): a new identity on every page load. */
  temporary?: boolean
}

export interface SpeakerStats {
  framesDecoded: number
  lost: number
  late: number
  concealedMs: number
  bufferedMs: number
  targetMs: number
  underruns: number
}

/** Also published as window.__mumbleNeo.stats (see api.ts). */
export interface DeviceSettings {
  inputDeviceId: string
  outputDeviceId: string
  /** The browser's AGC; off whatever this says while automatic audio is on. */
  autoGain: boolean
  /** The browser's echo cancellation (default on); on whatever this says while automatic audio is on. */
  echoCancellation?: boolean
}

export interface PlayoutSettings {
  /** Jitter buffer bounds, ms. */
  minMs: number
  maxMs: number
}

export interface EngineStats {
  transport: 'webtransport'
  connected: boolean
  /** Control stream Ping round trip, ms. */
  rttMs?: number
  /** Datagram ping round trip, ms. */
  voiceRttMs?: number
  datagramsSent: number
  datagramsRecv: number
  framesEncoded: number
  gateOpen: boolean
  inputDb: number
  /** Automatic audio's view of the mic (absent from engines without it). Levels after gain, dBFS. */
  thresholdDb?: number
  gainDb?: number
  noiseDb?: number
  /** RNNoise is running (false: not wanted, or it could not load). */
  rnnoise?: boolean
  /** Voice is using the fallback stream instead of datagrams. */
  fallbackStream?: boolean
  speakers: Record<SessionId, SpeakerStats>
}

export interface EngineEvents {
  status: ConnectionStatus
  event: ServerEvent
  /** Edge-triggered: a session started or stopped being heard. */
  talking: { session: SessionId; on: boolean; ctx: VoiceContext }
  /** Positions of speakers sharing your plugin context. */
  positions: { session: SessionId; x: number; y: number; z: number }[]
  /** The engine needs a playback worklet for this session: create one and attachSpeakerPort. */
  needSpeaker: { session: SessionId }
  /** The playback worklet for this session can be disconnected. */
  releaseSpeaker: { session: SessionId }
  /**
   * Microphone level, ~20 per second while capturing: after noise removal
   * and gain, so it is what the gate sees. The rest is optional so simpler
   * emitters need not fill it: the gate threshold in force, the gain, the
   * noise floor (after gain), and whether the frame sounds like speech.
   */
  level: { db: number; clip: boolean; open: boolean; thresholdDb?: number; gainDb?: number; noiseDb?: number; voiced?: boolean }
  /** Automatic audio moved the gain for `device` by a dB or more (at most every 10 s): remember it. */
  autoGain: { device: string; gainDb: number }
  /** Whether RNNoise could be loaded, once per attempt to load it; false asks for the browser's noise suppression. */
  denoiser: { available: boolean }
  /** About once per second. */
  stats: EngineStats
  /**
   * Re-applying your own state after a (re)connect failed for one part
   * (self mute/deaf, plugin context, a listen, tokens, the last channel).
   * `what` is a short human description, e.g. 'Listening to “Games” again'.
   */
  restoreFailed: { what: string; error: CommandError }
}

export interface Engine {
  /** Start connecting (no-op if already connecting/connected). Progress arrives as 'status'. */
  connect(o: ConnectOptions): void
  /** Close the session and stop reconnecting. */
  disconnect(): void
  /** Skip the backoff wait while reconnecting. */
  retryNow(): void
  /** Send a request; never rejects. */
  send<C extends ClientCommand>(cmd: C): Promise<CommandResult<C>>

  setGate(cfg: GateConfig): void
  /** Noise removal, gain and automatic audio. */
  setCapture(cfg: CaptureConfig): void
  setTransmit(t: TransmitState): void
  setLocal(session: SessionId, v: LocalUserSettings): void
  /** null stops sending positions. */
  setPosition(p: PositionUpdate | null): void
  /** Listener orientation for positional audio (wire axes: x right, y up, z forward). */
  setOrientation(forward: Vec3, up: Vec3): void
  /** Microphone/output device, AGC and echo cancellation; applied live (reopens the mic if the input changed). */
  setDevices(d: DeviceSettings): void
  /** Jitter buffer bounds for every speaker (PlaybackIn 'config'). */
  setPlayout(p: PlayoutSettings): void

  /** Hand over the MessagePort of a 'neo-playback' worklet node for session. */
  attachSpeakerPort(session: SessionId, port: MessagePort): void
  /** Hand over the MessagePort of the 'neo-capture' worklet node. */
  attachCapturePort(port: MessagePort): void

  fetchBlob(hash: Uint8Array): Promise<Blob>
  /** Upload and apply a blob; resolves with its SHA-256. targetId: channel for 'description', session for another user's avatar/comment. */
  putBlob(kind: BlobKind, bytes: Uint8Array, mime: string, targetId?: number): Promise<Uint8Array>

  /** The browser identity (created on first use). */
  getIdentity(): Promise<IdentityInfo>

  /** Subscribe; returns the unsubscribe function. */
  on<K extends keyof EngineEvents>(k: K, f: (e: EngineEvents[K]) => void): () => void
  /** Current status (the last 'status' event). */
  status(): ConnectionStatus
  /** Tear down everything (worker included). The engine is unusable afterwards. */
  dispose(): void
}
