// The main-thread engine proxy against a fake worker endpoint.
import { describe, expect, it, vi } from 'vitest'
import { RpcEngine, safeBlobType } from './client'
import type { Endpoint, FromWorker, ToWorker } from './rpc'

class FakeEndpoint implements Endpoint {
  readonly sent: ToWorker[] = []
  private readonly listeners: ((ev: MessageEvent) => void)[] = []
  postMessage(m: unknown): void {
    this.sent.push(m as ToWorker)
  }
  addEventListener(_t: 'message', f: (ev: MessageEvent) => void): void {
    this.listeners.push(f)
  }
  deliver(m: FromWorker): void {
    for (const f of this.listeners) f({ data: m } as MessageEvent)
  }
}

function setup() {
  const ep = new FakeEndpoint()
  const engine = new RpcEngine(ep, () => undefined)
  return { ep, engine }
}

describe('microphone', () => {
  function withMic() {
    const s = setup()
    const track = { stopped: false, stop() {
      this.stopped = true
    } }
    const graph = { stopped: 0, setPriorityTalking() {}, resume: async () => undefined, stopCapture() {
      this.stopped++
    } }
    const internals = s.engine as unknown as { mic: unknown; graph: unknown }
    internals.mic = { getTracks: () => [track] }
    internals.graph = graph
    return { ...s, track, graph, internals }
  }

  it('closes the microphone when the session ends without a disconnect() call', () => {
    const { ep, track, graph, internals } = withMic()
    ep.deliver({ t: 'event', k: 'status', e: { phase: 'connected', session: 1 } })
    ep.deliver({ t: 'event', k: 'status', e: { phase: 'reconnecting', attempt: 1, retryAt: 0, lastError: { code: 'unreachable', message: '', retriable: true } } })
    expect(track.stopped).toBe(false) // a reconnect keeps it
    ep.deliver({ t: 'event', k: 'status', e: { phase: 'idle', error: { code: 'kicked', message: 'bye', retriable: false } } })
    expect(track.stopped).toBe(true)
    expect(graph.stopped).toBe(1)
    expect(internals.mic).toBeNull()
  })

  it('ignores the old session idle after a quick disconnect and connect', () => {
    const { ep, engine, track, internals } = withMic()
    vi.stubGlobal('WebTransport', class {})
    vi.stubGlobal('location', { host: 'h:1' })
    try {
      engine.connect({ name: 'me' }) // the mic is already open: kept
      ep.deliver({ t: 'event', k: 'status', e: { phase: 'idle' } }) // from the earlier disconnect
      expect(track.stopped).toBe(false)
      ep.deliver({ t: 'event', k: 'status', e: { phase: 'connecting', attempt: 1 } })
      ep.deliver({ t: 'event', k: 'status', e: { phase: 'idle', error: { code: 'unreachable', message: '', retriable: true } } })
      expect(track.stopped).toBe(true)
      expect(internals.mic).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('switching the input device', () => {
  it('reopens on the device chosen last when a switch arrives while the previous one is still opening', async () => {
    const opens: { deviceId: unknown; resolve: () => void; stopped: boolean }[] = []
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: (c: { audio: MediaTrackConstraints }) =>
          new Promise((resolve) => {
            const o = { deviceId: c.audio.deviceId, stopped: false, resolve: () => resolve(stream) }
            const stream = { getTracks: () => [{ stop: () => (o.stopped = true) }], getAudioTracks: () => [] }
            opens.push(o)
          }),
      },
    })
    try {
      const { engine } = setup()
      const captured: unknown[] = []
      const internals = engine as unknown as { mic: unknown; graph: unknown }
      internals.graph = { startCapture: async (s: unknown) => (captured.push(s), {}), stopCapture() {} }
      internals.mic = { getTracks: () => [] } // the microphone is open on the default device
      const devices = (inputDeviceId: string) => ({ inputDeviceId, outputDeviceId: '', autoGain: true })
      engine.setDevices(devices('a')) // reopens on a
      engine.setDevices(devices('b')) // while a is still opening
      expect(opens.map((o) => o.deviceId)).toEqual([{ exact: 'a' }, { exact: 'b' }])
      for (const o of opens) o.resolve()
      await vi.waitFor(() => expect(captured.length).toBe(1))
      expect(opens[0]?.stopped).toBe(true) // the stale open is released
      expect(opens[1]?.stopped).toBe(false)
      expect(internals.mic).toBe(captured[0])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('fetchBlob', () => {
  it('keeps only image types a browser renders safely', () => {
    expect(safeBlobType('image/png')).toBe('image/png')
    expect(safeBlobType('IMAGE/JPEG')).toBe('image/jpeg')
    expect(safeBlobType('image/webp')).toBe('image/webp')
    expect(safeBlobType('image/gif')).toBe('image/gif')
    for (const hostile of [
      'text/html',
      'image/svg+xml',
      'application/xhtml+xml',
      'text/xml',
      'application/javascript',
      'image/png; charset=utf-8, text/html',
      'image/png\ntext/html',
      '',
      'text/plain',
    ]) {
      expect(safeBlobType(hostile)).toBe('application/octet-stream')
    }
  })

  it('never builds a Blob with a server-chosen active type', async () => {
    const { ep, engine } = setup()
    const p = engine.fetchBlob(new Uint8Array([1, 2, 3]))
    const req = ep.sent.find((m) => m.t === 'fetchBlob') as Extract<ToWorker, { t: 'fetchBlob' }>
    ep.deliver({ t: 'reply', id: req.id, ok: true, value: { bytes: new TextEncoder().encode('<script>alert(1)</script>'), mime: 'text/html' } })
    const b = await p
    expect(b.type).toBe('application/octet-stream')
  })

  it('keeps an image type', async () => {
    const { ep, engine } = setup()
    const p = engine.fetchBlob(new Uint8Array([1]))
    const req = ep.sent.find((m) => m.t === 'fetchBlob') as Extract<ToWorker, { t: 'fetchBlob' }>
    ep.deliver({ t: 'reply', id: req.id, ok: true, value: { bytes: new Uint8Array([0x89]), mime: 'image/png' } })
    expect((await p).type).toBe('image/png')
  })
})
