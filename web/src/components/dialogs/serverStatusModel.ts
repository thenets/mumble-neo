// Pure formatting and logic for the Server status window
// (ServerStatusDialog): byte rates and sizes, durations, percentages, the
// sparkline geometry, the sessions table's sort, and problem severity.
// No React, no DOM: serverStatusModel.test.ts covers it.

import type { ServerLogLine, ServerProblem, ServerProblemSeverity, ServerStatusSession, SessionTransport } from '../../contracts/domain'

const DASH = '–'

function trim(v: number, digits: number): string {
  // 1 decimal under 10, none above (12.3 KB/s, 123 KB/s).
  return v < 10 && digits > 0 ? v.toFixed(digits) : Math.round(v).toString()
}

/** A byte rate: "0 B/s", "820 B/s", "1.4 KB/s", "12 MB/s" (SI: 1 KB = 1000 B). */
export function formatRate(bytesPerSec: number): string {
  const v = Math.max(0, bytesPerSec)
  if (v < 1000) return `${Math.round(v)} B/s`
  if (v < 1e6) return `${trim(v / 1e3, 1)} KB/s`
  if (v < 1e9) return `${trim(v / 1e6, 1)} MB/s`
  return `${trim(v / 1e9, 1)} GB/s`
}

/** A bit rate: "640 bit/s", "48 kbit/s", "2.5 Mbit/s", "1.2 Gbit/s". */
export function formatBits(bitsPerSec: number): string {
  const v = Math.max(0, bitsPerSec)
  if (v < 1000) return `${Math.round(v)} bit/s`
  if (v < 1e6) return `${trim(v / 1e3, 1)} kbit/s`
  if (v < 1e9) return `${trim(v / 1e6, 1)} Mbit/s`
  return `${trim(v / 1e9, 1)} Gbit/s`
}

/** A size in bytes: "512 B", "3.2 KiB", "41 MiB", "1.5 GiB", "2.1 TiB"; "–" for 0 when unknown. */
export function formatBytes(bytes: number, { unknownIfZero = false } = {}): string {
  if (unknownIfZero && !bytes) return DASH
  const v = Math.max(0, bytes)
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  let i = 0
  let x = v
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024
    i++
  }
  return i === 0 ? `${Math.round(x)} B` : `${trim(x, 1)} ${units[i]}`
}

/** An uptime or age: "45 s", "3 min 20 s", "4 h 17 min", "3 d 4 h". */
export function formatUptime(secs: number): string {
  const s = Math.max(0, Math.floor(secs))
  const d = Math.floor(s / 86_400)
  const h = Math.floor((s % 86_400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d) return `${d} d ${h} h`
  if (h) return `${h} h ${m} min`
  if (m) return `${m} min ${s % 60} s`
  return `${s} s`
}

/** A percentage, "12.5 %" (one decimal under 10, else whole); "–" when negative (unknown). */
export function formatPercent(v: number): string {
  if (!Number.isFinite(v) || v < 0) return DASH
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} %`
}

/** Microseconds: "850 µs", "1.2 ms", "45 ms"; "–" for 0 when unknown. */
export function formatMicros(us: number, { unknownIfZero = false } = {}): string {
  if (unknownIfZero && !us) return DASH
  if (us < 1000) return `${Math.round(us)} µs`
  if (us < 1e6) return `${trim(us / 1000, 1)} ms`
  return `${trim(us / 1e6, 1)} s`
}

/** A load average, two decimals; "–" when unknown (negative). */
export function formatLoad(v: number): string {
  return v < 0 || !Number.isFinite(v) ? DASH : v.toFixed(2)
}

/** A count with thousands separators (fixed locale, so it reads the same everywhere). */
export function formatCount(v: number): string {
  return Math.round(v).toLocaleString('en-US')
}

/** "just now", "12 s ago", "5 min ago", "3 h ago", "2 d ago"; relative to the server's clock. */
export function formatAgo(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 2) return 'just now'
  if (s < 60) return `${s} s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} h ago`
  return `${Math.floor(h / 24)} d ago`
}

/** A clock time for a log line, HH:MM:SS in the viewer's zone. */
export function formatClock(ms: number): string {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/**
 * The server implementation the status describes: the one /api/v1/info
 * announces, or, from a server that announces none (Go releases before the
 * field), Go when the sample counts garbage collections, which only the Go
 * runtime reports. Undefined while unknown.
 */
export function statusBackend(announced: 'go' | 'rust' | undefined, load: { gcCycles: number }): 'go' | 'rust' | undefined {
  if (announced) return announced
  return load.gcCycles > 0 ? 'go' : undefined
}

/** A queue sample is usable only when its count fits the reported capacity. */
export function validActorQueue(depth: number, capacity: number): boolean {
  return Number.isInteger(depth) && Number.isInteger(capacity)
    && depth >= 0 && depth <= capacity && capacity > 0 && capacity <= 0xffffffff
}

/** used / total in 0..1; 0 when the total is unknown. */
export function ratio(used: number, total: number): number {
  if (!(total > 0) || !(used > 0)) return 0
  return Math.min(1, used / total)
}

/** A meter's level: ok under 70 %, warn to 90 %, error above. */
export function meterLevel(r: number): 'ok' | 'warn' | 'error' {
  return r >= 0.9 ? 'error' : r >= 0.7 ? 'warn' : 'ok'
}

// ─── names ──────────────────────────────────────────────────────────────────

const KIND_LABELS: Record<string, string> = {
  total: 'Total',
  voice: 'Voice',
  'share-video': 'Screen video',
  'share-audio': 'Screen audio',
  'camera-video': 'Camera video',
  control: 'Control',
  blobs: 'Pictures and files',
  datagrams: 'Datagrams',
  streams: 'Streams',
}

/** A traffic kind or carrier name for people ("share-video" → "Screen video"). */
export function kindLabel(name: string): string {
  return KIND_LABELS[name] ?? name.charAt(0).toUpperCase() + name.slice(1).replace(/-/g, ' ')
}

/** QUIC / WebSocket relay / Classic; "–" when unknown. */
export function transportLabel(t: SessionTransport | undefined): string {
  return t === 'quic' ? 'QUIC' : t === 'relay' ? 'WebSocket relay' : t === 'classic' ? 'Classic' : DASH
}

/** A viewer's layer: "L0", or "waiting" before its first keyframe. */
export function layerLabel(layer: number): string {
  return layer < 0 ? 'waiting' : `L${layer}`
}

// ─── sparklines ─────────────────────────────────────────────────────────────

export interface SparkGeometry {
  /** The polyline's path ("M x y L ..."); '' with no values. */
  line: string
  /** The same line closed down to the baseline, for the fill. */
  area: string
  min: number
  max: number
  last: number
}

/**
 * The path of a sparkline width x height for values (oldest first), scaled
 * from `floor` (default 0, or the minimum when it is below 0) to `ceil`
 * (default the maximum; never equal to the floor). The last value sits at the
 * right edge; fewer than `slots` values start further right, so the chart
 * fills in from the right as samples arrive.
 */
export function sparkGeometry(
  values: readonly number[],
  width: number,
  height: number,
  { floor, ceil, slots = 60, pad = 1 }: { floor?: number; ceil?: number; slots?: number; pad?: number } = {},
): SparkGeometry {
  const vs = values.filter((v) => Number.isFinite(v))
  if (!vs.length) return { line: '', area: '', min: 0, max: 0, last: 0 }
  const min = Math.min(...vs)
  const max = Math.max(...vs)
  const lo = floor ?? Math.min(0, min)
  let hi = Math.max(ceil ?? max, lo)
  if (hi === lo) hi = lo + 1
  const n = Math.max(slots, vs.length)
  const step = n > 1 ? width / (n - 1) : 0
  const x0 = width - step * (vs.length - 1)
  const y = (v: number) => pad + (height - 2 * pad) * (1 - (Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo))
  const r = (v: number) => Math.round(v * 100) / 100
  const pts = vs.map((v, i) => `${r(x0 + i * step)} ${r(y(v))}`)
  const line = `M${pts.join(' L')}`
  const area = `${line} L${r(width)} ${height} L${r(x0)} ${height} Z`
  return { line, area, min, max, last: vs[vs.length - 1]! }
}

/** A round chart ceiling at or above v: 1, 2 or 5 times a power of ten (at least `min`). */
export function niceCeil(v: number, min = 1): number {
  const x = Math.max(v, min)
  if (!(x > 0) || !Number.isFinite(x)) return min
  const p = 10 ** Math.floor(Math.log10(x))
  for (const m of [1, 2, 5, 10]) if (m * p >= x) return m * p
  return 10 * p
}

/** The accessible summary of a chart: "CPU over the last 60 s: min 2 %, max 9 %, now 5 %". */
export function sparkSummary(label: string, values: readonly number[], fmt: (v: number) => string, intervalMs = 1000): string {
  if (!values.length) return `${label}: no samples yet`
  const secs = Math.round((values.length * intervalMs) / 1000)
  return `${label} over the last ${secs} s: min ${fmt(Math.min(...values))}, max ${fmt(Math.max(...values))}, now ${fmt(values[values.length - 1]!)}`
}

// ─── the sessions table ─────────────────────────────────────────────────────

export type SessionSortKey = 'name' | 'transport' | 'in' | 'out' | 'voice' | 'share' | 'camera' | 'dropped' | 'rtt'
export type SortDir = 'asc' | 'desc'

/** The direction a column sorts in first: names ascending, numbers busiest first. */
export function defaultDir(key: SessionSortKey): SortDir {
  return key === 'name' || key === 'transport' || key === 'rtt' ? 'asc' : 'desc'
}

function sessionValue(s: ServerStatusSession, key: SessionSortKey): number | string {
  switch (key) {
    case 'name':
      return s.name.toLowerCase()
    case 'transport':
      return transportLabel(s.transport)
    case 'in':
      return s.inRate
    case 'out':
      return s.outRate
    case 'voice':
      return s.voiceInRate + s.voiceOutRate
    case 'share':
      return s.shareInRate + s.shareOutRate
    case 'camera':
      return s.cameraInRate + s.cameraOutRate
    case 'dropped':
      return s.dropped
    case 'rtt':
      return s.rttUs
  }
}

/**
 * The sessions sorted by a column (a copy). Ties fall back to the name, then
 * the session id, so rows do not jump between polls; an unknown RTT (0)
 * always sorts last.
 */
export function sortSessions(sessions: readonly ServerStatusSession[], key: SessionSortKey, dir: SortDir): ServerStatusSession[] {
  const sign = dir === 'asc' ? 1 : -1
  return [...sessions].sort((a, b) => {
    if (key === 'rtt' && (a.rttUs === 0) !== (b.rttUs === 0)) return a.rttUs === 0 ? 1 : -1
    const va = sessionValue(a, key)
    const vb = sessionValue(b, key)
    const c = typeof va === 'string' ? va.localeCompare(vb as string) : va - (vb as number)
    if (c) return c * sign
    return a.name.localeCompare(b.name) || a.session - b.session
  })
}

// ─── problems ───────────────────────────────────────────────────────────────

const RANK: Record<ServerProblemSeverity, number> = { info: 1, warning: 2, error: 3 }

export function severityRank(s: ServerProblemSeverity): number {
  return RANK[s] ?? 0
}

export function severityLabel(s: ServerProblemSeverity): string {
  return s === 'error' ? 'Error' : s === 'warning' ? 'Warning' : 'Info'
}

/** Active first, then the worst, then the most recent (what the server sends; re-applied defensively). */
export function sortProblems(problems: readonly ServerProblem[]): ServerProblem[] {
  return [...problems].sort(
    (a, b) => Number(b.active) - Number(a.active) || severityRank(b.severity) - severityRank(a.severity) || b.lastSeen - a.lastSeen,
  )
}

/** The worst active problem (the most recent among equals), or null. */
export function worstProblem(problems: readonly ServerProblem[]): ServerProblem | null {
  return sortProblems(problems.filter((p) => p.active))[0] ?? null
}

/** Active problems, and the worst severity among them (null when none). */
export function activeSummary(problems: readonly ServerProblem[]): { count: number; worst: ServerProblemSeverity | null } {
  const active = problems.filter((p) => p.active)
  return { count: active.length, worst: worstProblem(active)?.severity ?? null }
}

/** Log lines newest first (the server sends them newest last). */
export function newestFirst(log: readonly ServerLogLine[]): ServerLogLine[] {
  return [...log].sort((a, b) => b.time - a.time)
}

/** How far a polled snapshot may age before the window calls it stale (ms). */
export const STALE_AFTER_MS = 5000

/** Whether data fetched at `fetchedAt` is stale at `now`, or the last poll failed. */
export function isStale(fetchedAt: number | null, now: number, lastFailed: boolean): boolean {
  if (fetchedAt === null) return false
  return lastFailed || now - fetchedAt > STALE_AFTER_MS
}
