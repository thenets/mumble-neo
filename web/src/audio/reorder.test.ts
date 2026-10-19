import { describe, expect, it } from 'vitest'
import { HOLD_MS, Reorder, seqDiff, type ReorderEvent } from './reorder'

const P = new Uint8Array([1, 2, 3])
const EMPTY = new Uint8Array(0)

function setup() {
  const out: ReorderEvent[] = []
  const r = new Reorder((e) => out.push(e))
  const push = (seq: number, at = 0, terminator = false, payload = P) =>
    r.push({ seq: seq & 0xffff, payload, terminator }, at)
  /** Compact trace: frame 4 -> 'f4', lost 6 -> 'l6', 'end', spurt 8 -> 's8'. */
  const trace = () =>
    out.map((e) => (e.t === 'frame' ? `f${e.seq}` : e.t === 'lost' ? `l${e.seq}` : e.t === 'spurt' ? `s${e.seq}` : 'end'))
  return { r, out, push, trace }
}

describe('seqDiff', () => {
  it('is RFC 1982 serial arithmetic on u16', () => {
    expect(seqDiff(0, 2)).toBe(2)
    expect(seqDiff(2, 0)).toBe(-2)
    expect(seqDiff(65534, 0)).toBe(2)
    expect(seqDiff(0, 65534)).toBe(-2)
  })
})

describe('Reorder', () => {
  it('passes in-order packets straight through', () => {
    const { push, trace } = setup()
    for (let s = 100; s < 110; s += 2) push(s)
    expect(trace()).toEqual(['s100', 'f100', 'f102', 'f104', 'f106', 'f108'])
  })

  it('drops duplicates and late packets', () => {
    const { r, push, trace } = setup()
    push(0)
    push(2)
    push(2) // dup
    push(4)
    push(0) // dup
    expect(trace()).toEqual(['s0', 'f0', 'f2', 'f4'])
    expect(r.stats.dup).toBe(2)
    // 6 lost (released by hold), then 6 arrives late.
    push(8, 0)
    r.poll(HOLD_MS)
    push(6, HOLD_MS + 1)
    expect(trace()).toEqual(['s0', 'f0', 'f2', 'f4', 'l6', 'f8'])
    expect(r.stats.late).toBe(1)
  })

  it('fixes a swap without loss', () => {
    const { r, push, trace } = setup()
    push(0, 0)
    push(4, 1)
    push(2, 2)
    push(6, 3)
    expect(trace()).toEqual(['s0', 'f0', 'f2', 'f4', 'f6'])
    expect(r.stats.lost).toBe(0)
    expect(r.deadline()).toBeNull()
  })

  it('declares a gap lost after HOLD_MS', () => {
    const { r, push, trace } = setup()
    push(0, 0)
    push(4, 10)
    expect(trace()).toEqual(['s0', 'f0'])
    expect(r.deadline()).toBe(10 + HOLD_MS)
    r.poll(10 + HOLD_MS - 1)
    expect(trace()).toEqual(['s0', 'f0'])
    r.poll(10 + HOLD_MS)
    expect(trace()).toEqual(['s0', 'f0', 'l2', 'f4'])
  })

  it('declares a gap lost once two later packets are held', () => {
    const { push, trace } = setup()
    push(0, 0)
    push(4, 1)
    push(6, 2)
    expect(trace()).toEqual(['s0', 'f0', 'l2', 'f4', 'f6'])
  })

  it('marks every frame of a burst loss', () => {
    const { r, push, trace } = setup()
    push(0)
    push(2)
    push(12)
    push(14)
    expect(trace()).toEqual(['s0', 'f0', 'f2', 'l4', 'l6', 'l8', 'l10', 'f12', 'f14'])
    expect(r.stats.lost).toBe(4)
  })

  it('wraps at 16 bits', () => {
    const { r, push, trace } = setup()
    push(65532)
    push(65534)
    push(2) // 0 missing
    push(0) // arrives late but within hold: swap
    push(4)
    expect(trace()).toEqual(['s65532', 'f65532', 'f65534', 'f0', 'f2', 'f4'])
    expect(r.stats.lost).toBe(0)
    expect(r.stats.late).toBe(0)
  })

  it('starts a new spurt on a jump of more than ten frames', () => {
    const { r, push, trace } = setup()
    push(0)
    push(2)
    push(500)
    push(502)
    push(40000) // backwards in serial terms too far: also a new spurt
    expect(trace()).toEqual(['s0', 'f0', 'f2', 's500', 'f500', 'f502', 's40000', 'f40000'])
    expect(r.stats.spurts).toBe(3)
    expect(r.stats.lost).toBe(0)
  })

  it('ends on a terminator and resets for the next spurt', () => {
    const { r, push, trace } = setup()
    push(10)
    push(12)
    push(14, 0, true, EMPTY)
    push(14, 20, true, EMPTY) // the repeated terminator
    push(12, 21) // straggler
    push(9000, 30) // next spurt, any value
    push(9002, 31)
    expect(trace()).toEqual(['s10', 'f10', 'f12', 'end', 's9000', 'f9000', 'f9002'])
    expect(r.stats.dup).toBe(2)
  })

  it('a terminator with audio emits its frame first', () => {
    const { push, trace } = setup()
    push(0)
    push(2, 0, true)
    expect(trace()).toEqual(['s0', 'f0', 'f2', 'end'])
  })

  it('a terminator held behind a gap still ends the spurt', () => {
    const { r, push, trace } = setup()
    push(0, 0)
    push(4, 1, true, EMPTY)
    r.poll(1 + HOLD_MS)
    expect(trace()).toEqual(['s0', 'f0', 'l2', 'end'])
  })

  it('reset forgets the spurt', () => {
    const { r, push, trace } = setup()
    push(0)
    r.reset()
    push(2)
    expect(trace()).toEqual(['s0', 'f0', 's2', 'f2'])
  })
})
