// The sender's frame clock for Fast shares (docs/protocol.md section 9): a
// fixed cadence instead of "encode whatever the capture hands over".
//
// Screen capture delivers a frame only when the screen changed, at whatever
// moment it changed, so its frames are irregular: bursts while something
// moves, nothing while it is still. The clock ticks every intervalMs on a
// fixed grid (t0 + k * interval). Each slot takes the newest captured frame;
// when the capture produced nothing since the last slot, the last frame is
// used again (repeatIdle), so the outgoing cadence stays even. The slot's
// grid time is the frame's timestamp, so timestamps are evenly spaced too.
//
// A slot whose timer fires late is taken at the slot it fell into (or, when
// it is more than half a slot late, the next one); the slots it skipped are
// counted as missed, never caught up in a burst.
//
// The clock owns the newest frame (one, ever): a newer one replaces and closes
// it, and close()/take() hand it back. onSlot borrows it for the call and must
// not close it (clone it for the encoder).
//
// Uses only globals common to the DOM and WebWorker libs.

export interface ClockFrame {
  close(): void
}

export interface FrameClockOptions<F extends ClockFrame> {
  intervalMs: number
  /**
   * One slot: f is the newest frame (borrowed: do not close it), slotMs its
   * grid time (performance.now() scale), fresh: it arrived since the last slot.
   */
  onSlot: (f: F, slotMs: number, fresh: boolean) => void
  /** Use the last frame again when the capture produced none for a slot (default true). */
  repeatIdle?: boolean
  now?: () => number
  setTimer?: (f: () => void, ms: number) => unknown
  clearTimer?: (h: unknown) => void
}

export interface FrameClockStats {
  /** Slots taken (each called onSlot). */
  slots: number
  /** Of those, slots that used the last frame again. */
  repeats: number
  /** Slots skipped because the timer fired more than a slot late. */
  missed: number
  /** Captured frames replaced before any slot used them. */
  superseded: number
}

/** A timer may fire this early (clock granularity) and still count as its slot. */
const EARLY_MS = 1

export class FrameClock<F extends ClockFrame> {
  private interval: number
  private readonly now: () => number
  private readonly setTimer: (f: () => void, ms: number) => unknown
  private readonly clearTimer: (h: unknown) => void
  private readonly repeatIdle: boolean
  private latest: F | null = null
  private fresh = false
  /** Grid origin and the index of the last slot taken (-1: none yet). */
  private t0 = 0
  private k = -1
  private timer: unknown = null
  private closed = false
  readonly stats: FrameClockStats = { slots: 0, repeats: 0, missed: 0, superseded: 0 }

  constructor(private readonly o: FrameClockOptions<F>) {
    this.interval = o.intervalMs
    this.now = o.now ?? (() => performance.now())
    this.setTimer = o.setTimer ?? ((f, ms) => setTimeout(f, ms))
    this.clearTimer = o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))
    this.repeatIdle = o.repeatIdle ?? true
  }

  get intervalMs(): number {
    return this.interval
  }

  /** A captured frame; the clock owns it from here on. The first one starts the clock. */
  push(f: F): void {
    if (this.closed) {
      f.close()
      return
    }
    if (this.latest) {
      if (this.fresh) this.stats.superseded++
      this.latest.close()
    }
    this.latest = f
    this.fresh = true
    if (this.k < 0) {
      // The first frame goes out at once and sets the grid.
      this.t0 = this.now()
      this.slot(0)
    }
  }

  /** Change the cadence from the next slot on (the grid restarts at the last slot). */
  setInterval(ms: number): void {
    if (ms === this.interval || !(ms > 0)) return
    if (this.k >= 0) {
      this.t0 += this.k * this.interval
      this.k = 0
    }
    this.interval = ms
    if (this.timer !== null) {
      this.clearTimer(this.timer)
      this.timer = null
      this.schedule()
    }
  }

  private slot(k: number): void {
    const f = this.latest
    this.k = k
    if (f && (this.fresh || this.repeatIdle)) {
      const fresh = this.fresh
      this.fresh = false
      this.stats.slots++
      if (!fresh) this.stats.repeats++
      this.o.onSlot(f, this.t0 + k * this.interval, fresh)
    }
    if (!this.closed) this.schedule()
  }

  private schedule(): void {
    const due = this.t0 + (this.k + 1) * this.interval
    this.timer = this.setTimer(() => this.fire(), Math.max(0, due - this.now()))
  }

  private fire(): void {
    this.timer = null
    if (this.closed) return
    const now = this.now()
    const k = Math.floor((now - this.t0 + EARLY_MS) / this.interval)
    if (k <= this.k) {
      // Woke up early: wait for the slot proper.
      this.schedule()
      return
    }
    if (now - (this.t0 + k * this.interval) > this.interval / 2) {
      // More than half a slot late: the next slot is nearer. Wait for it
      // rather than send two frames close together.
      this.stats.missed += k - this.k
      this.k = k
      this.schedule()
      return
    }
    if (k > this.k + 1) this.stats.missed += k - this.k - 1
    this.slot(k)
  }

  /** Hand the newest frame over (the clock forgets it); null when there is none. */
  take(): F | null {
    const f = this.latest
    this.latest = null
    this.fresh = false
    return f
  }

  /** Stop ticking and close the frame held. */
  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.timer !== null) this.clearTimer(this.timer)
    this.timer = null
    this.latest?.close()
    this.latest = null
  }
}
