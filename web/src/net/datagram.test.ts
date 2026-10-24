import { describe, expect, it } from 'vitest'
import { fromHex, toHex } from './identity'
import {
  CONTEXT_LOOPBACK,
  CONTEXT_WHISPER,
  contextName,
  datagramType,
  decodeClientShareAudio,
  decodeClientVoice,
  decodePing,
  decodeServerShareAudio,
  decodeServerVoice,
  encodeClientShareAudio,
  encodeClientVoice,
  encodePing,
  encodeServerShareAudio,
  encodeServerVoice,
  seqAdd,
  seqBefore,
  seqCompare,
  seqDiff,
} from './datagram'

const hex = toHex

/** A sealed position: 28 opaque bytes (docs/e2ee.md). */
const SEALED = Uint8Array.from({ length: 28 }, (_, i) => 0x40 + i)

describe('datagram: c->s voice', () => {
  it('has the documented layout', () => {
    const d = encodeClientVoice({ target: 5, seq: 0x1234, terminator: false, body: Uint8Array.of(0xaa, 0xbb) })
    expect(hex(d)).toBe('00' + '05' + '1234' + 'aabb')
  })

  it('sets T and P and carries the 28-byte sealed position before the body', () => {
    const d = encodeClientVoice({ target: 31, seq: 2, terminator: true, pos: SEALED, body: Uint8Array.of(0xee) })
    expect(d[0]).toBe(0x03)
    expect(hex(d.subarray(4, 32))).toBe(hex(SEALED))
    expect(hex(d.subarray(32))).toBe('ee')
    expect(() => encodeClientVoice({ target: 0, seq: 0, terminator: false, pos: new Uint8Array(12), body: new Uint8Array(0) })).toThrow(RangeError)
  })

  it('round trips', () => {
    const v = { target: 0, seq: 65535, terminator: true, pos: SEALED, body: Uint8Array.of(1, 2, 3) }
    const back = decodeClientVoice(encodeClientVoice(v))!
    expect(back).toMatchObject({ target: 0, seq: 65535, terminator: true })
    expect(back.pos).toEqual(SEALED)
    expect(back.body).toEqual(v.body)
  })

  it('wraps seq and rejects bad targets', () => {
    expect(decodeClientVoice(encodeClientVoice({ target: 1, seq: 65538, terminator: false, body: new Uint8Array(0) }))!.seq).toBe(2)
    expect(() => encodeClientVoice({ target: 32, seq: 0, terminator: false, body: new Uint8Array(0) })).toThrow(RangeError)
  })
})

describe('datagram: s->c voice', () => {
  it('has the documented layout', () => {
    const d = encodeServerVoice({ context: CONTEXT_WHISPER, sender: 300, seq: 0xfffe, terminator: false, body: Uint8Array.of(9) })
    expect(hex(d)).toBe('00' + '02' + 'ac02' + 'fffe' + '09')
  })

  it('decodes a hand-built frame with position', () => {
    const d = fromHex('02' + '1f' + '07' + '0010' + hex(SEALED) + 'beef')
    const v = decodeServerVoice(d)!
    expect(v).toMatchObject({ context: CONTEXT_LOOPBACK, sender: 7, seq: 16, terminator: false })
    expect(v.pos).toEqual(SEALED)
    expect(hex(v.body)).toBe('beef')
    expect(contextName(v.context)).toBe('loopback')
  })

  it('round trips', () => {
    for (const sender of [1, 127, 128, 70000, 0xffffffff]) {
      const v = { context: 3, sender, seq: 42, terminator: true, body: Uint8Array.of(5, 6) }
      const back = decodeServerVoice(encodeServerVoice(v))!
      expect(back).toMatchObject({ context: 3, sender, seq: 42, terminator: true })
      expect(back.pos).toBeUndefined()
      expect(back.body).toEqual(v.body)
    }
  })

  it('rejects malformed input', () => {
    const good = encodeServerVoice({ context: 0, sender: 1, seq: 1, terminator: false, pos: SEALED, body: new Uint8Array(0) })
    expect(decodeServerVoice(good)).not.toBeNull()
    expect(decodeServerVoice(new Uint8Array(0))).toBeNull()
    expect(decodeServerVoice(Uint8Array.of(0, 0, 1, 0))).toBeNull() // short seq
    expect(decodeServerVoice(good.subarray(0, good.length - 1))).toBeNull() // short position
    expect(decodeServerVoice(Uint8Array.of(0x04, 0, 1, 0, 0))).toBeNull() // reserved flag
    expect(decodeServerVoice(Uint8Array.of(0x08, 0, 1, 0, 0))).toBeNull() // reserved flag
    expect(decodeServerVoice(Uint8Array.of(0x10, 0, 1, 0, 0))).toBeNull() // ping type
    expect(decodeServerVoice(Uint8Array.of(0x00, 4, 1, 0, 0))).toBeNull() // unknown context
    expect(decodeServerVoice(Uint8Array.of(0x00, 0, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01, 0, 0))).toBeNull() // varint overflow
    expect(decodeServerVoice(Uint8Array.of(0x00, 0, 0x80, 0x80))).toBeNull() // truncated varint
    expect(decodeClientVoice(Uint8Array.of(0, 0, 0))).toBeNull()
    expect(decodeClientVoice(Uint8Array.of(0, 40, 0, 0))).toBeNull()
    expect(decodeClientVoice(Uint8Array.of(2, 0, 0, 0, 1))).toBeNull()
  })

  it('fuzz: random bytes never throw', () => {
    let s = 1
    for (let i = 0; i < 5000; i++) {
      const len = i % 40
      const b = new Uint8Array(len)
      for (let j = 0; j < len; j++) b[j] = (s = (s * 1103515245 + 12345) >>> 0) >>> 24
      expect(() => {
        decodeServerVoice(b)
        decodeClientVoice(b)
        decodePing(b)
      }).not.toThrow()
    }
  })
})

describe('datagram: share audio (type 2)', () => {
  it('has the documented c->s layout', () => {
    const d = encodeClientShareAudio({ seq: 0x1234, terminator: false, body: Uint8Array.of(0xaa) })
    expect(hex(d)).toBe('20' + '1234' + 'aa')
    expect(datagramType(d)).toBe(2)
    expect(encodeClientShareAudio({ seq: 1, terminator: true, body: new Uint8Array(0) })[0]).toBe(0x21)
  })

  it('has the documented s->c layout', () => {
    const d = encodeServerShareAudio({ sender: 300, seq: 0xbeef, terminator: true, body: Uint8Array.of(1, 2) })
    expect(hex(d)).toBe('21' + 'ac02' + 'beef' + '0102')
  })

  it('round trips both directions', () => {
    const c = decodeClientShareAudio(encodeClientShareAudio({ seq: 65535, terminator: true, body: Uint8Array.of(9, 8) }))!
    expect(c).toMatchObject({ seq: 65535, terminator: true })
    expect(c.body).toEqual(Uint8Array.of(9, 8))
    const s = decodeServerShareAudio(encodeServerShareAudio({ sender: 7, seq: 2, terminator: false, body: Uint8Array.of(5) }))!
    expect(s).toMatchObject({ sender: 7, seq: 2, terminator: false })
    expect(s.body).toEqual(Uint8Array.of(5))
  })

  it('rejects malformed share audio', () => {
    expect(decodeServerShareAudio(Uint8Array.of(0x20, 1, 0))).toBeNull() // short seq
    expect(decodeServerShareAudio(Uint8Array.of(0x22, 1, 0, 0))).toBeNull() // P is reserved here
    expect(decodeServerShareAudio(Uint8Array.of(0x24, 1, 0, 0))).toBeNull()
    expect(decodeServerShareAudio(Uint8Array.of(0x28, 1, 0, 0))).toBeNull()
    expect(decodeServerShareAudio(Uint8Array.of(0x00, 0, 1, 0, 0))).toBeNull() // voice type
    expect(decodeServerShareAudio(Uint8Array.of(0x20, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01, 0, 0))).toBeNull() // varint overflow
    expect(decodeServerShareAudio(Uint8Array.of(0x20, 0x80, 0x80, 0x80))).toBeNull() // truncated varint
    expect(decodeClientShareAudio(Uint8Array.of(0x20, 0))).toBeNull()
    expect(decodeClientShareAudio(Uint8Array.of(0x22, 0, 0))).toBeNull()
    expect(decodeClientShareAudio(Uint8Array.of(0x10, 0, 0))).toBeNull()
  })
})

describe('datagram: ping', () => {
  it('has the documented layout and round trips', () => {
    const t = 1_700_000_000_123_456
    const d = encodePing(t)
    expect(d.length).toBe(9)
    expect(d[0]).toBe(0x10)
    expect(hex(d.subarray(1))).toBe(t.toString(16).padStart(16, '0'))
    expect(decodePing(d)).toBe(t)
    expect(datagramType(d)).toBe(1)
  })

  it('rejects malformed pings', () => {
    expect(decodePing(new Uint8Array(8))).toBeNull()
    expect(decodePing(Uint8Array.of(0x11, 0, 0, 0, 0, 0, 0, 0, 1))).toBeNull()
    expect(decodePing(new Uint8Array(10).fill(0x10))).toBeNull()
    expect(decodePing(Uint8Array.of(0x10, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff))).toBeNull()
    expect(() => encodePing(-1)).toThrow(RangeError)
    expect(datagramType(new Uint8Array(0))).toBe(-1)
  })
})

describe('seq serial arithmetic', () => {
  it('compares across the wrap', () => {
    expect(seqBefore(65534, 2)).toBe(true)
    expect(seqBefore(2, 65534)).toBe(false)
    expect(seqCompare(10, 10)).toBe(0)
    expect(seqCompare(0, 32768)).toBe(0)
    expect(seqCompare(32768, 0)).toBe(0)
    expect(seqCompare(0, 32767)).toBe(-1)
    expect(seqCompare(0, 32769)).toBe(1)
    expect(seqCompare(65535, 0)).toBe(-1)
  })

  it('diffs and adds with wrap', () => {
    expect(seqDiff(65534, 2)).toBe(4)
    expect(seqDiff(2, 65534)).toBe(-4)
    expect(seqDiff(0, 32768)).toBe(-32768)
    expect(seqAdd(65535, 2)).toBe(1)
  })
})
