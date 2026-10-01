import { useEffect, useState } from 'react'
import type { WireStats, WireUser } from '../net/protocol'
import { Avatar } from './Avatar'

interface Props {
  self: WireUser
  speaking: boolean
  stats: WireStats | null
  autoGain: boolean
  onMute: (muted: boolean) => void
  onDeaf: (deafened: boolean) => void
  onAutoGain: (enabled: boolean) => void
  onDisconnect: () => void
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
  onMute,
  onDeaf,
  onAutoGain,
  onDisconnect,
}: Props) {
  const [details, setDetails] = useState(false)

  // Poll the gateway so the bar can show what the media path is really doing.
  // It is the first thing anyone asks when audio is not working.
  useEffect(() => {
    const id = window.setInterval(() => {
      window.dispatchEvent(new CustomEvent('mumble-neo:request-stats'))
    }, 2000)
    return () => window.clearInterval(id)
  }, [])

  const muted = self.selfMute
  const deaf = self.selfDeaf
  const status = statsStatus(stats)

  return (
    <div className="user-tile">
      <div
        className="user-tile-identity"
        onClick={() => setDetails((v) => !v)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setDetails((v) => !v)
          }
        }}
      >
        <Avatar
          name={self.name}
          session={self.session}
          speaking={speaking}
          badge={deaf ? 'deafened' : muted ? 'muted' : null}
          large
        />
        <div style={{ minWidth: 0 }}>
          <div className="user-tile-name">{self.name}</div>
          <div className="user-tile-sub" title={status.detail}>
            {status.label}
          </div>
        </div>
      </div>

      <div className="controls">
        <button
          className="control"
          onClick={() => onAutoGain(!autoGain)}
          title={autoGain ? 'Automatic gain: on' : 'Automatic gain: off'}
          aria-pressed={autoGain}
        >
          AGC
        </button>
        <button
          className={`control${muted ? ' is-on is-on-danger' : ''}`}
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

      {details ? <Diagnostics stats={stats} /> : null}
    </div>
  )
}

function statsStatus(stats: WireStats | null): { label: string; detail: string } {
  if (!stats) return { label: 'connecting…', detail: '' }
  if (!stats.connected) return { label: 'not connected', detail: 'media is not flowing' }
  const rtt = stats.mumbleRttMs ? ` · ${stats.mumbleRttMs}ms to server` : ''
  return {
    label: `connected${rtt}`,
    detail: `${stats.transport}: sent ${stats.packetsSent}, received ${stats.packetsRecv}` +
      `; mumble received ${stats.mumbleRecv}, sent ${stats.mumbleSent}` +
      (stats.candidatePair ? `; path ${stats.candidatePair}` : ''),
  }
}

/** A small panel with the numbers, for when something is not working. */
function Diagnostics({ stats }: { stats: WireStats | null }) {
  if (!stats) return null
  return (
    <div className="banner" style={{ position: 'fixed', bottom: 62, left: 8, right: 8 }}>
      <span className={`dot ${stats.connected ? 'is-ok' : 'is-bad'}`} />
      <span>
        transport {stats.transport} · {stats.connected ? 'connected' : 'disconnected'} · out{' '}
        {stats.packetsSent} · in {stats.packetsRecv} · mumble in {stats.mumbleRecv} · mumble out{' '}
        {stats.mumbleSent}
        {stats.candidatePair ? ` · path ${stats.candidatePair}` : ''}
      </span>
    </div>
  )
}
