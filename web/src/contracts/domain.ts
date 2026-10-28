// Plain application types: what the UI renders and the engine produces.
// Nothing here imports generated protobuf code; engine/mapping.ts is the only
// bridge between these types and neo.proto. Field meanings follow neo.proto
// (see docs/protocol.md); this file only fixes their TypeScript shape.
//
// Conventions:
//   - ids are numbers (uint32 on the wire); the root channel is ROOT_CHANNEL.
//   - permission masks are numbers (they fit in 32 bits; the wire's uint64 is
//     converted by the engine).
//   - hashes are raw SHA-256 bytes; times are milliseconds since the epoch.

export type SessionId = number
export type ChannelId = number
export type UserId = number

/** The root channel always exists and has no parent. */
export const ROOT_CHANNEL: ChannelId = 0

export interface Vec3 {
  x: number
  y: number
  z: number
}

/** Why a recipient hears a voice frame (the s->c datagram context byte). */
export type VoiceContext = 'normal' | 'shout' | 'whisper' | 'listen' | 'loopback'

export interface Channel {
  id: ChannelId
  /** null only for the root channel. */
  parent: ChannelId | null
  name: string
  /** Inline description; absent when only descriptionHash is known. */
  description?: string
  /** Blob hash of a long description (fetch with Engine.fetchBlob). */
  descriptionHash?: Uint8Array
  position: number
  temporary: boolean
  /** 0 = unlimited. */
  maxUsers: number
  links: ChannelId[]
  /** Whether you may enter it (computed by the server for you). */
  canEnter: boolean
  /** Whether some ACL restricts entering it. */
  enterRestricted: boolean
}

export interface User {
  session: SessionId
  /** Registered user id; absent when unregistered. */
  userId?: UserId
  name: string
  channel: ChannelId
  /** Server-muted by an admin. */
  mute: boolean
  /** Server-deafened by an admin. */
  deaf: boolean
  /** No Speak permission in the current channel. */
  suppress: boolean
  selfMute: boolean
  selfDeaf: boolean
  prioritySpeaker: boolean
  recording: boolean
  /** The user's live screen share; null when not sharing. */
  screenShare: ScreenShareInfo | null
  comment?: string
  commentHash?: Uint8Array
  avatarHash?: Uint8Array
  /** Lowercase hex SHA-256 of the identity SPKI. */
  fingerprint?: string
  /**
   * A classic Mumble client connected through the server's bridge
   * (UserState.bridged): the server encrypts and decrypts its audio, so what
   * it says and hears is not end-to-end encrypted (docs/e2ee.md section 1).
   * Absent for neo clients; never changes for a session.
   */
  bridged?: boolean
  /** Channels this user listens to. */
  listening: ChannelId[]
  /** Per-channel listener volume (only known for yourself). */
  listeningVolume?: Record<ChannelId, number>
  pluginIdentity?: string
}

/** A live screen share (neo.proto ScreenShareInfo). */
export interface ScreenShareInfo {
  shareId: number
  /** WebCodecs codec string, vp09.00.<level>.08. */
  codec: string
  /** Coded size: every keyframe has exactly this size. */
  width: number
  height: number
  framerate: number
  /** Share audio is on right now. */
  hasAudio: boolean
  /** 0 when the share was started without an audio track, else 1 or 2. */
  audioChannels: number
  /**
   * Every layer a viewer may be sent, indexed by the layer byte of the video
   * streams: the sharer's layers (layers[0] is width x height), then the
   * server's transcoded one, if any. Never empty (an old share is one layer).
   */
  layers: ScreenShareLayer[]
  /** Temporal layers in the sharer's layers (1..3); a transcoded layer has 1. */
  temporalLayers: number
}

/** One encoding of a share (neo.proto ScreenShareLayer). */
export interface ScreenShareLayer {
  /** Coded size: every keyframe of the layer has exactly this size. */
  width: number
  height: number
  /** Target bitrate, bits/s (all temporal layers). */
  bitrate: number
  /** Encoded by the server (the low rung for slow viewers). */
  transcoded: boolean
}

/** Server screen sharing limits (neo.proto ScreenShareConfig). */
export interface ScreenShareConfig {
  enabled: boolean
  maxWidth: number
  maxHeight: number
  maxFps: number
  /** Video bits per second per share. */
  maxBitrate: number
  maxFrameBytes: number
  /** Share audio bits per second per share. */
  maxAudioBitrate: number
  maxSharesPerChannel: number
  /** The server adds a transcoded low layer to shares. */
  transcode: boolean
}

/** A state delta for a channel: id plus only the fields that changed. */
export type ChannelDelta = { id: ChannelId } & Partial<Omit<Channel, 'id'>> & {
    linksAdd?: ChannelId[]
    linksRemove?: ChannelId[]
  }

/** A state delta for a user: session plus only the fields that changed. */
export type UserDelta = { session: SessionId } & Partial<Omit<User, 'session'>> & {
    listeningAdd?: ChannelId[]
    listeningRemove?: ChannelId[]
  }

/** Server limits and suggestions (neo.proto ServerConfig). */
export interface ServerConfig {
  serverName: string
  maxBandwidth: number
  maxUsers: number
  textMessageLength: number
  maxAttachmentBytes: number
  maxAvatarBytes: number
  maxCommentLength: number
  inlineTextThreshold: number
  allowRecording: boolean
  suggestPositional: boolean
  suggestPushToTalk: boolean
  messageLimit: number
  messageBurst: number
  pluginMessageLimit: number
  pluginMessageBurst: number
  maxVoiceDatagram: number
  channelNestingLimit: number
  maxListenersPerUser: number
  registeredOnly: boolean
  screenShare: ScreenShareConfig
}

export type RemoveReason =
  | 'left'
  | 'kicked'
  | 'banned'
  | 'timeout'
  | 'replaced'
  | 'shutdown'
  | 'slow-consumer'
  | 'protocol-error'

export interface TextMessage {
  /** Sender session (0 = the server). */
  actor: SessionId
  sessions: SessionId[]
  channels: ChannelId[]
  trees: ChannelId[]
  /** Markdown subset. */
  message: string
  /** Attachment blob hashes. */
  attachments: Uint8Array[]
}

/** One rendered chat line (built by the UI state from TextMessage events). */
export interface ChatLine {
  id: number
  from: string
  fromSession: SessionId
  text: string
  /** Channel, tree, or direct message target; system = local notice. */
  scope: 'channel' | 'tree' | 'direct' | 'system'
  targetId?: number
  at: number
  attachments?: Uint8Array[]
  /** A system line holding the server's welcome text (sanitised Markdown). */
  welcome?: boolean
}

// ─── Permissions (Mumble's bit values, docs/protocol.md section 8) ──────────

export const Perm = {
  None: 0x0,
  Write: 0x1,
  Traverse: 0x2,
  Enter: 0x4,
  Speak: 0x8,
  MuteDeafen: 0x10,
  Move: 0x20,
  MakeChannel: 0x40,
  LinkChannel: 0x80,
  Whisper: 0x100,
  TextMessage: 0x200,
  MakeTempChannel: 0x400,
  Listen: 0x800,
  ScreenShare: 0x1000,
  Kick: 0x10000,
  Ban: 0x20000,
  Register: 0x40000,
  SelfRegister: 0x80000,
  ResetUserContent: 0x100000,
  Cached: 0x8000000,
} as const

export type PermName = keyof typeof Perm

/** Evaluated in the root channel regardless of the channel asked about. */
export const PERM_ROOT_ONLY = Perm.Kick | Perm.Ban | Perm.Register | Perm.SelfRegister | Perm.ResetUserContent

/** Everyone's permissions before any ACL applies. */
export const PERM_DEFAULT =
  Perm.Traverse | Perm.Enter | Perm.Speak | Perm.Whisper | Perm.TextMessage | Perm.MakeTempChannel | Perm.Listen |
  Perm.ScreenShare

/** Every grantable bit (Cached excluded). */
export const PERM_ALL =
  Perm.Write | Perm.Traverse | Perm.Enter | Perm.Speak | Perm.MuteDeafen | Perm.Move | Perm.MakeChannel |
  Perm.LinkChannel | Perm.Whisper | Perm.TextMessage | Perm.MakeTempChannel | Perm.Listen | Perm.ScreenShare |
  PERM_ROOT_ONLY

export function hasPerm(mask: number, perm: number): boolean {
  return (mask & perm) === perm
}

// ─── ACLs, groups, moderation, registration ─────────────────────────────────

export interface Group {
  name: string
  /** Read only: defined in an ancestor. */
  inherited: boolean
  inherit: boolean
  inheritable: boolean
  add: UserId[]
  remove: UserId[]
  /** Read only. */
  inheritedMembers: UserId[]
}

/** Exactly one of userId / group is set. */
export interface AclEntry {
  applyHere: boolean
  applySubs: boolean
  /** Read only. */
  inherited: boolean
  userId?: UserId
  /** Group expression, e.g. "admin", "~in", "!#token", "$fingerprint". */
  group?: string
  grant: number
  deny: number
}

export interface AclState {
  channel: ChannelId
  inheritAcls: boolean
  groups: Group[]
  acls: AclEntry[]
}

export interface Ban {
  /** Textual IPv4/IPv6 address; absent = fingerprint-only ban. */
  address?: string
  /** Prefix length for address (32 / 128 = one host). */
  maskBits: number
  fingerprint?: string
  name: string
  reason: string
  /** Ms since epoch. */
  start: number
  /** 0 = permanent. */
  durationS: number
  /** The admin who made the ban (set by the server; absent on older bans). */
  bannedBy?: string
}

export interface RegisteredUser {
  userId: UserId
  name: string
  /** Ms since epoch; absent = never seen / online. */
  lastSeen?: number
  lastChannel: ChannelId
  keyCount: number
}

export interface PingStats {
  dgramRecv: number
  dgramLost: number
  dgramLate: number
  dgramReordered: number
  rttMs: number
  rttVarMs: number
}

export interface UserStats {
  session: SessionId
  fingerprint: string
  clientName: string
  clientVersion: string
  os: string
  /** Textual address; only with Ban permission. */
  address?: string
  onlineSecs: number
  idleSecs: number
  /** Bits per second. */
  bandwidth: number
  fromClient?: PingStats
  fromServer?: { dgramRecv: number; dgramLost: number; quicRttUs: number }
  registered: boolean
  /** How they reach the server, where the server says (with the link stats). */
  transport?: SessionTransport
}

/** QUIC (WebTransport), the WebSocket relay, or a classic Mumble client (TCP/UDP) through the bridge. */
export type SessionTransport = 'quic' | 'relay' | 'classic'

export interface PluginData {
  sender: SessionId
  dataId: string
  data: Uint8Array
}

export interface KeyLinkCode {
  code: string
  /** Ms since epoch. */
  expiresAt: number
}

// ─── Server events (what the engine emits after mapping) ────────────────────

/**
 * Everything the server tells the UI. `version` is the state_version of the
 * delta (strictly increasing; the reducer may assert it). Typed replies to
 * requests (acl, banList, userList, ...) are also the resolved value of
 * Engine.send; they are emitted here as well for components that only listen.
 */
export type ServerEvent =
  | {
      kind: 'sync'
      /** Your session id. */
      session: SessionId
      welcomeText: string
      rootPermissions: number
      config: ServerConfig
      /** Parents before children. */
      channels: Channel[]
      users: User[]
      version: number
    }
  /**
   * The complete configuration again, after an admin changed a setting
   * (serverConfigSet): welcomeText is set when the welcome text changed
   * ('' = none now), actor is the admin's session.
   */
  | { kind: 'config'; config: ServerConfig; welcomeText?: string; actor?: SessionId }
  | { kind: 'channelState'; channel: ChannelDelta; actor: SessionId; version: number }
  | { kind: 'channelRemoved'; id: ChannelId; actor: SessionId; version: number }
  /** A session seen for the first time is a join and carries every field. */
  | { kind: 'userState'; user: UserDelta; actor: SessionId; version: number }
  | { kind: 'userRemoved'; session: SessionId; reason: RemoveReason; actor: SessionId; message: string; version: number }
  | { kind: 'text'; message: TextMessage }
  | { kind: 'permission'; channel: ChannelId; permissions: number; flush: boolean }
  | { kind: 'acl'; acl: AclState }
  | { kind: 'queryUsers'; ids: UserId[]; names: string[] }
  | { kind: 'banList'; bans: Ban[] }
  | { kind: 'userList'; users: RegisteredUser[] }
  | { kind: 'userStats'; stats: UserStats }
  | { kind: 'pluginData'; data: PluginData }
  | { kind: 'keyLinkCode'; code: KeyLinkCode }
  | { kind: 'keys'; fingerprints: string[] }
  /** Reply to screenShareStart. */
  | { kind: 'screenShareStarted'; shareId: number }
  /** The server wants a keyframe on your share soon. */
  | { kind: 'keyframeRequest'; shareId: number; layer: number }

export type ServerEventKind = ServerEvent['kind']
