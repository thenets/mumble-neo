// The Engine the dialogs talk to. App (or the dialogs lab) wraps the tree in
// <EngineContext.Provider value={engine}>.

import { createContext, useContext } from 'react'
import type { Engine } from '../../contracts/engine'

export const EngineContext = createContext<Engine | null>(null)

export function useEngine(): Engine {
  const engine = useContext(EngineContext)
  if (!engine) throw new Error('useEngine: no EngineContext.Provider above this component')
  return engine
}
