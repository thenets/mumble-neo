// Wave 2 (agent 10: UI core) owns this file.
//
// The live settings for components. Write-through rather than
// save-on-submit: a voice app is used mid-conversation, and a Save button you
// have to remember to press lies about when a change takes effect.
//
// Dialogs may use this too, e.g. the voice-target editor:
//   const { settings, set } = useSettings(); set('voiceTargets', next)

import { useEffect } from 'react'
import { useStore } from '../state/store'
import { resetSettings, setSetting, settingsStore, type Settings } from './store'

export interface UseSettings {
  settings: Settings
  set: <K extends keyof Settings>(key: K, value: Settings[K]) => void
  reset: () => void
}

export function useSettings(): UseSettings {
  const settings = useStore(settingsStore, (s) => s)
  return { settings, set: setSetting, reset: resetSettings }
}

/** One setting, re-rendering only when it changes. */
export function useSetting<K extends keyof Settings>(key: K): Settings[K] {
  return useStore(settingsStore, (s) => s[key])
}

/**
 * Mirror the settings that are CSS side effects, once and globally, so text
 * size and reduced motion do not depend on each control remembering.
 */
export function useSettingsEffects(): void {
  const textScale = useSetting('textScale')
  const reduceMotion = useSetting('reduceMotion')

  useEffect(() => {
    document.documentElement.style.setProperty('--text-scale', String(1 + textScale * 0.1))
  }, [textScale])

  useEffect(() => {
    const root = document.documentElement
    root.toggleAttribute('data-reduce-motion', reduceMotion)
    root.style.colorScheme = 'dark'
  }, [reduceMotion])
}
