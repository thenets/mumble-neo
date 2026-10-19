// Wave 1 (agent 7: web audio/**) owns this file.
//
// Per-speaker reorder stage, on the engine worker in front of the decoder.
// Datagrams can arrive late, twice, or out of order. This puts them back in
// sequence order before decoding (Opus decoding is stateful, so order matters)
// and turns gaps into explicit loss marks for the playout buffer's PLC.
//
// Sequence numbers (docs/protocol.md): u16, 10 ms units, a 20 ms frame adds
// 2, compared with RFC 1982 serial arithmetic.
//
// Rules
//   - The first packet of a talk spurt is emitted at once and sets the
//     expected sequence.
//   - In-order packets are emitted at once.
//   - A packet behind the expected sequence is dropped: 'dup' if it was
//     already emitted, 'late' otherwise.
//   - A packet ahead of the expected sequence is held. The gap is declared
//     lost when the oldest held packet has waited HOLD_MS, or when HOLD_COUNT
//     later packets are held, whichever is first; then the held packets are
//     emitted in order.
//   - A jump of more than MAX_JUMP_FRAMES frames either way, or any packet
//     after a terminator, starts a new spurt (state reset). Packets slightly
//     behind a terminator are still dropped as late.
//   - A terminator emits 'end' (after its frame, if it carries audio).
//
// Pure: no DOM, no worker or worklet globals; time is passed in.

export const HOLD_MS = 20
export const HOLD_COUNT = 2
export const MAX_JUMP_FRAMES = 10
/** Sequence units per packet: the protocol carries 20 ms Opus frames only (decoder.ts skips any other size). */
const FRAME_SEQ = 2
const MAX_JUMP = MAX_JUMP_FRAMES * FRAME_SEQ
/** Dedup memory, in sequence units (64 frames). */
const HISTORY = 128

export interface VoicePacket {
  seq: number
  /** Opus payload; may be empty on a terminator. */
  payload: Uint8Array
  terminator: boolean
}

export type ReorderEvent =
  | { t: 'frame'; seq: number; payload: Uint8Array }
  | { t: 'lost'; seq: number }
  | { t: 'end' }
  /** A new talk spurt starts with the next frame (decoder may reset). */
  | { t: 'spurt'; seq: number }

export interface ReorderStats {
  received: number
  late: number
  dup: number
  lost: number
  spurts: number
}

/** RFC 1982 distance from a to b (b - a) as a signed 16-bit value. */
export function seqDiff(a: number, b: number): number {
  return (((b - a) & 0xffff) << 16) >> 16
}

interface Held {
  pkt: VoicePacket
  at: number
}

export class Reorder {
  readonly stats: ReorderStats = { received: 0, late: 0, dup: 0, lost: 0, spurts: 0 }
  private active = false
  private expected = 0
  /** Last terminator's sequence, while waiting for the next spurt. */
  private termSeq = -1
  private held: Held[] = []
  /** seq -> emitted, for dup detection (ring indexed by seq % HISTORY). */
  private readonly seen = new Int32Array(HISTORY).fill(-1)

  constructor(private readonly emit: (e: ReorderEvent) => void) {}

  /** Forget everything (deafen, local mute, reconnect). */
  reset(): void {
    this.active = false
    this.termSeq = -1
    this.held = []
    this.seen.fill(-1)
  }

  /** When poll() next has work to do, or null. */
  deadline(): number | null {
    const first = this.held[0]
    if (!first) return null
    let at = first.at
    for (const h of this.held) at = Math.min(at, h.at)
    return at + HOLD_MS
  }

  /** Release held packets whose hold time is up. */
  poll(nowMs: number): void {
    while (this.held.length > 0) {
      const d = this.deadline()!
      if (nowMs < d) return
      const before = this.held.length
      this.releaseFirst()
      if (this.held.length >= before) return
    }
  }

  push(pkt: VoicePacket, nowMs: number): void {
    const seq = pkt.seq & 0xffff
    this.stats.received++
    if (!this.active) {
      if (this.termSeq >= 0) {
        const d = seqDiff(this.termSeq, seq)
        if (d <= 0 && d >= -MAX_JUMP) {
          // A straggler from the spurt that just ended, or the repeated terminator.
          if (this.wasSeen(seq) || d === 0) this.stats.dup++
          else this.stats.late++
          return
        }
      }
      this.startSpurt(seq)
      this.deliver(pkt)
      return
    }
    const d = seqDiff(this.expected, seq)
    if (d < -MAX_JUMP || d > MAX_JUMP) {
      // The sender restarted its sequence (or we missed a terminator).
      this.flushHeld()
      this.startSpurt(seq)
      this.deliver(pkt)
      return
    }
    if (d < 0) {
      if (this.wasSeen(seq)) this.stats.dup++
      else this.stats.late++
      return
    }
    if (d === 0) {
      this.deliver(pkt)
      this.drain()
      return
    }
    // Ahead of expected: hold it (dropping a duplicate of a held packet).
    if (this.held.some((h) => h.pkt.seq === seq)) {
      this.stats.dup++
      return
    }
    let i = this.held.length
    while (i > 0 && seqDiff(this.held[i - 1]!.pkt.seq, seq) < 0) i--
    this.held.splice(i, 0, { pkt: { ...pkt, seq }, at: nowMs })
    if (this.held.length >= HOLD_COUNT) this.releaseFirst()
    this.poll(nowMs)
  }

  private startSpurt(seq: number): void {
    this.active = true
    this.termSeq = -1
    this.expected = seq
    this.held = []
    this.stats.spurts++
    this.emit({ t: 'spurt', seq })
  }

  private wasSeen(seq: number): boolean {
    return this.seen[seq % HISTORY] === seq
  }

  /** Emit a packet that is exactly the expected one. */
  private deliver(pkt: VoicePacket): void {
    const seq = pkt.seq & 0xffff
    this.seen[seq % HISTORY] = seq
    if (pkt.payload.length > 0) this.emit({ t: 'frame', seq, payload: pkt.payload })
    if (pkt.terminator) {
      this.emit({ t: 'end' })
      this.active = false
      this.termSeq = seq
      // Anything still held belongs after the terminator: it is a new spurt
      // that overtook it, so keep it for the next push to start from.
      const rest = this.held
      this.held = []
      for (const h of rest) this.push(h.pkt, h.at)
      return
    }
    this.expected = (seq + FRAME_SEQ) & 0xffff
  }

  /** Emit held packets that are now in order. */
  private drain(): void {
    while (this.active && this.held.length > 0 && this.held[0]!.pkt.seq === this.expected) {
      this.deliver(this.held.shift()!.pkt)
    }
  }

  /** Declare the gap before the oldest held packet lost and play on. */
  private releaseFirst(): void {
    const first = this.held[0]
    if (!first || !this.active) return
    while (seqDiff(this.expected, first.pkt.seq) >= FRAME_SEQ) {
      this.emit({ t: 'lost', seq: this.expected })
      this.stats.lost++
      this.expected = (this.expected + FRAME_SEQ) & 0xffff
    }
    // An odd gap (a sender with 10 ms frames) realigns on the held packet.
    this.expected = first.pkt.seq
    this.drain()
  }

  private flushHeld(): void {
    while (this.active && this.held.length > 0) this.releaseFirst()
    this.held = []
  }
}
