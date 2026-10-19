// Pure state transforms for the ACL editor (tested in aclModel.test.ts).
//
// The editor works on a copy of AclState. Inherited groups and entries are
// read only; editing an inherited group (members, inherit flags) gives the
// channel its own definition of that group, exactly as Mumble does, and only
// the channel's own groups and entries are sent back in AclSet.

import type { AclEntry, AclState, ChannelId, Group, UserId } from '../../contracts/domain'
import type { AclSetCommand } from '../../contracts/commands'

export interface AclDraft {
  channel: ChannelId
  inheritAcls: boolean
  groups: Group[]
  acls: AclEntry[]
}

export function draftFromState(s: AclState): AclDraft {
  return {
    channel: s.channel,
    inheritAcls: s.inheritAcls,
    groups: s.groups.map((g) => ({ ...g, add: [...g.add], remove: [...g.remove], inheritedMembers: [...g.inheritedMembers] })),
    // Inherited entries first (they are evaluated first), then the channel's own, each in server order.
    acls: [...s.acls.filter((a) => a.inherited), ...s.acls.filter((a) => !a.inherited)].map((a) => ({ ...a })),
  }
}

/** The AclSet command for a draft: own groups and entries only. */
export function toAclSet(d: AclDraft): AclSetCommand {
  return {
    type: 'aclSet',
    channel: d.channel,
    inheritAcls: d.inheritAcls,
    groups: d.groups
      .filter((g) => !g.inherited)
      .map((g) => ({ name: g.name, inherited: false, inherit: g.inherit, inheritable: g.inheritable, add: [...g.add], remove: [...g.remove], inheritedMembers: [] })),
    acls: d.acls.filter((a) => !a.inherited).map((a) => {
      const e: AclEntry = { applyHere: a.applyHere, applySubs: a.applySubs, inherited: false, grant: a.grant, deny: a.deny }
      if (a.userId !== undefined) e.userId = a.userId
      else e.group = a.group ?? 'all'
      return e
    }),
  }
}

// ─── entries ────────────────────────────────────────────────────────────────

/** Index of the first own (non-inherited) entry. */
export function firstOwnIndex(d: AclDraft): number {
  const i = d.acls.findIndex((a) => !a.inherited)
  return i < 0 ? d.acls.length : i
}

export function addEntry(d: AclDraft, target: { userId: UserId } | { group: string } = { group: 'all' }): AclDraft {
  const e: AclEntry = { applyHere: true, applySubs: true, inherited: false, grant: 0, deny: 0, ...target }
  return { ...d, acls: [...d.acls, e] }
}

export function removeEntry(d: AclDraft, index: number): AclDraft {
  if (d.acls[index]?.inherited !== false) return d
  return { ...d, acls: d.acls.filter((_, i) => i !== index) }
}

/** Move an own entry up (-1) or down (+1) among the own entries. */
export function moveEntry(d: AclDraft, index: number, dir: -1 | 1): AclDraft {
  const to = index + dir
  const a = d.acls[index]
  const b = d.acls[to]
  if (!a || !b || a.inherited || b.inherited) return d
  const acls = [...d.acls]
  acls[index] = b
  acls[to] = a
  return { ...d, acls }
}

export function updateEntry(d: AclDraft, index: number, patch: Partial<Omit<AclEntry, 'inherited'>>): AclDraft {
  const cur = d.acls[index]
  if (!cur || cur.inherited) return d
  const next: AclEntry = { ...cur, ...patch }
  if ('userId' in patch && patch.userId !== undefined) delete next.group
  if ('group' in patch && patch.group !== undefined) delete next.userId
  const acls = [...d.acls]
  acls[index] = next
  return { ...d, acls }
}

export type BitState = 'allow' | 'deny' | 'unset'

export function bitState(e: AclEntry, bit: number): BitState {
  if (e.deny & bit) return 'deny'
  if (e.grant & bit) return 'allow'
  return 'unset'
}

/** Set one permission bit to allow, deny or neither (allow and deny are exclusive). */
export function setBit(e: AclEntry, bit: number, s: BitState): AclEntry {
  let grant = e.grant & ~bit
  let deny = e.deny & ~bit
  if (s === 'allow') grant |= bit
  if (s === 'deny') deny |= bit
  return { ...e, grant: grant >>> 0, deny: deny >>> 0 }
}

// ─── group expressions ───────────────────────────────────────────────────────

/** Mumble's special groups (sub takes optional ,a,b,c arguments). */
export const SPECIAL_GROUPS = ['all', 'auth', 'in', 'out', 'sub'] as const

/**
 * Whether a group expression is valid: optional `!` (invert) and `~` (evaluate
 * in the ACL's channel) prefixes, then a `#token`, a `$fingerprint`,
 * `sub[,a[,b[,c]]]`, or a group name.
 */
export function isValidGroupExpr(expr: string): boolean {
  const m = /^([!~]*)(.*)$/.exec(expr.trim())!
  const prefix = m[1]!
  const body = m[2]!
  if (!body || prefix.length > 2 || new Set(prefix).size !== prefix.length) return false
  if (body.startsWith('#')) return /^#[^\s,]+$/.test(body)
  if (body.startsWith('$')) return /^\$[0-9a-fA-F]{8,64}$/.test(body)
  if (/^sub(,|$)/.test(body)) return /^sub(,-?\d*){0,3}$/.test(body)
  return /^[\p{L}\p{N}_.\-@]+$/u.test(body)
}

/** A short explanation of a group expression for the target picker. */
export function describeGroupExpr(expr: string): string {
  let s = expr.trim()
  const parts: string[] = []
  let invert = false
  let here = false
  while (s[0] === '!' || s[0] === '~') {
    if (s[0] === '!') invert = true
    else here = true
    s = s.slice(1)
  }
  if (s === 'all') parts.push('everyone')
  else if (s === 'auth') parts.push('registered users')
  else if (s === 'in') parts.push('users in the channel')
  else if (s === 'out') parts.push('users outside the channel')
  else if (s.startsWith('sub')) {
    const [, a, b, c] = s.split(',')
    parts.push(`users in subchannels${a || b || c ? ` (offset ${a || 0}, min ${b || 0}, max ${c || '∞'})` : ''}`)
  } else if (s.startsWith('#')) parts.push(`holders of access token “${s.slice(1)}”`)
  else if (s.startsWith('$')) parts.push(`the identity ${s.slice(1, 13)}…`)
  else parts.push(`members of “${s}”`)
  let out = parts.join('')
  if (invert) out = `everyone except ${out}`
  if (here) out += ', evaluated in the ACL’s channel'
  return out
}

// ─── groups ─────────────────────────────────────────────────────────────────

export function findGroup(d: AclDraft, name: string): Group | undefined {
  return d.groups.find((g) => g.name === name)
}

/** Effective members shown for a group: inherited (if inherit) + add − remove. */
export function effectiveMembers(g: Group): UserId[] {
  const set = new Set(g.inherit ? g.inheritedMembers : [])
  for (const id of g.add) set.add(id)
  for (const id of g.remove) set.delete(id)
  return [...set].sort((a, b) => a - b)
}

function patchGroup(d: AclDraft, name: string, f: (g: Group) => Group): AclDraft {
  const i = d.groups.findIndex((g) => g.name === name)
  if (i < 0) return d
  const groups = [...d.groups]
  // Editing an inherited group gives this channel its own definition of it.
  groups[i] = { ...f({ ...d.groups[i]!, add: [...d.groups[i]!.add], remove: [...d.groups[i]!.remove] }), inherited: false }
  return { ...d, groups }
}

export function addGroup(d: AclDraft, name: string): AclDraft {
  const n = name.trim()
  if (!n || findGroup(d, n) || !/^[\p{L}\p{N}_.\-@]+$/u.test(n) || (SPECIAL_GROUPS as readonly string[]).includes(n)) return d
  return { ...d, groups: [...d.groups, { name: n, inherited: false, inherit: true, inheritable: true, add: [], remove: [], inheritedMembers: [] }] }
}

/**
 * Remove a channel's own group. If it shadowed an inherited group of the same
 * name, the inherited one comes back (as it was: inheritedMembers only).
 */
export function removeGroup(d: AclDraft, name: string, inheritedFallback?: Group): AclDraft {
  const g = findGroup(d, name)
  if (!g || g.inherited) return d
  if (inheritedFallback) {
    return { ...d, groups: d.groups.map((x) => (x.name === name ? { ...inheritedFallback, inherited: true } : x)) }
  }
  return { ...d, groups: d.groups.filter((x) => x.name !== name) }
}

export function setGroupFlags(d: AclDraft, name: string, flags: { inherit?: boolean; inheritable?: boolean }): AclDraft {
  return patchGroup(d, name, (g) => ({ ...g, ...flags }))
}

/** Make a user a member: undo a local removal, else add locally. */
export function addMember(d: AclDraft, name: string, user: UserId): AclDraft {
  return patchGroup(d, name, (g) => {
    if (g.remove.includes(user)) return { ...g, remove: g.remove.filter((u) => u !== user) }
    if (g.add.includes(user) || (g.inherit && g.inheritedMembers.includes(user))) return g
    return { ...g, add: [...g.add, user] }
  })
}

/** Stop a user being a member: undo a local add, and exclude an inherited membership. */
export function removeMember(d: AclDraft, name: string, user: UserId): AclDraft {
  return patchGroup(d, name, (g) => {
    const add = g.add.filter((u) => u !== user)
    const inheritedHas = g.inherit && g.inheritedMembers.includes(user)
    const remove = inheritedHas && !g.remove.includes(user) ? [...g.remove, user] : g.remove
    return { ...g, add, remove }
  })
}

/** Every user id the draft mentions (to resolve names with QueryUsers). */
export function referencedUserIds(d: AclDraft): UserId[] {
  const set = new Set<UserId>()
  for (const g of d.groups) for (const id of [...g.add, ...g.remove, ...g.inheritedMembers]) set.add(id)
  for (const a of d.acls) if (a.userId !== undefined) set.add(a.userId)
  return [...set].sort((a, b) => a - b)
}

/** Whether the draft differs from the original state in anything AclSet carries. */
export function isDirty(original: AclState, d: AclDraft): boolean {
  return JSON.stringify(toAclSet(draftFromState(original))) !== JSON.stringify(toAclSet(d))
}
