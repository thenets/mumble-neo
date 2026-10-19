// The main-thread engine proxy against a fake worker endpoint.
import { describe, expect, it } from 'vitest'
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
