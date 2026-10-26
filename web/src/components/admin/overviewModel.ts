// The Overview's wording, from what the client really knows: ServerConfig,
// GET /api/v1/info, GET /healthz (same origin only: it has no CORS) and
// UserStats. Pure, tested in overviewModel.test.ts.

import type { SessionTransport, UserStats } from '../../contracts/domain'
import type { TransportPath } from '../../contracts/engine'
import type { ServerInfo } from '../../net/info'

/** "3 d 4 h", "2 h 5 min", "12 min", "40 s". */
export function formatUptime(secs: number): string {
  const s = Math.max(0, Math.floor(secs))
  const d = Math.floor(s / 86_400)
  const h = Math.floor((s % 86_400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d) return h ? `${d} d ${h} h` : `${d} d`
  if (h) return m ? `${h} h ${m} min` : `${h} h`
  if (m) return `${m} min`
  return `${s} s`
}

export function whoCanJoin(registeredOnly: boolean, passwordRequired: boolean | undefined): string {
  const who = registeredOnly ? 'Registered users only' : 'Anyone with the address'
  return passwordRequired ? `${who}, with the server password` : who
}

/** What the server offers, and what this session uses. */
export function transportText(info: Pick<ServerInfo, 'relayUrl'> | null, yours: TransportPath | undefined): string {
  const offered = info ? (info.relayUrl ? 'WebTransport (QUIC), WebSocket fallback' : 'WebTransport (QUIC)') : ''
  const you = yours === 'relay' ? 'you are on the WebSocket relay' : yours === 'quic' ? 'you are on QUIC' : ''
  return [offered, you].filter(Boolean).join('; ') || '—'
}

/** "self-signed, pinned by hash · valid until …" / "CA-signed · valid until …". */
export function certificateText(info: Pick<ServerInfo, 'certHashes' | 'certNotAfter'>, formatDate: (ms: number) => string): string {
  const kind = info.certHashes.length ? 'Self-signed, pinned by hash' : 'CA-signed'
  return info.certNotAfter !== undefined && Number.isFinite(info.certNotAfter) ? `${kind} · valid until ${formatDate(info.certNotAfter)}` : kind
}

/** Round trip to the server as the server measured it (QUIC), else as the client reported it; undefined when neither. */
export function pingMs(st: Pick<UserStats, 'fromServer' | 'fromClient'> | undefined): number | undefined {
  if (!st) return undefined
  if (st.fromServer && st.fromServer.quicRttUs > 0) return Math.round(st.fromServer.quicRttUs / 1000)
  if (st.fromClient && st.fromClient.rttMs > 0) return Math.round(st.fromClient.rttMs)
  return undefined
}

/** "12 of 50 places in use" and the bar's fraction (0..1); no limit gives no bar. */
export function load(online: number, max: number): { label: string; fraction: number | null } {
  if (max <= 0) return { label: `${online} online, no limit`, fraction: null }
  return { label: `${online} of ${max} places in use`, fraction: Math.min(1, online / max) }
}

/** The Online now table's Transport cell for one session. */
export function sessionTransportText(t: SessionTransport | undefined): string {
  return t === 'quic' ? 'WebTransport' : t === 'relay' ? 'WebSocket' : t === 'classic' ? 'Classic (TCP/UDP)' : '—'
}
