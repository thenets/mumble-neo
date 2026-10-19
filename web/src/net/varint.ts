// Unsigned LEB128 varints (protobuf's uvarint), as used by control framing,
// the s->c datagram sender field and the auth transcript.
//
// Pure module: no DOM, Worker or worklet globals (compiles under all three
// tsconfig projects).

/** Largest value encodeUvarint accepts (Number.MAX_SAFE_INTEGER). */
export const MAX_UVARINT53 = Number.MAX_SAFE_INTEGER
export const MAX_UVARINT32 = 0xffffffff

/** Bytes needed to encode n. */
export function uvarintSize(n: number): number {
  let size = 1
  while (n >= 0x80) {
    n = Math.floor(n / 128)
    size++
  }
  return size
}

/**
 * Write n at buf[offset...] and return the offset after it. The caller makes
 * sure there is room (uvarintSize(n) bytes).
 */
export function writeUvarint(buf: Uint8Array, offset: number, n: number): number {
  if (!Number.isInteger(n) || n < 0 || n > MAX_UVARINT53) {
    throw new RangeError(`uvarint out of range: ${n}`)
  }
  while (n >= 0x80) {
    buf[offset++] = (n % 128) | 0x80
    n = Math.floor(n / 128)
  }
  buf[offset++] = n
  return offset
}

/** Encode n (0 .. 2^53-1) as a fresh Uint8Array. */
export function encodeUvarint(n: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(uvarintSize(n))
  writeUvarint(out, 0, n)
  return out
}

/**
 * Result of decodeUvarint. size > 0: value is valid and used size bytes.
 * size === 0: the input ended inside the varint (need more bytes).
 * size < 0: the varint is malformed or exceeds the requested width.
 */
export interface UvarintResult {
  value: number
  size: number
}

export const UVARINT_SHORT = 0
export const UVARINT_OVERFLOW = -1

/**
 * Decode a uvarint at buf[offset...] that must fit in `bits` bits (32 or 53).
 * Non-minimal encodings (trailing 0x80 0x00) are accepted, like protobuf;
 * anything longer than the width allows, or a value above 2^bits - 1, is an
 * overflow.
 */
export function decodeUvarint(buf: Uint8Array, offset = 0, bits: 32 | 53 = 53): UvarintResult {
  const maxBytes = bits === 32 ? 5 : 8
  const max = bits === 32 ? MAX_UVARINT32 : MAX_UVARINT53
  let value = 0
  let mul = 1
  for (let i = 0; i < maxBytes; i++) {
    const p = offset + i
    if (p >= buf.length) return { value: 0, size: UVARINT_SHORT }
    const b = buf[p]!
    value += (b & 0x7f) * mul
    if (b < 0x80) {
      if (value > max) return { value: 0, size: UVARINT_OVERFLOW }
      return { value, size: i + 1 }
    }
    mul *= 128
  }
  return { value: 0, size: UVARINT_OVERFLOW }
}
