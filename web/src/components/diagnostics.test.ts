import { describe, expect, it } from 'vitest'
import type { EngineStats } from '../contracts/engine'
import { diagnosticsLine } from './diagnostics'

const stats = (over: Partial<EngineStats> = {}): EngineStats => ({
  transport: 'quic',
  connected: true,
  rttMs: 8,
  voiceRttMs: 12,
  datagramsSent: 863,
  datagramsRecv: 0,
  framesEncoded: 817,
  gateOpen: false,
  inputDb: -60,
  speakers: {},
  ...over,
})

describe('the diagnostics bar names the path the session really rides', () => {
  it('QUIC reads "quic"', () => {
    expect(diagnosticsLine(stats())).toMatch(/^quic · connected · sent 863 · received 0/)
  })

  it('a relay session never says "webtransport"', () => {
    const line = diagnosticsLine(stats({ transport: 'relay' }))
    expect(line).not.toMatch(/webtransport/i)
    expect(line).toMatch(/^relay \(TCP\) · connected · sent 863/)
  })

  it('says why the session fell back to the relay', () => {
    const reason = 'Cannot open https://127.0.0.1:8443/neo/v1: WebTransportError: Opening handshake failed.'
    const line = diagnosticsLine(stats({ transport: 'relay', fallbackReason: reason }))
    expect(line).toContain(`why not QUIC: ${reason}`)
  })

  it('keeps the stream fallback marker', () => {
    expect(diagnosticsLine(stats({ fallbackStream: true }))).toMatch(/^quic \(stream fallback\) · connected/)
  })
})
