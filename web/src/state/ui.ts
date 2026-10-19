// Wave 2 (agent 10: UI core) owns this file.
//
// View state that is not server state: which page is showing, where the
// composer sends, which channels are collapsed, the local-volume popover.

import type { ChannelId, SessionId } from '../contracts/domain'
import { createStore, useStore } from './store'

/** Where the composer sends. `channel` follows the channel you are in. */
export type ChatTarget = { kind: 'channel' } | { kind: 'tree' } | { kind: 'user'; session: SessionId }

export interface UiState {
  view: 'conversation' | 'settings'
  chatTarget: ChatTarget
  collapsed: ReadonlySet<ChannelId>
  diagnosticsOpen: boolean
  /** Local volume / mute popover for a user, anchored at a point. */
  volume: { session: SessionId; x: number; y: number } | null
  /** The address last joined, as typed ('' = this page's host): whose access tokens apply. */
  address: string
}

export const uiStore = createStore<UiState>({
  view: 'conversation',
  chatTarget: { kind: 'channel' },
  collapsed: new Set(),
  diagnosticsOpen: false,
  volume: null,
  address: '',
})

export function useUi<T>(selector: (s: UiState) => T): T {
  return useStore(uiStore, selector)
}

export function setUi(patch: Partial<UiState>): void {
  uiStore.set((s) => ({ ...s, ...patch }))
}

export function toggleCollapsed(id: ChannelId): void {
  uiStore.set((s) => {
    const collapsed = new Set(s.collapsed)
    if (collapsed.has(id)) collapsed.delete(id)
    else collapsed.add(id)
    return { ...s, collapsed }
  })
}

/** Point the composer at a user (direct message). */
export function messageUser(session: SessionId): void {
  setUi({ chatTarget: { kind: 'user', session }, view: 'conversation' })
  requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.composer-input')?.focus())
}
