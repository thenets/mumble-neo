// Length-delimited framing for control, blob and voice-fallback streams
// (docs/protocol.md section 2): frame = uvarint(len) || payload.
//
// FrameReader turns a ReadableStream<Uint8Array> into frames regardless of
// how the transport split the bytes into chunks, and can also hand out raw
// bytes (a blob body follows its BlobHeader frame on the same stream).
//
// Pure module: compiles under the app, worker and worklet projects.

import type { DescMessage, MessageShape } from '@bufbuild/protobuf'
import { sizeDelimitedEncode } from '@bufbuild/protobuf/wire'
import { decodeUvarint, uvarintSize, writeUvarint } from './varint'

/** Control frame limit: 256 KiB. */
export const MAX_FRAME = 256 * 1024
/** Voice fallback body limit. */
export const MAX_FALLBACK_FRAME = 4096

export type FrameErrorKind = 'oversize' | 'truncated' | 'malformed'

export class FrameError extends Error {
  readonly kind: FrameErrorKind
  /**
   * For 'oversize' from FrameReader.read(): the announced payload length. The
   * length prefix has been consumed, so a caller can skip(length) bytes to
   * stay in sync with the stream.
   */
  readonly length: number | undefined
  constructor(kind: FrameErrorKind, message: string, length?: number) {
    super(message)
    this.name = 'FrameError'
    this.kind = kind
    this.length = length
  }
}

/** uvarint(len) || payload in one buffer (one write, one QUIC chunk). */
export function encodeFrame(payload: Uint8Array, max = MAX_FRAME): Uint8Array<ArrayBuffer> {
  if (payload.length > max) {
    throw new FrameError('oversize', `frame of ${payload.length} bytes exceeds ${max}`)
  }
  const out = new Uint8Array(uvarintSize(payload.length) + payload.length)
  const off = writeUvarint(out, 0, payload.length)
  out.set(payload, off)
  return out
}

/** Serialize a protobuf message as one frame (sizeDelimitedEncode + the size cap). */
export function encodeMessageFrame<Desc extends DescMessage>(
  schema: Desc,
  msg: MessageShape<Desc>,
  max = MAX_FRAME,
): Uint8Array<ArrayBuffer> {
  const out = sizeDelimitedEncode(schema, msg) as Uint8Array<ArrayBuffer>
  const len = decodeUvarint(out, 0, 32)
  if (len.size <= 0 || len.value > max) {
    throw new FrameError('oversize', `frame of ${len.value} bytes exceeds ${max}`)
  }
  return out
}

/** Write one frame to a stream writer. */
export function writeFrame(
  writer: WritableStreamDefaultWriter<Uint8Array>,
  payload: Uint8Array,
  max = MAX_FRAME,
): Promise<void> {
  return writer.write(encodeFrame(payload, max))
}

const EMPTY = new Uint8Array(0)

/**
 * Reads frames and raw bytes from a byte stream. Not safe for concurrent
 * reads: await each call before the next.
 */
export class FrameReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private buf: Uint8Array = EMPTY
  private pos = 0
  private eof = false
  readonly max: number

  constructor(stream: ReadableStream<Uint8Array>, max = MAX_FRAME) {
    this.reader = stream.getReader()
    this.max = max
  }

  private get available(): number {
    return this.buf.length - this.pos
  }

  /** Pull one more chunk; false at end of stream. */
  private async pull(): Promise<boolean> {
    if (this.eof) return false
    for (;;) {
      const r = await this.reader.read()
      if (r.done) {
        this.eof = true
        return false
      }
      const chunk = r.value
      if (!chunk || chunk.length === 0) continue
      if (this.available === 0) {
        this.buf = chunk
      } else {
        const merged = new Uint8Array(this.available + chunk.length)
        merged.set(this.buf.subarray(this.pos), 0)
        merged.set(chunk, this.available)
        this.buf = merged
      }
      this.pos = 0
      return true
    }
  }

  /**
   * The next frame's payload, or null at a clean end of stream (between
   * frames). Throws FrameError on oversize, malformed length or a stream that
   * ends inside a frame.
   */
  async read(): Promise<Uint8Array | null> {
    let len: number
    for (;;) {
      const r = decodeUvarint(this.buf, this.pos, 32)
      if (r.size > 0) {
        len = r.value
        this.pos += r.size
        break
      }
      if (r.size < 0) throw new FrameError('malformed', 'malformed frame length')
      const had = this.available
      if (!(await this.pull())) {
        if (had === 0) return null
        throw new FrameError('truncated', 'stream ended inside a frame length')
      }
    }
    if (len > this.max) {
      throw new FrameError('oversize', `frame of ${len} bytes exceeds ${this.max}`, len)
    }
    return this.readBytes(len)
  }

  /**
   * Exactly n raw bytes. Throws FrameError('truncated') if the stream ends
   * first. onProgress hears how many have arrived after each chunk read.
   */
  async readBytes(n: number, onProgress?: (filled: number) => void): Promise<Uint8Array> {
    if (n === 0) return new Uint8Array(0)
    if (this.available >= n) {
      const out = this.buf.slice(this.pos, this.pos + n)
      this.pos += n
      onProgress?.(n)
      return out
    }
    const out = new Uint8Array(n)
    let filled = this.available
    out.set(this.buf.subarray(this.pos), 0)
    this.buf = EMPTY
    this.pos = 0
    while (filled < n) {
      if (!(await this.pull())) {
        throw new FrameError('truncated', `stream ended after ${filled} of ${n} bytes`)
      }
      const take = Math.min(n - filled, this.available)
      out.set(this.buf.subarray(this.pos, this.pos + take), filled)
      this.pos += take
      filled += take
      onProgress?.(filled)
    }
    return out
  }

  /** Discard exactly n raw bytes. Throws FrameError('truncated') if the stream ends first. */
  async skip(n: number): Promise<void> {
    let left = n
    for (;;) {
      const take = Math.min(left, this.available)
      this.pos += take
      left -= take
      if (left === 0) return
      if (!(await this.pull())) {
        throw new FrameError('truncated', `stream ended after ${n - left} of ${n} skipped bytes`)
      }
    }
  }

  /** One raw byte (stream kind), or null at end of stream. */
  async readByte(): Promise<number | null> {
    if (this.available === 0 && !(await this.pull())) return null
    return this.buf[this.pos++]!
  }

  /** Resolves true when the stream has ended with nothing left unread. */
  async atEnd(): Promise<boolean> {
    if (this.available > 0) return false
    return !(await this.pull())
  }

  /** Stop reading and cancel the underlying stream. */
  cancel(reason?: unknown): Promise<void> {
    this.eof = true
    this.buf = EMPTY
    this.pos = 0
    return this.reader.cancel(reason).catch(() => undefined)
  }

  /** Release the lock without cancelling. */
  release(): void {
    this.reader.releaseLock()
  }
}
