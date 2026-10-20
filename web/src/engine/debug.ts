// window.__mumbleNeo: the test/debug hook the browser e2e suites read
// (contracts/api.ts DebugHook). Refreshed on every stats event (about once a
// second) and on every phase change. Main thread only. This is the hook's only
// writer: engine/client.ts installs it for the real engine, state/bind.ts for
// the fake one.

import type { DebugHook } from '../contracts/api'
import type { Engine, EngineStats } from '../contracts/engine'

export function debugSnapshot(
  phase: DebugHook['phase'],
  version: string,
  fingerprint: string,
  stats: EngineStats | null,
): DebugHook {
  const s = stats
  const out: DebugHook = {
    phase,
    version,
    identity: { fingerprint },
    stats: {
      transport: 'webtransport',
      connected: s?.connected ?? false,
      datagramsSent: s?.datagramsSent ?? 0,
      datagramsRecv: s?.datagramsRecv ?? 0,
      framesEncoded: s?.framesEncoded ?? 0,
      gateOpen: s?.gateOpen ?? false,
      inputDb: s?.inputDb ?? -100,
      fallbackStream: s?.fallbackStream ?? false,
    },
    speakers: {},
  }
  if (s?.gainDb !== undefined) out.stats.gainDb = s.gainDb
  if (s?.thresholdDb !== undefined) out.stats.thresholdDb = s.thresholdDb
  if (s?.noiseDb !== undefined) out.stats.noiseDb = s.noiseDb
  if (s?.rnnoise !== undefined) out.stats.rnnoise = s.rnnoise
  if (s?.rttMs !== undefined) out.stats.rttMs = s.rttMs
  if (s?.voiceRttMs !== undefined) out.stats.voiceRttMs = s.voiceRttMs
  for (const [id, sp] of Object.entries(s?.speakers ?? {})) {
    out.speakers[Number(id)] = {
      framesDecoded: sp.framesDecoded,
      lost: sp.lost,
      late: sp.late,
      concealedMs: sp.concealedMs,
      bufferedMs: sp.bufferedMs,
      targetMs: sp.targetMs,
      underruns: sp.underruns,
    }
  }
  return out
}

/** Publish window.__mumbleNeo for engine; returns the uninstall function. */
export function installDebugHook(
  engine: Engine,
  version: string,
  target: { __mumbleNeo?: DebugHook } = window,
): () => void {
  let fingerprint = ''
  let stats: EngineStats | null = null
  let phase = engine.status().phase
  const publish = () => {
    target.__mumbleNeo = debugSnapshot(phase, version, fingerprint, stats)
  }
  const offs = [
    engine.on('status', (s) => {
      if (s.phase !== phase) {
        phase = s.phase
        if (phase !== 'connected') stats = stats ? { ...stats, connected: false } : null
        publish()
      }
    }),
    engine.on('stats', (s) => {
      stats = s
      phase = engine.status().phase
      publish()
    }),
  ]
  engine
    .getIdentity()
    .then((id) => {
      fingerprint = id.fingerprint
      publish()
    })
    .catch(() => undefined)
  publish()
  return () => {
    for (const off of offs) off()
  }
}
