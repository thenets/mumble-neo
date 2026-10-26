// The colour theme. The `theme` setting is 'system' (the default), 'light' or
// 'dark'; 'system' follows the device's prefers-color-scheme and changes
// live when the device does. The resolved theme ('light' | 'dark') lives in
// themeStore and is mirrored onto <html> as data-theme and color-scheme
// (native controls and scrollbars). Screens read it with useTheme() and put
// the matching .v-light / .v-dark class on their surfaces (GlassWindow does
// it for its client area by default).
//
// startTheme() runs in main.tsx before the first render, so the first paint
// already has the stored choice: no flash of the other theme.

import { useStore, createStore } from '../state/store'
import { settingsStore } from './store'
import type { ThemeChoice } from './schema'

export type Theme = 'light' | 'dark'

export const DARK_QUERY = '(prefers-color-scheme: dark)'

/** The theme a choice resolves to, given whether the device asks for dark. */
export function resolveTheme(choice: ThemeChoice, systemDark: boolean): Theme {
  if (choice === 'light' || choice === 'dark') return choice
  return systemDark ? 'dark' : 'light'
}

/** The resolved theme. Dark until startTheme() runs (the app's look before themes). */
export const themeStore = createStore<Theme>('dark')

/** Put a theme on a document root: data-theme for CSS, color-scheme for native controls. */
export function applyTheme(root: HTMLElement, theme: Theme): void {
  root.dataset.theme = theme
  root.style.colorScheme = theme
}

interface ThemeHost {
  matchMedia?: (query: string) => MediaQueryList
  document?: { documentElement: HTMLElement }
}

/**
 * Resolve the theme now, apply it to the document, and keep both in step
 * with the setting and the device's preference. Returns the cleanup.
 */
export function startTheme(host: ThemeHost = window): () => void {
  const mq = typeof host.matchMedia === 'function' ? host.matchMedia(DARK_QUERY) : null
  const update = () => {
    const theme = resolveTheme(settingsStore.get().theme, mq?.matches ?? false)
    themeStore.set(theme)
    if (host.document) applyTheme(host.document.documentElement, theme)
  }
  update()
  const off = settingsStore.subscribe(update)
  mq?.addEventListener('change', update)
  return () => {
    off()
    mq?.removeEventListener('change', update)
  }
}

/** The resolved theme, re-rendering when it changes. */
export function useTheme(): Theme {
  return useStore(themeStore, (t) => t)
}
