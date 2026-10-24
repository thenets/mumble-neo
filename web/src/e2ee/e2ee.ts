// End-to-end encrypted audio in the engine (docs/e2ee.md): this
// connection's agreement key, the peers' verified keys, the sender's
// streams and their keys, received keys, frames held for a key, key
// requests. The engine owns one E2ee; NetSession asks it for the
// announcement in Authenticate, and every voice and share audio frame goes
// through seal() and open().
//
// Rules (section numbers are docs/e2ee.md's):
// - Peers are verified on demand (2.1): when they enter an audience or send
//   a key. A key message waits for its sender's verification.
// - Keys are made lazily, at seal time (5.1): a stream whose audience lost a
//   member retires its key at once; one that only gained members makes the
//   new key and keeps sealing under the old one until the server answered
//   the distribution (make before break, 5.2); at most one key per stream
//   per minRekeyMs.
// - Unknown key ids are held, bounded (3.4), and a sender that keeps sending
//   them is asked for its keys (5.4).
//
// Secrets stay inside this object: sender key bytes, wrap keys and frame
// keys are never logged, returned or put in stats.
//
// Uses only globals common to the DOM and WebWorker libs.

import type { ChannelState, E2eeKey, ServerMessage, UserState } from '../net/proto/gen/neo/v1/neo_pb'
import type { ClientMsgInit, RequestOutcome } from '../net/session'
import type { E2eeStats } from '../contracts/engine'
import type { Identity } from '../net/identity'
import { isVoicePacket } from '../audio/opusToc'
import {
  bodyKey,
  bytesEqual,
  deriveFrameKey,
  deriveWrapKey,
  generateAgreementKey,
  isValidStream,
  keyTranscript,
  openFrame,
  ReplayWindow,
  SENDER_KEY_BYTES,
  sealFrame,
  STREAM_LOOPBACK,
  STREAM_NORMAL,
  STREAM_SHARE_AUDIO,
  unwrapSenderKey,
  verifyAgreementKey,
  wrapSenderKey,
  type AgreementKey,
  type Position3,
} from './crypto'
import { Roster, type TargetEntry } from './roster'

/** s->c voice contexts (net/datagram.ts). */
const CTX_NORMAL = 0
const CTX_SHOUT = 1
const CTX_WHISPER = 2
const CTX_LISTEN = 3
const CTX_LOOPBACK = 31

const TYPE_VOICE = 0
const TYPE_SHARE_AUDIO = 2

/** At most this many entries per E2eeSenderKeys. */
const MAX_ENTRIES = 1024
/** Keys kept per (sender, stream). */
const KEYS_PER_STREAM = 4
/** Key ids remembered as forgotten (their frames are dropped, not held). */
const FORGOTTEN_IDS = 64
/** Frames held per sender for an unknown key. */
const HOLD_FRAMES = 64
/** Key requests answered per second, from everyone together. */
const ANSWERS_PER_SECOND = 10

// E2eeStats (contracts/engine.ts): peers verified / failed; keys made
// (rekeys), wrapped copies sent, distributions refused; keys accepted and
// refused (bad wrap, old id, unverified sender); key requests; frames sealed
// and opened; frames dropped for failing authentication, replay, a context
// that does not fit the key's stream, not being one 20 ms packet, or a key
// that never arrived (noKey); frames held now; per own stream the key in use.
export type { E2eeStats }

export interface E2eeDeps {
  /** Send a request on the control stream (never rejects). */
  request: (msg: ClientMsgInit) => Promise<RequestOutcome>
  subtle?: SubtleCrypto
  /** Monotonic ms. */
  now?: () => number
  /** At most one new key per stream this often (default 100 ms). */
  minRekeyMs?: number
  /** A held frame waits this long for its key (default 2000 ms). */
  holdMs?: number
  /** A replaced key still opens frames this long (default 2000 ms). */
  retireMs?: number
  /** Ask a sender for its keys after unknown key ids for this long (default 500 ms). */
  requestAfterMs?: number
  /** Retry a refused distribution after (default 1000 ms). */
  retryMs?: number
  warn?: (msg: string) => void
}

/** A frame to seal. */
export interface SealInput {
  /** 0 voice, 2 share audio. */
  type: number
  seq: number
  terminator: boolean
  opus: Uint8Array<ArrayBuffer>
  pos?: Position3
}

/** A received frame. */
export interface OpenInput {
  type: number
  /** s->c context (voice only; ignored for share audio). */
  context: number
  sender: number
  seq: number
  terminator: boolean
  body: Uint8Array
  pos?: Uint8Array
}

export interface Opened {
  opus: Uint8Array<ArrayBuffer>
  pos?: Position3
}

interface Peer {
  key: E2eeKey
  fingerprint: string
  /** Settles once: the wrap keys, or null when the key failed verification. */
  ready: Promise<{ to: CryptoKey; from: CryptoKey } | null> | null
  ok: boolean | undefined
}

interface TxKey {
  keyId: number
  stream: number
  /** Raw sender key, kept to answer key requests; zeroed and dropped when retired. */
  raw: Uint8Array<ArrayBuffer> | null
  /** No frame is sealed under it any more. */
  retired: boolean
  fk: Promise<CryptoKey>
  counter: number
  recipients: Set<number>
  /** The server answered every chunk of the distribution. */
  acked: boolean
}

interface Stream {
  id: number
  cur: TxKey | null
  /** A replacement being distributed (make before break). */
  next: TxKey | null
  /** A replacement waiting out the coalescing interval. */
  pending: Promise<TxKey | null> | null
  lastKeyAt: number
}

interface RxKey {
  stream: number
  fk: CryptoKey
  replay: ReplayWindow
  /** When a newer key of the stream arrived (it then only lives retireMs). */
  retiredAt: number | undefined
}

interface Held {
  f: OpenInput
  keyId: number
  at: number
  resolve: (o: Opened | null) => void
}

interface RxSender {
  keys: Map<number, RxKey>
  maxByStream: Map<number, number>
  /** Key ids past the replay check whose frame key is still being derived. */
  deriving: Set<number>
  forgotten: number[]
  held: Held[]
  /** Since when frames keep arriving under unknown key ids. */
  unknownSince: number | undefined
  lastRequestAt: number
}

/** A connection's state; replaced wholesale on every new connection. */
interface Conn {
  dh: AgreementKey
  serverId: Uint8Array
  /** Bound at sync. */
  self: number
  synced: boolean
}

export class E2ee {
  private readonly subtle: SubtleCrypto
  private readonly now: () => number
  private readonly minRekeyMs: number
  private readonly holdMs: number
  private readonly retireMs: number
  private readonly requestAfterMs: number
  private readonly retryMs: number
  private conn: Conn | null = null
  /** Bumped on every connection and reset: async work from an older one is dropped. */
  private epoch = 0
  private readonly roster = new Roster()
  private peers = new Map<number, Peer>()
  private streams = new Map<number, Stream>()
  private rx = new Map<number, RxSender>()
  /** Own loopback keys (stream 31): opened by ourselves only. */
  private loop = new Map<number, RxKey>()
  /** Voice target definitions: the accepted one and the latest sent. */
  private targets = new Map<number, { accepted: TargetEntry[] | undefined; sent: TargetEntry[][] }>()
  private nextKeyId = 1
  /** When each requester last got our keys re-sent. */
  private answered = new Map<number, number>()
  /** When the answers of the last second went out. */
  private answerTimes: number[] = []
  /** Bumped when a voice target definition changes (audiences are cached against it and the roster). */
  private targetsVersion = 0
  private audienceCache = new Map<number, { version: string; set: Set<number> }>()
  private sweepTimer: ReturnType<typeof setTimeout> | null = null
  private st = zeroStats()

  constructor(private readonly deps: E2eeDeps) {
    this.subtle = deps.subtle ?? crypto.subtle
    this.now = deps.now ?? (() => performance.now())
    this.minRekeyMs = deps.minRekeyMs ?? 100
    this.holdMs = deps.holdMs ?? 2000
    this.retireMs = deps.retireMs ?? 2000
    this.requestAfterMs = deps.requestAfterMs ?? 500
    this.retryMs = deps.retryMs ?? 1000
  }

  // ─── connection lifecycle ───────────────────────────────────────────────

  /**
   * A new connection attempt reached ServerHello: make its agreement key and
   * sign the announcement for Authenticate.e2ee_key. Everything from an
   * older connection is dropped.
   */
  async newConnection(identity: Identity, serverId: Uint8Array): Promise<{ dhPublic: Uint8Array<ArrayBuffer>; signature: Uint8Array<ArrayBuffer> }> {
    this.reset()
    const epoch = this.epoch
    const dh = await generateAgreementKey(this.subtle)
    const signature = await identity.sign(await keyTranscript(serverId, identity.spki, dh.publicRaw, this.subtle))
    if (epoch === this.epoch) this.conn = { dh, serverId: new Uint8Array(serverId), self: 0, synced: false }
    return { dhPublic: dh.publicRaw, signature }
  }

  /** The session synced: bind the roster. */
  onSync(self: number, users: readonly UserState[], channels: readonly ChannelState[]): void {
    const c = this.conn
    if (!c) return
    c.self = self
    c.synced = true
    this.roster.reset(self, users, channels)
    this.targets.clear()
    this.prewarm()
  }

  /**
   * Start verifying the peers of target 0's audience (your channel, its
   * links, their listeners), so that a first key does not have to wait for
   * them. Verification is once per peer per connection; peers elsewhere are
   * verified only when they matter.
   */
  private prewarm(): void {
    this.eligible(STREAM_NORMAL)
  }

  /** The session ended: forget everything (a reconnect starts from nothing). */
  reset(): void {
    this.epoch++
    this.conn = null
    for (const s of [...this.rx.keys()]) this.dropRx(s)
    for (const st of this.streams.values()) {
      this.retire(st, 'cur')
      this.retire(st, 'next')
    }
    this.peers = new Map()
    this.streams = new Map()
    this.rx = new Map()
    this.loop = new Map()
    this.targets = new Map()
    this.answered = new Map()
    this.nextKeyId = 1
    this.roster.reset(0, [], [])
    if (this.sweepTimer !== null) clearTimeout(this.sweepTimer)
    this.sweepTimer = null
  }

  dispose(): void {
    this.reset()
  }

  /** Roster deltas, sender keys and key requests (every ServerMessage after the snapshot). */
  onMessage(m: ServerMessage): void {
    if (!this.conn?.synced) return
    const c = m.msg
    switch (c.case) {
      case 'userState': {
        if (!this.roster.user(c.value)) {
          // A fingerprint or agreement key replaced mid-session: the UI may
          // now show something other than what was verified. Never trust
          // that session again; its keys go, and every stream it was in
          // gets a new key at its next frame.
          this.warn(`session ${c.value.session} changed its fingerprint or agreement key; it no longer gets or gives keys`)
          this.peers.delete(c.value.session)
          this.dropRx(c.value.session)
        }
        this.prewarm()
        break
      }
      case 'userRemoved':
        this.forgetUser(c.value.session)
        break
      case 'channelState':
        this.roster.channel(c.value)
        this.prewarm()
        break
      case 'channelRemoved':
        this.roster.removeChannel(c.value.channelId)
        break
      case 'senderKey':
        void this.acceptKey(c.value.sender, c.value.stream, c.value.keyId, c.value.wrapped)
        break
      case 'keyRequest':
        void this.answerRequest(c.value.session)
        break
      default:
        break
    }
  }

  private forgetUser(s: number): void {
    this.roster.removeUser(s)
    this.peers.delete(s)
    this.answered.delete(s)
    this.dropRx(s)
  }

  /** Forget everything received from a session; its held frames are dropped. */
  private dropRx(s: number): void {
    const r = this.rx.get(s)
    if (!r) return
    this.st.held -= r.held.length
    for (const h of r.held) h.resolve(this.drop('noKey'))
    this.rx.delete(s)
  }

  /**
   * A VoiceTargetSet is being sent: its audience follows it at once (a
   * narrowing takes effect before the server answers). Call the returned
   * function with the outcome; a refusal goes back to the accepted one.
   */
  proposeTarget(id: number, entries: readonly TargetEntry[]): (ok: boolean) => void {
    const epoch = this.epoch
    const copy = entries.map((e) => ({ ...e, ...(e.sessions ? { sessions: [...e.sessions] } : {}) }))
    let t = this.targets.get(id)
    if (!t) {
      t = { accepted: undefined, sent: [] }
      this.targets.set(id, t)
    }
    t.sent.push(copy)
    this.targetsVersion++
    return (ok) => {
      if (epoch !== this.epoch) return
      const cur = this.targets.get(id)
      if (!cur) return
      const i = cur.sent.indexOf(copy)
      if (i < 0) return
      cur.sent.splice(i, 1)
      if (ok) cur.accepted = copy
      this.targetsVersion++
    }
  }

  /** The definition a voice target's audience follows: the latest sent, else the accepted one. */
  private targetDef(id: number): TargetEntry[] | undefined {
    const t = this.targets.get(id)
    if (!t) return undefined
    return t.sent.length > 0 ? t.sent[t.sent.length - 1] : t.accepted
  }

  // ─── peers ──────────────────────────────────────────────────────────────

  /** Start (or join) verification of a peer's agreement key. */
  private peer(s: number): Peer | null {
    const u = this.roster.users.get(s)
    if (!u?.key || u.tainted) return null
    let p = this.peers.get(s)
    if (p && p.key !== u.key) p = undefined
    if (!p) {
      p = { key: u.key, fingerprint: u.fingerprint, ready: null, ok: undefined }
      this.peers.set(s, p)
    }
    if (!p.ready) p.ready = this.verify(s, p)
    return p
  }

  private async verify(s: number, p: Peer): Promise<{ to: CryptoKey; from: CryptoKey } | null> {
    try {
      return await this.verifyOnce(s, p)
    } catch {
      // A WebCrypto failure counts as a failed verification, never a rejection.
      if (p.ok === undefined) {
        p.ok = false
        this.st.peersFailed++
      }
      return null
    }
  }

  private async verifyOnce(s: number, p: Peer): Promise<{ to: CryptoKey; from: CryptoKey } | null> {
    const c = this.conn
    if (!c) return null
    const epoch = this.epoch
    const k = p.key
    const fail = () => {
      if (epoch === this.epoch) {
        p.ok = false
        this.st.peersFailed++
      }
      return null
    }
    // Not our own key, nor one another live session announced (a replay).
    if (bytesEqual(k.dhPublic, c.dh.publicRaw)) return fail()
    for (const [other, u] of this.roster.users) if (other !== s && u.key && bytesEqual(u.key.dhPublic, k.dhPublic)) return fail()
    if (k.identitySpki.length !== 91) return fail()
    const pub = await verifyAgreementKey(
      { dhPublic: new Uint8Array(k.dhPublic), signature: new Uint8Array(k.signature), identitySpki: new Uint8Array(k.identitySpki) },
      p.fingerprint,
      c.serverId,
      this.subtle,
    )
    if (!pub || epoch !== this.epoch) return fail()
    const [to, from] = await Promise.all([
      deriveWrapKey(c.dh.privateKey, pub, c.dh.publicRaw, k.dhPublic, this.subtle),
      deriveWrapKey(c.dh.privateKey, pub, k.dhPublic, c.dh.publicRaw, this.subtle),
    ])
    if (epoch !== this.epoch) return null
    p.ok = true
    this.st.peersVerified++
    return { to, from }
  }

  /** The stream's audience from the roster, cached until the roster or a voice target changes. */
  private audience(stream: number): Set<number> {
    if (stream === STREAM_LOOPBACK) return new Set()
    const version = `${this.roster.version}:${this.targetsVersion}`
    const hit = this.audienceCache.get(stream)
    if (hit && hit.version === version) return hit.set
    const set = this.roster.audience(stream, this.targetDef(stream))
    this.audienceCache.set(stream, { version, set })
    return set
  }

  /** The stream's audience among verified peers; starts verifying the others. */
  private eligible(stream: number): Set<number> {
    const aud = this.audience(stream)
    const out = new Set<number>()
    for (const s of aud) {
      const p = this.peer(s)
      if (p?.ok) out.add(s)
    }
    return out
  }

  // ─── sending ────────────────────────────────────────────────────────────

  /**
   * Seal a frame of a stream (0..30 voice target, 31 loopback, 32 share
   * audio). null when there is no session (or it ended meanwhile): the frame
   * must then not be sent at all.
   */
  async seal(stream: number, f: SealInput): Promise<{ body: Uint8Array<ArrayBuffer>; pos?: Uint8Array<ArrayBuffer> } | null> {
    const c = this.conn
    if (!c?.synced) return null
    const epoch = this.epoch
    // A key retired while this frame waited (a member left meanwhile) is
    // never used: take the stream's key again. A burned counter is harmless.
    for (let attempt = 0; attempt < 4; attempt++) {
      const key = await this.keyFor(stream)
      if (!key || epoch !== this.epoch) return null
      const st = this.streams.get(stream)
      if (key.counter > 0xffffffff) {
        // Spent (994 days of speech): retire it; the next frame makes another.
        if (st?.cur === key) this.retire(st, 'cur')
        return null
      }
      const counter = key.counter++
      const fk = await key.fk
      if (epoch !== this.epoch) return null
      if (!this.usable(key)) continue
      const out = await sealFrame(fk, { type: f.type, terminator: f.terminator, sender: c.self, seq: f.seq, keyId: key.keyId, counter }, f.opus, f.pos, this.subtle)
      if (epoch !== this.epoch) return null
      // Retired during the encryption itself: not sent.
      if (!this.usable(key)) continue
      this.st.framesSealed++
      return out
    }
    return null
  }

  /** A key may still seal: not retired, and nobody it went to has left the stream. */
  private usable(key: TxKey): boolean {
    if (key.retired) return false
    if (subset(key.recipients, this.eligible(key.stream))) return true
    const st = this.streams.get(key.stream)
    if (st?.cur === key) this.retire(st, 'cur')
    if (st?.next === key) this.retire(st, 'next')
    return false
  }

  /** The key to seal the next frame of a stream with, making one when needed. */
  private keyFor(stream: number): Promise<TxKey | null> | TxKey | null {
    let st = this.streams.get(stream)
    if (!st) {
      st = { id: stream, cur: null, next: null, pending: null, lastKeyAt: -Infinity }
      this.streams.set(stream, st)
    }
    const want = this.eligible(stream)
    // A member left: the keys that include it are retired at once.
    if (st.cur && !subset(st.cur.recipients, want)) this.retire(st, 'cur')
    if (st.next && !subset(st.next.recipients, want)) this.retire(st, 'next')
    // The replacement is through: switch to it.
    if (st.next?.acked) {
      this.retire(st, 'cur')
      st.cur = st.next
      st.next = null
    }
    const current = st.cur && setEq(st.cur.recipients, want)
    const coming = st.next && setEq(st.next.recipients, want)
    if (!current && !coming && !st.pending) this.makeKey(st)
    if (st.cur) return st.cur
    if (st.next) {
      // Nothing usable yet (first key, or the old one was retired): the new
      // key is used at once; recipients hold frames until it arrives.
      st.cur = st.next
      st.next = null
      return st.cur
    }
    return st.pending
  }

  private retire(st: Stream, which: 'cur' | 'next'): void {
    const k = st[which]
    if (k) {
      k.retired = true
      k.raw?.fill(0)
      k.raw = null
    }
    st[which] = null
  }

  /** Make the stream's next key, no sooner than minRekeyMs after the last. */
  private makeKey(st: Stream): void {
    const epoch = this.epoch
    const wait = st.lastKeyAt + this.minRekeyMs - this.now()
    const make = (): TxKey | null => {
      st.pending = null
      if (epoch !== this.epoch) return null
      st.lastKeyAt = this.now()
      const recipients = this.eligible(st.id)
      const raw = crypto.getRandomValues(new Uint8Array(SENDER_KEY_BYTES))
      const keyId = this.nextKeyId++
      const c = this.conn!
      const k: TxKey = {
        keyId,
        stream: st.id,
        raw,
        fk: deriveFrameKey(raw, c.self, st.id, keyId, this.subtle),
        counter: 0,
        recipients,
        acked: recipients.size === 0,
        retired: false,
      }
      k.fk.catch(() => undefined)
      this.st.rekeys++
      if (st.id === STREAM_LOOPBACK) {
        k.acked = true
        void k.fk.then((fk) => {
          if (epoch === this.epoch) this.addLoopKey(keyId, fk)
        })
      } else if (recipients.size > 0) {
        void this.distribute(st, k, recipients)
      }
      st.next = k
      return k
    }
    // Audience members still being verified (a fraction of a millisecond
    // each): wait for them rather than make a key they miss and another one
    // right after.
    const verifying = this.verifying(st.id)
    if (wait <= 0 && verifying.length === 0) {
      make()
      return
    }
    const delay = wait > 0 ? new Promise<void>((r) => setTimeout(r, wait)) : null
    // verify() never rejects; the catch is a backstop so a stream can never
    // be left waiting on a rejected promise.
    st.pending = Promise.all([delay, ...verifying]).catch(() => undefined).then(() => {
      const k = make()
      // Callers waiting on the pending key take it (and seal under it at once).
      if (k && !st.cur) {
        st.cur = k
        st.next = null
      }
      return st.cur ?? k
    })
  }

  /** Verifications still running for a stream's audience. */
  private verifying(stream: number): Promise<unknown>[] {
    if (stream === STREAM_LOOPBACK) return []
    const out: Promise<unknown>[] = []
    for (const s of this.audience(stream)) {
      const p = this.peer(s)
      if (p && p.ok === undefined && p.ready) out.push(p.ready)
    }
    return out
  }

  private addLoopKey(keyId: number, fk: CryptoKey): void {
    this.loop.set(keyId, { stream: STREAM_LOOPBACK, fk, replay: new ReplayWindow(), retiredAt: undefined })
    // Keep the newest few; older ones expire like any replaced key.
    for (const [id, k] of this.loop) if (id !== keyId && k.retiredAt === undefined) k.retiredAt = this.now()
    if (this.loop.size > KEYS_PER_STREAM) this.loop.delete(Math.min(...this.loop.keys()))
  }

  /** Wrap k for recipients and send it; mark it acked once every chunk is answered. */
  private async distribute(st: Stream, k: TxKey, recipients: Set<number>): Promise<void> {
    const c = this.conn
    // A copy: the key may be retired (and zeroed) while the wraps run.
    const raw = k.raw?.slice()
    if (!c || !raw) return
    try {
      await this.distributeWith(st, k, recipients, c, raw)
    } finally {
      raw.fill(0)
    }
  }

  private async distributeWith(st: Stream, k: TxKey, recipients: Set<number>, c: Conn, raw: Uint8Array<ArrayBuffer>): Promise<void> {
    const epoch = this.epoch
    const entries: { session: number; wrapped: Uint8Array<ArrayBuffer> }[] = []
    await Promise.all(
      [...recipients].map(async (s) => {
        const w = await this.peers.get(s)?.ready
        if (!w || epoch !== this.epoch) return
        entries.push({ session: s, wrapped: await wrapSenderKey(w.to, raw, c.self, s, k.stream, k.keyId, undefined, this.subtle) })
      }),
    )
    if (epoch !== this.epoch) return
    let ok = true
    for (let i = 0; i < entries.length; i += MAX_ENTRIES) {
      const chunk = entries.slice(i, i + MAX_ENTRIES)
      const o = await this.deps.request({ case: 'senderKeys', value: { stream: k.stream, keyId: k.keyId, entries: chunk } })
      if (epoch !== this.epoch) return
      if (o.ok) {
        this.st.keysSent += chunk.length
      } else {
        ok = false
        this.st.keysRefused++
        if (o.error.code === 'disconnected') return
      }
    }
    if (ok) {
      k.acked = true
      return
    }
    // Refused (rate limited, timed out): try again with whatever key the
    // stream then uses, if it still uses this one.
    setTimeout(() => {
      if (epoch !== this.epoch || (st.cur !== k && st.next !== k) || !k.raw) return
      void this.distribute(st, k, k.recipients)
    }, this.retryMs)
  }

  /** A session asked for our keys: re-send the current key of every stream it already holds a key of. */
  private async answerRequest(from: number): Promise<void> {
    const c = this.conn
    const epoch = this.epoch
    // Only sessions in the roster (the map stays bounded by it).
    if (!c || !this.roster.users.has(from)) return
    const now = this.now()
    if (now - (this.answered.get(from) ?? -Infinity) < 1000) return
    // At most ANSWERS_PER_SECOND answers in all, so requests from many
    // sessions cannot spend the sender's key budget on the server.
    this.answerTimes = this.answerTimes.filter((t) => now - t < 1000)
    if (this.answerTimes.length >= ANSWERS_PER_SECOND) return
    this.answerTimes.push(now)
    this.answered.set(from, now)
    const w = await this.peer(from)?.ready
    // A reconnect meanwhile: these wrap keys and this session are gone.
    if (!w || epoch !== this.epoch) return
    for (const st of this.streams.values()) {
      // Only to a requester still in the stream's audience, and only the
      // keys it was given already: nothing new is disclosed.
      if (!this.eligible(st.id).has(from)) continue
      for (const k of [st.cur, st.next]) {
        if (!k?.raw || k.retired || !k.recipients.has(from) || epoch !== this.epoch) continue
        const raw = k.raw.slice()
        const wrapped = await wrapSenderKey(w.to, raw, c.self, from, k.stream, k.keyId, undefined, this.subtle)
        raw.fill(0)
        if (epoch !== this.epoch) return
        const o = await this.deps.request({ case: 'senderKeys', value: { stream: k.stream, keyId: k.keyId, entries: [{ session: from, wrapped }] } })
        if (o.ok) this.st.keysSent++
      }
    }
    this.st.keyRequestsAnswered++
  }

  // ─── receiving ──────────────────────────────────────────────────────────

  private rxOf(s: number): RxSender {
    let r = this.rx.get(s)
    if (!r) {
      r = { keys: new Map(), maxByStream: new Map(), deriving: new Set(), forgotten: [], held: [], unknownSince: undefined, lastRequestAt: -Infinity }
      this.rx.set(s, r)
    }
    return r
  }

  /** A sender key from another session. */
  private async acceptKey(sender: number, stream: number, keyId: number, wrapped: Uint8Array): Promise<void> {
    const c = this.conn
    const epoch = this.epoch
    const reject = () => {
      if (epoch === this.epoch) this.st.keysRejected++
    }
    if (!c || sender === c.self || keyId === 0 || !isValidStream(stream)) return reject()
    // Waits for the sender's verification (queued, not dropped).
    const w = await this.peer(sender)?.ready
    if (!w || epoch !== this.epoch) return reject()
    const raw = await unwrapSenderKey(w.from, wrapped, sender, c.self, stream, keyId, this.subtle)
    if (!raw) return reject()
    if (epoch !== this.epoch || !this.roster.users.has(sender)) {
      raw.fill(0)
      return reject()
    }
    const r = this.rxOf(sender)
    if (keyId <= (r.maxByStream.get(stream) ?? 0) || r.deriving.has(keyId) || r.keys.has(keyId)) {
      raw.fill(0)
      return reject() // replayed, duplicate or older
    }
    // Keys of one stream may finish deriving out of order: an id is spent
    // once it passed this check, and one overtaken by a newer key is still
    // installed (retired, for the frames in flight under it).
    r.deriving.add(keyId)
    let fk: CryptoKey
    try {
      fk = await deriveFrameKey(raw, sender, stream, keyId, this.subtle)
    } catch {
      return reject()
    } finally {
      raw.fill(0)
      r.deriving.delete(keyId)
    }
    if (epoch !== this.epoch || this.rx.get(sender) !== r) return
    r.maxByStream.set(stream, Math.max(keyId, r.maxByStream.get(stream) ?? 0))
    const now = this.now()
    // Keys of one stream may finish deriving out of order: only older ids
    // retire, and one that a newer key overtook arrives already retired.
    let newer = false
    for (const [id, k] of r.keys) {
      if (k.stream !== stream) continue
      if (id < keyId) k.retiredAt ??= now
      else newer = true
    }
    r.keys.set(keyId, { stream, fk, replay: new ReplayWindow(), retiredAt: newer ? now : undefined })
    // Keep KEYS_PER_STREAM per stream: forget the oldest.
    const ofStream = [...r.keys].filter(([, k]) => k.stream === stream).map(([id]) => id).sort((a, b) => a - b)
    while (ofStream.length > KEYS_PER_STREAM) this.forget(r, ofStream.shift()!)
    this.st.keysReceived++
    // Frames that were waiting for it.
    const waiting = r.held.filter((h) => h.keyId === keyId)
    if (waiting.length > 0) {
      r.held = r.held.filter((h) => h.keyId !== keyId)
      this.st.held -= waiting.length
      if (!r.held.some((h) => !r.keys.has(h.keyId))) r.unknownSince = undefined
      for (const h of waiting) void this.open(h.f).then(h.resolve)
    }
  }

  private forget(r: RxSender, keyId: number): void {
    r.keys.delete(keyId)
    r.forgotten.push(keyId)
    if (r.forgotten.length > FORGOTTEN_IDS) r.forgotten.shift()
  }

  /**
   * Open a received frame: its plaintext, or null when it is dropped (no
   * key, failed authentication, replay, a context that does not fit its
   * key, not one 20 ms packet). A frame whose key has not arrived yet
   * resolves when it does (or with null when it expires).
   */
  async open(f: OpenInput): Promise<Opened | null> {
    const c = this.conn
    if (!c?.synced) return null
    const epoch = this.epoch
    const k = bodyKey(f.body)
    if (!k) return this.drop('authFailed')
    let key: RxKey | undefined
    if (f.sender === c.self) {
      // Only loopback, under our own loopback key.
      if (f.type !== TYPE_VOICE || f.context !== CTX_LOOPBACK) return this.drop('wrongContext')
      key = this.loop.get(k.keyId)
      if (!key) return this.drop('noKey')
    } else {
      if (!this.roster.users.has(f.sender)) return this.drop('noKey')
      const r = this.rxOf(f.sender)
      key = r.keys.get(k.keyId)
      if (!key) {
        if (r.forgotten.includes(k.keyId)) return this.drop('noKey')
        return this.hold(f.sender, r, f, k.keyId)
      }
      r.unknownSince = undefined
    }
    if (!fits(f, key.stream)) return this.drop('wrongContext')
    if (key.retiredAt !== undefined && this.now() - key.retiredAt > this.retireMs) return this.drop('noKey')
    if (!key.replay.check(k.counter)) return this.drop('replayed')
    const o = await openFrame(key.fk, { type: f.type, terminator: f.terminator, sender: f.sender, seq: f.seq }, f.body, f.pos, this.subtle)
    if (epoch !== this.epoch) return null
    if (!o) return this.drop('authFailed')
    // Two copies of one counter can race through decryption: only the first counts.
    if (!key.replay.check(k.counter)) return this.drop('replayed')
    key.replay.accept(k.counter)
    if (f.terminator ? o.opus.length !== 0 : !isVoicePacket(o.opus)) return this.drop('badPacket')
    this.st.framesOpened++
    return o.pos ? { opus: o.opus, pos: o.pos } : { opus: o.opus }
  }

  private drop(why: 'authFailed' | 'replayed' | 'wrongContext' | 'badPacket' | 'noKey'): null {
    this.st[why]++
    return null
  }

  private hold(sender: number, r: RxSender, f: OpenInput, keyId: number): Promise<Opened | null> {
    const now = this.now()
    r.unknownSince ??= now
    if (now - r.unknownSince >= this.requestAfterMs && now - r.lastRequestAt >= 2000) {
      r.lastRequestAt = now
      this.st.keyRequestsSent++
      void this.deps.request({ case: 'keyRequest', value: { session: sender } })
    }
    return new Promise((resolve) => {
      r.held.push({ f: { ...f, body: f.body.slice(), ...(f.pos ? { pos: f.pos.slice() } : {}) }, keyId, at: now, resolve })
      this.st.held++
      if (r.held.length > HOLD_FRAMES) {
        r.held.shift()!.resolve(this.drop('noKey'))
        this.st.held--
      }
      this.scheduleSweep()
    })
  }

  /** Expire held frames past holdMs. */
  private scheduleSweep(): void {
    if (this.sweepTimer !== null) return
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = null
      const now = this.now()
      let left = 0
      for (const r of this.rx.values()) {
        const keep: Held[] = []
        for (const h of r.held) {
          if (now - h.at >= this.holdMs) {
            this.st.held--
            h.resolve(this.drop('noKey'))
          } else keep.push(h)
        }
        r.held = keep
        left += keep.length
      }
      if (left > 0) this.scheduleSweep()
    }, Math.max(50, this.holdMs / 4))
  }

  // ─── stats ──────────────────────────────────────────────────────────────

  stats(): E2eeStats {
    const streams: E2eeStats['streams'] = {}
    for (const st of this.streams.values()) {
      if (st.cur) streams[st.id] = { keyId: st.cur.keyId, audience: st.cur.recipients.size }
    }
    return { ...this.st, streams }
  }

  private warn(msg: string): void {
    ;(this.deps.warn ?? ((m: string) => console.warn(`e2ee: ${m}`)))(msg)
  }
}

/** Whether a frame's type and context fit the stream of the key that opened it. */
function fits(f: OpenInput, stream: number): boolean {
  if (stream === STREAM_SHARE_AUDIO) return f.type === TYPE_SHARE_AUDIO
  if (f.type !== TYPE_VOICE) return false
  if (stream === STREAM_NORMAL) return f.context === CTX_NORMAL || f.context === CTX_LISTEN
  if (stream === STREAM_LOOPBACK) return f.context === CTX_LOOPBACK
  return f.context === CTX_SHOUT || f.context === CTX_WHISPER || f.context === CTX_LISTEN
}

function subset(a: Set<number>, b: Set<number>): boolean {
  for (const x of a) if (!b.has(x)) return false
  return true
}

function setEq(a: Set<number>, b: Set<number>): boolean {
  return a.size === b.size && subset(a, b)
}


function zeroStats(): Omit<E2eeStats, 'streams'> {
  return {
    peersVerified: 0,
    peersFailed: 0,
    rekeys: 0,
    keysSent: 0,
    keysRefused: 0,
    keysReceived: 0,
    keysRejected: 0,
    keyRequestsSent: 0,
    keyRequestsAnswered: 0,
    framesSealed: 0,
    framesOpened: 0,
    authFailed: 0,
    replayed: 0,
    wrongContext: 0,
    badPacket: 0,
    noKey: 0,
    held: 0,
  }
}

