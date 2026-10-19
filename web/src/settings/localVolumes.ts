// Per-user local volume and local mute, remembered by identity fingerprint
// (sessions change on every connection; the fingerprint is the person).
// Local means local: nothing here is sent to the server. Its own storage key,
// so a busy roster does not rewrite the settings payload.

import { createStore, useStore } from '../state/store'

const STORAGE_KEY = 'mumble-neo:local-volumes:v1'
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

// Tabs share the key: a change re-reads the stored map and changes only its
// own entry, and other tabs' writes arrive through the `storage` event.
function load(): Record<string, LocalVolume> {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(STORAGE_KEY)
    return raw ? coerceLocalVolumes(JSON.parse(raw)) : {}
  } catch {
    return {}
  }
}

export const localVolumeStore = createStore<Record<string, LocalVolume>>(load())

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (e: StorageEvent) => {
    if (e.key === STORAGE_KEY || e.key === null) localVolumeStore.set(load())
  })
}

export function getLocalVolume(fingerprint: string | undefined): LocalVolume {
  return (fingerprint && localVolumeStore.get()[fingerprint]) || DEFAULT_LOCAL
}

export function setLocalVolume(fingerprint: string, patch: Partial<LocalVolume>): void {
  let stored: Record<string, LocalVolume> | null = null
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEY) !== null) stored = load()
  } catch {
    // Unreadable: merge into what this tab has.
  }
  localVolumeStore.set((prev) => {
    const next = { ...(stored ?? prev) }
    const v = { ...DEFAULT_LOCAL, ...prev[fingerprint], ...patch }
    if (v.volume === 1 && !v.muted) delete next[fingerprint]
    else next[fingerprint] = v
    return next
  })
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(localVolumeStore.get()))
  } catch {
    // Storage denied: the change still applies for this session.
  }
}

export function useLocalVolume(fingerprint: string | undefined): LocalVolume {
  return useStore(localVolumeStore, (s) => (fingerprint && s[fingerprint]) || DEFAULT_LOCAL)
}
