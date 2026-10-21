import { describe, expect, it } from 'vitest'
import type { EngineStats } from '../contracts/engine'
import { pathLabel, tileStatus } from './UserTile'

const stats = (over: Partial<EngineStats> = {}): EngineStats => ({
  transport: 'quic',
  connected: true,
  rttMs: 18,
  datagramsSent: 1,
  datagramsRecv: 2,
  framesEncoded: 3,
  gateOpen: false,
  inputDb: -60,
  speakers: {},
  ...over,
})

const connected = { phase: 'connected', session: 1 } as const

describe('the connection line names the path', () => {
  it('QUIC reads as before', () => {
    const s = tileStatus(connected, stats(), false)
    expect(s).toMatchObject({ label: 'connected · 18 ms', tone: 'ok' })
    expect(s.detail).toMatch(/^QUIC: sent 1/)
  })

  it('the relay says so, keeps "connected" first and is a quality warning', () => {
    const s = tileStatus(connected, stats({ transport: 'relay' }), false)
    // Narrow screens drop the part before the first " · ": "relay · 18 ms" stays.
    expect(s.label).toBe('connected · relay · 18 ms')
    expect(s.tone).toBe('warn')
    expect(s.detail).toMatch(/^Relay \(TCP\)/)
    expect(tileStatus(connected, stats({ transport: 'relay', rttMs: undefined }), false).label).toBe('connected · relay')
  })

  it('labels', () => {
    expect(pathLabel('quic')).toBe('QUIC')
    expect(pathLabel('relay')).toBe('Relay (TCP)')
  })
})
