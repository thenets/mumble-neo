import type { ChatLine, ConnectionPhase, WireChannel, WireUser } from '../net/protocol'

export interface State {
  phase: ConnectionPhase
  self: WireUser | null
  channels: WireChannel[]
  users: WireUser[]
  chat: ChatLine[]
  /** Channel the viewer is currently in. */
  currentChannel: number
  speaking: Set<number>
  stats: import('../net/protocol').WireStats | null
  error: string | null
  /** True once the user has interacted, which is what unlocks audio playback. */
  unlockedAudio: boolean
  micGranted: boolean
  /** Which Mumble server we actually connected to. */
  serverLabel: string
  serverAddress: string
}

export const initialState: State = {
  phase: 'idle',
  self: null,
  channels: [],
  users: [],
  chat: [],
  currentChannel: 0,
  speaking: new Set(),
  stats: null,
  error: null,
  unlockedAudio: false,
  micGranted: false,
  serverLabel: 'Mumble',
  serverAddress: '',
}

export type Action =
  | { type: 'phase'; phase: ConnectionPhase }
  | { type: 'error'; message: string }
  | {
      type: 'snapshot'
      self: WireUser | null
      channels: WireChannel[]
      users: WireUser[]
      serverLabel?: string
      serverAddress?: string
    }
  | { type: 'roster'; channels: WireChannel[]; users: WireUser[]; self: WireUser }
  | { type: 'chat'; line: ChatLine }
  | { type: 'speaking'; sessions: number[] }
  | { type: 'stats'; stats: import('../net/protocol').WireStats }
  | { type: 'server'; label: string; address: string }
  | { type: 'unlockAudio' }
  | { type: 'mic'; granted: boolean }
  | { type: 'clearError' }

// Keep the scrollback bounded. An unbounded log in a long-lived tab is a slow
// memory leak, and nobody has ever scrolled back ten thousand messages.
const MAX_CHAT_LINES = 400

export function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'phase':
      return { ...state, phase: action.phase }

    case 'error':
      return { ...state, error: action.message }

    case 'clearError':
      return { ...state, error: null }

    case 'snapshot': {
      const self = action.self
      return {
        ...state,
        self,
        channels: action.channels,
        users: action.users,
        currentChannel: self?.channel ?? state.currentChannel,
        ...(action.serverAddress
          ? {
              serverLabel: action.serverLabel || action.serverAddress,
              serverAddress: action.serverAddress,
            }
          : {}),
      }
    }

    case 'roster': {
      // The roster is authoritative, so our own channel follows it. That keeps
      // the UI right when something else changes it, such as being moved.
      const current = action.users.find((u) => u.local)?.channel ?? state.currentChannel
      return {
        ...state,
        self: action.self,
        channels: action.channels,
        users: action.users,
        currentChannel: current,
      }
    }

    case 'chat':
      return { ...state, chat: [...state.chat, action.line].slice(-MAX_CHAT_LINES) }

    case 'speaking':
      return { ...state, speaking: new Set(action.sessions) }

    case 'stats':
      return { ...state, stats: action.stats }

    case 'server':
      return {
        ...state,
        serverLabel: action.label || action.address,
        serverAddress: action.address,
      }

    case 'unlockAudio':
      return { ...state, unlockedAudio: true }

    case 'mic':
      return { ...state, micGranted: action.granted }

    default:
      return state
  }
}

/**
 * Build the channel tree, ordered for display.
 *
 * Mumble's root channel (id 0) lists itself as its own parent, so the naive
 * "children of parent" recursion never terminates. Every lookup is also guarded
 * against cycles, because a malformed or hand-edited server can produce more of
 * them; a tree view should degrade, not take the tab down.
 */
export function channelTree(channels: WireChannel[]): ChannelNode[] {
  const byParent = new Map<number, WireChannel[]>()
  for (const ch of channels) {
    if (ch.id === ch.parent) continue // self-parented, i.e. the root
    const list = byParent.get(ch.parent)
    if (list) list.push(ch)
    else byParent.set(ch.parent, [ch])
  }

  const seen = new Set<number>()

  const build = (parent: number): ChannelNode[] => {
    const children = byParent.get(parent)
    if (!children) return []
    const out: ChannelNode[] = []
    for (const ch of children) {
      if (seen.has(ch.id)) continue // already placed; breaks cycles
      seen.add(ch.id)
      out.push({ channel: ch, children: build(ch.id) })
    }
    return out
  }

  return build(0)
}

export interface ChannelNode {
  channel: WireChannel
  children: ChannelNode[]
}

/** Users in a channel, excluding temporary listeners from other channels. */
export function usersInChannel(users: WireUser[], channelId: number): WireUser[] {
  return users
    .filter((u) => u.channel === channelId)
    .sort((a, b) => {
      // Talkers first, then alphabetically; a stable order reads better than
      // one that reshuffles every frame.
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