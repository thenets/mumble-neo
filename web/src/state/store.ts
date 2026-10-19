// Wave 2 (agent 10: UI core) owns this file.
//
// Wave 0 left a minimal reducer over contracts/domain events, just enough for
// App.tsx to run against FakeEngine. Wave 2 replaces it with the external
// store (snapshot + delta reducer, tree, selectors, talking store).

import type { Channel, ChannelId, ChatLine, ServerConfig, ServerEvent, SessionId, User } from '../contracts/domain'
import type { ConnectionStatus, EngineStats } from '../contracts/engine'

/** A user as the UI renders it. */
export type UserView = User & { talking: boolean; local: boolean }

/** A channel as the UI renders it. */
export type ChannelView = Channel & { users: number }

export interface State {
  status: ConnectionStatus
  /** Your session, once synced. */
  session: SessionId | null
  config: ServerConfig | null
  welcomeText: string
  channels: Map<ChannelId, Channel>
  users: Map<SessionId, User>
  talking: Set<SessionId>
  chat: ChatLine[]
  stats: EngineStats | null
  error: string | null
  version: number
}

export const initialState: State = {
  status: { phase: 'idle' },
  session: null,
  config: null,
  welcomeText: '',
  channels: new Map(),
  users: new Map(),
  talking: new Set(),
  chat: [],
  stats: null,
  error: null,
  version: 0,
}

export type Action =
  | { type: 'status'; status: ConnectionStatus }
  | { type: 'event'; event: ServerEvent }
  | { type: 'talking'; session: SessionId; on: boolean }
  | { type: 'stats'; stats: EngineStats }
  | { type: 'chat'; line: ChatLine }
  | { type: 'error'; message: string }
  | { type: 'clearError' }

// Keep the scrollback bounded. An unbounded log in a long-lived tab is a slow
// memory leak, and nobody has ever scrolled back ten thousand messages.
const MAX_CHAT_LINES = 400

let chatSeq = 0

function pushChat(state: State, line: Omit<ChatLine, 'id'>): State {
  return { ...state, chat: [...state.chat, { ...line, id: ++chatSeq }].slice(-MAX_CHAT_LINES) }
}

export function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'status': {
      const s = action.status
      if (s.phase === 'idle') {
        return { ...initialState, status: s, chat: [], error: s.error?.message ?? null }
      }
      return { ...state, status: s }
    }
    case 'event':
      return applyEvent(state, action.event)
    case 'talking': {
      const talking = new Set(state.talking)
      if (action.on) talking.add(action.session)
      else talking.delete(action.session)
      return { ...state, talking }
    }
    case 'stats':
      return { ...state, stats: action.stats }
    case 'chat':
      return pushChat(state, action.line)
    case 'error':
      return { ...state, error: action.message }
    case 'clearError':
      return { ...state, error: null }
  }
}

function applyEvent(state: State, e: ServerEvent): State {
  switch (e.kind) {
    case 'sync':
      return {
        ...state,
        session: e.session,
        config: e.config,
        welcomeText: e.welcomeText,
        channels: new Map(e.channels.map((c) => [c.id, c])),
        users: new Map(e.users.map((u) => [u.session, u])),
        talking: new Set(),
        version: e.version,
      }
    case 'config':
      return { ...state, config: e.config }
    case 'channelState': {
      const channels = new Map(state.channels)
      const { linksAdd, linksRemove, ...rest } = e.channel
      const prev = channels.get(rest.id)
      const next: Channel = {
        parent: null,
        name: '',
        position: 0,
        temporary: false,
        maxUsers: 0,
        links: [],
        canEnter: true,
        enterRestricted: false,
        ...prev,
        ...rest,
      }
      if (linksAdd) next.links = [...new Set([...next.links, ...linksAdd])]
      if (linksRemove) next.links = next.links.filter((l) => !linksRemove.includes(l))
      channels.set(next.id, next)
      return { ...state, channels, version: e.version }
    }
    case 'channelRemoved': {
      const channels = new Map(state.channels)
      channels.delete(e.id)
      return { ...state, channels, version: e.version }
    }
    case 'userState': {
      const users = new Map(state.users)
      const { listeningAdd, listeningRemove, ...rest } = e.user
      const prev = users.get(rest.session)
      const next: User = {
        name: '',
        channel: 0,
        mute: false,
        deaf: false,
        suppress: false,
        selfMute: false,
        selfDeaf: false,
        prioritySpeaker: false,
        recording: false,
        listening: [],
        ...prev,
        ...rest,
      }
      if (listeningAdd) next.listening = [...new Set([...next.listening, ...listeningAdd])]
      if (listeningRemove) next.listening = next.listening.filter((c) => !listeningRemove.includes(c))
      users.set(next.session, next)
      return { ...state, users, version: e.version }
    }
    case 'userRemoved': {
      const users = new Map(state.users)
      users.delete(e.session)
      const talking = new Set(state.talking)
      talking.delete(e.session)
      return { ...state, users, talking, version: e.version }
    }
    case 'text': {
      const m = e.message
      const from = state.users.get(m.actor)?.name ?? (m.actor === 0 ? 'server' : `#${m.actor}`)
      const scope: ChatLine['scope'] = m.channels.length ? 'channel' : m.trees.length ? 'tree' : 'direct'
      const targetId = m.channels[0] ?? m.trees[0] ?? m.sessions[0]
      return pushChat(state, {
        from,
        fromSession: m.actor,
        text: m.message,
        scope,
        ...(targetId !== undefined ? { targetId } : {}),
        at: Date.now(),
        ...(m.attachments.length ? { attachments: m.attachments } : {}),
      })
    }
    default:
      return state
  }
}

/** Your own user, once synced. */
export function selfUser(state: State): User | null {
  return state.session === null ? null : (state.users.get(state.session) ?? null)
}

export function userViews(state: State): UserView[] {
  return [...state.users.values()].map((u) => ({ ...u, talking: state.talking.has(u.session), local: u.session === state.session }))
}

export function channelViews(state: State): ChannelView[] {
  const counts = new Map<ChannelId, number>()
  for (const u of state.users.values()) counts.set(u.channel, (counts.get(u.channel) ?? 0) + 1)
  return [...state.channels.values()].map((c) => ({ ...c, users: counts.get(c.id) ?? 0 }))
}

export interface ChannelNode {
  channel: ChannelView
  children: ChannelNode[]
}

/**
 * Build the channel tree below the root, ordered for display (position, then
 * name). Every lookup is guarded against cycles: a tree view should degrade,
 * not take the tab down.
 */
export function channelTree(channels: ChannelView[]): ChannelNode[] {
  const byParent = new Map<ChannelId, ChannelView[]>()
  for (const ch of channels) {
    if (ch.parent === null) continue
    const list = byParent.get(ch.parent)
    if (list) list.push(ch)
    else byParent.set(ch.parent, [ch])
  }
  for (const list of byParent.values()) {
    list.sort((a, b) => a.position - b.position || a.name.localeCompare(b.name))
  }

  const seen = new Set<ChannelId>()
  const build = (parent: ChannelId): ChannelNode[] => {
    const out: ChannelNode[] = []
    for (const ch of byParent.get(parent) ?? []) {
      if (seen.has(ch.id)) continue
      seen.add(ch.id)
      out.push({ channel: ch, children: build(ch.id) })
    }
    return out
  }
  const root = channels.find((c) => c.parent === null)
  return build(root?.id ?? 0)
}

/** Users in a channel: talkers first, then alphabetically. */
export function usersInChannel(users: UserView[], channelId: ChannelId): UserView[] {
  return users
    .filter((u) => u.channel === channelId)
    .sort((a, b) => {
      if (a.talking !== b.talking) return a.talking ? -1 : 1
      return a.name.localeCompare(b.name)
    })
}

/** The channel tree with only ancestors of the current channel expanded. */
export function isVisible(node: ChannelNode, current: number, expanded: Set<number>): boolean {
  if (node.channel.id === current) return true
  if (node.children.some((c) => isVisible(c, current, expanded))) return true
  return expanded.has(node.channel.id)
}
