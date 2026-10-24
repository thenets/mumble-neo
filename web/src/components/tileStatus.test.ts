import { describe, expect, it } from 'vitest'
import type { EngineStats } from '../contracts/engine'
import { pathLabel, tileStatus, toggleDeaf, toggleMute } from './UserTile'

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

  it('the relay tooltip gives the real reason QUIC was not used, when known', () => {
    const reason = 'Cannot open https://127.0.0.1:8443/neo/v1: WebTransportError: Opening handshake failed.'
    const s = tileStatus(connected, stats({ transport: 'relay', fallbackReason: reason }), false)
    expect(s.detail).toContain(`QUIC was not used: ${reason}`)
    expect(s.detail).not.toMatch(/UDP did not reach the server/)
  })

  it('labels', () => {
    expect(pathLabel('quic')).toBe('QUIC')
    expect(pathLabel('relay')).toBe('Relay (TCP)')
  })
})

describe('mute and deafen toggle independently', () => {
  it('toggleDeaf never touches selfMute', () => {
    expect(toggleDeaf({ selfDeaf: false })).toEqual({ selfDeaf: true })
    expect(toggleDeaf({ selfDeaf: true })).toEqual({ selfDeaf: false })
  })
  it('toggleMute never touches selfDeaf, even while deafened', () => {
    expect(toggleMute({ selfMute: false })).toEqual({ selfMute: true })
    expect(toggleMute({ selfMute: true })).toEqual({ selfMute: false })
    expect(toggleMute({ selfMute: false, selfDeaf: true } as { selfMute: boolean })).toEqual({ selfMute: true })
  })
})
