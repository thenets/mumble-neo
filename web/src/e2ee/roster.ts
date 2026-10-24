// Who gets a sender key (docs/e2ee.md section 4): the engine's own view of
// channels, links, users and listens, kept from the snapshot and the deltas,
// and the audience of each stream computed from it. An audience is a
// superset of everyone the server's router (server/internal/voice/build.go)
// could deliver that stream to: the router also needs Speak in linked
// channels, Whisper, group membership and a hearing recipient, which only
// ever shrink its set.
//
// Uses only globals common to the DOM and WebWorker libs.

import type { ChannelState, E2eeKey, UserState } from '../net/proto/gen/neo/v1/neo_pb'
import { bytesEqual, STREAM_NORMAL, STREAM_SHARE_AUDIO } from './crypto'

/** One VoiceTargetSet entry, as the engine sent it. */
export interface TargetEntry {
  sessions?: readonly number[]
  channel?: number
  links?: boolean
  children?: boolean
}

export interface RosterUser {
  channel: number
  listening: Set<number>
  fingerprint: string
  /** The agreement key the snapshot or join published; never replaced. */
  key: E2eeKey | undefined
  /**
   * The server later announced another fingerprint or agreement key for
   * this session: what the UI shows may no longer be what was verified, so
   * the session is never trusted again (docs/e2ee.md section 2.1).
   */
  tainted: boolean
}

interface RosterChannel {
  parent: number | undefined
  links: Set<number>
}

export class Roster {
  self = 0
  /** Bumped on every change (audiences are cached against it). */
  version = 0
  readonly users = new Map<number, RosterUser>()
  private readonly channels = new Map<number, RosterChannel>()

  /** Replace everything with a sync snapshot. */
  reset(self: number, users: readonly UserState[], channels: readonly ChannelState[]): void {
    this.version++
    this.self = self
    this.users.clear()
    this.channels.clear()
    for (const c of channels) this.channel(c)
    for (const u of users) this.user(u)
  }

  /** Apply a ChannelState (snapshot or delta). */
  channel(c: ChannelState): void {
    this.version++
    let ch = this.channels.get(c.channelId)
    if (!ch) {
      ch = { parent: undefined, links: new Set() }
      this.channels.set(c.channelId, ch)
    }
    if (c.parent !== undefined) ch.parent = c.channelId === 0 ? undefined : c.parent
    // A full list (snapshot, or a channel's first appearance) replaces; the
    // deltas add and remove.
    if (c.links.length > 0) ch.links = new Set(c.links)
    for (const l of c.linksAdd) ch.links.add(l)
    for (const l of c.linksRemove) ch.links.delete(l)
  }

  removeChannel(id: number): void {
    this.version++
    this.channels.delete(id)
  }

  /**
   * Apply a UserState (snapshot or delta). Returns false when it changes the
   * session's fingerprint or agreement key after the first: neither ever
   * changes for a session, so the session is tainted (never trusted again).
   */
  user(u: UserState): boolean {
    this.version++
    let cur = this.users.get(u.session)
    if (!cur) {
      cur = { channel: 0, listening: new Set(), fingerprint: '', key: undefined, tainted: false }
      this.users.set(u.session, cur)
    }
    if (u.channelId !== undefined) cur.channel = u.channelId
    let ok = true
    if (u.fingerprint !== undefined && u.fingerprint !== '') {
      if (cur.fingerprint === '') cur.fingerprint = u.fingerprint
      else if (cur.fingerprint !== u.fingerprint) ok = false
    }
    if (u.listening.length > 0) cur.listening = new Set(u.listening)
    for (const l of u.listeningAdd) cur.listening.add(l)
    for (const l of u.listeningRemove) cur.listening.delete(l)
    if (u.e2eeKey !== undefined) {
      if (cur.key === undefined) cur.key = u.e2eeKey
      else if (!sameKey(cur.key, u.e2eeKey)) ok = false
    }
    if (!ok) cur.tainted = true
    return ok
  }

  removeUser(session: number): void {
    this.version++
    this.users.delete(session)
  }

  /** The transitive link closure of a channel, itself included (links are undirected). */
  closure(start: number): Set<number> {
    const out = new Set<number>([start])
    const queue = [start]
    while (queue.length > 0) {
      const c = queue.shift()!
      for (const l of this.neighbours(c)) {
        if (!out.has(l)) {
          out.add(l)
          queue.push(l)
        }
      }
    }
    return out
  }

  private neighbours(c: number): Set<number> {
    const out = new Set(this.channels.get(c)?.links ?? [])
    // Undirected: a link listed only on the other end counts too.
    for (const [id, ch] of this.channels) if (ch.links.has(c)) out.add(id)
    out.delete(c)
    return out
  }

  /** Every channel below c (not c). */
  private descendants(c: number): number[] {
    const out: number[] = []
    const queue = [c]
    while (queue.length > 0) {
      const p = queue.shift()!
      for (const [id, ch] of this.channels) {
        if (ch.parent === p && id !== p) {
          out.push(id)
          queue.push(id)
        }
      }
    }
    return out
  }

  /** Sessions in, or listening to, any of the channels (yourself excluded). */
  private inOrListening(chans: Set<number>, out: Set<number>): void {
    for (const [s, u] of this.users) {
      if (s === this.self) continue
      if (chans.has(u.channel)) {
        out.add(s)
        continue
      }
      for (const l of u.listening) {
        if (chans.has(l)) {
          out.add(s)
          break
        }
      }
    }
  }

  /**
   * The audience of a stream: 0 target 0, 1..30 a voice target (its
   * definition given), 32 share audio. Loopback and anything else: nobody.
   */
  audience(stream: number, target?: readonly TargetEntry[]): Set<number> {
    const out = new Set<number>()
    const me = this.users.get(this.self)
    if (stream === STREAM_NORMAL) {
      if (me) this.inOrListening(this.closure(me.channel), out)
    } else if (stream === STREAM_SHARE_AUDIO) {
      if (me) for (const [s, u] of this.users) if (s !== this.self && u.channel === me.channel) out.add(s)
    } else if (stream >= 1 && stream <= 30) {
      for (const e of target ?? []) {
        for (const s of e.sessions ?? []) if (s !== this.self && this.users.has(s)) out.add(s)
        if (e.channel === undefined || !this.channels.has(e.channel)) continue
        const chans = e.links ? this.closure(e.channel) : new Set([e.channel])
        if (e.children) for (const d of this.descendants(e.channel)) chans.add(d)
        this.inOrListening(chans, out)
      }
    }
    return out
  }
}

function sameKey(a: E2eeKey, b: E2eeKey): boolean {
  return bytesEqual(a.dhPublic, b.dhPublic) && bytesEqual(a.signature, b.signature) && bytesEqual(a.identitySpki, b.identitySpki)
}

