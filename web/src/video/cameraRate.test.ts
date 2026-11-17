import { describe, expect, it } from 'vitest'
import { cameraLadder } from './cameraPlan'
import { CAMERA_UP_WAIT_MS, CameraRateController } from './cameraRate'
import { ENCODE_HEADROOM, type LinkSample, type RateState } from './encoder'

const CFG = { maxWidth: 1280, maxHeight: 720, maxFps: 30, maxBitrate: 2_000_000 }
const CONGESTED: LinkSample = { budgetDrops: 3, fill: 0.5, growth: 0.1 }
const SEVERE: LinkSample = { budgetDrops: 5, fill: 1.5, growth: 0.5 }
const CLEAN: LinkSample = { budgetDrops: 0, fill: 0, growth: 0 }

/**
 * The engine around the controller: a 'scale' starts a new encoder (a new
 * controller at the new step, from the state the old one left), as
 * engine/camera.ts does on a new CameraStart.
 */
function sim(quality: Parameters<typeof cameraLadder>[2] = 'auto') {
  const ladder = cameraLadder(1280, 720, quality, CFG)
  let rc = new CameraRateController(ladder, 0)
  let t = 0
  const restarts: number[] = []
  const step = (s: LinkSample) => {
    t += 1000
    const r = rc.sample(s, t)
    if (r === 'scale') {
      const st: RateState = { ...rc.state }
      restarts.push(st.scale)
      rc = new CameraRateController(ladder, st.scale, st)
    }
    return r
  }
  const run = (s: LinkSample, n: number) => {
    for (let i = 0; i < n; i++) step(s)
  }
  return {
    ladder,
    get rc() {
      return rc
    },
    get t() {
      return t
    },
    step,
    run,
    restarts,
    label: () => `${ladder[rc.index]!.height}p${rc.state.fps}`,
  }
}

describe('CameraRateController', () => {
  it('starts at the step ceiling: both layers at their declared bitrate minus the headroom', () => {
    const s = sim()
    expect(s.rc.state).toMatchObject({ scale: 0, fps: 30, bitrate: Math.round(1_500_000 * ENCODE_HEADROOM), small: Math.round(500_000 * ENCODE_HEADROOM), paused: false })
  })

  it('under congestion: bitrate first, then 30 -> 24 fps in place, then the size (a new start)', () => {
    const s = sim()
    const top = s.rc.state.bitrate
    expect(s.step(CONGESTED)).toBe('rate')
    expect(s.rc.state.bitrate).toBe(Math.round(top * 0.7))
    expect(s.rc.state.fps).toBe(30)
    // Down to the floor, a second more, then 720p24 in place (no restart), then 540p (a restart).
    const seen: string[] = []
    while (s.restarts.length === 0 && seen.length < 20) {
      s.step(CONGESTED)
      seen.push(s.label())
    }
    expect(seen.slice(0, -1)).toContain('720p24')
    expect(seen.slice(0, -1).every((l) => l.startsWith('720p'))).toBe(true)
    expect(s.restarts).toEqual([2])
    // Still congested: the next steps change the size (restarts) and finally reach 15 fps at 360p.
    const labels = new Set<string>()
    for (let i = 0; i < 40; i++) {
      s.step(CONGESTED)
      labels.add(s.label())
    }
    expect([...labels]).toEqual(expect.arrayContaining(['540p30', '540p24', '360p30', '360p24', '360p20', '360p15', '180p15']))
    expect(s.restarts.length).toBeGreaterThanOrEqual(3)
    // Frame rate never below 24 above 360p: 720p and 540p only ever ran at 30 or 24.
    for (const l of labels) if (/^(720|540)p/.test(l)) expect(['30', '24']).toContain(l.split('p')[1])
  })

  it('at the last step: pauses nothing (one layer) and holds the floor', () => {
    const s = sim('verylow')
    s.run(CONGESTED, 20)
    expect(s.label()).toBe('180p15')
    expect(s.rc.state.bitrate).toBeGreaterThanOrEqual(Math.min(127_500, 80_000))
    expect(s.rc.simulcast).toBe(false)
  })

  it('severe congestion pauses the top layer at once, and a clean link probes it again', () => {
    const s = sim()
    s.step(SEVERE)
    expect(s.step(SEVERE)).toBe('rate')
    expect(s.rc.state.paused).toBe(true)
    s.run(CLEAN, 12)
    expect(s.rc.state.paused).toBe(false)
  })

  it('recovers upward through the ladder on a clean link, slowly', () => {
    const s = sim()
    s.run(CONGESTED, 60)
    expect(s.label()).toBe('180p15')
    // A few clean seconds are not enough for a step up.
    s.run(CLEAN, 5)
    expect(s.label()).toBe('180p15')
    const labels: string[] = []
    for (let i = 0; i < 400 && s.label() !== '720p30'; i++) {
      s.step(CLEAN)
      if (labels.at(-1) !== s.label()) labels.push(s.label())
    }
    expect(s.label()).toBe('720p30')
    expect(labels).toEqual(['180p15', '360p15', '360p20', '360p24', '360p30', '540p24', '540p30', '720p24', '720p30'])
    expect(s.rc.state.bitrate).toBeGreaterThan(0)
  })

  it('hysteresis: an up step that fails within 10 s doubles the wait before the next try', () => {
    const s = sim('low')
    // 360p30 .. 360p15: go down to 360p20.
    s.run(CONGESTED, 30)
    const at = s.rc.index
    // Climb back until one up step happens.
    let i = 0
    while (s.rc.index === at && i++ < 100) s.step(CLEAN)
    expect(s.rc.index).toBe(at - 1)
    expect(s.rc.state.upWaitMs).toBe(CAMERA_UP_WAIT_MS)
    // It fails at once: down again; the wait doubles.
    while (s.rc.index !== at && i++ < 200) s.step(CONGESTED)
    expect(s.rc.state.upWaitMs).toBe(CAMERA_UP_WAIT_MS * 2)
    // The next up step takes longer than the first.
    const t0 = s.t
    while (s.rc.index === at && i++ < 400) s.step(CLEAN)
    expect(s.t - t0).toBeGreaterThanOrEqual(CAMERA_UP_WAIT_MS * 2)
  })

  it('an up step that holds 10 s resets the wait', () => {
    const s = sim('low')
    s.run(CONGESTED, 30)
    let i = 0
    const at = s.rc.index
    while (s.rc.index === at && i++ < 100) s.step(CLEAN)
    while (s.rc.index !== at && i++ < 200) s.step(CONGESTED)
    expect(s.rc.state.upWaitMs).toBe(CAMERA_UP_WAIT_MS * 2)
    while (s.rc.index === at && i++ < 400) s.step(CLEAN)
    s.run(CLEAN, 11)
    expect(s.rc.state.upWaitMs).toBe(CAMERA_UP_WAIT_MS)
  })

  it('a bandwidth reset cuts both layers', () => {
    const s = sim()
    const { bitrate, small } = s.rc.state
    s.rc.cut()
    expect(s.rc.state.bitrate).toBe(Math.round(bitrate * 0.6))
    expect(s.rc.state.small).toBe(Math.round(small! * 0.8))
  })
})
