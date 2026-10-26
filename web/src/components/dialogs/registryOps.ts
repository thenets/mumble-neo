// The server's registry and ban list requests, shared by the Registered
// users and Bans dialogs and the Administration sections: load, rename,
// unregister, save the ban list. Each toasts its own outcome.

import type { Ban, RegisteredUser } from '../../contracts/domain'
import type { Engine } from '../../contracts/engine'
import { toastResult } from '../Toast'
import { describeError, type ErrorContext } from './resultText'
import { rememberUserNames } from './ui'

/** The registered users by name, or why they could not be loaded. Teaches the name cache. */
export async function loadRegisteredUsers(engine: Engine): Promise<{ users: RegisteredUser[] } | { error: string }> {
  const r = await engine.send({ type: 'userListGet' })
  if (!r.ok) return { error: describeError(r.error, 'Loading registered users') }
  rememberUserNames(engine, r.value.map((u) => [u.userId, u.name]))
  return { users: [...r.value].sort((a, b) => a.name.localeCompare(b.name)) }
}

export async function renameRegistration(engine: Engine, user: RegisteredUser, name: string, ctx: ErrorContext): Promise<boolean> {
  const r = await engine.send({ type: 'userListUpdate', userId: user.userId, name })
  if (!toastResult(r, 'Renaming', { ctx, success: `Renamed to ${name}.` })) return false
  rememberUserNames(engine, [[user.userId, name]])
  return true
}

export async function unregister(engine: Engine, user: RegisteredUser, ctx: ErrorContext): Promise<boolean> {
  const r = await engine.send({ type: 'userListUpdate', userId: user.userId, remove: true })
  return toastResult(r, 'Removing the registration', { ctx, success: `Unregistered ${user.name}.` })
}

/** The ban list, or why it could not be loaded. */
export async function loadBans(engine: Engine): Promise<{ bans: Ban[] } | { error: string }> {
  const r = await engine.send({ type: 'banListGet' })
  return r.ok ? { bans: r.value } : { error: describeError(r.error, 'Loading the ban list') }
}

/** Replace the whole ban list (BanListSet). */
export async function saveBans(engine: Engine, bans: Ban[], ctx: ErrorContext, success = 'Ban list saved.'): Promise<boolean> {
  const r = await engine.send({ type: 'banListSet', bans })
  return toastResult(r, 'Saving the ban list', { ctx, success })
}
