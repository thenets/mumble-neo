import type { User } from '../contracts/domain'
import type { EngineStats } from '../contracts/engine'
import { Avatar } from './Avatar'

interface Props {
  self: User
  speaking: boolean
  /**
   * The latest engine stats, or null until the first report. The connection
   * line is derived from them, so withholding them pins it at "connecting…".
   */
  stats: EngineStats | null
  autoGain: boolean
  /** True while the voice-activity gate is holding the microphone open. */
  vadOpen?: boolean
  onMute: (muted: boolean) => void
  onDeaf: (deafened: boolean) => void
  onAutoGain: (enabled: boolean) => void
  onDisconnect: () => void
  onOpenSettings: () => void
}

/**
 * The bottom bar: who you are, and the three controls you actually need.
 *
 * Muting and deafening are shown as latched buttons rather than momentary ones,
 * because in a voice app a toggle you cannot see the state of is a toggle you get
 * wrong. Deafening implies muting, which is why they are not independent here.
 */
export function UserTile({
  self,
  speaking,
  stats,
  autoGain,
  vadOpen,
  onMute,
  onDeaf,
  onAutoGain,
  onDisconnect,
  onOpenSettings,
}: Props) {
  const muted = self.selfMute
  const deaf = self.selfDeaf
  const status = statsStatus(stats)

  return (
    <div className="user-tile">
      <div
        className="user-tile-identity"
        title={status.detail || 'Connection details'}
      >
        <Avatar
          name={self.name}
          session={self.session}
          // In voice-activity mode the user is audible while their own mic
          // state is open, which is a different signal from the server's
          // talking flag. Union the two so the ring never lies.
          speaking={speaking || Boolean(vadOpen)}
          badge={deaf ? 'deafened' : muted ? 'muted' : null}
          large
        />
        <div style={{ minWidth: 0 }}>
          <div className="user-tile-name">{self.name}</div>
          {/* The word "connected" is the first thing that goes when the tile is
              narrow; the RTT is the part worth keeping.

              Only the label's own tail is rendered. The detail is the long stats
              string and belongs in the tooltip above, not on the tile. And when the
              label has no tail -- "connecting…", "not connected" -- nothing follows
              it: appending a separator anyway and falling back to the whole label
              produced "connecting… · connecting…". */}
          <div className="user-tile-sub" title={status.detail}>
            {(() => {
              const [head, ...rest] = status.label.split(' · ')
              const tail = rest.join(' · ')
              return (
                <>
                  <span className="tile-sub-long">{head}{tail ? ' · ' : ''}</span>
                  {tail}
                </>
              )
            })()}
          </div>
        </div>
      </div>

      <div className="controls">
        <button
          className="control"
          onClick={onOpenSettings}
          title="Settings"
          aria-label="Settings"
        >
          ⚙
        </button>
        <button
          className="control"
          onClick={() => onAutoGain(!autoGain)}
          title={autoGain ? 'Automatic gain: on' : 'Automatic gain: off'}
          aria-pressed={autoGain}
        >
          AGC
        </button>
        {/* In voice-activity mode the mic is not the user's hand, so the button
            reports the gate's state rather than a mute the user did not press. */}
        <button
          className={`control${muted ? ' is-on is-on-danger' : ''}${vadOpen && !muted ? ' is-talking' : ''}`}
          onClick={() => onMute(!muted)}
          aria-pressed={muted}
          title={muted ? `Unmute (M)` : `Mute (M)`}
        >
          {muted ? '🔇' : '🎤'}
        </button>
        <button
          className={`control${deaf ? ' is-on is-on-danger' : ''}`}
          onClick={() => onDeaf(!deaf)}
          aria-pressed={deaf}
          title={deaf ? `Undeafen (D)` : `Deafen (D)`}
        >
          {deaf ? '🔕' : '🎧'}
        </button>
        <button
          className="control is-danger"
          onClick={onDisconnect}
          title="Disconnect"
        >
          ⏻
        </button>
      </div>
    </div>
  )
}

function statsStatus(stats: EngineStats | null): { label: string; detail: string } {
  if (!stats) return { label: 'connecting…', detail: '' }
  if (!stats.connected) return { label: 'not connected', detail: 'voice is not flowing' }
  const rtt = stats.rttMs ? `${Math.round(stats.rttMs)}ms to server` : ''
  return {
    // Kept as one string because the tile splits it on " · " to drop the
    // transport word when it is narrow.
    label: rtt ? `connected · ${rtt}` : 'connected',
    detail:
      `${stats.transport}${stats.fallbackStream ? ' (stream fallback)' : ''}: ` +
      `sent ${stats.datagramsSent}, received ${stats.datagramsRecv}, encoded ${stats.framesEncoded}` +
      (stats.voiceRttMs ? `; voice ${Math.round(stats.voiceRttMs)}ms` : ''),
  }
}
