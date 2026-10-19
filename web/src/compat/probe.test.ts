import { describe, expect, it } from 'vitest'
import { probeCompat, type ProbeEnv } from './probe'

const codec = (ok: boolean) => ({ isConfigSupported: async () => ({ supported: ok }) })

function env(over: Partial<ProbeEnv> = {}): ProbeEnv {
  class WT {
    get datagrams() {
      return null
    }
  }
  return {
    isSecureContext: true,
    WebTransport: WT,
    AudioWorkletNode: function AudioWorkletNode() {},
    AudioEncoder: codec(true),
    AudioDecoder: codec(true),
    crypto: { subtle: {} },
    indexedDB: {},
    ...over,
  }
}

describe('compat probe', () => {
  it('passes a capable browser', async () => {
    expect(await probeCompat(env())).toEqual({ missing: [], listenOnly: false })
  })

  it('lists every missing hard requirement', async () => {
    const r = await probeCompat(
      env({ isSecureContext: false, WebTransport: undefined, AudioWorkletNode: undefined, crypto: {}, indexedDB: undefined, AudioDecoder: undefined }),
    )
    expect(r.missing).toEqual([
      'a secure context (HTTPS)',
      'WebTransport',
      'AudioWorklet',
      'Web Crypto',
      'IndexedDB',
      'an Opus decoder (WebCodecs AudioDecoder)',
    ])
    expect(r.listenOnly).toBe(false)
  })

  it('needs WebTransport datagrams', async () => {
    expect((await probeCompat(env({ WebTransport: class {} }))).missing).toEqual(['WebTransport datagrams'])
  })

  it('a missing or failing Opus encoder only means listen-only', async () => {
    expect(await probeCompat(env({ AudioEncoder: codec(false) }))).toEqual({ missing: [], listenOnly: true })
    const throwing = { isConfigSupported: async () => Promise.reject(new Error('no')) }
    expect(await probeCompat(env({ AudioEncoder: throwing }))).toEqual({ missing: [], listenOnly: true })
  })
})
