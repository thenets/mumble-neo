import { useCallback, useEffect, useRef, useState } from 'react'
import {
  DEFAULT_SETTINGS,
  clearAll,
  loadSettings,
  saveSettings,
  type Settings,
} from './store'

/**
 * The live settings, persisted on change.
 *
 * Write-through rather than save-on-submit: a voice app is used mid-conversation
 * and a "Save settings" button you have to remember to press is a lie about
 * when the change takes effect. The prototype's Save button becomes Reset
 * instead, which is honest about what is already applied.
 */
export function useSettings(): {
  settings: Settings
  set: <K extends keyof Settings>(key: K, value: Settings[K]) => void
  reset: () => void
} {
  const [settings, setSettings] = useState<Settings>(() => loadSettings())

  // Skip the write on the first render: that write would persist the defaults
  // before the user has touched anything, making "never configured" and
  // "configured to defaults" indistinguishable in storage.
  const dirty = useRef(false)

  useEffect(() => {
    if (!dirty.current) return
    saveSettings(settings)
  }, [settings])

  const set = useCallback(<K extends keyof Settings>(key: K, value: Settings[K]) => {
    dirty.current = true
    setSettings((prev) => ({ ...prev, [key]: value }))
  }, [])

  const reset = useCallback(() => {
    dirty.current = true
    clearAll()
    setSettings({ ...DEFAULT_SETTINGS })
  }, [])

  return { settings, set, reset }
}

/**
 * Mirror the parts of settings that the page needs as CSS side effects.
 *
 * Kept out of the components that use them so that text size and reduced motion
 * apply once, globally, instead of each control having to remember.
 */
export function useSettingsEffects(settings: Settings): void {
  const { textScale, reduceMotion } = settings

  useEffect(() => {
    const root = document.documentElement
    root.style.setProperty('--text-scale', String(1 + textScale * 0.1))
  }, [textScale])

  useEffect(() => {
    const root = document.documentElement
    root.toggleAttribute('data-reduce-motion', reduceMotion)
    root.style.colorScheme = 'dark'
  }, [reduceMotion])
}
