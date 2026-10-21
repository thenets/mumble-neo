import { describe, expect, it } from 'vitest'
import { probeCompat, probeShare, type ProbeEnv } from './probe'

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
    WebSocket: function WebSocket() {},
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
      env({ isSecureContext: false, WebTransport: undefined, WebSocket: undefined, AudioWorkletNode: undefined, crypto: {}, indexedDB: undefined, AudioDecoder: undefined }),
    )
    expect(r.missing).toEqual([
      'a secure context (HTTPS)',
      'WebTransport or WebSocket',
      'AudioWorklet',
      'Web Crypto',
      'IndexedDB',
      'an Opus decoder (WebCodecs AudioDecoder)',
    ])
    expect(r.listenOnly).toBe(false)
  })

  it('without WebTransport (or its datagrams) the relay will do', async () => {
    expect(await probeCompat(env({ WebTransport: undefined }))).toEqual({ missing: [], listenOnly: false })
    expect(await probeCompat(env({ WebTransport: class {} }))).toEqual({ missing: [], listenOnly: false })
  })

  it('needs WebTransport datagrams or WebSocket', async () => {
    expect((await probeCompat(env({ WebTransport: class {}, WebSocket: undefined }))).missing).toEqual(['WebTransport datagrams or WebSocket'])
    expect((await probeCompat(env({ WebSocket: undefined }))).missing).toEqual([])
  })

  it('a missing or failing Opus encoder only means listen-only', async () => {
    expect(await probeCompat(env({ AudioEncoder: codec(false) }))).toEqual({ missing: [], listenOnly: true })
    const throwing = { isConfigSupported: async () => Promise.reject(new Error('no')) }
    expect(await probeCompat(env({ AudioEncoder: throwing }))).toEqual({ missing: [], listenOnly: true })
  })
})

describe('probeShare', () => {
  const full = { VideoEncoder: codec(true), VideoDecoder: codec(true), displayCapture: true, frameSource: true, offscreenCanvas: true }

  it('encode and decode when VP9 works both ways', async () => {
    expect(await probeShare(full)).toEqual({ encode: true, decode: true })
  })

  it('no encoder or no capture: view-only', async () => {
    expect(await probeShare({ ...full, VideoEncoder: codec(false) })).toMatchObject({ encode: false, decode: true, reason: expect.stringContaining('encode') })
    expect(await probeShare({ ...full, VideoEncoder: undefined })).toMatchObject({ encode: false, decode: true })
    expect(await probeShare({ ...full, displayCapture: false })).toMatchObject({ encode: false, decode: true, reason: expect.stringContaining('capture') })
    expect(await probeShare({ ...full, frameSource: false })).toMatchObject({ encode: false, decode: true })
  })

  it('no decoder: cannot watch', async () => {
    expect(await probeShare({ ...full, VideoDecoder: codec(false) })).toMatchObject({ decode: false, reason: expect.stringContaining('decode') })
    expect(await probeShare({ ...full, offscreenCanvas: false })).toMatchObject({ decode: false })
  })

  it('answers quickly even when a probe hangs', async () => {
    const hang = { isConfigSupported: () => new Promise<{ supported?: boolean }>(() => undefined) }
    const t0 = Date.now()
    expect(await probeShare({ ...full, VideoEncoder: hang }, 20)).toMatchObject({ encode: false, decode: true })
    expect(Date.now() - t0).toBeLessThan(500)
  })
})
