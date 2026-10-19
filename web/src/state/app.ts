// Wave 2 (agent 10: UI core) owns this file.
//
// The app store instance, its dispatch, and the selectors components use.
// Dialogs (agent 11) may read it too: useApp(selector) for any slice,
// useSelf(), useChannel(id), useUser(session), can(state, channel, Perm.X).

import { PERM_DEFAULT, PERM_ROOT_ONLY, ROOT_CHANNEL, type Channel, type ChannelId, type SessionId, type User } from '../contracts/domain'
import { initialState, reduce, type Action, type AppState } from './reducer'
import { createStore, useStore } from './store'
import { buildTree, type Tree } from './tree'

export const appStore = createStore<AppState>(initialState)

export function dispatch(action: Action): void {
  appStore.set((s) => reduce(s, action))
}

export function useApp<T>(selector: (s: AppState) => T, equal?: (a: T, b: T) => boolean): T {
  return useStore(appStore, selector, equal)
}

export function selfUser(s: AppState): User | null {
  return s.session === null ? null : (s.users.get(s.session) ?? null)
}

export const useSelf = (): User | null => useApp(selfUser)
export const useUser = (session: SessionId): User | null => useApp((s) => s.users.get(session) ?? null)
export const useChannel = (id: ChannelId): Channel | null => useApp((s) => s.channels.get(id) ?? null)

let treeCache: { channels: AppState['channels']; users: AppState['users']; tree: Tree } | null = null

/** The channel tree, rebuilt only when channels or users change. */
export function selectTree(s: AppState): Tree {
  if (treeCache && treeCache.channels === s.channels && treeCache.users === s.users) return treeCache.tree
  const tree = buildTree(s.channels, s.users)
  treeCache = { channels: s.channels, users: s.users, tree }
  return tree
}

export const useTree = (): Tree => useApp(selectTree)

/**
 * Your permission mask in a channel: what the server told us, else the root
 * mask for root-only bits and the defaults for the rest. Unknown is
 * optimistic on purpose: the server has the last word and answers a denied
 * request with permission-denied.
 */
export function permsIn(s: AppState, channel: ChannelId): number {
  const root = s.permissions.get(ROOT_CHANNEL) ?? PERM_DEFAULT
  const own = s.permissions.get(channel)
  if (own === undefined) return root
  return (own & ~PERM_ROOT_ONLY) | (root & PERM_ROOT_ONLY)
}

export function can(s: AppState, channel: ChannelId, perm: number): boolean {
  const mask = (perm & PERM_ROOT_ONLY) === perm ? (s.permissions.get(ROOT_CHANNEL) ?? PERM_DEFAULT) : permsIn(s, channel)
  return (mask & perm) === perm
}

export function permissionKnown(s: AppState, channel: ChannelId): boolean {
  return s.permissions.has(channel)
}
