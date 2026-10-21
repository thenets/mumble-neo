// The voice bar: who you are, what the connection is doing, and the four
// controls you actually need (automatic audio, mic, headphones, power) plus settings.
// Mute and deafen are latched buttons, because a toggle whose state you
// cannot see is a toggle you get wrong; deafening implies muting.
//
// Screen sharing sits beside REC and works like it: a latched button, shown
// while the server allows sharing. Starting opens a small panel with the
// Share audio checkbox (remembered) and the button whose click opens the
// browser's screen picker; while live, a second latched button turns share
// audio on and off. A button that cannot act stays focusable
// (aria-disabled) and says why in its tooltip.

import { useEffect, useRef, useState } from 'react'
import type { User } from '../contracts/domain'
import type { ConnectionStatus, EngineStats, TransmitState, TransportPath } from '../contracts/engine'
import { selfUser, useApp } from '../state/app'
import { useEngine } from '../state/engine'
import { setRecording, useLocalRecording } from '../state/recording'
import { ownShare, setSharingAudio, shareBlocker, startSharing, stopSharing, useLocalShare, useShareSupport } from '../state/share'
import { useStats } from '../state/stats'
import { useTalking } from '../state/talking'
import { setUi } from '../state/ui'
import { setSetting } from '../settings/store'
import { useSetting } from '../settings/useSettings'
import { Avatar } from './Avatar'
import { Icon } from './icons'

/** RTT above this is shown as a quality warning (amber). */
export const RTT_WARN_MS = 250

export interface TileStatus {
  /** "connected · 18 ms": the part before " · " is dropped on narrow screens. */
  label: string
  detail: string
  tone: 'ok' | 'warn' | 'bad'
}

/** The session's path as the UI names it. */
export function pathLabel(path: TransportPath): string {
  return path === 'relay' ? 'Relay (TCP)' : 'QUIC'
}

export function tileStatus(status: ConnectionStatus, stats: EngineStats | null, listenOnly: boolean): TileStatus {
  switch (status.phase) {
    case 'connected': {
      if (!stats) return { label: listenOnly ? 'listen only' : 'connected', detail: 'Waiting for the first stats report', tone: 'ok' }
      const rtt = stats.rttMs !== undefined ? `${Math.round(stats.rttMs)} ms` : ''
      const head = listenOnly ? 'listen only' : stats.fallbackStream ? 'stream fallback' : 'connected'
      // The relay works, but voice rides TCP: a quality warning, like the stream fallback.
      const relay = stats.transport === 'relay'
      const warn = (stats.rttMs ?? 0) > RTT_WARN_MS || Boolean(stats.fallbackStream) || relay
      // "connected · relay · 18 ms": narrow screens drop the head and keep "relay · 18 ms".
      const parts = [head, ...(relay ? ['relay'] : []), ...(rtt ? [rtt] : [])]
      return {
        label: parts.join(' · '),
        detail:
          `${pathLabel(stats.transport)}` +
          (relay ? ' (UDP did not reach the server; everything rides a WebSocket over HTTPS)' : '') +
          `${stats.fallbackStream ? ' (voice on the fallback stream, not datagrams)' : ''}: ` +
          `sent ${stats.datagramsSent}, received ${stats.datagramsRecv}, encoded ${stats.framesEncoded}` +
          (stats.voiceRttMs !== undefined ? `; voice RTT ${Math.round(stats.voiceRttMs)} ms` : ''),
        tone: warn ? 'warn' : 'ok',
      }
    }
    case 'reconnecting':
      return { label: `reconnecting · attempt ${status.attempt}`, detail: status.lastError.message, tone: 'bad' }
    case 'idle':
      return { label: 'not connected', detail: status.error?.message ?? '', tone: 'bad' }
    case 'unsupported':
      return { label: 'unsupported browser', detail: status.missing.join(', '), tone: 'bad' }
    default:
      return { label: 'connecting…', detail: status.phase, tone: 'warn' }
  }
}

/** Unmuting while deafened undeafens too (Mumble's rule: you cannot talk deaf). */
export function toggleMute(u: Pick<User, 'selfMute' | 'selfDeaf'>): TransmitState {
  return u.selfMute || u.selfDeaf ? { selfMute: false, selfDeaf: false } : { selfMute: true }
}

export function toggleDeaf(u: Pick<User, 'selfDeaf'>): TransmitState {
  return u.selfDeaf ? { selfDeaf: false, selfMute: false } : { selfDeaf: true, selfMute: true }
}

export function UserTile({ listenOnly }: { listenOnly: boolean }) {
  const engine = useEngine()
  const self = useApp(selfUser)
  const status = useApp((s) => s.status)
  const stats = useStats()
  const audioAuto = useSetting('audioAuto')
  const speaking = useTalking(self?.session ?? -1) !== null
  const allowRecording = useApp((s) => s.config?.allowRecording ?? false)
  const recordingFile = useLocalRecording()
  if (!self) return null

  const muted = self.selfMute || self.selfDeaf
  const deaf = self.selfDeaf
  const st = tileStatus(status, stats, listenOnly)
  const [head, ...rest] = st.label.split(' · ')
  const tail = rest.join(' · ')

  return (
    <div className="user-tile">
      <div className="user-tile-identity" title={st.detail || 'Connection details'}>
        <Avatar
          name={self.name}
          session={self.session}
          avatarHash={self.avatarHash}
          speaking={speaking}
          badge={deaf ? 'deafened' : muted ? 'muted' : self.suppress ? 'suppressed' : null}
          own
          size="large"
        />
        <div className="user-tile-text">
          <div className="user-tile-name">
            {self.name}
            {self.mute ? (
              <span className="member-tag is-own" title="A moderator muted you">
                server muted
              </span>
            ) : self.suppress ? (
              <span className="member-tag is-own" title="You cannot speak in this channel (no Speak permission, or a moderator suppressed you)">
                suppressed
              </span>
            ) : null}
          </div>
          <div className={`user-tile-sub is-${st.tone}`} title={st.detail}>
            <span className={`dot is-${st.tone}`} aria-hidden="true" />
            {tail ? (
              <>
                <span className="tile-sub-long">{head} · </span>
                {tail}
              </>
            ) : (
              head
            )}
          </div>
        </div>
      </div>

      <div className="controls">
        <button className="control" type="button" onClick={() => setUi({ view: 'settings' })} title="Settings" aria-label="Settings">
          <Icon name="gear" size={18} />
        </button>
        <button
          className={`control control-text${audioAuto ? ' is-on' : ''}`}
          type="button"
          onClick={() => setSetting('audioAuto', !audioAuto)}
          title={audioAuto ? 'Automatic audio: on (volume, noise removal and mic threshold)' : 'Automatic audio: off'}
          aria-pressed={audioAuto}
        >
          Auto
        </button>
        {allowRecording || self.recording ? (
          <button
            className={`control${self.recording ? ' is-on' : ''}`}
            type="button"
            onClick={() => void setRecording(engine, !self.recording)}
            aria-pressed={self.recording}
            aria-label="Recording"
            title={
              self.recording
                ? `Stop recording${recordingFile ? ' (saves the file)' : ''}. Everyone sees that you are recording.`
                : 'Record: everyone sees a REC flag next to your name'
            }
          >
            <Icon name="rec" size={18} />
          </button>
        ) : null}
        <ShareControls self={self} />
        <button
          className={`control${muted ? ' is-on is-on-danger' : ''}`}
          type="button"
          onClick={() => engine.setTransmit(toggleMute(self))}
          aria-pressed={muted}
          title={muted ? 'Unmute (M)' : 'Mute (M)'}
        >
          <Icon name={muted ? 'mic-off' : 'mic'} size={18} />
        </button>
        <button
          className={`control${deaf ? ' is-on is-on-danger' : ''}`}
          type="button"
          onClick={() => engine.setTransmit(toggleDeaf(self))}
          aria-pressed={deaf}
          title={deaf ? 'Undeafen (D)' : 'Deafen (D)'}
        >
          <Icon name={deaf ? 'headphones-off' : 'headphones'} size={18} />
        </button>
        <button className="control is-danger" type="button" onClick={() => engine.disconnect()} title="Disconnect" aria-label="Disconnect">
          <Icon name="power" size={18} />
        </button>
      </div>
    </div>
  )
}

function ShareControls({ self }: { self: User }) {
  const engine = useEngine()
  const local = useLocalShare()
  const support = useShareSupport()
  const enabled = useApp((s) => s.config?.screenShare.enabled ?? false)
  const blocked = useApp((s) => shareBlocker(s, support))
  const shareAudio = useSetting('shareAudio')
  const [panel, setPanel] = useState(false)
  const own = ownShare(local, self)
  if (!enabled && own.phase === 'idle') return null

  const title =
    own.phase === 'live'
      ? 'Stop sharing your screen'
      : own.phase === 'starting'
        ? 'Starting your screen share… (click to cancel)'
        : (blocked ?? 'Share your screen with this channel')
  const onClick = () => {
    if (own.phase !== 'idle') stopSharing(engine)
    else if (!blocked) setPanel((v) => !v)
  }

  return (
    <div className="share-controls">
      <button
        className={`control${own.phase !== 'idle' ? ' is-on' : ''}`}
        type="button"
        data-share-toggle
        onClick={onClick}
        aria-pressed={own.phase !== 'idle'}
        aria-disabled={own.phase === 'idle' && blocked !== null ? true : undefined}
        aria-busy={own.phase === 'starting' || undefined}
        aria-expanded={own.phase === 'idle' ? panel : undefined}
        aria-label="Share screen"
        title={title}
      >
        <Icon name="screen" size={18} />
      </button>
      {own.phase === 'live' ? (
        <button
          className={`control${own.hasAudio ? ' is-on' : ''}`}
          type="button"
          data-share-audio
          aria-pressed={own.hasAudio}
          aria-disabled={own.audioCaptured ? undefined : true}
          aria-label="Share audio"
          title={
            !own.audioCaptured
              ? 'This share was started without audio. To add it, stop and share again with “Share audio” checked.'
              : own.hasAudio
                ? 'Share audio: on (click to stop sending it)'
                : 'Share audio: off (click to send it again)'
          }
          onClick={() => {
            if (own.audioCaptured) void setSharingAudio(engine, !own.hasAudio)
          }}
        >
          <Icon name={own.hasAudio ? 'speaker' : 'speaker-off'} size={18} />
        </button>
      ) : null}
      {panel && own.phase === 'idle' && !blocked ? (
        <SharePanel
          shareAudio={shareAudio}
          onClose={() => setPanel(false)}
          onStart={() => {
            setPanel(false)
            // Inside the click: getDisplayMedia needs the user gesture.
            void startSharing(engine)
          }}
        />
      ) : null}
    </div>
  )
}

/** Before a share: the Share audio choice and the button that opens the browser's picker. */
function SharePanel({ shareAudio, onClose, onStart }: { shareAudio: boolean; onClose: () => void; onStart: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose

  useEffect(() => {
    const onClose = () => close.current()
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element
      if (ref.current && !ref.current.contains(t) && !t.closest?.('[data-share-toggle]')) onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      onClose()
      document.querySelector<HTMLElement>('[data-share-toggle]')?.focus()
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey)
    ref.current?.querySelector<HTMLElement>('.button-primary')?.focus()
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  return (
    <div className="share-panel" ref={ref} role="dialog" aria-label="Share your screen">
      <div className="share-panel-title">Share your screen</div>
      <label className="checkbox share-panel-audio">
        <input type="checkbox" checked={shareAudio} onChange={(e) => setSetting('shareAudio', e.currentTarget.checked)} />
        <span>
          Share audio
          <span className="share-panel-hint">The tab’s or the system’s sound, where the browser offers it. Can be paused while sharing.</span>
        </span>
      </label>
      <div className="share-panel-actions">
        <button className="button-quiet" type="button" onClick={onClose}>
          Cancel
        </button>
        <button className="button-primary" type="button" onClick={onStart}>
          Choose screen…
        </button>
      </div>
    </div>
  )
}
