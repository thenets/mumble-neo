// Wave 2 (agent 10: UI core) owns this file.

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { createEngine } from './engineFactory'
import './styles.css'
import './components/dialogs/dialogs.css'

const root = document.getElementById('root')
if (!root) {
  throw new Error('mumble-neo: no #root element in index.html')
}

// One engine for the page's lifetime (StrictMode re-runs effects, not this).
void createEngine().then(({ engine, kind, reason }) => {
  if (kind === 'fake') console.info(`mumble-neo: fake engine (${reason ?? 'requested'})`)
  createRoot(root).render(
    <StrictMode>
      <App engine={engine} kind={kind} />
    </StrictMode>,
  )
})
