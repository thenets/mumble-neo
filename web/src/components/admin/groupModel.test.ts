import { describe, expect, it } from 'vitest'
import type { AclState } from '../../contracts/domain'
import { Perm } from '../../contracts/domain'
import { draftFromState, isDirty, toAclSet } from '../dialogs/aclModel'
import {
  groupBit,
  groupEntryIndex,
  groupsOfUser,
  inheritedGroupBit,
  isAdminMember,
  isAutoGroup,
  listedGroups,
  otherGroupEntries,
  setAdminMember,
  toggleGroupBit,
} from './groupModel'

const root = (): AclState => ({
  channel: 0,
  inheritAcls: true,
  groups: [
    { name: 'admin', inherited: false, inherit: true, inheritable: true, add: [1], remove: [], inheritedMembers: [] },
    { name: 'mods', inherited: false, inherit: true, inheritable: true, add: [1, 2], remove: [], inheritedMembers: [] },
  ],
  acls: [
    { applyHere: true, applySubs: true, inherited: false, group: 'admin', grant: Perm.Write, deny: 0 },
    { applyHere: true, applySubs: true, inherited: false, group: 'auth', grant: Perm.MakeTempChannel, deny: 0 },
    { applyHere: true, applySubs: false, inherited: false, group: 'all', grant: Perm.SelfRegister, deny: 0 },
  ],
})

const lobby = (): AclState => ({
  channel: 3,
  inheritAcls: true,
  groups: [{ name: 'admin', inherited: true, inherit: true, inheritable: true, add: [], remove: [], inheritedMembers: [1] }],
  acls: [
    { applyHere: true, applySubs: true, inherited: true, group: 'auth', grant: Perm.MakeTempChannel, deny: 0 },
    { applyHere: true, applySubs: true, inherited: true, group: 'all', grant: 0, deny: Perm.Speak },
    { applyHere: true, applySubs: false, inherited: false, group: 'all', grant: Perm.TextMessage, deny: 0 },
  ],
})

describe('admin membership', () => {
  it('is membership of the root admin group', () => {
    expect(isAdminMember(root(), 1)).toBe(true)
    expect(isAdminMember(root(), 2)).toBe(false)
    expect(isAdminMember({ groups: [] }, 1)).toBe(false)
  })

  it('making someone admin adds them to the group, and back removes them', () => {
    const on = setAdminMember(draftFromState(root()), 2, true)
    expect(isAdminMember(on, 2)).toBe(true)
    expect(toAclSet(on).groups.find((g) => g.name === 'admin')?.add).toEqual([1, 2])
    // The entries are untouched: only the membership changes.
    expect(toAclSet(on).acls).toEqual(toAclSet(draftFromState(root())).acls)
    const off = setAdminMember(on, 2, false)
    expect(isAdminMember(off, 2)).toBe(false)
    expect(isDirty(root(), off)).toBe(false)
  })

  it('creates the admin group when the root has none', () => {
    const bare = { ...root(), groups: [] }
    const on = setAdminMember(draftFromState(bare), 4, true)
    expect(toAclSet(on).groups).toEqual([{ name: 'admin', inherited: false, inherit: true, inheritable: true, add: [4], remove: [], inheritedMembers: [] }])
    expect(setAdminMember(draftFromState(bare), 4, false).groups).toEqual([])
  })

  it('lists a user’s root groups, auth first', () => {
    expect(groupsOfUser(root(), 1)).toEqual(['auth', 'admin', 'mods'])
    expect(groupsOfUser(root(), 2)).toEqual(['auth', 'mods'])
    expect(groupsOfUser(root(), 9)).toEqual(['auth'])
  })
})

describe('a group’s permissions in a channel', () => {
  it('reads the channel’s own entry for the group', () => {
    const d = draftFromState(root())
    expect(groupBit(d, 'admin', Perm.Write)).toBe('allow')
    expect(groupBit(d, 'admin', Perm.Speak)).toBe('unset')
    // @all's entry applies here only: not the one the table edits.
    expect(groupEntryIndex(d, 'all')).toBe(-1)
    expect(groupBit(d, 'all', Perm.SelfRegister)).toBe('unset')
    expect(otherGroupEntries(d, 'all')).toBe(1)
  })

  it('ticking creates the entry, ticking again clears it, and an empty entry goes', () => {
    const d = draftFromState(lobby())
    const a = toggleGroupBit(d, 'admin', Perm.Kick, 'allow')
    expect(groupBit(a, 'admin', Perm.Kick)).toBe('allow')
    expect(toAclSet(a).acls).toContainEqual({ applyHere: true, applySubs: true, inherited: false, group: 'admin', grant: Perm.Kick, deny: 0 })
    const b = toggleGroupBit(a, 'admin', Perm.Kick, 'deny')
    expect(groupBit(b, 'admin', Perm.Kick)).toBe('deny')
    const c = toggleGroupBit(b, 'admin', Perm.Kick, 'deny')
    expect(groupBit(c, 'admin', Perm.Kick)).toBe('unset')
    expect(groupEntryIndex(c, 'admin')).toBe(-1)
    expect(isDirty(lobby(), c)).toBe(false)
  })

  it('shows what inherited entries say', () => {
    const d = draftFromState(lobby())
    expect(inheritedGroupBit(d, 'all', Perm.Speak)).toBe('deny')
    expect(inheritedGroupBit(d, 'auth', Perm.MakeTempChannel)).toBe('allow')
    expect(inheritedGroupBit(d, 'admin', Perm.Speak)).toBe('unset')
  })

  it('lists defined and inherited groups, then the automatic ones', () => {
    const l = listedGroups(draftFromState(lobby()))
    expect(l.map((g) => g.name)).toEqual(['admin', 'auth', 'all'])
    expect(l[0]!.note).toBe('1 member, inherited')
    expect(l[1]!.group).toBeNull()
    expect(isAutoGroup('auth')).toBe(true)
    expect(isAutoGroup('admin')).toBe(false)
  })
})
