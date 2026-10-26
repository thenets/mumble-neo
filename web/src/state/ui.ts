// View state that is not server state: which page is showing, where the
// composer sends, which channels are collapsed, the local-volume popover,
// which screen share the viewer shows (state/share.ts drives it), the user
// picked in the roster, the Whisper menu's target and the files waiting in
// the attachment dialog.

import type { ChannelId, SessionId } from '../contracts/domain'
import { createStore, useStore } from './store'

/** Where the composer sends. `channel` follows the channel you are in. */
export type ChatTarget = { kind: 'channel' } | { kind: 'tree' } | { kind: 'user'; session: SessionId }

export interface UiState {
  view: 'conversation' | 'settings'
  chatTarget: ChatTarget
  collapsed: ReadonlySet<ChannelId>
  diagnosticsOpen: boolean
  /** Local volume / mute popover for a user (share: their screen share's audio), anchored at a point. */
  volume: { session: SessionId; x: number; y: number; share?: boolean } | null
  /** The address last joined, as typed ('' = this page's host): whose access tokens apply. */
  address: string
  /** The screen share the viewer panel shows (one at a time), by sharer. */
  viewing: SessionId | null
  /** The sharer's volume key (fingerprint): finds them again after a reconnect renumbers sessions. */
  viewingKey: string
  /** Bumped whenever the viewer needs a fresh canvas (a new watch: the engine took the old one over). */
  viewerEpoch: number
  /** The viewer's share of the main column's height, above the chat. */
  viewerSplit: number
  /** The user picked in the member list or the tree (the Whisper menu offers "Whisper to" them). */
  selectedUser: SessionId | null
  /** VoiceTarget id chosen in the Whisper menu (0: talk to your channel); held binding keys still win. */
  whisperTarget: number
  /** Files pasted, dropped or picked for the chat, waiting in the confirmation dialog (ChatPanel). */
  attachOffer: readonly File[] | null
}

export const VIEWER_SPLIT_RANGE = [0.2, 0.85] as const

export const uiStore = createStore<UiState>({
  view: 'conversation',
  chatTarget: { kind: 'channel' },
  collapsed: new Set(),
  diagnosticsOpen: false,
  volume: null,
  address: '',
  viewing: null,
  viewingKey: '',
  viewerEpoch: 0,
  viewerSplit: 0.6,
  selectedUser: null,
  whisperTarget: 0,
  attachOffer: null,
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

/** Pick a user in the roster or the tree; picking the picked one again clears it. */
export function selectUser(session: SessionId): void {
  uiStore.set((s) => ({ ...s, selectedUser: s.selectedUser === session ? null : session }))
}

/** Offer files to the chat: the composer's confirmation dialog opens with them. */
export function offerAttachments(files: readonly File[]): void {
  if (files.length) setUi({ attachOffer: files })
}

/** Point the composer at a user (direct message). */
export function messageUser(session: SessionId): void {
  setUi({ chatTarget: { kind: 'user', session }, view: 'conversation' })
  requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.composer-input')?.focus())
}
