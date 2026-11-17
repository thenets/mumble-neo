// Screen share video stream framing (docs/protocol.md section 9):
//
//   0x04 header: [0x04][share_id u32][layer u8][gop u32]                       (c->s)
//   0x14 header: [0x14][uvarint sender session][share_id u32][layer u8][gop u32] (s->c)
//
// Camera video (section 12) is byte for byte the same on 0x05 / 0x15: the
// header functions take the kind byte (default the screen share's).
//   frame:       [uvarint n][flags u8][ts_us u32][vp9 n bytes]
//
// Integers big endian; n counts only the VP9 bytes (1..max_frame_bytes).
// layer indexes ScreenShareInfo.layers. Flag K (0x01) marks a keyframe; T
// (bits 0x06, flags >> 1 & 3) is the frame's temporal layer id; 0xF8 are
// reserved and must be 0. ts_us is the frame's time since its GOP's keyframe.
// On 0x04 gop counts per share and layer; on 0x14 it is the server's counter
// per viewer and share, whatever the layer.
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
/** The temporal layer id: (flags & VIDEO_FLAGS_TEMPORAL) >> 1. */
export const VIDEO_FLAGS_TEMPORAL = 0x06
const VIDEO_FLAGS_RESERVED = 0xf8
/** Most temporal layers a share may declare (VP9 L1T3). */
export const MAX_TEMPORAL_LAYERS = 3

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
  /** Flag T: the frame's temporal layer id (0..3; 0 on a keyframe). */
  temporal: number
  /** Microseconds since the GOP's keyframe (u32). */
  tsUs: number
  /** The VP9 frame (or superframe). */
  data: Uint8Array
}

export interface VideoUpHeader {
  shareId: number
  /** Index into ScreenShareInfo.layers (u8). */
  layer: number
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

function u8(name: string, v: number): number {
  if (!Number.isInteger(v) || v < 0 || v > 0xff) throw new RangeError(`${name} out of range: ${v}`)
  return v
}

/** The 0x04 (or, kind 0x05, camera) stream header, kind byte included (10 bytes). */
export function encodeVideoUpHeader(h: VideoUpHeader, kind: number = STREAM_VIDEO_C2S): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(10)
  const dv = new DataView(out.buffer)
  out[0] = kind
  dv.setUint32(1, u32('share id', h.shareId), false)
  out[5] = u8('layer', h.layer)
  dv.setUint32(6, u32('gop', h.gop), false)
  return out
}

/** The 0x14 (or, kind 0x15, camera) stream header, kind byte included (server side; fakes and the lab). */
export function encodeVideoDownHeader(h: VideoDownHeader, kind: number = STREAM_VIDEO_S2C): Uint8Array<ArrayBuffer> {
  const sLen = uvarintSize(h.sender)
  const out = new Uint8Array(1 + sLen + 9)
  const dv = new DataView(out.buffer)
  out[0] = kind
  const off = writeUvarint(out, 1, u32('sender', h.sender))
  dv.setUint32(off, u32('share id', h.shareId), false)
  out[off + 4] = u8('layer', h.layer)
  dv.setUint32(off + 5, u32('gop', h.gop), false)
  return out
}

/**
 * One frame in one buffer (one write). Throws FrameError on an empty or
 * oversize frame, RangeError on a temporal id outside 0..3 or not 0 on a
 * keyframe.
 */
export function encodeVideoChunk(c: Omit<VideoChunk, 'temporal'> & { temporal?: number }, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES): Uint8Array<ArrayBuffer> {
  const t = c.temporal ?? 0
  if (!Number.isInteger(t) || t < 0 || t > 3 || (c.key && t !== 0)) throw new RangeError(`temporal layer id out of range: ${t}`)
  const n = c.data.length
  if (n === 0) throw new FrameError('malformed', 'empty video frame')
  if (n > maxFrameBytes) throw new FrameError('oversize', `video frame of ${n} bytes exceeds ${maxFrameBytes}`, n)
  const lenSize = uvarintSize(n)
  const out = new Uint8Array(lenSize + 5 + n)
  const off = writeUvarint(out, 0, n)
  out[off] = (c.key ? VIDEO_FLAG_KEY : 0) | (t << 1)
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
  const b = await fr.readBytes(9)
  return { shareId: readU32(b, 0), layer: b[4]!, gop: readU32(b, 5) }
}

/** The rest of a 0x14 header after its kind byte. Throws FrameError. */
export async function readVideoDownHeader(fr: FrameReader): Promise<VideoDownHeader> {
  const sender = await readUvarint32(fr)
  if (sender === null) throw new FrameError('truncated', 'stream ended inside the header')
  const b = await fr.readBytes(9)
  return { sender, shareId: readU32(b, 0), layer: b[4]!, gop: readU32(b, 5) }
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
  return { key: (flags & VIDEO_FLAG_KEY) !== 0, temporal: (flags & VIDEO_FLAGS_TEMPORAL) >> 1, tsUs: readU32(head, 1), data }
}
