// Voice, ping and share audio datagram codecs (docs/protocol.md sections 5,
// 9 and 11).
//
//   header byte = type << 4 | flags     type 0 voice, 1 ping, 2 share audio; T 0x1, P 0x2
//   c->s voice: [hdr][target u8][seq u16 BE][sealed pos 28 if P][body]
//   s->c voice: [hdr][context u8][uvarint sender][seq u16 BE][sealed pos if P][body]
//   ping:       [0x10][client_time_us u64 BE]   (9 bytes, echoed)
//   c->s share audio: [0x20|T][seq u16 BE][body]
//   s->c share audio: [0x20|T][uvarint sender][seq u16 BE][body]
//
// The body and the sealed position are end-to-end encrypted (docs/e2ee.md,
// e2ee/crypto.ts): this module only moves their bytes.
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

/** A positional-audio coordinate in metres (x right, y up, z forward), once decrypted. */
export interface Position {
  x: number
  y: number
  z: number
}

/** Bytes of a sealed position (three float32 encrypted, and the tag). */
export const SEALED_POS_BYTES = 28

/** A c->s voice frame. */
export interface OutgoingVoice {
  /** 0 normal, 1..30 VoiceTarget, 31 loopback. */
  target: number
  /** u16, in 10 ms units. */
  seq: number
  /** Last frame of a talk spurt. */
  terminator: boolean
  /** The sealed position. */
  pos?: Uint8Array
  /** The encrypted frame. */
  body: Uint8Array
}

/** A s->c voice frame. */
export interface IncomingVoice {
  context: number
  sender: number
  seq: number
  terminator: boolean
  /** The sealed position, a view into the datagram. */
  pos?: Uint8Array
  /** The encrypted frame, a view into the datagram (not a copy). */
  body: Uint8Array
}

const POS_BYTES = SEALED_POS_BYTES

function viewOf(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength)
}

function header(v: { terminator: boolean; pos?: Uint8Array | undefined }): number {
  return (DGRAM_TYPE_VOICE << 4) | (v.terminator ? FLAG_TERMINATOR : 0) | (v.pos ? FLAG_POSITION : 0)
}

/** Encode a c->s voice frame. Throws RangeError on an out-of-range field. */
export function encodeClientVoice(v: OutgoingVoice): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(v.target) || v.target < 0 || v.target > TARGET_LOOPBACK) {
    throw new RangeError(`voice target out of range: ${v.target}`)
  }
  if (v.pos && v.pos.length !== POS_BYTES) throw new RangeError(`sealed position of ${v.pos.length} bytes`)
  const posLen = v.pos ? POS_BYTES : 0
  const out = new Uint8Array(4 + posLen + v.body.length)
  const dv = viewOf(out)
  out[0] = header(v)
  out[1] = v.target
  dv.setUint16(2, v.seq & 0xffff, false)
  if (v.pos) out.set(v.pos, 4)
  out.set(v.body, 4 + posLen)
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
  const out: OutgoingVoice = { target, seq: dv.getUint16(2, false), terminator: (h & FLAG_TERMINATOR) !== 0, body: d }
  if (h & FLAG_POSITION) {
    if (d.length < off + POS_BYTES) return null
    out.pos = d.subarray(off, off + POS_BYTES)
    off += POS_BYTES
  }
  out.body = d.subarray(off)
  return out
}

/** Encode a s->c voice frame (server side; used by tests and fakes). */
export function encodeServerVoice(v: IncomingVoice): Uint8Array<ArrayBuffer> {
  const posLen = v.pos ? POS_BYTES : 0
  const sLen = uvarintSize(v.sender)
  const out = new Uint8Array(2 + sLen + 2 + posLen + v.body.length)
  const dv = viewOf(out)
  out[0] = header(v)
  out[1] = v.context
  let off = writeUvarint(out, 2, v.sender)
  dv.setUint16(off, v.seq & 0xffff, false)
  off += 2
  if (v.pos) {
    out.set(v.pos.subarray(0, POS_BYTES), off)
    off += POS_BYTES
  }
  out.set(v.body, off)
  return out
}

/**
 * Decode a s->c voice frame. null when it is not a voice datagram, has
 * reserved flags set, an unknown context, a bad sender varint or is
 * truncated. body and pos are views into d.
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
  let pos: Uint8Array | undefined
  if (h & FLAG_POSITION) {
    if (d.length < off + POS_BYTES) return null
    pos = d.subarray(off, off + POS_BYTES)
    off += POS_BYTES
  }
  const out: IncomingVoice = { context, sender: s.value, seq, terminator: (h & FLAG_TERMINATOR) !== 0, body: d.subarray(off) }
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
  /** The encrypted frame; a view into the datagram when decoded (not a copy). */
  body: Uint8Array
}

const SHARE_AUDIO_HDR = DGRAM_TYPE_SHARE_AUDIO << 4
/** Share audio has only T; P (0x2) and 0x4/0x8 are reserved. */
const SHARE_AUDIO_RESERVED = 0x2 | 0x4 | 0x8

/** Encode a c->s share audio frame. */
export function encodeClientShareAudio(v: Omit<ShareAudioFrame, 'sender'>): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(3 + v.body.length)
  out[0] = SHARE_AUDIO_HDR | (v.terminator ? FLAG_TERMINATOR : 0)
  viewOf(out).setUint16(1, v.seq & 0xffff, false)
  out.set(v.body, 3)
  return out
}

/** Decode a c->s share audio frame (server side; tests). null if malformed. */
export function decodeClientShareAudio(d: Uint8Array): ShareAudioFrame | null {
  if (d.length < 3) return null
  const h = d[0]!
  if (h >> 4 !== DGRAM_TYPE_SHARE_AUDIO || h & SHARE_AUDIO_RESERVED) return null
  return { sender: 0, seq: viewOf(d).getUint16(1, false), terminator: (h & FLAG_TERMINATOR) !== 0, body: d.subarray(3) }
}

/** Encode a s->c share audio frame (server side; tests and fakes). */
export function encodeServerShareAudio(v: ShareAudioFrame): Uint8Array<ArrayBuffer> {
  const sLen = uvarintSize(v.sender)
  const out = new Uint8Array(1 + sLen + 2 + v.body.length)
  out[0] = SHARE_AUDIO_HDR | (v.terminator ? FLAG_TERMINATOR : 0)
  const off = writeUvarint(out, 1, v.sender)
  viewOf(out).setUint16(off, v.seq & 0xffff, false)
  out.set(v.body, off + 2)
  return out
}

/**
 * Decode a s->c share audio frame. null when it is not type 2, has reserved
 * flags, a bad sender varint or is truncated. body is a view into d.
 */
export function decodeServerShareAudio(d: Uint8Array): ShareAudioFrame | null {
  if (d.length < 4) return null
  const h = d[0]!
  if (h >> 4 !== DGRAM_TYPE_SHARE_AUDIO || h & SHARE_AUDIO_RESERVED) return null
  const s = decodeUvarint(d, 1, 32)
  if (s.size <= 0) return null
  const off = 1 + s.size
  if (d.length < off + 2) return null
  return { sender: s.value, seq: viewOf(d).getUint16(off, false), terminator: (h & FLAG_TERMINATOR) !== 0, body: d.subarray(off + 2) }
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
