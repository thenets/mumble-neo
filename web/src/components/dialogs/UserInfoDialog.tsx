// A user's connection details and statistics (UserStatsGet), refreshed every
// 2 s while open: identity fingerprint, client, OS, address (only when the
// server sends it, i.e. you have Ban), online/idle time, bandwidth, and the
// datagram ping/loss/late/reorder figures in both directions.

import { useState, type ReactNode } from 'react'
import type { PingStats, SessionId, UserStats } from '../../contracts/domain'
import { CLASSIC_TOOLTIP } from '../../state/classic'
import { Modal } from '../Modal'
import { useEngine } from './engineContext'
import { describeError } from './resultText'
import { useServerState } from './serverState'
import { Notice, channelPath, copyText, formatDuration, useInterval } from './ui'

const REFRESH_MS = 2000

export function lossPercent(recv: number, lost: number): string {
  const total = recv + lost
  return total ? `${((lost / total) * 100).toFixed(1)} %` : '–'
}


export function UserInfoDialog({ session, onClose }: { session: SessionId; onClose: () => void }) {
  const engine = useEngine()
  const s = useServerState()
  const user = s.users.get(session)
  const [stats, setStats] = useState<UserStats | null>(null)
  const [error, setError] = useState<string>()
  const [name] = useState(() => user?.name ?? `session ${session}`)

  useInterval(() => {
    if (!s.users.has(session)) return
    void engine.send({ type: 'userStatsGet', session }).then((r) => {
      if (r.ok) {
        setStats(r.value)
        setError(undefined)
      } else setError(describeError(r.error, 'Loading statistics'))
    })
  }, REFRESH_MS)

  const flags = user
    ? [
        user.mute && 'server muted',
        user.deaf && 'server deafened',
        user.suppress && 'suppressed',
        user.selfMute && 'self muted',
        user.selfDeaf && 'self deafened',
        user.prioritySpeaker && 'priority speaker',
        user.recording && 'recording',
      ].filter(Boolean)
    : []

  return (
    <Modal
      title={name}
      description={user ? `in ${channelPath(s.channels, user.channel)}` : undefined}
      onClose={onClose}
      footer={
        <button type="button" className="v-btn dlg-btn" onClick={onClose} data-autofocus="">
          Close
        </button>
      }
    >
      {!user && <Notice tone="warn">{name} has left the server.</Notice>}
      {user?.bridged && (
        <Notice tone="warn">
          <strong>Classic Mumble client.</strong> {CLASSIC_TOOLTIP} The server’s bridge does their end-to-end encryption, so nothing said where they
          can hear it is end-to-end encrypted.
        </Notice>
      )}
      {error && <Notice tone="warn">{error}</Notice>}
      {flags.length > 0 && (
        <p className="dlg-tags">
          {flags.map((f) => (
            <span key={String(f)} className="dlg-tag">
              {f}
            </span>
          ))}
        </p>
      )}
      {!stats && !error && <p className="dlg-hint">Loading…</p>}
      {stats && (
        <>
          <h3 className="dlg-subhead">Identity</h3>
          <dl className="dlg-kv">
            <Row k="Registered">{stats.registered ? `yes${user?.userId !== undefined ? ` (#${user.userId})` : ''}` : 'no'}</Row>
            <Row k="Fingerprint">
              <span className="kv-copy">
                <span className="mono dlg-break">{stats.fingerprint || '–'}</span>
                {stats.fingerprint && (
                  <button type="button" className="v-btn dlg-btn is-small" onClick={() => void copyText(stats.fingerprint, 'Fingerprint copied')}>
                    Copy
                  </button>
                )}
              </span>
            </Row>
            <Row k="Client">{[stats.clientName, stats.clientVersion].filter(Boolean).join(' ') || '–'}</Row>
            <Row k="OS">{stats.os || '–'}</Row>
            {stats.address && (
              <Row k="Address">
                <span className="mono">{stats.address}</span>
              </Row>
            )}
          </dl>
          <h3 className="dlg-subhead">Connection</h3>
          <dl className="dlg-kv">
            <Row k="Online">{formatDuration(stats.onlineSecs)}</Row>
            <Row k="Idle">{formatDuration(stats.idleSecs)}</Row>
            <Row k="Bandwidth">{stats.bandwidth ? `${(stats.bandwidth / 1000).toFixed(1)} kbit/s` : '–'}</Row>
          </dl>
          <h3 className="dlg-subhead">Voice packets</h3>
          <div className="dlg-table-wrap">
            <table className="stats-table">
              <thead>
                <tr>
                  <th scope="col">
                    <span className="sr-only">Measure</span>
                  </th>
                  <th scope="col">To {name}</th>
                  <th scope="col">To server</th>
                </tr>
              </thead>
              <tbody>
                <PingRows c={stats.fromClient} srv={stats.fromServer} />
              </tbody>
            </table>
          </div>
          <p className="dlg-hint">“To {name}” is what their client received; “To server” is what the server received from them. Refreshes every 2 s.</p>
        </>
      )}
    </Modal>
  )
}

function Row({ k, children }: { k: string; children: ReactNode }) {
  return (
    <>
      <dt>{k}</dt>
      <dd>{children}</dd>
    </>
  )
}

function PingRows({ c, srv }: { c: PingStats | undefined; srv: UserStats['fromServer'] }) {
  const dash = '–'
  const rows: [string, string, string][] = [
    ['Received', c ? c.dgramRecv.toLocaleString() : dash, srv ? srv.dgramRecv.toLocaleString() : dash],
    ['Lost', c ? `${c.dgramLost.toLocaleString()} (${lossPercent(c.dgramRecv, c.dgramLost)})` : dash, srv ? `${srv.dgramLost.toLocaleString()} (${lossPercent(srv.dgramRecv, srv.dgramLost)})` : dash],
    ['Late', c ? c.dgramLate.toLocaleString() : dash, dash],
    ['Reordered', c ? c.dgramReordered.toLocaleString() : dash, dash],
    ['Ping', c ? `${c.rttMs.toFixed(1)} ms ± ${c.rttVarMs.toFixed(1)}` : dash, srv ? `${(srv.quicRttUs / 1000).toFixed(1)} ms` : dash],
  ]
  return (
    <>
      {rows.map(([k, a, b]) => (
        <tr key={k}>
          <th scope="row">{k}</th>
          <td>{a}</td>
          <td>{b}</td>
        </tr>
      ))}
    </>
  )
}
