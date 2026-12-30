import { describe, expect, it } from 'vitest'
import type { ServerProblem, ServerStatusSession } from '../../contracts/domain'
import {
  activeSummary,
  defaultDir,
  formatAgo,
  formatBits,
  formatBytes,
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
  niceCeil,
  newestFirst,
  ratio,
  sortProblems,
  sortSessions,
  sparkGeometry,
  sparkSummary,
  transportLabel,
  statusBackend,
  validActorQueue,
  worstProblem,
} from './serverStatusModel'

describe('status backend', () => {
  it('uses the backend /api/v1/info announces', () => {
    expect(statusBackend('rust', { gcCycles: 0 })).toBe('rust')
    expect(statusBackend('go', { gcCycles: 0 })).toBe('go')
  })

  it('recognises a Go server that does not announce one by its collections', () => {
    // Released Go servers send no `backend`; only the Go runtime collects.
    expect(statusBackend(undefined, { gcCycles: 12 })).toBe('go')
    expect(statusBackend(undefined, { gcCycles: 0 })).toBeUndefined()
  })
})

describe('actor queue samples', () => {
  it('accepts empty and full queues with a capacity', () => {
    expect(validActorQueue(0, 10)).toBe(true)
    expect(validActorQueue(10, 10)).toBe(true)
  })

  it('rejects invalid counts and capacities', () => {
    for (const [depth, capacity] of [[0, 0], [1, 0], [-1, 10], [11, 10], [1.5, 10], [0, Infinity], [0, 2 ** 32]] as const) {
      expect(validActorQueue(depth, capacity)).toBe(false)
    }
  })
})

describe('formatting', () => {
  it('formats byte rates in SI units', () => {
    expect(formatRate(0)).toBe('0 B/s')
    expect(formatRate(-5)).toBe('0 B/s')
    expect(formatRate(999)).toBe('999 B/s')
    expect(formatRate(1400)).toBe('1.4 KB/s')
    expect(formatRate(123_456)).toBe('123 KB/s')
    expect(formatRate(12_300_000)).toBe('12 MB/s')
    expect(formatRate(2_500_000)).toBe('2.5 MB/s')
    expect(formatRate(3e9)).toBe('3.0 GB/s')
  })

  it('formats bit rates', () => {
    expect(formatBits(640)).toBe('640 bit/s')
    expect(formatBits(48_000)).toBe('48 kbit/s')
    expect(formatBits(2_500_000)).toBe('2.5 Mbit/s')
    expect(formatBits(100_000_000)).toBe('100 Mbit/s')
    expect(formatBits(1.2e9)).toBe('1.2 Gbit/s')
  })

  it('formats sizes in binary units, unknown as a dash', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(3277)).toBe('3.2 KiB')
    expect(formatBytes(41 * 1024 * 1024)).toBe('41 MiB')
    expect(formatBytes(1.5 * 1024 ** 3)).toBe('1.5 GiB')
    expect(formatBytes(0, { unknownIfZero: true })).toBe('–')
    expect(formatBytes(0)).toBe('0 B')
  })

  it('formats uptimes and ages', () => {
    expect(formatUptime(45)).toBe('45 s')
    expect(formatUptime(200)).toBe('3 min 20 s')
    expect(formatUptime(4 * 3600 + 17 * 60 + 5)).toBe('4 h 17 min')
    expect(formatUptime(3 * 86400 + 4 * 3600 + 59)).toBe('3 d 4 h')
    expect(formatUptime(-3)).toBe('0 s')
  })

  it('formats percentages, loads, micros and counts; negatives are unknown', () => {
    expect(formatPercent(5.25)).toBe('5.3 %')
    expect(formatPercent(42.4)).toBe('42 %')
    expect(formatPercent(-1)).toBe('–')
    expect(formatLoad(0.5)).toBe('0.50')
    expect(formatLoad(-1)).toBe('–')
    expect(formatMicros(850)).toBe('850 µs')
    expect(formatMicros(1234)).toBe('1.2 ms')
    expect(formatMicros(45_000)).toBe('45 ms')
    expect(formatMicros(0, { unknownIfZero: true })).toBe('–')
    expect(formatCount(1234567)).toBe('1,234,567')
  })

  it('says how long ago, on the server clock', () => {
    const now = 1_000_000_000
    expect(formatAgo(now - 500, now)).toBe('just now')
    expect(formatAgo(now + 5000, now)).toBe('just now')
    expect(formatAgo(now - 12_000, now)).toBe('12 s ago')
    expect(formatAgo(now - 5 * 60_000, now)).toBe('5 min ago')
    expect(formatAgo(now - 3 * 3600_000, now)).toBe('3 h ago')
    expect(formatAgo(now - 2 * 86_400_000, now)).toBe('2 d ago')
  })

  it('computes meter ratios and levels', () => {
    expect(ratio(5, 10)).toBe(0.5)
    expect(ratio(20, 10)).toBe(1)
    expect(ratio(5, 0)).toBe(0)
    expect(meterLevel(0.5)).toBe('ok')
    expect(meterLevel(0.75)).toBe('warn')
    expect(meterLevel(0.95)).toBe('error')
  })

  it('names kinds, transports and layers', () => {
    expect(kindLabel('share-video')).toBe('Screen video')
    expect(kindLabel('camera-video')).toBe('Camera video')
    expect(kindLabel('blobs')).toBe('Pictures and files')
    expect(kindLabel('new-thing')).toBe('New thing')
    expect(transportLabel('relay')).toBe('WebSocket relay')
    expect(transportLabel(undefined)).toBe('–')
    expect(layerLabel(-1)).toBe('waiting')
    expect(layerLabel(1)).toBe('L1')
  })
})

describe('sparklines', () => {
  it('scales from 0 to the maximum, last value at the right edge', () => {
    const g = sparkGeometry([0, 5, 10], 100, 20, { slots: 3, pad: 0 })
    expect(g.line).toBe('M0 20 L50 10 L100 0')
    expect(g.area).toBe('M0 20 L50 10 L100 0 L100 20 L0 20 Z')
    expect(g).toMatchObject({ min: 0, max: 10, last: 10 })
  })

  it('fills in from the right while there are fewer samples than slots', () => {
    const g = sparkGeometry([1, 1], 60, 10, { slots: 61, pad: 0 })
    expect(g.line).toBe('M59 0 L60 0')
  })

  it('honours a fixed ceiling and clamps, and never divides by zero', () => {
    expect(sparkGeometry([50, 200], 10, 10, { ceil: 100, slots: 2, pad: 0 }).line).toBe('M0 5 L10 0')
    expect(sparkGeometry([0, 0], 10, 10, { slots: 2, pad: 0 }).line).toBe('M0 10 L10 10')
    expect(sparkGeometry([], 10, 10).line).toBe('')
  })

  it('rounds chart ceilings up to 1, 2 or 5 times a power of ten', () => {
    expect(niceCeil(7)).toBe(10)
    expect(niceCeil(13)).toBe(20)
    expect(niceCeil(41)).toBe(50)
    expect(niceCeil(100)).toBe(100)
    expect(niceCeil(0.3, 5)).toBe(5)
    expect(niceCeil(0)).toBe(1)
  })

  it('summarises min, max and now for screen readers', () => {
    expect(sparkSummary('CPU', [2, 9, 5], formatPercent)).toBe('CPU over the last 3 s: min 2.0 %, max 9.0 %, now 5.0 %')
    expect(sparkSummary('CPU', [], formatPercent)).toBe('CPU: no samples yet')
  })
})

const sess = (o: Partial<ServerStatusSession> & { session: number; name: string }): ServerStatusSession => ({
  inRate: 0,
  outRate: 0,
  voiceInRate: 0,
  voiceOutRate: 0,
  shareInRate: 0,
  shareOutRate: 0,
  cameraInRate: 0,
  cameraOutRate: 0,
  inTotal: 0,
  outTotal: 0,
  dropped: 0,
  rttUs: 0,
  onlineSecs: 0,
  channel: 0,
  ...o,
})

describe('sortSessions', () => {
  const rows = [
    sess({ session: 1, name: 'bob', inRate: 10, voiceInRate: 5, voiceOutRate: 5, rttUs: 30_000, transport: 'quic' }),
    sess({ session: 2, name: 'Alice', inRate: 30, shareOutRate: 100, rttUs: 0, transport: 'classic' }),
    sess({ session: 3, name: 'carol', inRate: 10, voiceInRate: 50, rttUs: 10_000, transport: 'relay', dropped: 4, cameraInRate: 40, cameraOutRate: 30 }),
  ]
  const names = (r: ServerStatusSession[]) => r.map((s) => s.name)

  it('sorts by name case-insensitively, either way', () => {
    expect(names(sortSessions(rows, 'name', 'asc'))).toEqual(['Alice', 'bob', 'carol'])
    expect(names(sortSessions(rows, 'name', 'desc'))).toEqual(['carol', 'bob', 'Alice'])
  })

  it('sorts numbers, ties by name, without touching the input', () => {
    expect(names(sortSessions(rows, 'in', 'desc'))).toEqual(['Alice', 'bob', 'carol'])
    expect(names(sortSessions(rows, 'in', 'asc'))).toEqual(['bob', 'carol', 'Alice'])
    expect(names(sortSessions(rows, 'voice', 'desc'))).toEqual(['carol', 'bob', 'Alice'])
    expect(names(sortSessions(rows, 'share', 'desc'))[0]).toBe('Alice')
    expect(names(sortSessions(rows, 'dropped', 'desc'))[0]).toBe('carol')
    expect(names(sortSessions(rows, 'camera', 'desc'))).toEqual(['carol', 'Alice', 'bob'])
    expect(defaultDir('camera')).toBe('desc')
    expect(names(rows)).toEqual(['bob', 'Alice', 'carol'])
  })

  it('puts an unknown RTT last in both directions', () => {
    expect(names(sortSessions(rows, 'rtt', 'asc'))).toEqual(['carol', 'bob', 'Alice'])
    expect(names(sortSessions(rows, 'rtt', 'desc'))).toEqual(['bob', 'carol', 'Alice'])
  })

  it('sorts by transport label and picks sensible first directions', () => {
    expect(names(sortSessions(rows, 'transport', 'asc'))).toEqual(['Alice', 'bob', 'carol'])
    expect(defaultDir('name')).toBe('asc')
    expect(defaultDir('in')).toBe('desc')
  })
})

const prob = (o: Partial<ServerProblem> & { id: string }): ServerProblem => ({
  severity: 'info',
  title: o.id,
  detail: '',
  advice: '',
  firstSeen: 0,
  lastSeen: 0,
  count: 1,
  active: true,
  ...o,
})

describe('problems', () => {
  const ps = [
    prob({ id: 'a', severity: 'warning', lastSeen: 5 }),
    prob({ id: 'b', severity: 'error', active: false, lastSeen: 9 }),
    prob({ id: 'c', severity: 'error', lastSeen: 3 }),
    prob({ id: 'd', severity: 'info', lastSeen: 8 }),
    prob({ id: 'e', severity: 'error', lastSeen: 4 }),
  ]

  it('orders active first, then by severity, then the most recent', () => {
    expect(sortProblems(ps).map((p) => p.id)).toEqual(['e', 'c', 'a', 'd', 'b'])
  })

  it('finds the worst active problem and counts the active ones', () => {
    expect(worstProblem(ps)?.id).toBe('e')
    expect(activeSummary(ps)).toEqual({ count: 4, worst: 'error' })
    expect(activeSummary([prob({ id: 'x', active: false, severity: 'error' })])).toEqual({ count: 0, worst: null })
    expect(worstProblem([])).toBeNull()
  })

  it('lists log lines newest first', () => {
    const log = [1, 3, 2].map((t) => ({ time: t, level: 'WARN', message: String(t), attrs: '' }))
    expect(newestFirst(log).map((l) => l.time)).toEqual([3, 2, 1])
  })

  it('calls data stale after a failed poll or 5 s without one', () => {
    expect(isStale(null, 10_000, true)).toBe(false)
    expect(isStale(1000, 2000, false)).toBe(false)
    expect(isStale(1000, 2000, true)).toBe(true)
    expect(isStale(1000, 7000, false)).toBe(true)
  })
})
