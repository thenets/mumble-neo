// Screen routing and layout only. State lives in the stores (state/), the
// engine is bound to them once (state/bind.ts), and every panel reads its own
// slice. Screens:
//
//   probing           nothing yet (a few ms)
//   unsupported       UnsupportedScreen (.unsupported)
//   join              JoinScreen, also through the connection phases until
//                     the first sync, so a refusal returns the usable form
//   workspace         rail + chat + members, or the settings page; a
//                     ConnectionBanner while reconnecting; the screen share
//                     viewer above the chat while you watch one
//
// Dialogs, the context menu, the local-volume popover and the toasts are
// rendered once here and opened through their stores (a failed command is a
// toast: state/engine.ts run()).

import { useCallback, useEffect, useState } from 'react'
import { probeCompat, type CompatReport } from './compat/probe'
import { ChannelTree } from './components/ChannelTree'
import { ChatPanel } from './components/ChatPanel'
import { ConnectionBanner, ListenOnlyBanner } from './components/ConnectionBanner'
import { ContextMenu } from './components/ContextMenu'
import { DialogHost } from './components/DialogHost'
import { Drawer, DrawerToggle, Scrim, useNarrow } from './components/Drawer'
import { JoinScreen } from './components/JoinScreen'
import { LocalVolumePopover } from './components/LocalVolumePopover'
import { markdownToText } from './components/dialogs/markdown'
import { MemberList } from './components/MemberList'
import { formatBitrate, ScreenViewer } from './components/ScreenViewer'
import { SettingsPage } from './components/SettingsPage'
import { ToastHost } from './components/Toast'
import { UnsupportedScreen } from './components/UnsupportedScreen'
import { UpdateNotice } from './components/UpdateNotice'
import { toggleDeaf, toggleMute, UserTile } from './components/UserTile'
import type { ConnectOptions } from './contracts/engine'
import type { AppEngine, EngineKind } from './engineFactory'
import { attachHotkeys, Hotkeys, type HotkeyConfig } from './input/hotkeys'
import { appStore, dispatch, selfUser, useApp } from './state/app'
import { bindEngine } from './state/bind'
import { dialogStore } from './state/dialogs'
import { EngineContext, useEngine } from './state/engine'
import { shareStatsStore } from './state/share'
import { useIdentity, useStats } from './state/stats'
import { useStore } from './state/store'
import { setUi, useUi } from './state/ui'
import { loadPassword, savePassword, setSetting, settingsStore, tokensFor, type Settings } from './settings/store'
import { useSetting, useSettingsEffects } from './settings/useSettings'
import { toast } from './components/Toast'
import { peekResume, prepareConnect, startUpdates, takeResume } from './update/controller'

const CONNECTING = new Set(['fetching-info', 'connecting', 'authenticating', 'syncing'])

export default function App({ engine, kind }: { engine: AppEngine; kind: EngineKind }) {
  useEffect(() => bindEngine(engine, kind), [engine, kind])
  useEffect(() => startUpdates(), [])
  useSettingsEffects()
  const compat = useCompat(kind)
  const status = useApp((s) => s.status)
  const synced = useApp((s) => s.synced)

  let screen
  if (!compat) screen = null
  else if (compat.missing.length) screen = <UnsupportedScreen missing={compat.missing} />
  else if (status.phase === 'unsupported') screen = <UnsupportedScreen missing={status.missing} />
  else if (synced && (status.phase === 'connected' || status.phase === 'reconnecting' || CONNECTING.has(status.phase)))
    screen = <Shell listenOnly={compat.listenOnly} />
  else screen = <Join fake={kind === 'fake'} />

  return (
    <EngineContext.Provider value={engine}>
      {screen}
      <DialogHost />
      <ContextMenu />
      <LocalVolumePopover />
      <ToastHost />
    </EngineContext.Provider>
  )
}

/**
 * The browser probe. The fake engine needs none of it, so it is skipped
 * there (a LAN http:// dev server is not a secure context) unless ?probe is
 * set, which is how a test sees the UnsupportedScreen without a server.
 */
function useCompat(kind: EngineKind): CompatReport | null {
  const [report, setReport] = useState<CompatReport | null>(null)
  useEffect(() => {
    const params = new URLSearchParams(location.search)
    if (kind === 'fake' && !params.has('probe')) {
      setReport({ missing: [], listenOnly: params.has('listen-only') })
      return
    }
    let live = true
    void probeCompat(window as never).then((r) => live && setReport(r))
    return () => {
      live = false
    }
  }, [kind])
  return report
}

function Join({ fake }: { fake: boolean }) {
  const engine = useEngine()
  const status = useApp((s) => s.status)
  const error = useApp((s) => s.joinError)
  const identity = useIdentity()
  const rememberPassword = useSetting('rememberPassword')
  const [initial] = useState(() => {
    const s = settingsStore.get()
    const resume = peekResume()
    if (resume) return { address: resume.address, name: resume.name }
    return { address: new URLSearchParams(location.search).get('address') ?? s.defaultAddress, name: s.displayName }
  })

  const join = (o: ConnectOptions) => {
    dispatch({ type: 'connecting' })
    setSetting('displayName', o.name)
    if (settingsStore.get().rememberPassword) savePassword(o.address ?? '', o.password ?? '')
    setUi({ address: o.address ?? '' })
    const tokens = tokensFor(settingsStore.get(), o.address ?? '')
    // Synchronously inside the submit gesture: audio needs it.
    engine.connect(prepareConnect(tokens.length ? { ...o, tokens } : o))
  }

  // Back from an update reload while joined: join the same server and
  // channel again, as a reconnect would (no gesture this time; browsers that
  // keep the activation across a same-origin reload start the audio anyway).
  useEffect(() => {
    const r = takeResume()
    if (!r) return
    const password = r.password ? loadPassword(r.address) : ''
    if (r.password && !password) {
      toast('Updated to the latest version. Enter the server password to join again.', { kind: 'info', timeoutMs: 8000 })
      return
    }
    join({
      name: r.name,
      ...(r.address ? { address: r.address } : {}),
      ...(password ? { password } : {}),
      ...(r.channel !== undefined ? { lastChannel: r.channel } : {}),
    })
    // Once, on the first render of the join form.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <>
      <UpdateNotice floating />
      <JoinScreen
        status={status}
        error={error}
        initialAddress={initial.address}
        initialName={initial.name}
        passwordFor={loadPassword}
        rememberPassword={rememberPassword}
        onRememberPassword={(v) => setSetting('rememberPassword', v)}
        fingerprint={identity?.fingerprint}
        temporaryIdentity={identity?.temporary}
        fake={fake}
        onJoin={join}
      />
    </>
  )
}

function hotkeyConfig(s: Settings): HotkeyConfig {
  return { micMode: s.micMode, pttKey: s.pttKey, bindings: s.voiceTargets.filter((b) => b.key) }
}

function useHotkeys(engine: AppEngine) {
  useEffect(() => {
    const hk = new Hotkeys(
      {
        setTransmit: (t) => engine.setTransmit(t),
        toggleMute: () => {
          const me = selfUser(appStore.get())
          if (me) engine.setTransmit(toggleMute(me))
        },
        toggleDeaf: () => {
          const me = selfUser(appStore.get())
          if (me) engine.setTransmit(toggleDeaf(me))
        },
        enabled: () => appStore.get().status.phase === 'connected' && dialogStore.get() === null,
      },
      hotkeyConfig(settingsStore.get()),
    )
    const detach = attachHotkeys(window, hk)
    const off = settingsStore.subscribe(() => hk.configure(hotkeyConfig(settingsStore.get())))
    const offApp = appStore.subscribe(() => {
      if (appStore.get().status.phase !== 'connected') hk.releaseAll()
    })
    return () => {
      off()
      offApp()
      detach()
    }
  }, [engine])
}

function Shell({ listenOnly }: { listenOnly: boolean }) {
  const engine = useEngine()
  const view = useUi((s) => s.view)
  const diagnosticsOpen = useUi((s) => s.diagnosticsOpen)
  const [listenOnlyDismissed, setListenOnlyDismissed] = useState(false)
  useHotkeys(engine)

  return (
    <div className="app">
      <div className="app-notices">
        <ConnectionBanner />
        <UpdateNotice />
        {listenOnly && !listenOnlyDismissed ? <ListenOnlyBanner onDismiss={() => setListenOnlyDismissed(true)} /> : null}
      </div>

      {view === 'settings' ? (
        <div className="settings-host">
          <SettingsPage />
        </div>
      ) : (
        <Workspace />
      )}

      <div className="app-alerts">
        {diagnosticsOpen && view === 'conversation' ? <DiagnosticsPanel /> : null}
      </div>

      <UserTile listenOnly={listenOnly} />
    </div>
  )
}

function Workspace() {
  const alwaysShowMembers = useSetting('alwaysShowMembers')
  const [railOpen, setRailOpen] = useState(false)
  const [membersOpen, setMembersOpen] = useState(false)
  const membersBreakpoint = alwaysShowMembers ? 860 : 1100
  const railNarrow = useNarrow(860)
  const membersNarrow = useNarrow(membersBreakpoint)
  const closeRail = useCallback(() => setRailOpen(false), [])
  const closeMembers = useCallback(() => setMembersOpen(false), [])

  const channelId = useApp((s) => selfUser(s)?.channel ?? null)
  const channelName = useApp((s) => (channelId === null ? '' : (s.channels.get(channelId)?.name ?? '')))
  const topic = useApp((s) => {
    const d = channelId === null ? undefined : s.channels.get(channelId)?.description
    return d ? markdownToText(d).replace(/\s+/g, ' ').slice(0, 200) : (s.config?.serverName ?? '')
  })
  const count = useApp((s) => {
    let n = 0
    for (const u of s.users.values()) if (u.channel === channelId) n++
    return n
  })

  const anyDrawerOpen = (railNarrow && railOpen) || (membersNarrow && membersOpen)

  return (
    <div className={`workspace${alwaysShowMembers ? ' members-pinned' : ''}`}>
      <Scrim
        visible={anyDrawerOpen}
        onClick={() => {
          setRailOpen(false)
          setMembersOpen(false)
        }}
      />

      <Drawer open={railOpen} onClose={closeRail} breakpoint={860} side="left">
        <ChannelTree onNavigate={closeRail} />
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
          <span className="name">{channelName || 'Root'}</span>
          <span className="topic" title={topic}>
            {topic}
          </span>
          <span className="spacer"></span>
          <span className="header-count">{count} in channel</span>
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
        <div className="main-split">
          <ScreenViewer />
          <ChatPanel />
        </div>
      </main>

      <Drawer open={membersOpen} onClose={closeMembers} breakpoint={membersBreakpoint} side="right">
        <MemberList />
      </Drawer>
    </div>
  )
}

function DiagnosticsPanel() {
  const stats = useStats()
  const sharing = useStore(shareStatsStore, (s) => s.outgoing ?? null)
  const close = () => setUi({ diagnosticsOpen: false })
  return (
    <div className="banner diagnostics" role="status">
      <span className={`dot ${stats?.connected ? 'is-ok' : 'is-bad'}`} aria-hidden="true" />
      <span className="spacer">
        {stats ? (
          <>
            webtransport{stats.fallbackStream ? ' (stream fallback)' : ''} · {stats.connected ? 'connected' : 'disconnected'} · sent{' '}
            {stats.datagramsSent} · received {stats.datagramsRecv} · encoded {stats.framesEncoded} · rtt{' '}
            {stats.rttMs !== undefined ? Math.round(stats.rttMs) : '—'} ms · voice rtt{' '}
            {stats.voiceRttMs !== undefined ? Math.round(stats.voiceRttMs) : '—'} ms · speakers {Object.keys(stats.speakers).length}
            {sharing
              ? ` · sharing ${sharing.width}×${sharing.height} ${Math.round(sharing.fps)} fps ${formatBitrate(sharing.bitrate)}, ${sharing.dropped} dropped`
              : null}
          </>
        ) : (
          'No stats received yet.'
        )}
      </span>
      <button className="banner-close" type="button" onClick={close} aria-label="Close diagnostics">
        ✕
      </button>
    </div>
  )
}
