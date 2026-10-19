// The Engine the dialogs talk to: the UI core's one EngineContext
// (state/engine.ts), re-exported so the dialogs keep their import path. App
// (or the dialogs lab) wraps the tree in <EngineContext.Provider value={engine}>.

export { EngineContext, useEngine } from '../../state/engine'
