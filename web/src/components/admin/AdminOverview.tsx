// Administration > Overview: counters, server details, who is online and the
// welcome message. Only what the client really knows: ServerConfig and the
// app state, GET /api/v1/info of the server you are on, GET /healthz when
// that is this page's own origin (uptime and commit; it sends no CORS
// header), the registry and ban list, and each person's UserStats (connected
// for, ping, transport). Refreshes every few seconds.

import { useEffect, useState, type ReactNode } from 'react'
import { HEALTH_PATH, type HealthResponse } from '../../contracts/api'
import type { SessionId, UserStats } from '../../contracts/domain'
import { fetchInfo, type ServerInfo } from '../../net/info'
import { useStats } from '../../state/stats'
import { useUi } from '../../state/ui'
import { isExpired } from '../dialogs/banModel'
import { useEngine } from '../dialogs/engineContext'
import { Markdown } from '../dialogs/markdown'
import { loadBans, loadRegisteredUsers } from '../dialogs/registryOps'
import { useServerState } from '../dialogs/serverState'
import { useInterval } from '../dialogs/ui'
import { Group } from '../settingsLayout'
import { certificateText, formatUptime, load, pingMs, sessionTransportText, transportText, whoCanJoin } from './overviewModel'
import { welcomeChange } from './serverConfigForm'
import { useSaveServerConfig } from './useSaveServerConfig'
import './admin.css'

const REFRESH_MS = 5000
/** UserStats are asked for at most this many people per refresh. */
const MAX_STATS = 40

/** The address you joined, as host[:port]. */
export function serverAddress(address: string): string {
  return address.trim() || location.host
}

export function AdminOverview() {
  const engine = useEngine()
  const s = useServerState()
  const address = serverAddress(useUi((u) => u.address))
  const yours = useStats()?.transport
  const [info, setInfo] = useState<ServerInfo | null>(null)
  const [health, setHealth] = useState<{ h: HealthResponse; at: number } | null>(null)
  const [registered, setRegistered] = useState<number | null>(null)
  const [bans, setBans] = useState<number | null>(null)
  const [stats, setStats] = useState<ReadonlyMap<SessionId, UserStats>>(new Map())
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const ctl = new AbortController()
    fetchInfo(address, { signal: ctl.signal }).then(setInfo, () => undefined)
    return () => ctl.abort()
  }, [address])

  const sameOrigin = address === location.host
  useInterval(() => {
    setNow(Date.now())
    if (sameOrigin) {
      fetch(HEALTH_PATH, { cache: 'no-store' })
        .then((r) => (r.ok ? (r.json() as Promise<HealthResponse>) : null))
        .then((h) => h && setHealth({ h, at: Date.now() }))
        .catch(() => undefined)
    }
    void loadRegisteredUsers(engine).then((r) => setRegistered('users' in r ? r.users.length : null))
    void loadBans(engine).then((r) => setBans('bans' in r ? r.bans.filter((b) => !isExpired(b, Date.now())).length : null))
  }, REFRESH_MS * 2)

  const sessions = [...s.users.keys()].slice(0, MAX_STATS).join(',')
  useInterval(() => {
    const ids = sessions ? sessions.split(',').map(Number) : []
    void Promise.all(ids.map((session) => engine.send({ type: 'userStatsGet', session, statsOnly: true }))).then((rs) => {
      const m = new Map<SessionId, UserStats>()
      rs.forEach((r, i) => {
        if (r.ok) m.set(ids[i]!, r.value)
      })
      setStats(m)
    })
  }, REFRESH_MS)

  const c = s.config
  const online = s.users.size
  const max = c?.maxUsers || info?.maxUsers || 0
  const ld = load(online, max)
  const uptime = health ? health.h.uptime_s + (now - health.at) / 1000 : undefined
  const people = [...s.users.values()].sort((a, b) => a.name.localeCompare(b.name))

  return (
    <>
      <div className="adm-tiles" role="list" aria-label="At a glance">
        <Tile n={online} what={max ? `people online of ${max}` : 'people online'}>
          {ld.fraction !== null ? (
            <div className="adm-meter" role="img" aria-label={ld.label}>
              <i style={{ width: `${Math.round(ld.fraction * 100)}%` }} />
            </div>
          ) : null}
        </Tile>
        <Tile n={s.channels.size} what={s.channels.size === 1 ? 'channel' : 'channels'} />
        <Tile n={registered ?? '—'} what={registered === 1 ? 'registered user' : 'registered users'} />
        <Tile n={bans ?? '—'} what={bans === 1 ? 'active ban' : 'active bans'} />
        {uptime !== undefined ? <Tile n={formatUptime(uptime)} what="uptime" /> : null}
      </div>

      <div className="adm-columns">
        <div className="adm-columns__main">
          <Group title="Server details">
            <dl className="adm-dl">
              <dt>Server name</dt>
              <dd>{c?.serverName || info?.name || '—'}</dd>
              <dt>Address</dt>
              <dd className="adm-mono">{address}</dd>
              <dt>Version</dt>
              <dd>
                {info ? `Mumble Neo server ${info.version}` : '—'}
                {health?.h.commit && health.h.commit !== info?.version ? ` (${health.h.commit.slice(0, 12)})` : ''}
              </dd>
              <dt>Transport</dt>
              <dd>{transportText(info, yours)}</dd>
              <dt>Certificate</dt>
              <dd>{info ? certificateText(info, (ms) => new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })) : '—'}</dd>
              <dt>Who can join</dt>
              <dd>{c ? whoCanJoin(c.registeredOnly, info?.passwordRequired) : '—'}</dd>
            </dl>
          </Group>
          <Group title="Online now">
            <div className="adm-lvbox">
              <table className="adm-lv" aria-label="Online now">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Channel</th>
                    <th scope="col">Connected</th>
                    <th scope="col">Transport</th>
                    <th scope="col" className="adm-lv__fill">
                      Ping
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {people.map((u) => {
                    const st = stats.get(u.session)
                    const ping = pingMs(st)
                    return (
                      <tr key={u.session}>
                        <th scope="row">{u.name}</th>
                        <td>{s.channels.get(u.channel)?.name || 'Root'}</td>
                        <td>{st ? formatUptime(st.onlineSecs) : '—'}</td>
                        <td>{sessionTransportText(st?.transport)}</td>
                        <td>{ping !== undefined ? `${ping} ms` : '—'}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </Group>
        </div>
        <div className="adm-columns__side">
          <Group title="Welcome message">
            <WelcomeEditor current={s.welcomeText} />
          </Group>
        </div>
      </div>
    </>
  )
}

function Tile({ n, what, children }: { n: number | string; what: string; children?: ReactNode }) {
  return (
    <div className="adm-tile" role="listitem">
      <b className="adm-tile__n">{n}</b>
      <span className="adm-tile__what">{what}</span>
      {children}
    </div>
  )
}

/** The welcome message as people see it, and its editor (saved with ServerConfigSet; a refusal shows under it). */
function WelcomeEditor({ current }: { current: string }) {
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState<string>()
  const [busy, save] = useSaveServerConfig()
  const change = draft === null ? null : welcomeChange(current, draft)
  if (draft === null) {
    return (
      <div className="adm-card">
        {current.trim() ? <Markdown text={current} className="adm-welcome" /> : <p className="adm-note">No welcome message.</p>}
        <div className="adm-card__actions">
          <button
            type="button"
            className="v-btn"
            onClick={() => {
              setDraft(current)
              setError(undefined)
            }}
          >
            Edit…
          </button>
        </div>
      </div>
    )
  }
  return (
    <div className="adm-card">
      <label htmlFor="adm-welcome-text" className="adm-panel__head">
        Shown to everyone when they connect:
      </label>
      <textarea
        id="adm-welcome-text"
        className="v-field adm-field"
        rows={6}
        value={draft}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? 'adm-welcome-err' : undefined}
        onChange={(e) => {
          setDraft(e.currentTarget.value)
          setError(undefined)
        }}
      />
      {error ? (
        <p className="adm-error" id="adm-welcome-err" role="alert">
          {error}
        </p>
      ) : (
        <p className="adm-note">Markdown works, as in chat.</p>
      )}
      <div className="adm-card__actions">
        <button type="button" className="v-btn" onClick={() => setDraft(null)}>
          Cancel
        </button>
        <button
          type="button"
          className={`v-btn${change ? ' v-btn--default' : ''}`}
          disabled={!change || busy}
          onClick={() => {
            if (!change) return
            void save(change).then((r) => {
              if (r.ok) setDraft(null)
              else if (r.message) setError(r.message)
            })
          }}
        >
          Save
        </button>
      </div>
    </div>
  )
}
