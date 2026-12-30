// The admin's "task manager" (ServerStatusGet): what the server is doing now,
// in four tabs: Overview (the summary, then CPU, memory, goroutines, the actor
// queue, disk, sessions by transport and GC), Network (rates by kind and carrier, the uplink, the busiest
// sessions), Video (each screen share's and camera's layers and viewers, and
// the two relays' counters) and Problems (what the server's probes found, and its recent
// WARN / ERROR log lines).
//
// It polls every 1.5 s while open and the page is visible (the server samples
// once a second), and not at all once closed: the interval lives here and
// stops on unmount. A permission-denied reply stops polling and says why; any
// other failure (rate limited, a reconnect) keeps the last numbers on screen
// with a "not updated" note until a poll succeeds again.
//
// Test hooks: [data-server-status] on the window, [data-status-tab=<tab>],
// [data-status-panel=<tab>], [data-status-value=<name>] (+ data-raw, the
// number behind the text), [data-sparkline=<name>], [data-status-table=<name>]
// with [data-session-row=<session>] and [data-sort=<column>] buttons,
// [data-status-share=<id>], [data-status-camera=<id>], [data-problem=<id>] (+ data-severity,
// data-active), [data-log-line], [data-status-denied], [data-status-stale],
// [data-status-loading], [data-problem-badge].

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type {
  ChannelId,
  ServerProblem,
  ServerProblemSeverity,
  ServerStatus,
  ServerStatusSession,
  ServerTraffic,
} from '../../contracts/domain'
import { backendLabel, type ServerBackend } from '../../net/info'
import { useUi } from '../../state/ui'
import { Modal } from '../Modal'
import { useEngine } from './engineContext'
import { describeError } from './resultText'
import { useServerState } from './serverState'
import { Sparkline } from './Sparkline'
import {
  activeSummary,
  defaultDir,
  formatAgo,
  formatBits,
  formatBytes,
  formatClock,
  formatCount,
  formatLoad,
  formatMicros,
  formatPercent,
  formatRate,
  formatUptime,
  isStale,
  kindLabel,
  layerLabel,
  meterLevel,
  newestFirst,
  ratio,
  severityLabel,
  sortProblems,
  sortSessions,
  sparkSummary,
  statusBackend,
  transportLabel,
  validActorQueue,
  worstProblem,
  type SessionSortKey,
  type SortDir,
} from './serverStatusModel'
import { useJoinedServerInfo } from './useJoinedServerInfo'
import { Notice, Tabs, tabPanelProps, type TabDef } from './ui'
import './serverStatus.css'

/** How often the window asks (the server samples once a second, rate limit 2/s). */
export const STATUS_POLL_MS = 1500

export type StatusTab = 'overview' | 'network' | 'shares' | 'problems'

type Failure = { kind: 'denied'; text: string } | { kind: 'transient'; text: string }

/** Poll serverStatusGet while mounted and visible; stop for good on permission-denied. */
function useServerStatus() {
  const engine = useEngine()
  const [status, setStatus] = useState<ServerStatus | null>(null)
  const [fetchedAt, setFetchedAt] = useState<number | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [clock, setClock] = useState(() => Date.now())
  const inFlight = useRef(false)
  const denied = useRef(false)
  const live = useRef(true)

  const poll = useCallback(() => {
    setClock(Date.now())
    if (denied.current || inFlight.current || document.hidden) return
    inFlight.current = true
    void engine.send({ type: 'serverStatusGet' }).then((r) => {
      inFlight.current = false
      if (!live.current) return
      if (r.ok) {
        setStatus(r.value)
        setFetchedAt(Date.now())
        setFailure(null)
      } else if (r.error.code === 'permission-denied') {
        denied.current = true
        setFailure({ kind: 'denied', text: describeError(r.error) })
      } else {
        setFailure({ kind: 'transient', text: describeError(r.error) })
      }
    })
  }, [engine])

  useEffect(() => {
    live.current = true
    poll()
    const h = setInterval(poll, STATUS_POLL_MS)
    // Back from a hidden tab: catch up at once rather than on the next tick.
    const onVisible = () => {
      if (!document.hidden) poll()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      live.current = false
      clearInterval(h)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [poll])

  return { status, fetchedAt, failure, clock }
}

export function ServerStatusDialog({ onClose, initialTab = 'overview' }: { onClose: () => void; initialTab?: StatusTab }) {
  const { status, fetchedAt, failure, clock } = useServerStatus()
  const address = useUi((ui) => ui.address).trim() || location.host
  const announced = useJoinedServerInfo(address)?.backend
  const backend = status ? statusBackend(announced, status.load) : announced
  const [tab, setTab] = useState<StatusTab>(initialTab)
  const idBase = `ss-${useId().replace(/:/g, '')}`
  const denied = failure?.kind === 'denied'
  const stale = !denied && isStale(fetchedAt, clock, failure !== null)
  const summary = status ? activeSummary(status.problems) : { count: 0, worst: null }

  const tabs: TabDef<StatusTab>[] = [
    { id: 'overview', label: 'Overview', attrs: { 'data-status-tab': 'overview' } },
    { id: 'network', label: 'Network', attrs: { 'data-status-tab': 'network' } },
    { id: 'shares', label: 'Video', attrs: { 'data-status-tab': 'shares' } },
    {
      id: 'problems',
      attrs: {
        'data-status-tab': 'problems',
        ...(summary.count > 0 ? { 'aria-label': `Problems: ${summary.count} active, worst ${severityLabel(summary.worst!).toLowerCase()}` } : {}),
      },
      // Text and badge straight in the tab (no wrapper), so the tab centres both.
      label: (
        <>
          Problems
          {summary.count > 0 && ' '}
          {summary.count > 0 && (
            <span className={`ss-badge is-${summary.worst}`} data-problem-badge={summary.count} data-severity={summary.worst ?? undefined} aria-hidden="true">
              {summary.count}
            </span>
          )}
        </>
      ),
    },
  ]

  return (
    <Modal
      title="Server status"
      size="lg"
      className="dlg-server-status"
      onClose={onClose}
      description={status && !denied ? <LiveLine status={status} stale={stale} fetchedAt={fetchedAt} clock={clock} failure={failure} /> : undefined}
      footer={
        <button type="button" className="v-btn dlg-btn" onClick={onClose} data-autofocus="">
          Close
        </button>
      }
    >
      <div data-server-status="" data-status-state={denied ? 'denied' : stale ? 'stale' : status ? 'live' : 'loading'}>
        {denied && (
          <div data-status-denied="">
            <Notice tone="warn">
              <strong>Only administrators can see the server status.</strong> {failure.text}
            </Notice>
          </div>
        )}
        {!denied && !status && failure && <Notice tone="warn">{failure.text} Retrying…</Notice>}
        {!denied && !status && !failure && (
          <p className="ss-loading" data-status-loading="">
            Asking the server…
          </p>
        )}
        {!denied && status && (
          <>
            <Tabs tabs={tabs} value={tab} onChange={setTab} label="Server status" idBase={idBase} />
            <div {...tabPanelProps(idBase, tab)} data-status-panel={tab}>
              {tab === 'overview' && <OverviewTab s={status} backend={backend} onProblems={() => setTab('problems')} />}
              {tab === 'network' && <NetworkTab s={status} />}
              {tab === 'shares' && <SharesTab s={status} />}
              {tab === 'problems' && <ProblemsTab s={status} />}
            </div>
          </>
        )}
      </div>
    </Modal>
  )
}

function LiveLine({ status, stale, fetchedAt, clock, failure }: { status: ServerStatus; stale: boolean; fetchedAt: number | null; clock: number; failure: Failure | null }) {
  const commit = status.commit ? ` (${status.commit.slice(0, 7)})` : ''
  return (
    <span className="ss-live">
      <span className={`ss-live__dot${stale ? ' is-stale' : ''}`} aria-hidden="true" />
      {stale ? (
        <span className="ss-stale" data-status-stale="" role="status">
          Not updated for {formatUptime(Math.max(0, (clock - (fetchedAt ?? clock)) / 1000))}
          {failure ? ` — ${failure.text}` : ''}
        </span>
      ) : (
        <span>Live, every {STATUS_POLL_MS / 1000} s</span>
      )}
      <span className="ss-live__sep" aria-hidden="true">
        ·
      </span>
      <span>
        Version {status.version || '–'}
        {commit}
      </span>
    </span>
  )
}

// ─── pieces ─────────────────────────────────────────────────────────────────

/** A number with its name; data-status-value / data-raw for tests. */
function Stat({
  name,
  label,
  value,
  raw,
  hint,
  pair,
  children,
}: {
  name: string
  label: ReactNode
  value: ReactNode
  raw?: number | string
  hint?: ReactNode
  /** Two values side by side (smaller type). */
  pair?: boolean
  children?: ReactNode
}) {
  return (
    <div className="ss-stat">
      <div className="ss-stat__label">{label}</div>
      <div className={`ss-stat__value${pair ? ' ss-stat__value--pair' : ''}`} data-status-value={name} data-raw={raw}>
        {value}
      </div>
      {hint && <div className="ss-stat__hint">{hint}</div>}
      {children}
    </div>
  )
}

/** A horizontal meter (role="meter") coloured by how full it is. */
function Meter({ value, label, text, name }: { value: number; label: string; text?: string; name?: string }) {
  const pct = Math.round(value * 1000) / 10
  return (
    <div
      className={`ss-meter is-${meterLevel(value)}`}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      aria-valuetext={text ?? `${pct} %`}
      data-meter={name}
    >
      <i style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
    </div>
  )
}

function SeverityIcon({ severity }: { severity: ServerProblemSeverity }) {
  return (
    <svg className={`ss-sev-icon is-${severity}`} width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      {severity === 'warning' ? (
        <>
          <path d="M8 1.8 15 14.2H1z" className="ss-sev-icon__shape" />
          <path d="M8 6v4M8 11.9v.2" className="ss-sev-icon__mark" />
        </>
      ) : (
        <>
          <circle cx="8" cy="8" r="6.8" className="ss-sev-icon__shape" />
          {severity === 'error' ? <path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" className="ss-sev-icon__mark" /> : <path d="M8 7.2v4.4M8 4.6v.2" className="ss-sev-icon__mark" />}
        </>
      )}
    </svg>
  )
}

function SeverityTag({ severity }: { severity: ServerProblemSeverity }) {
  return (
    <span className={`ss-sev is-${severity}`}>
      <SeverityIcon severity={severity} />
      {severityLabel(severity)}
    </span>
  )
}

function useChannelName(): (id: ChannelId) => string {
  const { channels } = useServerState()
  return (id) => channels.get(id)?.name ?? `#${id}`
}

// ─── Overview ───────────────────────────────────────────────────────────────

function OverviewTab({ s, backend, onProblems }: { s: ServerStatus; backend?: ServerBackend; onProblems: () => void }) {
  const o = s.overview
  const worst = worstProblem(s.problems)
  const { count } = activeSummary(s.problems)
  const sessions = o.sessionsQuic + o.sessionsRelay + o.sessionsClassic
  return (
    <>
      <div className={`ss-summary${worst ? ` is-${worst.severity}` : ' is-ok'}`} data-status-worst={worst?.id ?? ''}>
        {worst ? (
          <>
            <SeverityTag severity={worst.severity} />
            <span className="ss-summary__text">
              <strong>{worst.title}</strong>
              {count > 1 ? ` and ${count - 1} more` : ''}
            </span>
            <button type="button" className="v-btn dlg-btn is-small" onClick={onProblems}>
              View problems
            </button>
          </>
        ) : (
          <span className="ss-summary__text">No active problems.</span>
        )}
      </div>
      <div className="ss-grid">
        <Stat name="uptime" label="Uptime" value={formatUptime(s.uptimeSecs)} raw={s.uptimeSecs} />
        <Stat name="version" label="Version" value={s.version || '–'} raw={s.version} hint={s.commit ? <span className="mono">{s.commit}</span> : undefined} />
        <Stat name="backend" label="Backend" value={backendLabel(backend)} raw={backend} />
        <Stat name="users" label="Users online" value={o.maxUsers ? `${o.users} / ${o.maxUsers}` : `${o.users}`} raw={o.users} hint={o.maxUsers ? undefined : 'no limit'}>
          {o.maxUsers > 0 && <Meter value={ratio(o.users, o.maxUsers)} label="Users online of the maximum" text={`${o.users} of ${o.maxUsers}`} />}
        </Stat>
        <Stat name="channels" label="Channels" value={formatCount(o.channels)} raw={o.channels} />
        <Stat name="shares" label="Screen shares" value={o.shares} raw={o.shares} hint={`${o.shareViewers} viewer${o.shareViewers === 1 ? '' : 's'}`} />
        <Stat
          name="transcoders"
          label="Transcoders"
          value={o.maxTranscoders ? `${o.transcoders} / ${o.maxTranscoders}` : 'off'}
          raw={o.transcoders}
          hint={o.maxTranscoders ? 'running / cap' : 'transcoding is off'}
        />
        <Stat name="cameras" label="Cameras" value={o.cameras} raw={o.cameras} hint={`${o.cameraViewers} viewer${o.cameraViewers === 1 ? '' : 's'}`} />
        <Stat
          name="camera-transcoders"
          label="Camera transcoders"
          value={o.maxCameraTranscoders ? `${o.cameraTranscoders} / ${o.maxCameraTranscoders}` : 'off'}
          raw={o.cameraTranscoders}
          hint={o.maxCameraTranscoders ? 'running / cap' : 'transcoding is off'}
        />
        <Stat
          name="traffic-now"
          label="Traffic"
          pair
          value={
            <>
              <span>↓ {formatRate(s.network.total.inRate)}</span> <span>↑ {formatRate(s.network.total.outRate)}</span>
            </>
          }
          raw={s.network.total.inRate + s.network.total.outRate}
          hint="in, out"
        />
      </div>
      <h3 className="dlg-subhead">Sessions by transport</h3>
      <div className="ss-transports" data-status-table="transports">
        <TransportBar label="QUIC (WebTransport)" n={o.sessionsQuic} total={sessions} tone="quic" name="sessions-quic" />
        <TransportBar label="WebSocket relay" n={o.sessionsRelay} total={sessions} tone="relay" name="sessions-relay" />
        <TransportBar label="Classic Mumble" n={o.sessionsClassic} total={sessions} tone="classic" name="sessions-classic" />
      </div>
      <Performance s={s} backend={backend} />
    </>
  )
}

function TransportBar({ label, n, total, tone, name }: { label: string; n: number; total: number; tone: string; name: string }) {
  return (
    <div className="ss-transport">
      <span className="ss-transport__label">{label}</span>
      <span className="ss-transport__bar" aria-hidden="true">
        <i className={`is-${tone}`} style={{ width: `${total ? (n / total) * 100 : 0}%` }} />
      </span>
      <span className="ss-transport__n" data-status-value={name} data-raw={n}>
        {n}
      </span>
    </div>
  )
}

// ─── Performance (the lower half of the Overview) ───────────────────────────

function Performance({ s, backend }: { s: ServerStatus; backend?: ServerBackend }) {
  const l = s.load
  const iv = s.sampleIntervalMs || 1000
  const cpuKnown = l.cpuPercent >= 0
  const loadKnown = l.load1 >= 0
  const diskUsed = l.diskTotalBytes ? l.diskTotalBytes - l.diskFreeBytes : 0
  const heapLabel = backend === 'go' ? 'Go heap' : backend === 'rust' ? 'Heap allocations' : 'Heap'
  const concurrency = backend === 'go' ? { key: 'goroutines', label: 'Goroutines' }
    : backend === 'rust' ? { key: 'threads', label: 'Threads' } : undefined
  const queue = backend !== 'rust' && validActorQueue(l.actorQueue, l.actorQueueCap)
  return (
    <>
      <h3 className="dlg-subhead">Performance</h3>
      <div className="ss-chart-grid">
        <div className="ss-chart">
          <Stat name="cpu" label="CPU (process, all cores)" value={formatPercent(l.cpuPercent)} raw={l.cpuPercent} hint={l.cores ? `${l.cores} cores` : undefined} />
          {cpuKnown ? (
            <Sparkline name="cpu" series={[{ values: l.cpuHistory, tone: 'accent' }]} floorCeil={10} label={sparkSummary('CPU', l.cpuHistory, formatPercent, iv)} />
          ) : (
            <p className="dlg-hint">Not reported on this platform.</p>
          )}
        </div>
        <div className="ss-chart">
          <Stat name="heap" label={heapLabel} value={formatBytes(l.heapBytes, { unknownIfZero: true })} raw={l.heapBytes} />
          <Sparkline name="heap" series={[{ values: l.heapHistory, tone: 'accent' }]} floorCeil={1024 * 1024} label={sparkSummary(heapLabel, l.heapHistory, (v) => formatBytes(v), iv)} />
        </div>
        {concurrency && (
          <div className="ss-chart">
            <Stat name={concurrency.key} label={concurrency.label} value={l.goroutines > 0 ? formatCount(l.goroutines) : '–'} raw={l.goroutines || undefined} />
            <Sparkline name={concurrency.key} series={[{ values: l.goroutineHistory, tone: 'accent' }]} floorCeil={10} label={sparkSummary(concurrency.label, l.goroutineHistory, formatCount, iv)} />
          </div>
        )}
      </div>

      <h3 className="dlg-subhead">System</h3>
      <div className="ss-grid">
        <Stat
          name="load"
          label="Load average (1 / 5 / 15 min)"
          value={loadKnown ? `${formatLoad(l.load1)} / ${formatLoad(l.load5)} / ${formatLoad(l.load15)}` : '–'}
          raw={l.load1}
          hint={loadKnown ? (l.cores ? `vs ${l.cores} cores` : undefined) : 'not reported on this platform'}
        >
          {loadKnown && l.cores > 0 && <Meter value={ratio(l.load1, l.cores)} label="1-minute load per core" text={`${formatLoad(l.load1)} of ${l.cores} cores`} />}
        </Stat>
        <Stat
          name="rss"
          label="Resident memory"
          value={formatBytes(l.rssBytes, { unknownIfZero: true })}
          raw={l.rssBytes}
          hint={l.systemMemoryBytes ? `of ${formatBytes(l.systemMemoryBytes)} system memory` : undefined}
        >
          {l.rssBytes > 0 && l.systemMemoryBytes > 0 && (
            <Meter value={ratio(l.rssBytes, l.systemMemoryBytes)} label="Resident memory of system memory" text={`${formatBytes(l.rssBytes)} of ${formatBytes(l.systemMemoryBytes)}`} />
          )}
        </Stat>
        <Stat name="disk-free" label="Disk free (data directory)" value={formatBytes(l.diskFreeBytes, { unknownIfZero: true })} raw={l.diskFreeBytes} hint={l.diskTotalBytes ? `of ${formatBytes(l.diskTotalBytes)}` : undefined}>
          {l.diskTotalBytes > 0 && <Meter name="disk" value={ratio(diskUsed, l.diskTotalBytes)} label="Data directory disk used" text={`${formatBytes(diskUsed)} used of ${formatBytes(l.diskTotalBytes)}`} />}
        </Stat>
        <Stat name="actor-queue" label="State actor queue" value={queue ? `${formatCount(l.actorQueue)} / ${formatCount(l.actorQueueCap)}` : backend === 'rust' ? 'Not used' : 'Unavailable'} raw={queue ? l.actorQueue : undefined} hint={queue ? 'commands waiting / capacity' : undefined}>
          {queue && <Meter name="actor" value={ratio(l.actorQueue, l.actorQueueCap)} label="State actor queue" text={`${l.actorQueue} of ${l.actorQueueCap}`} />}
        </Stat>
      </div>

      {backend === 'go' && (
        <>
          <h3 className="dlg-subhead">Garbage collector</h3>
          <div className="ss-grid">
            <Stat name="gc-cycles" label="Collections since start" value={formatCount(l.gcCycles)} raw={l.gcCycles} />
            <Stat name="gc-pause-max" label="Longest pause (last second)" value={formatMicros(l.gcPauseMaxUs)} raw={l.gcPauseMaxUs} />
            <Stat name="gc-pause-p99" label="Pause, 99th percentile" value={formatMicros(l.gcPauseP99Us)} raw={l.gcPauseP99Us} hint="since start" />
            <Stat name="runtime" label="Runtime memory" value={formatBytes(l.runtimeBytes)} raw={l.runtimeBytes} hint="held from the OS" />
          </div>
        </>
      )}
    </>
  )
}

// ─── Network ────────────────────────────────────────────────────────────────

const SESSION_COLUMNS: { key: SessionSortKey; label: string; numeric: boolean }[] = [
  { key: 'name', label: 'Name', numeric: false },
  { key: 'transport', label: 'Transport', numeric: false },
  { key: 'in', label: 'In', numeric: true },
  { key: 'out', label: 'Out', numeric: true },
  { key: 'voice', label: 'Voice', numeric: true },
  { key: 'share', label: 'Screen', numeric: true },
  { key: 'camera', label: 'Camera', numeric: true },
  { key: 'dropped', label: 'Dropped', numeric: true },
  { key: 'rtt', label: 'RTT', numeric: true },
]

function NetworkTab({ s }: { s: ServerStatus }) {
  const n = s.network
  const iv = s.sampleIntervalMs || 1000
  const outBits = n.total.outRate * 8
  return (
    <>
      <div className="ss-net-head">
        <div className="ss-net-head__stats">
          <Stat name="net-in" label={<span className="ss-key is-in">In (to the server)</span>} value={formatRate(n.total.inRate)} raw={n.total.inRate} hint={`${formatBytes(n.total.inTotal)} since start`} />
          <Stat name="net-out" label={<span className="ss-key is-out">Out (from the server)</span>} value={formatRate(n.total.outRate)} raw={n.total.outRate} hint={`${formatBytes(n.total.outTotal)} since start`} />
        </div>
        <Sparkline
          name="net-total"
          className="ss-spark--big"
          height={64}
          floorCeil={1000}
          series={[
            { values: n.total.inHistory, tone: 'in' },
            { values: n.total.outHistory, tone: 'out' },
          ]}
          label={`${sparkSummary('Traffic in', n.total.inHistory, formatRate, iv)}. ${sparkSummary('Traffic out', n.total.outHistory, formatRate, iv)}`}
        />
      </div>
      <div className="ss-uplink">
        {n.uplinkBits > 0 ? (
          <>
            <span className="ss-uplink__label">
              Uplink: <strong data-status-value="uplink" data-raw={outBits}>{formatBits(outBits)}</strong> of {formatBits(n.uplinkBits)}
            </span>
            <Meter name="uplink" value={ratio(outBits, n.uplinkBits)} label="Uplink in use" text={`${formatBits(outBits)} of ${formatBits(n.uplinkBits)}`} />
          </>
        ) : (
          <span className="dlg-hint">Uplink capacity not configured (-uplink-bandwidth); out is {formatBits(outBits)}.</span>
        )}
      </div>

      <h3 className="dlg-subhead">By kind</h3>
      <TrafficTable name="kinds" rows={n.kinds} iv={iv} />
      <h3 className="dlg-subhead">By carrier</h3>
      <TrafficTable name="carriers" rows={n.carriers} iv={iv} />

      <h3 className="dlg-subhead">Top talkers</h3>
      <SessionsTable sessions={n.sessions} />
      <p className="dlg-hint">Payload bytes as the server reads and writes them (no QUIC, TLS or IP overhead). Screen: screen share video and audio; Camera: camera video. Dropped: voice frames that could not be sent in the last second.</p>
    </>
  )
}

function TrafficTable({ name, rows, iv }: { name: string; rows: ServerTraffic[]; iv: number }) {
  if (!rows.length) return <p className="dlg-empty">Nothing reported.</p>
  return (
    <div className="dlg-table-wrap">
      <table className="stats-table ss-table" data-status-table={name}>
        <thead>
          <tr>
            <th scope="col">Kind</th>
            <th scope="col">In</th>
            <th scope="col">Out</th>
            <th scope="col">In total</th>
            <th scope="col">Out total</th>
            <th scope="col" className="ss-col-spark">
              Last 60 s
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((t) => (
            <tr key={t.name} data-traffic={t.name}>
              <th scope="row">{kindLabel(t.name)}</th>
              <td data-status-value={`${t.name}-in`} data-raw={t.inRate}>
                {formatRate(t.inRate)}
              </td>
              <td data-status-value={`${t.name}-out`} data-raw={t.outRate}>
                {formatRate(t.outRate)}
              </td>
              <td>{formatBytes(t.inTotal)}</td>
              <td>{formatBytes(t.outTotal)}</td>
              <td className="ss-col-spark">
                <Sparkline
                  name={`kind-${t.name}`}
                  height={18}
                  floorCeil={1000}
                  series={[
                    { values: t.inHistory, tone: 'in' },
                    { values: t.outHistory, tone: 'out' },
                  ]}
                  label={`${sparkSummary(`${kindLabel(t.name)} in`, t.inHistory, formatRate, iv)}. ${sparkSummary(`${kindLabel(t.name)} out`, t.outHistory, formatRate, iv)}`}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function SessionsTable({ sessions }: { sessions: ServerStatusSession[] }) {
  const [sort, setSort] = useState<{ key: SessionSortKey; dir: SortDir }>({ key: 'out', dir: 'desc' })
  const rows = sortSessions(sessions, sort.key, sort.dir)
  if (!sessions.length) return <p className="dlg-empty">No sessions.</p>
  const toggle = (key: SessionSortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: defaultDir(key) }))
  return (
    <div className="dlg-table-wrap ss-sessions-wrap">
      <table className="stats-table ss-table ss-sessions" data-status-table="sessions" data-sort-key={sort.key} data-sort-dir={sort.dir}>
        <caption className="sr-only">Sessions by traffic; choose a column header to sort.</caption>
        <thead>
          <tr>
            {SESSION_COLUMNS.map((c) => (
              <th key={c.key} scope="col" aria-sort={sort.key === c.key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'} className={c.numeric ? '' : 'is-text'}>
                <button type="button" className="ss-sort" data-sort={c.key} onClick={() => toggle(c.key)}>
                  {c.label}
                  <span className="ss-sort__arrow" aria-hidden="true">
                    {sort.key === c.key ? (sort.dir === 'asc' ? '▲' : '▼') : ''}
                  </span>
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.session} data-session-row={r.session}>
              <th scope="row" className="ss-name" title={r.name}>
                {r.name}
              </th>
              <td className="is-text">{transportLabel(r.transport)}</td>
              <td data-raw={r.inRate}>{formatRate(r.inRate)}</td>
              <td data-raw={r.outRate}>{formatRate(r.outRate)}</td>
              <td title={`in ${formatRate(r.voiceInRate)}, out ${formatRate(r.voiceOutRate)}`}>{formatRate(r.voiceInRate + r.voiceOutRate)}</td>
              <td title={`in ${formatRate(r.shareInRate)}, out ${formatRate(r.shareOutRate)}`}>{formatRate(r.shareInRate + r.shareOutRate)}</td>
              <td title={`in ${formatRate(r.cameraInRate)}, out ${formatRate(r.cameraOutRate)}`}>{formatRate(r.cameraInRate + r.cameraOutRate)}</td>
              <td className={r.dropped ? 'ss-bad' : ''}>{formatCount(r.dropped)}</td>
              <td>{formatMicros(r.rttUs, { unknownIfZero: true })}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// ─── Video: screen shares and cameras ───────────────────────────────────────

type RelayKey = keyof ServerStatus['relay']

const RELAY_COUNTERS: [RelayKey, string][] = [
  ['frames', 'Frames in'],
  ['forwarded', 'Forwarded'],
  ['invalid', 'Invalid'],
  ['overBandwidth', 'Over bandwidth'],
  ['wrongShare', 'Wrong share'],
  ['superseded', 'Superseded'],
  ['congested', 'Congested'],
  ['stepsDown', 'Steps down'],
  ['stepsUp', 'Steps up'],
  ['switches', 'Layer switches'],
  ['transcodeStarts', 'Transcoder starts'],
  ['transcodeFrames', 'Transcoded frames'],
  ['transcodeInvalid', 'Transcode invalid'],
  ['audio', 'Audio in'],
  ['audioForwarded', 'Audio forwarded'],
  ['audioDropped', 'Audio dropped'],
  ['audioSendErrors', 'Audio send errors'],
]

/** Cameras carry no audio: their audio counters are always 0. */
const CAMERA_RELAY_COUNTERS = RELAY_COUNTERS.filter(([k]) => !k.startsWith('audio'))

const BAD_COUNTERS = new Set<RelayKey>(['invalid', 'transcodeInvalid', 'audioSendErrors'])

function SharesTab({ s }: { s: ServerStatus }) {
  return (
    <>
      <h3 className="dlg-subhead">Screen shares</h3>
      <VideoList items={s.shares} camera={false} />
      <h3 className="dlg-subhead">Screen share relay counters since start</h3>
      <RelayCounters relay={s.relay} counters={RELAY_COUNTERS} name="relay" />
      <h3 className="dlg-subhead">Cameras</h3>
      <VideoList items={s.cameras} camera />
      <h3 className="dlg-subhead">Camera relay counters since start</h3>
      <RelayCounters relay={s.cameraRelay} counters={CAMERA_RELAY_COUNTERS} name="camera-relay" />
    </>
  )
}

function RelayCounters({ relay, counters, name }: { relay: ServerStatus['relay']; counters: [RelayKey, string][]; name: string }) {
  return (
    <dl className="ss-counters" data-status-table={name}>
      {counters.map(([k, label]) => (
        <div key={k} className={`ss-counter${BAD_COUNTERS.has(k) && relay[k] > 0 ? ' ss-bad' : ''}`}>
          <dt>{label}</dt>
          <dd data-status-value={`${name}-${k}`} data-raw={relay[k]}>
            {formatCount(relay[k])}
          </dd>
        </div>
      ))}
    </dl>
  )
}

/**
 * Live screen shares or cameras, each with its layers and viewers. Camera
 * hooks carry a "camera-" prefix ([data-status-camera], camera-keyframes-<id>,
 * camera-layers-<id>, camera-viewers-<id>); shares keep the plain ones.
 */
function VideoList({ items, camera }: { items: ServerStatus['shares']; camera: boolean }) {
  const channelName = useChannelName()
  const p = camera ? 'camera-' : ''
  if (items.length === 0)
    return (
      <p className="dlg-empty ss-empty" data-status-empty={camera ? 'cameras' : 'shares'}>
        {camera ? 'Nobody has a camera on right now.' : 'Nobody is sharing a screen right now.'}
      </p>
    )
  return (
    <>
      {items.map((sh) => (
        <section
          key={sh.shareId}
          className="ss-share"
          {...(camera ? { 'data-status-camera': sh.shareId } : { 'data-status-share': sh.shareId })}
          aria-label={`${sh.sharerName}’s ${camera ? 'camera' : 'screen share'}`}
        >
          <header className="ss-share__head">
            <strong className="ss-share__who">{sh.sharerName || `session ${sh.sharer}`}</strong>
            <span className="ss-dim">in {channelName(sh.channel)}</span>
            <span className="dlg-tags ss-share__tags">
              <span className="dlg-tag">
                {sh.width}×{sh.height} @ {sh.framerate} fps
              </span>
              <span className="dlg-tag">{formatUptime(sh.ageSecs)}</span>
              {!camera && <span className="dlg-tag">{sh.hasAudio ? 'audio on' : 'no audio'}</span>}
              {sh.temporalLayers > 1 && <span className="dlg-tag">{sh.temporalLayers} temporal layers</span>}
              <span className="dlg-tag" data-status-value={`${p}keyframes-${sh.shareId}`} data-raw={sh.keyframeRequests}>
                {formatCount(sh.keyframeRequests)} keyframe requests
              </span>
            </span>
          </header>
          <div className="ss-share__tables">
            <div className="dlg-table-wrap">
              <table className="stats-table ss-table" data-status-table={`${p}layers-${sh.shareId}`}>
                <caption className="sr-only">Layers</caption>
                <thead>
                  <tr>
                    <th scope="col">Layer</th>
                    <th scope="col">Size</th>
                    <th scope="col">Bitrate</th>
                    <th scope="col">Viewers</th>
                  </tr>
                </thead>
                <tbody>
                  {sh.layers.map((l) => (
                    <tr key={l.index} {...(camera ? { 'data-camera-layer': l.index } : { 'data-share-layer': l.index })}>
                      <th scope="row">
                        L{l.index}
                        {l.transcoded && <span className="dlg-tag is-accent ss-inline-tag">transcoded</span>}
                      </th>
                      <td>
                        {l.width}×{l.height}
                      </td>
                      <td>{formatBits(l.bitrate)}</td>
                      <td>{l.viewers}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {sh.viewers.length === 0 ? (
              <p className="dlg-empty">No viewers.</p>
            ) : (
              <div className="dlg-table-wrap">
                <table className="stats-table ss-table" data-status-table={`${p}viewers-${sh.shareId}`}>
                  <caption className="sr-only">Viewers</caption>
                  <thead>
                    <tr>
                      <th scope="col">Viewer</th>
                      <th scope="col">Layer</th>
                      <th scope="col">Target</th>
                      <th scope="col">Temporal</th>
                      <th scope="col">Estimate</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sh.viewers.map((v) => (
                      <tr key={v.session} {...(camera ? { 'data-camera-viewer': v.session } : { 'data-share-viewer': v.session })}>
                        <th scope="row" className="ss-name">
                          {v.name || `session ${v.session}`}
                        </th>
                        <td>{layerLabel(v.layer)}</td>
                        <td className={v.target !== v.layer ? 'ss-switching' : ''}>{v.target !== v.layer ? `→ ${layerLabel(v.target)}` : layerLabel(v.target)}</td>
                        <td>T{v.maxTemporal}</td>
                        <td>{formatBits(v.estimateBits)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      ))}
    </>
  )
}

// ─── Problems ───────────────────────────────────────────────────────────────

function ProblemsTab({ s }: { s: ServerStatus }) {
  const problems = sortProblems(s.problems)
  const log = newestFirst(s.log)
  return (
    <>
      {problems.length === 0 ? (
        <p className="dlg-empty ss-empty" data-status-empty="problems">
          No problems found.
        </p>
      ) : (
        <ul className="ss-problems" data-status-table="problems">
          {problems.map((p) => (
            <ProblemRow key={p.id} p={p} now={s.now} />
          ))}
        </ul>
      )}
      <h3 className="dlg-subhead">Recent warnings and errors</h3>
      <p className="dlg-hint" data-status-value="log-totals" data-raw={s.logWarnings + s.logErrors}>
        {formatCount(s.logWarnings)} warning{s.logWarnings === 1 ? '' : 's'} and {formatCount(s.logErrors)} error{s.logErrors === 1 ? '' : 's'} logged since start.
      </p>
      {log.length === 0 ? (
        <p className="dlg-empty">Nothing logged.</p>
      ) : (
        <ol className="ss-log mono" data-status-log="">
          {log.map((l, i) => (
            <li key={`${l.time}-${i}`} className={`ss-log__line is-${l.level === 'ERROR' ? 'error' : 'warning'}`} data-log-line={l.level}>
              <time className="ss-log__time" dateTime={new Date(l.time).toISOString()} title={new Date(l.time).toLocaleString()}>
                {formatClock(l.time)}
              </time>
              <span className="ss-log__level">{l.level}</span>
              <span className="ss-log__msg">
                {l.message}
                {l.attrs && <span className="ss-log__attrs"> {l.attrs}</span>}
              </span>
            </li>
          ))}
        </ol>
      )}
    </>
  )
}

function ProblemRow({ p, now }: { p: ServerProblem; now: number }) {
  return (
    <li className={`ss-problem is-${p.severity}${p.active ? '' : ' is-resolved'}`} data-problem={p.id} data-severity={p.severity} data-active={p.active ? 'true' : 'false'}>
      <div className="ss-problem__head">
        <SeverityTag severity={p.severity} />
        <strong className="ss-problem__title">{p.title}</strong>
        <span className={`dlg-tag${p.active ? ' is-warn' : ' is-quiet'}`}>{p.active ? 'Active' : 'Resolved'}</span>
      </div>
      {p.detail && <p className="ss-problem__detail">{p.detail}</p>}
      {p.advice && (
        <p className="ss-problem__advice">
          <span className="ss-dim">What to do: </span>
          {p.advice}
        </p>
      )}
      <p className="ss-problem__meta">
        First seen {formatAgo(p.firstSeen, now)} · last seen {formatAgo(p.lastSeen, now)} · {formatCount(p.count)} time{p.count === 1 ? '' : 's'}
      </p>
    </li>
  )
}
