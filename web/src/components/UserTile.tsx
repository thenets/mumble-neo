// The voice bar: who you are, what the connection is doing, and the four
// controls you actually need (automatic audio, mic, headphones, power) plus settings.
// Mute and deafen are latched buttons, because a toggle whose state you
// cannot see is a toggle you get wrong; deafening implies muting.

import type { User } from '../contracts/domain'
import type { ConnectionStatus, EngineStats, TransmitState } from '../contracts/engine'
import { selfUser, useApp } from '../state/app'
import { useEngine } from '../state/engine'
import { setRecording, useLocalRecording } from '../state/recording'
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

export function tileStatus(status: ConnectionStatus, stats: EngineStats | null, listenOnly: boolean): TileStatus {
  switch (status.phase) {
    case 'connected': {
      if (!stats) return { label: listenOnly ? 'listen only' : 'connected', detail: 'Waiting for the first stats report', tone: 'ok' }
      const rtt = stats.rttMs !== undefined ? `${Math.round(stats.rttMs)} ms` : ''
      const head = listenOnly ? 'listen only' : stats.fallbackStream ? 'stream fallback' : 'connected'
      const warn = (stats.rttMs ?? 0) > RTT_WARN_MS || Boolean(stats.fallbackStream)
      return {
        label: rtt ? `${head} · ${rtt}` : head,
        detail:
          `${stats.transport}${stats.fallbackStream ? ' (voice on the fallback stream, not datagrams)' : ''}: ` +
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
