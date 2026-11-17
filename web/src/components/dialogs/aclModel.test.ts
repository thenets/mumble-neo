import { describe, expect, it } from 'vitest'
import type { AclState } from '../../contracts/domain'
import { PERM_ALL, Perm } from '../../contracts/domain'
import { PERMISSIONS, permName } from './permissions'
import {
  addEntry,
  addGroup,
  addMember,
  bitState,
  describeGroupExpr,
  draftFromState,
  effectiveMembers,
  isDirty,
  isValidGroupExpr,
  moveEntry,
  referencedUserIds,
  removeEntry,
  removeGroup,
  removeMember,
  setBit,
  setGroupFlags,
  toAclSet,
  updateEntry,
} from './aclModel'

const state = (): AclState => ({
  channel: 2,
  inheritAcls: true,
  groups: [
    { name: 'admin', inherited: true, inherit: true, inheritable: true, add: [], remove: [], inheritedMembers: [1, 2] },
    { name: 'mods', inherited: false, inherit: false, inheritable: true, add: [5], remove: [], inheritedMembers: [] },
  ],
  acls: [
    { applyHere: true, applySubs: true, inherited: false, group: 'mods', grant: Perm.MuteDeafen, deny: 0 },
    { applyHere: true, applySubs: true, inherited: true, group: 'admin', grant: Perm.Write, deny: 0 },
    { applyHere: true, applySubs: false, inherited: false, userId: 7, grant: 0, deny: Perm.Speak },
  ],
})

describe('draft / AclSet', () => {
  it('orders inherited entries first and sends only own ones', () => {
    const d = draftFromState(state())
    expect(d.acls.map((a) => a.inherited)).toEqual([true, false, false])
    const cmd = toAclSet(d)
    expect(cmd).toMatchObject({ type: 'aclSet', channel: 2, inheritAcls: true })
    expect(cmd.groups.map((g) => g.name)).toEqual(['mods'])
    expect(cmd.acls).toEqual([
      { applyHere: true, applySubs: true, inherited: false, group: 'mods', grant: Perm.MuteDeafen, deny: 0 },
      { applyHere: true, applySubs: false, inherited: false, userId: 7, grant: 0, deny: Perm.Speak },
    ])
  })

  it('does not alias the source state', () => {
    const s = state()
    const d = addMember(draftFromState(s), 'mods', 9)
    expect(s.groups[1]!.add).toEqual([5])
    expect(d.groups[1]!.add).toEqual([5, 9])
  })

  it('isDirty tracks real changes only', () => {
    const s = state()
    const d = draftFromState(s)
    expect(isDirty(s, d)).toBe(false)
    expect(isDirty(s, { ...d, inheritAcls: false })).toBe(true)
    // Toggling a bit and back is clean again.
    const i = 1
    const on = updateEntry(d, i, setBit(d.acls[i]!, Perm.Enter, 'allow'))
    const off = updateEntry(on, i, setBit(on.acls[i]!, Perm.Enter, 'unset'))
    expect(isDirty(s, on)).toBe(true)
    expect(isDirty(s, off)).toBe(false)
  })
})

describe('entries', () => {
  it('add / remove / move only own entries', () => {
    let d = draftFromState(state())
    d = addEntry(d, { group: 'auth' })
    expect(d.acls).toHaveLength(4)
    expect(d.acls[3]).toMatchObject({ group: 'auth', inherited: false, applyHere: true, applySubs: true, grant: 0, deny: 0 })
    expect(removeEntry(d, 0)).toBe(d) // inherited: refused
    expect(moveEntry(d, 1, -1)).toBe(d) // cannot move above an inherited entry
    const moved = moveEntry(d, 3, -1)
    expect(moved.acls.map((a) => a.group ?? `u${a.userId}`)).toEqual(['admin', 'mods', 'auth', 'u7'])
    expect(moveEntry(moved, 3, 1)).toBe(moved) // already last
    expect(removeEntry(moved, 2).acls).toHaveLength(3)
  })

  it('switching target type keeps exactly one of user / group', () => {
    let d = draftFromState(state())
    d = updateEntry(d, 1, { userId: 3 })
    expect(d.acls[1]).not.toHaveProperty('group')
    expect(d.acls[1]!.userId).toBe(3)
    d = updateEntry(d, 1, { group: '~in' })
    expect(d.acls[1]).not.toHaveProperty('userId')
    expect(toAclSet(d).acls[0]!.group).toBe('~in')
  })

  it('refuses edits to inherited entries', () => {
    const d = draftFromState(state())
    expect(updateEntry(d, 0, { grant: 0 })).toBe(d)
  })

  it('allow and deny are exclusive per bit', () => {
    const e = { applyHere: true, applySubs: true, inherited: false, grant: 0, deny: 0 }
    const a = setBit(e, Perm.Enter, 'allow')
    expect(bitState(a, Perm.Enter)).toBe('allow')
    const b = setBit(a, Perm.Enter, 'deny')
    expect(b).toMatchObject({ grant: 0, deny: Perm.Enter })
    expect(bitState(setBit(b, Perm.Enter, 'unset'), Perm.Enter)).toBe('unset')
    // High root-only bits stay positive 32-bit values.
    const r = setBit(e, Perm.ResetUserContent, 'allow')
    expect(r.grant).toBe(0x100000)
    expect(setBit(setBit(e, Perm.Write, 'allow'), Perm.Kick, 'deny')).toMatchObject({ grant: Perm.Write, deny: Perm.Kick })
  })
})

describe('groups', () => {
  it('effective members: inherited (if inherit) + add − remove', () => {
    expect(effectiveMembers({ name: 'g', inherited: false, inherit: true, inheritable: true, add: [3], remove: [1], inheritedMembers: [1, 2] })).toEqual([2, 3])
    expect(effectiveMembers({ name: 'g', inherited: false, inherit: false, inheritable: true, add: [3], remove: [], inheritedMembers: [1, 2] })).toEqual([3])
  })

  it('editing an inherited group makes it the channel’s own', () => {
    const d = removeMember(draftFromState(state()), 'admin', 2)
    const admin = d.groups.find((g) => g.name === 'admin')!
    expect(admin.inherited).toBe(false)
    expect(admin.remove).toEqual([2])
    expect(effectiveMembers(admin)).toEqual([1])
    expect(toAclSet(d).groups.map((g) => g.name)).toEqual(['admin', 'mods'])
  })

  it('add undoes a removal; remove undoes an add', () => {
    let d = draftFromState(state())
    d = removeMember(d, 'admin', 1)
    d = addMember(d, 'admin', 1)
    expect(d.groups[0]).toMatchObject({ add: [], remove: [] })
    d = addMember(d, 'mods', 8)
    d = removeMember(d, 'mods', 8)
    expect(d.groups[1]).toMatchObject({ add: [5], remove: [] })
    // Adding someone already inherited is a no-op on the lists.
    d = addMember(d, 'admin', 2)
    expect(d.groups[0]!.add).toEqual([])
  })

  it('add / remove groups and flags', () => {
    let d = draftFromState(state())
    expect(addGroup(d, 'mods')).toBe(d) // exists
    expect(addGroup(d, 'all')).toBe(d) // special
    expect(addGroup(d, 'bad name')).toBe(d)
    d = addGroup(d, 'djs')
    expect(d.groups.at(-1)).toMatchObject({ name: 'djs', inherited: false, inherit: true, inheritable: true })
    d = setGroupFlags(d, 'djs', { inheritable: false })
    expect(d.groups.at(-1)!.inheritable).toBe(false)
    expect(removeGroup(d, 'djs').groups.map((g) => g.name)).toEqual(['admin', 'mods'])
    // Removing a local override restores the inherited group.
    const orig = state().groups[0]!
    const overridden = setGroupFlags(d, 'admin', { inherit: false })
    const reverted = removeGroup(overridden, 'admin', orig)
    expect(reverted.groups[0]).toEqual({ ...orig, inherited: true })
    expect(removeGroup(draftFromState(state()), 'admin')).toEqual(draftFromState(state())) // inherited: refused
  })

  it('referencedUserIds covers members and user entries', () => {
    expect(referencedUserIds(draftFromState(state()))).toEqual([1, 2, 5, 7])
  })
})

describe('group expressions', () => {
  it.each(['all', 'auth', 'in', 'out', 'sub', 'sub,1', 'sub,-1,2,3', '~in', '!auth', '!~in', '~!sub,1', '#token', '!#vip', '$' + 'ab'.repeat(32), 'admin', 'my-group.x'])(
    'accepts %s',
    (e) => expect(isValidGroupExpr(e)).toBe(true),
  )
  it.each(['', '!', '~', '!!all', '~~in', '!~!in', 'two words', 'sub,1,2,3,4', '#', '#a b', '$xyz', 'a,b'])('rejects %j', (e) => expect(isValidGroupExpr(e)).toBe(false))

  it('describes', () => {
    expect(describeGroupExpr('all')).toBe('everyone')
    expect(describeGroupExpr('!auth')).toBe('everyone except registered users')
    expect(describeGroupExpr('~in')).toContain('evaluated in the ACL’s channel')
    expect(describeGroupExpr('#vip')).toContain('vip')
  })
})

describe('permission list', () => {
  it('lists every grantable bit once, Camera right after Screen share', () => {
    const bits = PERMISSIONS.map((p) => p.bit)
    expect(new Set(bits).size).toBe(bits.length)
    expect(bits.reduce((a, b) => a | b, 0)).toBe(PERM_ALL)
    const i = bits.indexOf(Perm.ScreenShare)
    expect(bits[i + 1]).toBe(Perm.Camera)
    expect(Perm.Camera).toBe(0x2000)
    expect(permName(Perm.Camera)).toBe('Camera')
    expect(PERMISSIONS.find((p) => p.bit === Perm.Camera)?.rootOnly).toBeFalsy()
  })

  it('an entry can allow or deny the Camera bit', () => {
    const e = { applyHere: true, applySubs: true, inherited: false, grant: 0, deny: 0 }
    expect(setBit(e, Perm.Camera, 'deny')).toMatchObject({ grant: 0, deny: 0x2000 })
    expect(bitState(setBit(e, Perm.Camera, 'allow'), Perm.Camera)).toBe('allow')
  })
})
