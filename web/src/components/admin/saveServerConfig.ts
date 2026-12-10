// The one place that saves server-wide settings: the Server settings
// section's Apply and the Overview's welcome message Save both go through
// saveServerConfig (ServerConfigSet). The new values come back through the
// server's broadcast (s.config and the welcome text in app state), which is
// what the forms show once applied.
//
// A refused value comes back as 'invalid-argument' with a message that
// starts with the field's protocol name ("max_users must be between 1 and
// 100000"); serverErrorField maps it to the form field to show it under.

import type { CommandResult, ServerConfigChanges, ServerConfigField } from '../../contracts/commands'
import type { AppEngine } from '../../engineFactory'

export type { ServerConfigChanges }

export function saveServerConfig(engine: AppEngine, changes: ServerConfigChanges): Promise<CommandResult> {
  return engine.send({ type: 'serverConfigSet', changes })
}

/** The protocol name of each setting (neo.proto ServerConfigSet), as error messages name them. */
const PROTOCOL_NAMES: Record<ServerConfigField, string> = {
  serverName: 'server_name',
  maxUsers: 'max_users',
  registeredOnly: 'registered_only',
  maxBandwidth: 'max_bandwidth',
  allowRecording: 'allow_recording',
  screenShareEnabled: 'screen_share_enabled',
  cameraEnabled: 'camera_enabled',
  textMessageLength: 'text_message_length',
  maxAttachmentBytes: 'max_attachment_bytes',
  maxAvatarBytes: 'max_avatar_bytes',
  messageLimit: 'message_limit',
  messageBurst: 'message_burst',
  channelNestingLimit: 'channel_nesting_limit',
  maxRegisteredUsers: 'max_registered_users',
  welcomeText: 'welcome_text',
}

/** The setting a server error message is about (it starts with its protocol name), or null. */
export function serverErrorField(message: string): ServerConfigField | null {
  const m = message.trim().toLowerCase()
  let best: ServerConfigField | null = null
  for (const [field, name] of Object.entries(PROTOCOL_NAMES) as [ServerConfigField, string][]) {
    if (m.startsWith(name) && (best === null || name.length > PROTOCOL_NAMES[best].length)) best = field
  }
  return best
}
