import { describe, expect, it } from 'vitest'
import { FrameClock } from './clock'

class Frame {
  closed = false
  constructor(readonly id: number) {}
  close() {
    if (this.closed) throw new Error(`frame ${this.id} closed twice`)
    this.closed = true
  }
}

/** A manual clock: timers fire when time is advanced past them, `lateMs` late. */
function sim(lateMs: () => number = () => 0) {
  let now = 0
  let seq = 0
  const timers = new Map<number, { at: number; f: () => void }>()
  return {
    now: () => now,
    setTimer: (f: () => void, ms: number) => {
      const id = ++seq
      timers.set(id, { at: now + ms + lateMs(), f })
      return id
    },
    clearTimer: (h: unknown) => void timers.delete(h as number),
    /** Advance to t, firing timers in order. */
    to(t: number) {
      for (;;) {
        let next: [number, { at: number; f: () => void }] | null = null
        for (const e of timers) if (e[1].at <= t && (!next || e[1].at < next[1].at)) next = e
        if (!next) break
        timers.delete(next[0])
        now = Math.max(now, next[1].at)
        next[1].f()
      }
      now = t
    },
    pending: () => timers.size,
  }
}

function setup(o: { lateMs?: () => number; repeatIdle?: boolean } = {}) {
  const s = sim(o.lateMs)
  const slots: { id: number; slotMs: number; at: number; fresh: boolean }[] = []
  const clock = new FrameClock<Frame>({
    intervalMs: 1000 / 30,
    now: s.now,
    setTimer: s.setTimer,
    clearTimer: s.clearTimer,
    ...(o.repeatIdle !== undefined ? { repeatIdle: o.repeatIdle } : {}),
    onSlot: (f, slotMs, fresh) => {
      if (f.closed) throw new Error('slot got a closed frame')
      slots.push({ id: f.id, slotMs, at: s.now(), fresh })
    },
  })
  return { s, clock, slots }
}

const gaps = (xs: number[]) => xs.slice(1).map((x, i) => x - xs[i]!)

describe('FrameClock', () => {
  it('slots are evenly spaced on a 33.3 ms grid whatever the capture does', () => {
    const { s, clock, slots } = setup()
    // An irregular capture: bursts of frames 3 ms apart, then pauses up to 400 ms.
    const arrivals = [0, 3, 6, 9, 50, 51, 52, 200, 203, 600, 601, 602, 603, 604, 990]
    const made: Frame[] = []
    arrivals.forEach((t, i) => {
      s.to(t)
      const f = new Frame(i)
      made.push(f)
      clock.push(f)
    })
    s.to(1000)
    const times = slots.map((x) => x.slotMs)
    // One slot per 33.3 ms from the first frame on, and nothing else.
    expect(slots.length).toBe(Math.floor(1000 / (1000 / 30)) + 1)
    for (const g of gaps(times)) expect(g).toBeCloseTo(1000 / 30, 6)
    // Each slot is taken at its grid time (the timers are punctual here).
    for (const x of slots) expect(x.at).toBeCloseTo(x.slotMs, 6)
    clock.close()
    expect(made.every((f) => f.closed)).toBe(true)
  })

  it('each slot takes the newest frame; frames replaced before a slot are closed', () => {
    const { s, clock, slots } = setup()
    const f0 = new Frame(0)
    clock.push(f0)
    expect(slots.map((x) => x.id)).toEqual([0])
    s.to(10)
    const f1 = new Frame(1)
    clock.push(f1)
    s.to(20)
    const f2 = new Frame(2)
    clock.push(f2)
    expect(f0.closed && f1.closed).toBe(true)
    expect(f2.closed).toBe(false)
    s.to(34)
    expect(slots.map((x) => [x.id, x.fresh])).toEqual([
      [0, true],
      [2, true],
    ])
    expect(clock.stats.superseded).toBe(1)
    clock.close()
    expect(f2.closed).toBe(true)
  })

  it('repeats the last frame on idle slots, so a still screen still goes out at 30 fps', () => {
    const { s, clock, slots } = setup()
    const f = new Frame(7)
    clock.push(f)
    s.to(1001)
    expect(slots).toHaveLength(31)
    expect(slots.every((x) => x.id === 7)).toBe(true)
    expect(slots.filter((x) => !x.fresh)).toHaveLength(30)
    expect(clock.stats.repeats).toBe(30)
    expect(f.closed).toBe(false)
    clock.close()
    expect(f.closed).toBe(true)
  })

  it('without repeatIdle an idle slot sends nothing', () => {
    const { s, clock, slots } = setup({ repeatIdle: false })
    clock.push(new Frame(1))
    s.to(500)
    expect(slots).toHaveLength(1)
    clock.close()
  })

  it('a late timer takes the slot it fell into and counts the skipped ones: no catch-up burst', () => {
    let late = 0
    const { s, clock, slots } = setup({ lateMs: () => late })
    clock.push(new Frame(1))
    s.to(100)
    const before = slots.length
    // The worker stalls: the next timer fires 120 ms late.
    late = 120
    s.to(260)
    late = 0
    s.to(400)
    const after = slots.slice(before)
    // No two slots closer than half an interval in wall time, and the grid holds.
    for (const g of gaps(slots.map((x) => x.at))) expect(g).toBeGreaterThanOrEqual(1000 / 60 - 1e-6)
    for (const x of slots) expect((x.slotMs / (1000 / 30)) % 1).toBeCloseTo(0, 6)
    expect(clock.stats.missed).toBeGreaterThanOrEqual(3)
    expect(after.length).toBeLessThan((400 - 100) / (1000 / 30))
    clock.close()
  })

  it('a timer that fires a hair early still takes its slot on the grid', () => {
    const { s, clock, slots } = setup({ lateMs: () => -0.5 })
    clock.push(new Frame(1))
    s.to(200)
    for (const g of gaps(slots.map((x) => x.slotMs))) expect(g).toBeCloseTo(1000 / 30, 6)
    expect(clock.stats.missed).toBe(0)
    clock.close()
  })

  it('setInterval changes the cadence from the last slot on', () => {
    const { s, clock, slots } = setup()
    clock.push(new Frame(1))
    s.to(100)
    clock.setInterval(200)
    s.to(1000)
    const g = gaps(slots.map((x) => x.slotMs))
    expect(g.slice(0, 3).every((x) => Math.abs(x - 1000 / 30) < 1e-6)).toBe(true)
    expect(g.slice(3).every((x) => Math.abs(x - 200) < 1e-6)).toBe(true)
    clock.close()
  })

  it('close() stops the timer and closes the frame held; frames pushed after close are closed', () => {
    const { s, clock, slots } = setup()
    const f = new Frame(1)
    clock.push(f)
    clock.close()
    expect(f.closed).toBe(true)
    expect(s.pending()).toBe(0)
    const late = new Frame(2)
    clock.push(late)
    expect(late.closed).toBe(true)
    s.to(500)
    expect(slots).toHaveLength(1)
  })

  it('take() hands the frame over without closing it', () => {
    const { clock } = setup()
    const f = new Frame(1)
    clock.push(f)
    expect(clock.take()).toBe(f)
    clock.close()
    expect(f.closed).toBe(false)
  })
})
