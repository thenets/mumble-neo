// The camera's uplink controller (docs/protocol.md section 12, "Client
// behaviour"): ShareEncoder's RateController for a camera. It sees the same
// once-a-second LinkSample (backpressure in the streams, the Pong's RTT and
// loss) and drives the same RateState, but walks the camera ladder
// (video/cameraPlan.ts) instead of the screen share's steps:
//
//   down: the top layer's bitrate (x0.7 a congested second; x0.5 severe) to
//     its floor; a second more at the floor, then the next step of the
//     ladder (30 -> 24 fps in place: same size, the encoder just takes fewer
//     frames; a smaller size: 'scale', a new CameraStart). At the last step:
//     pause the top layer (simulcast), then the small layer's bitrate.
//     Severe congestion (a second of video stuck in the streams, two samples
//     running) pauses the top layer at once, as for a fast screen share.
//   up: three clean samples (nothing queued), then the small layer's
//     bitrate, a paused top layer after its probe wait (8 s, doubling up to
//     60 s when it has to pause again within 10 s), the top layer's bitrate
//     back to its ceiling, and, once at the ceiling and clean for the up
//     wait, the step above. An up step that has to come down again within
//     10 s doubles the up wait (8 s, 16, 32, 60 at most); one that held for
//     10 s brings it back to 8 s. That is the hysteresis: a link that cannot
//     carry the next step is probed less and less often, never every few
//     seconds.
//
// The step index is RateState.scale; the probe waits and the last up step
// live in RateState too, so they carry over the encoder a new CameraStart
// starts.

import type { CameraStep } from './cameraPlan'
import { ENCODE_HEADROOM, PAUSE_PROBE_MAX_MS, PAUSE_PROBE_MS, SEVERE_FILL_S, type LinkSample, type RateControl, type RateState } from './encoder'

/** Clean seconds at a step's ceiling before the step above is tried, at first. */
export const CAMERA_UP_WAIT_MS = 8000
export const CAMERA_UP_WAIT_MAX_MS = 60_000
/** An up step that comes down again within this long failed (doubles the wait); one that holds this long resets it. */
export const CAMERA_UP_HOLD_MS = 10_000
/** Floors, as parts of a layer's ceiling: above the last step (the next step is the better way down), at the last. */
const FLOOR = 0.55
const LAST_FLOOR = 0.3

const sameSize = (a: CameraStep, b: CameraStep) => a.width === b.width && a.height === b.height

export class CameraRateController implements RateControl {
  state: RateState
  private readonly ladder: readonly CameraStep[]
  private cur: number
  private topMax = 0
  private smallMax = 0
  private congested = 0
  private atFloor = 0
  private severeRun = 0
  private clean = 0
  private baseRtt = Infinity
  private pausedAt = -Infinity
  private resumedAt = -Infinity
  private probeMs = PAUSE_PROBE_MS

  /**
   * ladder: the steps (cameraLadder); index: the one this encoder runs (its
   * CameraStart's); initial: the state the previous encoder left.
   */
  constructor(ladder: readonly CameraStep[], index: number, initial?: RateState) {
    this.ladder = ladder.length > 0 ? ladder : [{ width: 640, height: 360, fps: 30, layers: [{ width: 640, height: 360, bitrate: 500_000 }] }]
    this.cur = Math.max(0, Math.min(this.ladder.length - 1, Math.floor(index)))
    this.ceilings()
    const st: RateState = { ...(initial ?? { bitrate: this.topMax, fps: 0, scale: 0 }) }
    st.scale = this.cur
    st.fps = this.step.fps
    st.bitrate = Math.min(this.topMax, st.bitrate > 0 ? st.bitrate : this.topMax)
    if (this.smallMax > 0) {
      st.small = Math.min(this.smallMax, st.small && st.small > 0 ? st.small : this.smallMax)
      st.paused = false
    } else {
      delete st.small
      delete st.paused
    }
    st.upWaitMs ??= CAMERA_UP_WAIT_MS
    this.state = st
  }

  private get step(): CameraStep {
    return this.ladder[this.cur]!
  }

  get simulcast(): boolean {
    return this.smallMax > 0
  }

  /** The step this controller runs now (it may have moved in place since the encoder started). */
  get index(): number {
    return this.cur
  }

  private ceilings(): void {
    const l = this.step.layers
    this.topMax = Math.round((l[0]?.bitrate ?? 500_000) * ENCODE_HEADROOM)
    this.smallMax = l[1] ? Math.round(l[1].bitrate * ENCODE_HEADROOM) : 0
  }

  private get last(): boolean {
    return this.cur >= this.ladder.length - 1
  }

  private floorOf(max: number, least: number): number {
    return Math.min(max, Math.max(least, max * (this.last ? LAST_FLOOR : FLOOR)))
  }

  private get topFloor(): number {
    return this.floorOf(this.topMax, 80_000)
  }

  private get smallFloor(): number {
    return this.floorOf(this.smallMax, 60_000)
  }

  sample(s: LinkSample, now: number): 'rate' | 'scale' | null {
    if (s.rttMs !== undefined && s.rttMs > 0) this.baseRtt = Math.min(this.baseRtt, s.rttMs)
    const rttHigh = s.rttMs !== undefined && Number.isFinite(this.baseRtt) && s.rttMs > 150 && s.rttMs > this.baseRtt * 2 + 50
    const congested = s.budgetDrops > 0 || s.fill > 0.2 || (s.growth ?? 0) > 0.05 || (s.loss ?? 0) > 0.05 || rttHigh
    this.severeRun = s.fill >= SEVERE_FILL_S ? this.severeRun + 1 : 0
    return congested ? this.down(now, this.severeRun >= 2) : this.up(s, now)
  }

  private down(now: number, severe: boolean): 'rate' | 'scale' | null {
    const st = this.state
    this.clean = 0
    this.congested++
    if (severe && this.simulcast && !st.paused) {
      // A second of video stuck, still a second later: the uplink carries a
      // fraction of what we send. The small layer keeps the viewers watching.
      this.atFloor = 0
      st.bitrate = this.topFloor
      this.pauseTop(now)
      return 'rate'
    }
    const factor = severe ? 0.5 : 0.7
    if (!st.paused && st.bitrate > this.topFloor) {
      st.bitrate = Math.max(this.topFloor, Math.round(st.bitrate * factor))
      return 'rate'
    }
    // At the floor (or paused): one more second, then a step down.
    if (++this.atFloor < 2) return null
    this.atFloor = 0
    if (!this.last) return this.toStep(this.cur + 1, now)
    if (this.simulcast && !st.paused) {
      this.pauseTop(now)
      return 'rate'
    }
    if (this.simulcast && (st.small ?? 0) > this.smallFloor) {
      st.small = Math.max(this.smallFloor, Math.round((st.small ?? 0) * factor))
      return 'rate'
    }
    return null
  }

  private up(s: LinkSample, now: number): 'rate' | 'scale' | null {
    const st = this.state
    this.congested = 0
    this.atFloor = 0
    if (s.fill > 0.05) {
      this.clean = 0
      return null
    }
    this.clean++
    // An up step that held: probing goes back to its first pace.
    if (st.upAt !== undefined && now - st.upAt >= CAMERA_UP_HOLD_MS) st.upWaitMs = CAMERA_UP_WAIT_MS
    if (this.clean < 3) return null
    if (this.simulcast) {
      if ((st.small ?? 0) < this.smallMax) {
        st.small = Math.min(this.smallMax, Math.round((st.small ?? 0) * 1.15))
        return 'rate'
      }
      if (st.paused) {
        if (now - this.pausedAt < this.probeMs) return null
        st.paused = false
        st.bitrate = this.topFloor
        this.resumedAt = now
        this.clean = 0
        return 'rate'
      }
    }
    if (st.bitrate < this.topMax) {
      st.bitrate = Math.min(this.topMax, Math.round(st.bitrate * 1.15))
      return 'rate'
    }
    const wait = st.upWaitMs ?? CAMERA_UP_WAIT_MS
    if (this.cur > 0 && (this.clean - 3) * 1000 >= wait && now - (st.stepAt ?? -Infinity) >= wait) return this.toStep(this.cur - 1, now)
    return null
  }

  /** Move to step i: in place when it has the same size ('rate'), else a new CameraStart ('scale'). */
  private toStep(i: number, now: number): 'rate' | 'scale' {
    const st = this.state
    const up = i < this.cur
    const next = this.ladder[i]!
    const wait = st.upWaitMs ?? CAMERA_UP_WAIT_MS
    if (up) st.upAt = now
    else if (st.upAt !== undefined && now - st.upAt < CAMERA_UP_HOLD_MS) {
      // The step up did not hold: probe it less often.
      st.upWaitMs = Math.min(CAMERA_UP_WAIT_MAX_MS, wait * 2)
      st.upAt = undefined
    }
    st.stepAt = now
    st.scale = i
    this.clean = 0
    if (sameSize(next, this.step)) {
      this.cur = i
      this.ceilings()
      st.fps = next.fps
      st.bitrate = Math.min(st.bitrate, this.topMax)
      if (st.small !== undefined) st.small = Math.min(st.small, this.smallMax)
      return 'rate'
    }
    // Another size: the next encoder starts from these (clipped to its ceilings).
    const top = Math.round((next.layers[0]?.bitrate ?? 0) * ENCODE_HEADROOM)
    const small = next.layers[1] ? Math.round(next.layers[1].bitrate * ENCODE_HEADROOM) : 0
    st.fps = next.fps
    st.bitrate = up ? Math.round(top * 0.7) : Math.min(top, Math.max(st.bitrate, Math.round(top * 0.8)))
    if (small > 0) st.small = up ? Math.round(small * 0.85) : Math.min(small, st.small ?? small)
    else delete st.small
    st.paused = false
    return 'scale'
  }

  pauseTop(now: number): boolean {
    const st = this.state
    if (!this.simulcast || st.paused) return false
    st.paused = true
    this.probeMs = now - this.resumedAt < 10_000 ? Math.min(PAUSE_PROBE_MAX_MS, this.probeMs * 2) : PAUSE_PROBE_MS
    this.pausedAt = now
    return true
  }

  cut(): void {
    const st = this.state
    st.bitrate = Math.max(this.topFloor, Math.round(st.bitrate * 0.6))
    if (st.small !== undefined) st.small = Math.max(this.smallFloor, Math.round(st.small * 0.8))
    this.clean = 0
  }
}
