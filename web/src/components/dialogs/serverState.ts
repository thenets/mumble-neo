// The dialogs' only view of server state, and the one file that couples them
// to it. For now it keeps its own small store per Engine, fed by the Engine
// 'event' stream; the integrator can rewire useServerState() (and
// usePermissions) onto the UI core store without touching any dialog.
//
// The store must see the 'sync' snapshot, so attach it before connecting:
// attachServerState(engine) (useServerState() attaches lazily otherwise).

import { useEffect, useSyncExternalStore } from 'react'
import type { Channel, ChannelId, ServerConfig, ServerEvent, SessionId, User } from '../../contracts/domain'
import { Perm, ROOT_CHANNEL } from '../../contracts/domain'
import type { Engine } from '../../contracts/engine'
import { useEngine } from './engineContext'

export interface ServerState {
  /** Your session, once synced. */
  session: SessionId | null
  config: ServerConfig | null
  welcomeText: string
  channels: ReadonlyMap<ChannelId, Channel>
  users: ReadonlyMap<SessionId, User>
  /** Known permission masks by channel (Cached bit stripped). */
  permissions: ReadonlyMap<ChannelId, number>
}

const EMPTY: ServerState = {
  session: null,
  config: null,
  welcomeText: '',
  channels: new Map(),
  users: new Map(),
  permissions: new Map(),
}

/** Apply one server event (pure; exported for tests). */
export function reduceServerState(s: ServerState, e: ServerEvent): ServerState {
  switch (e.kind) {
    case 'sync':
      return {
        session: e.session,
        config: e.config,
        welcomeText: e.welcomeText,
        channels: new Map(e.channels.map((c) => [c.id, c])),
        users: new Map(e.users.map((u) => [u.session, u])),
        permissions: new Map([[ROOT_CHANNEL, e.rootPermissions & ~Perm.Cached]]),
      }
    case 'config':
      return { ...s, config: e.config }
    case 'channelState': {
      const { linksAdd, linksRemove, ...rest } = e.channel
      const prev = s.channels.get(rest.id)
      const base: Channel = prev ?? {
        id: rest.id,
        parent: ROOT_CHANNEL,
        name: '',
        position: 0,
        temporary: false,
        maxUsers: 0,
        links: [],
        canEnter: true,
        enterRestricted: false,
      }
      const next: Channel = { ...base, ...rest }
      if (linksAdd) next.links = [...new Set([...next.links, ...linksAdd])]
      if (linksRemove) next.links = next.links.filter((l) => !linksRemove.includes(l))
      const channels = new Map(s.channels).set(next.id, next)
      // Links are symmetric; mirror the delta on the other side.
      for (const other of linksAdd ?? []) {
        const o = channels.get(other)
        if (o && !o.links.includes(next.id)) channels.set(other, { ...o, links: [...o.links, next.id] })
      }
      for (const other of linksRemove ?? []) {
        const o = channels.get(other)
        if (o && o.links.includes(next.id)) channels.set(other, { ...o, links: o.links.filter((l) => l !== next.id) })
      }
      return { ...s, channels }
    }
    case 'channelRemoved': {
      const channels = new Map(s.channels)
      channels.delete(e.id)
      for (const [id, c] of channels) if (c.links.includes(e.id)) channels.set(id, { ...c, links: c.links.filter((l) => l !== e.id) })
      return { ...s, channels }
    }
    case 'userState': {
      const { listeningAdd, listeningRemove, ...rest } = e.user
      const prev = s.users.get(rest.session)
      const base: User = prev ?? {
        session: rest.session,
        name: '',
        channel: ROOT_CHANNEL,
        mute: false,
        deaf: false,
        suppress: false,
        selfMute: false,
        selfDeaf: false,
        prioritySpeaker: false,
        recording: false,
        listening: [],
      }
      const next: User = { ...base, ...rest }
      if (listeningAdd) next.listening = [...new Set([...next.listening, ...listeningAdd])]
      if (listeningRemove) next.listening = next.listening.filter((c) => !listeningRemove.includes(c))
      // An empty hash means "cleared".
      if (next.avatarHash && next.avatarHash.length === 0) delete next.avatarHash
      if (next.commentHash && next.commentHash.length === 0) delete next.commentHash
      return { ...s, users: new Map(s.users).set(next.session, next) }
    }
    case 'userRemoved': {
      const users = new Map(s.users)
      users.delete(e.session)
      return { ...s, users }
    }
    case 'permission': {
      const permissions = e.flush ? new Map<ChannelId, number>() : new Map(s.permissions)
      permissions.set(e.channel, e.permissions & ~Perm.Cached)
      return { ...s, permissions }
    }
    default:
      return s
  }
}

interface Store {
  state: ServerState
  listeners: Set<() => void>
  pending: Set<ChannelId>
}

const stores = new WeakMap<Engine, Store>()

/** Start tracking an engine's events (idempotent). Call before connect(). */
export function attachServerState(engine: Engine): void {
  if (stores.has(engine)) return
  const store: Store = { state: EMPTY, listeners: new Set(), pending: new Set() }
  stores.set(engine, store)
  engine.on('event', (e) => {
    const next = reduceServerState(store.state, e)
    if (next === store.state) return
    store.state = next
    if (e.kind === 'permission') store.pending.delete(e.channel)
    if (e.kind === 'permission' && e.flush) store.pending.clear()
    for (const f of [...store.listeners]) f()
  })
  engine.on('status', (st) => {
    if (st.phase === 'idle' || st.phase === 'reconnecting') {
      store.state = EMPTY
      store.pending.clear()
      for (const f of [...store.listeners]) f()
    }
  })
}

function storeFor(engine: Engine): Store {
  attachServerState(engine)
  return stores.get(engine)!
}

/** The current server state for the engine in EngineContext. */
export function useServerState(): ServerState {
  const engine = useEngine()
  const store = storeFor(engine)
  return useSyncExternalStore(
    (f) => {
      store.listeners.add(f)
      return () => store.listeners.delete(f)
    },
    () => store.state,
    () => store.state,
  )
}

/**
 * Your permission mask in a channel, or undefined while unknown (a
 * PermissionQuery is sent). Root-only bits are always read from the root.
 */
export function usePermissions(channel: ChannelId | undefined): number | undefined {
  const engine = useEngine()
  const state = useServerState()
  const known = channel === undefined ? undefined : state.permissions.get(channel)
  const connected = state.session !== null
  useEffect(() => {
    if (channel === undefined || known !== undefined || !connected) return
    const store = storeFor(engine)
    if (store.pending.has(channel)) return
    store.pending.add(channel)
    void engine.send({ type: 'permissionQuery', channel }).then((r) => {
      store.pending.delete(channel)
      if (!r.ok) return
      // The real engine also emits a 'permission' event; record the reply in
      // case it does not.
      if (store.state.permissions.get(channel) !== r.value.permissions) {
        store.state = reduceServerState(store.state, { kind: 'permission', channel, permissions: r.value.permissions, flush: false })
        for (const f of [...store.listeners]) f()
      }
    })
  }, [engine, channel, known, connected])
  return known
}

/** Whether `perm` is granted; undefined while unknown. Root-only bits use the root mask. */
export function useCan(channel: ChannelId | undefined, perm: number): boolean | undefined {
  const rootOnly = (perm & (Perm.Kick | Perm.Ban | Perm.Register | Perm.SelfRegister | Perm.ResetUserContent)) !== 0
  const mask = usePermissions(rootOnly ? ROOT_CHANNEL : channel)
  if (mask === undefined) return undefined
  return (mask & perm) === perm
}
