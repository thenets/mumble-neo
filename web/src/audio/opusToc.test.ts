import { describe, expect, it } from 'vitest'
import { isVoicePacket, MAX_OPUS_PACKET, opusDurationTenths } from './opusToc'

// The same vectors as the server's internal/opus TestDuration.
describe('opusDurationTenths', () => {
  const cases: [string, number[], number][] = [
    ['empty', [], -1],
    ['SILK WB 20ms', [9 << 3, 1, 2], 200],
    ['SILK WB 10ms', [8 << 3, 1], 100],
    ['SILK WB 60ms', [11 << 3, 1], 600],
    ['CELT FB 2.5ms', [28 << 3, 1], 25],
    ['CELT FB 20ms toc only', [31 << 3], 200],
    ['code 1 even body', [(18 << 3) | 1, 1, 2], 200],
    ['code 1 odd body', [(18 << 3) | 1, 1, 2, 3], -1],
    ['code 2', [(18 << 3) | 2, 1, 2], 200],
    ['code 2 no length', [(18 << 3) | 2], -1],
    ['code 3 no count', [(18 << 3) | 3], -1],
    ['code 3 zero count', [(18 << 3) | 3, 0], -1],
    ['code 3 four 5ms', [(17 << 3) | 3, 4], 200],
    ['code 3 two 60ms', [(11 << 3) | 3, 2], 1200],
    ['code 3 three 60ms (too long)', [(11 << 3) | 3, 3], -1],
    ['stereo bit ignored', [(31 << 3) | 4], 200],
  ]
  for (const [name, bytes, want] of cases) {
    it(name, () => expect(opusDurationTenths(new Uint8Array(bytes))).toBe(want))
  }
})

describe('isVoicePacket', () => {
  it('takes one 20 ms packet only', () => {
    expect(isVoicePacket(new Uint8Array([31 << 3, 1, 2]))).toBe(true)
    expect(isVoicePacket(new Uint8Array([30 << 3, 1]))).toBe(false)
    expect(isVoicePacket(new Uint8Array([11 << 3, 1]))).toBe(false)
    expect(isVoicePacket(new Uint8Array(0))).toBe(false)
  })

  it('refuses a 20 ms packet over the size limit', () => {
    const p = new Uint8Array(MAX_OPUS_PACKET + 1)
    p[0] = 31 << 3
    expect(isVoicePacket(p)).toBe(false)
    expect(isVoicePacket(p.subarray(0, MAX_OPUS_PACKET))).toBe(true)
  })
})
