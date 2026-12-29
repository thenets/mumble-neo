// A stand-in for the server's half of end-to-end encrypted audio, for unit
// tests: peers are real E2ee instances (each with its own identity and
// agreement key); this relays their sender keys and key requests the way
// server/internal/state/handle_e2ee.go does, keeps the roster they all see,
// and lets a test play a malicious server (drop, alter or replay what it
// relays). Not used by the app.

import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { loadIdentity, memoryStore, type Identity } from '../net/identity'
import { ChannelStateSchema, ServerMessageSchema, UserStateSchema, type ServerMessage, type UserState } from '../net/proto/gen/neo/v1/neo_pb'
import type { ClientMsgInit, RequestOutcome } from '../net/session'
import type { FakeTransport } from '../net/fakeTransport'
import { E2ee, type E2eeDeps } from './e2ee'

export const SERVER_ID = new Uint8Array(16).fill(0xbb)

/**
 * For engine tests over a FakeTransport: make real E2ee peers for the other
 * sessions of a snapshot and play the server between them and the engine
 * (sender keys and key requests are relayed out of sight of next()/drain(),
 * and answered OK). serverId must be what the test's ServerHello sent.
 * Returns the peers and their UserState inits (fingerprint and agreement
 * key filled in), plus the engine's own; call peers' onSync with
 * syncPeers() once the snapshot is pushed.
 */
export async function transportPeers(
  t: FakeTransport,
  self: { session: number; identity: Identity; key: { dhPublic: Uint8Array; signature: Uint8Array } },
  others: { session: number; identity: Identity }[],
  serverId: Uint8Array,
): Promise<{ peers: Map<number, E2ee>; users: Map<number, UserInit> }> {
  const peers = new Map<number, E2ee>()
  const users = new Map<number, UserInit>()
  users.set(self.session, { session: self.session, fingerprint: self.identity.fingerprint, e2eeKey: { ...self.key, identitySpki: self.identity.spki } })
  const relay = (from: number, msg: ClientMsgInit): boolean => {
    if (msg.case === 'senderKeys') {
      for (const e of msg.value.entries ?? []) {
        const value = { sender: from, stream: msg.value.stream ?? 0, keyId: msg.value.keyId ?? 0, wrapped: e.wrapped ?? new Uint8Array() }
        if (e.session === self.session) t.push({ msg: { case: 'senderKey', value } })
        else peers.get(e.session ?? 0)?.onMessage(create(ServerMessageSchema, { msg: { case: 'senderKey', value } }))
      }
      return true
    }
    if (msg.case === 'keyRequest') {
      const value = { session: from }
      if (msg.value.session === self.session) t.push({ msg: { case: 'keyRequest', value } })
      else peers.get(msg.value.session ?? 0)?.onMessage(create(ServerMessageSchema, { msg: { case: 'keyRequest', value } }))
      return true
    }
    return false
  }
  for (const o of others) {
    const e = new E2ee({ minRekeyMs: 0, warn: () => undefined, request: async (msg) => (relay(o.session, msg), { ok: true, reply: create(ServerMessageSchema) }) })
    const key = await e.newConnection(o.identity, serverId)
    peers.set(o.session, e)
    users.set(o.session, { session: o.session, fingerprint: o.identity.fingerprint, e2eeKey: { ...key, identitySpki: o.identity.spki } })
  }
  t.intercept = (m) => {
    if (!relay(self.session, m.msg as ClientMsgInit)) return false
    t.push({ req: m.req, msg: { case: 'result', value: {} } })
    return true
  }
  return { peers, users }
}

/** Sync transportPeers' peers with the snapshot the engine was sent. */
export function syncPeers(peers: Map<number, E2ee>, users: UserInit[], channels: MessageInitShape<typeof ChannelStateSchema>[]): void {
  for (const [s, e] of peers) e.onSync(s, users.map((u) => create(UserStateSchema, u)), channels.map((c) => create(ChannelStateSchema, c)))
}

export type UserInit = MessageInitShape<typeof UserStateSchema>

export interface FakePeer {
  session: number
  name: string
  identity: Identity
  e2ee: E2ee
  key: { dhPublic: Uint8Array<ArrayBuffer>; signature: Uint8Array<ArrayBuffer> }
}

/** What the server is asked to deliver; return null to drop it, or another message to substitute. */
export type Relay = (to: number, m: ServerMessage) => ServerMessage | null

export class FakeE2eeServer {
  readonly peers = new Map<number, FakePeer>()
  /** The roster every peer is shown (session -> UserState). */
  readonly users = new Map<number, UserState>()
  readonly channels = [0, 1, 2, 3].map((id) => create(ChannelStateSchema, { channelId: id, ...(id ? { parent: 0 } : {}), name: `c${id}` }))
  /** Everything relayed, in order (for replay tests). */
  readonly log: { to: number; m: ServerMessage }[] = []
  relay: Relay = (_to, m) => m
  /** Refuse requests (rate limit) while it returns true. */
  refuse: (from: number, msg: ClientMsgInit) => boolean = () => false
  /** Delay a sender-key acknowledgement after forwarding its wrapped keys. */
  senderKeysAck?: (from: number, keyId: number, reply: Promise<RequestOutcome>) => Promise<void> | undefined

  constructor(private readonly opts: Partial<Omit<E2eeDeps, 'request'>> = {}) {}

  /** Make a peer, connect it (agreement key) and put it in the roster in channel. */
  async add(session: number, name: string, channel = 1, extra: Partial<UserInit> = {}): Promise<FakePeer> {
    const identity = await loadIdentity({ store: memoryStore(), persist: async () => undefined })
    const e2ee = new E2ee({ ...this.opts, warn: () => undefined, request: (msg) => this.request(session, msg) })
    const key = await e2ee.newConnection(identity, SERVER_ID)
    const p: FakePeer = { session, name, identity, e2ee, key }
    this.peers.set(session, p)
    this.users.set(
      session,
      create(UserStateSchema, {
        session,
        name,
        channelId: channel,
        fingerprint: identity.fingerprint,
        e2eeKey: { ...key, identitySpki: identity.spki },
        ...extra,
      } as UserInit),
    )
    return p
  }

  /** Sync every peer with the current roster (call once after adding). */
  syncAll(): void {
    for (const p of this.peers.values()) p.e2ee.onSync(p.session, [...this.users.values()], this.channels)
  }

  /** Connect one more peer later: it syncs, everyone else gets its join. */
  async join(session: number, name: string, channel = 1, extra: Partial<UserInit> = {}): Promise<FakePeer> {
    const p = await this.add(session, name, channel, extra)
    p.e2ee.onSync(session, [...this.users.values()], this.channels)
    const u = this.users.get(session)!
    for (const [s, o] of this.peers) if (s !== session) o.e2ee.onMessage(create(ServerMessageSchema, { msg: { case: 'userState', value: u } }))
    return p
  }

  /** A roster delta to everyone (and the roster). */
  delta(u: UserInit): void {
    const d = create(UserStateSchema, u)
    const cur = this.users.get(d.session)
    if (cur) {
      if (d.channelId !== undefined) cur.channelId = d.channelId
      cur.listening = [...new Set([...cur.listening, ...d.listeningAdd])].filter((c) => !d.listeningRemove.includes(c))
    }
    for (const p of this.peers.values()) p.e2ee.onMessage(create(ServerMessageSchema, { msg: { case: 'userState', value: d } }))
  }

  /** A session leaves. */
  remove(session: number): void {
    this.users.delete(session)
    this.peers.get(session)?.e2ee.dispose()
    this.peers.delete(session)
    for (const p of this.peers.values()) {
      p.e2ee.onMessage(create(ServerMessageSchema, { msg: { case: 'userRemoved', value: { session } } }))
    }
  }

  deliver(to: number, m: ServerMessage): void {
    const out = this.relay(to, m)
    if (!out) return
    this.log.push({ to, m: out })
    this.peers.get(to)?.e2ee.onMessage(out)
  }

  private request(from: number, msg: ClientMsgInit): Promise<RequestOutcome> {
    const reply: Promise<RequestOutcome> = Promise.resolve().then(() => this.respond(from, msg, reply))
    return reply
  }

  private async respond(from: number, msg: ClientMsgInit, reply: Promise<RequestOutcome>): Promise<RequestOutcome> {
    if (this.refuse(from, msg)) return { ok: false, error: { code: 'rate-limited', message: 'rate limited' } }
    if (msg.case === 'senderKeys') {
      const v = msg.value
      for (const e of v.entries ?? []) {
        this.deliver(
          e.session ?? 0,
          create(ServerMessageSchema, { msg: { case: 'senderKey', value: { sender: from, stream: v.stream ?? 0, keyId: v.keyId ?? 0, wrapped: e.wrapped ?? new Uint8Array() } } }),
        )
      }
      const ack = this.senderKeysAck?.(from, v.keyId ?? 0, reply)
      if (ack) await ack
    } else if (msg.case === 'keyRequest') {
      this.deliver(msg.value.session ?? 0, create(ServerMessageSchema, { msg: { case: 'keyRequest', value: { session: from } } }))
    }
    return { ok: true, reply: create(ServerMessageSchema, { msg: { case: 'result', value: {} } }) }
  }
}
