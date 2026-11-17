// Screen routing and layout only. State lives in the stores (state/), the
// engine is bound to them once (state/bind.ts), and every panel reads its own
// slice. Screens:
//
//   probing           nothing yet (a few ms)
//   unsupported       UnsupportedScreen (.unsupported)
//   join              JoinScreen, also through the connection phases until
//                     the first sync, so a refusal returns the usable form;
//                     while the page joins again by itself on load
//                     (state/autoJoin.ts), only "Connecting to … as …"
//   workspace         the conversation window (channels + chat + members,
//                     the voice bar; under 640px wide the phone layout,
//                     PhoneWorkspace), or the settings page; a
//                     ConnectionBanner while reconnecting; the cameras of
//                     your channel (CameraGrid) and the screen share
//                     viewer above the chat while you watch one
//
// Dialogs, the photo viewer, the context menu, the local-volume popover and
// the toasts are rendered once here and opened through their stores (a failed
// command is a toast: state/engine.ts run()).
//
// In the desktop app (desktop/bridge.ts) App also keeps its status, badge and
// global push-to-talk key up to date (desktop/controller.ts), and the hotkey
// controller takes that key's presses like the in-page one. Where the app
// draws native window chrome (desktop/nativeChrome.ts: the Tauri app on
// macOS), the command bar moves into its toolbar (NativeToolbar) and the
// conversation window stays maximized, with nothing to restore to.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { probeCompat, type CompatReport } from './compat/probe'
import { ChannelTree } from './components/ChannelTree'
import { CameraGrid } from './components/Camera'
import { ChatPanel } from './components/ChatPanel'
import { ClassicWarning } from './components/Classic'
import { MicBar } from './components/MicBar'
import { ConnectionBanner, ListenOnlyBanner } from './components/ConnectionBanner'
import { ContextMenu } from './components/ContextMenu'
import { DialogHost } from './components/DialogHost'
import { diagnosticsLine } from './components/diagnostics'
import { CommandBar } from './components/CommandBar'
import { NativeToolbar, useNativeChrome } from './components/NativeToolbar'
import type { RailControl } from './components/nativeToolbarModel'
import { Glyph } from './components/convIcons'
import { Pane, useDrawerFocus, useEscape, useFold, useNarrow } from './components/Drawer'
import { FileDropOverlay } from './components/FileDrop'
import { PHONE_MAX, PhoneWorkspace } from './components/PhoneWorkspace'
import { JoinScreen } from './components/JoinScreen'
import { LocalVolumePopover } from './components/LocalVolumePopover'
import { markdownToText } from './components/dialogs/markdown'
import { MemberList } from './components/MemberList'
import { PhotoViewerHost } from './components/photo/PhotoViewer'
import { formatBitrate, ScreenViewer } from './components/ScreenViewer'
import { SettingsPage } from './components/SettingsPage'
import { ToastHost } from './components/Toast'
import { UnsupportedScreen } from './components/UnsupportedScreen'
import { UpdateNotice } from './components/UpdateNotice'
import { toggleDeaf, toggleMute, UserTile } from './components/UserTile'
import type { ConnectOptions, ShareLayerStats } from './contracts/engine'
import type { ClientError } from './contracts/errors'
import { desktopBridge } from './desktop/bridge'
import { startDesktop } from './desktop/controller'
import type { AppEngine, EngineKind } from './engineFactory'
import { attachHotkeys, Hotkeys, type HotkeyConfig } from './input/hotkeys'
import { appStore, dispatch, selfUser, useApp } from './state/app'
import { bindEngine } from './state/bind'
import { dialogStore } from './state/dialogs'
import { EngineContext, useEngine } from './state/engine'
import { autoJoinPlan, claimAutoJoin, joinedElsewhere, noteJoin, readJoinRecord, startJoinMemory } from './state/joinMemory'
import { shareStatsStore } from './state/share'
import { useIdentity, useStats } from './state/stats'
import { shallowArray, useStore } from './state/store'
import { setUi, uiStore, useUi } from './state/ui'
import { loadPassword, savePassword, setSetting, settingsStore, tokensFor, type Settings } from './settings/store'
import { useSetting, useSettingsEffects } from './settings/useSettings'
import { toast } from './components/Toast'
import { peekResume, prepareConnect, startUpdates, takeResume } from './update/controller'
import { GlassWindow } from './vista'

const CONNECTING = new Set(['fetching-info', 'connecting', 'authenticating', 'syncing'])

export default function App({ engine, kind }: { engine: AppEngine; kind: EngineKind }) {
  useEffect(() => bindEngine(engine, kind), [engine, kind])
  useEffect(() => startUpdates(), [])
  useEffect(() => startJoinMemory(), [])
  useEffect(() => {
    const desktop = desktopBridge()
    return desktop ? startDesktop(desktop) : undefined
  }, [])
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
      <PhotoViewerHost />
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

/** The form's prompt when the server wants a password it was not given. */
const NEEDS_PASSWORD: ClientError = { code: 'wrong-password', message: 'This server needs a password.', retriable: false, field: 'password' }

function Join({ fake }: { fake: boolean }) {
  const engine = useEngine()
  const status = useApp((s) => s.status)
  const joinError = useApp((s) => s.joinError)
  const identity = useIdentity()
  const rememberPassword = useSetting('rememberPassword')
  const [initial] = useState(() => {
    const s = settingsStore.get()
    const resume = peekResume()
    if (resume) return { address: resume.address, name: resume.name }
    return { address: new URLSearchParams(location.search).get('address') ?? s.defaultAddress, name: s.displayName }
  })
  // Joining again by itself on load (state/autoJoin.ts). While that attempt
  // runs the form is only "Connecting to … as …" and Cancel.
  const [plan] = useState(() =>
    autoJoinPlan(() => ({
      record: readJoinRecord(),
      name: initial.name,
      address: initial.address,
      password: settingsStore.get().rememberPassword ? loadPassword(initial.address) : '',
      resume: peekResume() !== null,
      host: location.host,
    })),
  )
  const [auto, setAuto] = useState(() =>
    plan?.kind === 'join' ? { server: plan.address || location.host, name: plan.name, password: plan.password !== '' } : null,
  )
  // In place of the engine's error: the server wants a password it was not given.
  const [prompt, setPrompt] = useState(() => (plan?.kind === 'form' && plan.reason === 'needs-password' ? NEEDS_PASSWORD : null))
  const error = prompt ?? joinError

  const join = (o: ConnectOptions) => {
    dispatch({ type: 'connecting' })
    setPrompt(null)
    setSetting('displayName', o.name)
    if (settingsStore.get().rememberPassword) savePassword(o.address ?? '', o.password ?? '')
    setUi({ address: o.address ?? '' })
    noteJoin(o)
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

  // The one automatic attempt of this page load, without a gesture (the
  // engine starts the audio on the first click or key). Not while another
  // tab is in a session: joining would replace that one.
  const cancelled = useRef(false)
  useEffect(() => {
    const p = claimAutoJoin()
    if (p?.kind !== 'join') return
    void joinedElsewhere().then((elsewhere) => {
      if (cancelled.current) return
      if (elsewhere) setAuto(null)
      else join({ name: p.name, ...(p.address ? { address: p.address } : {}), ...(p.password ? { password: p.password } : {}) })
    })
    // Once per page load (claimAutoJoin), on the first render of the join form.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The attempt stopped short of a sync: back to the form, the reason under
  // its field. Refused for the password without one sent: the server wants one.
  const attempting = useRef(false)
  useEffect(() => {
    if (!auto) return
    if (CONNECTING.has(status.phase)) attempting.current = true
    else if (status.phase === 'idle' && attempting.current) {
      if (status.error?.code === 'wrong-password' && !auto.password) setPrompt(NEEDS_PASSWORD)
      setAuto(null)
    }
  }, [auto, status])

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
        auto={auto}
        onCancel={() => {
          cancelled.current = true
          setAuto(null)
        }}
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
        globalEnabled: () => appStore.get().status.phase === 'connected',
      },
      hotkeyConfig(settingsStore.get()),
    )
    const detach = attachHotkeys(window, hk)
    const offGlobal = desktopBridge()?.onPushToTalk((down) => hk.pushToTalk(down))
    // The Whisper menu's latched target; dropped when its binding is deleted.
    let latched = -1
    const syncLatch = () => {
      const t = uiStore.get().whisperTarget
      if (t !== 0 && !settingsStore.get().voiceTargets.some((b) => b.id === t)) {
        setUi({ whisperTarget: 0 })
        return
      }
      if (t === latched) return
      latched = t
      hk.latch(t)
    }
    const off = settingsStore.subscribe(() => {
      hk.configure(hotkeyConfig(settingsStore.get()))
      syncLatch()
    })
    const offUi = uiStore.subscribe(syncLatch)
    const offApp = appStore.subscribe(() => {
      if (appStore.get().status.phase !== 'connected') {
        hk.releaseAll()
        // A new session starts on normal talk.
        if (uiStore.get().whisperTarget !== 0) setUi({ whisperTarget: 0 })
      }
    })
    syncLatch()
    return () => {
      off()
      offUi()
      offApp()
      offGlobal?.()
      detach()
    }
  }, [engine])
}

function Shell({ listenOnly }: { listenOnly: boolean }) {
  const engine = useEngine()
  const view = useUi((s) => s.view)
  const [listenOnlyDismissed, setListenOnlyDismissed] = useState(false)
  const phone = useNarrow(PHONE_MAX)
  const [storedMaximized, setMaximized] = useMaximized()
  // Native chrome: the app window is the window; always maximized.
  const chrome = useNativeChrome()
  const maximized = chrome !== null || storedMaximized
  const [rail, setRail] = useState<RailControl | null>(null)
  useHotkeys(engine)
  const toolbar = chrome ? <NativeToolbar chrome={chrome} rail={view === 'settings' || phone ? null : rail} /> : null

  const notices = (
    <>
      <ConnectionBanner />
      <UpdateNotice />
      <ClassicWarning />
      <MicBar phone={phone} />
      {listenOnly && !listenOnlyDismissed ? <ListenOnlyBanner onDismiss={() => setListenOnlyDismissed(true)} /> : null}
    </>
  )

  // Settings draws its own window; the notices float above it. Over a
  // maximized conversation window it floats on top, the conversation staying
  // visible (and inert) behind it.
  if (view === 'settings') {
    return (
      <>
        {toolbar}
        {maximized && !phone ? <Workspace listenOnly={listenOnly} notices={null} maximized setMaximized={setMaximized} native={chrome !== null} inert /> : null}
        <div className="conv-notices is-floating">{notices}</div>
        <SettingsPage />
      </>
    )
  }
  if (phone)
    return (
      <>
        {toolbar}
        <PhoneWorkspace notices={notices} diagnostics={<Diagnostics />} />
      </>
    )
  return (
    <>
      {toolbar}
      <Workspace listenOnly={listenOnly} notices={notices} maximized={maximized} setMaximized={setMaximized} native={chrome !== null} onRail={setRail} />
    </>
  )
}

function Diagnostics() {
  return useUi((s) => s.diagnosticsOpen) ? <DiagnosticsPanel /> : null
}

/**
 * The conversation window: one dark glass window filling the viewport, the
 * command bar, the notices, then channels | chat | members, the diagnostics
 * line and the voice bar. The panes fold into drawers as the window narrows
 * (container queries in conversation.css; Drawer.tsx useFold tells the
 * components the same widths).
 */
const MAXIMIZED_KEY = 'mumble-neo:window:maximized'

/** Whether the conversation window fills the browser: yes by default; restoring it is remembered in this browser (best effort). */
function useMaximized(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => {
    try {
      return localStorage.getItem(MAXIMIZED_KEY) !== '0'
    } catch {
      return true
    }
  })
  const set = useCallback((next: boolean) => {
    setOn(next)
    try {
      if (next) localStorage.removeItem(MAXIMIZED_KEY)
      else localStorage.setItem(MAXIMIZED_KEY, '0')
    } catch {
      // Private mode or blocked storage: the choice just doesn't outlive the page.
    }
  }, [])
  return [on, set]
}

function Workspace({
  listenOnly,
  notices,
  maximized,
  setMaximized,
  native = false,
  onRail,
  inert = false,
}: {
  listenOnly: boolean
  notices: ReactNode
  maximized: boolean
  setMaximized: (on: boolean) => void
  /** The app's native toolbar has the commands (NativeToolbar): no command bar, no maximize or restore. */
  native?: boolean
  /** With `native`: the channels toggle, for the toolbar. */
  onRail?: (rail: RailControl | null) => void
  /** Behind a floating window (Settings): shown but not interactive. */
  inert?: boolean
}) {
  const alwaysShowMembers = useSetting('alwaysShowMembers')
  const diagnosticsOpen = useUi((s) => s.diagnosticsOpen)
  const windowRef = useRef<HTMLElement>(null)
  const fold = useFold(windowRef, alwaysShowMembers)
  const [railOpen, setRailOpen] = useState(false)
  const [membersOpen, setMembersOpen] = useState(false)
  const railRef = useRef<HTMLDivElement>(null)
  const membersRef = useRef<HTMLDivElement>(null)
  const railToggle = useRef<HTMLButtonElement>(null)
  const membersToggle = useRef<HTMLButtonElement>(null)
  const closeAll = useCallback(() => {
    setRailOpen(false)
    setMembersOpen(false)
  }, [])

  const channelId = useApp((s) => selfUser(s)?.channel ?? null)
  const channelName = useApp((s) => (channelId === null ? '' : (s.channels.get(channelId)?.name ?? '')))
  const serverName = useApp((s) => s.config?.serverName || 'Mumble Neo')
  const isRoot = useApp((s) => channelId !== null && s.channels.get(channelId)?.parent === null)
  const crumbs = useApp(
    (s) => {
      const out: string[] = []
      const seen = new Set<number>()
      let id: number | null = channelId
      while (id !== null && !seen.has(id)) {
        seen.add(id)
        const ch = s.channels.get(id)
        if (!ch || ch.parent === null) break
        out.unshift(ch.name || 'Unnamed')
        id = ch.parent
      }
      return out
    },
    shallowArray,
  )
  const topic = useApp((s) => {
    const d = channelId === null ? undefined : s.channels.get(channelId)?.description
    return d ? markdownToText(d).replace(/\s+/g, ' ').slice(0, 200) : ''
  })
  const count = useApp((s) => {
    let n = 0
    for (const u of s.users.values()) if (u.channel === channelId) n++
    return n
  })
  const title = isRoot || !channelName ? serverName : channelName

  const railActive = fold.rail && railOpen
  const membersActive = fold.members && membersOpen
  useEscape(railActive || membersActive, closeAll)
  useDrawerFocus(railActive, railRef, railToggle)
  useDrawerFocus(membersActive, membersRef, membersToggle)
  const toggleRail = useCallback(() => {
    setRailOpen((v) => !v)
    setMembersOpen(false)
  }, [])
  useEffect(() => {
    if (!onRail) return
    onRail({ folded: fold.rail, open: railActive, toggle: toggleRail })
    return () => onRail(null)
  }, [onRail, fold.rail, railActive, toggleRail])
  // A drawer left open across a widening would cover the layout that no longer needs it.
  useEffect(() => {
    if (!fold.rail && railOpen) setRailOpen(false)
    if (!fold.members && membersOpen) setMembersOpen(false)
  }, [fold.rail, fold.members, railOpen, membersOpen])

  return (
    <GlassWindow
      ref={windowRef}
      fill
      maximized={maximized}
      inert={inert || undefined}
      aria-hidden={inert || undefined}
      onMaximize={native ? undefined : () => setMaximized(true)}
      onTitleDoubleClick={native ? undefined : () => setMaximized(true)}
      className="conv-window"
      clientClassName={`conv${alwaysShowMembers ? ' conv--pinned' : ''}`}
      title={`Mumble Neo — ${title}`}
      toolbar={
        <nav className="v-address conv-address" aria-label="Location">
          <Glyph name="server" className="conv-address__server" />
          <span className="conv-address__crumb">{serverName}</span>
          {crumbs.map((c, i) => (
            <span key={i} className="conv-address__step">
              <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M6 4l4 4-4 4" />
              </svg>
              <span className="conv-address__crumb">{c}</span>
            </span>
          ))}
        </nav>
      }
    >
      {native ? null : (
        <CommandBar
          railFolded={fold.rail}
          railOpen={railActive}
          railToggleRef={railToggle}
          onRestore={maximized ? () => setMaximized(false) : undefined}
          onToggleRail={toggleRail}
        />
      )}
      <div className="conv-notices">{notices}</div>

      <div className="conv-body workspace">
        <Pane side="left" folded={fold.rail} open={railOpen} id="conv-pane-channels" paneRef={railRef}>
          <ChannelTree onNavigate={() => setRailOpen(false)} />
        </Pane>

        <main className="conv-main">
          <header className="conv-header">
            <h1 className="conv-header__name">{channelName && !isRoot ? channelName : serverName}</h1>
            {topic ? (
              <span className="conv-header__topic" title={topic}>
                {topic}
              </span>
            ) : null}
            <span className="conv-header__spacer" />
            {fold.members ? (
              <button
                ref={membersToggle}
                className="conv-header__count is-toggle"
                type="button"
                data-members-toggle
                aria-expanded={membersActive}
                aria-controls="conv-pane-members"
                title="Show who is in this channel"
                onClick={() => {
                  setMembersOpen((v) => !v)
                  setRailOpen(false)
                }}
              >
                <Glyph name="members" size={14} />
                {count} in channel
              </button>
            ) : (
              <span className="conv-header__count">
                <Glyph name="members" size={14} />
                {count} in channel
              </span>
            )}
          </header>
          <div className="conv-main__split">
            <CameraGrid />
            <ScreenViewer />
            <ChatPanel />
          </div>
        </main>

        {railActive || membersActive ? (
          <button className={`conv-scrim scrim is-${railActive ? 'left' : 'right'}`} type="button" tabIndex={-1} aria-label="Close panel" onClick={closeAll} />
        ) : null}

        <Pane side="right" folded={fold.members} open={membersOpen} id="conv-pane-members" paneRef={membersRef}>
          <MemberList />
        </Pane>
      </div>

      {diagnosticsOpen ? <DiagnosticsPanel /> : null}
      <UserTile listenOnly={listenOnly} />
      <FileDropOverlay rootRef={windowRef} enabled={!inert} />
    </GlassWindow>
  )
}

/** Your share's layers, when there are several: each one's size and rate, or that it is paused. */
function layersText(layers: ShareLayerStats[] | undefined): string {
  if (!layers || layers.length < 2) return ''
  const one = (l: ShareLayerStats) => `${l.width}×${l.height} ${l.paused ? 'paused' : formatBitrate(l.bitrate)}`
  return ` (layers ${layers.map(one).join(', ')})`
}

function DiagnosticsPanel() {
  const stats = useStats()
  const sharing = useStore(shareStatsStore, (s) => s.outgoing ?? null)
  const close = () => setUi({ diagnosticsOpen: false })
  return (
    <div id="conv-diagnostics" className="conv-diag diagnostics" role="status">
      <span className="conv-diag__text">
        {stats ? (
          <>
            {diagnosticsLine(stats)}
            {sharing
              ? ` · sharing ${sharing.width}×${sharing.height} ${Math.round(sharing.fps)} fps ${formatBitrate(sharing.bitrate)}, ${sharing.dropped} dropped${layersText(sharing.layers)}`
              : null}
          </>
        ) : (
          'No stats received yet.'
        )}
      </span>
      <button className="v-btn v-btn--icon conv-sq" type="button" onClick={close} aria-label="Close diagnostics" title="Close diagnostics">
        <Glyph name="close" />
      </button>
    </div>
  )
}
