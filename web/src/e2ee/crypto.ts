// The primitives of end-to-end encrypted audio (docs/e2ee.md sections 2
// and 3): the agreement key and its signed announcement, pairwise wrap keys,
// sender key wrapping, frame keys, frame sealing and the replay window. The
// Go twin is server/internal/e2ee; both are pinned to
// server/internal/e2ee/testdata/vectors.json.
//
// Every key is a non-extractable CryptoKey except a sender key's 32 raw
// bytes: a recipient holds them only between unwrapping and deriving the
// frame key; a sender keeps its current keys' bytes inside the E2ee object
// (to answer key requests) and zeroes them when the key is retired. They
// are never logged or stored.
//
// Uses only globals common to the DOM and WebWorker libs.

import { toHex } from '../net/identity'

const te = new TextEncoder()

export const KEY_TRANSCRIPT_PREFIX = te.encode('mumble-neo/1 e2ee-key\0')
export const WRAP_INFO_PREFIX = te.encode('mumble-neo/1 e2ee wrap\0')
export const FRAME_INFO_PREFIX = te.encode('mumble-neo/1 e2ee frame\0')
export const SENDER_KEY_AAD_PREFIX = te.encode('mumble-neo/1 e2ee sender-key\0')

/** Uncompressed P-256 point. */
export const DH_PUBLIC_BYTES = 65
export const SENDER_KEY_BYTES = 32
export const NONCE_BYTES = 12
export const TAG_BYTES = 16
/** nonce || ciphertext || tag of a sender key. */
export const WRAPPED_BYTES = NONCE_BYTES + SENDER_KEY_BYTES + TAG_BYTES
/** key_id u32 || counter u32. */
export const BODY_HEADER_BYTES = 8
/** An empty payload's body. */
export const MIN_BODY = BODY_HEADER_BYTES + TAG_BYTES
/** Three float32 and a tag. */
export const SEALED_POSITION_BYTES = 12 + TAG_BYTES
/** Counters this far below the highest accepted one may still arrive. */
export const REPLAY_WINDOW = 256

/** Streams (docs/e2ee.md section 2.3). */
export const STREAM_NORMAL = 0
export const STREAM_LOOPBACK = 31
export const STREAM_SHARE_AUDIO = 32

const DOMAIN_AUDIO = 0
const DOMAIN_POSITION = 1
const MAX_COUNTER = 0xffffffff

const ECDH: EcKeyImportParams = { name: 'ECDH', namedCurve: 'P-256' }
const ECDSA_IMPORT: EcKeyImportParams = { name: 'ECDSA', namedCurve: 'P-256' }
const ECDSA_SIGN: EcdsaParams = { name: 'ECDSA', hash: 'SHA-256' }

type Bytes = Uint8Array<ArrayBuffer>

function concat(...parts: Uint8Array[]): Bytes {
  let n = 0
  for (const p of parts) n += p.length
  const out = new Uint8Array(n)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

function u32(v: number): Uint8Array {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setUint32(0, v >>> 0, false)
  return b
}

function u16(v: number): Uint8Array {
  const b = new Uint8Array(2)
  new DataView(b.buffer).setUint16(0, v & 0xffff, false)
  return b
}

export function isValidStream(s: number): boolean {
  return Number.isInteger(s) && ((s >= 0 && s <= 30) || s === STREAM_SHARE_AUDIO)
}

// ─── agreement key ──────────────────────────────────────────────────────────

/** A connection's agreement key: the private half non-extractable. */
export interface AgreementKey {
  privateKey: CryptoKey
  /** 65-byte uncompressed point. */
  publicRaw: Bytes
}

export async function generateAgreementKey(subtle: SubtleCrypto = crypto.subtle): Promise<AgreementKey> {
  const pair = await subtle.generateKey(ECDH, false, ['deriveBits'])
  return { privateKey: pair.privateKey, publicRaw: new Uint8Array(await subtle.exportKey('raw', pair.publicKey)) }
}

/**
 * "mumble-neo/1 e2ee-key\0" || server_id(16) || SHA-256(identity SPKI)(32) || dh_public(65)
 */
export async function keyTranscript(
  serverId: Uint8Array,
  identitySpki: Uint8Array<ArrayBuffer>,
  dhPublic: Uint8Array,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<Bytes> {
  const fp = new Uint8Array(await subtle.digest('SHA-256', identitySpki))
  return concat(KEY_TRANSCRIPT_PREFIX, serverId, fp, dhPublic)
}

/** Import a peer's agreement public key; throws unless it is an uncompressed P-256 point. */
export async function importAgreementPublic(raw: Uint8Array<ArrayBuffer>, subtle: SubtleCrypto = crypto.subtle): Promise<CryptoKey> {
  if (raw.length !== DH_PUBLIC_BYTES || raw[0] !== 0x04) throw new Error('e2ee: agreement key is not an uncompressed P-256 point')
  return subtle.importKey('raw', raw, ECDH, true, [])
}

/**
 * Verify a peer's announcement: its identity SPKI hashes to the fingerprint
 * the roster shows, the signature covers the transcript, and the point
 * imports. Resolves with the imported public key, or null.
 */
export async function verifyAgreementKey(
  k: { dhPublic: Uint8Array<ArrayBuffer>; signature: Uint8Array<ArrayBuffer>; identitySpki: Uint8Array<ArrayBuffer> },
  fingerprint: string,
  serverId: Uint8Array,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<CryptoKey | null> {
  try {
    const fp = new Uint8Array(await subtle.digest('SHA-256', k.identitySpki))
    if (toHex(fp) !== fingerprint) return null
    if (k.signature.length !== 64) return null
    const idKey = await subtle.importKey('spki', k.identitySpki, ECDSA_IMPORT, false, ['verify'])
    const transcript = concat(KEY_TRANSCRIPT_PREFIX, serverId, fp, k.dhPublic)
    if (!(await subtle.verify(ECDSA_SIGN, idKey, k.signature, transcript))) return null
    return await importAgreementPublic(k.dhPublic, subtle)
  } catch {
    return null
  }
}

/** Byte-wise equality (public values only: not constant time). */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

// ─── pairwise wrap keys ─────────────────────────────────────────────────────

/**
 * W(sender→recipient) = HKDF-SHA256(ECDH(mine, peer), salt "", info prefix ||
 * senderPub || recipientPub), as a non-extractable AES-256-GCM key.
 */
export async function deriveWrapKey(
  mine: CryptoKey,
  peer: CryptoKey,
  senderPub: Uint8Array,
  recipientPub: Uint8Array,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<CryptoKey> {
  const z = await subtle.deriveBits({ name: 'ECDH', public: peer }, mine, 256)
  const ikm = await subtle.importKey('raw', z, 'HKDF', false, ['deriveKey'])
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: concat(WRAP_INFO_PREFIX, senderPub, recipientPub) },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

export function senderKeyAad(sender: number, recipient: number, stream: number, keyId: number): Bytes {
  return concat(SENDER_KEY_AAD_PREFIX, u32(sender), u32(recipient), new Uint8Array([stream]), u32(keyId))
}

/** nonce(12) || AES-GCM(W, nonce, senderKey, aad). nonce: random unless a test passes one. */
export async function wrapSenderKey(
  wrapKey: CryptoKey,
  senderKey: Uint8Array<ArrayBuffer>,
  sender: number,
  recipient: number,
  stream: number,
  keyId: number,
  nonce: Uint8Array<ArrayBuffer> = crypto.getRandomValues(new Uint8Array(NONCE_BYTES)),
  subtle: SubtleCrypto = crypto.subtle,
): Promise<Bytes> {
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: senderKeyAad(sender, recipient, stream, keyId) }, wrapKey, senderKey)
  return concat(nonce, new Uint8Array(ct))
}

/** The sender key, or null when the wrapped bytes or any bound field were tampered with. */
export async function unwrapSenderKey(
  wrapKey: CryptoKey,
  wrapped: Uint8Array,
  sender: number,
  recipient: number,
  stream: number,
  keyId: number,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<Bytes | null> {
  if (wrapped.length !== WRAPPED_BYTES) return null
  try {
    const pt = await subtle.decrypt(
      { name: 'AES-GCM', iv: wrapped.slice(0, NONCE_BYTES), additionalData: senderKeyAad(sender, recipient, stream, keyId) },
      wrapKey,
      wrapped.slice(NONCE_BYTES),
    )
    return new Uint8Array(pt)
  } catch {
    return null
  }
}

// ─── frames ─────────────────────────────────────────────────────────────────

/** The frame key of one sender key: HKDF(senderKey, info prefix || sender || stream || keyId). */
export async function deriveFrameKey(
  senderKey: Uint8Array<ArrayBuffer>,
  sender: number,
  stream: number,
  keyId: number,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<CryptoKey> {
  const ikm = await subtle.importKey('raw', senderKey, 'HKDF', false, ['deriveKey'])
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: concat(FRAME_INFO_PREFIX, u32(sender), new Uint8Array([stream]), u32(keyId)) },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

export function frameNonce(domain: number, keyId: number, counter: number): Bytes {
  const n = new Uint8Array(NONCE_BYTES)
  const dv = new DataView(n.buffer)
  n[0] = domain
  dv.setUint32(4, keyId >>> 0, false)
  dv.setUint32(8, counter >>> 0, false)
  return n
}

/** u8 (type<<4 | T) || u32 sender || u16 seq || u32 key_id || u32 counter. */
export function frameAad(type: number, terminator: boolean, sender: number, seq: number, keyId: number, counter: number): Bytes {
  return concat(new Uint8Array([(type << 4) | (terminator ? 1 : 0)]), u32(sender), u16(seq), u32(keyId), u32(counter))
}

/** The clear side of a frame. */
export interface FrameMeta {
  /** Datagram type: 0 voice, 2 share audio. */
  type: number
  terminator: boolean
  sender: number
  seq: number
  keyId: number
  counter: number
}

export interface Position3 {
  x: number
  y: number
  z: number
}

/** body = key_id || counter || AES-GCM(opus); pos (when given) sealed beside it. */
export async function sealFrame(
  frameKey: CryptoKey,
  m: FrameMeta,
  opus: Uint8Array<ArrayBuffer>,
  pos?: Position3,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<{ body: Bytes; pos?: Bytes }> {
  if (!Number.isInteger(m.counter) || m.counter < 0 || m.counter > MAX_COUNTER) throw new RangeError('e2ee: counter out of range')
  const aad = frameAad(m.type, m.terminator, m.sender, m.seq, m.keyId, m.counter)
  const ctP = subtle.encrypt({ name: 'AES-GCM', iv: frameNonce(DOMAIN_AUDIO, m.keyId, m.counter), additionalData: aad }, frameKey, opus)
  let posP: Promise<ArrayBuffer> | undefined
  if (pos) {
    const p = new Uint8Array(12)
    const dv = new DataView(p.buffer)
    dv.setFloat32(0, pos.x, true)
    dv.setFloat32(4, pos.y, true)
    dv.setFloat32(8, pos.z, true)
    posP = subtle.encrypt({ name: 'AES-GCM', iv: frameNonce(DOMAIN_POSITION, m.keyId, m.counter), additionalData: aad }, frameKey, p)
  }
  const body = concat(u32(m.keyId), u32(m.counter), new Uint8Array(await ctP))
  return posP ? { body, pos: new Uint8Array(await posP) } : { body }
}

/** key_id and counter of a body, or null when it is too short to be one. */
export function bodyKey(body: Uint8Array): { keyId: number; counter: number } | null {
  if (body.length < MIN_BODY) return null
  const dv = new DataView(body.buffer, body.byteOffset, body.byteLength)
  return { keyId: dv.getUint32(0, false), counter: dv.getUint32(4, false) }
}

/** Decrypt a body (and a sealed position); null when anything fails to authenticate. */
export async function openFrame(
  frameKey: CryptoKey,
  m: Omit<FrameMeta, 'keyId' | 'counter'>,
  body: Uint8Array,
  sealedPos?: Uint8Array,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<{ opus: Bytes; pos?: Position3; keyId: number; counter: number } | null> {
  const k = bodyKey(body)
  if (!k) return null
  const aad = frameAad(m.type, m.terminator, m.sender, m.seq, k.keyId, k.counter)
  try {
    const opusP = subtle.decrypt(
      { name: 'AES-GCM', iv: frameNonce(DOMAIN_AUDIO, k.keyId, k.counter), additionalData: aad },
      frameKey,
      body.slice(BODY_HEADER_BYTES),
    )
    const posP = sealedPos
      ? subtle.decrypt({ name: 'AES-GCM', iv: frameNonce(DOMAIN_POSITION, k.keyId, k.counter), additionalData: aad }, frameKey, sealedPos.slice())
      : undefined
    // Both awaited together: a position that fails while the body is still
    // decrypting must not be left a rejection nobody handles yet.
    const [opusBuf, p] = await Promise.all([opusP, posP])
    const opus = new Uint8Array(opusBuf)
    if (!p) return { opus, keyId: k.keyId, counter: k.counter }
    if (p.byteLength !== 12) return null
    const dv = new DataView(p)
    return { opus, pos: { x: dv.getFloat32(0, true), y: dv.getFloat32(4, true), z: dv.getFloat32(8, true) }, keyId: k.keyId, counter: k.counter }
  } catch {
    return null
  }
}

// ─── replay window ──────────────────────────────────────────────────────────

/** One key's replay window: the highest accepted counter and a bitmap of the REPLAY_WINDOW below it. */
export class ReplayWindow {
  private have = false
  private max = 0
  /** bit d of word d>>5: counter max-d was accepted. */
  private readonly bits = new Uint32Array(REPLAY_WINDOW / 32)

  /** Whether counter may be accepted; records nothing. */
  check(counter: number): boolean {
    if (!this.have || counter > this.max) return true
    const d = this.max - counter
    if (d >= REPLAY_WINDOW) return false
    return (this.bits[d >>> 5]! & (1 << (d & 31))) === 0
  }

  /** Record counter, once its frame authenticated. */
  accept(counter: number): void {
    if (!this.have) {
      this.have = true
      this.max = counter
      this.bits.fill(0)
      this.bits[0] = 1
      return
    }
    if (counter > this.max) {
      this.shift(counter - this.max)
      this.max = counter
      this.bits[0]! |= 1
      return
    }
    const d = this.max - counter
    if (d < REPLAY_WINDOW) this.bits[d >>> 5]! |= 1 << (d & 31)
  }

  private shift(n: number): void {
    if (n >= REPLAY_WINDOW) {
      this.bits.fill(0)
      return
    }
    const words = n >>> 5
    const b = n & 31
    for (let i = this.bits.length - 1; i >= 0; i--) {
      const src = i - words
      let v = src >= 0 ? (this.bits[src]! << b) >>> 0 : 0
      if (b !== 0 && src > 0) v |= this.bits[src - 1]! >>> (32 - b)
      this.bits[i] = v
    }
  }
}
