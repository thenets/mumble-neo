// Settings and local volumes shared between tabs (and app versions) through
// one localStorage key each.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

class MemStorage {
  readonly m = new Map<string, string>()
  getItem(k: string) {
    return this.m.get(k) ?? null
  }
  setItem(k: string, v: string) {
    this.m.set(k, v)
  }
  removeItem(k: string) {
    this.m.delete(k)
  }
}

const SETTINGS = 'mumble-neo:settings:v1'
const VOLUMES = 'mumble-neo:local-volumes:v1'
const FP_A = 'aa'.repeat(16)
const FP_B = 'bb'.repeat(16)

let ls: MemStorage
let storageListeners: ((e: { key: string | null }) => void)[]

beforeEach(() => {
  vi.resetModules()
  ls = new MemStorage()
  storageListeners = []
  vi.stubGlobal('localStorage', ls)
  vi.stubGlobal('window', {
    addEventListener: (t: string, f: (e: { key: string | null }) => void) => {
      if (t === 'storage') storageListeners.push(f)
    },
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
})

/** Another tab writes the key, then the browser tells this one. */
function otherTabWrites(key: string, value: string) {
  ls.setItem(key, value)
  for (const f of storageListeners) f({ key })
}

describe('settings across tabs', () => {
  it('a change keeps what another tab stored meanwhile', async () => {
    const s = await import('./store')
    // The other tab changed displayName after this one loaded.
    ls.setItem(SETTINGS, JSON.stringify({ version: s.SCHEMA_VERSION, settings: { ...s.DEFAULT_SETTINGS, displayName: 'other' } }))
    s.setSetting('notifySound', !s.DEFAULT_SETTINGS.notifySound)
    const stored = JSON.parse(ls.getItem(SETTINGS)!) as { settings: Record<string, unknown> }
    expect(stored.settings.displayName).toBe('other')
    expect(stored.settings.notifySound).toBe(!s.DEFAULT_SETTINGS.notifySound)
    expect(s.settingsStore.get().displayName).toBe('other')
  })

  it("follows another tab's writes", async () => {
    const s = await import('./store')
    otherTabWrites(SETTINGS, JSON.stringify({ version: s.SCHEMA_VERSION, settings: { ...s.DEFAULT_SETTINGS, displayName: 'live' } }))
    expect(s.settingsStore.get().displayName).toBe('live')
  })

  it('never overwrites a payload from a newer schema version', async () => {
    const newer = JSON.stringify({ version: 999, settings: { displayName: 'future', somethingNew: 1 } })
    ls.setItem(SETTINGS, newer)
    const s = await import('./store')
    s.setSetting('displayName', 'me')
    expect(ls.getItem(SETTINGS)).toBe(newer)
    expect(s.settingsStore.get().displayName).toBe('me') // still applies here
  })
})

describe('local volumes across tabs', () => {
  it('a change keeps entries another tab stored meanwhile', async () => {
    const v = await import('./localVolumes')
    ls.setItem(VOLUMES, JSON.stringify({ [FP_B]: { volume: 0.5, muted: false } }))
    v.setLocalVolume(FP_A, { muted: true })
    const stored = JSON.parse(ls.getItem(VOLUMES)!) as Record<string, unknown>
    expect(stored).toEqual({ [FP_A]: { volume: 1, muted: true }, [FP_B]: { volume: 0.5, muted: false } })
  })

  it("follows another tab's writes", async () => {
    const v = await import('./localVolumes')
    otherTabWrites(VOLUMES, JSON.stringify({ [FP_B]: { volume: 1.5, muted: false } }))
    expect(v.getLocalVolume(FP_B)).toEqual({ volume: 1.5, muted: false })
  })
})
