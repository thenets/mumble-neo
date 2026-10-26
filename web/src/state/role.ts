// Your role as the voice bar names it. The client is not told which groups
// you are in, so the role is read off your permissions: Write on the root
// channel (ACLs on the whole server) is Admin; otherwise Kick or Ban (root
// only), or MuteDeafen or Move where you are, is Moderator. A mask not yet
// known names no role: permsIn's optimistic defaults would guess.

import { Perm, ROOT_CHANNEL, type ChannelId } from '../contracts/domain'
import { can, permissionKnown } from './app'
import type { AppState } from './reducer'

export type Role = 'Admin' | 'Moderator'

export function roleOf(s: AppState, channel: ChannelId): Role | null {
  if (!permissionKnown(s, ROOT_CHANNEL)) return null
  if (can(s, ROOT_CHANNEL, Perm.Write)) return 'Admin'
  if (can(s, ROOT_CHANNEL, Perm.Kick) || can(s, ROOT_CHANNEL, Perm.Ban)) return 'Moderator'
  if (!permissionKnown(s, channel)) return null
  if (can(s, channel, Perm.MuteDeafen) || can(s, channel, Perm.Move)) return 'Moderator'
  return null
}

/** Whether you administer this server (Write on root); false while root is unknown. */
export function isAdmin(s: AppState): boolean {
  return roleOf(s, ROOT_CHANNEL) === 'Admin'
}
