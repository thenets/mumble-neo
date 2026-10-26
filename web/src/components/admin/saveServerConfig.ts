// THE SEAM for saving server-wide settings: the Server settings section's
// Apply and the Overview's welcome message Save both go through
// saveServerConfig, and nothing else knows how a change reaches the server.
//
// The server cannot take these yet. Until it can, saveServerConfig is null:
// the forms still edit, validate, track changes and revert, but Apply and Save
// stay disabled with SAVE_UNAVAILABLE beside them. To wire it, import
// ServerConfigChanges from contracts/commands.ts instead of the copy below
// and make saveServerConfig
//
//   (engine, changes) => engine.send({ type: 'serverConfigSet', changes })
//
// The new values come back through the server's broadcast (s.config and the
// welcome text in app state), which is what the forms show once applied.

import type { CommandResult } from '../../contracts/commands'
import type { AppEngine } from '../../engineFactory'

/** What a save may change; every field optional (mirrors the serverConfigSet command). */
export interface ServerConfigChanges {
  serverName?: string
  maxUsers?: number
  registeredOnly?: boolean
  maxBandwidth?: number
  allowRecording?: boolean
  screenShareEnabled?: boolean
  textMessageLength?: number
  maxAttachmentBytes?: number
  maxAvatarBytes?: number
  messageLimit?: number
  messageBurst?: number
  channelNestingLimit?: number
  welcomeText?: string
}

export type SaveServerConfig = (engine: AppEngine, changes: ServerConfigChanges) => Promise<CommandResult>

/** Saves server-wide settings; null while the server cannot. */
export const saveServerConfig: SaveServerConfig | null = null

/** Shown beside the disabled Apply / Save while saveServerConfig is null. */
export const SAVE_UNAVAILABLE = 'Saving server settings needs a newer server.'
