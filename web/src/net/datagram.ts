// Voice, ping and share audio datagram codecs (docs/protocol.md sections 5
// and 9).
//
//   header byte = type << 4 | flags     type 0 voice, 1 ping, 2 share audio; T 0x1, P 0x2
//   c->s voice: [hdr][target u8][seq u16 BE][pos 3xf32 LE if P][opus]
//   s->c voice: [hdr][context u8][uvarint sender][seq u16 BE][pos if P][opus]
//   ping:       [0x10][client_time_us u64 BE]   (9 bytes, echoed)
//   c->s share audio: [0x20|T][seq u16 BE][opus]
//   s->c share audio: [0x20|T][uvarint sender][seq u16 BE][opus]
//
// Pure module: compiles under the app, worker and worklet projects.

import { decodeUvarint, uvarintSize, writeUvarint } from './varint'

export const DGRAM_TYPE_VOICE = 0
export const DGRAM_TYPE_PING = 1
export const DGRAM_TYPE_SHARE_AUDIO = 2

export const FLAG_TERMINATOR = 0x1
export const FLAG_POSITION = 0x2
const FLAG_RESERVED = 0x4 | 0x8

/** Largest voice datagram; bigger frames use the fallback stream. */
export const MAX_VOICE_DATAGRAM = 1000

/** c->s target byte. */
export const TARGET_NORMAL = 0
export const TARGET_LOOPBACK = 31
export const MAX_VOICE_TARGET = 30

/** s->c context byte. */
export const CONTEXT_NORMAL = 0
export const CONTEXT_SHOUT = 1
export const CONTEXT_WHISPER = 2
export const CONTEXT_LISTEN = 3
export const CONTEXT_LOOPBACK = 31

export type VoiceContextName = 'normal' | 'shout' | 'whisper' | 'listen' | 'loopback'

const CONTEXT_NAMES: Record<number, VoiceContextName> = {
  [CONTEXT_NORMAL]: 'normal',
  [CONTEXT_SHOUT]: 'shout',
  [CONTEXT_WHISPER]: 'whisper',
  [CONTEXT_LISTEN]: 'listen',
  [CONTEXT_LOOPBACK]: 'loopback',
}

/** The context byte's name, or undefined for an unknown value. */
export function contextName(ctx: number): VoiceContextName | undefined {
  return CONTEXT_NAMES[ctx]
}

export interface Position {
  x: number
  y: number
  z: number
}

/** A c->s voice frame. */
export interface OutgoingVoice {
  /** 0 normal, 1..30 VoiceTarget, 31 loopback. */
  target: number
  /** u16, in 10 ms units. */
  seq: number
  /** Last frame of a talk spurt. */
  terminator: boolean
  pos?: Position
  opus: Uint8Array
}

/** A s->c voice frame. */
export interface IncomingVoice {
  context: number
  sender: number
  seq: number
  terminator: boolean
  pos?: Position
  /** A view into the datagram (not a copy). */
  opus: Uint8Array
}

const POS_BYTES = 12

function writePos(dv: DataView, off: number, p: Position): void {
  dv.setFloat32(off, p.x, true)
  dv.setFloat32(off + 4, p.y, true)
  dv.setFloat32(off + 8, p.z, true)
}

function readPos(dv: DataView, off: number): Position {
  return { x: dv.getFloat32(off, true), y: dv.getFloat32(off + 4, true), z: dv.getFloat32(off + 8, true) }
}

function viewOf(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength)
}

function header(v: { terminator: boolean; pos?: Position | undefined }): number {
  return (DGRAM_TYPE_VOICE << 4) | (v.terminator ? FLAG_TERMINATOR : 0) | (v.pos ? FLAG_POSITION : 0)
}

/** Encode a c->s voice frame. Throws RangeError on an out-of-range field. */
export function encodeClientVoice(v: OutgoingVoice): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(v.target) || v.target < 0 || v.target > TARGET_LOOPBACK) {
    throw new RangeError(`voice target out of range: ${v.target}`)
  }
  const posLen = v.pos ? POS_BYTES : 0
  const out = new Uint8Array(4 + posLen + v.opus.length)
  const dv = viewOf(out)
  out[0] = header(v)
  out[1] = v.target
  dv.setUint16(2, v.seq & 0xffff, false)
  if (v.pos) writePos(dv, 4, v.pos)
  out.set(v.opus, 4 + posLen)
  return out
}

/** Decode a c->s voice frame (server side; used by tests). null if malformed. */
export function decodeClientVoice(d: Uint8Array): OutgoingVoice | null {
  if (d.length < 4) return null
  const h = d[0]!
  if (h >> 4 !== DGRAM_TYPE_VOICE || h & FLAG_RESERVED) return null
  const target = d[1]!
  if (target > TARGET_LOOPBACK) return null
  const dv = viewOf(d)
  let off = 4
  const out: OutgoingVoice = { target, seq: dv.getUint16(2, false), terminator: (h & FLAG_TERMINATOR) !== 0, opus: d }
  if (h & FLAG_POSITION) {
    if (d.length < off + POS_BYTES) return null
    out.pos = readPos(dv, off)
    off += POS_BYTES
  }
  out.opus = d.subarray(off)
  return out
}

/** Encode a s->c voice frame (server side; used by tests and fakes). */
export function encodeServerVoice(v: IncomingVoice): Uint8Array<ArrayBuffer> {
  const posLen = v.pos ? POS_BYTES : 0
  const sLen = uvarintSize(v.sender)
  const out = new Uint8Array(2 + sLen + 2 + posLen + v.opus.length)
  const dv = viewOf(out)
  out[0] = header(v)
  out[1] = v.context
  let off = writeUvarint(out, 2, v.sender)
  dv.setUint16(off, v.seq & 0xffff, false)
  off += 2
  if (v.pos) {
    writePos(dv, off, v.pos)
    off += POS_BYTES
  }
  out.set(v.opus, off)
  return out
}

/**
 * Decode a s->c voice frame. null when it is not a voice datagram, has
 * reserved flags set, an unknown context, a bad sender varint or is
 * truncated. opus is a view into d.
 */
export function decodeServerVoice(d: Uint8Array): IncomingVoice | null {
  if (d.length < 5) return null
  const h = d[0]!
  if (h >> 4 !== DGRAM_TYPE_VOICE || h & FLAG_RESERVED) return null
  const context = d[1]!
  if (CONTEXT_NAMES[context] === undefined) return null
  const s = decodeUvarint(d, 2, 32)
  if (s.size <= 0) return null
  let off = 2 + s.size
  if (d.length < off + 2) return null
  const dv = viewOf(d)
  const seq = dv.getUint16(off, false)
  off += 2
  let pos: Position | undefined
  if (h & FLAG_POSITION) {
    if (d.length < off + POS_BYTES) return null
    pos = readPos(dv, off)
    off += POS_BYTES
  }
  const out: IncomingVoice = { context, sender: s.value, seq, terminator: (h & FLAG_TERMINATOR) !== 0, opus: d.subarray(off) }
  if (pos) out.pos = pos
  return out
}

/** A share audio frame (either direction; sender is 0 on c->s). */
export interface ShareAudioFrame {
  /** s->c only: the sharer. */
  sender: number
  /** u16, in 10 ms units. */
  seq: number
  terminator: boolean
  /** A view into the datagram when decoded (not a copy). */
  opus: Uint8Array
}

const SHARE_AUDIO_HDR = DGRAM_TYPE_SHARE_AUDIO << 4
/** Share audio has only T; P (0x2) and 0x4/0x8 are reserved. */
const SHARE_AUDIO_RESERVED = 0x2 | 0x4 | 0x8

/** Encode a c->s share audio frame. */
export function encodeClientShareAudio(v: Omit<ShareAudioFrame, 'sender'>): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(3 + v.opus.length)
  out[0] = SHARE_AUDIO_HDR | (v.terminator ? FLAG_TERMINATOR : 0)
  viewOf(out).setUint16(1, v.seq & 0xffff, false)
  out.set(v.opus, 3)
  return out
}

/** Decode a c->s share audio frame (server side; tests). null if malformed. */
export function decodeClientShareAudio(d: Uint8Array): ShareAudioFrame | null {
  if (d.length < 3) return null
  const h = d[0]!
  if (h >> 4 !== DGRAM_TYPE_SHARE_AUDIO || h & SHARE_AUDIO_RESERVED) return null
  return { sender: 0, seq: viewOf(d).getUint16(1, false), terminator: (h & FLAG_TERMINATOR) !== 0, opus: d.subarray(3) }
}

/** Encode a s->c share audio frame (server side; tests and fakes). */
export function encodeServerShareAudio(v: ShareAudioFrame): Uint8Array<ArrayBuffer> {
  const sLen = uvarintSize(v.sender)
  const out = new Uint8Array(1 + sLen + 2 + v.opus.length)
  out[0] = SHARE_AUDIO_HDR | (v.terminator ? FLAG_TERMINATOR : 0)
  const off = writeUvarint(out, 1, v.sender)
  viewOf(out).setUint16(off, v.seq & 0xffff, false)
  out.set(v.opus, off + 2)
  return out
}

/**
 * Decode a s->c share audio frame. null when it is not type 2, has reserved
 * flags, a bad sender varint or is truncated. opus is a view into d.
 */
export function decodeServerShareAudio(d: Uint8Array): ShareAudioFrame | null {
  if (d.length < 4) return null
  const h = d[0]!
  if (h >> 4 !== DGRAM_TYPE_SHARE_AUDIO || h & SHARE_AUDIO_RESERVED) return null
  const s = decodeUvarint(d, 1, 32)
  if (s.size <= 0) return null
  const off = 1 + s.size
  if (d.length < off + 2) return null
  return { sender: s.value, seq: viewOf(d).getUint16(off, false), terminator: (h & FLAG_TERMINATOR) !== 0, opus: d.subarray(off + 2) }
}

export const PING_DATAGRAM_SIZE = 9

/** [0x10][u64 BE]. timeUs must be a non-negative safe integer. */
export function encodePing(timeUs: number): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(timeUs) || timeUs < 0) throw new RangeError(`ping time out of range: ${timeUs}`)
  const out = new Uint8Array(PING_DATAGRAM_SIZE)
  out[0] = DGRAM_TYPE_PING << 4
  viewOf(out).setBigUint64(1, BigInt(timeUs), false)
  return out
}

/** The echoed client time, or null when d is not a well-formed ping. */
export function decodePing(d: Uint8Array): number | null {
  if (d.length !== PING_DATAGRAM_SIZE || d[0] !== DGRAM_TYPE_PING << 4) return null
  const t = viewOf(d).getBigUint64(1, false)
  return t > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(t)
}

/** The datagram type nibble, or -1 for an empty datagram. */
export function datagramType(d: Uint8Array): number {
  return d.length === 0 ? -1 : d[0]! >> 4
}

/**
 * RFC 1982 serial comparison for u16 sequence numbers: negative when a is
 * before b, positive when after, 0 when equal or exactly 32768 apart
 * (undefined order).
 */
export function seqCompare(a: number, b: number): number {
  const d = (a - b) & 0xffff
  if (d === 0 || d === 0x8000) return 0
  return d < 0x8000 ? 1 : -1
}

/** a strictly before b (serial arithmetic). */
export function seqBefore(a: number, b: number): boolean {
  return seqCompare(a, b) < 0
}

/** Signed distance b - a in the range -32767..32767 (32768 maps to -32768). */
export function seqDiff(a: number, b: number): number {
  const d = (b - a) & 0xffff
  return d >= 0x8000 ? d - 0x10000 : d
}

/** seq + n, wrapped to u16. */
export function seqAdd(seq: number, n: number): number {
  return (seq + n) & 0xffff
}
