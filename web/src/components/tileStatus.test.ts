import { describe, expect, it, vi } from 'vitest'
import type { EngineStats } from '../contracts/engine'
import { pathLabel, photoMenuEntries, selfLine, statusTitle, tileStatus, toggleDeaf, toggleMute } from './UserTile'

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

  it('the relay says so, keeps "connected" first and is not a warning', () => {
    const s = tileStatus(connected, stats({ transport: 'relay' }), false)
    // Narrow screens drop the part before the first " · ": "relay · 18 ms" stays.
    expect(s.label).toBe('connected · relay · 18 ms')
    expect(s.tone).toBe('ok')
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

describe('the line under your name', () => {
  it('names your role and channel while connected', () => {
    expect(selfLine(connected, false, 'Admin', 'Lobby')).toBe('Admin · Lobby')
    expect(selfLine(connected, false, 'Moderator', 'Squad A')).toBe('Moderator · Squad A')
    expect(selfLine(connected, false, null, 'Lobby')).toBe('Lobby')
    expect(selfLine(connected, true, null, 'Lobby')).toBe('Listen only · Lobby')
    expect(selfLine(connected, true, 'Admin', 'Lobby')).toBe('Listen only · Admin · Lobby')
  })

  it('leaves the connection state to tileStatus otherwise', () => {
    expect(selfLine({ phase: 'reconnecting', attempt: 2, lastError: { code: 'x', message: 'gone' } } as never, false, 'Admin', 'Lobby')).toBeNull()
    expect(selfLine({ phase: 'idle' } as never, false, null, 'Lobby')).toBeNull()
  })

  it('its tooltip carries the connection state and detail', () => {
    expect(statusTitle(tileStatus(connected, stats(), false))).toMatch(/^Connected · 18 ms\. QUIC: sent 1/)
    expect(statusTitle({ label: 'not connected', detail: '', tone: 'bad' })).toBe('Not connected')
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

describe('the voice bar photo menu', () => {
  const labels = (hasPhoto: boolean) => photoMenuEntries(hasPhoto, () => {}, () => {}).map((e) => (e.kind === 'separator' ? '-' : e.label))

  it('offers Remove photo only while you have one', () => {
    expect(labels(false)).toEqual(['Change profile photo…'])
    expect(labels(true)).toEqual(['Change profile photo…', 'Remove photo'])
  })

  it('wires change and remove to their actions', () => {
    const change = vi.fn()
    const remove = vi.fn()
    for (const e of photoMenuEntries(true, change, remove)) if (e.kind === undefined || e.kind === 'item') e.onSelect()
    expect(change).toHaveBeenCalledOnce()
    expect(remove).toHaveBeenCalledOnce()
  })
})
