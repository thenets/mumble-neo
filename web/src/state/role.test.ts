import { describe, expect, it } from 'vitest'
import { Perm, PERM_DEFAULT, ROOT_CHANNEL } from '../contracts/domain'
import { initialState } from './reducer'
import { isAdmin, roleOf } from './role'

const LOBBY = 3
const state = (perms: [number, number][]) => ({ ...initialState, permissions: new Map(perms) })

describe('roleOf', () => {
  it('Write on root is Admin', () => {
    expect(roleOf(state([[ROOT_CHANNEL, PERM_DEFAULT | Perm.Write]]), LOBBY)).toBe('Admin')
  })

  it('Kick or Ban (root only) is Moderator, wherever you are', () => {
    expect(roleOf(state([[ROOT_CHANNEL, PERM_DEFAULT | Perm.Kick]]), LOBBY)).toBe('Moderator')
    expect(roleOf(state([[ROOT_CHANNEL, PERM_DEFAULT | Perm.Ban]]), LOBBY)).toBe('Moderator')
  })

  it('MuteDeafen or Move in your channel is Moderator', () => {
    expect(roleOf(state([[ROOT_CHANNEL, PERM_DEFAULT], [LOBBY, PERM_DEFAULT | Perm.MuteDeafen]]), LOBBY)).toBe('Moderator')
    expect(roleOf(state([[ROOT_CHANNEL, PERM_DEFAULT], [LOBBY, PERM_DEFAULT | Perm.Move]]), LOBBY)).toBe('Moderator')
    // Write in some other channel (one you created) is not a role here.
    expect(roleOf(state([[ROOT_CHANNEL, PERM_DEFAULT], [LOBBY, PERM_DEFAULT], [7, Perm.Write | Perm.MuteDeafen]]), LOBBY)).toBeNull()
  })

  it('a regular user has no role', () => {
    expect(roleOf(state([[ROOT_CHANNEL, PERM_DEFAULT], [LOBBY, PERM_DEFAULT]]), LOBBY)).toBeNull()
    expect(roleOf(state([[ROOT_CHANNEL, PERM_DEFAULT]]), ROOT_CHANNEL)).toBeNull()
  })

  it('unknown permissions name no role until they arrive', () => {
    expect(roleOf(state([]), LOBBY)).toBeNull()
    // Root known and plain, your channel not asked yet: no guess from the defaults.
    expect(roleOf(state([[ROOT_CHANNEL, PERM_DEFAULT]]), LOBBY)).toBeNull()
    // Root alone already decides Admin.
    expect(roleOf(state([[ROOT_CHANNEL, PERM_DEFAULT | Perm.Write]]), LOBBY)).toBe('Admin')
  })
})

describe('isAdmin', () => {
  it('is Write on root, and false until root is known', () => {
    expect(isAdmin(state([[ROOT_CHANNEL, PERM_DEFAULT | Perm.Write]]))).toBe(true)
    expect(isAdmin(state([[ROOT_CHANNEL, PERM_DEFAULT | Perm.Kick | Perm.Ban]]))).toBe(false)
    expect(isAdmin(state([[LOBBY, Perm.Write]]))).toBe(false)
    expect(isAdmin(state([]))).toBe(false)
  })
})
