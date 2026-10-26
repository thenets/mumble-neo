import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { createEngine } from './engineFactory'
import { initUpdates } from './update/controller'
import { startTheme } from './settings/theme'
import './styles.css'
// After the old sheet: the Vista primitives (v-*) win their ties with it.
import './vista/index.css'
// Screen areas, after the primitives they build on.
import './components/join.css'
import './components/dialogs/dialogs.css'
import './components/conversation.css'
import './components/phone.css'
import { Wallpaper } from './vista'

const root = document.getElementById('root')
if (!root) {
  throw new Error('mumble-neo: no #root element in index.html')
}

// This page's UI build id, the update loop guard and a pending resume, before
// anything renders (web/src/update/).
initUpdates()

// The stored theme (or the device's) on <html> now, before the first render:
// the windows paint in the right theme from the start.
startTheme()

// One engine for the page's lifetime (StrictMode re-runs effects, not this).
void createEngine().then(({ engine, kind, reason }) => {
  if (kind === 'fake') console.info(`mumble-neo: fake engine (${reason ?? 'requested'})`)
  createRoot(root).render(
    <StrictMode>
      {/* Behind everything (z-index -1); the screens draw their glass windows over it. */}
      <Wallpaper />
      <App engine={engine} kind={kind} />
    </StrictMode>,
  )
})
