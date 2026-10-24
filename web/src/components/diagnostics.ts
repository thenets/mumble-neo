import type { EngineStats } from '../contracts/engine'

/**
 * The diagnostics bar's text for one stats report (the share part is added by
 * the caller). It names the path the session really rides ("quic" or
 * "relay (TCP)") and, on the relay, why QUIC was not used.
 */
export function diagnosticsLine(stats: EngineStats): string {
  const path = stats.transport === 'relay' ? 'relay (TCP)' : 'quic'
  return (
    `${path}${stats.fallbackStream ? ' (stream fallback)' : ''} · ${stats.connected ? 'connected' : 'disconnected'} · ` +
    `sent ${stats.datagramsSent} · received ${stats.datagramsRecv} · encoded ${stats.framesEncoded} · ` +
    `rtt ${stats.rttMs !== undefined ? Math.round(stats.rttMs) : '—'} ms · ` +
    `voice rtt ${stats.voiceRttMs !== undefined ? Math.round(stats.voiceRttMs) : '—'} ms · ` +
    `speakers ${Object.keys(stats.speakers).length}` +
    (stats.transport === 'relay' && stats.fallbackReason ? ` · why not QUIC: ${stats.fallbackReason}` : '')
  )
}
