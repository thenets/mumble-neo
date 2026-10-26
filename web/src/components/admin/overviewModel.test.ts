import { describe, expect, it } from 'vitest'
import { certificateText, formatUptime, load, pingMs, sessionTransportText, transportText, whoCanJoin } from './overviewModel'

describe('overview wording', () => {
  it('formats uptime like the mock', () => {
    expect(formatUptime(40)).toBe('40 s')
    expect(formatUptime(12 * 60 + 5)).toBe('12 min')
    expect(formatUptime(2 * 3600 + 5 * 60)).toBe('2 h 5 min')
    expect(formatUptime(3 * 3600)).toBe('3 h')
    expect(formatUptime(3 * 86_400 + 4 * 3600 + 59)).toBe('3 d 4 h')
    expect(formatUptime(-5)).toBe('0 s')
  })

  it('says who can join', () => {
    expect(whoCanJoin(false, false)).toBe('Anyone with the address')
    expect(whoCanJoin(true, undefined)).toBe('Registered users only')
    expect(whoCanJoin(false, true)).toBe('Anyone with the address, with the server password')
  })

  it('describes the transports offered and yours', () => {
    expect(transportText({ relayUrl: 'wss://x/neo/v1/ws' }, 'quic')).toBe('WebTransport (QUIC), WebSocket fallback; you are on QUIC')
    expect(transportText({}, 'relay')).toBe('WebTransport (QUIC); you are on the WebSocket relay')
    expect(transportText(null, undefined)).toBe('—')
  })

  it('describes the certificate, with its expiry only when known', () => {
    const date = (ms: number) => new Date(ms).toISOString().slice(0, 10)
    expect(certificateText({ certHashes: [], certNotAfter: Date.UTC(2027, 0, 12) }, date)).toBe('CA-signed · valid until 2027-01-12')
    expect(certificateText({ certHashes: [new Uint8Array(32)] }, date)).toBe('Self-signed, pinned by hash')
  })

  it('takes the ping from the server’s QUIC measurement, else the client’s report', () => {
    expect(pingMs({ fromServer: { dgramRecv: 0, dgramLost: 0, quicRttUs: 18_400 } })).toBe(18)
    expect(pingMs({ fromClient: { dgramRecv: 0, dgramLost: 0, dgramLate: 0, dgramReordered: 0, rttMs: 41.2, rttVarMs: 0 } })).toBe(41)
    expect(pingMs({})).toBeUndefined()
    expect(pingMs(undefined)).toBeUndefined()
  })

  it('shows the load against max users', () => {
    expect(load(12, 50)).toEqual({ label: '12 of 50 places in use', fraction: 0.24 })
    expect(load(3, 0)).toEqual({ label: '3 online, no limit', fraction: null })
    expect(load(60, 50).fraction).toBe(1)
  })

  it('names each session\'s transport', () => {
    expect(['quic', 'relay', 'classic', undefined].map((t) => sessionTransportText(t as never))).toEqual(['WebTransport', 'WebSocket', 'Classic (TCP/UDP)', '—'])
  })
})
