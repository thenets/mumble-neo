// The colour theme: resolution, persistence and following the device live.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DARK_QUERY, resolveTheme } from './theme'

describe('resolveTheme', () => {
  it('system follows the device; light and dark ignore it', () => {
    expect(resolveTheme('system', true)).toBe('dark')
    expect(resolveTheme('system', false)).toBe('light')
    expect(resolveTheme('light', true)).toBe('light')
    expect(resolveTheme('light', false)).toBe('light')
    expect(resolveTheme('dark', true)).toBe('dark')
    expect(resolveTheme('dark', false)).toBe('dark')
  })
})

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

/** A matchMedia whose answer the test flips, firing 'change' like a browser. */
function fakeMedia(dark: boolean) {
  const listeners = new Set<() => void>()
  const mq = {
    media: DARK_QUERY,
    matches: dark,
    addEventListener: (_: string, f: () => void) => listeners.add(f),
    removeEventListener: (_: string, f: () => void) => listeners.delete(f),
  }
  return {
    matchMedia: (q: string) => {
      expect(q).toBe(DARK_QUERY)
      return mq as unknown as MediaQueryList
    },
    set(next: boolean) {
      mq.matches = next
      for (const f of [...listeners]) f()
    },
    listeners,
  }
}

function fakeRoot() {
  return { dataset: {} as Record<string, string>, style: { colorScheme: '' } } as unknown as HTMLElement
}

const SETTINGS = 'mumble-neo:settings:v1'
let ls: MemStorage

beforeEach(() => {
  vi.resetModules()
  ls = new MemStorage()
  vi.stubGlobal('localStorage', ls)
  vi.stubGlobal('window', { addEventListener: () => undefined })
})
afterEach(() => {
  vi.unstubAllGlobals()
})

async function load() {
  const store = await import('./store')
  const theme = await import('./theme')
  return { ...store, ...theme }
}

describe('startTheme', () => {
  it('applies the resolved theme to the document root at once', async () => {
    const t = await load()
    const media = fakeMedia(false)
    const root = fakeRoot()
    const stop = t.startTheme({ matchMedia: media.matchMedia, document: { documentElement: root } })
    expect(t.themeStore.get()).toBe('light')
    expect(root.dataset.theme).toBe('light')
    expect(root.style.colorScheme).toBe('light')
    stop()
  })

  it('system follows a live change of the device preference', async () => {
    const t = await load()
    const media = fakeMedia(false)
    const root = fakeRoot()
    const stop = t.startTheme({ matchMedia: media.matchMedia, document: { documentElement: root } })
    media.set(true)
    expect(t.themeStore.get()).toBe('dark')
    expect(root.dataset.theme).toBe('dark')
    media.set(false)
    expect(root.dataset.theme).toBe('light')
    stop()
    expect(media.listeners.size).toBe(0)
  })

  it('an explicit choice ignores the device, and applies as soon as it is set', async () => {
    const t = await load()
    const media = fakeMedia(true)
    const root = fakeRoot()
    const stop = t.startTheme({ matchMedia: media.matchMedia, document: { documentElement: root } })
    expect(root.dataset.theme).toBe('dark')
    t.setSetting('theme', 'light')
    expect(root.dataset.theme).toBe('light')
    media.set(false)
    media.set(true)
    expect(root.dataset.theme).toBe('light')
    t.setSetting('theme', 'system')
    expect(root.dataset.theme).toBe('dark')
    stop()
  })

  it('the choice persists and is read back before anything renders', async () => {
    let t = await load()
    t.setSetting('theme', 'dark')
    expect(JSON.parse(ls.getItem(SETTINGS) ?? '{}').settings.theme).toBe('dark')
    // A new page load: the stored choice wins over a light device.
    vi.resetModules()
    t = await load()
    const root = fakeRoot()
    t.startTheme({ matchMedia: fakeMedia(false).matchMedia, document: { documentElement: root } })
    expect(root.dataset.theme).toBe('dark')
  })

  it('without matchMedia, system resolves to light', async () => {
    const t = await load()
    const root = fakeRoot()
    t.startTheme({ document: { documentElement: root } })
    expect(root.dataset.theme).toBe('light')
  })
})
