// The Administration group of the settings page (after the Admin mock): six
// sections shown only to an admin (Write on the root channel, state/role.ts).
// Permissions arrive asynchronously, so the group appears once root is known,
// and a section left open when the rights go falls back to a regular one.
// Pure, tested in sections.test.ts.

import type { SettingsSectionId } from '../settingsIcons'

export type AdminSectionId = Extract<SettingsSectionId, `admin-${string}`>

export interface AdminSectionInfo {
  id: AdminSectionId
  label: string
  /** The page's main instruction and the line under it; `{server}` is the server's name. */
  instruction: string
  sub: string
  /** The footer's note while the section is open. */
  foot: string
}

export const ADMIN_SECTIONS: readonly AdminSectionInfo[] = [
  {
    id: 'admin-overview',
    label: 'Overview',
    instruction: '{server} at a glance',
    sub: 'Who is on right now, and how the server is set up.',
    foot: 'Figures refresh every few seconds.',
  },
  {
    id: 'admin-channels',
    label: 'Channels',
    instruction: 'Organize the channels on this server',
    sub: 'Pick a channel to edit it. Changes reach everyone connected once you apply them.',
    foot: 'Channel changes reach everyone connected as soon as you apply them.',
  },
  {
    id: 'admin-groups',
    label: 'Groups & permissions',
    instruction: 'Decide who can do what',
    sub: "Groups collect people; each group's permissions apply in a channel and, unless a subchannel turns inheritance off, below it.",
    foot: 'Deny wins over allow. Subchannels inherit these rules unless they turn inheritance off.',
  },
  {
    id: 'admin-users',
    label: 'Registered users',
    instruction: 'People registered on this server',
    sub: "A registration ties a name to a person's key, so nobody else can take it.",
    foot: 'Only people who registered appear here.',
  },
  {
    id: 'admin-bans',
    label: 'Bans',
    instruction: 'Keep people off the server',
    sub: 'A ban by key follows a person across networks; a ban by address catches new keys from the same place.',
    foot: 'Banned people are disconnected at once and cannot reconnect until the ban expires.',
  },
  {
    id: 'admin-server',
    label: 'Server settings',
    instruction: 'Server-wide settings',
    sub: 'These apply to everyone on {server}. Nothing changes until you click Apply.',
    foot: 'These settings apply to the whole server.',
  },
]

export function isAdminSection(id: SettingsSectionId): id is AdminSectionId {
  return id.startsWith('admin-')
}

/** The sections the nav lists: the regular ones, then Administration for an admin. */
export function navSections<T extends { id: SettingsSectionId }>(regular: readonly T[], admin: boolean): { regular: readonly T[]; admin: readonly AdminSectionInfo[] } {
  return { regular, admin: admin ? ADMIN_SECTIONS : [] }
}

/**
 * The section to show: the one asked for, unless it is an admin section and
 * you are not (or no longer) an admin; then `fallback`.
 */
export function shownSection(section: SettingsSectionId, admin: boolean, fallback: SettingsSectionId): SettingsSectionId {
  return isAdminSection(section) && !admin ? fallback : section
}

/** An instruction or sub line with `{server}` filled in. */
export function fillServer(text: string, server: string): string {
  return text.replace(/\{server\}/g, server || 'this server')
}
