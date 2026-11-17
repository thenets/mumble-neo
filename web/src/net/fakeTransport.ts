// In-memory Transport for tests (session state machine, blobs, and the
// engine). The "server" side is driven by the test: it reads what the client
// wrote and pushes frames, datagrams and close codes back.

import { create, fromBinary, type MessageInitShape } from '@bufbuild/protobuf'
import {
  QueuedSendStream,
  closeInfoToError,
  type BlobStreamKind,
  type ByteStream,
  type Transport,
  type VideoRecvStream,
  type VideoSendStream,
} from './transport'
import { FrameReader, encodeMessageFrame } from './framing'
import { decodeUvarint } from './varint'
import {
  ClientMessageSchema,
  ServerMessageSchema,
  type ClientMessage,
} from './proto/gen/neo/v1/neo_pb'
import type { TransportPath } from '../contracts/engine'
import type { ClientError } from '../contracts/errors'

export type ServerMsgInit = MessageInitShape<typeof ServerMessageSchema>

/** The server end of a bidi stream opened by the client. */
export interface FakeServerStream {
  kind: BlobStreamKind
  /** What the client wrote (after the kind byte). */
  reader: FrameReader
  /** Bytes back to the client. */
  writer: WritableStreamDefaultWriter<Uint8Array>
}

/** A c->s video stream as the fake server sees it. */
export interface FakeVideoUp {
  /** The client's end. */
  stream: VideoSendStream
  /** Every write, header first. */
  writes: Uint8Array[]
  finished: boolean
  /** The reset code, when the client reset it. */
  resetCode?: number
  /** Complete the writes held by videoStall. */
  release(): void
}

/** A s->c video stream the test pushes bytes into. */
export interface FakeVideoDown {
  push(b: Uint8Array): void
  /** FIN. */
  end(): void
  /** RESET_STREAM from the server. */
  reset(code: number): void
  /** STOP_SENDING code from the client, once it cancelled. */
  cancelled?: number
}

function pipe(): { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> } {
  return new TransformStream<Uint8Array, Uint8Array>()
}

export class FakeTransport implements Transport {
  /** Set to 'relay' to pose as the WebSocket relay. */
  path: TransportPath = 'quic'
  fallbackReason?: string
  readonly authority: string
  maxDatagramSize: number
  readonly control: ByteStream
  readonly closed: Promise<ClientError>
  /** Datagrams the client sent. */
  readonly datagrams: Uint8Array[] = []
  /** Fallback bodies the client sent. */
  readonly fallback: Uint8Array[] = []
  /** Set false to simulate backpressure. */
  writable = true
  /** close() calls by the client. */
  readonly closeCalls: { code: number; reason: string }[] = []
  /** Server side handler for client-opened streams. */
  onStream: ((s: FakeServerStream) => void) | null = null
  /** Video streams the client opened. */
  readonly videoUp: FakeVideoUp[] = []
  /** Set to make writes on new video streams stay in flight (backpressure). */
  videoStall = false

  private videoHandler: ((s: VideoRecvStream) => void) | null = null

  private handler: (d: Uint8Array) => void = () => undefined
  private resolveClosed!: (e: ClientError) => void
  private ctl!: ReadableStreamDefaultController<Uint8Array>
  private inbuf: Uint8Array = new Uint8Array(0)
  private readonly queue: ClientMessage[] = []
  private readonly waiters: ((m: ClientMessage) => void)[] = []
  private ended = false

  constructor(opts: { authority?: string; maxDatagramSize?: number } = {}) {
    this.authority = opts.authority ?? 'example.test:8443'
    this.maxDatagramSize = opts.maxDatagramSize ?? 1200
    this.closed = new Promise((r) => (this.resolveClosed = r))
    const readable = new ReadableStream<Uint8Array>({
      start: (c) => {
        this.ctl = c
      },
    })
    const reader = new FrameReader(readable)
    this.control = {
      reader,
      write: async (b) => {
        if (this.ended) throw new Error('closed')
        this.onClientBytes(b)
      },
      finish: async () => undefined,
      abort: () => {
        void reader.cancel()
      },
    }
  }

  // ---- client side (Transport) ----

  sendDatagram(d: Uint8Array<ArrayBuffer>): boolean {
    if (this.ended || !this.writable || d.length > this.maxDatagramSize) return false
    this.datagrams.push(d)
    return true
  }

  sendFallback(body: Uint8Array<ArrayBuffer>): boolean {
    if (this.ended || !this.writable) return false
    this.fallback.push(body)
    return true
  }

  onDatagram(f: (d: Uint8Array) => void): void {
    this.handler = f
  }

  async openStream(kind: BlobStreamKind): Promise<ByteStream> {
    if (this.ended) throw new Error('closed')
    const c2s = pipe()
    const s2c = pipe()
    const serverWriter = s2c.writable.getWriter()
    this.onStream?.({ kind, reader: new FrameReader(c2s.readable), writer: serverWriter })
    const cw = c2s.writable.getWriter()
    const reader = new FrameReader(s2c.readable)
    return {
      reader,
      write: (b) => cw.write(b),
      finish: () => cw.close(),
      abort: () => {
        cw.abort().catch(() => undefined)
        void reader.cancel()
      },
    }
  }

  openVideoStream(header: Uint8Array<ArrayBuffer>, budget: number): VideoSendStream {
    const pending: (() => void)[] = []
    let stall = this.videoStall
    const rec: FakeVideoUp = {
      stream: null!,
      writes: [],
      finished: false,
      release: () => {
        stall = false
        for (const r of pending.splice(0)) r()
      },
    }
    const s = new QueuedSendStream(budget)
    const w = new WritableStream<Uint8Array>(
      {
        write: (b) => {
          rec.writes.push(b)
          if (!stall) return
          return new Promise<void>((r) => pending.push(r))
        },
        close: () => {
          rec.finished = true
        },
        abort: (reason) => {
          const c = (reason as { streamErrorCode?: number } | undefined)?.streamErrorCode
          if (c !== undefined) rec.resetCode = c
        },
      },
      { highWaterMark: 1 << 30 },
    )
    s.write(header)
    if (this.ended) s.reset(0x13)
    else s.attach(w.getWriter())
    rec.stream = s
    this.videoUp.push(rec)
    return s
  }

  onVideoStream(f: ((s: VideoRecvStream) => void) | null): void {
    this.videoHandler = f
  }

  /** Open a s->c video stream (kind byte already consumed) and push bytes into it. */
  /** A s->c video stream (kind 0x14, or 0x15 for a camera). */
  pushVideo(kind = 0x14): FakeVideoDown {
    let ctl!: ReadableStreamDefaultController<Uint8Array>
    const down: FakeVideoDown = {
      push: (b) => ctl.enqueue(b),
      end: () => ctl.close(),
      reset: (code) => ctl.error({ streamErrorCode: code }),
    }
    const readable = new ReadableStream<Uint8Array>({
      start: (c) => {
        ctl = c
      },
      cancel: (reason) => {
        down.cancelled = (reason as { streamErrorCode?: number } | undefined)?.streamErrorCode ?? 0
      },
    })
    const reader = new FrameReader(readable)
    const s: VideoRecvStream = { kind, reader, cancel: (code) => void reader.cancel({ streamErrorCode: code }) }
    if (this.videoHandler) this.videoHandler(s)
    else s.cancel(0x13)
    return down
  }

  close(code = 0, reason = ''): void {
    this.closeCalls.push({ code, reason })
    this.end(code, reason)
  }

  // ---- server side (test driver) ----

  /**
   * Sees every ClientMessage first; returning true consumes it (next() and
   * drain() never see it). Tests use it to play the server's part of
   * end-to-end encryption (relaying sender keys) without disturbing the
   * request sequences they assert.
   */
  intercept: ((m: ClientMessage) => boolean) | null = null

  private onClientBytes(b: Uint8Array): void {
    const merged = new Uint8Array(this.inbuf.length + b.length)
    merged.set(this.inbuf)
    merged.set(b, this.inbuf.length)
    let off = 0
    for (;;) {
      const r = decodeUvarint(merged, off, 32)
      if (r.size <= 0 || merged.length < off + r.size + r.value) break
      const body = merged.subarray(off + r.size, off + r.size + r.value)
      off += r.size + r.value
      const m = fromBinary(ClientMessageSchema, body)
      if (this.intercept?.(m)) continue
      const w = this.waiters.shift()
      if (w) w(m)
      else this.queue.push(m)
    }
    this.inbuf = merged.slice(off)
  }

  /** The next ClientMessage the client sent on the control stream. */
  next(): Promise<ClientMessage> {
    const m = this.queue.shift()
    if (m) return Promise.resolve(m)
    return new Promise((r) => this.waiters.push(r))
  }

  /** Everything received and not yet consumed by next(). */
  drain(): ClientMessage[] {
    return this.queue.splice(0)
  }

  /** Send a ServerMessage on the control stream. */
  push(m: ServerMsgInit): void {
    if (this.ended) return
    this.ctl.enqueue(encodeMessageFrame(ServerMessageSchema, create(ServerMessageSchema, m)))
  }

  /** Raw bytes on the control stream. */
  pushRaw(b: Uint8Array): void {
    if (!this.ended) this.ctl.enqueue(b)
  }

  /** Deliver a datagram (or fallback body) to the client. */
  deliver(d: Uint8Array): void {
    this.handler(d)
  }

  /** End the session with a close code (WebTransport.closed resolves). */
  end(code?: number, reason = ''): void {
    if (this.ended) return
    this.ended = true
    try {
      this.ctl.close()
    } catch {
      /* already closed */
    }
    this.resolveClosed(closeInfoToError(code === undefined ? undefined : { closeCode: code, reason }))
  }

  get isEnded(): boolean {
    return this.ended
  }
}
