// The only bridge between neo.proto (generated code) and the plain app types
// in contracts/. Everything the UI sees passes through here:
//
//   ServerMessage / SyncSnapshot  -> ServerEvent      (serverEvent, syncEvent)
//   ClientCommand                 -> ClientMessage    (toClientMessage)
//   RequestOutcome                -> CommandResult    (commandResult)
//
// Permission masks are uint64 on the wire (bigint here) and numbers in the
// app; every Mumble bit fits in 32 bits. Times become ms since the epoch,
// ban addresses become text.
//
// Pure module: no DOM, no worker globals (compiles in the app and worker
// projects and runs in Node tests).

import type {
  ClientCommand,
  CommandError,
  CommandReplies,
  CommandResult,
  ServerConfigField,
} from '../contracts/commands'
import type {
  AclEntry,
  AclState,
  Ban,
  Channel,
  ChannelDelta,
  Group,
  PingStats,
  RegisteredUser,
  RemoveReason,
  ScreenShareConfig,
  ScreenShareInfo,
  CameraConfig,
  CameraInfo,
  ServerConfig,
  ServerEvent,
  ServerProblemSeverity,
  ServerStatus,
  ServerTraffic,
  SessionTransport,
  TextMessage,
  User,
  UserDelta,
  UserStats,
} from '../contracts/domain'
import type { ClientMsgInit, RequestOutcome, SyncSnapshot } from '../net/session'
import type * as pb from '../net/proto/gen/neo/v1/neo_pb'

// ─── scalars ────────────────────────────────────────────────────────────────

/** uint64 permission mask -> number (the low 32 bits hold every Mumble bit). */
export function permFromWire(v: bigint): number {
  return Number(BigInt.asUintN(32, v))
}

export function permToWire(v: number): bigint {
  return BigInt(v >>> 0)
}

function msFromUnix(s: bigint): number {
  return Number(s) * 1000
}

function unixFromMs(ms: number): bigint {
  return BigInt(Math.floor(ms / 1000))
}

/** 4 or 16 address bytes -> text; IPv4-mapped IPv6 prints as IPv4. */
export function addressToText(b: Uint8Array): string | undefined {
  if (b.length === 4) return Array.from(b).join('.')
  if (b.length !== 16) return undefined
  const mapped = b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff
  if (mapped) return Array.from(b.subarray(12)).join('.')
  const groups: number[] = []
  for (let i = 0; i < 16; i += 2) groups.push((b[i]! << 8) | b[i + 1]!)
  // Compress the longest run of zero groups (RFC 5952).
  let best = -1
  let bestLen = 0
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++
      continue
    }
    let j = i
    while (j < 8 && groups[j] === 0) j++
    if (j - i > bestLen && j - i > 1) {
      best = i
      bestLen = j - i
    }
    i = j
  }
  const hex = groups.map((g) => g.toString(16))
  if (best < 0) return hex.join(':')
  return `${hex.slice(0, best).join(':')}::${hex.slice(best + bestLen).join(':')}`
}

/** Text -> 4 or 16 bytes; empty for anything unparsable. */
export function addressFromText(s: string | undefined): Uint8Array {
  if (!s) return new Uint8Array(0)
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s)
  if (v4) {
    const parts = v4.slice(1).map(Number)
    return parts.every((p) => p <= 255) ? Uint8Array.from(parts) : new Uint8Array(0)
  }
  if (!s.includes(':')) return new Uint8Array(0)
  let head = s
  let tail = ''
  const dbl = s.indexOf('::')
  if (dbl >= 0) {
    head = s.slice(0, dbl)
    tail = s.slice(dbl + 2)
  }
  const parse = (p: string) => (p === '' ? [] : p.split(':'))
  const h = parse(head)
  const t = parse(tail)
  const fill = 8 - h.length - t.length
  if (fill < 0 || (dbl < 0 && fill !== 0)) return new Uint8Array(0)
  const groups = [...h, ...Array<string>(fill).fill('0'), ...t]
  const out = new Uint8Array(16)
  for (let i = 0; i < 8; i++) {
    const g = groups[i]!
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return new Uint8Array(0)
    const n = parseInt(g, 16)
    out[i * 2] = n >> 8
    out[i * 2 + 1] = n & 0xff
  }
  return out
}

const REMOVE_REASONS: RemoveReason[] = [
  'left',
  'kicked',
  'banned',
  'timeout',
  'replaced',
  'shutdown',
  'slow-consumer',
  'protocol-error',
]

export function removeReason(n: number): RemoveReason {
  return REMOVE_REASONS[n] ?? 'left'
}

function bytes(b: Uint8Array | undefined): Uint8Array | undefined {
  return b && b.length > 0 ? new Uint8Array(b) : undefined
}

// ─── server -> app ──────────────────────────────────────────────────────────

export function serverConfig(c: pb.ServerConfig): ServerConfig {
  return {
    serverName: c.serverName,
    maxBandwidth: c.maxBandwidth,
    maxUsers: c.maxUsers,
    textMessageLength: c.textMessageLength,
    maxAttachmentBytes: c.maxAttachmentBytes,
    maxAvatarBytes: c.maxAvatarBytes,
    maxCommentLength: c.maxCommentLength,
    inlineTextThreshold: c.inlineTextThreshold,
    allowRecording: c.allowRecording,
    suggestPositional: c.suggestPositional,
    suggestPushToTalk: c.suggestPushToTalk,
    messageLimit: c.messageLimit,
    messageBurst: c.messageBurst,
    pluginMessageLimit: c.pluginMessageLimit,
    pluginMessageBurst: c.pluginMessageBurst,
    maxVoiceDatagram: c.maxVoiceDatagram,
    channelNestingLimit: c.channelNestingLimit,
    maxListenersPerUser: c.maxListenersPerUser,
    registeredOnly: c.registeredOnly,
    screenShare: screenShareConfig(c.screenShare),
    camera: cameraConfig(c.camera),
    ...(c.maxRegisteredUsers !== undefined ? { maxRegisteredUsers: c.maxRegisteredUsers } : {}),
  }
}

/** ServerConfig.camera; an absent message means cameras are off. */
export function cameraConfig(c: pb.CameraConfig | undefined): CameraConfig {
  return {
    enabled: c?.enabled ?? false,
    maxWidth: c?.maxWidth ?? 0,
    maxHeight: c?.maxHeight ?? 0,
    maxFps: c?.maxFps ?? 0,
    maxBitrate: c?.maxBitrate ?? 0,
    maxFrameBytes: c?.maxFrameBytes ?? 0,
    maxCamerasPerChannel: c?.maxCamerasPerChannel ?? 0,
    transcode: c?.transcode ?? false,
  }
}

/** UserState.camera: share_id 0 means the camera ended. */
export function cameraInfo(s: pb.CameraInfo): CameraInfo | null {
  if (s.shareId === 0) return null
  return {
    shareId: s.shareId,
    codec: s.codec,
    width: s.width,
    height: s.height,
    framerate: s.framerate,
    layers:
      s.layers.length > 0
        ? s.layers.map((l) => ({ width: l.width, height: l.height, bitrate: l.bitrate, transcoded: l.transcoded }))
        : [{ width: s.width, height: s.height, bitrate: 0, transcoded: false }],
    temporalLayers: Math.max(1, Math.min(3, s.temporalLayers)),
  }
}

/** ServerConfig.screen_share; an absent message means sharing is off. */
export function screenShareConfig(c: pb.ScreenShareConfig | undefined): ScreenShareConfig {
  return {
    enabled: c?.enabled ?? false,
    maxWidth: c?.maxWidth ?? 0,
    maxHeight: c?.maxHeight ?? 0,
    maxFps: c?.maxFps ?? 0,
    maxBitrate: c?.maxBitrate ?? 0,
    maxFrameBytes: c?.maxFrameBytes ?? 0,
    maxAudioBitrate: c?.maxAudioBitrate ?? 0,
    maxSharesPerChannel: c?.maxSharesPerChannel ?? 0,
    transcode: c?.transcode ?? false,
  }
}

/** UserState.screen_share: share_id 0 means the share ended. */
export function screenShareInfo(s: pb.ScreenShareInfo): ScreenShareInfo | null {
  if (s.shareId === 0) return null
  return {
    shareId: s.shareId,
    codec: s.codec,
    width: s.width,
    height: s.height,
    framerate: s.framerate,
    hasAudio: s.hasAudio,
    audioChannels: s.audioChannels,
    // An empty list (an older server) is the declared size as one layer.
    layers:
      s.layers.length > 0
        ? s.layers.map((l) => ({ width: l.width, height: l.height, bitrate: l.bitrate, transcoded: l.transcoded }))
        : [{ width: s.width, height: s.height, bitrate: 0, transcoded: false }],
    temporalLayers: Math.max(1, Math.min(3, s.temporalLayers)),
  }
}

/** A ChannelState delta: only the fields present on the wire. */
export function channelDelta(c: pb.ChannelState): ChannelDelta {
  const d: ChannelDelta = { id: c.channelId }
  if (c.parent !== undefined) d.parent = c.parent
  if (c.name !== undefined) d.name = c.name
  if (c.description !== undefined) d.description = c.description
  if (c.descriptionHash !== undefined) d.descriptionHash = new Uint8Array(c.descriptionHash)
  if (c.position !== undefined) d.position = c.position
  if (c.temporary !== undefined) d.temporary = c.temporary
  if (c.maxUsers !== undefined) d.maxUsers = c.maxUsers
  if (c.links.length > 0) d.links = [...c.links]
  if (c.linksAdd.length > 0) d.linksAdd = [...c.linksAdd]
  if (c.linksRemove.length > 0) d.linksRemove = [...c.linksRemove]
  if (c.enterRestricted !== undefined) d.enterRestricted = c.enterRestricted
  if (c.canEnter !== undefined) d.canEnter = c.canEnter
  return d
}

/** A complete Channel from a snapshot ChannelState (missing fields defaulted). */
export function channelFull(c: pb.ChannelState): Channel {
  const ch: Channel = {
    id: c.channelId,
    parent: c.channelId === 0 ? null : (c.parent ?? 0),
    name: c.name ?? '',
    position: c.position ?? 0,
    temporary: c.temporary ?? false,
    maxUsers: c.maxUsers ?? 0,
    links: [...c.links],
    canEnter: c.canEnter ?? true,
    enterRestricted: c.enterRestricted ?? false,
  }
  if (c.description !== undefined && c.description !== '') ch.description = c.description
  const h = bytes(c.descriptionHash)
  if (h) ch.descriptionHash = h
  return ch
}

function listeningVolume(m: { [k: number]: number }): Record<number, number> | undefined {
  const keys = Object.keys(m)
  if (keys.length === 0) return undefined
  const out: Record<number, number> = {}
  for (const k of keys) out[Number(k)] = m[Number(k)]!
  return out
}

/** A UserState delta: only the fields present on the wire. */
export function userDelta(u: pb.UserState): UserDelta {
  const d: UserDelta = { session: u.session }
  if (u.userId !== undefined) d.userId = u.userId
  if (u.name !== undefined) d.name = u.name
  if (u.channelId !== undefined) d.channel = u.channelId
  if (u.mute !== undefined) d.mute = u.mute
  if (u.deaf !== undefined) d.deaf = u.deaf
  if (u.suppress !== undefined) d.suppress = u.suppress
  if (u.selfMute !== undefined) d.selfMute = u.selfMute
  if (u.selfDeaf !== undefined) d.selfDeaf = u.selfDeaf
  if (u.prioritySpeaker !== undefined) d.prioritySpeaker = u.prioritySpeaker
  if (u.recording !== undefined) d.recording = u.recording
  if (u.screenShare !== undefined) d.screenShare = screenShareInfo(u.screenShare)
  if (u.camera !== undefined) d.camera = cameraInfo(u.camera)
  if (u.comment !== undefined) d.comment = u.comment
  if (u.commentHash !== undefined) d.commentHash = new Uint8Array(u.commentHash)
  if (u.avatarHash !== undefined) d.avatarHash = new Uint8Array(u.avatarHash)
  if (u.fingerprint !== undefined) d.fingerprint = u.fingerprint
  // Set on the join (never in a later delta); only true is kept.
  if (u.bridged) d.bridged = true
  if (u.listening.length > 0) d.listening = [...u.listening]
  if (u.listeningAdd.length > 0) d.listeningAdd = [...u.listeningAdd]
  if (u.listeningRemove.length > 0) d.listeningRemove = [...u.listeningRemove]
  const lv = listeningVolume(u.listeningVolume)
  if (lv) d.listeningVolume = lv
  if (u.pluginIdentity !== undefined) d.pluginIdentity = u.pluginIdentity
  return d
}

/** A complete User from a snapshot UserState (missing fields defaulted). */
export function userFull(u: pb.UserState): User {
  const user: User = {
    session: u.session,
    name: u.name ?? '',
    channel: u.channelId ?? 0,
    mute: u.mute ?? false,
    deaf: u.deaf ?? false,
    suppress: u.suppress ?? false,
    selfMute: u.selfMute ?? false,
    selfDeaf: u.selfDeaf ?? false,
    prioritySpeaker: u.prioritySpeaker ?? false,
    recording: u.recording ?? false,
    screenShare: u.screenShare ? screenShareInfo(u.screenShare) : null,
    camera: u.camera ? cameraInfo(u.camera) : null,
    listening: [...u.listening],
  }
  if (u.userId !== undefined) user.userId = u.userId
  if (u.comment !== undefined && u.comment !== '') user.comment = u.comment
  const ch = bytes(u.commentHash)
  if (ch) user.commentHash = ch
  const ah = bytes(u.avatarHash)
  if (ah) user.avatarHash = ah
  if (u.fingerprint !== undefined) user.fingerprint = u.fingerprint
  if (u.bridged) user.bridged = true
  const lv = listeningVolume(u.listeningVolume)
  if (lv) user.listeningVolume = lv
  if (u.pluginIdentity !== undefined && u.pluginIdentity !== '') user.pluginIdentity = u.pluginIdentity
  return user
}

export function textMessage(t: pb.TextMessage): TextMessage {
  return {
    actor: t.actor,
    sessions: [...t.sessions],
    channels: [...t.channelIds],
    trees: [...t.treeIds],
    message: t.message,
    attachments: t.attachments.map((a) => new Uint8Array(a)),
  }
}

export function group(g: pb.Group): Group {
  return {
    name: g.name,
    inherited: g.inherited,
    inherit: g.inherit,
    inheritable: g.inheritable,
    add: [...g.add],
    remove: [...g.remove],
    inheritedMembers: [...g.inheritedMembers],
  }
}

export function aclEntry(a: pb.AclEntry): AclEntry {
  const e: AclEntry = {
    applyHere: a.applyHere,
    applySubs: a.applySubs,
    inherited: a.inherited,
    grant: permFromWire(a.grant),
    deny: permFromWire(a.deny),
  }
  if (a.userId !== undefined) e.userId = a.userId
  if (a.group !== undefined) e.group = a.group
  return e
}

export function aclState(a: pb.AclState): AclState {
  return {
    channel: a.channelId,
    inheritAcls: a.inheritAcls,
    groups: a.groups.map(group),
    acls: a.acls.map(aclEntry),
  }
}

export function ban(b: pb.Ban): Ban {
  const out: Ban = {
    maskBits: b.maskBits,
    name: b.name,
    reason: b.reason,
    start: msFromUnix(b.startUnix),
    durationS: b.durationS,
  }
  const addr = addressToText(b.address)
  if (addr !== undefined) out.address = addr
  if (b.fingerprint !== '') out.fingerprint = b.fingerprint
  if (b.bannedBy !== '') out.bannedBy = b.bannedBy
  return out
}

export function registeredUser(e: pb.UserList_Entry): RegisteredUser {
  const u: RegisteredUser = { userId: e.userId, name: e.name, lastChannel: e.lastChannel, keyCount: e.keyCount }
  if (e.lastSeenUnix !== 0n) u.lastSeen = msFromUnix(e.lastSeenUnix)
  return u
}

function pingStats(p: pb.Ping): PingStats {
  return {
    dgramRecv: p.dgramRecv,
    dgramLost: p.dgramLost,
    dgramLate: p.dgramLate,
    dgramReordered: p.dgramReordered,
    rttMs: p.rttMs,
    rttVarMs: p.rttVarMs,
  }
}

export function userStats(s: pb.UserStats): UserStats {
  const out: UserStats = {
    session: s.session,
    fingerprint: s.fingerprint,
    clientName: s.clientName,
    clientVersion: s.clientVersion,
    os: s.os,
    onlineSecs: s.onlineSecs,
    idleSecs: s.idleSecs,
    bandwidth: s.bandwidth,
    registered: s.registered,
  }
  const addr = addressToText(s.address)
  if (addr !== undefined) out.address = addr
  if (s.fromClient) out.fromClient = pingStats(s.fromClient)
  if (s.fromServer) {
    out.fromServer = { dgramRecv: s.fromServer.dgramRecv, dgramLost: s.fromServer.dgramLost, quicRttUs: s.fromServer.quicRttUs }
  }
  const transport = SESSION_TRANSPORTS[s.transport]
  if (transport) out.transport = transport
  return out
}

/** pb.SessionTransport (1 QUIC, 2 relay, 3 classic; 0 unknown) by number. */
const SESSION_TRANSPORTS: Partial<Record<number, SessionTransport>> = { 1: 'quic', 2: 'relay', 3: 'classic' }

// ─── server status (admin) ─────────────────────────────────────────────────

const u64 = (v: bigint | number): number => Number(v)
const u64s = (v: readonly (bigint | number)[]): number[] => v.map(Number)

/** pb.ServerProblemSeverity by number (0 unspecified reads as info). */
const SEVERITIES: Partial<Record<number, ServerProblemSeverity>> = { 1: 'info', 2: 'warning', 3: 'error' }

function traffic(t: pb.ServerTraffic | undefined, name = ''): ServerTraffic {
  if (!t) return { name, inRate: 0, outRate: 0, inTotal: 0, outTotal: 0, inHistory: [], outHistory: [] }
  return {
    name: t.name || name,
    inRate: u64(t.inRate),
    outRate: u64(t.outRate),
    inTotal: u64(t.inTotal),
    outTotal: u64(t.outTotal),
    inHistory: u64s(t.inHistory),
    outHistory: u64s(t.outHistory),
  }
}

/** One live screen share or camera of ServerStatus. */
function statusShare(sh: pb.ServerStatusShare): ServerStatus['shares'][number] {
  return {
    shareId: sh.shareId,
    sharer: sh.sharer,
    sharerName: sh.sharerName,
    channel: sh.channelId,
    width: sh.width,
    height: sh.height,
    framerate: sh.framerate,
    hasAudio: sh.hasAudio,
    temporalLayers: sh.temporalLayers,
    layers: sh.layers.map((y) => ({ index: y.index, width: y.width, height: y.height, bitrate: y.bitrate, transcoded: y.transcoded, viewers: y.viewers })),
    viewers: sh.viewers.map((v) => ({ session: v.session, name: v.name, layer: v.layer, target: v.target, maxTemporal: v.maxTemporal, estimateBits: u64(v.estimateBits) })),
    keyframeRequests: u64(sh.keyframeRequests),
    ageSecs: sh.ageSecs,
  }
}

/** ServerStatusRelay with numbers. */
function statusRelay(r: pb.ServerStatusRelay | undefined): ServerStatus['relay'] {
  return {
    frames: u64(r?.frames ?? 0n),
    forwarded: u64(r?.forwarded ?? 0n),
    invalid: u64(r?.invalid ?? 0n),
    overBandwidth: u64(r?.overBandwidth ?? 0n),
    wrongShare: u64(r?.wrongShare ?? 0n),
    superseded: u64(r?.superseded ?? 0n),
    congested: u64(r?.congested ?? 0n),
    stepsDown: u64(r?.stepsDown ?? 0n),
    stepsUp: u64(r?.stepsUp ?? 0n),
    switches: u64(r?.switches ?? 0n),
    transcodeStarts: u64(r?.transcodeStarts ?? 0n),
    transcodeFrames: u64(r?.transcodeFrames ?? 0n),
    transcodeInvalid: u64(r?.transcodeInvalid ?? 0n),
    audio: u64(r?.audio ?? 0n),
    audioForwarded: u64(r?.audioForwarded ?? 0n),
    audioDropped: u64(r?.audioDropped ?? 0n),
    audioSendErrors: u64(r?.audioSendErrors ?? 0n),
  }
}

/** ServerStatus (the reply to ServerStatusGet) with numbers for every uint64. */
export function serverStatus(s: pb.ServerStatus): ServerStatus {
  const o = s.overview
  const l = s.load
  const net = s.network
  const r = s.relay
  return {
    now: u64(s.nowMs),
    sampleIntervalMs: s.sampleIntervalMs,
    uptimeSecs: u64(s.uptimeSecs),
    version: s.version,
    commit: s.commit,
    overview: {
      users: o?.users ?? 0,
      maxUsers: o?.maxUsers ?? 0,
      channels: o?.channels ?? 0,
      shares: o?.shares ?? 0,
      shareViewers: o?.shareViewers ?? 0,
      transcoders: o?.transcoders ?? 0,
      maxTranscoders: o?.maxTranscoders ?? 0,
      cameras: o?.cameras ?? 0,
      cameraViewers: o?.cameraViewers ?? 0,
      cameraTranscoders: o?.cameraTranscoders ?? 0,
      maxCameraTranscoders: o?.maxCameraTranscoders ?? 0,
      sessionsQuic: o?.sessionsQuic ?? 0,
      sessionsRelay: o?.sessionsRelay ?? 0,
      sessionsClassic: o?.sessionsClassic ?? 0,
    },
    load: {
      cpuPercent: l ? l.cpuPercent : -1,
      cores: l?.cores ?? 0,
      load1: l ? l.load1 : -1,
      load5: l ? l.load5 : -1,
      load15: l ? l.load15 : -1,
      heapBytes: u64(l?.heapBytes ?? 0n),
      runtimeBytes: u64(l?.runtimeBytes ?? 0n),
      rssBytes: u64(l?.rssBytes ?? 0n),
      systemMemoryBytes: u64(l?.systemMemoryBytes ?? 0n),
      goroutines: l?.goroutines ?? 0,
      gcCycles: u64(l?.gcCycles ?? 0n),
      gcPauseMaxUs: u64(l?.gcPauseMaxUs ?? 0n),
      gcPauseP99Us: u64(l?.gcPauseP99Us ?? 0n),
      actorQueue: l?.actorQueue ?? 0,
      actorQueueCap: l?.actorQueueCap ?? 0,
      diskFreeBytes: u64(l?.diskFreeBytes ?? 0n),
      diskTotalBytes: u64(l?.diskTotalBytes ?? 0n),
      cpuHistory: [...(l?.cpuHistory ?? [])],
      heapHistory: u64s(l?.heapHistory ?? []),
      goroutineHistory: [...(l?.goroutineHistory ?? [])],
    },
    network: {
      total: traffic(net?.total, 'total'),
      kinds: (net?.kinds ?? []).map((t) => traffic(t)),
      carriers: (net?.carriers ?? []).map((t) => traffic(t)),
      sessions: (net?.sessions ?? []).map((x) => {
        const t = SESSION_TRANSPORTS[x.transport]
        return {
          session: x.session,
          name: x.name,
          ...(t ? { transport: t } : {}),
          inRate: u64(x.inRate),
          outRate: u64(x.outRate),
          voiceInRate: u64(x.voiceInRate),
          voiceOutRate: u64(x.voiceOutRate),
          shareInRate: u64(x.shareInRate),
          shareOutRate: u64(x.shareOutRate),
          cameraInRate: u64(x.cameraInRate),
          cameraOutRate: u64(x.cameraOutRate),
          inTotal: u64(x.inTotal),
          outTotal: u64(x.outTotal),
          dropped: x.dropped,
          rttUs: x.rttUs,
          onlineSecs: x.onlineSecs,
          channel: x.channelId,
        }
      }),
      uplinkBits: u64(net?.uplinkBits ?? 0n),
    },
    shares: s.shares.map(statusShare),
    relay: statusRelay(r),
    cameras: s.cameras.map(statusShare),
    cameraRelay: statusRelay(s.cameraRelay),
    problems: s.problems.map((p) => ({
      id: p.id,
      severity: SEVERITIES[p.severity] ?? 'info',
      title: p.title,
      detail: p.detail,
      advice: p.advice,
      firstSeen: u64(p.firstSeenMs),
      lastSeen: u64(p.lastSeenMs),
      count: u64(p.count),
      active: p.active,
    })),
    log: s.log.map((x) => ({ time: u64(x.timeMs), level: x.level, message: x.message, attrs: x.attrs })),
    logWarnings: u64(s.logWarnings),
    logErrors: u64(s.logErrors),
  }
}

/** The 'sync' event for a (re)connect snapshot. */
export function syncEvent(snap: SyncSnapshot): Extract<ServerEvent, { kind: 'sync' }> {
  return {
    kind: 'sync',
    session: snap.sync.session,
    welcomeText: snap.sync.welcomeText,
    rootPermissions: permFromWire(snap.sync.rootPermissions),
    config: serverConfig(snap.config),
    channels: snap.channels.map(channelFull),
    users: snap.users.map(userFull),
    version: Number(snap.stateVersion),
  }
}

/**
 * A ServerMessage after the snapshot as a ServerEvent; null for the
 * engine's own traffic (handshake, Pong, Result, ServerSync).
 */
export function serverEvent(m: pb.ServerMessage): ServerEvent | null {
  const version = Number(m.stateVersion)
  const c = m.msg
  switch (c.case) {
    case 'serverConfig': {
      // Re-sent after ServerConfigSet: the new welcome text when it changed.
      const ev: Extract<ServerEvent, { kind: 'config' }> = { kind: 'config', config: serverConfig(c.value) }
      if (c.value.welcomeText !== undefined) ev.welcomeText = c.value.welcomeText
      if (c.value.actor) ev.actor = c.value.actor
      return ev
    }
    case 'channelState':
      return { kind: 'channelState', channel: channelDelta(c.value), actor: c.value.actor, version }
    case 'channelRemoved':
      return { kind: 'channelRemoved', id: c.value.channelId, actor: c.value.actor, version }
    case 'userState':
      return { kind: 'userState', user: userDelta(c.value), actor: c.value.actor, version }
    case 'userRemoved':
      return {
        kind: 'userRemoved',
        session: c.value.session,
        reason: removeReason(c.value.reason),
        actor: c.value.actor,
        message: c.value.message,
        version,
      }
    case 'text':
      return { kind: 'text', message: textMessage(c.value) }
    case 'permission':
      return { kind: 'permission', channel: c.value.channelId, permissions: permFromWire(c.value.permissions), flush: c.value.flush }
    case 'acl':
      return { kind: 'acl', acl: aclState(c.value) }
    case 'queryUsers':
      return { kind: 'queryUsers', ids: [...c.value.ids], names: [...c.value.names] }
    case 'banList':
      return { kind: 'banList', bans: c.value.bans.map(ban) }
    case 'userList':
      return { kind: 'userList', users: c.value.users.map(registeredUser) }
    case 'userStats':
      return { kind: 'userStats', stats: userStats(c.value) }
    case 'pluginData':
      return {
        kind: 'pluginData',
        data: { sender: c.value.sender, dataId: c.value.dataId, data: new Uint8Array(c.value.data) },
      }
    case 'keyLinkCode':
      return { kind: 'keyLinkCode', code: { code: c.value.code, expiresAt: msFromUnix(c.value.expiresUnix) } }
    case 'keys':
      return { kind: 'keys', fingerprints: [...c.value.fingerprints] }
    case 'screenShareStarted':
      return { kind: 'screenShareStarted', shareId: c.value.shareId }
    case 'cameraStarted':
      return { kind: 'cameraStarted', shareId: c.value.shareId }
    case 'keyframeRequest':
      return { kind: 'keyframeRequest', shareId: c.value.shareId, layer: c.value.layer }
    // A reply only (ServerStatusGet resolves with it); polled while the
    // status window is open, so not an event.
    case 'serverStatus':
      return null
    default:
      return null
  }
}

// ─── app -> server ──────────────────────────────────────────────────────────

function groupToWire(g: Group): NonNullable<MsgValue<'aclSet'>['groups']>[number] {
  return { name: g.name, inherited: g.inherited, inherit: g.inherit, inheritable: g.inheritable, add: [...g.add], remove: [...g.remove] }
}

function aclEntryToWire(a: AclEntry): NonNullable<MsgValue<'aclSet'>['acls']>[number] {
  const e: NonNullable<MsgValue<'aclSet'>['acls']>[number] = {
    applyHere: a.applyHere,
    applySubs: a.applySubs,
    inherited: a.inherited,
    grant: permToWire(a.grant),
    deny: permToWire(a.deny),
  }
  if (a.userId !== undefined) e.userId = a.userId
  if (a.group !== undefined) e.group = a.group
  return e
}

function banToWire(b: Ban): NonNullable<MsgValue<'banListSet'>['bans']>[number] {
  return {
    address: addressFromText(b.address),
    maskBits: b.maskBits,
    fingerprint: b.fingerprint ?? '',
    name: b.name,
    reason: b.reason,
    startUnix: unixFromMs(b.start),
    durationS: b.durationS,
  }
}

type MsgValue<K extends ClientMsgInit['case']> = Extract<ClientMsgInit, { case: K }>['value']

/** Copy the keys of src whose value is not undefined. */
function defined<T extends object>(src: T): T {
  const out = {} as T
  for (const k of Object.keys(src) as (keyof T)[]) if (src[k] !== undefined) out[k] = src[k]
  return out
}

/** ClientMessage.msg (init form) for a command. */
export function toClientMessage(cmd: ClientCommand): ClientMsgInit {
  switch (cmd.type) {
    case 'userState':
      return {
        case: 'userState',
        value: defined({
          session: cmd.session ?? 0,
          channelId: cmd.channel,
          mute: cmd.mute,
          deaf: cmd.deaf,
          suppress: cmd.suppress,
          selfMute: cmd.selfMute,
          selfDeaf: cmd.selfDeaf,
          prioritySpeaker: cmd.prioritySpeaker,
          recording: cmd.recording,
          comment: cmd.comment,
          resetAvatar: cmd.resetAvatar,
          listeningAdd: cmd.listeningAdd ? [...cmd.listeningAdd] : undefined,
          listeningRemove: cmd.listeningRemove ? [...cmd.listeningRemove] : undefined,
          listeningVolume: cmd.listeningVolume ? { ...cmd.listeningVolume } : undefined,
          pluginContext: cmd.pluginContext ? new Uint8Array(cmd.pluginContext) : undefined,
          pluginIdentity: cmd.pluginIdentity,
        }),
      }
    case 'channelCreate':
      return {
        case: 'channelCreate',
        value: {
          parent: cmd.parent,
          name: cmd.name,
          description: cmd.description ?? '',
          position: cmd.position ?? 0,
          temporary: cmd.temporary ?? false,
          maxUsers: cmd.maxUsers ?? 0,
        },
      }
    case 'channelUpdate':
      return {
        case: 'channelUpdate',
        value: defined({
          channelId: cmd.channel,
          parent: cmd.parent,
          name: cmd.name,
          description: cmd.description,
          position: cmd.position,
          maxUsers: cmd.maxUsers,
          linksAdd: cmd.linksAdd ? [...cmd.linksAdd] : undefined,
          linksRemove: cmd.linksRemove ? [...cmd.linksRemove] : undefined,
        }),
      }
    case 'channelRemove':
      return { case: 'channelRemove', value: { channelId: cmd.channel } }
    case 'text':
      return {
        case: 'text',
        value: {
          sessions: [...(cmd.sessions ?? [])],
          channelIds: [...(cmd.channels ?? [])],
          treeIds: [...(cmd.trees ?? [])],
          message: cmd.message,
          attachments: (cmd.attachments ?? []).map((a) => new Uint8Array(a)),
        },
      }
    case 'voiceTarget':
      return {
        case: 'voiceTarget',
        value: {
          id: cmd.id,
          targets: cmd.targets.map((t) =>
            defined({
              sessions: [...(t.sessions ?? [])],
              channelId: t.channel,
              group: t.group ?? '',
              links: t.links ?? false,
              children: t.children ?? false,
            }),
          ),
        },
      }
    case 'tokens':
      return { case: 'tokens', value: { tokens: [...cmd.tokens] } }
    case 'permissionQuery':
      return { case: 'permissionQuery', value: { channelId: cmd.channel } }
    case 'aclGet':
      return { case: 'aclGet', value: { channelId: cmd.channel } }
    case 'aclSet':
      return {
        case: 'aclSet',
        value: {
          channelId: cmd.channel,
          inheritAcls: cmd.inheritAcls,
          groups: cmd.groups.map(groupToWire),
          acls: cmd.acls.map(aclEntryToWire),
        },
      }
    case 'queryUsers':
      return { case: 'queryUsers', value: { ids: [...(cmd.ids ?? [])], names: [...(cmd.names ?? [])] } }
    case 'kick':
      return {
        case: 'kick',
        value: { session: cmd.session, reason: cmd.reason ?? '', ban: cmd.ban ?? false, banDurationS: cmd.banDurationS ?? 0 },
      }
    case 'banListGet':
      return { case: 'banListGet', value: {} }
    case 'banListSet':
      return { case: 'banListSet', value: { bans: cmd.bans.map(banToWire) } }
    case 'register':
      return { case: 'register', value: { session: cmd.session ?? 0 } }
    case 'userListGet':
      return { case: 'userListGet', value: {} }
    case 'userListUpdate':
      return {
        case: 'userListUpdate',
        value: defined({ userId: cmd.userId, name: cmd.name, remove: cmd.remove ?? false }),
      }
    case 'keyLinkCreate':
      return { case: 'keyLinkCreate', value: {} }
    case 'keyList':
      return { case: 'keyList', value: defined({ userId: cmd.userId }) }
    case 'keyRemove':
      return { case: 'keyRemove', value: { fingerprint: cmd.fingerprint } }
    case 'userStatsGet':
      return { case: 'userStatsGet', value: { session: cmd.session ?? 0, statsOnly: cmd.statsOnly ?? false } }
    case 'pluginData':
      return {
        case: 'pluginData',
        value: { receivers: [...cmd.receivers], dataId: cmd.dataId, data: new Uint8Array(cmd.data) },
      }
    case 'screenShareStart':
      return {
        case: 'screenShareStart',
        value: {
          codec: cmd.codec,
          codedWidth: cmd.width,
          codedHeight: cmd.height,
          framerate: cmd.framerate,
          hasAudio: cmd.hasAudio,
          audioChannels: cmd.audioChannels,
          layers: (cmd.layers ?? []).map((l) => ({ width: l.width, height: l.height, bitrate: l.bitrate, transcoded: false })),
          temporalLayers: cmd.temporalLayers ?? 0,
        },
      }
    case 'screenShareUpdate':
      return { case: 'screenShareUpdate', value: { hasAudio: cmd.hasAudio } }
    case 'screenShareStop':
      return { case: 'screenShareStop', value: {} }
    case 'screenShareWatch':
      return { case: 'screenShareWatch', value: { session: cmd.session, watch: cmd.watch } }
    case 'cameraStart':
      return {
        case: 'cameraStart',
        value: {
          codec: cmd.codec,
          codedWidth: cmd.width,
          codedHeight: cmd.height,
          framerate: cmd.framerate,
          layers: (cmd.layers ?? []).map((l) => ({ width: l.width, height: l.height, bitrate: l.bitrate, transcoded: false })),
          temporalLayers: cmd.temporalLayers ?? 0,
        },
      }
    case 'cameraStop':
      return { case: 'cameraStop', value: {} }
    case 'cameraWatch':
      return {
        case: 'cameraWatch',
        value: {
          subscriptions: cmd.subscriptions.map((x) => ({
            session: x.session,
            watch: x.watch,
            ...(x.watch && x.cap ? { cap: { maxShortSide: x.cap.maxShortSide, maxFps: x.cap.maxFps, maxBitrate: x.cap.maxBitrate } } : {}),
          })),
        },
      }
    case 'serverConfigSet':
      return {
        case: 'serverConfigSet',
        value: {
          ...defined(cmd.changes),
          resetFields: [...new Set(cmd.reset ?? [])].map((f) => SERVER_CONFIG_FIELDS[f]),
        },
      }
    case 'serverStatusGet':
      return { case: 'serverStatusGet', value: {} }
  }
}

/** ServerConfigSet's field names (what resetFields lists), by ServerConfigChanges key. */
export const SERVER_CONFIG_FIELDS: Readonly<Record<ServerConfigField, string>> = {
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

// ─── replies ────────────────────────────────────────────────────────────────

function unexpected(cmd: ClientCommand, reply: pb.ServerMessage): CommandError {
  return { code: 'internal', message: `Unexpected reply ${reply.msg.case ?? 'none'} to ${cmd.type}.` }
}

/** The typed value of a successful reply, or an error if the reply has the wrong shape. */
function replyValue<C extends ClientCommand>(
  cmd: C,
  reply: pb.ServerMessage,
): { ok: true; value: CommandReplies[C['type']] } | { ok: false; error: CommandError } {
  const c = reply.msg
  const ok = (value: unknown) => ({ ok: true as const, value: value as CommandReplies[C['type']] })
  switch (cmd.type) {
    case 'permissionQuery':
      if (c.case === 'permission') return ok({ channel: c.value.channelId, permissions: permFromWire(c.value.permissions) })
      break
    case 'aclGet':
      if (c.case === 'acl') return ok(aclState(c.value))
      break
    case 'queryUsers':
      if (c.case === 'queryUsers') return ok({ ids: [...c.value.ids], names: [...c.value.names] })
      break
    case 'banListGet':
      if (c.case === 'banList') return ok(c.value.bans.map(ban))
      break
    case 'userListGet':
      if (c.case === 'userList') return ok(c.value.users.map(registeredUser))
      break
    case 'keyLinkCreate':
      if (c.case === 'keyLinkCode') return ok({ code: c.value.code, expiresAt: msFromUnix(c.value.expiresUnix) })
      break
    case 'keyList':
      if (c.case === 'keys') return ok([...c.value.fingerprints])
      break
    case 'userStatsGet':
      if (c.case === 'userStats') return ok(userStats(c.value))
      break
    case 'serverStatusGet':
      if (c.case === 'serverStatus') return ok(serverStatus(c.value))
      break
    case 'screenShareStart':
      if (c.case === 'screenShareStarted') return ok({ shareId: c.value.shareId })
      break
    case 'cameraStart':
      if (c.case === 'cameraStarted') return ok({ shareId: c.value.shareId })
      break
    case 'channelCreate':
      if (c.case === 'result') return ok({ channel: c.value.channelId })
      break
    case 'register':
      if (c.case === 'result') return ok({ session: c.value.session })
      break
    default:
      if (c.case === 'result') return ok(undefined)
      break
  }
  return { ok: false, error: unexpected(cmd, reply) }
}

/** CommandResult for a request's outcome. */
export function commandResult<C extends ClientCommand>(cmd: C, o: RequestOutcome): CommandResult<C> {
  if (!o.ok) return { ok: false, error: o.error }
  return replyValue(cmd, o.reply)
}
