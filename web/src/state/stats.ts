// Fast-changing engine telemetry, each in its own store so only the few
// components that show it re-render: the mic level (~20 Hz), the engine
// stats (~1 Hz), and the browser identity.

import type { EngineStats, IdentityInfo, MicStatus } from '../contracts/engine'
import { createStore, useStore } from './store'

export interface Level {
  db: number
  clip: boolean
  open: boolean
  /** Gate threshold in force, gain, and (automatic audio) noise floor and speech, as the engine reports them. */
  thresholdDb?: number
  gainDb?: number
  noiseDb?: number
  voiced?: boolean
}

export const levelStore = createStore<Level>({ db: -70, clip: false, open: false })
export const statsStore = createStore<EngineStats | null>(null)
export const identityStore = createStore<IdentityInfo | null>(null)

export const useLevel = (): Level => useStore(levelStore, (s) => s)
export const useStats = (): EngineStats | null => useStore(statsStore, (s) => s)
export const useIdentity = (): IdentityInfo | null => useStore(identityStore, (s) => s)

/** The microphone as the engine last reported it (the mic information bar). */
export const micStore = createStore<MicStatus>({ state: 'off' })
export const useMic = (): MicStatus => useStore(micStore, (s) => s)
