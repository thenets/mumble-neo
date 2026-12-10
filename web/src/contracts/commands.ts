// Every request a UI can make of the server, as a discriminated union. The
// `type` of each command is exactly the ClientMessage oneof case it maps to
// in neo.proto (contracts.test.ts enforces that the two sets match), so
// engine/mapping.ts can switch on it. The handshake (hello, authenticate) and
// ping are the engine's own business and are not commands; blobs go through
// Engine.fetchBlob / Engine.putBlob.
//
// Engine.send never rejects: it resolves with { ok: true, value } or
// { ok: false, error }. value's type depends on the command (CommandReplies).

import type {
  AclEntry,
  AclState,
  Ban,
  ChannelId,
  Group,
  KeyLinkCode,
  RegisteredUser,
  ServerStatus,
  SessionId,
  UserId,
  UserStats,
} from './domain'

/** Change your own state (session omitted / 0) or, with permission, another's. */
export interface UserStateCommand {
  type: 'userState'
  session?: SessionId
  channel?: ChannelId
  mute?: boolean
  deaf?: boolean
  suppress?: boolean
  selfMute?: boolean
  selfDeaf?: boolean
  prioritySpeaker?: boolean
  recording?: boolean
  /** "" clears; long comments go through putBlob('comment'). */
  comment?: string
  resetAvatar?: boolean
  listeningAdd?: ChannelId[]
  listeningRemove?: ChannelId[]
  listeningVolume?: Record<ChannelId, number>
  pluginContext?: Uint8Array
  pluginIdentity?: string
}

export interface ChannelCreateCommand {
  type: 'channelCreate'
  parent: ChannelId
  name: string
  description?: string
  position?: number
  temporary?: boolean
  maxUsers?: number
}

export interface ChannelUpdateCommand {
  type: 'channelUpdate'
  channel: ChannelId
  parent?: ChannelId
  name?: string
  description?: string
  position?: number
  maxUsers?: number
  linksAdd?: ChannelId[]
  linksRemove?: ChannelId[]
}

export interface ChannelRemoveCommand {
  type: 'channelRemove'
  channel: ChannelId
}

export interface TextCommand {
  type: 'text'
  sessions?: SessionId[]
  channels?: ChannelId[]
  trees?: ChannelId[]
  message: string
  /** Hashes from putBlob('attachment', ...). */
  attachments?: Uint8Array[]
}

export interface VoiceTargetEntry {
  sessions?: SessionId[]
  channel?: ChannelId
  /** Restrict the channel's users to this group. */
  group?: string
  links?: boolean
  children?: boolean
}

/** Define (or, with targets empty, clear) voice target id 1..30. */
export interface VoiceTargetCommand {
  type: 'voiceTarget'
  id: number
  targets: VoiceTargetEntry[]
}

export interface TokensCommand {
  type: 'tokens'
  tokens: string[]
}

export interface PermissionQueryCommand {
  type: 'permissionQuery'
  channel: ChannelId
}

export interface AclGetCommand {
  type: 'aclGet'
  channel: ChannelId
}

/** Replaces the channel's own groups and entries (inherited ones are ignored). */
export interface AclSetCommand {
  type: 'aclSet'
  channel: ChannelId
  inheritAcls: boolean
  groups: Group[]
  acls: AclEntry[]
}

export interface QueryUsersCommand {
  type: 'queryUsers'
  ids?: UserId[]
  names?: string[]
}

export interface KickCommand {
  type: 'kick'
  session: SessionId
  reason?: string
  ban?: boolean
  /** 0 / absent = permanent (only with ban). */
  banDurationS?: number
}

export interface BanListGetCommand {
  type: 'banListGet'
}

export interface BanListSetCommand {
  type: 'banListSet'
  bans: Ban[]
}

/** Register a connected user (yourself when session is omitted). */
export interface RegisterCommand {
  type: 'register'
  session?: SessionId
}

export interface UserListGetCommand {
  type: 'userListGet'
}

export interface UserListUpdateCommand {
  type: 'userListUpdate'
  userId: UserId
  name?: string
  remove?: boolean
}

export interface KeyLinkCreateCommand {
  type: 'keyLinkCreate'
}

export interface KeyListCommand {
  type: 'keyList'
  /** Absent = your own account. */
  userId?: UserId
}

export interface KeyRemoveCommand {
  type: 'keyRemove'
  fingerprint: string
}

export interface UserStatsGetCommand {
  type: 'userStatsGet'
  /** Absent = yourself. */
  session?: SessionId
  statsOnly?: boolean
}

export interface PluginDataCommand {
  type: 'pluginData'
  receivers: SessionId[]
  dataId: string
  data: Uint8Array
}

/** Start (or replace) your screen share. Replies with the share id. */
export interface ScreenShareStartCommand {
  type: 'screenShareStart'
  /** WebCodecs codec string, vp09.00.<level>.08. */
  codec: string
  width: number
  height: number
  framerate: number
  hasAudio: boolean
  /** 0 = no audio track, 1 or 2. */
  audioChannels: number
  /** The sharer's layers, largest first (layers[0] is width x height), at most 2; absent: one layer. */
  layers?: { width: number; height: number; bitrate: number }[]
  /** Temporal layers per layer (1..3); absent: none. */
  temporalLayers?: number
}

/** Turn your share's audio on or off. */
export interface ScreenShareUpdateCommand {
  type: 'screenShareUpdate'
  hasAudio: boolean
}

export interface ScreenShareStopCommand {
  type: 'screenShareStop'
}

/** Start or stop watching another user's share. */
export interface ScreenShareWatchCommand {
  type: 'screenShareWatch'
  session: SessionId
  watch: boolean
}

/** Start (or replace) your camera. Replies with the camera's id (docs/protocol.md section 12). */
export interface CameraStartCommand {
  type: 'cameraStart'
  /** WebCodecs codec string, vp09.00.<level>.08. */
  codec: string
  width: number
  height: number
  framerate: number
  /** The sender's layers, largest first (layers[0] is width x height), at most 2; absent: one layer. */
  layers?: { width: number; height: number; bitrate: number }[]
  /** Temporal layers per layer (1..3); absent: none. */
  temporalLayers?: number
}

export interface CameraStopCommand {
  type: 'cameraStop'
}

/** The most a viewer wants of one camera (neo.proto CameraViewCap); 0 = no limit, per field. */
export interface CameraViewCap {
  /** Largest short side of a layer, pixels (the "p" of 360p). */
  maxShortSide: number
  maxFps: number
  /** Bits per second. */
  maxBitrate: number
}

/** One entry of cameraWatch. */
export interface CameraSubscription {
  session: SessionId
  watch: boolean
  /** Only with watch; absent = no cap. Replaces the subscription's cap whole. */
  cap?: CameraViewCap
}

/**
 * Subscribe to, unsubscribe from, or change the cap of up to 64 cameras at
 * once. Every entry is checked before any is applied: on a failure nothing
 * changed and the error's session is the first failing entry's.
 */
export interface CameraWatchCommand {
  type: 'cameraWatch'
  subscriptions: CameraSubscription[]
}

/**
 * The server-wide settings an admin may change at runtime (ServerConfigSet).
 * Every field is optional: absent = unchanged. A value set is stored on the
 * server and wins over its flag until reset.
 */
export interface ServerConfigChanges {
  /** 1 to 128 bytes, not only white space. */
  serverName?: string
  /** 1 to 100000; sessions already admitted stay. */
  maxUsers?: number
  registeredOnly?: boolean
  /** Voice bits/s per user, 8000 to 1000000. */
  maxBandwidth?: number
  allowRecording?: boolean
  /** ServerConfig.screenShare.enabled only; off ends every live share. */
  screenShareEnabled?: boolean
  /** ServerConfig.camera.enabled only; off ends every live camera. */
  cameraEnabled?: boolean
  /** 1 to 200000 bytes. */
  textMessageLength?: number
  /** Up to 256 MiB. */
  maxAttachmentBytes?: number
  /** Up to 16 MiB. */
  maxAvatarBytes?: number
  /** Text messages per second per user, 0 to 1000. */
  messageLimit?: number
  /** 1 to 10000. */
  messageBurst?: number
  /** 1 to 1000. */
  channelNestingLimit?: number
  /** Most registered accounts, 0 (no limit) to 1000000; accounts above a lowered number stay. */
  maxRegisteredUsers?: number
  /** Markdown subset, at most maxCommentLength bytes; '' = none. */
  welcomeText?: string
}

/** A setting of ServerConfigChanges, by name. */
export type ServerConfigField = keyof ServerConfigChanges

/**
 * Change server-wide settings (admin: Write in root). Every session then
 * gets a 'config' event with the new configuration. An out-of-range value
 * fails with 'invalid-argument' and a message that starts with the field's
 * protocol name (e.g. "max_users must be between 1 and 100000"); nothing
 * is applied then.
 */
export interface ServerConfigSetCommand {
  type: 'serverConfigSet'
  changes: ServerConfigChanges
  /** Settings to put back to the server's flag value (and forget). A field may not be both changed and reset. */
  reset?: ServerConfigField[]
}

/**
 * The server's live status, the admin "task manager" (Write in root, else
 * 'permission-denied'). Rate limited on the server (2/s, burst 5); it samples
 * once a second, so asking more often returns the same numbers.
 */
export interface ServerStatusGetCommand {
  type: 'serverStatusGet'
}

export type ClientCommand =
  | UserStateCommand
  | ChannelCreateCommand
  | ChannelUpdateCommand
  | ChannelRemoveCommand
  | TextCommand
  | VoiceTargetCommand
  | TokensCommand
  | PermissionQueryCommand
  | AclGetCommand
  | AclSetCommand
  | QueryUsersCommand
  | KickCommand
  | BanListGetCommand
  | BanListSetCommand
  | RegisterCommand
  | UserListGetCommand
  | UserListUpdateCommand
  | KeyLinkCreateCommand
  | KeyListCommand
  | KeyRemoveCommand
  | UserStatsGetCommand
  | PluginDataCommand
  | ScreenShareStartCommand
  | ScreenShareUpdateCommand
  | ScreenShareStopCommand
  | ScreenShareWatchCommand
  | CameraStartCommand
  | CameraStopCommand
  | CameraWatchCommand
  | ServerConfigSetCommand
  | ServerStatusGetCommand

export type CommandType = ClientCommand['type']

/** Every command type, for exhaustiveness checks and tests. */
export const COMMAND_TYPES = [
  'userState',
  'channelCreate',
  'channelUpdate',
  'channelRemove',
  'text',
  'voiceTarget',
  'tokens',
  'permissionQuery',
  'aclGet',
  'aclSet',
  'queryUsers',
  'kick',
  'banListGet',
  'banListSet',
  'register',
  'userListGet',
  'userListUpdate',
  'keyLinkCreate',
  'keyList',
  'keyRemove',
  'userStatsGet',
  'pluginData',
  'screenShareStart',
  'screenShareUpdate',
  'screenShareStop',
  'screenShareWatch',
  'cameraStart',
  'cameraStop',
  'cameraWatch',
  'serverConfigSet',
  'serverStatusGet',
] as const satisfies readonly CommandType[]

/** What a successful command resolves with. */
export interface CommandReplies {
  userState: void
  channelCreate: { channel: ChannelId }
  channelUpdate: void
  channelRemove: void
  text: void
  voiceTarget: void
  tokens: void
  permissionQuery: { channel: ChannelId; permissions: number }
  aclGet: AclState
  aclSet: void
  queryUsers: { ids: UserId[]; names: string[] }
  kick: void
  banListGet: Ban[]
  banListSet: void
  register: { session: SessionId }
  userListGet: RegisteredUser[]
  userListUpdate: void
  keyLinkCreate: KeyLinkCode
  keyList: string[]
  keyRemove: void
  userStatsGet: UserStats
  pluginData: void
  screenShareStart: { shareId: number }
  screenShareUpdate: void
  screenShareStop: void
  screenShareWatch: void
  cameraStart: { shareId: number }
  cameraStop: void
  cameraWatch: void
  serverConfigSet: void
  serverStatusGet: ServerStatus
}

/** neo.proto Code values, kebab-cased, plus two client-side outcomes. */
export type ResultCode =
  | 'permission-denied'
  | 'admin-protected'
  | 'invalid-channel-name'
  | 'text-too-long'
  | 'temporary-channel'
  | 'not-registered'
  | 'invalid-username'
  | 'channel-full'
  | 'nesting-limit'
  | 'channel-count-limit'
  | 'channel-listener-limit'
  | 'user-listener-limit'
  | 'rate-limited'
  | 'not-found'
  | 'invalid-argument'
  | 'blob-too-large'
  | 'conflict'
  | 'unimplemented'
  | 'internal'
  /** The server has as many registered accounts as it allows (ServerConfig.maxRegisteredUsers). */
  | 'registration-limit'
  /** Client side: not connected, or the connection dropped before the reply. */
  | 'disconnected'
  /** Client side: no reply within the engine's request timeout. */
  | 'timeout'

/** Indexed by neo.proto Code number (CODE_OK = 0 has no entry). */
export const RESULT_CODES: readonly (ResultCode | null)[] = [
  null,
  'permission-denied',
  'admin-protected',
  'invalid-channel-name',
  'text-too-long',
  'temporary-channel',
  'not-registered',
  'invalid-username',
  'channel-full',
  'nesting-limit',
  'channel-count-limit',
  'channel-listener-limit',
  'user-listener-limit',
  'rate-limited',
  'not-found',
  'invalid-argument',
  'blob-too-large',
  'conflict',
  'unimplemented',
  'internal',
  'registration-limit',
]

export interface CommandError {
  code: ResultCode
  message: string
  /** permission-denied: the missing bit. */
  permission?: number
  channel?: ChannelId
  session?: SessionId
}

export type CommandResult<C extends ClientCommand = ClientCommand> =
  | { ok: true; value: CommandReplies[C['type']] }
  | { ok: false; error: CommandError }
