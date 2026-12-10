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
  /** The user's live camera (docs/protocol.md section 12); null when off. */
  camera: CameraInfo | null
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

/**
 * A live camera (neo.proto CameraInfo): a second video next to a screen
 * share, the same pipeline without audio. Its shareId is in the screen
 * shares' id space (never equal to a live share's).
 */
export interface CameraInfo {
  shareId: number
  /** WebCodecs codec string, vp09.00.<level>.08. */
  codec: string
  /** Coded size of layer 0. */
  width: number
  height: number
  /** Declared frame rate of the full stream (all temporal layers). */
  framerate: number
  /** As ScreenShareInfo.layers: the sender's layers, then the server's transcoded one, if any. Never empty. */
  layers: ScreenShareLayer[]
  /** Temporal layers in the sender's layers (1..3); a transcoded layer has 1. */
  temporalLayers: number
}

/** Server camera limits (neo.proto CameraConfig). */
export interface CameraConfig {
  enabled: boolean
  /** A camera's long side fits maxWidth and its short side maxHeight (either orientation). */
  maxWidth: number
  maxHeight: number
  maxFps: number
  /** Video bits per second per camera (all its layers). */
  maxBitrate: number
  maxFrameBytes: number
  maxCamerasPerChannel: number
  /** The server adds a transcoded low layer to cameras. */
  transcode: boolean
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
  camera: CameraConfig
  /** Most registered accounts (0 = no limit); undefined from a server that predates the limit. */
  maxRegisteredUsers?: number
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
  Camera: 0x2000,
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
  Perm.ScreenShare | Perm.Camera

/** Every grantable bit (Cached excluded). */
export const PERM_ALL =
  Perm.Write | Perm.Traverse | Perm.Enter | Perm.Speak | Perm.MuteDeafen | Perm.Move | Perm.MakeChannel |
  Perm.LinkChannel | Perm.Whisper | Perm.TextMessage | Perm.MakeTempChannel | Perm.Listen | Perm.ScreenShare |
  Perm.Camera | PERM_ROOT_ONLY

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

// ─── Server status (admin "task manager", ServerStatusGet) ──────────────────
//
// Rates are bytes per second over the server's last sample interval;
// histories are one value per sample (sampleIntervalMs, 1 s), oldest first,
// at most 60. uint64 counters become numbers (exact up to 2^53).

export interface ServerStatus {
  /** Server wall clock when the snapshot was taken, ms since epoch. */
  now: number
  sampleIntervalMs: number
  uptimeSecs: number
  version: string
  commit: string
  overview: ServerStatusOverview
  load: ServerStatusLoad
  network: ServerStatusNetwork
  shares: ServerStatusShare[]
  relay: ServerStatusRelay
  /** Live cameras (hasAudio always false). */
  cameras: ServerStatusShare[]
  /** Cumulative camera relay counters (the audio ones are 0). */
  cameraRelay: ServerStatusRelay
  /** Active first, then by severity and lastSeen. */
  problems: ServerProblem[]
  /** The most recent WARN and ERROR lines, newest last (at most 100). */
  log: ServerLogLine[]
  /** WARN and ERROR lines logged since start. */
  logWarnings: number
  logErrors: number
}

export interface ServerStatusOverview {
  users: number
  /** 0 = unlimited. */
  maxUsers: number
  channels: number
  shares: number
  /** Summed over shares. */
  shareViewers: number
  transcoders: number
  /** 0 = transcoding off. */
  maxTranscoders: number
  cameras: number
  /** Summed over cameras. */
  cameraViewers: number
  cameraTranscoders: number
  /** 0 = camera transcoding off. */
  maxCameraTranscoders: number
  sessionsQuic: number
  sessionsRelay: number
  sessionsClassic: number
}

export interface ServerStatusLoad {
  /** Process CPU, percent of all cores (0..100); -1 unknown. */
  cpuPercent: number
  cores: number
  /** System load averages; -1 unknown. */
  load1: number
  load5: number
  load15: number
  heapBytes: number
  runtimeBytes: number
  /** 0 = unknown. */
  rssBytes: number
  /** 0 = unknown. */
  systemMemoryBytes: number
  goroutines: number
  gcCycles: number
  /** Longest stop-the-world pause in the last interval, and the p99 since start, µs. */
  gcPauseMaxUs: number
  gcPauseP99Us: number
  actorQueue: number
  actorQueueCap: number
  /** Data directory disk space; 0 = unknown. */
  diskFreeBytes: number
  diskTotalBytes: number
  cpuHistory: number[]
  heapHistory: number[]
  goroutineHistory: number[]
}

/** One kind of traffic: rates in bytes/s, totals in bytes since start. */
export interface ServerTraffic {
  name: string
  inRate: number
  outRate: number
  inTotal: number
  outTotal: number
  inHistory: number[]
  outHistory: number[]
}

export interface ServerStatusNetwork {
  total: ServerTraffic
  /** "voice", "share-video", "share-audio", "camera-video", "control", "blobs". */
  kinds: ServerTraffic[]
  /** "datagrams", "streams". */
  carriers: ServerTraffic[]
  /** Busiest first (at most 200). */
  sessions: ServerStatusSession[]
  /** Configured uplink in bits/s; 0 = not configured. */
  uplinkBits: number
}

export interface ServerStatusSession {
  session: SessionId
  name: string
  transport?: SessionTransport
  inRate: number
  outRate: number
  voiceInRate: number
  voiceOutRate: number
  shareInRate: number
  shareOutRate: number
  /** Camera video, bytes/s. */
  cameraInRate: number
  cameraOutRate: number
  inTotal: number
  outTotal: number
  /** Voice / share audio frames to this session not sent in the last interval. */
  dropped: number
  /** QUIC round trip, µs; 0 = unknown. */
  rttUs: number
  onlineSecs: number
  channel: ChannelId
}

export interface ServerStatusShare {
  shareId: number
  sharer: SessionId
  sharerName: string
  channel: ChannelId
  width: number
  height: number
  framerate: number
  hasAudio: boolean
  temporalLayers: number
  layers: ServerStatusShareLayer[]
  viewers: ServerStatusViewer[]
  keyframeRequests: number
  ageSecs: number
}

export interface ServerStatusShareLayer {
  index: number
  width: number
  height: number
  /** Bits/s. */
  bitrate: number
  transcoded: boolean
  /** Viewers fed this layer now. */
  viewers: number
}

export interface ServerStatusViewer {
  session: SessionId
  name: string
  /** The layer it is fed (-1 before its first keyframe). */
  layer: number
  /** The layer it is switching to (= layer when not switching). */
  target: number
  maxTemporal: number
  /** The relay's bandwidth estimate, bits/s. */
  estimateBits: number
}

export interface ServerStatusRelay {
  frames: number
  forwarded: number
  invalid: number
  overBandwidth: number
  wrongShare: number
  superseded: number
  congested: number
  stepsDown: number
  stepsUp: number
  switches: number
  transcodeStarts: number
  transcodeFrames: number
  transcodeInvalid: number
  audio: number
  audioForwarded: number
  audioDropped: number
  audioSendErrors: number
}

export type ServerProblemSeverity = 'info' | 'warning' | 'error'

export interface ServerProblem {
  /** Stable probe id ("cpu", "disk", "cert-expiry", ...). */
  id: string
  severity: ServerProblemSeverity
  title: string
  detail: string
  advice: string
  /** Ms since epoch. */
  firstSeen: number
  lastSeen: number
  count: number
  /** false: resolved, kept for a while. */
  active: boolean
}

export interface ServerLogLine {
  /** Ms since epoch. */
  time: number
  /** "WARN" or "ERROR". */
  level: string
  message: string
  /** key=value pairs separated by spaces. */
  attrs: string
}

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
  /** Reply to cameraStart. */
  | { kind: 'cameraStarted'; shareId: number }
  /** The server wants a keyframe on your share (or camera: shareId says which) soon. */
  | { kind: 'keyframeRequest'; shareId: number; layer: number }

export type ServerEventKind = ServerEvent['kind']
