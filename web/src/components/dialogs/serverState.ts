// The dialogs' only view of server state, and the one file that couples them
// to it. It reads the UI core's app store (state/app.ts), which the core
// feeds from the Engine once (state/bind.ts); there is no second reducer.
// The hooks keep the shape the dialogs were written against.

import { useEffect } from 'react'
import type { Channel, ChannelId, ServerConfig, SessionId, User } from '../../contracts/domain'
import { PERM_ROOT_ONLY, ROOT_CHANNEL } from '../../contracts/domain'
import { useApp } from '../../state/app'
import type { AppState } from '../../state/reducer'
import { shallowObject } from '../../state/store'
import { ensurePermissions } from '../menus'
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

function select(s: AppState): ServerState {
  return {
    // The dialogs treat "connected" as "has a session": while the core keeps
    // a stale world under the reconnect banner, they must not send.
    session: s.status.phase === 'connected' ? s.session : null,
    config: s.config,
    welcomeText: s.welcomeText,
    channels: s.channels,
    users: s.users,
    permissions: s.permissions,
  }
}

/** The current server state, from the core store. */
export function useServerState(): ServerState {
  return useApp(select, shallowObject)
}

/**
 * Your permission mask in a channel, or undefined while unknown (a
 * PermissionQuery is sent once; the reply lands in the core store).
 */
export function usePermissions(channel: ChannelId | undefined): number | undefined {
  const engine = useEngine()
  const known = useApp((s) => (channel === undefined ? undefined : s.permissions.get(channel)))
  const connected = useApp((s) => s.status.phase === 'connected' && s.session !== null)
  useEffect(() => {
    if (channel === undefined || known !== undefined || !connected) return
    ensurePermissions(engine, channel)
  }, [engine, channel, known, connected])
  return known
}

/** Whether `perm` is granted; undefined while unknown. Root-only bits use the root mask. */
export function useCan(channel: ChannelId | undefined, perm: number): boolean | undefined {
  const rootOnly = (perm & PERM_ROOT_ONLY) !== 0
  const mask = usePermissions(rootOnly ? ROOT_CHANNEL : channel)
  if (mask === undefined) return undefined
  return (mask & perm) === perm
}
