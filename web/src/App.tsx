import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { ChatPanel } from './components/ChatPanel'
import { JoinScreen } from './components/JoinScreen'
import { MemberList } from './components/MemberList'
import { ServerRail } from './components/ServerRail'
import { UserTile } from './components/UserTile'
import { Control, Voice, fetchServers } from './net/connection'
import type { ChatLine, WireServer } from './net/protocol'
import type { ServerChoice } from './components/JoinScreen'
import { initialState, reducer } from './state/store'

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
  const [autoGain, setAutoGain] = useState(true)
  const [servers, setServers] = useState<WireServer[]>([])
  const [allowAny, setAllowAny] = useState(true)

  /**
   * Join is the one user gesture we get, so it does everything that needs one:
   * opens the socket, asks for the microphone, and builds the peer connection.
   */
  // Load the gateway's server list once, and seed the form from the URL so a
  // link like ?server=mumble.example.com connects without typing.
  useEffect(() => {
    let cancelled = false
    void fetchServers().then(({ servers: list, allowAny: anyAllowed }) => {
      if (cancelled) return
      setServers(list)
      setAllowAny(anyAllowed)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const join = useCallback(async (name: string, server: ServerChoice) => {
    negotiatedRef.current = false
    dispatch({ type: 'phase', phase: 'connecting' })

    const voice = new Voice()
    voiceRef.current = voice

    try {
      // The microphone first: a denial here is clearer than a failure later.
      await voice.requestMicrophone()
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
            if (!negotiatedRef.current) {
              negotiatedRef.current = true
              void negotiate(control, voice)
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
          case 'denied':
            dispatch({ type: 'error', message: msg.message ?? 'unknown error' })
            break
        }
      }

      control.connect({
        name: name || 'guest',
        serverId: server.id,
        serverAddress: server.address,
        serverPassword: server.password,
      })
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      dispatch({ type: 'error', message: `Microphone: ${text}` })
      dispatch({ type: 'phase', phase: 'idle' })
    }
  }, [])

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

  const negotiate = useCallback(async (control: Control, voice: Voice) => {
    try {
      const offer = await voice.createOffer()
      control.send({ type: 'offer', sdp: offer })
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      dispatch({ type: 'error', message: `Voice: ${text}` })
      dispatch({ type: 'phase', phase: 'failed' })
    }
  }, [])

  // Keyboard shortcuts, bound once. Mute and deafen are the two that people reach
  // for mid-conversation, and push-to-talk needs to work without looking.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const typing = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA'
      if (typing) return

      const self = state.self
      if (!self) return

      if (e.code === 'KeyM') {
        e.preventDefault()
        controlRef.current?.send({ type: 'mute', enabled: !self.selfMute })
        voiceRef.current?.setMuted(!self.selfMute)
      } else if (e.code === 'KeyD') {
        e.preventDefault()
        controlRef.current?.send({ type: 'deaf', enabled: !self.selfDeaf })
        voiceRef.current?.setMuted(!self.selfDeaf)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [state.self])

  // The tile polls for stats through a window event rather than a prop, so the
  // polling cadence lives with the thing that needs it.
  useEffect(() => {
    const ask = () => controlRef.current?.send({ type: 'stats' })
    window.addEventListener('mumble-neo:request-stats', ask)
    return () => window.removeEventListener('mumble-neo:request-stats', ask)
  }, [])

  // Push to talk: hold space to talk, release to mute. Applies to everyone, since
  // it is how most people expect to use a voice app.
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return
      const target = e.target as HTMLElement | null
      if (target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA') return
      e.preventDefault()
      if (state.self?.selfMute) {
        voiceRef.current?.setMuted(false)
        controlRef.current?.send({ type: 'mute', enabled: false })
      }
    }
    const up = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return
      const target = e.target as HTMLElement | null
      if (target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA') return
      e.preventDefault()
      voiceRef.current?.setMuted(true)
      controlRef.current?.send({ type: 'mute', enabled: true })
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  }, [state.self?.selfMute])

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
    const params = new URLSearchParams(window.location.search)
    return (
      <JoinScreen
        busy={state.phase === 'connecting'}
        error={state.error}
        servers={servers}
        allowAny={allowAny}
        initialServerId={params.get('server') ?? undefined}
        initialAddress={params.get('address') ?? undefined}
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

  return (
    <div className="app">
      <div className="workspace">
        <ServerRail
          serverName={state.serverLabel}
          channels={state.channels}
          current={state.currentChannel}
          expanded={expanded}
          onSelect={(id) => controlRef.current?.send({ type: 'join', to: id })}
          onToggle={toggle}
        />

        <main className="main">
          <div className="main-header">
            <span>#</span>
            <span>{current?.name ?? 'root'}</span>
            <span className="topic">{current?.description ?? 'Mumble Neo'}</span>
          </div>

          <ChatPanel
            lines={state.chat}
            placeholder={`Message #${current?.name ?? 'root'}`}
            disabled={!connected}
            onSend={(text) =>
              controlRef.current?.send({ type: 'chat', message: text, channelId: state.currentChannel })
            }
          />
        </main>

        <MemberList
          users={state.users}
          channel={state.currentChannel}
          channelName={current?.name ?? 'root'}
          speaking={state.speaking}
        />
      </div>

      {state.error ? <Banner message={state.error} /> : null}

      <UserTile
        self={state.self}
        speaking={state.speaking.has(state.self.session)}
        stats={state.stats}
        autoGain={autoGain}
        onMute={(muted) => {
          voiceRef.current?.setMuted(muted)
          controlRef.current?.send({ type: 'mute', enabled: muted })
        }}
        onDeaf={(deafened) => {
          voiceRef.current?.setMuted(deafened)
          controlRef.current?.send({ type: 'deaf', enabled: deafened })
        }}
        onAutoGain={(enabled) => {
          setAutoGain(enabled)
          voiceRef.current?.setAutoGain(enabled)
        }}
        onDisconnect={() => {
          controlRef.current?.close()
          voiceRef.current?.close()
          location.reload()
        }}
      />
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