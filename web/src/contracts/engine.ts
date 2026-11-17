// The Engine is everything below the UI: WebTransport session, framing,
// identity, Opus encode/decode, jitter buffers, talking detection and stats.
// The real one runs in a Worker (engine/engine.worker.ts) behind a
// main-thread RPC proxy (engine/client.ts); contracts/fakeEngine.ts is a
// scripted stand-in so the UI can be built without a server. UI code depends
// on this interface only.

import type { CameraViewCap, ClientCommand, CommandError, CommandResult, ScreenShareUpdateCommand, ScreenShareWatchCommand } from './commands'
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
  /**
   * Debug: dial only this path (the page's ?transport=quic|relay). Default:
   * QUIC first, the relay as the fallback.
   */
  transport?: TransportPath
  /**
   * This page's UI build id (web/src/update/), set only when address is the
   * page's own server. Every attempt then compares it with the info's "ui"
   * and, when they differ, stops with a non-retriable 'ui-outdated' instead of
   * joining with stale code; the page reloads.
   */
  uiBuild?: string
  /** A server ui id not to stop for (the loop guard: reloading did not help). */
  uiIgnore?: string
  /**
   * Debug: false leaves "camera-v1" out of Hello (the page's ?camera=0), as
   * a client that knows nothing of cameras. Default: sent when the browser
   * can decode camera video.
   */
  camera?: boolean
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

/** Who removes background noise: RNNoise or DeepFilterNet in the engine, the browser, or nobody. */
export type DenoiseMode = 'rnnoise' | 'deepfilter' | 'browser' | 'off'

/** The engine's own noise removers. */
export type DenoiserKind = 'rnnoise' | 'deepfilter'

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
  /**
   * Ignored with auto (always RNNoise, the browser's if it cannot load).
   * DeepFilterNet falls back to RNNoise where it cannot load or is too slow.
   */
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

/** How far a blob upload or download has got: bytes moved of the blob's size (mime: a download's type, once its header arrived). */
export interface BlobProgress {
  done: number
  total: number
  mime?: string
}

/**
 * Optional for fetchBlob / putBlob: progress as the bytes move (an upload's
 * written in chunks, a download's read in chunks; done === total on an
 * upload means every byte is out and the server's answer is awaited), and a
 * signal that cancels the transfer (the promise rejects with an AbortError).
 */
export interface BlobTransferOptions {
  onProgress?: (p: BlobProgress) => void
  signal?: AbortSignal
}

/** Why the microphone could not be opened (getUserMedia's error, classified). */
export type MicProblem = 'denied' | 'no-device' | 'in-use' | 'other'

/** The microphone as the engine last saw it. 'failed' leaves you listen-only until retryMic or a permission change opens it. */
export interface MicStatus {
  state: 'off' | 'opening' | 'open' | 'failed'
  problem?: MicProblem
  /** The browser's own message, for the console and diagnostics. */
  message?: string
  /** navigator.permissions' answer for 'microphone', where the browser has one. */
  permission?: 'granted' | 'denied' | 'prompt'
}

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
  /** Automatic playback's gain on this speaker, dB; absent while it is off. */
  levelDb?: number
}

/** Also published as window.__mumbleNeo.stats (see api.ts). */
export interface DeviceSettings {
  inputDeviceId: string
  outputDeviceId: string
  /** The browser's AGC; off whatever this says while automatic audio is on. */
  autoGain: boolean
  /** The browser's echo cancellation (default on); on whatever this says while automatic audio is on. */
  echoCancellation?: boolean
  /** Everything you hear, scaled (1 = as is; default 1). */
  outputVolume?: number
}

export interface PlayoutSettings {
  /** Jitter buffer bounds, ms. */
  minMs: number
  maxMs: number
  /** Remove noise from each remote voice with its own RNNoise (audio/outputAuto.ts). Default off. */
  denoise?: boolean
  /** Bring every remote voice to the same loudness (audio/outputAuto.ts PlaybackLevel). Default off. */
  level?: boolean
}

/** Which path the session rides: QUIC (WebTransport, UDP) or the WebSocket relay (TCP). */
export type TransportPath = 'quic' | 'relay'

export interface EngineStats {
  /** The live (or last) session's path. */
  transport: TransportPath
  /**
   * On the relay: why not QUIC (the QUIC attempt's error, "not ready after
   * 2.5 s", no WebTransport in this browser, or forced by ?transport=relay).
   */
  fallbackReason?: string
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
  /** DeepFilterNet is running (false: not wanted, or it could not load or keep up). */
  deepfilter?: boolean
  /** Voice is using the fallback stream instead of datagrams. */
  fallbackStream?: boolean
  speakers: Record<SessionId, SpeakerStats>
  /** End-to-end encryption counters (the real engine only; never key material). */
  e2ee?: E2eeStats
}

/** End-to-end encryption counters (docs/e2ee.md section 9; e2ee/e2ee.ts). */
export interface E2eeStats {
  peersVerified: number
  peersFailed: number
  rekeys: number
  keysSent: number
  keysRefused: number
  keysReceived: number
  keysRejected: number
  keyRequestsSent: number
  keyRequestsAnswered: number
  framesSealed: number
  framesOpened: number
  authFailed: number
  replayed: number
  wrongContext: number
  badPacket: number
  noKey: number
  held: number
  /** Per own stream (0 your channel, 1..30 voice targets, 31 loopback, 32 share audio): the key in use and how many sessions hold it. */
  streams: Record<number, { keyId: number; audience: number }>
}

/** What this browser can do with screen shares (WebCodecs VP9 probe). */
export interface ShareSupport {
  /** Can capture and encode: may start a share. */
  encode: boolean
  /** Can decode: may watch shares. */
  decode: boolean
  /** Why encode or decode is false, for a tooltip. */
  reason?: string
}

/**
 * How a share spends its bitrate (docs/protocol.md section 9):
 * 'quality': at most 5 fps, every bit on sharpness (text, code, slides);
 * 'fast': 30 fps on an even frame clock (video, scrolling, games).
 */
export type ShareMode = 'quality' | 'fast'

export interface ShareStartOptions {
  /** Ask the browser for tab/system audio along with the screen. */
  audio: boolean
  /** Default 'fast'. */
  mode?: ShareMode
}

/** Your own outgoing share. */
export type LocalShareState =
  | { phase: 'idle'; error?: string }
  /** Picking a screen (getDisplayMedia open) or waiting for ScreenShareStarted. */
  | { phase: 'starting' }
  | {
      phase: 'live'
      shareId: number
      width: number
      height: number
      framerate: number
      mode: ShareMode
      /** Share audio is being sent right now. */
      hasAudio: boolean
      /** The capture has an audio track, so share audio can be turned on. */
      audioCaptured: boolean
    }

/** One share's video pipeline, sender or viewer side. */
export interface ShareStats {
  /** The sharer. */
  session: SessionId
  fps: number
  /** Video bits per second over the last second. */
  bitrate: number
  /** Frames dropped (encoder backpressure, invalid or late frames) since start. */
  dropped: number
  width: number
  height: number
  /** Keyframes sent or received since start. */
  keyframes: number
  /** Watching: the layer being received (index into ScreenShareInfo.layers); width/height are its size. */
  layer?: number
  /** Sharing: each layer you send, largest first. */
  layers?: ShareLayerStats[]
}

/** One layer of your outgoing share. */
export interface ShareLayerStats {
  width: number
  height: number
  fps: number
  /** Bits per second over the last second. */
  bitrate: number
  /** Not being sent: paused by the rate controller under uplink congestion. */
  paused: boolean
}

// ─── camera video (docs/protocol.md section 12) ─────────────────────────────

/**
 * A camera quality preset: as the sender's cap ("Camera quality", the most
 * you send) or the viewer's ("Incoming video quality", the most you get).
 * The numbers are in video/cameraPlan.ts.
 */
export type CameraQuality = 'auto' | 'high' | 'mid' | 'low' | 'verylow'

/** What this browser can do with cameras. */
export interface CameraSupport {
  /** Can capture (getUserMedia) and encode VP9: may turn the camera on. */
  encode: boolean
  /** Can decode VP9 off the main thread: sees other people's cameras. */
  decode: boolean
  /** Why encode or decode is false, for a tooltip. */
  reason?: string
}

export interface CameraStartOptions {
  /** The video input device ('' = the browser's default). */
  device?: string
  /** The sender's cap (default 'auto'). */
  quality?: CameraQuality
}

/** Your own camera. */
export type LocalCameraState =
  | { phase: 'idle'; error?: string }
  /** Opening the camera, or waiting for CameraStarted (also while restarting after a reconnect). */
  | { phase: 'starting' }
  | {
      phase: 'live'
      shareId: number
      /** Declared size and frame rate of the step being sent. */
      width: number
      height: number
      framerate: number
      quality: CameraQuality
      /** The device actually open ('' unknown). */
      device: string
    }

/** A MediaStream, typed structurally so worker code can import this file (the UI uses it as one). */
export interface CameraPreviewStream {
  readonly id: string
  readonly active: boolean
}

/** One camera the UI wants shown, with the most it wants of it. */
export interface CameraWatchEntry {
  session: SessionId
  cap: CameraViewCap
}

/** An HTMLCanvasElement, typed structurally so worker code can import this file. */
export interface ShareCanvas {
  transferControlToOffscreen(): OffscreenCanvas
}

export interface ShareVolume {
  /** Linear gain, 1 = unchanged, 0..2. */
  volume?: number
  /** Locally muted; the subscription stays. */
  muted?: boolean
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
  /**
   * Whether a noise remover could be loaded, once per attempt to load it.
   * RNNoise unavailable asks for the browser's noise suppression; DeepFilterNet
   * unavailable (or dropped for being too slow) means RNNoise stands in.
   */
  denoiser: { kind: DenoiserKind; available: boolean }
  /** About once per second. */
  stats: EngineStats
  /**
   * Re-applying your own state after a (re)connect failed for one part
   * (self mute/deaf, plugin context, a listen, tokens, the last channel).
   * `what` is a short human description, e.g. 'Listening to “Games” again'.
   */
  restoreFailed: { what: string; error: CommandError }
  /** Your own share changed phase. */
  localShare: LocalShareState
  /** About once per second while sharing or watching. */
  shareStats: { outgoing?: ShareStats; incoming: Record<SessionId, ShareStats> }
  /** The microphone opened, failed (denied, no device, in use) or closed. */
  mic: MicStatus
  /** Your own camera changed phase (the self preview: Engine.cameraPreview()). */
  localCamera: LocalCameraState
  /** About once per second while your camera is on or you watch one. */
  cameraStats: { outgoing?: ShareStats; incoming: Record<SessionId, ShareStats> }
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

  fetchBlob(hash: Uint8Array, o?: BlobTransferOptions): Promise<Blob>
  /** Upload and apply a blob; resolves with its SHA-256. targetId: channel for 'description', session for another user's avatar/comment. */
  putBlob(kind: BlobKind, bytes: Uint8Array, mime: string, targetId?: number, o?: BlobTransferOptions): Promise<Uint8Array>

  /** The microphone's state (the last 'mic' event). */
  micStatus(): MicStatus
  /** Ask for the microphone again (after a refusal, a missing device, or one in use). */
  retryMic(): void

  /** Probe WebCodecs VP9 support (cached after the first call). */
  shareSupport(): Promise<ShareSupport>
  /**
   * Ask the browser for a screen (getDisplayMedia) and start sharing it.
   * Progress arrives as 'localShare'. Resolves once live, or with an error
   * message (picker cancelled, refused by the server, unsupported).
   */
  startShare(o: ShareStartOptions): Promise<{ ok: true } | { ok: false; error: string }>
  /** End your share (no-op when not sharing). */
  stopShare(): void
  /** Turn share audio on or off mid-share (needs a capture with audio). */
  setShareAudio(on: boolean): Promise<CommandResult<ScreenShareUpdateCommand>>
  /**
   * Switch a live share to another mode: the share starts again with the
   * new frame rate (a new ScreenShareStart; viewers keep watching).
   */
  setShareMode(mode: ShareMode): Promise<{ ok: true } | { ok: false; error: string }>
  /** Subscribe to a sharer in your channel. Video goes to the canvas from attachShareCanvas. */
  watch(session: SessionId): Promise<CommandResult<ScreenShareWatchCommand>>
  /** Unsubscribe and tear the decoder down. */
  unwatch(session: SessionId): void
  /**
   * Render a watched share into this canvas. The engine takes it over
   * (transferControlToOffscreen), so pass a fresh canvas element each time;
   * a later call for the same session replaces the previous canvas.
   */
  attachShareCanvas(session: SessionId, canvas: ShareCanvas): void
  /** Local playback of a sharer's share audio (independent of their voice volume). */
  setShareVolume(session: SessionId, v: ShareVolume): void

  /** What this browser can do with cameras (cached after the first call). */
  cameraSupport(): Promise<CameraSupport>
  /**
   * Open the camera (getUserMedia) and start sending it. Progress arrives as
   * 'localCamera'. Resolves once live, or with an error message (permission
   * denied, no camera, refused by the server, unsupported).
   */
  startCamera(o: CameraStartOptions): Promise<{ ok: true } | { ok: false; error: string }>
  /** Turn the camera off and release the device (no-op when off). */
  stopCamera(): void
  /** Change the sender's cap; while live the camera starts again under it (viewers keep watching). */
  setCameraQuality(q: CameraQuality): Promise<{ ok: true } | { ok: false; error: string }>
  /** Switch to another camera while live (no-op when off). */
  setCameraDevice(device: string): Promise<{ ok: true } | { ok: false; error: string }>
  /** Your camera's local stream for the self preview (never sent through the server), or null when off. */
  cameraPreview(): CameraPreviewStream | null
  /**
   * The cameras to receive, each with its cap: the whole set (replaces the
   * previous one). The engine subscribes, unsubscribes and changes caps with
   * batched CameraWatch requests, and draws each into its canvas.
   */
  setCameraWatch(entries: CameraWatchEntry[]): void
  /** Draw session's camera into this canvas (taken over like attachShareCanvas; replaces the previous one). */
  attachCameraCanvas(session: SessionId, canvas: ShareCanvas): void

  /** The browser identity (created on first use). */
  getIdentity(): Promise<IdentityInfo>

  /** Subscribe; returns the unsubscribe function. */
  on<K extends keyof EngineEvents>(k: K, f: (e: EngineEvents[K]) => void): () => void
  /** Current status (the last 'status' event). */
  status(): ConnectionStatus
  /** Tear down everything (worker included). The engine is unusable afterwards. */
  dispose(): void
}
