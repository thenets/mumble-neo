// The app state and its reducer: a pure function over ConnectionStatus
// changes and the ServerEvent union. A `sync` snapshot replaces the world;
// deltas upsert or remove one channel or user. Talking (up to 50 edges a
// second), the mic level and engine stats live in their own stores
// (talking.ts, stats.ts) so they never touch this state.

import {
  Perm,
  ROOT_CHANNEL,
  type Channel,
  type ChannelDelta,
  type ChannelId,
  type ChatLine,
  type ServerConfig,
  type ServerEvent,
  type SessionId,
  type User,
  type UserDelta,
} from '../contracts/domain'
import type { ConnectionStatus } from '../contracts/engine'
import type { ClientError } from '../contracts/errors'
import { subtree } from './tree'

/** Keep the scrollback bounded: a long-lived tab must not grow without limit. */
export const MAX_CHAT_LINES = 400

export interface AppState {
  status: ConnectionStatus
  /** A sync arrived since the last connect(): the workspace is showing. */
  synced: boolean
  session: SessionId | null
  config: ServerConfig | null
  welcomeText: string
  channels: ReadonlyMap<ChannelId, Channel>
  users: ReadonlyMap<SessionId, User>
  /** Your permissions per channel, as far as the server told us (Cached bit stripped). */
  permissions: ReadonlyMap<ChannelId, number>
  /** Bumped by every PermissionInfo{flush}: a query answered across one is stale. */
  permEpoch: number
  /** state_version of the last applied delta. */
  version: number
  chat: readonly ChatLine[]
  chatSeq: number
  /** The error that sent us back to the join screen. */
  joinError: ClientError | null
}

export const initialState: AppState = {
  status: { phase: 'idle' },
  synced: false,
  session: null,
  config: null,
  welcomeText: '',
  channels: new Map(),
  users: new Map(),
  permissions: new Map(),
  permEpoch: 0,
  version: 0,
  chat: [],
  chatSeq: 0,
  joinError: null,
}

export type Action =
  | { type: 'status'; status: ConnectionStatus }
  | { type: 'event'; event: ServerEvent }
  /** A line you sent (the server does not echo your own text back). */
  | { type: 'chat'; line: Omit<ChatLine, 'id'> }
  | { type: 'system'; text: string }
  | { type: 'permission'; channel: ChannelId; permissions: number }
  /** connect() was called: forget the last join error. */
  | { type: 'connecting' }

const EMPTY_WORLD = {
  synced: false,
  session: null,
  config: null,
  welcomeText: '',
  channels: new Map<ChannelId, Channel>(),
  users: new Map<SessionId, User>(),
  permissions: new Map<ChannelId, number>(),
  version: 0,
} satisfies Partial<AppState>

export function pushChat(state: AppState, line: Omit<ChatLine, 'id'>): AppState {
  const id = state.chatSeq + 1
  const chat = state.chat.length >= MAX_CHAT_LINES ? state.chat.slice(state.chat.length - MAX_CHAT_LINES + 1) : state.chat.slice()
  chat.push({ ...line, id })
  return { ...state, chat, chatSeq: id }
}

export function systemLine(state: AppState, text: string): AppState {
  return pushChat(state, { from: '', fromSession: 0, text, scope: 'system', at: Date.now() })
}

export function reduce(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'status':
      return applyStatus(state, action.status)
    case 'event':
      return applyEvent(state, action.event)
    case 'chat':
      return pushChat(state, action.line)
    case 'system':
      return systemLine(state, action.text)
    case 'permission': {
      const permissions = new Map(state.permissions)
      permissions.set(action.channel, action.permissions & ~Perm.Cached)
      return { ...state, permissions }
    }
    case 'connecting':
      return { ...state, joinError: null }
  }
}

function applyStatus(state: AppState, status: ConnectionStatus): AppState {
  switch (status.phase) {
    case 'idle':
      // Back to the join screen: the world is gone, the reason stays.
      return { ...state, ...EMPTY_WORLD, status, joinError: status.error ?? null, chat: [] }
    case 'unsupported':
      return { ...state, ...EMPTY_WORLD, status }
    case 'reconnecting':
      // Keep the (stale) world under the banner.
      return { ...state, status }
    default:
      return { ...state, status }
  }
}

function isStale(state: AppState, version: number): boolean {
  return version > 0 && version <= state.version
}

function nameOf(state: AppState, session: SessionId): string {
  if (session === 0) return 'the server'
  return state.users.get(session)?.name ?? `#${session}`
}

function applyEvent(state: AppState, e: ServerEvent): AppState {
  switch (e.kind) {
    case 'sync': {
      const reconnected = state.synced
      let next: AppState = {
        ...state,
        synced: true,
        session: e.session,
        config: e.config,
        welcomeText: e.welcomeText,
        channels: new Map(e.channels.map((c) => [c.id, normalizeChannel(c)])),
        users: new Map(e.users.map((u) => [u.session, normalizeUser(u)])),
        permissions: new Map([[ROOT_CHANNEL, e.rootPermissions & ~Perm.Cached]]),
        permEpoch: state.permEpoch + 1,
        version: e.version,
        joinError: null,
      }
      if (reconnected) next = systemLine(next, 'Reconnected.')
      // The welcome text opens the chat once per join; a reconnect repeats
      // it only when the server changed it meanwhile.
      if (e.welcomeText.trim() && (!reconnected || e.welcomeText !== state.welcomeText)) {
        next = pushChat(next, { from: 'server', fromSession: 0, text: e.welcomeText, scope: 'system', at: Date.now(), welcome: true })
      }
      return next
    }
    case 'config': {
      // Re-sent when an admin changed a setting: the whole configuration,
      // plus the welcome text when that changed, which opens in the chat
      // as it does on joining.
      let next: AppState = { ...state, config: e.config }
      if (e.welcomeText !== undefined && e.welcomeText !== state.welcomeText) {
        next = { ...next, welcomeText: e.welcomeText }
        if (e.welcomeText.trim()) {
          next = pushChat(next, { from: 'server', fromSession: 0, text: e.welcomeText, scope: 'system', at: Date.now(), welcome: true })
        }
      }
      return next
    }
    case 'channelState':
      if (isStale(state, e.version)) return state
      return { ...state, channels: upsertChannel(state.channels, e.channel), version: Math.max(state.version, e.version) }
    case 'channelRemoved': {
      if (isStale(state, e.version)) return state
      if (!state.channels.has(e.id)) return { ...state, version: Math.max(state.version, e.version) }
      const gone = new Set(subtree(state.channels, e.id))
      const channels = new Map<ChannelId, Channel>()
      for (const [id, ch] of state.channels) {
        if (gone.has(id)) continue
        channels.set(id, ch.links.some((l) => gone.has(l)) ? { ...ch, links: ch.links.filter((l) => !gone.has(l)) } : ch)
      }
      const permissions = new Map(state.permissions)
      for (const id of gone) permissions.delete(id)
      return { ...state, channels, permissions, version: Math.max(state.version, e.version) }
    }
    case 'userState': {
      if (isStale(state, e.version)) return state
      const known = state.users.has(e.user.session)
      const users = new Map(state.users)
      users.set(e.user.session, applyUserDelta(state.users.get(e.user.session), e.user))
      let next: AppState = { ...state, users, version: Math.max(state.version, e.version) }
      if (!known && state.synced && e.user.session !== state.session) {
        next = systemLine(next, `${e.user.name ?? `#${e.user.session}`} connected.`)
      }
      return next
    }
    case 'userRemoved': {
      if (isStale(state, e.version)) return state
      const who = state.users.get(e.session)
      const users = new Map(state.users)
      users.delete(e.session)
      let next: AppState = { ...state, users, version: Math.max(state.version, e.version) }
      if (who && e.session !== state.session) {
        const by = e.actor ? ` by ${nameOf(state, e.actor)}` : ''
        const why = e.message ? `: ${e.message}` : ''
        const text =
          e.reason === 'kicked'
            ? `${who.name} was kicked${by}${why}.`
            : e.reason === 'banned'
              ? `${who.name} was banned${by}${why}.`
              : `${who.name} disconnected.`
        next = systemLine(next, text)
      }
      return next
    }
    case 'text': {
      const m = e.message
      const scope: ChatLine['scope'] = m.channels.length ? 'channel' : m.trees.length ? 'tree' : 'direct'
      // A direct line is filed under the other party: the sender, or for
      // your own (echoed) line, the first recipient.
      const targetId =
        scope === 'channel' ? m.channels[0] : scope === 'tree' ? m.trees[0] : m.actor === state.session ? m.sessions[0] : m.actor
      return pushChat(state, {
        from: m.actor === 0 ? 'server' : nameOf(state, m.actor),
        fromSession: m.actor,
        text: m.message,
        scope,
        ...(targetId !== undefined ? { targetId } : {}),
        at: Date.now(),
        ...(m.attachments.length ? { attachments: m.attachments } : {}),
      })
    }
    case 'permission': {
      if (!e.flush) {
        const permissions = new Map(state.permissions)
        permissions.set(e.channel, e.permissions & ~Perm.Cached)
        return { ...state, permissions }
      }
      // Flush: drop every cached mask (root too: it may be stale), then
      // record the one the flush carries. A real mask always has Cached set
      // on the wire, so 0 is a bare flush with no mask at all; reading it as
      // "root = 0" would take Kick, Ban, Mute, ... away from an admin. The
      // binding re-queries what the UI needs (menus.ts refreshPermissions).
      const permissions = new Map<ChannelId, number>()
      if (e.permissions !== 0) permissions.set(e.channel, e.permissions & ~Perm.Cached)
      return { ...state, permissions, permEpoch: state.permEpoch + 1 }
    }
    default:
      // Typed replies (acl, banList, userList, userStats, ...) belong to the
      // dialogs that asked for them.
      return state
  }
}

const EMPTY_HASH = (h: Uint8Array | undefined) => !h || h.length === 0

function normalizeChannel(c: Channel): Channel {
  const out: Channel = { ...c, links: [...new Set(c.links)].filter((l) => l !== c.id) }
  if (EMPTY_HASH(out.descriptionHash)) delete out.descriptionHash
  return out
}

function normalizeUser(u: User): User {
  const out: User = { ...u, listening: [...new Set(u.listening)] }
  if (EMPTY_HASH(out.avatarHash)) delete out.avatarHash
  if (EMPTY_HASH(out.commentHash)) delete out.commentHash
  // User id 0 is no registration (neo.proto UserState.user_id: "unset, or cleared to 0").
  if (out.userId === 0) delete out.userId
  return out
}

const CHANNEL_DEFAULTS: Omit<Channel, 'id'> = {
  parent: ROOT_CHANNEL,
  name: '',
  position: 0,
  temporary: false,
  maxUsers: 0,
  links: [],
  canEnter: true,
  enterRestricted: false,
}

/** Apply a channel delta; links are symmetric, so the other side is updated too. */
export function upsertChannel(channels: ReadonlyMap<ChannelId, Channel>, delta: ChannelDelta): Map<ChannelId, Channel> {
  const out = new Map(channels)
  const { linksAdd, linksRemove, ...rest } = delta
  const prev = channels.get(delta.id)
  let next: Channel = { ...CHANNEL_DEFAULTS, ...(delta.id === ROOT_CHANNEL ? { parent: null } : {}), ...prev, ...dropUndefined(rest), id: delta.id }
  if (delta.id === ROOT_CHANNEL) next.parent = null
  const before = new Set(prev?.links ?? [])
  const links = new Set(next.links)
  for (const l of linksAdd ?? []) links.add(l)
  for (const l of linksRemove ?? []) links.delete(l)
  links.delete(next.id)
  // A long description arrives as its blob hash alone; the old inline text is stale.
  if (!EMPTY_HASH(delta.descriptionHash) && delta.description === undefined) delete next.description
  next = normalizeChannel({ ...next, links: [...links] })
  out.set(next.id, next)
  // Mirror the change on the other side of each link.
  for (const l of links) {
    if (before.has(l)) continue
    const other = out.get(l)
    if (other && !other.links.includes(next.id)) out.set(l, { ...other, links: [...other.links, next.id] })
  }
  for (const l of before) {
    if (links.has(l)) continue
    const other = out.get(l)
    if (other && other.links.includes(next.id)) out.set(l, { ...other, links: other.links.filter((x) => x !== next.id) })
  }
  return out
}

const USER_DEFAULTS: Omit<User, 'session'> = {
  name: '',
  channel: ROOT_CHANNEL,
  mute: false,
  deaf: false,
  suppress: false,
  selfMute: false,
  selfDeaf: false,
  prioritySpeaker: false,
  recording: false,
  screenShare: null,
  camera: null,
  listening: [],
}

export function applyUserDelta(prev: User | undefined, delta: UserDelta): User {
  const { listeningAdd, listeningRemove, listeningVolume, ...rest } = delta
  const next: User = { ...USER_DEFAULTS, ...prev, ...dropUndefined(rest), session: delta.session }
  // A long comment arrives as its blob hash alone (the server sends the text
  // only for a short one, with an empty hash): the old inline text is stale.
  if (!EMPTY_HASH(delta.commentHash) && delta.comment === undefined) delete next.comment
  if (listeningAdd || listeningRemove) {
    const set = new Set(next.listening)
    for (const c of listeningAdd ?? []) set.add(c)
    for (const c of listeningRemove ?? []) set.delete(c)
    next.listening = [...set]
  }
  if (listeningVolume) next.listeningVolume = { ...prev?.listeningVolume, ...listeningVolume }
  return normalizeUser(next)
}

function dropUndefined<T extends object>(o: T): Partial<T> {
  const out: Partial<T> = {}
  for (const [k, v] of Object.entries(o)) if (v !== undefined) (out as Record<string, unknown>)[k] = v
  return out
}
