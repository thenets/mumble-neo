// Wave 2 (agent 10: UI core) owns this file; agent 11 (UI admin) consumes it.
//
// Which admin/advanced dialog is open. One at a time: opening a dialog
// replaces the current one. components/DialogHost.tsx renders it.

import { useSyncExternalStore } from 'react'

export type DialogRequest =
  | { kind: 'channelEdit'; channelId?: number; parent?: number }
  | { kind: 'channelLink'; channelId: number }
  | { kind: 'acl'; channelId: number }
  | { kind: 'kickBan'; session: number; ban: boolean }
  | { kind: 'banList' }
  | { kind: 'registeredUsers' }
  | { kind: 'userInfo'; session: number }
  | { kind: 'comment'; session?: number }
  | { kind: 'avatar' }
  | { kind: 'voiceTargets' }
  | { kind: 'serverInfo' }
  | { kind: 'identity' }

let current: DialogRequest | null = null
const listeners = new Set<() => void>()

function set(d: DialogRequest | null) {
  current = d
  for (const f of [...listeners]) f()
}

export function openDialog(d: DialogRequest): void {
  set(d)
}

export function closeDialog(): void {
  set(null)
}

function subscribe(f: () => void) {
  listeners.add(f)
  return () => {
    listeners.delete(f)
  }
}

const get = () => current

export function useDialog(): DialogRequest | null {
  return useSyncExternalStore(subscribe, get, get)
}
