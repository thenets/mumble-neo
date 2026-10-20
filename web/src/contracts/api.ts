// External surfaces: the server's HTTP JSON (GET /api/v1/info, GET /healthz;
// mirrored by server/internal/web), the page's public JS API
// (window.mumbleNeo, for positional audio and plugin data, since a browser
// cannot read games), and the test/debug hook window.__mumbleNeo that the
// browser e2e suites read.

import type { ConnectionPhase, SpeakerStats } from './engine'
import type { SessionId, User, Vec3 } from './domain'

/** GET /api/v1/info (CORS *). Fetched before every connection attempt. */
export interface InfoResponse {
  name: string
  version: string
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
  passwordRequired: boolean
  maxUsers: number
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
    transport: 'webtransport'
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
    /** Voice is riding the fallback stream instead of datagrams. */
    fallbackStream: boolean
  }
  speakers: Record<SessionId, SpeakerStats>
}

declare global {
  interface Window {
    mumbleNeo?: PublicApi
    __mumbleNeo?: DebugHook
  }
}
