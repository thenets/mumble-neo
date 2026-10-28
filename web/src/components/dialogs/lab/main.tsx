// Dialogs lab (dev only, /dialogs-lab.html): every admin dialog mounted
// against FakeEngine, bound to the core stores exactly as App binds them, with buttons to open each one, a context menu demo,
// toasts, and a switch that drops your permissions to the defaults so the
// disabled states can be checked. The theme follows the browser's colour
// scheme (Settings' default), or ?theme=light|dark. Driven by the
// Playwright check in lab/check.mjs.

import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../../../styles.css'
import '../../../vista/index.css'
import '../dialogs.css'
// The context menu and toasts are styled with the conversation window.
import '../../conversation.css'
import { Wallpaper } from '../../../vista'
import type { InfoResponse } from '../../../contracts/api'
import { PERM_ALL, PERM_DEFAULT } from '../../../contracts/domain'
import { FakeEngine } from '../../../contracts/fakeEngine'
import { openDialog, type DialogRequest } from '../../../state/dialogs'
import { showContextMenu } from '../../../state/contextMenu'
import { ContextMenu } from '../../ContextMenu'
import { DialogHost } from '../../DialogHost'
import { ToastHost, toast } from '../../Toast'
import { setSetting } from '../../../settings/store'
import { startTheme, useTheme } from '../../../settings/theme'
import { useSetting } from '../../../settings/useSettings'
import { bindEngine } from '../../../state/bind'
import { EngineContext } from '../engineContext'
import { useServerState } from '../serverState'

const themeParam = new URLSearchParams(location.search).get('theme')
setSetting('theme', themeParam === 'light' || themeParam === 'dark' ? themeParam : 'system')
startTheme()

const engine = new FakeEngine({ script: false, phaseDelayMs: 0 })
bindEngine(engine, 'fake')
// A known starting target: Alice and Carol by fingerprint, and Gaming with links.
setSetting('voiceTargets', [
  { id: 1, label: 'Team', key: 'KeyT', targets: [{ fingerprints: ['2'.padStart(64, 'a'), '4'.padStart(64, 'a')] }, { channel: 2, links: true }] },
])
engine.connect({ name: 'Me' })

const FAKE_INFO: InfoResponse = {
  name: 'Fake Neo',
  version: '0.0.0-lab',
  protocol: 1,
  webtransport: {
    url: 'https://192.0.2.10:8443/neo/v1',
    certHashes: ['n2Lb0hT9yQ4yJ0x0w6mT4m6M5bTq3bLz8m4wq0t1a2c=', 'Zq9mX3v8s2n1b0c4d5e6f7g8h9i0j1k2l3m4n5o6p7q='],
    certNotAfter: new Date(Date.now() + 9 * 86_400_000).toISOString(),
  },
  passwordRequired: false,
  maxUsers: 100,
}
const fetchInfo = async () => FAKE_INFO

export const LAB_DIALOGS: { label: string; req: DialogRequest }[] = [
  { label: 'Create channel', req: { kind: 'channelEdit', parent: 0 } },
  { label: 'Edit channel', req: { kind: 'channelEdit', channelId: 2 } },
  { label: 'Channel links', req: { kind: 'channelLink', channelId: 2 } },
  { label: 'ACL (root)', req: { kind: 'acl', channelId: 0 } },
  { label: 'ACL (Gaming)', req: { kind: 'acl', channelId: 2 } },
  { label: 'Kick', req: { kind: 'kickBan', session: 3, ban: false } },
  { label: 'Ban', req: { kind: 'kickBan', session: 4, ban: true } },
  { label: 'Ban list', req: { kind: 'banList' } },
  { label: 'Registered users', req: { kind: 'registeredUsers' } },
  { label: 'User info', req: { kind: 'userInfo', session: 2 } },
  { label: 'My comment', req: { kind: 'comment' } },
  { label: 'Alice’s comment', req: { kind: 'comment', session: 2 } },
  { label: 'Avatar', req: { kind: 'avatar' } },
  { label: 'Voice targets', req: { kind: 'voiceTargets' } },
  { label: 'Server info', req: { kind: 'serverInfo' } },
  { label: 'Identity', req: { kind: 'identity' } },
  { label: 'Encryption details', req: { kind: 'encryption' } },
  { label: 'Server status', req: { kind: 'serverStatus' } },
]

function limit(on: boolean) {
  const st = engine.status()
  if (st.phase !== 'connected') return
  for (const id of [0, 1, 2, 3, 4, 5, 100, 101]) {
    engine.inject({ kind: 'permission', channel: id, permissions: on ? PERM_DEFAULT : PERM_ALL, flush: id === 0 })
  }
}

function Lab() {
  const s = useServerState()
  const targets = useSetting('voiceTargets')
  const [limited, setLimited] = useState(false)
  const theme = useTheme()

  useEffect(() => limit(limited), [limited])

  return (
    <main className={`lab v-${theme}`}>
      <h1>Dialogs lab</h1>
      <p className="lab-status" data-testid="status">
        {s.session === null ? 'connecting…' : `connected as session ${s.session} · ${s.channels.size} channels · ${s.users.size} users`}
      </p>
      <label className="lab-limit">
        <input type="checkbox" checked={limited} onChange={(e) => setLimited(e.target.checked)} /> Default permissions only
      </label>
      <div className="lab-grid">
        {LAB_DIALOGS.map((d) => (
          <button key={d.label} type="button" className="v-btn dlg-btn" data-lab={d.label} onClick={() => openDialog(d.req)}>
            {d.label}
          </button>
        ))}
        <button
          type="button"
          className="v-btn dlg-btn"
          data-lab="Context menu"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            showContextMenu({ clientX: e.clientX || r.left, clientY: e.clientY || r.bottom }, [
              { label: 'User info', onSelect: () => openDialog({ kind: 'userInfo', session: 2 }) },
              { label: 'Edit comment', onSelect: () => openDialog({ kind: 'comment', session: 2 }) },
              { label: 'Disabled item', onSelect: () => {}, disabled: true },
              { separator: true },
              { label: 'Kick…', onSelect: () => openDialog({ kind: 'kickBan', session: 2, ban: false }), danger: true },
              { label: 'Ban…', onSelect: () => openDialog({ kind: 'kickBan', session: 2, ban: true }), danger: true },
            ])
          }}
        >
          Context menu
        </button>
        <button type="button" className="v-btn dlg-btn" data-lab="Toasts" onClick={() => {
          toast('Saved.', { kind: 'success' })
          toast('Permission denied: you need “Write ACL” in #Lobby.', { kind: 'error' })
        }}>
          Toasts
        </button>
      </div>
      <pre className="lab-state" data-testid="targets">{JSON.stringify({ targets })}</pre>
      <DialogHost fetchInfo={fetchInfo} />
    </main>
  )
}

const style = document.createElement('style')
style.textContent = `
  body { overflow: auto; }
  .lab { padding: 16px; max-width: 900px; margin: 16px auto; background: var(--v-client-bg); border: 1px solid rgb(0 0 0 / 0.5); }
  .lab h1 { font-size: 22px; margin: 0 0 4px; }
  .lab-status { color: var(--v-fg-muted); margin: 0 0 12px; font-size: 13px; }
  .lab-limit { display: inline-flex; gap: 8px; align-items: center; margin-bottom: 16px; font-size: 14px; }
  .lab-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 8px; }
  .lab-state { margin-top: 16px; font-size: 11px; color: var(--v-fg-faint); white-space: pre-wrap; overflow-wrap: anywhere; }
`
document.head.appendChild(style)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <EngineContext.Provider value={engine}>
      <Wallpaper />
      <Lab />
      <ToastHost />
      <ContextMenu />
    </EngineContext.Provider>
  </StrictMode>,
)
