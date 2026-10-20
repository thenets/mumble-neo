// Screen share video stream framing (docs/protocol.md section 9):
//
//   0x04 header: [0x04][share_id u32][gop u32]                       (c->s)
//   0x14 header: [0x14][uvarint sender session][share_id u32][gop u32] (s->c)
//   frame:       [uvarint n][flags u8][ts_us u32][vp9 n bytes]
//
// Integers big endian; n counts only the VP9 bytes (1..max_frame_bytes).
// Flag K (0x01) marks a keyframe, every other flag bit is reserved and must
// be 0. ts_us is the frame's time since its GOP's keyframe.
//
// The readers work on a FrameReader positioned after the kind byte (the
// transport consumes it to dispatch the stream) and are strict: anything
// that is not exactly this framing throws FrameError, and the caller resets
// the stream.
//
// Pure module: compiles under the app and worker projects.

import { FrameError, type FrameReader } from '../net/framing'
import { STREAM_VIDEO_C2S, STREAM_VIDEO_S2C } from '../net/transport'
import { uvarintSize, writeUvarint } from '../net/varint'

export const VIDEO_FLAG_KEY = 0x01
const VIDEO_FLAGS_RESERVED = 0xfe

/** The server's default -max-video-frame-bytes, used when ServerConfig says 0. */
export const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024
/** No frame is ever accepted above this, whatever the server announces. */
export const HARD_MAX_FRAME_BYTES = 4 * 1024 * 1024

/** The frame limit for a ServerConfig.screen_share.max_frame_bytes value. */
export function frameLimit(maxFrameBytes: number | undefined): number {
  if (!maxFrameBytes || maxFrameBytes <= 0) return DEFAULT_MAX_FRAME_BYTES
  return Math.min(maxFrameBytes, HARD_MAX_FRAME_BYTES)
}

/** One encoded frame on a video stream. */
export interface VideoChunk {
  /** Flag K: the GOP's keyframe (only ever the first frame of a stream). */
  key: boolean
  /** Microseconds since the GOP's keyframe (u32). */
  tsUs: number
  /** The VP9 frame (or superframe). */
  data: Uint8Array
}

export interface VideoUpHeader {
  shareId: number
  gop: number
}

export interface VideoDownHeader extends VideoUpHeader {
  /** The sharer's session. */
  sender: number
}

function u32(name: string, v: number): number {
  if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) throw new RangeError(`${name} out of range: ${v}`)
  return v
}

/** The 0x04 stream header, kind byte included (9 bytes). */
export function encodeVideoUpHeader(h: VideoUpHeader): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(9)
  const dv = new DataView(out.buffer)
  out[0] = STREAM_VIDEO_C2S
  dv.setUint32(1, u32('share id', h.shareId), false)
  dv.setUint32(5, u32('gop', h.gop), false)
  return out
}

/** The 0x14 stream header, kind byte included (server side; fakes and the lab). */
export function encodeVideoDownHeader(h: VideoDownHeader): Uint8Array<ArrayBuffer> {
  const sLen = uvarintSize(h.sender)
  const out = new Uint8Array(1 + sLen + 8)
  const dv = new DataView(out.buffer)
  out[0] = STREAM_VIDEO_S2C
  const off = writeUvarint(out, 1, u32('sender', h.sender))
  dv.setUint32(off, u32('share id', h.shareId), false)
  dv.setUint32(off + 4, u32('gop', h.gop), false)
  return out
}

/** One frame in one buffer (one write). Throws FrameError on an empty or oversize frame. */
export function encodeVideoChunk(c: VideoChunk, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES): Uint8Array<ArrayBuffer> {
  const n = c.data.length
  if (n === 0) throw new FrameError('malformed', 'empty video frame')
  if (n > maxFrameBytes) throw new FrameError('oversize', `video frame of ${n} bytes exceeds ${maxFrameBytes}`, n)
  const lenSize = uvarintSize(n)
  const out = new Uint8Array(lenSize + 5 + n)
  const off = writeUvarint(out, 0, n)
  out[off] = c.key ? VIDEO_FLAG_KEY : 0
  new DataView(out.buffer).setUint32(off + 1, u32('ts_us', c.tsUs), false)
  out.set(c.data, off + 5)
  return out
}

/**
 * A uvarint of at most 32 bits, byte by byte. null at a clean end of stream
 * before its first byte.
 */
async function readUvarint32(fr: FrameReader): Promise<number | null> {
  let value = 0
  let mul = 1
  for (let i = 0; i < 5; i++) {
    const b = await fr.readByte()
    if (b === null) {
      if (i === 0) return null
      throw new FrameError('truncated', 'stream ended inside a length')
    }
    value += (b & 0x7f) * mul
    if (b < 0x80) {
      if (value > 0xffffffff) break
      return value
    }
    mul *= 128
  }
  throw new FrameError('malformed', 'malformed length')
}

function readU32(b: Uint8Array, off: number): number {
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(off, false)
}

/** The rest of a 0x04 header after its kind byte (server side; fakes and the lab). */
export async function readVideoUpHeader(fr: FrameReader): Promise<VideoUpHeader> {
  const b = await fr.readBytes(8)
  return { shareId: readU32(b, 0), gop: readU32(b, 4) }
}

/** The rest of a 0x14 header after its kind byte. Throws FrameError. */
export async function readVideoDownHeader(fr: FrameReader): Promise<VideoDownHeader> {
  const sender = await readUvarint32(fr)
  if (sender === null) throw new FrameError('truncated', 'stream ended inside the header')
  const b = await fr.readBytes(8)
  return { sender, shareId: readU32(b, 0), gop: readU32(b, 4) }
}

/**
 * The next frame, or null at a clean end of stream (between frames). Throws
 * FrameError on an empty or oversize frame (before reading its body),
 * reserved flag bits, malformed length or a stream that ends inside a frame.
 */
export async function readVideoChunk(fr: FrameReader, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES): Promise<VideoChunk | null> {
  const n = await readUvarint32(fr)
  if (n === null) return null
  if (n === 0) throw new FrameError('malformed', 'empty video frame')
  if (n > maxFrameBytes) throw new FrameError('oversize', `video frame of ${n} bytes exceeds ${maxFrameBytes}`, n)
  const head = await fr.readBytes(5)
  const flags = head[0]!
  if (flags & VIDEO_FLAGS_RESERVED) throw new FrameError('malformed', `reserved video flags 0x${flags.toString(16)}`)
  const data = await fr.readBytes(n)
  return { key: (flags & VIDEO_FLAG_KEY) !== 0, tsUs: readU32(head, 1), data }
}
