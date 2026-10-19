// Wave 2 (agent 10: UI core) owns this file.
//
// Wiring between one Engine and the stores, outside React:
//   engine events -> app store / talking store / level / stats / identity
//   settings      -> engine gate, devices, playout
//   local volumes -> engine.setLocal for each user, by fingerprint
//   voice-target bindings -> VoiceTarget commands (re-sent when the users
//     they name come and go, and after every sync). This is the only code
//     that sends VoiceTargetSet; the editor dialog just writes settings.
//   everything    -> window.__mumbleNeo (the e2e debug hook)

import type { VoiceTargetCommand, VoiceTargetEntry } from '../contracts/commands'
import { toastResult } from '../components/Toast'
import type { ConnectionStatus } from '../contracts/engine'
import type { AppEngine, EngineKind } from '../engineFactory'
import { getLocalVolume, localVolumeStore } from '../settings/localVolumes'
import { settingsStore, type Settings, type VoiceTargetBinding } from '../settings/store'
import { appStore, dispatch, selfUser } from './app'
import type { AppState } from './reducer'
import { identityStore, levelStore, statsStore } from './stats'
import { talking } from './talking'

/** Resolve stored bindings into the VoiceTarget commands to send now. */
export function resolveVoiceTargets(bindings: readonly VoiceTargetBinding[], s: AppState): VoiceTargetCommand[] {
  const self = selfUser(s)
  const byFingerprint = new Map<string, number>()
  for (const u of s.users.values()) if (u.fingerprint && u.session !== s.session) byFingerprint.set(u.fingerprint, u.session)
  return bindings.map((b) => {
    const targets: VoiceTargetEntry[] = []
    for (const t of b.targets) {
      if (t.fingerprints) {
        const sessions = t.fingerprints.map((f) => byFingerprint.get(f)).filter((x): x is number => x !== undefined)
        if (sessions.length) targets.push({ sessions })
      }
      const channel = t.currentChannel ? self?.channel : t.channel
      if (channel !== undefined && s.channels.has(channel)) {
        const entry: VoiceTargetEntry = { channel }
        if (t.group) entry.group = t.group
        if (t.links) entry.links = true
        if (t.children) entry.children = true
        targets.push(entry)
      }
    }
    return { type: 'voiceTarget', id: b.id, targets }
  })
}

export function gateFromSettings(s: Settings) {
  return { mode: s.micMode, thresholdDb: s.openThresholdDb, releaseMs: s.releaseAfterMs, preRollFrames: 2 }
}

function publishDebug(phase: ConnectionStatus['phase']) {
  const stats = statsStore.get()
  const { speakers = {}, ...rest } = stats ?? {}
  window.__mumbleNeo = {
    phase,
    version: import.meta.env.VITE_VERSION || import.meta.env.MODE,
    identity: { fingerprint: identityStore.get()?.fingerprint ?? '' },
    stats: {
      transport: 'webtransport',
      connected: phase === 'connected',
      datagramsSent: 0,
      datagramsRecv: 0,
      framesEncoded: 0,
      gateOpen: false,
      inputDb: levelStore.get().db,
      ...rest,
    },
    speakers,
  }
}

/** `_kind` is accepted for symmetry with createEngine; the wiring is the same for both. */
export function bindEngine(engine: AppEngine, _kind: EngineKind = 'real'): () => void {
  const phase = () => appStore.get().status.phase
  const offs: (() => void)[] = []

  // ── engine -> stores ────────────────────────────────────────────────────
  offs.push(
    engine.on('status', (status) => {
      dispatch({ type: 'status', status })
      if (status.phase !== 'connected') talking.clear()
      if (status.phase === 'idle') sentTargets.clear()
      publishDebug(status.phase)
    }),
    engine.on('event', (event) => {
      if (event.kind === 'sync') {
        talking.clear()
        sentTargets.clear()
        applied.clear()
      }
      dispatch({ type: 'event', event })
      if (event.kind === 'userRemoved') talking.set(event.session, false)
    }),
    engine.on('talking', (t) => {
      if (t.session !== appStore.get().session) talking.set(t.session, t.on, t.ctx)
    }),
    engine.on('level', (l) => {
      levelStore.set(l)
      // You are "talking" while the gate is open and the server would carry it.
      const me = selfUser(appStore.get())
      if (me) talking.set(me.session, l.open && !me.selfMute && !me.selfDeaf && !me.mute && !me.suppress)
    }),
    engine.on('restoreFailed', (f) => {
      toastResult({ ok: false, error: f.error }, f.what)
    }),
    engine.on('stats', (stats) => {
      statsStore.set(stats)
      publishDebug(phase())
    }),
  )
  void engine
    .getIdentity()
    .then((id) => {
      identityStore.set(id)
      publishDebug(phase())
    })
    .catch((err: unknown) => console.warn('mumble-neo: no identity', err))
  publishDebug(engine.status().phase)
  dispatch({ type: 'status', status: engine.status() })

  // ── settings -> engine ──────────────────────────────────────────────────
  let lastSettings: Settings | null = null
  const applySettings = () => {
    const s = settingsStore.get()
    const p = lastSettings
    lastSettings = s
    if (!p || p.micMode !== s.micMode || p.openThresholdDb !== s.openThresholdDb || p.releaseAfterMs !== s.releaseAfterMs) {
      engine.setGate(gateFromSettings(s))
    }
    if (!p || p.inputDeviceId !== s.inputDeviceId || p.outputDeviceId !== s.outputDeviceId || p.autoGain !== s.autoGain) {
      engine.setDevices?.({ inputDeviceId: s.inputDeviceId, outputDeviceId: s.outputDeviceId, autoGain: s.autoGain })
    }
    if (!p || p.jitterMinMs !== s.jitterMinMs || p.jitterMaxMs !== s.jitterMaxMs) {
      engine.setPlayout?.({ minMs: s.jitterMinMs, maxMs: s.jitterMaxMs })
    }
    if (!p || p.voiceTargets !== s.voiceTargets) syncTargets()
  }

  // ── local volumes -> engine ─────────────────────────────────────────────
  const applied = new Map<number, string>()
  let lastUsers: AppState['users'] | null = null
  let lastVolumes = localVolumeStore.get()
  const applyLocal = (force = false) => {
    const s = appStore.get()
    const volumes = localVolumeStore.get()
    if (!force && s.users === lastUsers && volumes === lastVolumes) return
    lastUsers = s.users
    lastVolumes = volumes
    for (const u of s.users.values()) {
      if (u.session === s.session) continue
      const v = getLocalVolume(u.fingerprint ?? `session:${u.session}`)
      const key = `${v.volume}|${v.muted}`
      if ((applied.get(u.session) ?? '1|false') === key) continue
      engine.setLocal(u.session, { volume: v.volume, muted: v.muted })
      applied.set(u.session, key)
    }
    for (const session of applied.keys()) if (!s.users.has(session)) applied.delete(session)
  }

  // ── voice-target bindings -> server ─────────────────────────────────────
  const sentTargets = new Map<number, string>()
  let lastTargetInputs: unknown[] = []
  const syncTargets = (force = true) => {
    const s = appStore.get()
    if (s.status.phase !== 'connected' || s.session === null) return
    const bindings = settingsStore.get().voiceTargets
    const inputs = [bindings, s.users, s.channels, s.status]
    if (!force && inputs.every((x, i) => x === lastTargetInputs[i])) return
    lastTargetInputs = inputs
    const cmds = resolveVoiceTargets(bindings, s)
    const ids = new Set(cmds.map((c) => c.id))
    for (const id of [...sentTargets.keys()]) {
      if (ids.has(id)) continue
      sentTargets.delete(id)
      void engine.send({ type: 'voiceTarget', id, targets: [] })
    }
    for (const cmd of cmds) {
      const key = JSON.stringify(cmd.targets)
      if (sentTargets.get(cmd.id) === key) continue
      sentTargets.set(cmd.id, key)
      void engine.send(cmd).then((r) => {
        if (r.ok) return
        sentTargets.delete(cmd.id)
        const label = settingsStore.get().voiceTargets.find((b) => b.id === cmd.id)?.label ?? `${cmd.id}`
        toastResult(r, `Setting voice target “${label}”`)
      })
    }
  }

  offs.push(
    settingsStore.subscribe(applySettings),
    localVolumeStore.subscribe(() => applyLocal()),
    appStore.subscribe(() => {
      applyLocal()
      syncTargets(false)
    }),
  )
  applySettings()
  applyLocal(true)

  return () => {
    for (const off of offs) off()
  }
}
