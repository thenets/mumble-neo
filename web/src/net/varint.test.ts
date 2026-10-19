import { describe, expect, it } from 'vitest'
import { BinaryWriter } from '@bufbuild/protobuf/wire'
import { MAX_UVARINT53, UVARINT_OVERFLOW, UVARINT_SHORT, decodeUvarint, encodeUvarint, uvarintSize } from './varint'

describe('varint', () => {
  const cases: [number, number[]][] = [
    [0, [0x00]],
    [1, [0x01]],
    [127, [0x7f]],
    [128, [0x80, 0x01]],
    [300, [0xac, 0x02]],
    [16383, [0xff, 0x7f]],
    [16384, [0x80, 0x80, 0x01]],
    [0xffffffff, [0xff, 0xff, 0xff, 0xff, 0x0f]],
  ]
  it.each(cases)('encodes %d', (n, bytes) => {
    expect([...encodeUvarint(n)]).toEqual(bytes)
    expect(uvarintSize(n)).toBe(bytes.length)
    expect(decodeUvarint(Uint8Array.from(bytes), 0, 32)).toEqual({ value: n, size: bytes.length })
  })

  it('matches protobuf-es for u32', () => {
    for (const n of [0, 5, 200, 70000, 2 ** 28, 2 ** 31, 0xffffffff]) {
      const w = new BinaryWriter().uint32(n).finish()
      expect([...encodeUvarint(n)]).toEqual([...w])
    }
  })

  it('round trips u53', () => {
    for (const n of [2 ** 32, 2 ** 40 + 7, 2 ** 52, MAX_UVARINT53]) {
      const b = encodeUvarint(n)
      expect(decodeUvarint(b, 0, 53)).toEqual({ value: n, size: b.length })
    }
  })

  it('reads at an offset', () => {
    expect(decodeUvarint(Uint8Array.of(9, 9, 0xac, 0x02, 7), 2)).toEqual({ value: 300, size: 2 })
  })

  it('reports short input', () => {
    expect(decodeUvarint(Uint8Array.of(0x80), 0, 32).size).toBe(UVARINT_SHORT)
    expect(decodeUvarint(new Uint8Array(0), 0, 32).size).toBe(UVARINT_SHORT)
  })

  it('reports overflow', () => {
    expect(decodeUvarint(Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0x1f), 0, 32).size).toBe(UVARINT_OVERFLOW)
    expect(decodeUvarint(Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x80, 0x01), 0, 32).size).toBe(UVARINT_OVERFLOW)
    expect(decodeUvarint(new Uint8Array(9).fill(0xff), 0, 53).size).toBe(UVARINT_OVERFLOW)
    expect(decodeUvarint(encodeUvarint(2 ** 32), 0, 32).size).toBe(UVARINT_OVERFLOW)
  })

  it('rejects bad input to encode', () => {
    expect(() => encodeUvarint(-1)).toThrow(RangeError)
    expect(() => encodeUvarint(1.5)).toThrow(RangeError)
    expect(() => encodeUvarint(2 ** 53)).toThrow(RangeError)
  })
})
