// Which cameras the server should send this viewer, and with which caps
// (docs/protocol.md section 12, CameraWatch): the UI hands the engine the
// whole wanted set (camera user -> cap) whenever it changes; this planner
// knows what the server has applied and works out the CameraWatch batches
// that take it there, one request at a time.
//
//   - A camera is subscribed only while it is wanted and live (its user's
//     UserState.camera); an applied one that is no longer both is
//     unsubscribed (an entry without watch always passes).
//   - A wanted camera whose cap changed gets a watch entry with the new cap
//     (the server replaces the cap; no new stream unless it moves the layer).
//   - At most MAX_BATCH entries per CameraWatch; the rest follow in the next.
//   - The server checks every entry before applying any: a failure applies
//     nothing and names the first failing entry's session. That camera is
//     set aside (refused) and the batch goes again without it; it is tried
//     again only when its camera changes (a new share id), it stops being
//     wanted, or you change channel. Rate limits and lost sessions retry the
//     same batch later; nothing is marked applied until the server says OK.
//
// Pure module (no engine, no timers): engine/camera.ts drives it.

import type { CameraSubscription, CameraViewCap, CommandError } from '../contracts/commands'
import { sameCap } from './cameraPlan'

/** CameraWatch takes 1..64 entries. */
export const MAX_BATCH = 64

export type WatchOutcome =
  /** Applied: send the next batch, if any. */
  | 'ok'
  /** One camera was refused and set aside: send the next batch (the same minus it) at once. */
  | 'refused'
  /** Try the same again later (rate limited, or a transient failure). */
  | 'later'
  /** The session is gone: the next sync starts over. */
  | 'lost'

export class CameraWatchPlanner {
  /** What the UI wants: camera user -> cap. */
  private readonly wanted = new Map<number, CameraViewCap>()
  /** What the server has applied (as of its last OK): camera user -> cap. */
  private readonly applied = new Map<number, CameraViewCap>()
  /** Live cameras: user -> share id. */
  private readonly live = new Map<number, number>()
  /** Cameras the server refused, with the share id it refused. */
  private readonly refused = new Map<number, number>()
  private self = 0

  /** The whole wanted set (replaces the previous one). */
  setWanted(entries: readonly { session: number; cap: CameraViewCap }[]): void {
    this.wanted.clear()
    for (const e of entries) this.wanted.set(e.session, { maxShortSide: e.cap.maxShortSide, maxFps: e.cap.maxFps, maxBitrate: e.cap.maxBitrate })
    for (const s of [...this.refused.keys()]) if (!this.wanted.has(s)) this.refused.delete(s)
  }

  setSelf(session: number): void {
    this.self = session
  }

  /** A user's camera started, changed (shareId) or ended (null). An ended one is unsubscribed by the server itself. */
  setLive(session: number, shareId: number | null): void {
    if (shareId === null) {
      this.live.delete(session)
      this.applied.delete(session)
      this.refused.delete(session)
      return
    }
    this.live.set(session, shareId)
    const r = this.refused.get(session)
    if (r !== undefined && r !== shareId) this.refused.delete(session)
  }

  /** You changed channel: the server ended every subscription; refusals may no longer hold. */
  channelChanged(): void {
    this.applied.clear()
    this.refused.clear()
  }

  /** A new session (or none): nothing is applied, nothing is known live. */
  reset(): void {
    this.applied.clear()
    this.live.clear()
    this.refused.clear()
  }

  /** Cameras that should be subscribed now (wanted, live, not refused, not yours). */
  target(): Map<number, CameraViewCap> {
    const out = new Map<number, CameraViewCap>()
    for (const [s, cap] of this.wanted) {
      if (s === this.self || !this.live.has(s) || this.refused.has(s)) continue
      out.set(s, cap)
    }
    return out
  }

  /** Whether session is subscribed as far as the server has said. */
  isApplied(session: number): boolean {
    return this.applied.has(session)
  }

  appliedCaps(): Record<number, CameraViewCap> {
    return Object.fromEntries(this.applied)
  }

  /** The next CameraWatch to send, or null when the server has what is wanted. Unsubscribes come first. */
  next(): CameraSubscription[] | null {
    const target = this.target()
    const out: CameraSubscription[] = []
    for (const s of this.applied.keys()) {
      if (out.length >= MAX_BATCH) break
      if (!target.has(s)) out.push({ session: s, watch: false })
    }
    for (const [s, cap] of target) {
      if (out.length >= MAX_BATCH) break
      const cur = this.applied.get(s)
      if (cur && sameCap(cur, cap)) continue
      out.push({ session: s, watch: true, cap })
    }
    return out.length > 0 ? out : null
  }

  /** The reply to a batch from next(). */
  onResult(batch: readonly CameraSubscription[], r: { ok: true } | { ok: false; error: CommandError }): WatchOutcome {
    if (r.ok) {
      for (const e of batch) {
        if (e.watch) this.applied.set(e.session, e.cap ?? { maxShortSide: 0, maxFps: 0, maxBitrate: 0 })
        else this.applied.delete(e.session)
      }
      return 'ok'
    }
    const e = r.error
    if (e.code === 'disconnected') return 'lost'
    const who = e.session
    if ((e.code === 'not-found' || e.code === 'invalid-argument') && who !== undefined && who !== 0 && batch.some((x) => x.session === who && x.watch)) {
      // Nothing applied; leave that camera out until something about it changes.
      this.refused.set(who, this.live.get(who) ?? 0)
      return 'refused'
    }
    return 'later'
  }
}
