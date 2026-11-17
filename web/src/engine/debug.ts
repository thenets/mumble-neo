// window.__mumbleNeo: the test/debug hook the browser e2e suites read
// (contracts/api.ts DebugHook). Refreshed on every stats event (about once a
// second) and on every phase change. Main thread only. This is the hook's only
// writer: engine/client.ts installs it for the real engine, state/bind.ts for
// the fake one. Its `ui` part comes from update/controller.ts, which also
// patches it in place between publishes (the join form has no stats).

import type { DebugCamera, DebugHook, DebugShare } from '../contracts/api'
import type { Engine, EngineStats } from '../contracts/engine'
import { uiDebug } from '../update/controller'

/** The screen sharing half of the hook: data refreshed on publish, plus controls. */
export type ShareDebugSource = () => DebugShare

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
      transport: s?.transport ?? 'quic',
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
  if (s?.fallbackReason !== undefined) out.stats.fallbackReason = s.fallbackReason
  if (s?.gainDb !== undefined) out.stats.gainDb = s.gainDb
  if (s?.thresholdDb !== undefined) out.stats.thresholdDb = s.thresholdDb
  if (s?.noiseDb !== undefined) out.stats.noiseDb = s.noiseDb
  if (s?.rnnoise !== undefined) out.stats.rnnoise = s.rnnoise
  if (s?.deepfilter !== undefined) out.stats.deepfilter = s.deepfilter
  if (s?.rttMs !== undefined) out.stats.rttMs = s.rttMs
  if (s?.voiceRttMs !== undefined) out.stats.voiceRttMs = s.voiceRttMs
  // Counters only: EngineStats.e2ee never carries key material.
  if (s?.e2ee) out.stats.e2ee = { ...s.e2ee, streams: { ...s.e2ee.streams } }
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
    if (sp.levelDb !== undefined) out.speakers[Number(id)]!.levelDb = sp.levelDb
  }
  return out
}

/** Publish window.__mumbleNeo for engine; returns the uninstall function. */
export function installDebugHook(
  engine: Engine,
  version: string,
  target: { __mumbleNeo?: DebugHook } = window,
  share?: ShareDebugSource,
  camera?: () => DebugCamera,
): () => void {
  let fingerprint = ''
  let stats: EngineStats | null = null
  let phase = engine.status().phase
  // The viewer side's last shareStats: fps, bitrate, size, keyframes per watched share.
  let incoming: DebugShare['incoming'] = {}
  const publish = () => {
    const hook = debugSnapshot(phase, version, fingerprint, stats)
    if (share) hook.share = { ...share(), incoming }
    if (camera) hook.camera = camera()
    hook.ui = uiDebug()
    target.__mumbleNeo = hook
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
    engine.on('shareStats', (ev) => {
      incoming = ev.incoming
      if (share) publish()
    }),
    engine.on('localShare', () => {
      if (share) publish()
    }),
    engine.on('localCamera', () => {
      if (camera) publish()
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
