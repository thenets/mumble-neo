// Viewer-side frame pacing for shares declared at 15 fps or more (fast
// shares, docs/protocol.md section 9): decoded frames are presented on their
// timestamps through a small adaptive playout delay, so frames the network
// bunched together (a congested QUIC path, and above all the TCP WebSocket
// relay of section 10, where a stall delivers several frames at once) still
// come out evenly.
//
// For each decoded frame, d = arrival time - media time (its timestamp, ms).
// A frame is due at media + L, where L, the playout latency, adapts:
//
//   - it starts one frame interval above the first frame's d;
//   - a frame that would be late (d + slack + margin > L) raises L at once, but never
//     beyond the fastest recent d (the path's floor) + maxDelayMs (~100 ms);
//   - otherwise L shrinks slowly (shrinkMsPerFrame) towards the slowest
//     recent d + margin, never below the floor + one frame interval.
//
// The added delay reported is L - floor. At each draw the newest due frame is
// shown and any older due frame is skipped (a late drop): a late frame never
// holds the ones after it back, so delay does not accumulate. Lower frame
// rate shares are drawn as soon as they are decoded (no Playout).
//
// Frames are owned by the Playout from push() until pick() returns them (the
// caller draws and closes) or they are skipped (closed here).

export interface PlayoutFrame {
  close(): void
}

export interface PlayoutOptions {
  /** The share's frame interval, ms (1000 / declared fps). */
  intervalMs: number
  /** Most delay added above the path's floor (default 100 ms). */
  maxDelayMs?: number
  /** Most frames held (default 8): beyond it the oldest is dropped. */
  maxQueue?: number
  /** A frame due within this much of now is shown now (half a 60 Hz refresh; default 8 ms). */
  slackMs?: number
  /** How far back the floor and the peak look (default 2000 ms). */
  windowMs?: number
  /** L comes down by at most this much per frame (default 0.25 ms: ~7.5 ms/s at 30 fps). */
  shrinkMsPerFrame?: number
}

export interface PlayoutStats {
  /** Delay added above the fastest recent frame, ms. */
  delayMs: number
  /** Frames skipped because a newer one was due too (or the queue overflowed). */
  lateDrops: number
  /** Frames waiting. */
  queued: number
}

/** Safety margin over the slowest recent frame. */
const MARGIN_MS = 2

interface Queued<F> {
  f: F
  media: number
}

export class Playout<F extends PlayoutFrame> {
  private interval: number
  private readonly maxDelay: number
  private readonly maxQueue: number
  private readonly slack: number
  private readonly windowMs: number
  private readonly shrink: number
  private queue: Queued<F>[] = []
  /** Recent (arrival, d) pairs, oldest first. */
  private recent: { at: number; d: number }[] = []
  /** Playout latency (media time -> due time), ms; NaN until the first frame. */
  private L = NaN
  private floor = 0
  lateDrops = 0

  constructor(o: PlayoutOptions) {
    this.interval = o.intervalMs
    this.maxDelay = o.maxDelayMs ?? 100
    this.maxQueue = o.maxQueue ?? 8
    this.slack = o.slackMs ?? 8
    this.windowMs = o.windowMs ?? 2000
    this.shrink = o.shrinkMsPerFrame ?? 0.25
  }

  setInterval(ms: number): void {
    if (ms > 0) this.interval = ms
  }

  /**
   * One decoded frame with its media time (timestamp, ms), arrived at now.
   * Returns whether it came after its due time even so (the latency is
   * capped, or did not adapt): it is shown late, as soon as it can be.
   */
  push(f: F, media: number, now: number): boolean {
    const d = now - media
    this.recent.push({ at: now, d })
    while (this.recent.length > 0 && now - this.recent[0]!.at > this.windowMs) this.recent.shift()
    let lo = Infinity
    let hi = -Infinity
    for (const r of this.recent) {
      if (r.d < lo) lo = r.d
      if (r.d > hi) hi = r.d
    }
    this.floor = lo
    const minL = lo + Math.min(this.interval, this.maxDelay)
    const maxL = lo + this.maxDelay
    if (Number.isNaN(this.L)) this.L = d + this.interval
    // A frame must be here before the draw that shows it, which may come
    // up to slack before its due time.
    const need = d + this.slack + MARGIN_MS
    if (need > this.L) {
      // Would be late: raise the latency at once (bounded).
      this.L = Math.min(maxL, need)
    } else {
      // Otherwise drift towards the target, slowly either way: a jump would
      // move every frame's due time at once and show as a stutter.
      const target = Math.min(maxL, Math.max(minL, hi + this.slack + MARGIN_MS))
      if (this.L > target) this.L = Math.max(target, this.L - this.shrink)
      else if (this.L < target) this.L = Math.min(target, this.L + this.shrink)
    }
    // The path got faster: never more than maxDelayMs above it.
    if (this.L > maxL) this.L = maxL
    // Decoder output is in order; keep the queue sorted anyway.
    let i = this.queue.length
    while (i > 0 && this.queue[i - 1]!.media > media) i--
    this.queue.splice(i, 0, { f, media })
    while (this.queue.length > this.maxQueue) {
      this.queue.shift()!.f.close()
      this.lateDrops++
    }
    return d > this.L
  }

  /** When the frame was or will be due. */
  private due(q: Queued<F>): number {
    return q.media + this.L
  }

  /** When a frame of this media time is due under the current latency, ms (NaN before the first frame). */
  dueAt(media: number): number {
    return media + this.L
  }

  /** How early before its due time a frame may be shown, ms. */
  get slackMs(): number {
    return this.slack
  }

  /**
   * The frame to draw now (the caller draws and closes it), or null when
   * none is due yet. Older due frames are skipped and closed.
   */
  pick(now: number): F | null {
    let n = 0
    while (n < this.queue.length && this.due(this.queue[n]!) <= now + this.slack) n++
    if (n === 0) return null
    const take = this.queue.splice(0, n)
    for (let i = 0; i < take.length - 1; i++) {
      take[i]!.f.close()
      this.lateDrops++
    }
    return take[take.length - 1]!.f
  }

  /** ms until the next frame is due (0: now), or null with nothing queued. */
  nextDueIn(now: number): number | null {
    const q = this.queue[0]
    return q ? Math.max(0, this.due(q) - now) : null
  }

  get queued(): number {
    return this.queue.length
  }

  /** The media time a frame arriving now at the path's floor would have, or null before any frame. */
  mediaAt(now: number): number | null {
    return this.recent.length > 0 ? now - this.floor : null
  }

  stats(): PlayoutStats {
    return { delayMs: Number.isNaN(this.L) ? 0 : Math.max(0, this.L - this.floor), lateDrops: this.lateDrops, queued: this.queue.length }
  }

  /** A new timeline (another share): drop everything and start over. */
  reset(): void {
    for (const q of this.queue) q.f.close()
    this.queue = []
    this.recent = []
    this.L = NaN
    this.floor = 0
  }
}
