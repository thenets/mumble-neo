// Groups & permissions as the Admin mock draws them, on top of the ACL
// editor's draft (dialogs/aclModel.ts): a group's Allow / Deny in a channel
// is that channel's own entry for @group applying here and in subchannels,
// created on the first tick and dropped when it allows and denies nothing.
// Admin rights are membership of the root channel's "admin" group (the
// server's default root ACL grants it Write). Pure, tested in
// groupModel.test.ts.

import type { AclState, Group, UserId } from '../../contracts/domain'
import { addGroup, addMember, bitState, effectiveMembers, removeMember, setBit, type AclDraft, type BitState } from '../dialogs/aclModel'

/** The root group whose members administer the server (server/internal/store/defaults.go). */
export const ADMIN_GROUP = 'admin'

/** Mumble's automatic groups the mock lists after the defined ones; nobody edits their members. */
export const AUTO_GROUPS: readonly { name: string; note: string }[] = [
  { name: 'auth', note: 'Everyone with a registered key' },
  { name: 'all', note: 'Everyone who connects, registered or not' },
]

export function isAutoGroup(name: string): boolean {
  return AUTO_GROUPS.some((g) => g.name === name)
}

/** Index of the channel's own entry for @group that applies here and in subchannels, or -1. */
export function groupEntryIndex(d: AclDraft, group: string): number {
  return d.acls.findIndex((a) => !a.inherited && a.userId === undefined && a.group === group && a.applyHere && a.applySubs)
}

/** The group's Allow / Deny for one permission here (its own entry). */
export function groupBit(d: AclDraft, group: string, bit: number): BitState {
  const e = d.acls[groupEntryIndex(d, group)]
  return e ? bitState(e, bit) : 'unset'
}

/** What the inherited entries for @group say about a bit (the last one that sets it wins), or 'unset'. */
export function inheritedGroupBit(d: AclDraft, group: string, bit: number): BitState {
  let out: BitState = 'unset'
  for (const a of d.acls) {
    if (!a.inherited || a.userId !== undefined || a.group !== group || !a.applySubs) continue
    const st = bitState(a, bit)
    if (st !== 'unset') out = st
  }
  return out
}

/** The channel's other own entries naming @group (here only, subchannels only): edited in the full ACL editor. */
export function otherGroupEntries(d: AclDraft, group: string): number {
  const mine = groupEntryIndex(d, group)
  return d.acls.filter((a, i) => i !== mine && !a.inherited && a.userId === undefined && a.group === group).length
}

/**
 * Tick Allow or Deny for a group: ticking the state it already has clears
 * it. Creates the entry when needed; removes it when it ends up empty.
 */
export function toggleGroupBit(d: AclDraft, group: string, bit: number, want: 'allow' | 'deny'): AclDraft {
  let i = groupEntryIndex(d, group)
  let acls = d.acls
  if (i < 0) {
    acls = [...acls, { applyHere: true, applySubs: true, inherited: false, group, grant: 0, deny: 0 }]
    i = acls.length - 1
  }
  const cur = acls[i]!
  const next = setBit(cur, bit, bitState(cur, bit) === want ? 'unset' : want)
  acls = next.grant === 0 && next.deny === 0 ? acls.filter((_, j) => j !== i) : acls.map((a, j) => (j === i ? next : a))
  return { ...d, acls }
}

/** The groups the section lists: those defined here or inherited (sorted), then the automatic ones. */
export function listedGroups(d: AclDraft): { name: string; group: Group | null; note: string }[] {
  const defined = [...d.groups]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((g) => {
      const n = effectiveMembers(g).length
      return { name: g.name, group: g, note: `${n} member${n === 1 ? '' : 's'}${g.inherited ? ', inherited' : ''}` }
    })
  return [...defined, ...AUTO_GROUPS.filter((a) => !d.groups.some((g) => g.name === a.name)).map((a) => ({ name: a.name, group: null, note: 'automatic' }))]
}

// ─── admin membership (the root channel's ACL) ──────────────────────────────

/** Whether a registered user is in the root "admin" group. */
export function isAdminMember(root: Pick<AclState, 'groups'>, user: UserId): boolean {
  const g = root.groups.find((x) => x.name === ADMIN_GROUP)
  return g ? effectiveMembers(g).includes(user) : false
}

/** Grant or revoke admin: membership of the root "admin" group (created if the root has none). */
export function setAdminMember(root: AclDraft, user: UserId, on: boolean): AclDraft {
  let d = root
  if (on && !d.groups.some((g) => g.name === ADMIN_GROUP)) d = addGroup(d, ADMIN_GROUP)
  return on ? addMember(d, ADMIN_GROUP, user) : removeMember(d, ADMIN_GROUP, user)
}

/** The root groups a registered user is a member of, plus "auth" (every registered user is). */
export function groupsOfUser(root: Pick<AclState, 'groups'>, user: UserId): string[] {
  const named = root.groups
    .filter((g) => effectiveMembers(g).includes(user))
    .map((g) => g.name)
    .sort((a, b) => a.localeCompare(b))
  return ['auth', ...named.filter((n) => n !== 'auth')]
}
