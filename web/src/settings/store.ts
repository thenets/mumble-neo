// Settings persistence and the live settings store. Everything is
// browser-local: one namespaced localStorage key holding { version,
// settings }, migrated and coerced on load (schema.ts). Server passwords live
// under their own key so clearing preferences never silently keeps one.
//
// The store is a module singleton so every useSettings() caller (the
// settings page, App, the voice-target dialog) sees the same value.
//
// Several tabs (and versions of the app) share the key: a change re-reads
// what is stored and changes only its own key before writing, other tabs'
// writes arrive through the `storage` event, and a payload written by a
// newer schema version is never overwritten (this tab keeps its changes in
// memory instead).

import { createStore } from '../state/store'
import {
  DEFAULT_SETTINGS,
  LEGACY_PLUGIN_ORIGINS_KEY,
  SCHEMA_VERSION,
  migrate,
  withLegacyPluginOrigins,
  type Settings,
} from './schema'

export * from './schema'

const STORAGE_KEY = 'mumble-neo:settings:v1'
const PASSWORD_KEY = 'mumble-neo:passwords:v1'

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

interface Stored {
  version?: unknown
  settings?: unknown
}

/** The stored payload; undefined when storage is unreadable or the JSON is malformed. */
function readStored(): Stored | null | undefined {
  try {
    const raw = storage()?.getItem(STORAGE_KEY)
    if (raw === undefined) return undefined
    const parsed: unknown = raw ? JSON.parse(raw) : null
    return parsed !== null && typeof parsed === 'object' ? (parsed as Stored) : null
  } catch {
    return undefined
  }
}

function isNewer(p: Stored | null | undefined): boolean {
  return typeof p?.version === 'number' && p.version > SCHEMA_VERSION
}

export function loadSettings(): Settings {
  const parsed = readStored()
  // Unavailable (private mode) or malformed JSON: defaults are a working app.
  const s = parsed ? migrate(parsed.version, parsed.settings) : { ...DEFAULT_SETTINGS }
  return adoptLegacyPluginOrigins(s)
}

/** Fold the pre-v4 plugin-origins key into the settings once, then delete it. */
function adoptLegacyPluginOrigins(s: Settings): Settings {
  try {
    const st = storage()
    const legacy = st?.getItem(LEGACY_PLUGIN_ORIGINS_KEY) ?? null
    if (legacy === null) return s
    const merged = withLegacyPluginOrigins(s, legacy)
    if (merged !== s) saveSettings(merged)
    st?.removeItem(LEGACY_PLUGIN_ORIGINS_KEY)
    return merged
  } catch {
    return s
  }
}

export function saveSettings(settings: Settings): void {
  if (isNewer(readStored())) return
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify({ version: SCHEMA_VERSION, settings }))
  } catch {
    // Full or denied: the in-memory settings still apply for this session.
  }
}

export const settingsStore = createStore<Settings>(loadSettings())

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (e: StorageEvent) => {
    // key null: another tab cleared the storage.
    if (e.key === STORAGE_KEY || e.key === null) settingsStore.set(loadSettings())
  })
}

/**
 * Change one setting (persisted immediately: changes apply live). The rest
 * comes from what is stored now, so another tab's newer changes survive.
 */
export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]): void {
  const stored = readStored()
  const base = stored && !isNewer(stored) ? migrate(stored.version, stored.settings) : null
  settingsStore.set((prev) => {
    const from = base ?? prev
    return from === prev && Object.is(prev[key], value) ? prev : { ...from, [key]: value }
  })
  saveSettings(settingsStore.get())
}

export function resetSettings(): void {
  clearAll()
  settingsStore.set({ ...DEFAULT_SETTINGS })
}

/* -------------------------------------------------------------- passwords -- */

/** Passwords are keyed by the address joined ('' = this page's host). */
function passwordKey(address: string): string {
  const a = address.trim().toLowerCase()
  if (a) return a
  return typeof location === 'undefined' ? '' : location.host.toLowerCase()
}

export function savePassword(address: string, password: string): void {
  const key = passwordKey(address)
  if (!key) return
  try {
    const all = readPasswords()
    if (password) all[key] = password
    else delete all[key]
    storage()?.setItem(PASSWORD_KEY, JSON.stringify(all))
  } catch {
    // See saveSettings.
  }
}

export function loadPassword(address: string): string {
  return readPasswords()[passwordKey(address)] ?? ''
}

export function forgetPasswords(): void {
  try {
    storage()?.removeItem(PASSWORD_KEY)
  } catch {
    // See saveSettings.
  }
}

function readPasswords(): Record<string, string> {
  try {
    const raw = storage()?.getItem(PASSWORD_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : {}
    if (typeof parsed !== 'object' || parsed === null) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') out[k] = v
    return out
  } catch {
    return {}
  }
}

export function clearAll(): void {
  try {
    storage()?.removeItem(STORAGE_KEY)
    storage()?.removeItem(PASSWORD_KEY)
  } catch {
    // See saveSettings.
  }
}
