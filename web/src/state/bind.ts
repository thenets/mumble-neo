// Wiring between one Engine and the stores, outside React:
//   engine events -> app store / talking store / level / stats / identity
//   settings      -> engine gate, devices, playout, positional panning
//   access tokens -> TokensSet when the joined server's list changes while
//     connected. Authenticate already carries the list (App.tsx join), and
//     the engine re-applies the last TokensSet after every reconnect
//     (engine/core.ts reapply), so nothing is re-sent here after a sync.
//   recording     -> the flag is re-sent after every sync while you still
//     want it; going back to the join screen stops it (state/recording.ts)
//   local volumes -> engine.setLocal for each user, by fingerprint, and
//     engine.setShareVolume for each sharer (their share audio's own map)
//   screen shares -> localShare / shareStats / shareSupport stores; the
//     viewer follows the roster and is re-watched after every sync
//     (state/share.ts). Your own share is never re-sent from here: the
//     engine restarts it after a reconnect while the capture is live.
//   voice-target bindings -> VoiceTarget commands (re-sent when the users
//     they name come and go, and after every sync). This is the only code
//     that sends VoiceTargetSet; the editor dialog just writes settings.
//   fake engine   -> window.__mumbleNeo (engine/debug.ts; the real engine
//                    installs its own)

import type { VoiceTargetCommand, VoiceTargetEntry } from '../contracts/commands'
import { toastResult } from '../components/Toast'
import { refreshPermissions } from '../components/menus'
import { installDebugHook } from '../engine/debug'
import type { AppEngine, EngineKind } from '../engineFactory'
import { getLocalVolume, localVolumeStore, shareVolumes, volumeKey } from '../settings/localVolumes'
import { settingsStore, tokensFor, type PositionalMode, type Settings, type VoiceTargetBinding } from '../settings/store'
import { appStore, dispatch, selfUser } from './app'
import type { AppState } from './reducer'
import { endRecording, restoreRecording } from './recording'
import { followViewer, localShareStore, resetShares, shareStatsStore, shareSupportStore } from './share'
import { toast } from '../components/Toast'
import { identityStore, levelStore, statsStore } from './stats'
import { talking } from './talking'
import { uiStore } from './ui'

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

/** The engine's setPositional argument: null follows the server's suggestion. */
export function positionalFromSetting(mode: PositionalMode): boolean | null {
  return mode === 'auto' ? null : mode === 'on'
}

export function gateFromSettings(s: Settings) {
  return { mode: s.micMode, thresholdDb: s.openThresholdDb, releaseMs: s.releaseAfterMs, preRollFrames: 2 }
}

/**
 * The real engine (engine/client.ts) installs window.__mumbleNeo itself; the
 * fake one gets the same hook here, so the page always has exactly one writer.
 */
export function bindEngine(engine: AppEngine, kind: EngineKind = 'real'): () => void {
  const offs: (() => void)[] = []

  // ── engine -> stores ────────────────────────────────────────────────────
  offs.push(
    engine.on('status', (status) => {
      dispatch({ type: 'status', status })
      if (status.phase !== 'connected') talking.clear()
      if (status.phase === 'idle') {
        sentTargets.clear()
        sentTokens = null
        endRecording(engine)
        resetShares()
      }
    }),
    engine.on('event', (event) => {
      if (event.kind === 'sync') {
        talking.clear()
        sentTargets.clear()
        applied.clear()
        appliedShare.clear()
        syncing = true
      }
      dispatch({ type: 'event', event })
      if (event.kind === 'sync') {
        syncing = false
        restoreRecording(engine)
        followViewer(engine, true)
      }
      if (event.kind === 'userRemoved') talking.set(event.session, false)
      // An ACL changed: everything cached was dropped, ask again for what
      // the UI needs (open menus and dialogs re-ask for their own channel).
      if (event.kind === 'permission' && event.flush) refreshPermissions(engine)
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
    }),
    engine.on('localShare', (ls) => {
      // A share that ends with an error while live (startShare's own failure is shown by its caller).
      if (ls.phase === 'idle' && ls.error && localShareStore.get().phase === 'live') {
        toast(`Your screen share ended: ${ls.error}`, { kind: 'error' })
      }
      localShareStore.set(ls)
    }),
    engine.on('shareStats', (st) => {
      shareStatsStore.set(st)
    }),
  )
  shareSupportStore.set(null)
  void engine
    .shareSupport()
    .then((support) => shareSupportStore.set(support))
    .catch((err: unknown) => {
      console.warn('mumble-neo: no screen share probe', err)
      shareSupportStore.set({ encode: false, decode: false, reason: 'Screen sharing is not available in this browser' })
    })
  void engine
    .getIdentity()
    .then((id) => {
      identityStore.set(id)
    })
    .catch((err: unknown) => console.warn('mumble-neo: no identity', err))
  if (kind === 'fake') offs.push(installDebugHook(engine, import.meta.env.VITE_VERSION || import.meta.env.MODE))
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
    if (!p || p.positionalAudio !== s.positionalAudio) engine.setPositional?.(positionalFromSetting(s.positionalAudio))
    if (!p || p.voiceTargets !== s.voiceTargets) syncTargets()
    if (!p || p.accessTokens !== s.accessTokens) syncTokens()
  }

  // ── access tokens -> server ─────────────────────────────────────────────
  // The list the server holds, as far as we know: null until the first
  // 'connected' after a join, when it is whatever Authenticate carried.
  let sentTokens: string | null = null
  const syncTokens = () => {
    if (appStore.get().status.phase !== 'connected') return
    const tokens = tokensFor(settingsStore.get(), uiStore.get().address)
    const key = JSON.stringify(tokens)
    if (sentTokens === null) sentTokens = key
    if (sentTokens === key) return
    sentTokens = key
    // A refusal is shown, not retried: the next edit of the list tries again.
    void engine.send({ type: 'tokens', tokens }).then((r) => toastResult(r, 'Setting your access tokens'))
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

  // ── share volumes -> engine (sharers only) ──────────────────────────────
  const appliedShare = new Map<number, string>()
  let lastShareUsers: AppState['users'] | null = null
  let lastShareVolumes = shareVolumes.store.get()
  const applyShareVolumes = (force = false) => {
    const s = appStore.get()
    const volumes = shareVolumes.store.get()
    if (!force && s.users === lastShareUsers && volumes === lastShareVolumes) return
    lastShareUsers = s.users
    lastShareVolumes = volumes
    for (const u of s.users.values()) {
      if (u.session === s.session || !u.screenShare) continue
      const v = shareVolumes.get(volumeKey(u))
      const key = `${v.volume}|${v.muted}`
      if ((appliedShare.get(u.session) ?? '1|false') === key) continue
      engine.setShareVolume(u.session, { volume: v.volume, muted: v.muted })
      appliedShare.set(u.session, key)
    }
    for (const [session] of appliedShare) if (!s.users.get(session)?.screenShare) appliedShare.delete(session)
  }
  // A sync is dispatched in one go; the viewer is resolved after it (above), not halfway.
  let syncing = false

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
    shareVolumes.store.subscribe(() => applyShareVolumes()),
    appStore.subscribe(() => {
      applyLocal()
      applyShareVolumes()
      syncTargets(false)
      syncTokens()
      if (!syncing) followViewer(engine)
    }),
  )
  applySettings()
  applyLocal(true)
  applyShareVolumes(true)

  return () => {
    for (const off of offs) off()
  }
}
