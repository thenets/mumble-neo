// Wave 2 (agent 10: UI core) owns this file.
//
// Wave 0 stub: the app runs against contracts/fakeEngine (there is no real
// engine yet; `?fake=1` will keep selecting it once engine/client.ts exists).
// It keeps the existing components working on the new contracts/domain types
// so the UI agents start from a running app.

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { ChatPanel } from './components/ChatPanel'
import { Drawer, DrawerToggle, Scrim, useNarrow } from './components/Drawer'
import { JoinScreen } from './components/JoinScreen'
import { MemberList } from './components/MemberList'
import { SettingsPage } from './components/SettingsPage'
import { ServerRail } from './components/ServerRail'
import { UserTile } from './components/UserTile'
import type { ConnectOptions, Engine, EngineStats } from './contracts/engine'
import { FakeEngine } from './contracts/fakeEngine'
import type { VadState } from './audio/gate'
import { channelViews, initialState, reducer, selfUser, userViews } from './state/store'
import { useSettings, useSettingsEffects } from './settings/useSettings'
import { forgetPasswords, loadPassword, savePassword } from './settings/store'

/** Which engine to run. Only the fake exists until Wave 2 lands engine/client.ts. */
function createEngine(): Engine {
  // TODO(Wave 2): `new URLSearchParams(location.search).has('fake')` ? FakeEngine : createWorkerEngine()
  return new FakeEngine()
}

const CONNECTING = new Set(['fetching-info', 'connecting', 'authenticating', 'syncing'])

export default function App() {
  const engine = useMemo(createEngine, [])
  const [state, dispatch] = useReducer(reducer, initialState)
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set())
  const [fingerprint, setFingerprint] = useState<string>()
  const [vad, setVad] = useState<VadState>({ open: false, db: -70, clipping: false })
  const fingerprintRef = useRef<string | undefined>(undefined)
  fingerprintRef.current = fingerprint

  const { settings, set, reset } = useSettings()
  useSettingsEffects(settings)

  const [view, setView] = useState<'conversation' | 'settings'>('conversation')
  const [railOpen, setRailOpen] = useState(false)
  const [membersOpen, setMembersOpen] = useState(false)
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)

  const railNarrow = useNarrow(860)
  const membersBreakpoint = settings.alwaysShowMembers ? 860 : 1100
  const membersNarrow = useNarrow(membersBreakpoint)

  useEffect(() => {
    const offs = [
      engine.on('status', (status) => dispatch({ type: 'status', status })),
      engine.on('event', (event) => dispatch({ type: 'event', event })),
      engine.on('talking', (t) => dispatch({ type: 'talking', session: t.session, on: t.on })),
      engine.on('stats', (stats) => {
        dispatch({ type: 'stats', stats })
        publishDebug(engine, stats, fingerprintRef.current)
      }),
      engine.on('level', (l) => setVad({ open: l.open, db: l.db, clipping: l.clip })),
    ]
    void engine.getIdentity().then((id) => setFingerprint(id.fingerprint))
    // Unsubscribe only: StrictMode re-runs this effect on the same engine.
    return () => {
      for (const off of offs) off()
    }
  }, [engine])

  // The gate follows the settings live; the engine applies it to the next frame.
  useEffect(() => {
    engine.setGate({
      mode: settings.micMode,
      thresholdDb: settings.openThresholdDb,
      releaseMs: settings.releaseAfterMs,
      preRollFrames: 2,
    })
  }, [engine, settings.micMode, settings.openThresholdDb, settings.releaseAfterMs])

  const self = selfUser(state)
  const selfRef = useRef(self)
  selfRef.current = self

  const setMute = useCallback(
    (muted: boolean, alsoDeafen = false) => {
      engine.setTransmit(alsoDeafen ? { selfMute: muted, selfDeaf: muted } : { selfMute: muted })
    },
    [engine],
  )

  const fail = useCallback((message: string) => dispatch({ type: 'error', message }), [])

  // M and D toggle mute and deafen; the PTT key drives the gate in PTT modes.
  useEffect(() => {
    const typing = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      return t?.tagName === 'INPUT' || t?.tagName === 'TEXTAREA'
    }
    const down = (e: KeyboardEvent) => {
      if (typing(e)) return
      const me = selfRef.current
      if (!me) return
      if (e.code === 'KeyM') {
        e.preventDefault()
        setMute(!me.selfMute)
      } else if (e.code === 'KeyD') {
        e.preventDefault()
        setMute(!me.selfDeaf, true)
      } else if (settings.micMode !== 'vad' && e.code === settings.pttKey) {
        e.preventDefault()
        engine.setTransmit({ pttDown: true })
      }
    }
    const up = (e: KeyboardEvent) => {
      if (settings.micMode !== 'vad' && e.code === settings.pttKey && !typing(e)) {
        e.preventDefault()
        engine.setTransmit({ pttDown: false })
      }
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  }, [engine, setMute, settings.micMode, settings.pttKey])

  const join = (options: ConnectOptions) => {
    dispatch({ type: 'clearError' })
    set('displayName', options.name)
    const key = options.address ?? ''
    if (settings.rememberPassword && options.password) savePassword(key, options.password)
    engine.connect(options)
  }

  const phase = state.status.phase
  const channels = channelViews(state)
  const users = userViews(state)
  const current = self ? state.channels.get(self.channel) : undefined
  const connected = phase === 'connected'

  if (!self || phase === 'idle' || CONNECTING.has(phase)) {
    const params = new URLSearchParams(window.location.search)
    const address = params.get('address') ?? settings.defaultServerId ?? ''
    return (
      <JoinScreen
        busy={CONNECTING.has(phase)}
        error={state.status.phase === 'idle' ? (state.status.error ?? null) : null}
        initialAddress={address}
        initialName={settings.displayName || undefined}
        initialPassword={settings.rememberPassword ? loadPassword(address) : ''}
        {...(fingerprint ? { fingerprint } : {})}
        onJoin={join}
      />
    )
  }

  const toggle = (id: number) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const moveTo = (id: number) => {
    void engine.send({ type: 'userState', channel: id }).then((r) => {
      if (!r.ok) fail(r.error.message)
    })
  }

  const anyDrawerOpen = (railNarrow && railOpen) || (membersNarrow && membersOpen)
  const serverName = state.config?.serverName ?? 'Mumble Neo'

  return (
    <div className="app">
      {phase === 'reconnecting' ? (
        <div className="banner connection-banner" role="status">
          <span className="dot is-bad" />
          <span className="spacer">Reconnecting… {state.status.phase === 'reconnecting' ? state.status.lastError.message : ''}</span>
          <button onClick={() => engine.retryNow()}>Retry now</button>
        </div>
      ) : null}

      {view === 'settings' ? (
        <div className="settings-host">
          <SettingsPage
            settings={settings}
            set={set}
            transport="webtransport"
            connected={connected}
            {...(state.stats?.rttMs !== undefined ? { rttMs: Math.round(state.stats.rttMs) } : {})}
            {...(fingerprint ? { fingerprint } : {})}
            vad={vad}
            micMode={settings.micMode}
            onOpenDiagnostics={() => {
              setView('conversation')
              setDiagnosticsOpen(true)
            }}
            onForgetServers={() => {
              forgetPasswords()
              reset()
            }}
            onReset={reset}
            onClose={() => setView('conversation')}
          />
        </div>
      ) : (
        <div className="workspace">
          <Scrim
            visible={anyDrawerOpen}
            onClick={() => {
              setRailOpen(false)
              setMembersOpen(false)
            }}
          />

          <Drawer open={railOpen} onClose={() => setRailOpen(false)} breakpoint={860} side="left">
            <ServerRail
              serverName={serverName}
              channels={channels}
              current={self.channel}
              expanded={expanded}
              onSelect={moveTo}
              onToggle={toggle}
              onNavigate={() => setRailOpen(false)}
            />
          </Drawer>

          <main className="main">
            <div className="main-header">
              <DrawerToggle
                target="rail"
                open={railOpen}
                narrow={railNarrow}
                onClick={() => {
                  setRailOpen((v) => !v)
                  setMembersOpen(false)
                }}
                label="Open channels"
                icon="menu"
              />
              <span className="hash" aria-hidden="true">
                #
              </span>
              <span>{current?.name ?? 'Root'}</span>
              <span className="topic">{current?.description ?? serverName}</span>
              <span className="spacer"></span>
              <span className="header-count">{users.filter((u) => u.channel === self.channel).length} in channel</span>
              <DrawerToggle
                target="members"
                open={membersOpen}
                narrow={membersNarrow}
                onClick={() => {
                  setMembersOpen((v) => !v)
                  setRailOpen(false)
                }}
                label="Open member list"
                icon="people"
              />
            </div>

            <ChatPanel
              lines={state.chat}
              placeholder={`Message #${current?.name ?? 'Root'}`}
              disabled={!connected}
              groupMessages={settings.groupMessages}
              sendKey={settings.sendKey}
              onSend={(text) => {
                void engine.send({ type: 'text', channels: [self.channel], message: text }).then((r) => {
                  if (!r.ok) fail(r.error.message)
                  else
                    dispatch({
                      type: 'chat',
                      line: { id: 0, from: self.name, fromSession: self.session, text, scope: 'channel', targetId: self.channel, at: Date.now() },
                    })
                })
              }}
            />
          </main>

          <Drawer open={membersOpen} onClose={() => setMembersOpen(false)} breakpoint={membersBreakpoint} side="right">
            <MemberList users={users} channel={self.channel} channelName={current?.name ?? 'Root'} speaking={state.talking} />
          </Drawer>
        </div>
      )}

      {state.error ? <Banner key={state.error} message={state.error} onClose={() => dispatch({ type: 'clearError' })} /> : null}

      {view === 'conversation' && diagnosticsOpen ? (
        <DiagnosticsPanel stats={state.stats} onClose={() => setDiagnosticsOpen(false)} />
      ) : null}

      <UserTile
        self={self}
        speaking={state.talking.has(self.session)}
        stats={state.stats}
        autoGain={settings.autoGain}
        vadOpen={settings.micMode === 'vad' && vad.open}
        onMute={(muted) => setMute(muted)}
        onDeaf={(deafened) => setMute(deafened, true)}
        onAutoGain={(enabled) => set('autoGain', enabled)}
        onDisconnect={() => engine.disconnect()}
        onOpenSettings={() => setView('settings')}
      />
    </div>
  )
}

/** window.__mumbleNeo: the e2e suites read the engine's own numbers here. */
function publishDebug(engine: Engine, stats: EngineStats, fingerprint: string | undefined) {
  const { speakers, ...rest } = stats
  window.__mumbleNeo = {
    phase: engine.status().phase,
    version: import.meta.env.MODE,
    identity: { fingerprint: fingerprint ?? '' },
    stats: rest,
    speakers,
  }
}

function DiagnosticsPanel({ stats, onClose }: { stats: EngineStats | null; onClose: () => void }) {
  if (!stats) return null
  return (
    <div className="banner diagnostics" role="status">
      <span className={`dot ${stats.connected ? 'is-ok' : 'is-bad'}`} />
      <span className="spacer">
        {stats.transport} · {stats.connected ? 'connected' : 'disconnected'} · sent {stats.datagramsSent} · received{' '}
        {stats.datagramsRecv} · encoded {stats.framesEncoded} · rtt {stats.rttMs ?? '—'} ms
      </span>
      <button onClick={onClose} aria-label="Close diagnostics">
        ✕
      </button>
    </div>
  )
}

/** An error banner with its own dismissal. */
function Banner({ message, onClose }: { message: string; onClose: () => void }) {
  return (
    <div className="banner is-error" role="alert">
      <span className="dot is-bad" />
      <span className="spacer">{message}</span>
      <button onClick={onClose} aria-label="Dismiss">
        ✕
      </button>
    </div>
  )
}
