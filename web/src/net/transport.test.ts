import { describe, expect, it } from 'vitest'
import { encodeFrame } from './framing'
import type { ServerInfo } from './info'
import { closeInfoToError, openSession, STREAM_BLOB_GET, type VideoRecvStream } from './transport'

const INFO: ServerInfo = {
  name: 'n',
  version: 'v',
  protocol: 1,
  url: 'https://h.test:8443/neo/v1',
  certHashes: [new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)],
  passwordRequired: false,
  maxUsers: 0,
}

/** Bytes written to a WritableStream, chunk by chunk. */
function sink(opts: { hwm?: number } = {}) {
  const chunks: Uint8Array[] = []
  const ws = new WritableStream<Uint8Array>(
    { write: (c) => void chunks.push(c) },
    new CountQueuingStrategy({ highWaterMark: opts.hwm ?? 16 }),
  )
  return { chunks, ws }
}

class FakeWT {
  static last: FakeWT
  readonly url: string
  readonly options: WebTransportOptions | undefined
  readonly bidis: { chunks: Uint8Array[]; push: (b: Uint8Array) => void }[] = []
  readonly dgOut = sink({ hwm: 2 })
  private dgIn!: ReadableStreamDefaultController<Uint8Array>
  private uniIn!: ReadableStreamDefaultController<ReadableStream<Uint8Array>>
  readonly ready: Promise<void>
  private resolveReady!: () => void
  private rejectReady!: (e: unknown) => void
  readonly closed: Promise<WebTransportCloseInfo>
  private resolveClosed!: (i: WebTransportCloseInfo) => void
  readonly datagrams: unknown
  readonly incomingUnidirectionalStreams: ReadableStream<ReadableStream<Uint8Array>>
  closedWith: WebTransportCloseInfo | undefined

  constructor(url: string, options?: WebTransportOptions) {
    FakeWT.last = this
    this.url = url
    this.options = options
    this.ready = new Promise((res, rej) => {
      this.resolveReady = res
      this.rejectReady = rej
    })
    this.closed = new Promise((r) => (this.resolveClosed = r))
    const dgIn = new ReadableStream<Uint8Array>({ start: (c) => void (this.dgIn = c) })
    this.datagrams = { maxDatagramSize: 1200, readable: dgIn, writable: this.dgOut.ws }
    this.incomingUnidirectionalStreams = new ReadableStream({ start: (c) => void (this.uniIn = c) })
  }
  open() {
    this.resolveReady()
  }
  fail() {
    this.rejectReady(new Error('handshake failed'))
  }
  async createBidirectionalStream() {
    const out = sink()
    let ctl!: ReadableStreamDefaultController<Uint8Array>
    const readable = new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) })
    this.bidis.push({ chunks: out.chunks, push: (b) => ctl.enqueue(b) })
    return { readable, writable: out.ws }
  }
  /** Client-opened uni streams: what was written, and a way to reset each one. */
  readonly unisOut: { chunks: Uint8Array[]; reset: () => void }[] = []
  async createUnidirectionalStream() {
    const chunks: Uint8Array[] = []
    let ctl!: WritableStreamDefaultController
    const ws = new WritableStream<Uint8Array>(
      { start: (c) => void (ctl = c), write: (c) => void chunks.push(c) },
      new CountQueuingStrategy({ highWaterMark: 16 }),
    )
    this.unisOut.push({ chunks, reset: () => ctl.error(new Error('stream reset')) })
    return ws
  }
  /** An incoming uni stream the test feeds chunk by chunk. */
  uniOpen() {
    let ctl!: ReadableStreamDefaultController<Uint8Array>
    this.uniIn.enqueue(new ReadableStream({ start: (c) => void (ctl = c) }))
    return ctl
  }
  datagram(d: Uint8Array) {
    this.dgIn.enqueue(d)
  }
  uni(bytes: Uint8Array) {
    this.uniIn.enqueue(new ReadableStream({ start: (c) => (c.enqueue(bytes), c.close()) }))
  }
  close(info?: WebTransportCloseInfo) {
    this.closedWith = info
    this.resolveClosed(info ?? { closeCode: 0, reason: '' })
  }
  serverClose(code: number, reason: string) {
    this.resolveClosed({ closeCode: code, reason })
  }
}

const WT = FakeWT as unknown as typeof WebTransport
const flush = () => new Promise((r) => setTimeout(r, 5))

describe('openSession', () => {
  it('pins cert hashes, writes the control kind byte and handles datagrams', async () => {
    const p = openSession(INFO, { WebTransport: WT })
    const wt = FakeWT.last
    expect(wt.url).toBe(INFO.url)
    expect(wt.options?.serverCertificateHashes).toEqual(INFO.certHashes.map((value) => ({ algorithm: 'sha-256', value })))
    wt.open()
    const t = await p
    expect(t.authority).toBe('h.test:8443')
    expect(t.maxDatagramSize).toBe(1200)
    await flush()
    expect(wt.bidis[0]!.chunks[0]).toEqual(Uint8Array.of(0x00))

    // Control frames flow both ways.
    await t.control.write(encodeFrame(Uint8Array.of(5)))
    expect(wt.bidis[0]!.chunks[1]).toEqual(Uint8Array.of(1, 5))
    wt.bidis[0]!.push(encodeFrame(Uint8Array.of(6, 6)))
    expect(await t.control.reader.read()).toEqual(Uint8Array.of(6, 6))

    // Incoming datagrams and s->c fallback bodies reach the handler; other uni kinds are ignored.
    const got: number[][] = []
    t.onDatagram((d) => got.push([...d]))
    wt.datagram(Uint8Array.of(1, 2))
    wt.uni(Uint8Array.of(0x13, ...encodeFrame(Uint8Array.of(3)), ...encodeFrame(Uint8Array.of(4))))
    wt.uni(Uint8Array.of(0x42, ...encodeFrame(Uint8Array.of(9))))
    await flush()
    expect(got).toEqual([[1, 2], [3], [4]])

    // Oversize datagrams are refused.
    expect(t.sendDatagram(new Uint8Array(1201))).toBe(false)

    // Blob streams start with their kind byte.
    await t.openStream(STREAM_BLOB_GET)
    await flush()
    expect(wt.bidis[1]!.chunks[0]).toEqual(Uint8Array.of(0x01))

    // Fallback opens lazily: the first frame is dropped, later ones go out.
    expect(t.sendFallback(new Uint8Array(10))).toBe(false)
    await flush()
    expect(t.sendFallback(new Uint8Array(10))).toBe(true)
    expect(t.sendFallback(new Uint8Array(5000))).toBe(false)

    wt.serverClose(201, 'bye')
    expect(await t.closed).toMatchObject({ code: 'kicked', message: 'bye', retriable: false })
    expect(t.sendDatagram(new Uint8Array(1))).toBe(false)
  })

  it('opens no QUIC connection for an already aborted signal', async () => {
    const before = FakeWT.last
    const ctl = new AbortController()
    ctl.abort()
    await expect(openSession(INFO, { WebTransport: WT, signal: ctl.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(FakeWT.last).toBe(before)
  })

  it('an abort while connecting closes the session and rejects as an abort', async () => {
    const ctl = new AbortController()
    const p = openSession(INFO, { WebTransport: WT, signal: ctl.signal })
    const wt = FakeWT.last
    let closed = false
    void wt.closed.then(() => (closed = true))
    ctl.abort()
    await flush()
    expect(closed).toBe(true)
    wt.fail() // a real WebTransport's ready rejects once closed
    await expect(p).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('skips an oversize fallback body and keeps reading the stream', async () => {
    const p = openSession(INFO, { WebTransport: WT })
    const wt = FakeWT.last
    wt.open()
    const t = await p
    const got: number[][] = []
    t.onDatagram((d) => got.push([...d]))
    const big = new Uint8Array(5000).fill(7)
    // uvarint(5000) = 0x88 0x27
    const s = wt.uniOpen()
    s.enqueue(Uint8Array.of(0x13, 0x88, 0x27, ...big.subarray(0, 100)))
    s.enqueue(big.subarray(100))
    s.enqueue(encodeFrame(Uint8Array.of(8)))
    await flush()
    expect(got).toEqual([[8]])
  })

  it('reads a replacement server fallback stream after the first one fails', async () => {
    const p = openSession(INFO, { WebTransport: WT })
    const wt = FakeWT.last
    wt.open()
    const t = await p
    const got: number[][] = []
    t.onDatagram((d) => got.push([...d]))
    const s1 = wt.uniOpen()
    s1.enqueue(Uint8Array.of(0x13, ...encodeFrame(Uint8Array.of(1))))
    await flush()
    s1.error(new Error('reset by peer'))
    await flush()
    const s2 = wt.uniOpen()
    s2.enqueue(Uint8Array.of(0x13, ...encodeFrame(Uint8Array.of(2))))
    await flush()
    s2.enqueue(encodeFrame(Uint8Array.of(3)))
    await flush()
    expect(got).toEqual([[1], [2], [3]])
  })

  it('opens a replacement c->s fallback stream when the current one is reset', async () => {
    const p = openSession(INFO, { WebTransport: WT })
    const wt = FakeWT.last
    wt.open()
    const t = await p
    expect(t.sendFallback(Uint8Array.of(1))).toBe(false) // opens lazily
    await flush()
    expect(t.sendFallback(Uint8Array.of(2))).toBe(true)
    await flush()
    expect(wt.unisOut).toHaveLength(1)
    expect(wt.unisOut[0]!.chunks).toEqual([Uint8Array.of(0x03), Uint8Array.of(1, 2)])

    // The server resets it while idle (STOP_SENDING): the next sends reopen.
    wt.unisOut[0]!.reset()
    await flush()
    t.sendFallback(Uint8Array.of(3))
    await flush()
    expect(t.sendFallback(Uint8Array.of(4))).toBe(true)
    await flush()
    expect(wt.unisOut).toHaveLength(2)
    expect(wt.unisOut[1]!.chunks).toEqual([Uint8Array.of(0x03), Uint8Array.of(1, 4)])
  })

  it('accepts 0x14 video streams next to 0x13 and opens 0x04 streams header first', async () => {
    const p = openSession(INFO, { WebTransport: WT })
    const wt = FakeWT.last
    wt.open()
    const t = await p
    // No handler: the stream is cancelled, not leaked.
    const orphan = wt.uniOpen()
    orphan.enqueue(Uint8Array.of(0x14, 1))
    await flush()
    const got: VideoRecvStream[] = []
    t.onVideoStream((v) => got.push(v))
    const s = wt.uniOpen()
    s.enqueue(Uint8Array.of(0x14, 7, 8))
    await flush()
    expect(got).toHaveLength(1)
    expect(await got[0]!.reader.readByte()).toBe(7)
    expect(await got[0]!.reader.readByte()).toBe(8)

    const up = t.openVideoStream(Uint8Array.of(0x04, 0, 0, 0, 1, 0, 0, 0, 1), 1 << 20)
    expect(up.write(Uint8Array.of(9, 9))).toBe(true) // before the stream exists: waits in order
    await flush()
    expect(wt.unisOut.at(-1)!.chunks).toEqual([Uint8Array.of(0x04, 0, 0, 0, 1, 0, 0, 0, 1), Uint8Array.of(9, 9)])
    expect(up.desiredSize).toBe(1 << 20)
    // STOP_SENDING from the server: the stream reports failure.
    wt.unisOut.at(-1)!.reset()
    await flush()
    expect(up.desiredSize).toBeNull()
    expect(up.write(Uint8Array.of(1))).toBe(false)
  })

  it('drops datagrams when the writer has no room', async () => {
    const p = openSession({ ...INFO, certHashes: [] }, { WebTransport: WT })
    const wt = FakeWT.last
    expect(wt.options?.serverCertificateHashes).toBeUndefined()
    wt.open()
    const t = await p
    // The sink accepts synchronously, so block it: a writer whose queue is full reports desiredSize <= 0.
    let sent = 0
    for (let i = 0; i < 10; i++) if (t.sendDatagram(Uint8Array.of(i))) sent++
    expect(sent).toBeLessThan(10)
    expect(sent).toBeGreaterThan(0)
  })

  it('maps a failed handshake to unreachable and close() sends the code', async () => {
    const p = openSession(INFO, { WebTransport: WT })
    FakeWT.last.fail()
    await expect(p).rejects.toMatchObject({ error: { code: 'unreachable', field: 'address' } })

    const p2 = openSession(INFO, { WebTransport: WT })
    const wt = FakeWT.last
    wt.open()
    const t = await p2
    t.close(0, 'bye')
    expect(wt.closedWith).toEqual({ closeCode: 0, reason: 'bye' })
  })

  it('reports unsupported without WebTransport', async () => {
    const g = globalThis as { WebTransport?: unknown }
    const saved = g.WebTransport
    delete g.WebTransport
    try {
      await expect(openSession(INFO)).rejects.toMatchObject({ error: { code: 'unsupported' } })
    } finally {
      if (saved) g.WebTransport = saved
    }
  })

  it('maps close info', () => {
    expect(closeInfoToError(undefined)).toMatchObject({ code: 'closed', retriable: true })
    expect(closeInfoToError({ closeCode: 103 })).toMatchObject({ code: 'wrong-password', field: 'password' })
    expect(closeInfoToError({ closeCode: 204 })).toMatchObject({ code: 'session-replaced', retriable: false })
    expect(closeInfoToError({ closeCode: 3 })).toMatchObject({ code: 'protocol-error' })
  })
})
