import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { createEngine } from './engineFactory'
import { initUpdates } from './update/controller'
import './styles.css'
import './components/dialogs/dialogs.css'

const root = document.getElementById('root')
if (!root) {
  throw new Error('mumble-neo: no #root element in index.html')
}

// This page's UI build id, the update loop guard and a pending resume, before
// anything renders (web/src/update/).
initUpdates()

// One engine for the page's lifetime (StrictMode re-runs effects, not this).
void createEngine().then(({ engine, kind, reason }) => {
  if (kind === 'fake') console.info(`mumble-neo: fake engine (${reason ?? 'requested'})`)
  createRoot(root).render(
    <StrictMode>
      <App engine={engine} kind={kind} />
    </StrictMode>,
  )
})
