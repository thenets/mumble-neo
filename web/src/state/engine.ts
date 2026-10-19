// Wave 2 (agent 10: UI core) owns this file.
//
// The Engine for components (and dialogs) to call: useEngine() inside the
// tree App renders. This is the app's one EngineContext; the dialogs import
// it through components/dialogs/engineContext.ts. Sending a command and
// surfacing its failure is common enough to have a helper, run(), which
// toasts a failed command (PermissionDenied names the permission and the
// channel) and resolves with the result either way.

import { createContext, useContext } from 'react'
import type { ClientCommand, CommandResult } from '../contracts/commands'
import { toastResult } from '../components/Toast'
import { errorContext } from '../components/dialogs/resultText'
import type { AppEngine } from '../engineFactory'
import { appStore } from './app'

export const EngineContext = createContext<AppEngine | null>(null)

export function useEngine(): AppEngine {
  const engine = useContext(EngineContext)
  if (!engine) throw new Error('useEngine outside <EngineContext.Provider>')
  return engine
}

/** engine.send, with a failure shown as an error toast. */
export async function run<C extends ClientCommand>(engine: AppEngine, cmd: C, what?: string): Promise<CommandResult<C>> {
  const r = await engine.send(cmd)
  toastResult(r, what, { ctx: errorContext(appStore.get()) })
  return r
}
