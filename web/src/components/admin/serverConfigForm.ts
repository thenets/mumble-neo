// The Server settings form (and the Overview's welcome message editor) as
// pure data: the form as typed, built from the live ServerConfig, its
// validation, and the ServerConfigChanges it amounts to. Tested in
// serverConfigForm.test.ts. Sizes show in the units the mock uses (MB for
// attachments, KB for avatars, kbit/s for bandwidth); the config carries
// bytes and bits per second.

import type { ServerConfig } from '../../contracts/domain'
import type { ServerConfigChanges, ServerConfigField } from '../../contracts/commands'

export interface ServerConfigForm {
  serverName: string
  maxUsers: string
  registeredOnly: boolean
  /** Bits per second (a choice from bandwidthOptions). */
  maxBandwidth: number
  allowRecording: boolean
  screenShareEnabled: boolean
  cameraEnabled: boolean
  textMessageLength: string
  maxAttachmentMb: string
  maxAvatarKb: string
  messageLimit: string
  messageBurst: string
  channelNestingLimit: string
  /** Most registered accounts, 0 = no limit; null when the server predates the setting (the field is hidden). */
  maxRegisteredUsers: string | null
}

export type ServerConfigErrors = Partial<Record<keyof ServerConfigForm, string>>

const MB = 1024 * 1024
const KB = 1024
/** The server's limits (contracts/commands.ts ServerConfigChanges). */
export const MAX_SERVER_NAME = 128
const LIMITS = {
  maxUsers: [1, 100_000],
  textMessageLength: [1, 200_000],
  messageLimit: [0, 1000],
  messageBurst: [1, 10_000],
  channelNestingLimit: [1, 1000],
} as const
/** -max-registered-users: 0 (no limit) to this. */
export const MAX_REGISTERED_USERS = 1_000_000
const MAX_ATTACHMENT = 256 * 1024 * 1024
const MAX_AVATAR = 16 * 1024 * 1024
const utf8 = (t: string) => new TextEncoder().encode(t).length

/** "2.5" for 2.5 MiB, "10" for 10 MiB: at most two decimals, no trailing zeros. */
function units(bytes: number, per: number): string {
  return String(Math.round((bytes / per) * 100) / 100)
}

export function formFromConfig(c: ServerConfig): ServerConfigForm {
  return {
    serverName: c.serverName,
    maxUsers: String(c.maxUsers),
    registeredOnly: c.registeredOnly,
    maxBandwidth: c.maxBandwidth,
    allowRecording: c.allowRecording,
    screenShareEnabled: c.screenShare.enabled,
    cameraEnabled: c.camera.enabled,
    textMessageLength: String(c.textMessageLength),
    maxAttachmentMb: units(c.maxAttachmentBytes, MB),
    maxAvatarKb: units(c.maxAvatarBytes, KB),
    messageLimit: String(c.messageLimit),
    messageBurst: String(c.messageBurst),
    channelNestingLimit: String(c.channelNestingLimit),
    maxRegisteredUsers: c.maxRegisteredUsers === undefined ? null : String(c.maxRegisteredUsers),
  }
}

/** A whole number of at least `min`, or null. */
function int(s: string, min: number): number | null {
  const t = s.trim()
  if (!/^\d+$/.test(t)) return null
  const n = Number(t)
  return Number.isSafeInteger(n) && n >= min ? n : null
}

/** A non-negative decimal (two places at most) times `per`, in whole bytes, or null. */
function size(s: string, per: number): number | null {
  const t = s.trim()
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null
  const n = Math.round(Number(t) * per)
  return Number.isSafeInteger(n) ? n : null
}

export function validateServerConfig(f: ServerConfigForm): ServerConfigErrors {
  const e: ServerConfigErrors = {}
  const name = f.serverName.trim()
  if (!name) e.serverName = 'The server needs a name.'
  else if (utf8(name) > MAX_SERVER_NAME) e.serverName = `At most ${MAX_SERVER_NAME} bytes.`
  for (const [k, [min, max]] of Object.entries(LIMITS) as [keyof typeof LIMITS, readonly [number, number]][]) {
    const n = int(f[k], min)
    if (n === null || n > max) e[k] = `Enter a whole number from ${min} to ${max.toLocaleString('en')}.`
  }
  const att = size(f.maxAttachmentMb, MB)
  if (att === null || att > MAX_ATTACHMENT) e.maxAttachmentMb = 'Enter a size from 0 to 256 MB (two decimals at most).'
  const av = size(f.maxAvatarKb, KB)
  if (av === null || av > MAX_AVATAR) e.maxAvatarKb = 'Enter a size from 0 to 16384 KB (two decimals at most).'
  if (f.maxRegisteredUsers !== null) {
    const n = int(f.maxRegisteredUsers, 0)
    if (n === null || n > MAX_REGISTERED_USERS) e.maxRegisteredUsers = `Enter a whole number from 0 (no limit) to ${MAX_REGISTERED_USERS.toLocaleString('en')}.`
  }
  return e
}

/**
 * What the form changes, field by field: only valid fields that differ from
 * the config. A size typed as the same rounded value it showed is no change.
 */
export function serverConfigChanges(c: ServerConfig, f: ServerConfigForm): ServerConfigChanges {
  const was = formFromConfig(c)
  const out: ServerConfigChanges = {}
  const name = f.serverName.trim()
  if (name && utf8(name) <= MAX_SERVER_NAME && name !== c.serverName) out.serverName = name
  const num = (k: 'maxUsers' | 'textMessageLength' | 'messageLimit' | 'messageBurst' | 'channelNestingLimit', cur: number) => {
    const n = int(f[k], LIMITS[k][0])
    if (n !== null && n <= LIMITS[k][1] && n !== cur) out[k] = n
  }
  num('maxUsers', c.maxUsers)
  num('textMessageLength', c.textMessageLength)
  num('messageLimit', c.messageLimit)
  num('messageBurst', c.messageBurst)
  num('channelNestingLimit', c.channelNestingLimit)
  if (f.registeredOnly !== c.registeredOnly) out.registeredOnly = f.registeredOnly
  if (f.maxBandwidth !== c.maxBandwidth) out.maxBandwidth = f.maxBandwidth
  if (f.allowRecording !== c.allowRecording) out.allowRecording = f.allowRecording
  if (f.screenShareEnabled !== c.screenShare.enabled) out.screenShareEnabled = f.screenShareEnabled
  if (f.cameraEnabled !== c.camera.enabled) out.cameraEnabled = f.cameraEnabled
  const att = size(f.maxAttachmentMb, MB)
  if (att !== null && f.maxAttachmentMb.trim() !== was.maxAttachmentMb) out.maxAttachmentBytes = att
  const av = size(f.maxAvatarKb, KB)
  if (av !== null && f.maxAvatarKb.trim() !== was.maxAvatarKb) out.maxAvatarBytes = av
  if (f.maxRegisteredUsers !== null && c.maxRegisteredUsers !== undefined) {
    const n = int(f.maxRegisteredUsers, 0)
    if (n !== null && n <= MAX_REGISTERED_USERS && n !== c.maxRegisteredUsers) out.maxRegisteredUsers = n
  }
  return out
}

/** Whether the form differs from the config at all (an invalid edit counts). */
export function isServerConfigDirty(c: ServerConfig, f: ServerConfigForm): boolean {
  const was = formFromConfig(c)
  return (Object.keys(was) as (keyof ServerConfigForm)[]).some((k) => {
    const a = was[k]
    const b = f[k]
    return typeof a === 'string' ? a !== String(b ?? '').trim() : a !== b
  })
}

/** The bandwidth choices in bits per second, with the current value kept when it is not one of them. */
export const BANDWIDTH_CHOICES: readonly number[] = [48_000, 72_000, 96_000, 128_000, 192_000]

export function bandwidthLabel(bps: number): string {
  return bps === 0 ? 'No limit' : `${Math.round(bps / 1000)} kbit/s`
}

export function bandwidthOptions(current: number): { value: string; label: string }[] {
  const all = BANDWIDTH_CHOICES.includes(current) ? BANDWIDTH_CHOICES : [...BANDWIDTH_CHOICES, current].sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : a - b))
  return all.map((v) => ({ value: String(v), label: bandwidthLabel(v) }))
}

/** The welcome message editor: the change it makes, or null when there is none. */
export function welcomeChange(current: string, draft: string): ServerConfigChanges | null {
  return draft === current ? null : { welcomeText: draft }
}

/** The form field a server error about `field` belongs under (null: not on this form, e.g. the welcome text). */
export function formFieldOf(field: ServerConfigField): keyof ServerConfigForm | null {
  if (field === 'maxAttachmentBytes') return 'maxAttachmentMb'
  if (field === 'maxAvatarBytes') return 'maxAvatarKb'
  if (field === 'welcomeText') return null
  return field
}
