// External surfaces: the server's HTTP JSON (GET /api/v1/info, GET /healthz;
// mirrored by server/internal/web), the page's public JS API
// (window.mumbleNeo, for positional audio and plugin data, since a browser
// cannot read games), and the test/debug hook window.__mumbleNeo that the
// browser e2e suites read.

import type { ConnectionPhase, E2eeStats, LocalCameraState, LocalShareState, ShareMode, ShareStats, SpeakerStats, TransportPath } from './engine'
import type { SessionId, User, Vec3 } from './domain'

/** GET /api/v1/info (CORS *). Fetched before every connection attempt. */
export interface InfoResponse {
  name: string
  version: string
  /** Server implementation. Older servers may omit this field. */
  backend?: 'go' | 'rust'
  /** Wire protocol major version; 1. */
  protocol: number
  webtransport: {
    /** https://host:port/neo/v1 */
    url: string
    /** Base64 SHA-256 of the DER QUIC certificates (current, next); [] with a CA cert. */
    certHashes: string[]
    /** RFC 3339. */
    certNotAfter?: string
  }
  /**
   * The WebSocket relay fallback; absent on a server without one. url is
   * relative to the info URL (resolve it, then https→wss).
   */
  relay?: { url: string }
  passwordRequired: boolean
  maxUsers: number
  /**
   * Build id of the web client this server serves (its index.html's
   * <meta name="neo-ui-build">); absent without one. A page whose own id
   * differs from its origin's is stale (web/src/update/).
   */
  ui?: string
}

/** GET /healthz. */
export interface HealthResponse {
  status: 'ok' | 'degraded'
  version: string
  commit: string
  sessions: number
  uptime_s: number
  store_ok: boolean
}

export const INFO_PATH = '/api/v1/info'
export const HEALTH_PATH = '/healthz'
/** The third-party notices of the server and this client (web/build/notices.ts; docs/licensing.md). */
export const NOTICES_PATH = '/THIRD_PARTY_NOTICES.txt'
export const PROTOCOL_MAJOR = 1

/** window.mumbleNeo: the page's public API for games, overlays and plugins. */
export interface PublicApi {
  /** Your position (metres); starts sending positional data. */
  setPosition(pos: Vec3, opts?: { forward?: Vec3; up?: Vec3; context?: string; identity?: string }): void
  clearPosition(): void
  /** Send plugin data to `to` (default: everyone in your channel). */
  sendPluginData(d: { id: string; data: Uint8Array; to?: SessionId[] }): void
  onPluginData(f: (d: { id: string; from: SessionId; data: Uint8Array }) => void): () => void
  getUsers(): readonly User[]
  on(ev: 'talking' | 'users', f: (...a: unknown[]) => void): () => void
}

/** window.__mumbleNeo: read by the e2e suites; keep field names stable. */
export interface DebugHook {
  phase: ConnectionPhase
  version: string
  identity: { fingerprint: string }
  stats: {
    /** 'quic' (WebTransport) or 'relay' (the WebSocket fallback). */
    transport: TransportPath
    /** On the relay: why not QUIC (EngineStats.fallbackReason). */
    fallbackReason?: string
    connected: boolean
    rttMs?: number
    voiceRttMs?: number
    datagramsSent: number
    datagramsRecv: number
    framesEncoded: number
    gateOpen: boolean
    inputDb: number
    /** Automatic audio (absent when the engine does not report it): gain, gate threshold, noise floor. */
    gainDb?: number
    thresholdDb?: number
    noiseDb?: number
    /** RNNoise is running in the engine. */
    rnnoise?: boolean
    /** DeepFilterNet is running in the engine. */
    deepfilter?: boolean
    /** Voice is riding the fallback stream instead of datagrams. */
    fallbackStream: boolean
    /** End-to-end encryption counters (the real engine only; never key material). */
    e2ee?: E2eeStats
  }
  speakers: Record<SessionId, SpeakerStats>
  /** Screen sharing (the real engine only). */
  share?: DebugShare
  /** Camera video (the real engine only). */
  camera?: DebugCamera
  /** The UI auto-update (web/src/update/); absent until it has started. */
  ui?: DebugUi
}

/** window.__mumbleNeo.ui: which client this page runs and what the server serves. */
export interface DebugUi {
  /** This page's build id (index.html meta); null in `vite dev` (updates off). */
  page: string | null
  /** The server's /api/v1/info "ui", last seen; null before the first check or without one. */
  server: string | null
  /** VITE_UI_TAG at build time ('' when unset): lets a test tell two builds apart. */
  tag: string
  /** 'none', 'wait' (update ready, waiting for a quiet moment), 'offer' (stale page: reload button). */
  notice: 'none' | 'wait' | 'offer'
  /** Update checks run so far. */
  checks: number
}

/** window.__mumbleNeo.share: screen sharing state and test controls. */
export interface DebugShare {
  local: LocalShareState
  /** Your outgoing share (encoder side), about once a second. */
  outgoing?: ShareStats & {
    framesEncoded: number
    /** The captured surface's size, as of the last frame (width/height: the coded size). */
    sourceWidth: number
    sourceHeight: number
    superseded: number
    targetBitrate: number
    targetFps: number
    /** 'quality' (at most 5 fps) or 'fast' (30 fps on a frame clock). */
    mode: ShareMode
    /** Bytes per encoded frame over the last second. */
    bytesPerFrame: number
    /** Frame clock slots that sent the last frame again (still screen). */
    repeated: number
    /** Frame clock slots lost to a late timer. */
    clockMissed: number
    /** Interval between frames handed to the encoder, last ~3 s: mean and standard deviation, ms. */
    sendIntervalMs: number
    sendJitterMs: number
    /** Frame clock: the timer's lateness behind each slot, standard deviation, ms (0 without a clock). */
    slotLateJitterMs: number
    /** Frame clock: the most a timestamp strayed from the slot grid, ms. */
    offGridMs: number
    shareAudioSent: number
    shareAudioDropped: number
    /** Level of the captured share audio, dBFS. */
    shareAudioDb: number
    /** Temporal layers per layer (1: none; fast shares 3 where the browser can). */
    temporalLayers: number
    /** Each layer sent, largest first (two when the share is larger than 1280x720). */
    layers: {
      width: number
      height: number
      /** Frames and bits written per second, over the last second. */
      fps: number
      bitrate: number
      targetBitrate: number
      /** Paused by the rate controller under uplink congestion. */
      paused: boolean
      keyframes: number
      framesEncoded: number
      dropped: number
      /** Streams (GOPs) opened on the layer. */
      gops: number
      /** Slots skipped because the server's cap (mirrored) could not afford them. */
      bucketSkips: number
      /** Frames dropped because the layer's encoder was still busy (CPU, not the link). */
      queueDrops: number
      /** Encode latency, encode() to its chunk, ms (smoothed). */
      encodeMs: number
    }[]
  }
  /** Watched shares as the viewer sees them. */
  incoming: Record<SessionId, ShareStats>
  /** Receive pipeline counters per watched share. */
  viewers: Record<
    SessionId,
    {
      decodeCalls: number
      framesDecoded: number
      framesRendered: number
      rejected: number
      decoderErrors: number
      /** Injected frames that reached VideoDecoder.decode() (must stay 0 for malformed ones). */
      injectedDecoded: number
      streams: number
      streamsLost: number
      waitingKey: boolean
      /** Presented on timestamps through the playout delay (shares declared at 15 fps or more). */
      paced: boolean
      /** Playout delay above the fastest recent frame, ms. */
      playoutDelayMs: number
      /** Frames skipped because a newer one was due too. */
      lateDrops: number
      /** Decoder output interval, last ~3 s: mean and standard deviation (the network's jitter), ms. */
      arrivalIntervalMs: number
      arrivalJitterMs: number
      /** Drawn frame interval, last ~3 s: mean and standard deviation, ms. */
      renderIntervalMs: number
      renderJitterMs: number
      /** Drawn frame interval, last ~3 s: median, ms. */
      renderMedianMs: number
      /** The browser's draw callbacks while a paced frame waited, last ~3 s: mean, standard deviation and median, ms. */
      callbackIntervalMs: number
      callbackJitterMs: number
      callbackMedianMs: number
      /** Of the last ~3 s of paced frames (pacedFrames): drawn before their due time (must stay 0), and decoded after it. */
      earlyDraws: number
      lateArrivals: number
      pacedFrames: number
      /** Video bytes read since watching began. */
      bytesReceived: number
      /** Date.now() of the last frame drawn; 0 before the first. */
      lastRenderAt: number
      /** Date.now() when the snapshot was taken (lastRenderAt is as of then). */
      sampledAt: number
      /** Gaps of 250 ms or more between drawn frames, newest last (at most 128): [Date.now() the gap ended, gap ms]. */
      renderGaps: [number, number][]
      /** The layer being decoded (index into ScreenShareInfo.layers; -1 before the first keyframe) and its declared size. */
      layer: number
      layerWidth: number
      layerHeight: number
      /** Frames decoded and bits received per second, over the last second. */
      fps: number
      bitrate: number
      /** Times the decoded layer changed (layerSince: the wall clock of the last change, 0: none), and decoder reconfigurations for it. */
      layerSwitches: number
      layerSince: number
      reconfigures: number
      /** Highest temporal layer id received over the last second (-1: none). */
      maxTemporal: number
    }
  >
  /** Share audio playback per sharer: local volume/mute, the gain applied, and the level before it. */
  audio: Record<SessionId, { volume: number; muted: boolean; gain: number | null; levelDb: number; framesDecoded: number }>
  /**
   * Replace getDisplayMedia for the next startShare() calls: a MediaStream
   * (cloned per share) or a canvas (captureStream(fps) per share); audio
   * adds a fake stereo tone track. null restores getDisplayMedia.
   */
  setDisplaySource(src: MediaStream | HTMLCanvasElement | null, opts?: { fps?: number; audio?: boolean; toneHz?: number }): void
  /** Feed bytes into a watched share's receive path as one frame. */
  injectFrame(
    session: SessionId,
    bytes: Uint8Array,
    opts?: { key?: boolean; live?: boolean },
  ): Promise<{ rejected: boolean; reachedDecode: boolean } | null>
  /** RGBA at points (fractions of the canvas size) of a watched share's canvas. */
  samplePixels(session: SessionId, points: [number, number][]): Promise<number[][] | null>
  /** Live share audio level for session before its gain, dBFS. */
  shareAudioLevel(session: SessionId): number
  /**
   * Send ScreenShareWatch for session straight to the server, without the
   * UI's checks (to prove the server's own refusals); the viewer is not opened.
   */
  watch(session: SessionId): Promise<{ ok: boolean; code?: string; message?: string }>
}

/** window.__mumbleNeo.camera: camera state and test controls (docs/protocol.md section 12). */
export interface DebugCamera {
  local: LocalCameraState
  /** The self preview stream is open (the device is held). */
  preview: boolean
  /** Your camera's encoder, about once a second. */
  outgoing?: {
    fps: number
    bitrate: number
    width: number
    height: number
    keyframes: number
    framesEncoded: number
    dropped: number
    targetBitrate: number
    targetFps: number
    temporalLayers: number
    /** The ladder step being sent (0 = the best the preset allows) and how many there are. */
    step: number
    steps: number
    quality: string
    layers: { width: number; height: number; fps: number; bitrate: number; targetBitrate: number; paused: boolean }[]
  }
  /** Receive pipeline counters per watched camera (the share viewers' shape). */
  viewers: DebugShare['viewers']
  /** The caps the server has applied, by camera user. */
  subscriptions: Record<SessionId, { maxShortSide: number; maxFps: number; maxBitrate: number }>
  /** CameraWatch requests sent, and cameras the server refused (left out until they change). */
  watchRequests: number
  watchRefused: number
  /** RGBA at points (fractions of the canvas size) of a watched camera's canvas. */
  samplePixels(session: SessionId, points: [number, number][]): Promise<number[][] | null>
}

declare global {
  interface Window {
    mumbleNeo?: PublicApi
    __mumbleNeo?: DebugHook
  }
}
