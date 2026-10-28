import { describe, expect, it } from 'vitest'
import { FrameError, FrameReader } from '../net/framing'
import { toHex } from '../net/identity'
import {
  DEFAULT_MAX_FRAME_BYTES,
  HARD_MAX_FRAME_BYTES,
  encodeVideoChunk,
  encodeVideoDownHeader,
  encodeVideoUpHeader,
  frameLimit,
  readVideoChunk,
  readVideoDownHeader,
  readVideoUpHeader,
} from './framing'

/** A FrameReader over bytes delivered in chunks of `split` bytes. */
function reader(bytes: Uint8Array, split = 3): FrameReader {
  let off = 0
  return new FrameReader(
    new ReadableStream<Uint8Array>({
      pull(c) {
        if (off >= bytes.length) {
          c.close()
          return
        }
        c.enqueue(bytes.slice(off, off + split))
        off += split
      },
    }),
  )
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

async function rejects(p: Promise<unknown>, kind: string): Promise<void> {
  const e = await p.then(
    () => null,
    (e: unknown) => e,
  )
  expect(e).toBeInstanceOf(FrameError)
  expect((e as FrameError).kind).toBe(kind)
}

describe('video framing: headers', () => {
  it('has the documented 0x04 layout', () => {
    expect(toHex(encodeVideoUpHeader({ shareId: 0x01020304, layer: 1, gop: 7 }))).toBe('04' + '01020304' + '01' + '00000007')
  })

  it('has the documented 0x14 layout', () => {
    expect(toHex(encodeVideoDownHeader({ sender: 300, shareId: 9, layer: 2, gop: 0xffffffff }))).toBe('14' + 'ac02' + '00000009' + '02' + 'ffffffff')
  })

  it('reads headers back after the kind byte', async () => {
    const up = encodeVideoUpHeader({ shareId: 5, layer: 1, gop: 6 })
    expect(await readVideoUpHeader(reader(up.subarray(1)))).toEqual({ shareId: 5, layer: 1, gop: 6 })
    const down = encodeVideoDownHeader({ sender: 42, shareId: 5, layer: 255, gop: 6 })
    expect(await readVideoDownHeader(reader(down.subarray(1), 1))).toEqual({ sender: 42, shareId: 5, layer: 255, gop: 6 })
  })

  it('rejects truncated and malformed headers', async () => {
    await rejects(readVideoDownHeader(reader(new Uint8Array(0))), 'truncated')
    await rejects(readVideoDownHeader(reader(Uint8Array.of(1, 0, 0, 0))), 'truncated')
    // The old (v1) header, without the layer byte, is one byte short.
    await rejects(readVideoDownHeader(reader(Uint8Array.of(1, 0, 0, 0, 1, 0, 0, 0, 2))), 'truncated')
    await rejects(readVideoDownHeader(reader(Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x80, 0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0))), 'malformed')
    await rejects(readVideoDownHeader(reader(Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0x7f, 0, 0, 0, 0, 0, 0, 0, 0, 0))), 'malformed') // > u32
  })

  it('range-checks header fields', () => {
    expect(() => encodeVideoUpHeader({ shareId: -1, layer: 0, gop: 0 })).toThrow(RangeError)
    expect(() => encodeVideoUpHeader({ shareId: 1, layer: 0, gop: 2 ** 32 })).toThrow(RangeError)
    expect(() => encodeVideoUpHeader({ shareId: 1, layer: 256, gop: 0 })).toThrow(RangeError)
    expect(() => encodeVideoDownHeader({ sender: 1, shareId: 1, layer: -1, gop: 0 })).toThrow(RangeError)
  })
})

describe('video framing: frames', () => {
  it('has the documented layout (n counts only the VP9 bytes)', () => {
    const f = encodeVideoChunk({ key: true, tsUs: 0x0a0b0c0d, data: Uint8Array.of(0xaa, 0xbb) })
    expect(toHex(f)).toBe('02' + '01' + '0a0b0c0d' + 'aabb')
    expect(encodeVideoChunk({ key: false, tsUs: 0, data: new Uint8Array(200) }).subarray(0, 3)).toEqual(Uint8Array.of(0xc8, 0x01, 0))
  })

  it('carries the temporal layer id in flag bits 0x06', async () => {
    for (const t of [0, 1, 2, 3]) {
      const f = encodeVideoChunk({ key: false, temporal: t, tsUs: 5, data: Uint8Array.of(9) })
      expect(f[1]).toBe(t << 1)
      expect(await readVideoChunk(reader(f))).toEqual({ key: false, temporal: t, tsUs: 5, data: Uint8Array.of(9) })
    }
    // K together with T is read as sent (the GOP checker rejects it), but never written.
    expect(await readVideoChunk(reader(Uint8Array.of(1, 0x05, 0, 0, 0, 0, 0xaa)))).toMatchObject({ key: true, temporal: 2 })
    expect(() => encodeVideoChunk({ key: true, temporal: 1, tsUs: 0, data: Uint8Array.of(1) })).toThrow(RangeError)
    expect(() => encodeVideoChunk({ key: false, temporal: 4, tsUs: 0, data: Uint8Array.of(1) })).toThrow(RangeError)
  })

  it('round trips a GOP split at any chunk boundary', async () => {
    const frames = [
      { key: true, temporal: 0, tsUs: 0, data: new Uint8Array(300).fill(1) },
      { key: false, temporal: 2, tsUs: 33_333, data: Uint8Array.of(2) },
      { key: false, temporal: 1, tsUs: 66_666, data: new Uint8Array(129).fill(3) },
    ]
    const bytes = concat(...frames.map((f) => encodeVideoChunk(f)))
    for (const split of [1, 2, 7, 1000]) {
      const fr = reader(bytes, split)
      for (const f of frames) expect(await readVideoChunk(fr)).toEqual(f)
      expect(await readVideoChunk(fr)).toBeNull()
    }
  })

  it('enforces the frame limit before reading the body', async () => {
    expect(() => encodeVideoChunk({ key: false, tsUs: 0, data: new Uint8Array(11) }, 10)).toThrow(FrameError)
    const big = encodeVideoChunk({ key: false, tsUs: 0, data: new Uint8Array(11) })
    // Only the length and flags are present: the limit fires without waiting for 11 bytes.
    await rejects(readVideoChunk(reader(big.subarray(0, 3)), 10), 'oversize')
    expect(await readVideoChunk(reader(big), 11)).not.toBeNull()
  })

  it('rejects empty frames, reserved flags, bad lengths and truncation', async () => {
    expect(() => encodeVideoChunk({ key: true, tsUs: 0, data: new Uint8Array(0) })).toThrow(FrameError)
    await rejects(readVideoChunk(reader(Uint8Array.of(0, 1, 0, 0, 0, 0))), 'malformed')
    for (const flags of [0x08, 0x10, 0x80, 0xff]) {
      await rejects(readVideoChunk(reader(Uint8Array.of(1, flags, 0, 0, 0, 0, 0xaa))), 'malformed')
    }
    await rejects(readVideoChunk(reader(Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x80, 0x01))), 'malformed')
    await rejects(readVideoChunk(reader(Uint8Array.of(0x80))), 'truncated')
    await rejects(readVideoChunk(reader(Uint8Array.of(2, 1, 0, 0))), 'truncated')
    await rejects(readVideoChunk(reader(Uint8Array.of(2, 1, 0, 0, 0, 0, 0xaa))), 'truncated')
    expect(() => encodeVideoChunk({ key: false, tsUs: 2 ** 32, data: Uint8Array.of(1) })).toThrow(RangeError)
  })

  it('caps the configured limit', () => {
    expect(frameLimit(0)).toBe(DEFAULT_MAX_FRAME_BYTES)
    expect(frameLimit(undefined)).toBe(DEFAULT_MAX_FRAME_BYTES)
    expect(frameLimit(5000)).toBe(5000)
    expect(frameLimit(2 ** 31)).toBe(HARD_MAX_FRAME_BYTES)
  })
})
