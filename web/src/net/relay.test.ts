import { afterEach, describe, expect, it, vi } from 'vitest'
import { encodeFrame } from './framing'
import type { ServerInfo } from './info'
import {
  RELAY_CHUNK,
  RELAY_DATAGRAM_DROP,
  RELAY_MAX_MESSAGE,
  RELAY_MAX_UNREAD,
  RELAY_STREAM_BUFFERED,
  RelayFrameError,
  decodeRelayFrame,
  encodeRelayFrame,
  openRelay,
  type OpenRelayOptions,
  type RelayFrame,
  type WebSocketCtor,
  type WebSocketLike,
} from './relay'
import { STREAM_BLOB_GET, VIDEO_RESET_ENDED, VIDEO_RESET_SUPERSEDED, streamErrorCode, type Transport, type VideoRecvStream } from './transport'

const INFO: ServerInfo = {
  name: 'n',
  version: 'v',
  protocol: 1,
  url: 'https://192.168.1.10:8443/neo/v1',
  certHashes: [],
  passwordRequired: false,
  maxUsers: 0,
  relayUrl: 'wss://relay.test/neo/v1/ws',
}

/** A WebSocket the test drives: it records what the client sent and plays the server. */
class FakeWS implements WebSocketLike {
  static last: FakeWS
  binaryType: BinaryType = 'blob'
  bufferedAmount = 0
  readonly sentRaw: Uint8Array[] = []
  closedWith: number | undefined | null = null
  onopen: ((ev: Event) => unknown) | null = null
  onmessage: ((ev: MessageEvent) => unknown) | null = null
  onclose: ((ev: CloseEvent) => unknown) | null = null
  onerror: ((ev: Event) => unknown) | null = null

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    FakeWS.last = this
  }
  send(d: Uint8Array): void {
    this.sentRaw.push(d.slice())
  }
  close(code?: number): void {
    if (this.closedWith === null) this.closedWith = code
  }
  /** Every frame the client sent, decoded. */
  get sent(): RelayFrame[] {
    return this.sentRaw.map((b) => decodeRelayFrame(b))
  }
  /** Frames sent since the last call. */
  private seen = 0
  take(): RelayFrame[] {
    const out = this.sent.slice(this.seen)
    this.seen = this.sentRaw.length
    return out
  }
  open() {
    this.onopen?.({} as Event)
  }
  fail() {
    this.onerror?.({} as Event)
    this.onclose?.({} as CloseEvent)
  }
  /** The server sends one message. */
  recv(f: RelayFrame | Uint8Array | string) {
    let data: unknown
    if (typeof f === 'string') data = f
    else {
      const b = f instanceof Uint8Array ? f : encodeRelayFrame(f)
      data = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)
    }
    this.onmessage?.({ data } as MessageEvent)
  }
  /** The TCP connection drops (no CLOSE). */
  drop() {
    this.onclose?.({} as CloseEvent)
  }
}

const WS = FakeWS as unknown as WebSocketCtor
const flush = () => new Promise((r) => setTimeout(r, 5))
const bytes = (f: RelayFrame) => [...encodeRelayFrame(f)]

async function connect(opts: OpenRelayOptions = {}, info: ServerInfo = INFO): Promise<{ t: Transport; ws: FakeWS }> {
  const p = openRelay(info, { WebSocket: WS, ...opts })
  const ws = FakeWS.last
  ws.open()
  const t = await p
  await flush()
  return { t, ws }
}

const open: Transport[] = []
afterEach(() => {
  for (const t of open.splice(0)) t.close()
  vi.useRealTimers()
})
async function session(opts: OpenRelayOptions = {}, info?: ServerInfo) {
  const s = await connect(opts, info)
  open.push(s.t)
  return s
}

describe('relay framing', () => {
  it('round-trips every frame type', () => {
    const token = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8)
    const frames: RelayFrame[] = [
      { t: 'datagram', data: Uint8Array.of(9, 8, 7) },
      { t: 'datagram', data: new Uint8Array(0) },
      { t: 'open', id: 0, uni: false },
      { t: 'open', id: 301, uni: true },
      { t: 'data', id: 2 ** 40, data: Uint8Array.of(1) },
      { t: 'data', id: 4, data: new Uint8Array(65536).fill(3) },
      { t: 'fin', id: 127 },
      { t: 'reset', id: 128, code: 0x13 },
      { t: 'stop', id: 3, code: 2 ** 32 - 1 },
      { t: 'close', code: 205, reason: 'The server is restarting.' },
      { t: 'close', code: 0, reason: '' },
      { t: 'ping', token },
      { t: 'pong', token },
    ]
    for (const f of frames) expect(decodeRelayFrame(encodeRelayFrame(f))).toEqual(f)
  })

  it('encodes ids and codes as uvarints after the type byte', () => {
    expect(bytes({ t: 'open', id: 2, uni: true })).toEqual([0x01, 2, 1])
    expect(bytes({ t: 'data', id: 300, data: Uint8Array.of(0xaa) })).toEqual([0x02, 0xac, 0x02, 0xaa])
    expect(bytes({ t: 'reset', id: 6, code: 0x11 })).toEqual([0x04, 6, 0x11])
    expect(bytes({ t: 'close', code: 104, reason: 'x' })).toEqual([0x06, 104, 0x78])
    expect(bytes({ t: 'ping', token: Uint8Array.of(0, 0, 0, 0, 0, 0, 1, 2) })).toEqual([0x07, 0, 0, 0, 0, 0, 0, 1, 2])
  })

  it('cuts a long close reason to 1024 bytes on a character boundary', () => {
    const f = decodeRelayFrame(encodeRelayFrame({ t: 'close', code: 1, reason: 'é'.repeat(600) }))
    expect(f).toEqual({ t: 'close', code: 1, reason: 'é'.repeat(512) })
    const g = decodeRelayFrame(encodeRelayFrame({ t: 'close', code: 1, reason: 'a' + 'é'.repeat(600) }))
    expect(g.t === 'close' && new TextEncoder().encode(g.reason).length).toBe(1023)
  })

  it.each<[string, number[] | Uint8Array]>([
    ['empty', []],
    ['unknown type', [0x09]],
    ['OPEN without direction', [0x01, 0]],
    ['OPEN with direction 2', [0x01, 0, 2]],
    ['OPEN with trailing bytes', [0x01, 0, 0, 0]],
    ['truncated varint', [0x02, 0x80]],
    ['DATA without bytes', [0x02, 0]],
    ['DATA over 65536', new Uint8Array([0x02, 0, ...new Uint8Array(65537)])],
    ['FIN with trailing bytes', [0x03, 0, 1]],
    ['RESET without code', [0x04, 0]],
    ['STOP with trailing bytes', [0x05, 0, 0, 0]],
    ['CLOSE without code', [0x06]],
    ['CLOSE reason over 1024', new Uint8Array([0x06, 0, ...new Uint8Array(1025).fill(0x61)])],
    ['short PING', [0x07, 1, 2]],
    ['long PONG', [0x08, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
    ['message over 70000', new Uint8Array(RELAY_MAX_MESSAGE + 1)],
  ])('rejects %s', (_, b) => {
    expect(() => decodeRelayFrame(Uint8Array.from(b))).toThrow(RelayFrameError)
  })
})

describe('openRelay', () => {
  it('offers neo.v1, opens control as stream 0 and signs the wss host', async () => {
    const { t, ws } = await session()
    expect(ws.url).toBe('wss://relay.test/neo/v1/ws')
    expect(ws.protocols).toBe('neo.v1')
    expect(ws.binaryType).toBe('arraybuffer')
    expect(t.path).toBe('relay')
    // The relay's host, not the QUIC address from webtransport.url.
    expect(t.authority).toBe('relay.test')
    expect(t.maxDatagramSize).toBe(1200)
    expect(ws.take()).toEqual([
      { t: 'open', id: 0, uni: false },
      { t: 'data', id: 0, data: Uint8Array.of(0x00) },
    ])
  })

  it('keeps a non-default port in the authority', async () => {
    const { t } = await session({}, { ...INFO, relayUrl: 'wss://h.test:8443/neo/v1/ws' })
    expect(t.authority).toBe('h.test:8443')
  })

  it('fails as unreachable when the WebSocket does not open', async () => {
    const p = openRelay(INFO, { WebSocket: WS })
    FakeWS.last.fail()
    await expect(p).rejects.toMatchObject({ error: { code: 'unreachable', retriable: true, field: 'address' } })
    expect(FakeWS.last.closedWith).not.toBeNull()
  })

  it('gives up after the timeout and when aborted', async () => {
    vi.useFakeTimers()
    const p = openRelay(INFO, { WebSocket: WS, timeoutMs: 1000 })
    const check = expect(p).rejects.toMatchObject({ error: { code: 'unreachable' } })
    await vi.advanceTimersByTimeAsync(1001)
    await check
    vi.useRealTimers()

    const ctl = new AbortController()
    const p2 = openRelay(INFO, { WebSocket: WS, signal: ctl.signal })
    ctl.abort()
    await expect(p2).rejects.toMatchObject({ error: { code: 'unreachable' } })
  })

  it('needs a relay URL', async () => {
    const { relayUrl: _, ...noRelay } = INFO
    await expect(openRelay(noRelay, { WebSocket: WS })).rejects.toMatchObject({ error: { code: 'unreachable' } })
  })
})

describe('relay session', () => {
  it('carries control frames both ways', async () => {
    const { t, ws } = await session()
    ws.take()
    await t.control.write(encodeFrame(Uint8Array.of(5)))
    expect(ws.take()).toEqual([{ t: 'data', id: 0, data: Uint8Array.of(1, 5) }])
    // Chunks arrive in any split; the frame reader reassembles them.
    ws.recv({ t: 'data', id: 0, data: Uint8Array.of(2, 6) })
    ws.recv({ t: 'data', id: 0, data: Uint8Array.of(6) })
    expect(await t.control.reader.read()).toEqual(Uint8Array.of(6, 6))
    await t.control.finish()
    expect(ws.take()).toEqual([{ t: 'fin', id: 0 }])
    ws.recv({ t: 'fin', id: 0 })
    expect(await t.control.reader.read()).toBeNull()
  })

  it('numbers client streams 0, 2, 4, … and writes each kind byte', async () => {
    const { t, ws } = await session()
    ws.take()
    const blob = await t.openStream(STREAM_BLOB_GET)
    expect(t.sendFallback(Uint8Array.of(1))).toBe(false) // opens lazily
    await flush()
    expect(t.sendFallback(Uint8Array.of(2))).toBe(true)
    t.openVideoStream(Uint8Array.of(0x04, 1), 1 << 20)
    await flush()
    expect(ws.take()).toEqual([
      { t: 'open', id: 2, uni: false },
      { t: 'data', id: 2, data: Uint8Array.of(0x01) },
      { t: 'open', id: 4, uni: true },
      { t: 'data', id: 4, data: Uint8Array.of(0x03) },
      { t: 'data', id: 4, data: Uint8Array.of(1, 2) },
      { t: 'open', id: 6, uni: true },
      { t: 'data', id: 6, data: Uint8Array.of(0x04, 1) },
    ])
    ws.recv({ t: 'data', id: 2, data: Uint8Array.of(1, 9) })
    expect(await blob.reader.read()).toEqual(Uint8Array.of(9))
  })

  it('delivers datagrams and s->c fallback bodies to the handler', async () => {
    const { t, ws } = await session()
    const got: number[][] = []
    t.onDatagram((d) => got.push([...d]))
    ws.recv({ t: 'datagram', data: Uint8Array.of(1, 2) })
    ws.recv({ t: 'open', id: 1, uni: true })
    ws.recv({ t: 'data', id: 1, data: Uint8Array.of(0x13, ...encodeFrame(Uint8Array.of(3)), ...encodeFrame(Uint8Array.of(4))) })
    ws.recv({ t: 'open', id: 3, uni: true })
    ws.recv({ t: 'data', id: 3, data: Uint8Array.of(0x42) })
    await flush()
    expect(got).toEqual([[1, 2], [3], [4]])
    // The unknown kind was cancelled: STOP.
    expect(ws.take().filter((f) => f.t === 'stop')).toEqual([{ t: 'stop', id: 3, code: 0 }])
  })

  it('sends datagrams, but drops them (never queues) when the socket is backed up', async () => {
    const { t, ws } = await session()
    ws.take()
    expect(t.sendDatagram(Uint8Array.of(7))).toBe(true)
    expect(t.sendDatagram(new Uint8Array(1201))).toBe(false)
    ws.bufferedAmount = RELAY_DATAGRAM_DROP + 1
    expect(t.sendDatagram(Uint8Array.of(8))).toBe(false)
    ws.bufferedAmount = RELAY_DATAGRAM_DROP
    expect(t.sendDatagram(Uint8Array.of(9))).toBe(true)
    expect(ws.take()).toEqual([
      { t: 'datagram', data: Uint8Array.of(7) },
      { t: 'datagram', data: Uint8Array.of(9) },
    ])
  })

  it('answers PING with PONG carrying the same token', async () => {
    const { ws } = await session()
    ws.take()
    const token = Uint8Array.of(0xff, 1, 2, 3, 4, 5, 6, 0)
    ws.recv({ t: 'ping', token })
    ws.recv({ t: 'pong', token }) // a stray PONG is fine
    expect(ws.take()).toEqual([{ t: 'pong', token }])
  })

  it('RESET from the server fails the reader with its code; reset() sends RESET', async () => {
    const { t, ws } = await session()
    const got: VideoRecvStream[] = []
    t.onVideoStream((v) => got.push(v))
    ws.recv({ t: 'open', id: 1, uni: true })
    ws.recv({ t: 'data', id: 1, data: Uint8Array.of(0x14, 7) })
    await flush()
    expect(got).toHaveLength(1)
    expect(await got[0]!.reader.readByte()).toBe(7)
    ws.recv({ t: 'reset', id: 1, code: VIDEO_RESET_SUPERSEDED })
    const e = await got[0]!.reader.readByte().then(
      () => null,
      (err: unknown) => err,
    )
    expect(streamErrorCode(e)).toBe(VIDEO_RESET_SUPERSEDED)

    ws.take()
    const up = t.openVideoStream(Uint8Array.of(0x04), 1 << 20)
    await flush()
    up.reset(VIDEO_RESET_ENDED)
    await flush()
    expect(ws.take()).toEqual([
      { t: 'open', id: 2, uni: true },
      { t: 'data', id: 2, data: Uint8Array.of(0x04) },
      { t: 'reset', id: 2, code: VIDEO_RESET_ENDED },
    ])
  })

  it('STOP from the server fails the writer; cancel() sends STOP', async () => {
    const { t, ws } = await session()
    const up = t.openVideoStream(Uint8Array.of(0x04), 1 << 20)
    await flush()
    expect(up.desiredSize).toBe(1 << 20)
    ws.recv({ t: 'stop', id: 2, code: VIDEO_RESET_SUPERSEDED })
    await flush()
    expect(up.desiredSize).toBeNull()
    expect(up.write(Uint8Array.of(1))).toBe(false)

    const got: VideoRecvStream[] = []
    t.onVideoStream((v) => got.push(v))
    ws.recv({ t: 'open', id: 1, uni: true })
    ws.recv({ t: 'data', id: 1, data: Uint8Array.of(0x14) })
    await flush()
    ws.take()
    got[0]!.cancel(VIDEO_RESET_ENDED)
    await flush()
    expect(ws.take()).toEqual([{ t: 'stop', id: 1, code: VIDEO_RESET_ENDED }])
    // Data the server had in flight is ignored, not a protocol error.
    ws.recv({ t: 'data', id: 1, data: Uint8Array.of(1) })
    ws.recv({ t: 'reset', id: 1, code: VIDEO_RESET_ENDED })
    expect(ws.closedWith).toBeNull()
  })

  it('maps CLOSE through errorFromClose and closes the socket with 1000', async () => {
    const { t, ws } = await session()
    ws.recv({ t: 'close', code: 205, reason: '' })
    expect(await t.closed).toEqual({ code: 'closed', message: 'The server is restarting.', retriable: true })
    expect(ws.closedWith).toBe(1000)
    expect(t.sendDatagram(Uint8Array.of(1))).toBe(false)

    const b = await session()
    b.ws.recv({ t: 'close', code: 104, reason: 'Taken.' })
    expect(await b.t.closed).toMatchObject({ code: 'name-taken', message: 'Taken.', retriable: false, field: 'name' })
    const c = await session()
    c.ws.recv({ t: 'close', code: 201, reason: 'bye' })
    expect(await c.t.closed).toMatchObject({ code: 'kicked', message: 'bye', retriable: false })
  })

  it('a socket that ends without CLOSE is a lost (retriable) connection', async () => {
    const { t, ws } = await session()
    const reader = t.control.reader.read().catch(() => 'failed')
    ws.drop()
    expect(await t.closed).toEqual({ code: 'closed', message: 'The connection was lost.', retriable: true })
    expect(await reader).toBe('failed')
  })

  it('close() sends CLOSE with the code and reason, then closes the socket', async () => {
    const { t, ws } = await session()
    ws.take()
    t.close(200, 'leaving')
    expect(ws.take()).toEqual([{ t: 'close', code: 200, reason: 'leaving' }])
    expect(ws.closedWith).toBe(1000)
    expect(await t.closed).toMatchObject({ code: 'closed', message: 'leaving' })
    t.close()
    expect(ws.take()).toEqual([])
  })

  it.each<[string, (ws: FakeWS) => void]>([
    ['a text message', (ws) => ws.recv('hello')],
    ['an unknown frame type', (ws) => ws.recv(Uint8Array.of(0x42, 1, 2))],
    ['an oversize message', (ws) => ws.recv(new Uint8Array(RELAY_MAX_MESSAGE + 1))],
    ['a server stream with an even id', (ws) => ws.recv({ t: 'open', id: 2, uni: true })],
    ['a server bidi stream', (ws) => ws.recv({ t: 'open', id: 1, uni: false })],
    [
      'a reused server stream id',
      (ws) => {
        ws.recv({ t: 'open', id: 3, uni: true })
        ws.recv({ t: 'open', id: 1, uni: true })
      },
    ],
    ['DATA on a stream never opened', (ws) => ws.recv({ t: 'data', id: 9, data: Uint8Array.of(1) })],
    ['DATA on a client stream id not yet used', (ws) => ws.recv({ t: 'data', id: 40, data: Uint8Array.of(1) })],
    ['FIN twice', (ws) => (ws.recv({ t: 'fin', id: 0 }), ws.recv({ t: 'fin', id: 0 }))],
    ['STOP on a server uni stream', (ws) => (ws.recv({ t: 'open', id: 1, uni: true }), ws.recv({ t: 'stop', id: 1, code: 0 }))],
  ])('closes with protocol-error on %s', async (_, act) => {
    const { t, ws } = await session()
    ws.take()
    act(ws)
    const sent = ws.take()
    expect(sent.at(-1)).toMatchObject({ t: 'close', code: 1 })
    expect(ws.closedWith).toBe(1000)
    expect(await t.closed).toMatchObject({ code: 'protocol-error', retriable: true })
  })

  it('DATA from the server on a client uni stream is a protocol error', async () => {
    const { t, ws } = await session()
    t.sendFallback(Uint8Array.of(1)) // opens uni stream 2
    await flush()
    ws.recv({ t: 'data', id: 2, data: Uint8Array.of(1) })
    expect(await t.closed).toMatchObject({ code: 'protocol-error' })
  })

  it('more than 1 MiB unread on one stream closes the session', async () => {
    const { t, ws } = await session()
    const chunk = new Uint8Array(65536)
    for (let i = 0; i < RELAY_MAX_UNREAD / chunk.length; i++) ws.recv({ t: 'data', id: 0, data: chunk })
    expect(ws.closedWith).toBeNull() // exactly 1 MiB is still fine
    ws.recv({ t: 'data', id: 0, data: Uint8Array.of(1) })
    expect(ws.sent.at(-1)).toMatchObject({ t: 'close', code: 1 })
    expect(await t.closed).toMatchObject({ code: 'protocol-error' })
  })

  it('cuts stream data into 16 KiB chunks, round-robin, and waits while the socket is full', async () => {
    const { t, ws } = await session()
    const a = await t.openStream(STREAM_BLOB_GET)
    const b = await t.openStream(STREAM_BLOB_GET)
    await flush()
    ws.take()
    ws.bufferedAmount = RELAY_STREAM_BUFFERED // full: nothing goes yet
    const wa = a.write(new Uint8Array(RELAY_CHUNK * 2 + 1).fill(0xa))
    const wb = b.write(new Uint8Array(RELAY_CHUNK).fill(0xb))
    await flush()
    expect(ws.take()).toEqual([])
    // Datagrams and control frames do not wait behind stream data.
    expect(t.sendDatagram(Uint8Array.of(1))).toBe(true)
    expect(ws.take()).toEqual([{ t: 'datagram', data: Uint8Array.of(1) }])
    ws.bufferedAmount = 0
    await Promise.all([wa, wb])
    const sent = ws.take()
    expect(sent.map((f) => (f.t === 'data' ? [f.id, f.data.length] : f.t))).toEqual([
      [2, RELAY_CHUNK],
      [4, RELAY_CHUNK],
      [2, RELAY_CHUNK],
      [2, 1],
    ])
  })

  it('times out a server that sends nothing for 30 s', async () => {
    vi.useFakeTimers()
    let now = 0
    const p = openRelay(INFO, { WebSocket: WS, mux: { now: () => now } })
    const ws = FakeWS.last
    ws.open()
    const t = await p
    now = 25_000
    ws.recv({ t: 'ping', token: new Uint8Array(8) })
    now = 50_000
    await vi.advanceTimersByTimeAsync(5000)
    expect(ws.closedWith).toBeNull()
    now = 56_000
    await vi.advanceTimersByTimeAsync(5000)
    expect(await t.closed).toMatchObject({ code: 'closed', retriable: true })
    expect(ws.closedWith).toBe(1000)
  })
})
