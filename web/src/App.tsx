import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { ChatPanel } from './components/ChatPanel'
import { Drawer, DrawerToggle, Scrim, useNarrow } from './components/Drawer'
import { JoinScreen } from './components/JoinScreen'
import { MemberList } from './components/MemberList'
import { SettingsPage } from './components/SettingsPage'
import { ServerRail } from './components/ServerRail'
import { UserTile } from './components/UserTile'
import { SignInScreen } from './components/SignInScreen'
import { Control, Voice, fetchServers } from './net/connection'
import { fetchMe, signIn, signOut, type Me } from './net/auth'
import type { ChatLine, WireServer, WireStats } from './net/protocol'
import { AUDIO_SLOTS } from './net/protocol'
import type { ServerChoice } from './components/JoinScreen'
import { initialState, reducer } from './state/store'
import { useSettings, useSettingsEffects } from './settings/useSettings'
import { forgetPasswords, loadPassword, savePassword } from './settings/store'
import { useVad } from './settings/vad'

let chatSeq = 0

export default function App() {
  const [state, dispatch] = useReducer(reducer, initialState)
  const voiceRef = useRef<Voice | null>(null)
  const controlRef = useRef<Control | null>(null)
  // WebRTC may only be set up once per session. A duplicate welcome must not
  // produce a second peer connection: the second offer would be answered by the
  // gateway and then the first answer applied to it, which never connects.
  const negotiatedRef = useRef(false)
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set())
  const [servers, setServers] = useState<WireServer[]>([])
  const [allowAny, setAllowAny] = useState(true)
  /** null until /api/me answers (or fails, which means SSO is off). */
  const [me, setMe] = useState<Me | null>(null)
  const meRef = useRef<Me | null>(null)
  meRef.current = me
  /** The gateway refused /api/servers: SSO required and no (or an expired) session. */
  const [serversRefused, setServersRefused] = useState(false)

  const { settings, set, reset } = useSettings()
  useSettingsEffects(settings)

  /** Which surface is showing. Settings is a page, not a channel. */
  const [view, setView] = useState<'conversation' | 'settings'>('conversation')
  const [railOpen, setRailOpen] = useState(false)
  const [membersOpen, setMembersOpen] = useState(false)
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false)
  const [stream, setStream] = useState<MediaStream | null>(null)

  // The gate writes here; PTT reads it. One ref so the VAD effect and the
  // keyboard handlers cannot disagree about who owns the microphone.
  const vadOpenRef = useRef(false)
  // Whether the *user* wants the microphone closed, as opposed to the gate merely
  // not having anything to say yet. The distinction is the whole reason a muted
  // user can get out of being muted: the gate must be allowed to open the
  // microphone again, and it must not be allowed to open it over the top of a mute
  // the user asked for.
  const userMutedRef = useRef(false)

  const railNarrow = useNarrow(860)
  // "Always show member list" pushes the drawer's breakpoint up to the same
  // width the rail uses, so the preference keeps the roster in the grid down to
  // a genuinely narrow viewport instead of pinning it open over the chat.
  const membersBreakpoint = settings.alwaysShowMembers ? 860 : 1100
  const membersNarrow = useNarrow(membersBreakpoint)

  /**
   * applyMute is the only place the application's own mute state changes.
   *
   * Three things have to move together or they disagree: the captured track, what
   * the server is told (so the roster badge is honest for everybody else), and the
   * flag the gate reads. A mute that missed one of them is a mute the user cannot
   * undo, which is the failure this indirection exists to prevent.
   */
  const applyMute = useCallback((muted: boolean, alsoDeafen = false) => {
    userMutedRef.current = muted
    voiceRef.current?.setMuted(muted)
    controlRef.current?.send({ type: 'mute', enabled: muted })
    if (alsoDeafen) controlRef.current?.send({ type: 'deaf', enabled: muted })
  }, [])

  const vadActive = settings.micMode === 'vad'
  const vad = useVad(
    stream,
    // The gate's liveness must not depend on the mute state it produces. It used
    // to: the gate closed, that told the server to mark the user muted, the roster
    // came back saying so, and the next render tore the analyser down -- after
    // which nothing in the app could ever open the microphone again. A gate that
    // cannot reopen is a permanently muted user, which is the one outcome a voice
    // client must never reach.
    vadActive,
    settings.openThresholdDb,
    settings.releaseAfterMs,
    (open) => {
      vadOpenRef.current = open
      // Only the local capture follows the gate. The server is not told, and that
      // is deliberate: the gate opens and closes several times a sentence, and a
      // mute message per transition would be a UserState to murmur and a full
      // roster to every browser, five or six times a second, to describe something
      // that is not a mute. Speaking is already derived from audio arriving.
      if (userMutedRef.current) return
      voiceRef.current?.setMuted(!open)
    },
  )

  /**
   * Join is the one user gesture we get, so it does everything that needs one:
   * opens the socket, asks for the microphone, and builds the peer connection.
   */
  // Load the gateway's server list once, and seed the form from the URL so a
  // link like ?server=mumble.example.com connects without typing.
  //
  // Who we are is asked in parallel. /api/me never fails from the caller's
  // point of view: an older gateway or an error is mode "off", today's form.
  useEffect(() => {
    let cancelled = false
    void fetchServers().then(({ servers: list, allowAny: anyAllowed, unauthorized }) => {
      if (cancelled) return
      setServers(list)
      setAllowAny(anyAllowed)
      setServersRefused(unauthorized)
    })
    void fetchMe().then((answer) => {
      if (!cancelled) setMe(answer)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const join = useCallback(
    async (name: string, server: ServerChoice) => {
      negotiatedRef.current = false
      dispatch({ type: 'phase', phase: 'connecting' })
      // A new attempt: the last one's refusal ("Invalid server password") would
      // otherwise follow the user into the session as an error banner.
      dispatch({ type: 'clearError' })

      const voice = new Voice()
      voiceRef.current = voice

      // Device choices have to be applied before the microphone is opened, or
      // we would be asking for a second capture and orphaning the first.
      if (settings.inputDeviceId) voice.setInputDevice(settings.inputDeviceId)
      if (settings.outputDeviceId) void voice.setOutputDevice(settings.outputDeviceId)
      voice.onLocalStream = (s) => setStream(s)
      voice.setAutoGain(settings.autoGain)

      // A mode that gates the microphone on a key has to start with it closed, or
      // it is a mode that says the opposite of what it does. The capture does not
      // exist yet, so the flag is all that can be set here; the track is muted the
      // moment it does, and the server is told once the control channel is open
      // enough to be written to.
      const pttMode = settings.micMode !== 'vad'
      if (pttMode) userMutedRef.current = true

      try {
        // The microphone first: a denial here is clearer than a failure later.
        await voice.requestMicrophone()
        if (pttMode) voice.setMuted(true)
        dispatch({ type: 'mic', granted: true })
        dispatch({ type: 'unlockAudio' })

        const control = new Control()
        controlRef.current = control

        control.onPhase = (phase) =>
          dispatch({ type: 'phase', phase: phase === 'closed' ? 'idle' : phase })
        control.onMessage = (msg) => {
          switch (msg.type) {
            case 'welcome':
              dispatch({
                type: 'snapshot',
                self: msg.self ?? null,
                channels: msg.channels ?? [],
                users: msg.users ?? [],
                serverLabel: msg.serverName,
                serverAddress: msg.serverAddress,
              })
              dispatch({ type: 'phase', phase: 'negotiating' })
              // The gateway's Mumble session starts unmuted, so a key-gated mode has
              // to state its own silence or the roster tells everybody else the user
              // is live while their track carries nothing. Re-sent on every welcome,
              // because a reconnect means a brand new session on the far side.
              if (pttMode) control.send({ type: 'mute', enabled: true })
              if (!negotiatedRef.current) {
                negotiatedRef.current = true
                void negotiate(control, voice, msg.iceServers ?? [])
              }
              break

            case 'answer':
              void voice.acceptAnswer(msg.sdp ?? '').then(() => {
                dispatch({ type: 'phase', phase: 'connected' })
              })
              break

            case 'roster':
              if (msg.roster) {
                dispatch({
                  type: 'roster',
                  channels: msg.roster.channels,
                  users: msg.roster.users,
                  self: msg.roster.self,
                })
              }
              break

            case 'chat':
              pushChat(msg.from ?? 'unknown', msg.fromSession ?? 0, msg.text ?? '', scopeOf(msg), msg)
              break

            case 'talking':
              dispatch({ type: 'speaking', sessions: msg.speaking ?? [] })
              break

            case 'stats':
              if (msg.stats) {
                dispatch({ type: 'stats', stats: msg.stats })
                // A deliberate debug handle. The end-to-end test drives a real
                // browser and needs a way to read the media path's own numbers,
                // and having the app publish them beats scraping the DOM.
                ;(window as unknown as { __mumbleNeo?: unknown }).__mumbleNeo = {
                  stats: msg.stats,
                  phase: 'connected',
                }
              }
              break

            case 'error':
              if (!negotiatedRef.current) {
                // No welcome yet: the gateway refused the join itself (a wrong
                // server password, a name that is taken, a server that cannot
                // be reached). It keeps the socket open and waits, so without
                // this the form sat on "Connecting…" forever and the user could
                // not correct the password and try again.
                control.close()
                voice.close()
                dispatch({ type: 'phase', phase: 'idle' })
              } else if (msg.code === 'session-replaced') {
                // Another tab or device took this user's place on the server.
                // Stop here and go back to the join form with the reason,
                // rather than reconnecting and kicking the other one in turn.
                control.close()
                voice.close()
                dispatch({ type: 'snapshot', self: null, channels: [], users: [] })
                dispatch({ type: 'phase', phase: 'idle' })
              }
              dispatch({ type: 'error', message: msg.message ?? 'unknown error' })
              break

            case 'denied':
              // `||`, not `??`: an empty message is an error banner that never
              // renders, which is a refusal the user cannot see.
              dispatch({ type: 'error', message: msg.message || 'The server refused that.' })
              break
          }
        }

        control.connect({
          name: name || 'guest',
          serverId: server.id,
          serverAddress: server.address,
          serverPassword: server.password,
        })

        // Remember what the user chose, so the next visit is one click. A
        // signed-in user's name is their account's, not a choice, so it must
        // not overwrite the guest name they would use after signing out.
        if (name && !meRef.current?.authenticated) set('displayName', name)
        if (server.id && settings.rememberPassword && server.password) {
          // Under its own key, never inside the settings payload, so clearing
          // preferences does not silently keep a password around.
          savePassword(server.id, server.password)
        }
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err)
        dispatch({ type: 'error', message: `Microphone: ${text}` })
        dispatch({ type: 'phase', phase: 'idle' })
      }
    },
    // settings is read for device + AGC + mic mode + rememberPassword at join time
    // only, so re-creating this on every settings keystroke would be wrong: the
    // capture has to happen once, on the gesture.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  )

  const pushChat = useCallback(
    (from: string, fromSession: number, text: string, scope: ChatLine['scope'], msg: { channelId?: number; treeId?: number; toSession?: number }) => {
      dispatch({
        type: 'chat',
        line: {
          id: ++chatSeq,
          from,
          fromSession,
          text,
          scope,
          targetId: msg.channelId ?? msg.treeId ?? msg.toSession,
          at: Date.now(),
        },
      })
    },
    [],
  )

  const negotiate = useCallback(async (control: Control, voice: Voice, iceServers: RTCIceServer[]) => {
    try {
      const offer = await voice.createOffer(iceServers)
      control.send({ type: 'offer', sdp: offer })
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      dispatch({ type: 'error', message: `Voice: ${text}` })
      dispatch({ type: 'phase', phase: 'failed' })
    }
  }, [])

  // Mute and deafen are the two that people reach for mid-conversation, and
  // neither needs looking. Push to talk uses the configured key.
  //
  // The effects are split by purpose rather than by key: the latch toggles are
  // bound once and read self off a ref, while PTT is bound to the chosen key and
  // re-binds when that setting changes.
  const selfRef = useRef(state.self)
  selfRef.current = state.self

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const typing = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA'
      if (typing) return

      const self = selfRef.current
      if (!self) return

      if (e.code === 'KeyM') {
        e.preventDefault()
        applyMute(!self.selfMute)
      } else if (e.code === 'KeyD') {
        e.preventDefault()
        // Deafening implies muting, which is why they are not independent here.
        applyMute(!self.selfDeaf, true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [applyMute])

  // The tile polls for stats through a window event rather than a prop, so the
  // polling cadence lives with the thing that needs it.
  useEffect(() => {
    const ask = () => controlRef.current?.send({ type: 'stats' })
    window.addEventListener('mumble-neo:request-stats', ask)
    return () => window.removeEventListener('mumble-neo:request-stats', ask)
  }, [])

  useEffect(() => {
    // Voice-activity mode owns the microphone, so the keyboard must not also
    // toggle it: that would fight the gate and produce a stuck-open mic.
    if (settings.micMode === 'vad') return
    const typing = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      return t?.tagName === 'INPUT' || t?.tagName === 'TEXTAREA'
    }
    const down = (e: KeyboardEvent) => {
      if (e.code !== settings.pttKey || typing(e)) return
      e.preventDefault()
      applyMute(false)
    }
    const up = (e: KeyboardEvent) => {
      if (e.code !== settings.pttKey || typing(e)) return
      e.preventDefault()
      applyMute(true)
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  }, [settings.micMode, settings.pttKey, applyMute])

  // Switching out of voice activity must not leave the microphone held open by the
  // gate, and switching into a key-gated mode must close it. Both are the same
  // statement: the transmission state belongs to the mode.
  const prevMicMode = useRef(settings.micMode)
  useEffect(() => {
    if (prevMicMode.current !== settings.micMode) {
      vadOpenRef.current = false
      applyMute(settings.micMode !== 'vad')
    }
    prevMicMode.current = settings.micMode
  }, [settings.micMode, applyMute])

  // Device changes need a live capture to take effect, which means a new stream
  // on the existing peer connection's track rather than a second one.
  useEffect(() => {
    const voice = voiceRef.current
    if (!voice || !stream) return
    void voice.setOutputDevice(settings.outputDeviceId)
  }, [settings.outputDeviceId, stream])

  useEffect(() => {
    voiceRef.current?.setAutoGain(settings.autoGain)
  }, [settings.autoGain])

  useEffect(
    () => () => {
      controlRef.current?.close()
      voiceRef.current?.close()
    },
    [],
  )

  const current = state.channels.find((c) => c.id === state.currentChannel)
  const connected = state.phase === 'connected'

  if (state.phase === 'idle' || !state.self) {
    // Wait for /api/me before drawing a form: in "required" mode the join form
    // would flash up and then be replaced by the sign-in screen. The wait is
    // one local round trip, and fetchMe gives up after a few seconds.
    if (me === null) return <div className="join" aria-busy="true" />

    const auth = me
    if ((auth.mode === 'required' && !auth.authenticated) || serversRefused) {
      return (
        <SignInScreen
          providerName={auth.providerName}
          expired={auth.authenticated && serversRefused}
          onSignIn={() => signIn(auth)}
        />
      )
    }

    const params = new URLSearchParams(window.location.search)
    return (
      <JoinScreen
        me={auth}
        onSignIn={() => signIn(auth)}
        onSignOut={() => signOut(auth)}
        rememberedPassword={
          settings.rememberPassword ? (id: string) => loadPassword(id) : undefined
        }
        busy={state.phase === 'connecting'}
        error={state.error}
        servers={servers}
        allowAny={allowAny}
        initialServerId={params.get('server') ?? settings.defaultServerId ?? undefined}
        initialAddress={params.get('address') ?? undefined}
        initialName={settings.displayName || undefined}
        initialPassword={
          settings.rememberPassword && settings.defaultServerId
            ? loadPassword(settings.defaultServerId)
            : ''
        }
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

  const railProps = {
    serverName: state.serverLabel,
    channels: state.channels,
    current: state.currentChannel,
    expanded,
    onSelect: (id: number) => controlRef.current?.send({ type: 'join', to: id }),
    onToggle: toggle,
  }

  const memberList = (
    <MemberList
      users={state.users}
      channel={state.currentChannel}
      channelName={current?.name ?? 'root'}
      speaking={state.speaking}
    />
  )

  const anyDrawerOpen = (railNarrow && railOpen) || (membersNarrow && membersOpen)

  return (
    <div className="app">
      {view === 'settings' ? (
        // SettingsPage is its own grid. Wrapping it in .workspace here would
        // nest a 3-column channel grid around a 2-column page grid, and the
        // inner one would be squeezed into the middle track.
        <div className="settings-host">
          <SettingsPage
            settings={settings}
            set={set}
            transport={state.stats?.transport ?? 'webrtc'}
            audioSlots={AUDIO_SLOTS}
            connected={connected}
            rttMs={state.stats?.mumbleRttMs}
            servers={servers}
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
            me={me ?? undefined}
            onSignIn={() => me && signIn(me)}
            onSignOut={() => me && signOut(me)}
          />
        </div>
      ) : (
        <div className="workspace">
          <Scrim visible={anyDrawerOpen} onClick={() => { setRailOpen(false); setMembersOpen(false) }} />

          <Drawer
            open={railOpen}
            onClose={() => setRailOpen(false)}
            breakpoint={860}
            side="left"
          >
            <ServerRail {...railProps} onNavigate={() => setRailOpen(false)} />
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
              <span className="hash" aria-hidden="true">#</span>
              <span>{current?.name ?? 'root'}</span>
              <span className="topic">{current?.description ?? 'Mumble Neo'}</span>
              <span className="spacer"></span>
              <span className="header-count">{countHere(state.users, state.currentChannel)} in channel</span>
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
              placeholder={`Message #${current?.name ?? 'root'}`}
              disabled={!connected}
              groupMessages={settings.groupMessages}
              sendKey={settings.sendKey}
              onSend={(text) =>
                controlRef.current?.send({ type: 'chat', message: text, channelId: state.currentChannel })
              }
            />
          </main>

          {/* "Always show member list" raises the width at which the roster
              becomes a drawer rather than pinning it open over the chat. The
              preference is about keeping the column in the grid at ordinary
              laptop widths, not about defeating the drawer entirely — a
              permanently overlaid roster at 400px would cover the conversation. */}
          <Drawer
            open={membersOpen}
            onClose={() => setMembersOpen(false)}
            breakpoint={membersBreakpoint}
            side="right"
          >
            {memberList}
          </Drawer>
        </div>
      )}

      {state.error ? <Banner message={state.error} /> : null}

      {view === 'conversation' && diagnosticsOpen ? (
        <DiagnosticsPanel stats={state.stats} onClose={() => setDiagnosticsOpen(false)} />
      ) : null}

      <UserTile
        self={state.self}
        speaking={state.speaking.has(state.self.session)}
        // Not gated on the panel. The tile renders a status line from this, so
        // withholding it left every user staring at a permanent "connecting…" on a
        // connection that was working the whole time -- which is indistinguishable
        // from being unable to connect. The panel decides what else is shown, not
        // whether the data exists.
        stats={state.stats}
        autoGain={settings.autoGain}
        vadOpen={vadActive && vad.open}
        onMute={(muted) => {
          if (muted) vadOpenRef.current = false
          applyMute(muted)
        }}
        onDeaf={(deafened) => applyMute(deafened, true)}
        onAutoGain={(enabled) => set('autoGain', enabled)}
        onDisconnect={() => {
          controlRef.current?.close()
          voiceRef.current?.close()
          location.reload()
        }}
        onOpenSettings={() => setView('settings')}
      />
    </div>
  )
}

function countHere(users: { channel: number }[], channel: number): number {
  let n = 0
  for (const u of users) if (u.channel === channel) n++
  return n
}

/**
 * The stats panel, lifted out of UserTile so it can be opened from Settings as
 * well as by clicking the identity.
 */
function DiagnosticsPanel({
  stats,
  onClose,
}: {
  stats: WireStats | null
  onClose: () => void
}) {
  if (!stats) return null
  return (
    <div className="banner diagnostics" role="status">
      <span className={`dot ${stats.connected ? 'is-ok' : 'is-bad'}`} />
      <span className="spacer">
        transport {stats.transport} · {stats.connected ? 'connected' : 'disconnected'} · out{' '}
        {stats.packetsSent} · in {stats.packetsRecv} · mumble in {stats.mumbleRecv} · mumble out{' '}
        {stats.mumbleSent}
        {stats.candidatePair ? ` · path ${stats.candidatePair}` : ''}
      </span>
      <button onClick={onClose} aria-label="Close diagnostics">
        ✕
      </button>
    </div>
  )
}

function scopeOf(msg: { channelId?: number; treeId?: number; toSession?: number }): ChatLine['scope'] {
  if (msg.channelId !== undefined) return 'channel'
  if (msg.treeId !== undefined) return 'tree'
  if (msg.toSession !== undefined) return 'direct'
  return 'system'
}

/**
 * An error banner that owns its own dismissal.
 *
 * Errors here are usually transient (a permission denial, a brief disconnect),
 * so letting the reader clear it beats leaving it up until the next event.
 */
function Banner({ message }: { message: string }) {
  const [hidden, setHidden] = useState(false)
  if (hidden) return null
  return (
    <div className="banner is-error" role="alert">
      <span className="dot is-bad" />
      <span className="spacer">{message}</span>
      <button onClick={() => setHidden(true)} aria-label="Dismiss">
        ✕
      </button>
    </div>
  )
}
