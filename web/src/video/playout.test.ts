import { describe, expect, it } from 'vitest'
import { intervalStats } from './encoder'
import { Playout } from './playout'

class Frame {
  closed = false
  constructor(readonly media: number) {}
  close() {
    if (this.closed) throw new Error('closed twice')
    this.closed = true
  }
}

const I = 1000 / 30

/** A deterministic PRNG (tests must not be flaky). */
function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

/**
 * Run frames with media times k*I that arrive at arrival(k) through a
 * Playout, drawing on a 60 Hz refresh; returns when each was drawn.
 */
function run(arrival: (k: number) => number, frames = 300, o: { maxDelayMs?: number } = {}) {
  const p = new Playout<Frame>({ intervalMs: I, ...o })
  const all: Frame[] = []
  const events: { at: number; k: number }[] = []
  for (let k = 0; k < frames; k++) events.push({ at: arrival(k), k })
  events.sort((a, b) => a.at - b.at)
  const drawn: { at: number; media: number; delay: number }[] = []
  const end = events.at(-1)!.at + 500
  let e = 0
  let maxDelay = 0
  for (let t = 0; t <= end; t += 1000 / 60) {
    while (e < events.length && events[e]!.at <= t) {
      const f = new Frame(events[e]!.k * I)
      all.push(f)
      p.push(f, f.media, events[e]!.at)
      e++
    }
    const f = p.pick(t)
    if (f) {
      drawn.push({ at: t, media: f.media, delay: p.stats().delayMs })
      f.close()
    }
    maxDelay = Math.max(maxDelay, p.stats().delayMs)
  }
  return { p, all, drawn, maxDelay }
}

describe('Playout', () => {
  it('says which frames came after their due time: only those beyond the delay cap', () => {
    const p = new Playout<Frame>({ intervalMs: I })
    const late: boolean[] = []
    // 40 ms latency, then one frame 150 ms late (beyond the 100 ms cap), then back.
    for (let k = 0; k < 60; k++) {
      const f = new Frame(k * I)
      const at = k * I + 40 + (k === 30 ? 150 : 0) + (k % 2) * 10
      late.push(p.push(f, f.media, at))
      const g = p.pick(at)
      g?.close()
      expect(p.dueAt(f.media)).toBeGreaterThan(f.media)
    }
    expect(late.filter(Boolean).length).toBe(1)
    expect(late[30]).toBe(true)
    expect(p.slackMs).toBe(8)
  })

  it('turns jittered arrivals into evenly drawn frames', () => {
    const r = rng(1)
    // 40 ms base latency, up to 30 ms of jitter per frame (in order: decoder output is).
    let last = 0
    const { drawn, p, all } = run((k) => (last = Math.max(last, 40 + k * I + r() * 30)))
    const arrivals = intervalStats(all.map((f) => f.media)) // the sender's even cadence
    expect(arrivals.stddev).toBeCloseTo(0, 6)
    const out = intervalStats(drawn.slice(30).map((d) => d.at))
    // Drawn on a 60 Hz refresh: every frame two refreshes apart, give or take one.
    expect(out.mean).toBeCloseTo(I, 0)
    expect(out.stddev).toBeLessThan(6)
    expect(drawn.length).toBeGreaterThan(290)
    expect(p.stats().lateDrops).toBeLessThan(5)
    expect(all.every((f) => f.closed)).toBe(true)
  })

  it('evens out frames bunched by a stalling TCP path (the relay)', () => {
    // Every 3rd frame the path stalls ~70 ms, then everything queued arrives at once.
    const arrival = (k: number) => {
      const block = Math.floor(k / 3)
      return 30 + (block + 1) * 3 * I + (k % 3) * 0.2
    }
    const { drawn, maxDelay } = run(arrival)
    const raw = intervalStats(Array.from({ length: 300 }, (_, k) => arrival(k)))
    const out = intervalStats(drawn.slice(30).map((d) => d.at))
    expect(raw.stddev).toBeGreaterThan(30) // what the network delivered
    expect(out.stddev).toBeLessThan(8) // what was drawn
    expect(out.mean).toBeCloseTo(I, 0)
    expect(maxDelay).toBeLessThanOrEqual(100 + 1e-6)
  })

  it('bounds the delay at maxDelayMs and skips late frames rather than piling delay up', () => {
    // A frame now and then arrives 300 ms late: more than the delay may grow to.
    let last = 0
    const arrival = (k: number) => (last = Math.max(last, 20 + k * I + (k % 50 === 25 && k < 300 ? 300 : 0)))
    const { drawn, p, maxDelay } = run(arrival, 340)
    expect(maxDelay).toBeLessThanOrEqual(100 + 1e-6)
    expect(p.stats().lateDrops).toBeGreaterThan(0)
    // After each spike the cadence comes back: the frames after the last one are even again.
    const tail = intervalStats(drawn.slice(-20).map((d) => d.at))
    expect(tail.stddev).toBeLessThan(6)
    // The latency through the playout never runs away: always under 100 ms + the spike's own lateness.
    for (const d of drawn) expect(d.at - d.media).toBeLessThan(20 + 300 + 100 + 20)
  })

  it('starts about one frame behind, grows with jitter, and shrinks back slowly', () => {
    const p = new Playout<Frame>({ intervalMs: I })
    let t = 0
    const push = (k: number, late: number) => {
      t = 50 + k * I + late
      const f = new Frame(k * I)
      p.push(f, f.media, t)
      const g = p.pick(t + 1000)
      g?.close()
    }
    push(0, 0)
    // One frame, and the draw's slack (8 ms) + 2 ms margin when that is more.
    expect(p.stats().delayMs).toBeCloseTo(I, 6)
    for (let k = 1; k < 30; k++) push(k, k % 10 === 5 ? 60 : 0)
    const grown = p.stats().delayMs
    expect(grown).toBeGreaterThanOrEqual(60)
    expect(grown).toBeLessThanOrEqual(100)
    // A clean path again: once the spikes are out of the 2 s window it comes
    // down, but slowly (a quarter ms per frame).
    for (let k = 30; k < 120; k++) push(k, 0)
    const later = p.stats().delayMs
    expect(later).toBeLessThan(grown)
    expect(later).toBeGreaterThan(grown - 15)
    for (let k = 60; k < 600; k++) push(k, 0)
    expect(p.stats().delayMs).toBeCloseTo(I, 0)
  })

  it('caps the queue and closes what it drops; reset closes everything', () => {
    const p = new Playout<Frame>({ intervalMs: I, maxQueue: 4 })
    const fs = Array.from({ length: 10 }, (_, k) => new Frame(k * I))
    // All arrive at once, long before they are due: only the newest 4 are kept.
    for (const f of fs) p.push(f, f.media - 1000, 0)
    expect(p.queued).toBe(4)
    expect(fs.slice(0, 6).every((f) => f.closed)).toBe(true)
    expect(p.stats().lateDrops).toBe(6)
    p.reset()
    expect(fs.every((f) => f.closed)).toBe(true)
    expect(p.queued).toBe(0)
  })

  it('draws the newest due frame and skips the older ones', () => {
    const p = new Playout<Frame>({ intervalMs: I })
    const a = new Frame(0)
    const b = new Frame(I)
    const c = new Frame(2 * I)
    p.push(a, 0, 10)
    p.push(b, I, 11)
    p.push(c, 2 * I, 12)
    // Long after all three were due: c is drawn, a and b were late.
    expect(p.pick(1000)).toBe(c)
    expect(a.closed && b.closed).toBe(true)
    expect(p.stats().lateDrops).toBe(2)
    expect(p.pick(1000)).toBeNull()
    expect(p.nextDueIn(1000)).toBeNull()
    c.close()
  })
})

describe('Playout with thinned temporal layers', () => {
  it('a 30 fps camera arriving at 1/2 or 1/4 of its frames is drawn on time, without late drops', () => {
    for (const every of [2, 4]) {
      const p = new Playout<{ close(): void; id: number }>({ intervalMs: 1000 / 30 })
      const drawn: number[] = []
      let next = 0
      // Frames every `every` slots, arriving with 20 ms of network delay and a little jitter.
      for (let t = 0; t < 3000; t += 4) {
        while (next * (1000 / 30) * every + 20 + ((next * 7) % 5) <= t) {
          const media = next * (1000 / 30) * every
          p.push({ close: () => undefined, id: next }, media, t)
          next++
        }
        const f = p.pick(t)
        if (f) drawn.push(f.id)
      }
      expect(p.stats().lateDrops).toBe(0)
      expect(drawn.length).toBeGreaterThan(next - 3)
      expect(p.stats().delayMs).toBeLessThan(60)
    }
  })
})
