// Wave 2 (agent 10: UI core) owns this file.
//
// The one place that decides which Engine the app runs:
//
//   ?fake / ?fake=1   contracts/fakeEngine (scripted, no server, no audio)
//   ?fake=0           the real engine, even in dev
//   otherwise         the real engine (engine/client.ts), except that a dev
//                     server with no mumble-neo server behind its /api proxy
//                     falls back to the fake, and so does a build where
//                     engine/client.ts does not exist yet.
//
// engine/client.ts is loaded through import.meta.glob so this file compiles
// and builds whether or not that module exists. It must export a factory:
// `export function createEngine(): Engine` (createWorkerEngine or a default
// export are accepted too).

import type { DeviceSettings, Engine, PlayoutSettings } from './contracts/engine'
import { FakeEngine } from './contracts/fakeEngine'
import { INFO_PATH } from './contracts/api'
import { settingsStore } from './settings/store'

export type { DeviceSettings, PlayoutSettings }

/** Optional engine methods, feature-detected: the UI calls them when present. */
export interface EngineExtras {
  setDevices?(d: DeviceSettings): void
  setPlayout?(p: PlayoutSettings): void
  /** Positional panning: true/false forces it, null follows the server's suggest_positional. */
  setPositional?(on: boolean | null): void
  /** The mixed output as a MediaStream (local recording); null when there is no audio graph. */
  recordOutput?(): MediaStream | null
  stopRecordOutput?(): void
}

export type AppEngine = Engine & EngineExtras
export type EngineKind = 'fake' | 'real'

export interface CreatedEngine {
  engine: AppEngine
  kind: EngineKind
  /** Why the fake was chosen, for the console. */
  reason?: string
}

/** What the app hands the real engine's factory. */
interface ClientEngineOptions {
  /** Plugin origins for the window.mumbleNeo bridge, read live from settings. */
  allowedOrigins?: () => string[]
}

type ClientModule = {
  createEngine?: (o?: ClientEngineOptions) => Engine
  createWorkerEngine?: (o?: ClientEngineOptions) => Engine
  default?: (o?: ClientEngineOptions) => Engine
}

const clientModules = import.meta.glob<ClientModule>('./engine/client.ts')

export function wantsFake(search: string): boolean | null {
  const v = new URLSearchParams(search).get('fake')
  if (v === null) return null
  return v !== '0' && v !== 'false'
}

export async function createEngine(search = window.location.search): Promise<CreatedEngine> {
  const fake = (reason: string): CreatedEngine => {
    const engine = new FakeEngine()
    // Test handle for the scripted engine (inject events, simulateReconnect).
    ;(window as { __mumbleNeoFake?: FakeEngine }).__mumbleNeoFake = engine
    return { engine, kind: 'fake', reason }
  }
  const want = wantsFake(search)
  if (want === true) return fake('?fake')

  const load = clientModules['./engine/client.ts']
  if (!load) return fake('engine/client.ts is not built yet')

  if (want === null && import.meta.env.DEV && !(await serverAnswers())) return fake(`no server behind ${INFO_PATH}`)

  try {
    const mod = await load()
    const factory = mod.createEngine ?? mod.createWorkerEngine ?? mod.default
    if (typeof factory !== 'function') return fake('engine/client.ts exports no createEngine()')
    return { engine: factory({ allowedOrigins: () => settingsStore.get().pluginOrigins }), kind: 'real' }
  } catch (err) {
    console.warn('mumble-neo: the real engine failed to start; using the fake', err)
    return fake('the real engine failed to start')
  }
}

async function serverAnswers(): Promise<boolean> {
  try {
    const ctl = new AbortController()
    const t = setTimeout(() => ctl.abort(), 1500)
    const r = await fetch(INFO_PATH, { signal: ctl.signal })
    clearTimeout(t)
    return r.ok
  } catch {
    return false
  }
}
