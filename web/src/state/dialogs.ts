// Which dialog is open. Core UI code opens dialogs with openDialog(); the
// <DialogHost/> (components/DialogHost.tsx), rendered once by
// App.tsx, reads useDialog() and renders the matching dialog, which calls
// closeDialog() when done. One dialog at a time: opening another replaces it.

import type { ChannelId, SessionId } from '../contracts/domain'
import { createStore, useStore } from './store'

export type DialogRequest =
  /** Create (parent set, channelId absent) or edit (channelId set) a channel. */
  | { kind: 'channelEdit'; channelId?: ChannelId; parent?: ChannelId }
  | { kind: 'channelLink'; channelId: ChannelId }
  | { kind: 'acl'; channelId: ChannelId }
  | { kind: 'kickBan'; session: SessionId; ban: boolean }
  | { kind: 'banList' }
  | { kind: 'registeredUsers' }
  | { kind: 'userInfo'; session: SessionId }
  /** Edit a comment: yours when session is absent. */
  | { kind: 'comment'; session?: SessionId }
  /** Your avatar; with a file (the voice bar's pick), it opens on its crop. */
  | { kind: 'avatar'; file?: File }
  | { kind: 'voiceTargets' }
  | { kind: 'serverInfo' }
  | { kind: 'identity' }
  /** In-call encryption details: is your channel end-to-end encrypted, who uses a classic client. */
  | { kind: 'encryption' }
  /** The admin's live server status ("task manager"): load, network, shares, problems. */
  | { kind: 'serverStatus' }

export type DialogKind = DialogRequest['kind']

export const dialogStore = createStore<DialogRequest | null>(null)

export function openDialog(d: DialogRequest): void {
  dialogStore.set(d)
}

export function closeDialog(): void {
  dialogStore.set(null)
}

/** The open dialog, or null. */
export function useDialog(): DialogRequest | null {
  return useStore(dialogStore, (s) => s)
}
