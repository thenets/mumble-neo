// Classic Mumble clients (User.bridged): they connect through a bridge in
// the server, which does end-to-end encryption on their behalf, so the
// server can hear what they say and hear, and every stream whose audience
// contains one (docs/e2ee.md section 1). The UI says so: a "Classic" badge
// on the user, a warning on your channel while one is in its audience, and
// the encryption details dialog lists them.
//
// The audience here is the one your target-0 voice key goes to (docs/e2ee.md
// section 4.1, web/src/e2ee/roster.ts): everyone in your channel or a
// channel transitively linked to it, and everyone listening to one of
// those. A classic user there hears you, and you hear them, through the
// server.

import type { ChannelId, User } from '../contracts/domain'
import type { AppState } from './reducer'
import { compareUsers } from './tree'

/** Tooltip on the Classic badge. */
export const CLASSIC_TOOLTIP = 'Uses a classic Mumble client. The server can hear what this person says and hears.'

/** The channel warning while a classic user is in your audience. */
export const CLASSIC_WARNING = 'Not end-to-end encrypted: someone here uses a classic Mumble client, so the server can hear this channel.'

/** The transitive link closure of a channel, itself included (links are undirected). */
export function linkClosure(channels: AppState['channels'], start: ChannelId): Set<ChannelId> {
  const out = new Set<ChannelId>([start])
  const queue = [start]
  while (queue.length > 0) {
    const c = queue.shift()!
    const next = new Set(channels.get(c)?.links ?? [])
    // A link listed only on the other end counts too.
    for (const ch of channels.values()) if (ch.links.includes(c)) next.add(ch.id)
    for (const l of next) {
      if (!out.has(l) && channels.has(l)) {
        out.add(l)
        queue.push(l)
      }
    }
  }
  return out
}

/** How a classic user reaches your channel's audience. */
export type ClassicVia = 'here' | 'linked' | 'listening'

/** Why u is in the audience of a channel whose link closure is `closure`, or null. */
export function classicVia(u: User, here: ChannelId, closure: ReadonlySet<ChannelId>): ClassicVia | null {
  if (u.channel === here) return 'here'
  if (closure.has(u.channel)) return 'linked'
  if (u.listening.some((c) => closure.has(c))) return 'listening'
  return null
}

/**
 * The classic users in your channel's audience (in it, in a linked channel,
 * or listening to one of them), sorted by name; [] before sync. The User
 * objects are the store's own, so shallowArray keeps renders down.
 */
export function classicAudience(s: AppState): User[] {
  const me = s.session === null ? undefined : s.users.get(s.session)
  if (!me) return []
  let any = false
  for (const u of s.users.values()) if (u.bridged && u.session !== me.session) any = true
  if (!any) return []
  const closure = linkClosure(s.channels, me.channel)
  const out: User[] = []
  for (const u of s.users.values()) {
    if (u.session === me.session || !u.bridged) continue
    if (classicVia(u, me.channel, closure)) out.push(u)
  }
  return out.sort(compareUsers)
}

/** Every classic user on the server, sorted by name. */
export function classicUsers(s: AppState): User[] {
  const out: User[] = []
  for (const u of s.users.values()) if (u.bridged) out.push(u)
  return out.sort(compareUsers)
}
