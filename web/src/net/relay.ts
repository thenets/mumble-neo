// The WebSocket relay (docs/protocol.md, "Relay (WebSocket fallback)"): the
// same session as WebTransport, carried over one WebSocket on the page's TCP
// origin when QUIC/UDP cannot reach the server (a TCP-only proxy, a firewall
// dropping UDP, a browser without WebTransport).
//
// Every binary message is one frame, type:u8 || body:
//
//   0x00 DATAGRAM  bytes                0x05 STOP   id code
//   0x01 OPEN      id uni:u8            0x06 CLOSE  code reason(utf8 ≤ 1024)
//   0x02 DATA      id bytes(1..65536)   0x07 PING   token:u64-be
//   0x03 FIN       id                   0x08 PONG   token:u64-be
//   0x04 RESET     id code
//
// Integers are uvarints (varint.ts, like the rest of the wire). Client stream
// ids are even, the server's odd, each strictly increasing; the server opens
// only uni streams.
//
// RelayMux is shaped like a WebTransport (WebTransportLike), so the session
// on top is WebTransportSession unchanged: kind bytes, framing, fallback and
// video streams all behave exactly as on QUIC. Only datagram sending differs:
// a datagram is dropped, never queued, once the socket has more than 64 KiB
// unsent, so voice cannot pile up latency behind TCP.
//
// Sending: control-plane frames and datagrams go to the socket at once;
// stream data goes round-robin in 16 KiB chunks and only while the socket has
// less than 32 KiB unsent (polled, WebSocket has no drain event), which keeps
// a blob or a screen share GOP from starving voice and control.
//
// No DOM: runs in the engine Worker.

import type { ClientError } from '../contracts/errors'
import { NetError, type ServerInfo } from './info'
import {
  LOST,
  STREAM_CONTROL,
  WebTransportSession,
  authorityOfUrl,
  closeInfoToError,
  startStream,
  streamError,
  streamErrorCode,
  type ByteStream,
  type Transport,
  type WebTransportLike,
} from './transport'
import { decodeUvarint, uvarintSize, writeUvarint } from './varint'

export const RELAY_SUBPROTOCOL = 'neo.v1'
/** Largest WebSocket message either side sends or accepts. */
export const RELAY_MAX_MESSAGE = 70_000
/** maxDatagramSize on the relay (the same voice sizing as QUIC). */
export const RELAY_MAX_DATAGRAM = 1200
/** Largest DATA body. */
export const RELAY_MAX_DATA = 65_536
/** DATA chunk the sender cuts stream bytes into. */
export const RELAY_CHUNK = 16 * 1024
/** Unread bytes buffered per receive stream before the session is closed. */
export const RELAY_MAX_UNREAD = 1024 * 1024
/** Datagrams are dropped while the socket holds more than this unsent. */
export const RELAY_DATAGRAM_DROP = 64 * 1024
/** Stream data is handed to the socket only below this (headroom for datagrams). */
export const RELAY_STREAM_BUFFERED = 32 * 1024
/** No frame at all from the server for this long ends the session. */
export const RELAY_IDLE_MS = 30_000
const MAX_REASON = 1024
const PUMP_MS = 2
/** wire.CloseProtocolError */
const CLOSE_PROTOCOL_ERROR = 1

export const F_DATAGRAM = 0x00
export const F_OPEN = 0x01
export const F_DATA = 0x02
export const F_FIN = 0x03
export const F_RESET = 0x04
export const F_STOP = 0x05
export const F_CLOSE = 0x06
export const F_PING = 0x07
export const F_PONG = 0x08

export type RelayFrame =
  | { t: 'datagram'; data: Uint8Array }
  | { t: 'open'; id: number; uni: boolean }
  | { t: 'data'; id: number; data: Uint8Array }
  | { t: 'fin'; id: number }
  | { t: 'reset'; id: number; code: number }
  | { t: 'stop'; id: number; code: number }
  | { t: 'close'; code: number; reason: string }
  | { t: 'ping'; token: Uint8Array }
  | { t: 'pong'; token: Uint8Array }

/** A frame the peer sent that breaks the relay framing (the session closes with protocol-error). */
export class RelayFrameError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RelayFrameError'
  }
}

const utf8 = new TextEncoder()
const utf8Decoder = new TextDecoder()

/** reason as UTF-8, cut at a character boundary to fit MAX_REASON bytes. */
function reasonBytes(reason: string): Uint8Array {
  let b = utf8.encode(reason)
  if (b.length <= MAX_REASON) return b
  let end = MAX_REASON
  while (end > 0 && (b[end]! & 0xc0) === 0x80) end--
  b = b.subarray(0, end)
  return b
}

function frameOf(type: number, ints: number[], tail?: Uint8Array): Uint8Array<ArrayBuffer> {
  let n = 1 + (tail?.length ?? 0)
  for (const v of ints) n += uvarintSize(v)
  const out = new Uint8Array(n)
  out[0] = type
  let off = 1
  for (const v of ints) off = writeUvarint(out, off, v)
  if (tail) out.set(tail, off)
  return out
}

/** One frame as one WebSocket message. */
export function encodeRelayFrame(f: RelayFrame): Uint8Array<ArrayBuffer> {
  switch (f.t) {
    case 'datagram':
      return frameOf(F_DATAGRAM, [], f.data)
    case 'open':
      return frameOf(F_OPEN, [f.id], Uint8Array.of(f.uni ? 1 : 0))
    case 'data':
      return frameOf(F_DATA, [f.id], f.data)
    case 'fin':
      return frameOf(F_FIN, [f.id])
    case 'reset':
      return frameOf(F_RESET, [f.id, f.code])
    case 'stop':
      return frameOf(F_STOP, [f.id, f.code])
    case 'close':
      return frameOf(F_CLOSE, [f.code], reasonBytes(f.reason))
    case 'ping':
    case 'pong':
      if (f.token.length !== 8) throw new RangeError('a ping token is 8 bytes')
      return frameOf(f.t === 'ping' ? F_PING : F_PONG, [], f.token)
  }
}

/** Parse one WebSocket message. Throws RelayFrameError when it is not exactly one valid frame. */
export function decodeRelayFrame(b: Uint8Array): RelayFrame {
  if (b.length === 0) throw new RelayFrameError('empty message')
  if (b.length > RELAY_MAX_MESSAGE) throw new RelayFrameError(`message of ${b.length} bytes`)
  const type = b[0]!
  let off = 1
  const int = (what: string): number => {
    const r = decodeUvarint(b, off, 53)
    if (r.size <= 0) throw new RelayFrameError(`bad ${what}`)
    off += r.size
    return r.value
  }
  const end = (what: string) => {
    if (off !== b.length) throw new RelayFrameError(`trailing bytes after ${what}`)
  }
  switch (type) {
    case F_DATAGRAM:
      return { t: 'datagram', data: b.slice(1) }
    case F_OPEN: {
      const id = int('stream id')
      if (off >= b.length) throw new RelayFrameError('OPEN without a direction')
      const uni = b[off++]!
      if (uni > 1) throw new RelayFrameError('OPEN with a bad direction')
      end('OPEN')
      return { t: 'open', id, uni: uni === 1 }
    }
    case F_DATA: {
      const id = int('stream id')
      const n = b.length - off
      if (n < 1 || n > RELAY_MAX_DATA) throw new RelayFrameError(`DATA of ${n} bytes`)
      return { t: 'data', id, data: b.slice(off) }
    }
    case F_FIN: {
      const id = int('stream id')
      end('FIN')
      return { t: 'fin', id }
    }
    case F_RESET:
    case F_STOP: {
      const id = int('stream id')
      const code = int('error code')
      end(type === F_RESET ? 'RESET' : 'STOP')
      return { t: type === F_RESET ? 'reset' : 'stop', id, code }
    }
    case F_CLOSE: {
      const code = int('close code')
      if (b.length - off > MAX_REASON) throw new RelayFrameError('CLOSE reason too long')
      return { t: 'close', code, reason: utf8Decoder.decode(b.subarray(off)) }
    }
    case F_PING:
    case F_PONG:
      if (b.length !== 9) throw new RelayFrameError(`${type === F_PING ? 'PING' : 'PONG'} of ${b.length} bytes`)
      return { t: type === F_PING ? 'ping' : 'pong', token: b.slice(1) }
    default:
      throw new RelayFrameError(`unknown frame type 0x${type.toString(16).padStart(2, '0')}`)
  }
}

/** The part of a WebSocket the mux uses (tests pass a fake). */
export interface WebSocketLike {
  binaryType: BinaryType
  readonly bufferedAmount: number
  onopen: ((ev: Event) => unknown) | null
  onmessage: ((ev: MessageEvent) => unknown) | null
  onclose: ((ev: CloseEvent) => unknown) | null
  onerror: ((ev: Event) => unknown) | null
  send(data: Uint8Array<ArrayBuffer>): void
  close(code?: number, reason?: string): void
}

export type WebSocketCtor = new (url: string, protocols?: string | string[]) => WebSocketLike

type CloseInfo = { closeCode?: number; reason?: string } | undefined

type Side = 'none' | 'open' | 'done'

interface SendItem {
  bytes: Uint8Array
  off: number
  resolve: () => void
  reject: (e: unknown) => void
}

interface MuxStream {
  readonly id: number
  send: Side
  /** recv 'stopped': we sent STOP; data still in flight from the server is ignored. */
  recv: Side | 'stopped'
  sendCtl: WritableStreamDefaultController | null
  recvCtl: ReadableStreamDefaultController<Uint8Array> | null
  /** The chunk being sent (WritableStream hands the sink one at a time). */
  item: SendItem | null
}

function closedError(): Error {
  return new Error('The relay session is closed.')
}

/** The stream multiplexer over one open WebSocket, shaped like a WebTransport. */
export class RelayMux implements WebTransportLike {
  readonly datagrams: { readonly maxDatagramSize: number; readonly readable: ReadableStream<Uint8Array> }
  readonly incomingUnidirectionalStreams: ReadableStream<ReadableStream<Uint8Array>>
  /** Resolves with the close code and reason, or undefined when the socket ended without CLOSE. */
  readonly closed: Promise<CloseInfo>
  private readonly ws: WebSocketLike
  private readonly streams = new Map<number, MuxStream>()
  private nextId = 0
  private lastRemoteId = -1
  /** Streams with a chunk waiting, in round-robin order. */
  private sendable: MuxStream[] = []
  private pumpTimer: ReturnType<typeof setTimeout> | null = null
  private idleTimer: ReturnType<typeof setInterval> | null = null
  private lastRecv: number
  private ended = false
  private resolveClosed!: (i: CloseInfo) => void
  private dgCtl!: ReadableStreamDefaultController<Uint8Array>
  private uniCtl!: ReadableStreamDefaultController<ReadableStream<Uint8Array>>
  private readonly now: () => number

  constructor(ws: WebSocketLike, opts: { now?: () => number; idleMs?: number } = {}) {
    this.ws = ws
    this.now = opts.now ?? (() => Date.now())
    this.lastRecv = this.now()
    this.closed = new Promise((r) => (this.resolveClosed = r))
    this.datagrams = {
      maxDatagramSize: RELAY_MAX_DATAGRAM,
      readable: new ReadableStream<Uint8Array>(
        { start: (c) => void (this.dgCtl = c) },
        new CountQueuingStrategy({ highWaterMark: 64 }),
      ),
    }
    this.incomingUnidirectionalStreams = new ReadableStream({ start: (c) => void (this.uniCtl = c) })
    ws.binaryType = 'arraybuffer'
    ws.onmessage = (ev) => this.onMessage(ev.data)
    ws.onclose = () => this.end(undefined)
    ws.onerror = () => undefined // onclose follows
    const idleMs = opts.idleMs ?? RELAY_IDLE_MS
    this.idleTimer = setInterval(() => {
      if (this.now() - this.lastRecv > idleMs) this.end(undefined)
    }, Math.min(5000, idleMs))
  }

  // ─── WebTransportLike ───────────────────────────────────────────────────

  async createBidirectionalStream(): Promise<{ readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }> {
    const st = this.openLocal(false)
    return { readable: this.readable(st), writable: this.writable(st) }
  }

  async createUnidirectionalStream(): Promise<WritableStream<Uint8Array>> {
    return this.writable(this.openLocal(true))
  }

  /** Close the session: CLOSE, then the WebSocket with 1000. */
  close(info?: { closeCode?: number; reason?: string }): void {
    if (this.ended) return
    const closeCode = info?.closeCode ?? 0
    const reason = info?.reason ?? ''
    this.sendFrame({ t: 'close', code: closeCode, reason })
    this.end({ closeCode, reason })
  }

  /** Send a datagram unless the socket is backed up (lossy by contract). */
  sendDatagram(d: Uint8Array): boolean {
    if (this.ended || d.length > RELAY_MAX_DATAGRAM) return false
    if (this.ws.bufferedAmount > RELAY_DATAGRAM_DROP) return false
    return this.sendFrame({ t: 'datagram', data: d })
  }

  // ─── streams ────────────────────────────────────────────────────────────

  private openLocal(uni: boolean): MuxStream {
    if (this.ended) throw closedError()
    const id = this.nextId
    this.nextId += 2
    const st: MuxStream = { id, send: 'open', recv: uni ? 'none' : 'open', sendCtl: null, recvCtl: null, item: null }
    this.streams.set(id, st)
    this.sendFrame({ t: 'open', id, uni })
    return st
  }

  private writable(st: MuxStream): WritableStream<Uint8Array> {
    return new WritableStream<Uint8Array>({
      start: (c) => {
        st.sendCtl = c
        // abort() waits for the write in flight; drop it now instead.
        c.signal?.addEventListener('abort', () => this.resetSend(st, streamErrorCode(c.signal.reason) ?? 0))
      },
      write: (chunk) => this.queueData(st, chunk),
      close: () => {
        if (st.send !== 'open') return
        this.sendFrame({ t: 'fin', id: st.id })
        st.send = 'done'
        st.sendCtl = null
        this.forgetIfDone(st)
      },
      abort: (reason) => this.resetSend(st, streamErrorCode(reason) ?? 0),
    })
  }

  private readable(st: MuxStream): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>(
      {
        start: (c) => void (st.recvCtl = c),
        cancel: (reason) => {
          if (st.recv !== 'open') return
          st.recv = 'stopped'
          st.recvCtl = null
          this.sendFrame({ t: 'stop', id: st.id, code: streamErrorCode(reason) ?? 0 })
          this.forgetIfDone(st)
        },
      },
      // desiredSize goes negative once more than RELAY_MAX_UNREAD sits unread.
      new ByteLengthQueuingStrategy({ highWaterMark: RELAY_MAX_UNREAD }),
    )
  }

  private queueData(st: MuxStream, chunk: Uint8Array): Promise<void> {
    if (this.ended || st.send !== 'open') return Promise.reject(closedError())
    if (chunk.length === 0) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      st.item = { bytes: chunk, off: 0, resolve, reject }
      this.sendable.push(st)
      this.pump()
    })
  }

  /** RESET our write side (idempotent). */
  private resetSend(st: MuxStream, code: number): void {
    if (st.send !== 'open') return
    st.send = 'done'
    st.sendCtl = null
    const it = st.item
    st.item = null
    this.sendFrame({ t: 'reset', id: st.id, code })
    // Let a pending abort() finish: the in-flight write settles now.
    it?.resolve()
    this.forgetIfDone(st)
  }

  private forgetIfDone(st: MuxStream): void {
    if (st.send !== 'open' && st.recv !== 'open') this.streams.delete(st.id)
  }

  /** Hand queued stream data to the socket, round-robin, while it has room. */
  private pump(): void {
    if (this.pumpTimer !== null || this.ended) return
    while (this.sendable.length > 0) {
      if (this.ws.bufferedAmount >= RELAY_STREAM_BUFFERED) {
        this.pumpTimer = setTimeout(() => {
          this.pumpTimer = null
          this.pump()
        }, PUMP_MS)
        return
      }
      const st = this.sendable.shift()!
      const it = st.item
      if (!it || st.send !== 'open') continue
      const n = Math.min(RELAY_CHUNK, it.bytes.length - it.off)
      this.sendFrame({ t: 'data', id: st.id, data: it.bytes.subarray(it.off, it.off + n) })
      it.off += n
      if (it.off < it.bytes.length) this.sendable.push(st)
      else {
        st.item = null
        it.resolve()
      }
    }
  }

  // ─── receiving ──────────────────────────────────────────────────────────

  private onMessage(data: unknown): void {
    if (this.ended) return
    this.lastRecv = this.now()
    if (!(data instanceof ArrayBuffer)) {
      this.protocolError(typeof data === 'string' ? 'a text message' : 'an unexpected message type')
      return
    }
    let f: RelayFrame
    try {
      f = decodeRelayFrame(new Uint8Array(data))
    } catch (e) {
      this.protocolError(e instanceof Error ? e.message : String(e))
      return
    }
    try {
      this.handle(f)
    } catch (e) {
      if (e instanceof RelayFrameError) this.protocolError(e.message)
      else throw e
    }
  }

  private handle(f: RelayFrame): void {
    switch (f.t) {
      case 'datagram':
        if ((this.dgCtl.desiredSize ?? 0) > 0) this.dgCtl.enqueue(f.data)
        return
      case 'ping':
        this.sendFrame({ t: 'pong', token: f.token })
        return
      case 'pong':
        return
      case 'close':
        this.end({ closeCode: f.code, reason: f.reason })
        return
      case 'open': {
        if (f.id % 2 !== 1 || f.id <= this.lastRemoteId) throw new RelayFrameError(`OPEN of stream ${f.id} out of order`)
        if (!f.uni) throw new RelayFrameError('the server opened a bidi stream')
        this.lastRemoteId = f.id
        const st: MuxStream = { id: f.id, send: 'none', recv: 'open', sendCtl: null, recvCtl: null, item: null }
        this.streams.set(f.id, st)
        this.uniCtl.enqueue(this.readable(st))
        return
      }
    }
    const st = this.stream(f.id)
    if (!st) return // a stream both sides are done with: late frames are harmless
    switch (f.t) {
      case 'data': {
        if (st.recv === 'stopped') return
        if (st.recv !== 'open') throw new RelayFrameError(`DATA on stream ${f.id}, which is not open for reading`)
        const c = st.recvCtl!
        c.enqueue(f.data)
        if ((c.desiredSize ?? 0) < 0) throw new RelayFrameError(`more than ${RELAY_MAX_UNREAD} unread bytes on stream ${f.id}`)
        return
      }
      case 'fin':
      case 'reset': {
        if (st.recv === 'stopped' || (st.recv === 'done' && f.t === 'reset')) return
        if (st.recv !== 'open') throw new RelayFrameError(`${f.t.toUpperCase()} on stream ${f.id}, which is not open for reading`)
        const c = st.recvCtl!
        st.recv = 'done'
        st.recvCtl = null
        if (f.t === 'fin') c.close()
        else c.error(streamError(f.code))
        this.forgetIfDone(st)
        return
      }
      case 'stop': {
        if (st.send === 'none') throw new RelayFrameError(`STOP on stream ${f.id}, which we do not write`)
        if (st.send === 'done') return
        st.send = 'done'
        const c = st.sendCtl
        const it = st.item
        st.sendCtl = null
        st.item = null
        const err = streamError(f.code)
        c?.error(err)
        it?.reject(err)
        this.forgetIfDone(st)
        return
      }
    }
  }

  /** The live stream for id; undefined for a finished one; throws for an id never opened. */
  private stream(id: number): MuxStream | undefined {
    const st = this.streams.get(id)
    if (st) return st
    const opened = id % 2 === 0 ? id < this.nextId : id <= this.lastRemoteId
    if (!opened) throw new RelayFrameError(`frame for stream ${id}, which was never opened`)
    return undefined
  }

  // ─── the socket ─────────────────────────────────────────────────────────

  private sendFrame(f: RelayFrame): boolean {
    if (this.ended) return false
    try {
      this.ws.send(encodeRelayFrame(f))
      return true
    } catch {
      return false
    }
  }

  private protocolError(why: string): void {
    const reason = `Protocol error on the relay: ${why}.`
    this.sendFrame({ t: 'close', code: CLOSE_PROTOCOL_ERROR, reason })
    this.end({ closeCode: CLOSE_PROTOCOL_ERROR, reason })
  }

  /** Tear everything down once; info undefined = ended without CLOSE. */
  private end(info: CloseInfo): void {
    if (this.ended) return
    this.ended = true
    if (this.pumpTimer !== null) clearTimeout(this.pumpTimer)
    if (this.idleTimer !== null) clearInterval(this.idleTimer)
    this.pumpTimer = null
    this.idleTimer = null
    this.ws.onmessage = null
    this.ws.onclose = null
    try {
      this.ws.close(1000)
    } catch {
      /* already closed */
    }
    const err = closedError()
    for (const st of this.streams.values()) {
      try {
        st.recvCtl?.error(err)
      } catch {
        /* already closed */
      }
      try {
        st.sendCtl?.error(err)
      } catch {
        /* already errored */
      }
      st.item?.reject(err)
    }
    this.streams.clear()
    this.sendable = []
    try {
      this.uniCtl.error(err)
    } catch {
      /* ignore */
    }
    try {
      this.dgCtl.error(err)
    } catch {
      /* ignore */
    }
    this.resolveClosed(info)
  }
}

/** WebTransportSession over the mux; datagrams go through the mux's drop rule. */
class RelaySession extends WebTransportSession {
  private readonly mux: RelayMux
  constructor(mux: RelayMux, control: ByteStream, closed: Promise<ClientError>, authority: string) {
    super(mux, control, closed, authority, 'relay')
    this.mux = mux
  }

  override sendDatagram(d: Uint8Array<ArrayBuffer>): boolean {
    if (this.done) return false
    return this.mux.sendDatagram(d)
  }
}

export interface OpenRelayOptions {
  /** Override the constructor (tests). */
  WebSocket?: WebSocketCtor
  signal?: AbortSignal
  /** Give up on the WebSocket handshake after this long (default 10 s). */
  timeoutMs?: number
  /** Mux options (tests). */
  mux?: { now?: () => number; idleMs?: number }
}

const RELAY_FAILED: ClientError = {
  code: 'unreachable',
  message: 'Could not open the relay connection (WebSocket over HTTPS) to the server.',
  retriable: true,
  field: 'address',
}

/** Open the relay session for info (info.relayUrl must be set). Throws NetError. */
export async function openRelay(info: ServerInfo, opts: OpenRelayOptions = {}): Promise<Transport> {
  const url = info.relayUrl
  if (!url) throw new NetError({ ...RELAY_FAILED, message: 'This server has no relay.' })
  const WS = opts.WebSocket ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket
  if (!WS) throw new NetError({ code: 'unsupported', message: 'This browser does not support WebSocket.', retriable: false })
  let ws: WebSocketLike
  try {
    ws = new WS(url, RELAY_SUBPROTOCOL)
  } catch {
    throw new NetError(RELAY_FAILED)
  }
  ws.binaryType = 'arraybuffer'
  await new Promise<void>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', fail)
      ws.onopen = ws.onerror = ws.onclose = null
    }
    const fail = () => {
      done()
      try {
        ws.close()
      } catch {
        /* already closed */
      }
      reject(new NetError(RELAY_FAILED))
    }
    const timer = setTimeout(fail, opts.timeoutMs ?? 10000)
    ws.onopen = () => {
      done()
      resolve()
    }
    ws.onerror = fail
    ws.onclose = fail
    if (opts.signal?.aborted) fail()
    else opts.signal?.addEventListener('abort', fail)
  })

  const mux = new RelayMux(ws, opts.mux)
  const closed: Promise<ClientError> = mux.closed.then(closeInfoToError, () => ({ ...LOST }))
  try {
    const bidi = await mux.createBidirectionalStream()
    const control = await startStream(bidi, STREAM_CONTROL)
    return new RelaySession(mux, control, closed, authorityOfUrl(url))
  } catch {
    mux.close()
    throw new NetError({ ...LOST, message: 'The server closed the connection during setup.' })
  }
}
