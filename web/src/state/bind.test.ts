import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ClientCommand } from '../contracts/commands'
import { FAKE_CONFIG, fakeChannels, fakeUsers } from '../contracts/fakeEngine'
import { PERM_ALL, type ServerEvent } from '../contracts/domain'
import type { ConnectionStatus } from '../contracts/engine'
import type { AppEngine } from '../engineFactory'
import { resetSettings, setSetting, settingsStore, withTokens } from '../settings/store'
import { appStore } from './app'
import { AUTOGAIN_KEY, bindEngine, captureFromSettings, gateFromSettings, learnedGain, resolveVoiceTargets } from './bind'
import { setRecording } from './recording'
import { setUi, uiStore } from './ui'
import { localShareStore, resetShares, startWatching } from './share'
import { shareVolumes } from '../settings/localVolumes'
import { initialState, reduce } from './reducer'
import { hideContextMenu, contextMenuStore, showContextMenu } from './contextMenu'
import { closeDialog, dialogStore, openDialog } from './dialogs'
import { can } from './app'

const state = reduce(initialState, {
  type: 'event',
  event: { kind: 'sync', session: 1, welcomeText: '', rootPermissions: PERM_ALL, config: FAKE_CONFIG, channels: fakeChannels(), users: fakeUsers('Zed'), version: 1 },
})

describe('voice-target resolution', () => {
  it('maps fingerprints to current sessions and "current channel" to yours', () => {
    const alice = state.users.get(2)!.fingerprint!
    const cmds = resolveVoiceTargets(
      [
        { id: 1, label: 'Alice', key: 'KeyF', targets: [{ fingerprints: [alice, 'ff'.repeat(32)] }] },
        { id: 2, label: 'Shout', key: 'KeyG', targets: [{ currentChannel: true, children: true }] },
        { id: 3, label: 'Gone', key: '', targets: [{ channel: 999 }] },
      ],
      state,
    )
    expect(cmds).toEqual([
      { type: 'voiceTarget', id: 1, targets: [{ sessions: [2] }] },
      { type: 'voiceTarget', id: 2, targets: [{ channel: 1, children: true }] },
      { type: 'voiceTarget', id: 3, targets: [] },
    ])
  })
})

/** Just enough Engine for bindEngine: events are emitted by the test, commands recorded. */
function stubEngine() {
  const handlers = new Map<string, Set<(e: unknown) => void>>()
  const sent: ClientCommand[] = []
  const positional: (boolean | null)[] = []
  const calls: string[] = []
  const captures: unknown[] = []
  const devices: unknown[] = []
  let status: ConnectionStatus = { phase: 'idle' }
  const engine = {
    on(k: string, f: (e: unknown) => void) {
      if (!handlers.has(k)) handlers.set(k, new Set())
      handlers.get(k)!.add(f)
      return () => handlers.get(k)!.delete(f)
    },
    status: () => status,
    getIdentity: () => new Promise(() => {}),
    send(cmd: ClientCommand) {
      sent.push(cmd)
      return Promise.resolve({ ok: true, value: undefined })
    },
    setGate() {},
    setCapture(c: unknown) {
      captures.push(c)
    },
    setLocal() {},
    setDevices(d: unknown) {
      devices.push(d)
    },
    setPlayout() {},
    setPositional(on: boolean | null) {
      positional.push(on)
    },
    shareSupport: () => Promise.resolve({ encode: true, decode: true }),
    watch(session: number) {
      calls.push(`watch ${session}`)
      return Promise.resolve({ ok: true, value: undefined })
    },
    unwatch(session: number) {
      calls.push(`unwatch ${session}`)
    },
    setShareVolume(session: number, v: { volume: number; muted: boolean }) {
      calls.push(`volume ${session} ${v.volume} ${v.muted}`)
    },
  } as unknown as AppEngine
  const emit = (k: string, e: unknown) => {
    if (k === 'status') status = e as ConnectionStatus
    for (const f of handlers.get(k) ?? []) f(e)
  }
  const syncEvent: ServerEvent = { kind: 'sync', session: 1, welcomeText: '', rootPermissions: PERM_ALL, config: FAKE_CONFIG, channels: fakeChannels(), users: fakeUsers('Zed'), version: 1 }
  /** connect -> sync -> connected, as the engine reports a (re)connect. */
  const connect = () => {
    emit('status', { phase: 'syncing', attempt: 1 })
    emit('event', syncEvent)
    emit('status', { phase: 'connected', session: 1 })
  }
  return { engine, sent, positional, calls, captures, devices, emit, connect, syncEvent }
}

/** Node has no localStorage: a Map stands in, so the learned gain can be stored and read back. */
const memoryStorage = new Map<string, string>()
;(globalThis as { localStorage?: unknown }).localStorage ??= {
  getItem: (k: string) => memoryStorage.get(k) ?? null,
  setItem: (k: string, v: string) => void memoryStorage.set(k, v),
  removeItem: (k: string) => void memoryStorage.delete(k),
}

const RECONNECTING: ConnectionStatus = { phase: 'reconnecting', attempt: 1, retryAt: 0, lastError: { code: 'closed', message: 'x', retriable: true } }

describe('capture settings', () => {
  it('maps automatic audio to the gate and the capture config', () => {
    expect(gateFromSettings({ ...settingsStore.get(), audioAuto: true }).requireVoiced).toBe(true)
    expect(gateFromSettings({ ...settingsStore.get(), audioAuto: false }).requireVoiced).toBe(false)
    const manual = { ...settingsStore.get(), audioAuto: false, inputGainDb: -3, noiseSuppression: 'off' as const, inputDeviceId: 'x' }
    expect(captureFromSettings(manual, () => 9)).toEqual({ auto: false, gainDb: -3, denoise: 'off', device: 'x' })
    expect(captureFromSettings({ ...manual, audioAuto: true }, () => 9)).toEqual({ auto: true, gainDb: 9, denoise: 'off', device: 'x' })
  })
})

describe('bindEngine', () => {
  let unbind: (() => void) | null = null
  beforeEach(() => {
    memoryStorage.clear()
    resetSettings()
    appStore.set(initialState)
    setUi({ address: 'voice.example:8443' })
  })
  afterEach(() => {
    unbind?.()
    unbind = null
  })

  it('automatic audio: capture follows the settings and starts from the gain learned for the device', () => {
    const h = stubEngine()
    unbind = bindEngine(h.engine)
    expect(h.captures).toEqual([{ auto: true, gainDb: 0, denoise: 'rnnoise', device: '' }])
    // The engine learns a gain; it is remembered per device and sent back when that device returns.
    h.emit('autoGain', { device: 'mic-2', gainDb: 7.5 })
    expect(learnedGain('mic-2')).toBe(7.5)
    expect(JSON.parse(memoryStorage.get(AUTOGAIN_KEY)!)).toEqual({ 'mic-2': 7.5 })
    setSetting('inputDeviceId', 'mic-2')
    expect(h.captures.at(-1)).toEqual({ auto: true, gainDb: 7.5, denoise: 'rnnoise', device: 'mic-2' })
    // Manual: the slider's gain, and the gate drops requireVoiced.
    setSetting('inputGainDb', 4)
    setSetting('audioAuto', false)
    expect(h.captures.at(-1)).toEqual({ auto: false, gainDb: 4, denoise: 'rnnoise', device: 'mic-2' })
    setSetting('echoCancellation', false)
    expect(h.devices.at(-1)).toEqual({ inputDeviceId: 'mic-2', outputDeviceId: '', autoGain: true, echoCancellation: false, outputVolume: 1 })
  })

  it('positional setting: auto follows the server (null), on/off force it', () => {
    const h = stubEngine()
    unbind = bindEngine(h.engine)
    setSetting('positionalAudio', 'on')
    setSetting('positionalAudio', 'off')
    setSetting('positionalAudio', 'auto')
    expect(h.positional).toEqual([null, true, false, null])
  })

  it('access tokens: Authenticate carries them, a change while connected is sent once, reconnects resend nothing', () => {
    setSetting('accessTokens', { 'voice.example:8443': ['alpha'] })
    const h = stubEngine()
    unbind = bindEngine(h.engine)
    const tokens = () => h.sent.filter((c) => c.type === 'tokens')
    h.connect()
    expect(tokens()).toEqual([]) // already in Authenticate (App.tsx join)

    setSetting('accessTokens', withTokens(settingsStore.get().accessTokens, 'Voice.Example:8443', ['alpha', 'beta']))
    expect(tokens()).toEqual([{ type: 'tokens', tokens: ['alpha', 'beta'] }])

    // Another server's list is not this session's business.
    setSetting('accessTokens', withTokens(settingsStore.get().accessTokens, 'other:1', ['x']))
    expect(tokens()).toHaveLength(1)

    // The engine re-applies the last TokensSet after a reconnect itself.
    h.emit('status', RECONNECTING)
    h.connect()
    expect(tokens()).toHaveLength(1)

    // Changed while reconnecting: sent once connected again.
    h.emit('status', RECONNECTING)
    setSetting('accessTokens', withTokens(settingsStore.get().accessTokens, 'voice.example:8443', []))
    expect(tokens()).toHaveLength(1)
    h.connect()
    expect(tokens()).toEqual([
      { type: 'tokens', tokens: ['alpha', 'beta'] },
      { type: 'tokens', tokens: [] },
    ])

    // A fresh join starts from what its Authenticate carried.
    h.emit('status', { phase: 'idle' })
    h.connect()
    expect(tokens()).toHaveLength(2)
  })

  it('recording: the flag is re-sent after a reconnect while wanted, and dropped on leaving', async () => {
    const h = stubEngine()
    unbind = bindEngine(h.engine)
    h.connect()
    const rec = () => h.sent.filter((c) => c.type === 'userState' && c.recording !== undefined)
    await setRecording(h.engine, true)
    expect(rec()).toEqual([{ type: 'userState', recording: true }])
    h.emit('status', RECONNECTING)
    h.connect()
    expect(rec()).toHaveLength(2)
    h.emit('status', { phase: 'idle' })
    h.connect()
    expect(rec()).toHaveLength(2)
  })
})

describe('bindEngine: screen shares', () => {
  let unbind: (() => void) | null = null
  beforeEach(() => {
    appStore.set(initialState)
    resetShares()
    setUi({ viewing: null, viewingKey: '' })
  })
  afterEach(() => {
    unbind?.()
    unbind = null
  })
  const flush = () => new Promise((r) => setTimeout(r, 0))
  const alice = fakeUsers('Zed').find((u) => u.name === 'Alice')!

  it('the viewer closes when the watched share ends, and when the sharer leaves your channel', async () => {
    const h = stubEngine()
    unbind = bindEngine(h.engine)
    h.connect()
    await flush()
    startWatching(h.engine, 2)
    expect(uiStore.get()).toMatchObject({ viewing: 2, viewingKey: alice.fingerprint })
    await flush()
    expect(h.calls).toContain('watch 2')
    h.emit('event', { kind: 'userState', user: { session: 2, screenShare: null }, actor: 2, version: 2 })
    expect(uiStore.get().viewing).toBeNull()
    expect(h.calls).toContain('unwatch 2')

    h.emit('event', { kind: 'userState', user: { session: 2, screenShare: alice.screenShare }, actor: 2, version: 3 })
    startWatching(h.engine, 2)
    h.emit('event', { kind: 'userState', user: { session: 2, channel: 4 }, actor: 2, version: 4 })
    expect(uiStore.get().viewing).toBeNull()
  })

  it('moving away closes the viewer; Carol in another channel cannot be watched', async () => {
    const h = stubEngine()
    unbind = bindEngine(h.engine)
    h.connect()
    await flush()
    startWatching(h.engine, 4)
    expect(uiStore.get().viewing).toBeNull()
    startWatching(h.engine, 2)
    h.emit('event', { kind: 'userState', user: { session: 1, channel: 2 }, actor: 1, version: 2 })
    expect(uiStore.get().viewing).toBeNull()
  })

  it('after a reconnect the sharer is found again by fingerprint and watched again with a fresh canvas', async () => {
    const h = stubEngine()
    unbind = bindEngine(h.engine)
    h.connect()
    await flush()
    startWatching(h.engine, 2)
    const epoch = uiStore.get().viewerEpoch
    h.emit('status', RECONNECTING)
    // The new session renumbers Alice to 12.
    const users = fakeUsers('Zed').map((u) => (u.session === 2 ? { ...u, session: 12 } : u))
    h.emit('status', { phase: 'syncing', attempt: 2 })
    h.emit('event', { ...h.syncEvent, users })
    h.emit('status', { phase: 'connected', session: 1 })
    expect(uiStore.get()).toMatchObject({ viewing: 12, viewerEpoch: epoch + 1 })
    await flush()
    expect(h.calls.filter((c) => c.startsWith('watch'))).toEqual(['watch 2', 'watch 12'])

    // Back with nobody sharing: the viewer closes.
    h.emit('status', RECONNECTING)
    h.emit('event', { ...h.syncEvent, users: fakeUsers('Zed').map((u) => ({ ...u, screenShare: null })) })
    expect(uiStore.get().viewing).toBeNull()
  })

  it('after a reconnect the viewer waits for a sharer whose share comes back after them', async () => {
    const h = stubEngine()
    unbind = bindEngine(h.engine)
    h.connect()
    await flush()
    startWatching(h.engine, 2)
    h.emit('status', RECONNECTING)
    // Alice is back (as 12) before her engine has restarted her share.
    const notYet = fakeUsers('Zed').map((u) => (u.session === 2 ? { ...u, session: 12, screenShare: null } : u))
    h.emit('event', { ...h.syncEvent, users: notYet })
    h.emit('status', { phase: 'connected', session: 1 })
    expect(uiStore.get().viewing).toBeNull()
    h.emit('event', { kind: 'userState', user: { session: 12, screenShare: alice.screenShare }, actor: 12, version: 2 })
    expect(uiStore.get()).toMatchObject({ viewing: 12, viewingKey: alice.fingerprint })
    await flush()
    expect(h.calls.filter((c) => c.startsWith('watch'))).toEqual(['watch 2', 'watch 12'])

    // Closed by hand, it stays closed across the next reconnect's gap.
    h.emit('status', RECONNECTING)
    h.emit('event', { ...h.syncEvent, users: notYet })
    h.emit('status', { phase: 'connected', session: 1 })
    expect(uiStore.get().viewing).toBeNull()
    startWatching(h.engine, 4) // refused (another channel), and forgets the wait
    h.emit('event', { kind: 'userState', user: { session: 12, screenShare: alice.screenShare }, actor: 12, version: 2 })
    expect(uiStore.get().viewing).toBeNull()
  })

  it('share volumes go to sharers by fingerprint, apart from voice volumes; idle resets the share state', async () => {
    const h = stubEngine()
    unbind = bindEngine(h.engine)
    h.connect()
    shareVolumes.set(alice.fingerprint!, { volume: 0.5, muted: true })
    expect(h.calls).toContain('volume 2 0.5 true')
    shareVolumes.set(alice.fingerprint!, { volume: 1, muted: false })
    expect(h.calls.at(-1)).toBe('volume 2 1 false')
    h.emit('localShare', { phase: 'live', shareId: 1, width: 1, height: 1, framerate: 1, hasAudio: false, audioCaptured: false })
    expect(localShareStore.get().phase).toBe('live')
    h.emit('status', { phase: 'idle' })
    expect(localShareStore.get().phase).toBe('idle')
  })
})

describe('ui stores', () => {
  it('showContextMenu trims stray separators and ignores empty menus', () => {
    const prevented: string[] = []
    showContextMenu({ clientX: 5, clientY: 6, preventDefault: () => prevented.push('x') }, [
      { separator: true },
      { label: 'A', onSelect: () => {} },
      { separator: true },
      { separator: true },
      { label: 'B', onSelect: () => {} },
      { separator: true },
    ])
    const m = contextMenuStore.get()!
    expect(prevented).toEqual(['x'])
    expect(m.x).toBe(5)
    expect(m.items.map((i) => ('separator' in i ? '-' : i.label))).toEqual(['A', '-', 'B'])
    hideContextMenu()
    showContextMenu({ clientX: 0, clientY: 0 }, [{ separator: true }])
    expect(contextMenuStore.get()).toBeNull()
  })

  it('openDialog replaces the open dialog; closeDialog clears it', () => {
    openDialog({ kind: 'acl', channelId: 2 })
    openDialog({ kind: 'kickBan', session: 3, ban: true })
    expect(dialogStore.get()).toEqual({ kind: 'kickBan', session: 3, ban: true })
    closeDialog()
    expect(dialogStore.get()).toBeNull()
  })

  it('permission checks use root for root-only bits and channel masks otherwise', () => {
    const s = reduce(state, { type: 'permission', channel: 2, permissions: 0x4 })
    expect(can(s, 2, 0x4)).toBe(true) // Enter, from the channel mask
    expect(can(s, 2, 0x1)).toBe(false) // Write, denied in the channel
    expect(can(s, 2, 0x10000)).toBe(true) // Kick: root-only, root has it
    expect(can(s, 3, 0x1)).toBe(true) // unknown channel: falls back to root
  })
})
