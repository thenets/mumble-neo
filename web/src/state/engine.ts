// Wave 2 (agent 10: UI core) owns this file.
//
// The Engine for components (and dialogs) to call: useEngine() inside the
// tree App renders. Sending a command and surfacing its failure is common
// enough to have a helper, run(), which shows a failed command's message in
// the error banner and resolves with the result either way.

import { createContext, useContext } from 'react'
import type { ClientCommand, CommandResult } from '../contracts/commands'
import type { AppEngine } from '../engineFactory'
import { dispatch } from './app'

export const EngineContext = createContext<AppEngine | null>(null)

export function useEngine(): AppEngine {
  const engine = useContext(EngineContext)
  if (!engine) throw new Error('useEngine outside <EngineContext.Provider>')
  return engine
}

/** engine.send, with a failure shown in the error banner. */
export async function run<C extends ClientCommand>(engine: AppEngine, cmd: C): Promise<CommandResult<C>> {
  const r = await engine.send(cmd)
  if (!r.ok) dispatch({ type: 'notice', message: r.error.message || r.error.code })
  return r
}
