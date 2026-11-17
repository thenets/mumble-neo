// The WebTransport session (docs/protocol.md section 2): one control bidi
// stream (kind 0x00), voice datagrams, blob streams (0x01/0x02), the voice
// fallback streams (0x03 c->s, 0x13 s->c) and the screen share video streams
// (0x04 c->s, 0x14 s->c; section 9), one uni stream per GOP of a layer.
//
// Transport is an interface so the session state machine can be tested with
// a fake; openSession() is the real WebTransport implementation, and
// net/relay.ts the WebSocket relay fallback (the same session over a stream
// mux), which reuses WebTransportSession through the WebTransportLike shape.

import type { TransportPath } from '../contracts/engine'
import { errorFromClose, type ClientError } from '../contracts/errors'
import { FrameError, FrameReader, MAX_FALLBACK_FRAME, MAX_FRAME, encodeFrame } from './framing'
import { NetError, abortError, isAbortError, type ServerInfo } from './info'

export const STREAM_CONTROL = 0x00
export const STREAM_BLOB_GET = 0x01
export const STREAM_BLOB_PUT = 0x02
export const STREAM_VOICE_C2S = 0x03
export const STREAM_VOICE_S2C = 0x13
export const STREAM_VIDEO_C2S = 0x04
export const STREAM_VIDEO_S2C = 0x14
/** Camera video (docs/protocol.md section 12): the 0x04 / 0x14 format. */
export const STREAM_CAMERA_C2S = 0x05
export const STREAM_CAMERA_S2C = 0x15

export type BlobStreamKind = typeof STREAM_BLOB_GET | typeof STREAM_BLOB_PUT

/** Video stream reset codes (WebTransport stream error codes, docs/protocol.md section 9). */
export const VIDEO_RESET_INVALID = 0x10
export const VIDEO_RESET_SUPERSEDED = 0x11
export const VIDEO_RESET_CONGESTION = 0x12
export const VIDEO_RESET_ENDED = 0x13
export const VIDEO_RESET_BANDWIDTH = 0x14

/**
 * A c->s video stream (0x04, one GOP). Writes never block and never throw:
 * the sender looks at desiredSize first and drops the frame when the stream
 * cannot take it (drop, never queue).
 */
export interface VideoSendStream {
  /** Queue bytes; false when the stream has failed (reset, STOP_SENDING, session closed). */
  write(b: Uint8Array<ArrayBuffer>): boolean
  /**
   * The byte budget minus the bytes not yet taken by the transport (header
   * included, also while the stream is still opening). <= 0: drop frames;
   * null: the stream has failed.
   */
  readonly desiredSize: number | null
  /** Bytes queued and not yet taken by the transport. */
  readonly buffered: number
  /** FIN after what is queued (idempotent). */
  finish(): void
  /** Reset the stream with a VIDEO_RESET_* code (idempotent). */
  reset(code: number): void
  /** The code the peer stopped the stream with (STOP_SENDING), once it has failed so. */
  readonly peerCode?: number | undefined
}

/** A s->c video stream (0x14, or 0x15 for a camera) after its kind byte. */
export interface VideoRecvStream {
  /** STREAM_VIDEO_S2C or STREAM_CAMERA_S2C; absent means a screen share (0x14). */
  readonly kind?: number
  /** The rest of the header, then frames (video/framing.ts). Throws when the server resets it. */
  readonly reader: FrameReader
  /** Stop reading: STOP_SENDING with a VIDEO_RESET_* code. */
  cancel(code: number): void
}

/** A client-opened bidi stream after its kind byte. */
export interface ByteStream {
  /** Frames and raw bytes from the server. */
  readonly reader: FrameReader
  /** Write raw bytes (use encodeFrame for frames). */
  write(bytes: Uint8Array<ArrayBuffer>): Promise<void>
  /** Half-close (FIN) the write side. */
  finish(): Promise<void>
  /** Abort both directions. */
  abort(reason?: unknown): void
}

export interface Transport {
  /** Which path this session rides: QUIC (WebTransport) or the WebSocket relay. */
  readonly path: TransportPath
  /** On a relay session: why QUIC was not used (set by dialServer). */
  fallbackReason?: string
  /** host[:port] dialled, for the auth transcript. */
  readonly authority: string
  /** Largest datagram the path takes; 0 = datagrams unsupported. */
  readonly maxDatagramSize: number
  /** The control stream (kind byte already written). */
  readonly control: ByteStream
  /** Send a datagram; false when dropped (backpressure, too big, closed). */
  sendDatagram(d: Uint8Array<ArrayBuffer>): boolean
  /** Send one body on the c->s voice fallback stream (opened lazily); false when dropped. */
  sendFallback(body: Uint8Array<ArrayBuffer>): boolean
  /** Receive every datagram and every s->c fallback body. One handler; replaces the previous. */
  onDatagram(f: (d: Uint8Array) => void): void
  /** Open a blob stream and write its kind byte. */
  openStream(kind: BlobStreamKind): Promise<ByteStream>
  /**
   * Open a 0x04 video stream and write header (kind byte included) first.
   * Returns at once; frames written while the stream opens wait for it and
   * count against budget bytes.
   */
  openVideoStream(header: Uint8Array<ArrayBuffer>, budget: number): VideoSendStream
  /** Receive every s->c 0x14 and 0x15 stream (kind says which). One handler; replaces the previous. Without one they are cancelled. */
  onVideoStream(f: ((s: VideoRecvStream) => void) | null): void
  /** Resolves (never rejects) with why the session ended. */
  readonly closed: Promise<ClientError>
  /** Close the session (idempotent). */
  close(code?: number, reason?: string): void
}

/** Opens a transport for a fetched ServerInfo. Throws NetError. */
export type Dialer = (info: ServerInfo, signal?: AbortSignal) => Promise<Transport>

/**
 * An oversize s->c fallback body up to this length is skipped and the stream
 * kept; a longer announced length means the framing is lost (or hostile) and
 * the stream is cancelled. The server may open a replacement 0x13 stream at
 * any time, and acceptUni() keeps accepting them.
 */
const MAX_SKIPPABLE_FALLBACK = 64 * 1024

export const LOST: ClientError = { code: 'closed', message: 'The connection was lost.', retriable: true }

/** Map WebTransport.closed's outcome to a ClientError. */
export function closeInfoToError(info: { closeCode?: number; reason?: string } | undefined): ClientError {
  if (!info || info.closeCode === undefined) return { ...LOST }
  return errorFromClose(info.closeCode, info.reason ?? '')
}

function byteStream(
  readable: ReadableStream<Uint8Array>,
  writer: WritableStreamDefaultWriter<Uint8Array>,
  max = MAX_FRAME,
): ByteStream {
  const reader = new FrameReader(readable, max)
  return {
    reader,
    write: (b) => writer.write(b),
    finish: () => writer.close(),
    abort(reason) {
      writer.abort(reason).catch(() => undefined)
      void reader.cancel(reason)
    },
  }
}

/** Wrap a raw bidi stream pair as a ByteStream after writing the kind byte. */
export async function startStream(
  s: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> },
  kind: number,
): Promise<ByteStream> {
  const writer = s.writable.getWriter()
  await writer.write(Uint8Array.of(kind))
  return byteStream(s.readable, writer)
}

export interface DatagramsLike {
  readonly maxDatagramSize: number
  readonly readable: ReadableStream<Uint8Array>
  readonly writable?: WritableStream<Uint8Array>
  createWritable?: () => WritableStream<Uint8Array>
}

/** The part of a WebTransport that WebTransportSession uses (the relay mux has the same shape). */
export interface WebTransportLike {
  readonly datagrams: unknown
  readonly incomingUnidirectionalStreams: ReadableStream
  createBidirectionalStream(): Promise<{ readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }>
  createUnidirectionalStream(): Promise<WritableStream>
  close(info?: { closeCode?: number; reason?: string }): void
}

export interface OpenSessionOptions {
  /** Override the constructor (tests). */
  WebTransport?: typeof WebTransport
  signal?: AbortSignal
  /** Abort the QUIC handshake after this long (default 10 s). */
  timeoutMs?: number
}

/** Open the real WebTransport session for info. Throws NetError. */
export async function openSession(info: ServerInfo, opts: OpenSessionOptions = {}): Promise<Transport> {
  // Aborted before it started: never open a QUIC connection at all.
  if (opts.signal?.aborted) throw abortError()
  const WT = opts.WebTransport ?? (globalThis as { WebTransport?: typeof WebTransport }).WebTransport
  if (!WT) {
    throw new NetError({ code: 'unsupported', message: 'This browser does not support WebTransport.', retriable: false })
  }
  const options: WebTransportOptions = {}
  if (info.certHashes.length > 0) {
    options.serverCertificateHashes = info.certHashes.map((value) => ({ algorithm: 'sha-256', value }))
  }
  let wt: WebTransport
  try {
    wt = new WT(info.url, options)
  } catch (e) {
    throw new NetError({ code: 'unreachable', message: `Cannot open ${info.url}: ${String(e)}`, retriable: true, field: 'address' })
  }
  // Never let an unobserved rejection escape.
  const closed: Promise<ClientError> = wt.closed.then(closeInfoToError, () => ({ ...LOST }))

  let timer: ReturnType<typeof setTimeout> | undefined
  const abort = () => {
    try {
      wt.close()
    } catch {
      /* already closed */
    }
  }
  opts.signal?.addEventListener('abort', abort)
  try {
    await Promise.race([
      wt.ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), opts.timeoutMs ?? 10000)
      }),
    ])
  } catch (e) {
    abort()
    if (opts.signal?.aborted) throw abortError()
    const untrusted = info.certHashes.length === 0
    throw new NetError(
      {
        code: 'unreachable',
        message: untrusted
          ? 'Could not open the QUIC connection: UDP may be blocked, or the certificate is not trusted.'
          : 'Could not open the QUIC connection: UDP may be blocked or the server is down.',
        retriable: true,
        field: 'address',
      },
      // The browser's own error (or the timeout), for the relay's fallbackReason.
      e instanceof Error && e.message === 'timeout' ? `not ready after ${(opts.timeoutMs ?? 10000) / 1000} s` : e,
    )
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', abort)
  }

  try {
    const bidi = await wt.createBidirectionalStream()
    const control = await startStream(bidi, STREAM_CONTROL)
    if (opts.signal?.aborted) throw abortError()
    return new WebTransportSession(wt, control, closed, authorityOfUrl(info.url), 'quic')
  } catch (e) {
    abort()
    if (isAbortError(e) || opts.signal?.aborted) throw abortError()
    throw new NetError({ ...LOST, message: 'The server closed the connection during setup.' })
  }
}

/** host[:port] of a URL as the server sees it (default ports omitted, like the Host header). */
export function authorityOfUrl(url: string): string {
  return new URL(url).host
}

/** A Transport over a WebTransport, or anything shaped like one (the relay mux). */
export class WebTransportSession implements Transport {
  readonly path: TransportPath
  readonly authority: string
  readonly maxDatagramSize: number
  readonly control: ByteStream
  readonly closed: Promise<ClientError>
  private readonly wt: WebTransportLike
  private readonly dgWriter: WritableStreamDefaultWriter<Uint8Array> | null
  private handler: (d: Uint8Array) => void = () => undefined
  private videoHandler: ((s: VideoRecvStream) => void) | null = null
  private fallback: WritableStreamDefaultWriter<Uint8Array> | null = null
  private fallbackOpening = false
  protected done = false

  constructor(wt: WebTransportLike, control: ByteStream, closed: Promise<ClientError>, authority: string, path: TransportPath) {
    this.wt = wt
    this.control = control
    this.closed = closed
    this.authority = authority
    this.path = path
    const dg = wt.datagrams as unknown as DatagramsLike
    this.maxDatagramSize = dg?.maxDatagramSize ?? 0
    let w: WritableStream<Uint8Array> | undefined
    try {
      w = dg?.createWritable ? dg.createWritable() : dg?.writable
    } catch {
      w = dg?.writable
    }
    this.dgWriter = w ? w.getWriter() : null
    this.dgWriter?.closed.catch(() => undefined)
    void closed.then(() => {
      this.done = true
    })
    if (dg?.readable) void this.pumpDatagrams(dg.readable)
    void this.acceptUni()
  }

  onDatagram(f: (d: Uint8Array) => void): void {
    this.handler = f
  }

  onVideoStream(f: ((s: VideoRecvStream) => void) | null): void {
    this.videoHandler = f
  }

  private emit(d: Uint8Array): void {
    try {
      this.handler(d)
    } catch {
      /* handler bugs must not kill the pump */
    }
  }

  private async pumpDatagrams(readable: ReadableStream<Uint8Array>): Promise<void> {
    const reader = readable.getReader()
    try {
      for (;;) {
        const r = await reader.read()
        if (r.done) return
        this.emit(r.value)
      }
    } catch {
      /* session closed */
    }
  }

  private async acceptUni(): Promise<void> {
    const reader = (this.wt.incomingUnidirectionalStreams as ReadableStream<ReadableStream<Uint8Array>>).getReader()
    try {
      for (;;) {
        const r = await reader.read()
        if (r.done) return
        void this.readUni(r.value)
      }
    } catch {
      /* session closed */
    }
  }

  private async readUni(stream: ReadableStream<Uint8Array>): Promise<void> {
    const fr = new FrameReader(stream, MAX_FALLBACK_FRAME)
    try {
      const kind = await fr.readByte()
      if (kind === STREAM_VIDEO_S2C || kind === STREAM_CAMERA_S2C) {
        const h = this.videoHandler
        const s: VideoRecvStream = { kind, reader: fr, cancel: (code) => void fr.cancel(streamError(code)) }
        if (!h) s.cancel(VIDEO_RESET_ENDED)
        else {
          try {
            h(s)
          } catch {
            s.cancel(VIDEO_RESET_ENDED)
          }
        }
        return
      }
      if (kind !== STREAM_VOICE_S2C) {
        await fr.cancel()
        return
      }
      for (;;) {
        let body: Uint8Array | null
        try {
          body = await fr.read()
        } catch (e) {
          // One oversize body: drop it and stay in sync. Anything else
          // (malformed or truncated framing, a reset) ends this stream.
          if (e instanceof FrameError && e.kind === 'oversize' && e.length !== undefined && e.length <= MAX_SKIPPABLE_FALLBACK) {
            await fr.skip(e.length)
            continue
          }
          throw e
        }
        if (body === null) return
        this.emit(body)
      }
    } catch {
      await fr.cancel()
    }
  }

  sendDatagram(d: Uint8Array<ArrayBuffer>): boolean {
    const w = this.dgWriter
    if (this.done || !w || d.length > this.maxDatagramSize) return false
    if (w.desiredSize === null || w.desiredSize <= 0) return false
    w.write(d).catch(() => undefined)
    return true
  }

  sendFallback(body: Uint8Array<ArrayBuffer>): boolean {
    if (this.done || body.length > MAX_FALLBACK_FRAME) return false
    let w = this.fallback
    // desiredSize is null once the stream errored (reset / STOP_SENDING),
    // even when no write was in flight to notice it.
    if (w && w.desiredSize === null) {
      this.dropFallback(w)
      w = null
    }
    if (!w) {
      if (!this.fallbackOpening) void this.openFallback()
      return false
    }
    if ((w.desiredSize ?? 0) <= 0) return false
    const cur = w
    cur.write(encodeFrame(body, MAX_FALLBACK_FRAME)).catch(() => this.dropFallback(cur))
    return true
  }

  /** Forget a failed c->s fallback stream; the next send opens a replacement (the server accepts it). */
  private dropFallback(w: WritableStreamDefaultWriter<Uint8Array>): void {
    if (this.fallback !== w) return
    this.fallback = null
    w.abort().catch(() => undefined)
  }

  private async openFallback(): Promise<void> {
    this.fallbackOpening = true
    try {
      const ws = (await this.wt.createUnidirectionalStream()) as WritableStream<Uint8Array>
      const w = ws.getWriter()
      await w.write(Uint8Array.of(STREAM_VOICE_C2S))
      if (this.done) {
        w.abort().catch(() => undefined)
        return
      }
      this.fallback = w
      w.closed.catch(() => this.dropFallback(w))
    } catch {
      /* closed; the next send retries */
    } finally {
      this.fallbackOpening = false
    }
  }

  async openStream(kind: BlobStreamKind): Promise<ByteStream> {
    if (this.done) throw new NetError({ code: 'closed', message: 'Not connected.', retriable: true })
    const bidi = await this.wt.createBidirectionalStream()
    return startStream(bidi, kind)
  }

  openVideoStream(header: Uint8Array<ArrayBuffer>, budget: number): VideoSendStream {
    const s = new QueuedSendStream(budget)
    s.write(header)
    if (this.done) {
      s.reset(VIDEO_RESET_ENDED)
      return s
    }
    this.wt.createUnidirectionalStream().then(
      (ws) => s.attach((ws as WritableStream<Uint8Array>).getWriter()),
      () => s.reset(VIDEO_RESET_ENDED),
    )
    return s
  }

  close(code = 0, reason = ''): void {
    if (this.done) return
    this.done = true
    try {
      this.wt.close({ closeCode: code, reason })
    } catch {
      /* already closed */
    }
  }
}

/** A reason that carries a stream error code (RESET_STREAM / STOP_SENDING). */
export function streamError(code: number): unknown {
  const WTE = (globalThis as { WebTransportError?: typeof WebTransportError }).WebTransportError
  try {
    if (WTE) return new WTE('reset', { streamErrorCode: code })
  } catch {
    /* fall through */
  }
  return { streamErrorCode: code }
}

/** The stream error code of a failed read or write, if the peer gave one. */
export function streamErrorCode(e: unknown): number | undefined {
  const c = (e as { streamErrorCode?: unknown } | null)?.streamErrorCode
  return typeof c === 'number' ? c : undefined
}

/**
 * A VideoSendStream over a writer that may not exist yet: bytes written
 * before attach() wait in order. Exported for the fake transport and the lab.
 */
export class QueuedSendStream implements VideoSendStream {
  private w: WritableStreamDefaultWriter<Uint8Array> | null = null
  private waiting: Uint8Array<ArrayBuffer>[] = []
  private inFlight = 0
  private failed = false
  private finishing = false
  /** The peer's STOP_SENDING code, when it stopped the stream. */
  peerCode: number | undefined

  constructor(private readonly budget: number) {}

  get buffered(): number {
    return this.inFlight
  }

  get desiredSize(): number | null {
    if (this.failed) return null
    // A writer that errored (STOP_SENDING) reports null even with nothing in flight.
    if (this.w && this.w.desiredSize === null) {
      this.fail()
      return null
    }
    return this.budget - this.inFlight
  }

  attach(w: WritableStreamDefaultWriter<Uint8Array>): void {
    if (this.failed) {
      w.abort().catch(() => undefined)
      return
    }
    this.w = w
    w.closed.catch((e: unknown) => this.fail(e))
    const waiting = this.waiting
    this.waiting = []
    for (const b of waiting) this.send(w, b)
    if (this.finishing) w.close().catch(() => undefined)
  }

  write(b: Uint8Array<ArrayBuffer>): boolean {
    if (this.failed || this.finishing) return false
    this.inFlight += b.length
    if (this.w) this.send(this.w, b)
    else this.waiting.push(b)
    return true
  }

  private send(w: WritableStreamDefaultWriter<Uint8Array>, b: Uint8Array<ArrayBuffer>): void {
    w.write(b).then(
      () => {
        this.inFlight -= b.length
      },
      (e: unknown) => this.fail(e),
    )
  }

  finish(): void {
    if (this.failed || this.finishing) return
    this.finishing = true
    this.w?.close().catch(() => undefined)
  }

  reset(code: number): void {
    if (this.failed) return
    this.failed = true
    this.waiting = []
    this.w?.abort(streamError(code)).catch(() => undefined)
  }

  private fail(e?: unknown): void {
    this.peerCode ??= streamErrorCode(e)
    if (this.failed) return
    this.failed = true
    this.waiting = []
    this.w?.abort().catch(() => undefined)
  }
}
