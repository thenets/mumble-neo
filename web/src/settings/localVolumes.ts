// Per-user local volume and local mute, remembered by identity fingerprint
// (sessions change on every connection; the fingerprint is the person).
// Local means local: nothing here is sent to the server. Its own storage key,
// so a busy roster does not rewrite the settings payload.
//
// Two maps of the same shape: a user's voice (localVolumeStore, applied with
// engine.setLocal) and the audio of their screen share (shareVolumes, applied
// with engine.setShareVolume), so turning a loud video down never turns the
// person down with it.

import { createStore, useStore, type Store } from '../state/store'

const STORAGE_KEY = 'mumble-neo:local-volumes:v1'
const SHARE_STORAGE_KEY = 'mumble-neo:share-volumes:v1'
/** Keep the map bounded: one entry per person ever adjusted. */
const MAX_ENTRIES = 500

export interface LocalVolume {
  /** Linear gain, 0..2 (1 = unchanged). */
  volume: number
  muted: boolean
}

export const DEFAULT_LOCAL: LocalVolume = { volume: 1, muted: false }

export function coerceLocalVolumes(raw: unknown): Record<string, LocalVolume> {
  const out: Record<string, LocalVolume> = {}
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return out
  for (const [fp, v] of Object.entries(raw).slice(0, MAX_ENTRIES)) {
    if (!/^[0-9a-f]{16,128}$/.test(fp) || typeof v !== 'object' || v === null) continue
    const o = v as Record<string, unknown>
    const volume = typeof o.volume === 'number' && Number.isFinite(o.volume) ? Math.min(2, Math.max(0, o.volume)) : 1
    const muted = o.muted === true
    if (volume !== 1 || muted) out[fp] = { volume, muted }
  }
  return out
}

export interface VolumeMap {
  store: Store<Record<string, LocalVolume>>
  get(fingerprint: string | undefined): LocalVolume
  set(fingerprint: string, patch: Partial<LocalVolume>): void
  use(fingerprint: string | undefined): LocalVolume
}

function volumeMap(key: string): VolumeMap {
  // Tabs share the key: a change re-reads the stored map and changes only its
  // own entry, and other tabs' writes arrive through the `storage` event.
  const load = (): Record<string, LocalVolume> => {
    try {
      const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(key)
      return raw ? coerceLocalVolumes(JSON.parse(raw)) : {}
    } catch {
      return {}
    }
  }
  const store = createStore<Record<string, LocalVolume>>(load())

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', (e: StorageEvent) => {
      if (e.key === key || e.key === null) store.set(load())
    })
  }

  return {
    store,
    get: (fingerprint) => (fingerprint && store.get()[fingerprint]) || DEFAULT_LOCAL,
    set(fingerprint, patch) {
      let stored: Record<string, LocalVolume> | null = null
      try {
        if (typeof localStorage !== 'undefined' && localStorage.getItem(key) !== null) stored = load()
      } catch {
        // Unreadable: merge into what this tab has.
      }
      store.set((prev) => {
        const next = { ...(stored ?? prev) }
        const v = { ...DEFAULT_LOCAL, ...prev[fingerprint], ...patch }
        if (v.volume === 1 && !v.muted) delete next[fingerprint]
        else next[fingerprint] = v
        return next
      })
      try {
        localStorage.setItem(key, JSON.stringify(store.get()))
      } catch {
        // Storage denied: the change still applies for this session.
      }
    },
    use: (fingerprint) => useStore(store, (s) => (fingerprint && s[fingerprint]) || DEFAULT_LOCAL),
  }
}

const voice = volumeMap(STORAGE_KEY)

/** Screen share audio, per sharer: independent of their voice volume. */
export const shareVolumes = volumeMap(SHARE_STORAGE_KEY)

export const localVolumeStore = voice.store
export const getLocalVolume = voice.get
export const setLocalVolume = voice.set

export function useLocalVolume(fingerprint: string | undefined): LocalVolume {
  return voice.use(fingerprint)
}

/** The key a user's volumes are stored under: the fingerprint, else their session for this connection. */
export function volumeKey(u: { session: number; fingerprint?: string | undefined }): string {
  return u.fingerprint ?? `session:${u.session}`
}
