import { describe, expect, it } from 'vitest'
import { NetError, decodeBase64, fetchInfo, infoUrl, parseInfo, type FetchLike } from './info'

const HASH = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))

function good(): Record<string, unknown> {
  return {
    name: 'mumble-neo',
    version: 'v0.9.0',
    protocol: 1,
    webtransport: { url: 'https://192.168.1.10:8443/neo/v1', certHashes: [HASH, HASH], certNotAfter: '2026-11-01T12:00:00Z' },
    passwordRequired: true,
    maxUsers: 100,
  }
}

function errOf(f: () => unknown): NetError {
  try {
    f()
  } catch (e) {
    if (e instanceof NetError) return e
    throw e
  }
  throw new Error('did not throw')
}

describe('info', () => {
  it('builds the info URL', () => {
    expect(infoUrl('h:8443')).toBe('https://h:8443/api/v1/info')
    expect(infoUrl('http://localhost:5173/')).toBe('http://localhost:5173/api/v1/info')
  })

  it('parses a valid body', () => {
    const i = parseInfo(good())
    expect(i.url).toBe('https://192.168.1.10:8443/neo/v1')
    expect(i.certHashes).toHaveLength(2)
    expect(i.certHashes[0]).toEqual(new Uint8Array(32).fill(7))
    expect(i.certNotAfter).toBe(Date.parse('2026-11-01T12:00:00Z'))
    expect(i.passwordRequired).toBe(true)
    expect(i.maxUsers).toBe(100)
  })

  it('accepts an empty certHashes (CA certificate)', () => {
    const b = good()
    b.webtransport = { url: 'https://x.example/neo/v1', certHashes: [] }
    expect(parseInfo(b).certHashes).toEqual([])
  })

  it('accepts a recognized backend and leaves older or unrecognized values unknown', () => {
    expect(parseInfo({ ...good(), backend: 'go' }).backend).toBe('go')
    expect(parseInfo({ ...good(), backend: 'rust' }).backend).toBe('rust')
    expect(parseInfo(good()).backend).toBeUndefined()
    expect(parseInfo({ ...good(), backend: 'unknown' }).backend).toBeUndefined()
  })

  it('rejects another protocol version', () => {
    const b = good()
    b.protocol = 2
    expect(errOf(() => parseInfo(b)).error).toMatchObject({ code: 'protocol-mismatch', field: 'address', retriable: false })
  })

  it.each([
    ['not an object', () => []],
    ['missing name', () => ({ ...good(), name: 3 })],
    ['missing webtransport', () => ({ ...good(), webtransport: undefined })],
    ['http url', () => ({ ...good(), webtransport: { url: 'http://x/neo/v1', certHashes: [] } })],
    ['bad url', () => ({ ...good(), webtransport: { url: 'not a url', certHashes: [] } })],
    ['bad base64', () => ({ ...good(), webtransport: { url: 'https://x/neo/v1', certHashes: ['@@@@'] } })],
    ['short hash', () => ({ ...good(), webtransport: { url: 'https://x/neo/v1', certHashes: [btoa('abc')] } })],
    ['hashes not array', () => ({ ...good(), webtransport: { url: 'https://x/neo/v1', certHashes: HASH } })],
    ['bad date', () => ({ ...good(), webtransport: { url: 'https://x/neo/v1', certHashes: [], certNotAfter: 'soon' } })],
    ['bad passwordRequired', () => ({ ...good(), passwordRequired: 'yes' })],
    ['bad maxUsers', () => ({ ...good(), maxUsers: -1 })],
  ])('rejects %s', (_, body) => {
    expect(errOf(() => parseInfo(body())).error).toMatchObject({ code: 'protocol-error', field: 'address' })
  })

  it('carries the server\'s ui build id, ignoring anything but a non-empty string', () => {
    expect(parseInfo({ ...good(), ui: 'abc123' }).ui).toBe('abc123')
    expect(parseInfo(good()).ui).toBeUndefined()
    expect(parseInfo({ ...good(), ui: '' }).ui).toBeUndefined()
    expect(parseInfo({ ...good(), ui: 42 }).ui).toBeUndefined()
  })

  it('has no relay when the server advertises none (older servers)', () => {
    expect(parseInfo(good()).relayUrl).toBeUndefined()
  })

  it('resolves relay.url against the info URL and swaps https for wss', () => {
    const base = 'https://voice.example.com/api/v1/info'
    const b = { ...good(), relay: { url: '/neo/v1/ws' } }
    // The page's TCP origin, not the QUIC address in webtransport.url.
    expect(parseInfo(b, base).relayUrl).toBe('wss://voice.example.com/neo/v1/ws')
    expect(parseInfo(b, 'https://192.168.1.10:8443/api/v1/info').relayUrl).toBe('wss://192.168.1.10:8443/neo/v1/ws')
    expect(parseInfo({ ...b, relay: { url: 'ws' } }, 'https://h:1/x/api/v1/info').relayUrl).toBe('wss://h:1/x/api/v1/ws')
    expect(parseInfo({ ...b, relay: { url: 'https://other.test/r' } }, base).relayUrl).toBe('wss://other.test/r')
    expect(parseInfo({ ...b, relay: { url: 'wss://other.test/r' } }, base).relayUrl).toBe('wss://other.test/r')
  })

  it('takes only a TLS relay: ws: and http: are ignored', () => {
    const b = { ...good(), relay: { url: '/neo/v1/ws' } }
    // A page served over plain http (the Vite dev server) gets no relay.
    expect(parseInfo(b, 'http://localhost:5173/api/v1/info').relayUrl).toBeUndefined()
    expect(parseInfo({ ...b, relay: { url: 'ws://h.test/neo/v1/ws' } }, 'https://h:1/api/v1/info').relayUrl).toBeUndefined()
    expect(parseInfo({ ...b, relay: { url: 'http://h.test/neo/v1/ws' } }, 'https://h:1/api/v1/info').relayUrl).toBeUndefined()
  })

  it.each([
    ['not an object', 'ws'],
    ['no url', {}],
    ['url not a string', { url: 3 }],
    ['empty url', { url: '' }],
    ['another scheme', { url: 'ftp://x/neo/v1/ws' }],
  ])('ignores an unusable relay (%s) instead of failing', (_, relay) => {
    expect(parseInfo({ ...good(), relay }, 'https://h:1/api/v1/info').relayUrl).toBeUndefined()
  })

  it('fetchInfo resolves the relay against the address it fetched', async () => {
    const f: FetchLike = async () => ({ ok: true, status: 200, json: async () => ({ ...good(), relay: { url: '/neo/v1/ws' } }) })
    expect((await fetchInfo('voice.example.com', { fetch: f })).relayUrl).toBe('wss://voice.example.com/neo/v1/ws')
  })

  it('decodes strict base64 only', () => {
    expect(decodeBase64('AAEC')).toEqual(Uint8Array.of(0, 1, 2))
    expect(decodeBase64('AAE')).toBeNull()
    expect(decodeBase64('A-EC')).toBeNull()
  })

  it('fetches with no-store and maps failures to unreachable', async () => {
    let seen: { url: string; cache?: RequestCache | undefined } | undefined
    const ok: FetchLike = async (url, init) => {
      seen = { url, cache: init?.cache }
      return { ok: true, status: 200, json: async () => good() }
    }
    expect((await fetchInfo('h:1', { fetch: ok })).name).toBe('mumble-neo')
    expect(seen).toEqual({ url: 'https://h:1/api/v1/info', cache: 'no-store' })

    const down: FetchLike = async () => {
      throw new TypeError('fetch failed')
    }
    await expect(fetchInfo('h:1', { fetch: down })).rejects.toMatchObject({ error: { code: 'unreachable', field: 'address' } })

    const e500: FetchLike = async () => ({ ok: false, status: 500, json: async () => ({}) })
    await expect(fetchInfo('h:1', { fetch: e500 })).rejects.toMatchObject({ error: { code: 'unreachable' } })

    const html: FetchLike = async () => ({ ok: true, status: 200, json: async () => JSON.parse('<html>') })
    await expect(fetchInfo('h:1', { fetch: html })).rejects.toMatchObject({ error: { code: 'protocol-error' } })
  })

  it('times out', async () => {
    const hang: FetchLike = (_, init) =>
      new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
    await expect(fetchInfo('h:1', { fetch: hang, timeoutMs: 10 })).rejects.toMatchObject({
      error: { code: 'unreachable', message: expect.stringContaining('timed out') },
    })
  })
})
