// Who came into or went out of your channel between two app states, for the
// join/leave chime. Only other people count: your own move to another
// channel, a (re)sync and anything before the first sync stay quiet.

import type { AppState } from './reducer'

export type PresenceCue = 'join' | 'leave'

/** 'join' wins when one delta both brings someone in and takes someone out. */
export function presenceCue(prev: AppState, next: AppState): PresenceCue | null {
  const self = next.session
  if (!prev.synced || !next.synced || self === null || prev.session !== self) return null
  const mine = prev.users.get(self)?.channel
  if (mine === undefined || next.users.get(self)?.channel !== mine) return null
  for (const u of next.users.values()) {
    if (u.session !== self && u.channel === mine && prev.users.get(u.session)?.channel !== mine) return 'join'
  }
  for (const u of prev.users.values()) {
    if (u.session !== self && u.channel === mine && next.users.get(u.session)?.channel !== mine) return 'leave'
  }
  return null
}
