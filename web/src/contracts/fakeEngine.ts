// Keep the script deterministic and keep FakeEngine implementing Engine
// exactly.
//
// A scripted, in-memory Engine so the UI can be built and tested without a
// server: connect() walks the connection phases, emits a snapshot (a small
// channel tree with a few users), then ambient deltas (people talking, one
// joining and leaving, a chat line). Commands are applied to the fake state
// and answered like the server would, including the typed replies of the
// admin requests. Nothing here touches the network, WebCodecs or audio.
//
// Screen sharing is simulated end to end: Alice shares her screen with audio
// in the snapshot and Carol (in Gaming) without, Bob starts and stops a share
// in the ambient script, startShare walks the localShare phases and announces
// your share like the server would (setShareMode starts it again at the
// mode's frame rate, as the real engine does), and a watched share's canvas gets a
// moving test pattern drawn from the main thread, plus shareStats once a
// second. setShareVolume is only recorded (shareState() reads it back).
//
// Cameras too: Alice (Lobby, also sharing her screen) and Carol (Gaming)
// have their camera on in the snapshot; startCamera walks the localCamera
// phases and announces your camera (cameraPreview is a canvas stream of a
// test picture, where there is a document), setCameraWatch applies the
// wanted set like the server (cameraState() reads the caps back), and every
// watched camera's canvas gets a moving picture.
//
// Attachments are kept (fetchBlob gives them back, so a sent image shows in
// the log) and the text messages you send are recorded: chatState() reads
// both back.
//
// Frank, in Gaming, is a classic Mumble client (User.bridged), so the
// Classic badge and the not-end-to-end-encrypted warning can be seen there.
//
// serverStatusGet (admin) answers with synthetic, slowly varying numbers
// (fakeServerStatus.ts): each call is the next once-a-second sample.
//
// Use: new FakeEngine() in the app (?fake=1), or new FakeEngine({ script:
// false, setTimeout: fake, ... }) in tests.

import type {
  ClientCommand,
  CommandReplies,
  CommandResult,
  ResultCode,
  CameraViewCap,
  ScreenShareUpdateCommand,
  ScreenShareWatchCommand,
  ServerConfigChanges,
  ServerConfigSetCommand,
} from './commands'
import {
  Perm,
  PERM_ALL,
  PERM_DEFAULT,
  ROOT_CHANNEL,
  type AclEntry,
  type AclState,
  type CameraInfo,
  type Ban,
  type Channel,
  type ChannelDelta,
  type ChannelId,
  type RegisteredUser,
  type ScreenShareInfo,
  type ServerConfig,
  type ServerEvent,
  type SessionId,
  type User,
  type UserDelta,
  type Vec3,
  type VoiceContext,
} from './domain'
import { fakeServerStatus } from './fakeServerStatus'
import type {
  BlobKind,
  BlobProgress,
  BlobTransferOptions,
  CaptureConfig,
  ConnectionStatus,
  ConnectOptions,
  Engine,
  EngineEvents,
  EngineStats,
  GateConfig,
  IdentityInfo,
  LocalUserSettings,
  PositionUpdate,
  DeviceSettings,
  PlayoutSettings,
  TransmitState,
  TransportPath,
  LocalShareState,
  MicProblem,
  MicStatus,
  ShareCanvas,
  ShareMode,
  ShareStartOptions,
  ShareStats,
  ShareSupport,
  ShareVolume,
  CameraPreviewStream,
  CameraQuality,
  CameraStartOptions,
  CameraSupport,
  CameraWatchEntry,
  LocalCameraState,
} from './engine'
import type { ClientError } from './errors'

export interface FakeEngineOptions {
  /** Delay between connection phases, ms (default 120). */
  phaseDelayMs?: number
  /** Run the ambient script after sync (default true). */
  script?: boolean
  /** Fail every connect with this error instead of syncing. */
  failWith?: ClientError
  /** Reject names already used by fake users with name-taken (default true). */
  enforceUniqueNames?: boolean
  /** Injectable scheduler and clock (tests). */
  setTimeout?: (f: () => void, ms: number) => unknown
  clearTimeout?: (handle: unknown) => void
  now?: () => number
}

export const FAKE_SELF_SESSION: SessionId = 1
export const FAKE_WELCOME = '**Welcome** to the fake server. Nothing here is real.'
export const FAKE_FINGERPRINT = 'f'.repeat(16) + '0123456789abcdef'.repeat(3)
/** When the fake identity was "created" (shown as Encryption details > Key created). */
export const FAKE_KEY_CREATED = Date.UTC(2026, 9, 24, 12)

export const FAKE_CONFIG: ServerConfig = {
  serverName: 'Fake Neo',
  maxBandwidth: 72000,
  maxUsers: 100,
  textMessageLength: 5000,
  maxAttachmentBytes: 4 << 20,
  maxAvatarBytes: 128 << 10,
  maxCommentLength: 5000,
  inlineTextThreshold: 128,
  allowRecording: false,
  suggestPositional: false,
  suggestPushToTalk: false,
  messageLimit: 1,
  messageBurst: 5,
  pluginMessageLimit: 4,
  pluginMessageBurst: 15,
  maxVoiceDatagram: 1000,
  channelNestingLimit: 10,
  maxListenersPerUser: 0,
  registeredOnly: false,
  screenShare: {
    enabled: true,
    maxWidth: 1920,
    maxHeight: 1080,
    maxFps: 30,
    maxBitrate: 4_000_000,
    maxFrameBytes: 1 << 20,
    maxAudioBitrate: 128_000,
    maxSharesPerChannel: 2,
    transcode: false,
  },
  camera: {
    enabled: true,
    maxWidth: 1280,
    maxHeight: 720,
    maxFps: 30,
    maxBitrate: 2_000_000,
    maxFrameBytes: 256 << 10,
    maxCamerasPerChannel: 16,
    transcode: false,
  },
  maxRegisteredUsers: 1000,
}

function channel(id: ChannelId, parent: ChannelId | null, name: string, extra: Partial<Channel> = {}): Channel {
  return {
    id,
    parent,
    name,
    position: 0,
    temporary: false,
    maxUsers: 0,
    links: [],
    canEnter: true,
    enterRestricted: false,
    ...extra,
  }
}

function user(session: SessionId, name: string, ch: ChannelId, extra: Partial<User> = {}): User {
  return {
    session,
    name,
    channel: ch,
    mute: false,
    deaf: false,
    suppress: false,
    selfMute: false,
    selfDeaf: false,
    prioritySpeaker: false,
    recording: false,
    screenShare: null,
    camera: null,
    listening: [],
    fingerprint: session.toString(16).padStart(64, 'a'),
    ...extra,
  }
}

/** The scripted world, parents before children. */
export function fakeChannels(): Channel[] {
  return [
    channel(ROOT_CHANNEL, null, 'Root', { description: 'Welcome to the fake server.' }),
    channel(1, ROOT_CHANNEL, 'Lobby', { position: 0, description: 'Say hi.' }),
    channel(2, ROOT_CHANNEL, 'Gaming', { position: 1, links: [4] }),
    channel(3, 2, 'AFK', { position: 0, enterRestricted: true }),
    channel(4, ROOT_CHANNEL, 'Music', { position: 2, links: [2], maxUsers: 5 }),
    channel(5, ROOT_CHANNEL, 'Admins', { position: 3, enterRestricted: true, canEnter: false }),
  ]
}

/** A share as the server announces it (ScreenShareInfo). */
export function fakeShare(shareId: number, audio: boolean, width = 1280, height = 720): ScreenShareInfo {
  // Larger than 1280x720: a second layer fitted into it, as the web client sends.
  const k = Math.min(1, 1280 / width, 720 / height)
  const layers =
    k < 1
      ? [
          { width, height, bitrate: 3_000_000, transcoded: false },
          { width: Math.floor((width * k) / 2) * 2, height: Math.floor((height * k) / 2) * 2, bitrate: 1_000_000, transcoded: false },
        ]
      : [{ width, height, bitrate: 4_000_000, transcoded: false }]
  return { shareId, codec: 'vp09.00.10.08', width, height, framerate: 30, hasAudio: audio, audioChannels: audio ? 2 : 0, layers, temporalLayers: 3 }
}

/** A camera as the server announces it (CameraInfo): 720p30 and 360p, L1T3, as the web client sends. */
export function fakeCamera(shareId: number, width = 1280, height = 720): CameraInfo {
  const small = { width: Math.floor(width / 4) * 2, height: Math.floor(height / 4) * 2 }
  return {
    shareId,
    codec: 'vp09.00.10.08',
    width,
    height,
    framerate: 30,
    layers: [
      { width, height, bitrate: 1_500_000, transcoded: false },
      { ...small, bitrate: 500_000, transcoded: false },
    ],
    temporalLayers: 3,
  }
}

export function fakeUsers(selfName: string): User[] {
  return [
    user(FAKE_SELF_SESSION, selfName, 1, { fingerprint: FAKE_FINGERPRINT }),
    user(2, 'Alice', 1, { userId: 1, comment: 'Usually around in the evening.', screenShare: fakeShare(101, true), camera: fakeCamera(111) }),
    user(3, 'Bob', 1, { selfMute: true }),
    user(4, 'Carol', 2, { userId: 2, prioritySpeaker: true, screenShare: fakeShare(102, false, 1920, 1080), camera: fakeCamera(112, 640, 480) }),
    user(5, 'Dave', 3, { selfDeaf: true, selfMute: true }),
    // A classic Mumble client behind the server's bridge: Gaming (and Music,
    // linked to it) are not end-to-end encrypted while he is there.
    user(6, 'Frank', 2, { bridged: true }),
  ]
}

type Listeners = { [K in keyof EngineEvents]: Set<(e: EngineEvents[K]) => void> }

/**
 * SHA-256 where WebCrypto exists; otherwise (an insecure origin such as a dev
 * server opened by LAN address, where crypto.subtle is undefined) a
 * deterministic 32-byte FNV-1a stand-in. Only the fake needs this.
 */
async function fakeHash(bytes: Uint8Array): Promise<Uint8Array> {
  if (globalThis.crypto?.subtle) return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice()))
  const out = new Uint8Array(32)
  for (let lane = 0; lane < 8; lane++) {
    let h = (0x811c9dc5 ^ lane) >>> 0
    for (const b of bytes) h = Math.imul(h ^ b, 0x01000193) >>> 0
    out.set([h >>> 24, (h >>> 16) & 255, (h >>> 8) & 255, h & 255], lane * 4)
  }
  return out
}

function hexOf(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

function ok<C extends ClientCommand>(value: CommandReplies[C['type']]): CommandResult<C> {
  return { ok: true, value }
}

/** The image type the bytes start with, as Go's http.DetectContentType names it ('' for others). */
function sniffMime(b: Uint8Array): string {
  const at = (i: number, s: string) => [...s].every((ch, k) => b[i + k] === ch.charCodeAt(0))
  if (at(0, '\x89PNG\r\n\x1a\n')) return 'image/png'
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (at(0, 'RIFF') && at(8, 'WEBPVP')) return 'image/webp'
  if (at(0, 'GIF8')) return 'image/gif'
  return ''
}

function fail<C extends ClientCommand>(code: ResultCode, message: string): CommandResult<C> {
  return { ok: false, error: { code, message } }
}

/** The ranges the server enforces on ServerConfigSet (neo.proto), by protocol field name. */
const FAKE_SETTING_RANGES: Partial<Record<keyof ServerConfigChanges, [field: string, lo: number, hi: number]>> = {
  maxUsers: ['max_users', 1, 100_000],
  maxBandwidth: ['max_bandwidth', 8000, 1_000_000],
  textMessageLength: ['text_message_length', 1, 200_000],
  maxAttachmentBytes: ['max_attachment_bytes', 0, 256 << 20],
  maxAvatarBytes: ['max_avatar_bytes', 0, 16 << 20],
  messageLimit: ['message_limit', 0, 1000],
  messageBurst: ['message_burst', 1, 10_000],
  channelNestingLimit: ['channel_nesting_limit', 1, 1000],
  maxRegisteredUsers: ['max_registered_users', 0, 1_000_000],
}

export class FakeEngine implements Engine {
  private readonly opts: Required<Omit<FakeEngineOptions, 'failWith'>> & { failWith?: ClientError }
  private readonly listeners: Listeners = {
    status: new Set(),
    event: new Set(),
    talking: new Set(),
    positions: new Set(),
    needSpeaker: new Set(),
    releaseSpeaker: new Set(),
    level: new Set(),
    stats: new Set(),
    restoreFailed: new Set(),
    localShare: new Set(),
    shareStats: new Set(),
    localCamera: new Set(),
    cameraStats: new Set(),
    autoGain: new Set(),
    denoiser: new Set(),
    mic: new Set(),
  }
  private current: ConnectionStatus = { phase: 'idle' }
  private timers = new Set<unknown>()
  private version = 0
  private channels = new Map<ChannelId, Channel>()
  private users = new Map<SessionId, User>()
  private nextChannel = 100
  private attachmentBlobs = new Map<string, Blob>()
  /** Avatars uploaded (fetchBlob serves them back), in order: the Playwright checks read them. */
  private avatarBlobs = new Map<string, Blob>()
  private avatarPuts: string[] = []
  private sentTexts: { message: string; attachments: number }[] = []
  private nextSession = 10
  private nextUserId = 10
  private talking = new Set<SessionId>()
  private registered: RegisteredUser[] = []
  private bans: Ban[] = []
  private acls = new Map<ChannelId, AclState>()
  private keys = [FAKE_FINGERPRINT]
  private tokens: string[] = []
  /** The fake server's settings: FAKE_CONFIG / FAKE_WELCOME until serverConfigSet changes them. */
  private config: ServerConfig = { ...FAKE_CONFIG, screenShare: { ...FAKE_CONFIG.screenShare }, camera: { ...FAKE_CONFIG.camera } }
  private welcome = FAKE_WELCOME
  /** The path stats report: the connect option's transport (the fake has no network). */
  private path: TransportPath = 'quic'
  private gate: GateConfig = { mode: 'vad', thresholdDb: -45, releaseMs: 300, preRollFrames: 2 }
  private capture: CaptureConfig = { auto: false, gainDb: 0, denoise: 'off', device: '' }
  private autoGainDb = 0
  private transmit: TransmitState = {}
  private local = new Map<SessionId, LocalUserSettings>()
  private scriptStep = 0
  private framesEncoded = 0
  private disposed = false
  private pendingRetry: (() => void) | null = null
  // Screen sharing.
  private support: ShareSupport = { encode: true, decode: true }
  private localShare: LocalShareState = { phase: 'idle' }
  private shareAudioCaptured = false
  private shareMode: ShareMode = 'fast'
  private nextShareId = 1
  private failShareWith: string | null = null
  /** Your share was live when the connection dropped: restart it after the sync. */
  private resumeShare = false
  private watching = new Set<SessionId>()
  private canvases = new Map<SessionId, OffscreenCanvas>()
  private shareVolume = new Map<SessionId, ShareVolume>()
  private shareFrames = 0
  private shareLoop = false
  // Cameras.
  private camSupport: CameraSupport = { encode: true, decode: true }
  private localCam: LocalCameraState = { phase: 'idle' }
  private camQuality: CameraQuality = 'auto'
  private camDevice = ''
  private failCameraWith: string | null = null
  private resumeCamera = false
  private camPreview: { stream: CameraPreviewStream; stop: () => void } | null = null
  /** Cameras subscribed (the fake server's view), with their caps. */
  private camWatching = new Map<SessionId, CameraViewCap>()
  private camWanted: CameraWatchEntry[] = []
  private camCanvases = new Map<SessionId, OffscreenCanvas>()
  private camWatchRequests = 0
  // The microphone (simulated): opens on connect unless failMic set a failure.
  private mic: MicStatus = { state: 'off' }
  private micFailure: MicProblem | null = null
  private micPermission: MicStatus['permission'] | undefined
  // Attachment transfers: bytes per second (0: at once), and a refusal for the next upload.
  private blobRate = 0
  /** serverStatusGet calls so far: each one is the next once-a-second sample. */
  private statusSample = 60
  private failPutWith: string | null = null

  constructor(options: FakeEngineOptions = {}) {
    this.opts = {
      phaseDelayMs: options.phaseDelayMs ?? 120,
      script: options.script ?? true,
      enforceUniqueNames: options.enforceUniqueNames ?? true,
      setTimeout: options.setTimeout ?? ((f, ms) => globalThis.setTimeout(f, ms)),
      clearTimeout: options.clearTimeout ?? ((h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>)),
      now: options.now ?? (() => Date.now()),
      ...(options.failWith ? { failWith: options.failWith } : {}),
    }
  }

  // ─── Engine: connection ─────────────────────────────────────────────────

  connect(o: ConnectOptions): void {
    if (this.disposed) return
    if (this.current.phase !== 'idle' && this.current.phase !== 'reconnecting') return
    const name = o.name.trim()
    if (this.current.phase === 'idle') this.tokens = [...(o.tokens ?? [])]
    this.path = o.transport ?? 'quic'
    const phases = ['fetching-info', 'connecting', 'authenticating', 'syncing'] as const
    phases.forEach((phase, i) => this.later(i * this.opts.phaseDelayMs, () => this.setStatus({ phase, attempt: 1 })))
    this.later(phases.length * this.opts.phaseDelayMs, () => {
      const error = this.opts.failWith ?? this.validateJoin(name)
      if (error) {
        this.setStatus({ phase: 'idle', error })
        return
      }
      this.sync(name, o.lastChannel)
    })
  }

  disconnect(): void {
    this.clearTimers()
    this.talking.clear()
    this.dropShares(false)
    this.setStatus({ phase: 'idle' })
    if (this.mic.state !== 'off') this.setMic({ state: 'off' })
  }

  // ─── Engine: microphone (simulated) ─────────────────────────────────────

  micStatus(): MicStatus {
    return this.mic
  }

  retryMic(): void {
    if (this.current.phase === 'connected') this.openMic()
  }

  private openMic(): void {
    const problem = this.micFailure
    this.setMic({ state: 'opening', ...(this.mic.problem ? { problem: this.mic.problem } : {}) })
    this.later(30, () => this.setMic(problem ? { state: 'failed', problem, message: `simulated ${problem}` } : { state: 'open' }))
  }

  private setMic(m: MicStatus): void {
    this.mic = { ...m, ...(this.micPermission ? { permission: this.micPermission } : {}) }
    this.emit('mic', this.mic)
  }

  /** From now on the microphone fails this way (null: it opens); applied at once while connected unless `apply` is false (then on the next retryMic). */
  failMic(problem: MicProblem | null, permission?: MicStatus['permission'], apply = true): void {
    this.micFailure = problem
    this.micPermission = permission ?? (problem === 'denied' ? 'denied' : problem === null ? 'granted' : this.micPermission)
    if (apply && this.current.phase === 'connected') this.openMic()
  }

  /** The site's microphone permission changes (as navigator.permissions reports it): granted opens a failed mic, as the real engine does. */
  setMicPermission(permission: NonNullable<MicStatus['permission']>): void {
    this.micPermission = permission
    if (permission === 'granted') this.micFailure = null
    if (this.mic.state === 'failed' && permission === 'granted' && this.current.phase === 'connected') this.openMic()
    else this.setMic(this.mic)
  }


  retryNow(): void {
    // The fake only drops a connection through simulateReconnect().
    this.pendingRetry?.()
  }

  status(): ConnectionStatus {
    return this.current
  }

  dispose(): void {
    this.disconnect()
    this.disposed = true
    for (const set of Object.values(this.listeners)) set.clear()
  }

  // ─── Engine: requests ───────────────────────────────────────────────────

  async send<C extends ClientCommand>(cmd: C): Promise<CommandResult<C>> {
    if (this.current.phase !== 'connected') return fail<C>('disconnected', 'not connected')
    return this.apply(cmd) as CommandResult<C>
  }

  private apply(cmd: ClientCommand): CommandResult {
    const self = FAKE_SELF_SESSION
    switch (cmd.type) {
      case 'userState': {
        const target = cmd.session || self
        const u = this.users.get(target)
        if (!u) return fail('not-found', 'no such session')
        if (cmd.channel !== undefined && !this.channels.has(cmd.channel)) return fail('not-found', 'no such channel')
        if (cmd.channel !== undefined && !this.channels.get(cmd.channel)!.canEnter) {
          return { ok: false, error: { code: 'permission-denied', message: 'permission denied: Enter', permission: 0x4, channel: cmd.channel } }
        }
        const delta: UserDelta = { session: target }
        if (cmd.channel !== undefined) delta.channel = cmd.channel
        for (const k of ['mute', 'deaf', 'suppress', 'selfMute', 'selfDeaf', 'prioritySpeaker', 'recording'] as const) {
          if (cmd[k] !== undefined) delta[k] = cmd[k]
        }
        if (cmd.comment !== undefined) delta.comment = cmd.comment
        if (cmd.resetAvatar) delta.avatarHash = new Uint8Array()
        if (cmd.listeningAdd?.length) delta.listeningAdd = cmd.listeningAdd
        if (cmd.listeningRemove?.length) delta.listeningRemove = cmd.listeningRemove
        if (cmd.pluginIdentity !== undefined) delta.pluginIdentity = cmd.pluginIdentity
        this.userDelta(delta, self)
        return ok<typeof cmd>(undefined)
      }
      case 'channelCreate': {
        const parent = this.channels.get(cmd.parent)
        if (!parent) return fail('not-found', 'no such parent')
        if (!/^[ \-=\w#[\]{}()@|]+$/.test(cmd.name)) return fail('invalid-channel-name', 'invalid channel name')
        const id = this.nextChannel++
        const ch = channel(id, cmd.parent, cmd.name, {
          ...(cmd.description ? { description: cmd.description } : {}),
          position: cmd.position ?? 0,
          temporary: cmd.temporary ?? false,
          maxUsers: cmd.maxUsers ?? 0,
        })
        this.channels.set(id, ch)
        this.emitEvent({ kind: 'channelState', channel: { ...ch }, actor: self, version: ++this.version })
        if (ch.temporary) this.userDelta({ session: self, channel: id }, self)
        return ok<typeof cmd>({ channel: id })
      }
      case 'channelUpdate': {
        const ch = this.channels.get(cmd.channel)
        if (!ch) return fail('not-found', 'no such channel')
        if (cmd.parent !== undefined && (cmd.parent === cmd.channel || this.isDescendant(cmd.parent, cmd.channel))) {
          return fail('invalid-argument', 'a channel cannot move into itself')
        }
        const delta: ChannelDelta = { id: cmd.channel }
        if (cmd.parent !== undefined) delta.parent = ch.parent = cmd.parent
        if (cmd.name !== undefined) delta.name = ch.name = cmd.name
        if (cmd.description !== undefined) delta.description = ch.description = cmd.description
        if (cmd.position !== undefined) delta.position = ch.position = cmd.position
        if (cmd.maxUsers !== undefined) delta.maxUsers = ch.maxUsers = cmd.maxUsers
        for (const other of cmd.linksAdd ?? []) this.link(ch.id, other, true)
        for (const other of cmd.linksRemove ?? []) this.link(ch.id, other, false)
        if (cmd.linksAdd?.length) delta.linksAdd = cmd.linksAdd
        if (cmd.linksRemove?.length) delta.linksRemove = cmd.linksRemove
        this.emitEvent({ kind: 'channelState', channel: delta, actor: self, version: ++this.version })
        return ok<typeof cmd>(undefined)
      }
      case 'channelRemove': {
        const ch = this.channels.get(cmd.channel)
        if (!ch || ch.parent === null) return fail(ch ? 'permission-denied' : 'not-found', 'cannot remove that channel')
        this.removeChannel(ch.id, ch.parent, self)
        return ok<typeof cmd>(undefined)
      }
      case 'text':
        if (cmd.message.length > this.config.textMessageLength) return fail('text-too-long', 'message too long')
        if (cmd.attachments?.some((h) => !this.attachmentBlobs.has(hexOf(h)))) return fail('not-found', 'no such attachment')
        this.sentTexts.push({ message: cmd.message, attachments: cmd.attachments?.length ?? 0 })
        return ok<typeof cmd>(undefined)
      case 'voiceTarget':
        if (cmd.id < 1 || cmd.id > 30) return fail('invalid-argument', 'voice target id must be 1..30')
        return ok<typeof cmd>(undefined)
      case 'tokens':
        this.tokens = [...cmd.tokens]
        this.emitEvent({ kind: 'permission', channel: ROOT_CHANNEL, permissions: this.permsFor(ROOT_CHANNEL), flush: true })
        return ok<typeof cmd>(undefined)
      case 'permissionQuery':
        if (!this.channels.has(cmd.channel)) return fail('not-found', 'no such channel')
        return ok<typeof cmd>({ channel: cmd.channel, permissions: this.permsFor(cmd.channel) })
      case 'aclGet': {
        if (!this.channels.has(cmd.channel)) return fail('not-found', 'no such channel')
        const acl = this.acls.get(cmd.channel) ?? this.defaultAcl(cmd.channel)
        this.emitEvent({ kind: 'acl', acl })
        return ok<typeof cmd>(acl)
      }
      case 'aclSet':
        if (!this.channels.has(cmd.channel)) return fail('not-found', 'no such channel')
        this.acls.set(cmd.channel, { channel: cmd.channel, inheritAcls: cmd.inheritAcls, groups: cmd.groups, acls: cmd.acls })
        this.emitEvent({ kind: 'permission', channel: cmd.channel, permissions: this.permsFor(cmd.channel), flush: true })
        return ok<typeof cmd>(undefined)
      case 'queryUsers': {
        const hits = this.registered.filter((r) => cmd.ids?.includes(r.userId) || cmd.names?.includes(r.name))
        const value = { ids: hits.map((r) => r.userId), names: hits.map((r) => r.name) }
        this.emitEvent({ kind: 'queryUsers', ...value })
        return ok<typeof cmd>(value)
      }
      case 'kick': {
        const u = this.users.get(cmd.session)
        if (!u) return fail('not-found', 'no such session')
        if (cmd.session === self) return fail('invalid-argument', 'you cannot kick yourself')
        if (cmd.ban) {
          this.bans.push({ ...(u.fingerprint ? { fingerprint: u.fingerprint } : {}), maskBits: 0, name: u.name, reason: cmd.reason ?? '', start: this.opts.now(), durationS: cmd.banDurationS ?? 0, bannedBy: this.users.get(self)?.name ?? '' })
        }
        this.removeUser(cmd.session, cmd.ban ? 'banned' : 'kicked', self, cmd.reason ?? '')
        return ok<typeof cmd>(undefined)
      }
      case 'banListGet':
        this.emitEvent({ kind: 'banList', bans: [...this.bans] })
        return ok<typeof cmd>([...this.bans])
      case 'banListSet': {
        // As the server: a ban already on the list keeps its author, a new one is yours.
        const me = this.users.get(self)?.name ?? ''
        this.bans = cmd.bans.map(({ bannedBy: _, ...b }) => {
          const old = this.bans.find((o) => o.address === b.address && o.fingerprint === b.fingerprint && o.start === b.start)
          const by = old ? old.bannedBy : me
          return by ? { ...b, bannedBy: by } : b
        })
        return ok<typeof cmd>(undefined)
      }
      case 'register': {
        const target = cmd.session || self
        const u = this.users.get(target)
        if (!u) return fail('not-found', 'no such session')
        if (u.userId !== undefined) return fail('conflict', 'already registered')
        const cap = this.config.maxRegisteredUsers ?? 0
        if (cap > 0 && this.registered.length >= cap) return fail('registration-limit', `the server already has its limit of ${cap} registered users`)
        const userId = this.nextUserId++
        this.registered.push({ userId, name: u.name, lastChannel: u.channel, keyCount: 1 })
        this.userDelta({ session: target, userId }, self)
        return ok<typeof cmd>({ session: target })
      }
      case 'userListGet':
        this.emitEvent({ kind: 'userList', users: [...this.registered] })
        return ok<typeof cmd>([...this.registered])
      case 'userListUpdate': {
        const i = this.registered.findIndex((r) => r.userId === cmd.userId)
        if (i < 0) return fail('not-found', 'no such user')
        if (cmd.remove) this.registered.splice(i, 1)
        else if (cmd.name !== undefined) this.registered[i] = { ...this.registered[i]!, name: cmd.name }
        return ok<typeof cmd>(undefined)
      }
      case 'keyLinkCreate': {
        if (this.users.get(self)?.userId === undefined) return fail('not-registered', 'register first')
        const code = { code: 'FAKE-1234-5678', expiresAt: this.opts.now() + 10 * 60_000 }
        this.emitEvent({ kind: 'keyLinkCode', code })
        return ok<typeof cmd>(code)
      }
      case 'keyList': {
        const own = this.users.get(self)?.userId
        let fingerprints: string[]
        if (cmd.userId === undefined || cmd.userId === own) fingerprints = [...this.keys]
        else {
          const reg = this.registered.find((r) => r.userId === cmd.userId)
          if (!reg) return fail('not-found', 'no such user')
          // Deterministic stand-ins: the online user's own key first, then one per extra key.
          const online = [...this.users.values()].find((u) => u.userId === cmd.userId)?.fingerprint
          fingerprints = Array.from({ length: reg.keyCount }, (_, i) =>
            i === 0 && online ? online : `${reg.userId.toString(16)}${i}`.padStart(64, 'b'),
          )
        }
        this.emitEvent({ kind: 'keys', fingerprints })
        return ok<typeof cmd>(fingerprints)
      }
      case 'keyRemove':
        if (!this.keys.includes(cmd.fingerprint)) return fail('not-found', 'no such key')
        if (this.keys.length === 1) return fail('conflict', 'cannot remove the last key')
        this.keys = this.keys.filter((k) => k !== cmd.fingerprint)
        return ok<typeof cmd>(undefined)
      case 'userStatsGet': {
        const u = this.users.get(cmd.session || self)
        if (!u) return fail('not-found', 'no such session')
        const stats = {
          session: u.session,
          fingerprint: u.fingerprint ?? '',
          clientName: 'mumble-neo-web',
          clientVersion: 'fake',
          os: 'FakeOS',
          onlineSecs: 600,
          idleSecs: this.talking.has(u.session) ? 0 : 12,
          bandwidth: 40000,
          fromClient: { dgramRecv: 1000, dgramLost: 3, dgramLate: 1, dgramReordered: 0, rttMs: 18, rttVarMs: 2 },
          fromServer: { dgramRecv: 998, dgramLost: 2, quicRttUs: 17500 },
          registered: u.userId !== undefined,
          transport: u.bridged ? ('classic' as const) : u.session === 4 ? ('relay' as const) : ('quic' as const),
        }
        this.emitEvent({ kind: 'userStats', stats })
        return ok<typeof cmd>(stats)
      }
      case 'pluginData':
        return ok<typeof cmd>(undefined)
      case 'screenShareStart': {
        const me = this.users.get(self)!
        const cfg = this.config.screenShare
        if (!cfg.enabled) return fail('unimplemented', 'screen sharing is disabled on this server')
        if (!(this.permsFor(me.channel) & Perm.ScreenShare)) {
          return { ok: false, error: { code: 'permission-denied', message: 'permission denied: ScreenShare', permission: Perm.ScreenShare, channel: me.channel } }
        }
        // A second start replaces your share (its viewers keep watching), as on the server.
        if (cmd.width > cfg.maxWidth || cmd.height > cfg.maxHeight || cmd.framerate > cfg.maxFps) return fail('invalid-argument', 'share exceeds the server limits')
        const live = [...this.users.values()].filter((u) => u.channel === me.channel && u.screenShare && u.session !== self).length
        if (live >= cfg.maxSharesPerChannel) return fail('conflict', 'too many shares in this channel')
        const shareId = this.nextShareId++
        const { type: _type, layers, temporalLayers, ...info } = cmd
        const announced = (layers?.length ? layers : [{ width: cmd.width, height: cmd.height, bitrate: cfg.maxBitrate }]).map((l) => ({ ...l, transcoded: false }))
        this.userDelta({ session: self, screenShare: { shareId, ...info, layers: announced, temporalLayers: Math.max(1, temporalLayers ?? 1) } }, self)
        this.emitEvent({ kind: 'screenShareStarted', shareId })
        return ok<typeof cmd>({ shareId })
      }
      case 'screenShareUpdate': {
        const share = this.users.get(self)?.screenShare
        if (!share) return fail('invalid-argument', 'not sharing')
        if (cmd.hasAudio && share.audioChannels === 0) return fail('invalid-argument', 'the share was started without audio')
        this.userDelta({ session: self, screenShare: { ...share, hasAudio: cmd.hasAudio } }, self)
        return ok<typeof cmd>(undefined)
      }
      case 'screenShareStop':
        if (this.users.get(self)?.screenShare) this.userDelta({ session: self, screenShare: null }, self)
        return ok<typeof cmd>(undefined)
      case 'screenShareWatch': {
        if (!cmd.watch) {
          this.unwatchLocal(cmd.session)
          return ok<typeof cmd>(undefined)
        }
        const u = this.users.get(cmd.session)
        if (!u?.screenShare) return fail('not-found', 'that user is not sharing')
        if (u.session === self) return fail('invalid-argument', 'you cannot watch your own share')
        if (u.channel !== this.users.get(self)?.channel) return fail('invalid-argument', 'the sharer is not in your channel')
        this.watching.add(cmd.session)
        this.ensureShareLoop()
        return ok<typeof cmd>(undefined)
      }
      case 'cameraStart': {
        const me = this.users.get(self)!
        const cfg = this.config.camera
        if (!cfg.enabled) return fail('unimplemented', 'cameras are disabled on this server')
        if (!(this.permsFor(me.channel) & Perm.Camera)) {
          return { ok: false, error: { code: 'permission-denied', message: 'permission denied: Camera', permission: Perm.Camera, channel: me.channel } }
        }
        const long = Math.max(cmd.width, cmd.height)
        const short = Math.min(cmd.width, cmd.height)
        if (long > cfg.maxWidth || short > cfg.maxHeight || cmd.framerate > cfg.maxFps) return fail('invalid-argument', 'camera exceeds the server limits')
        const live = [...this.users.values()].filter((u) => u.channel === me.channel && u.camera && u.session !== self).length
        if (live >= cfg.maxCamerasPerChannel) return fail('conflict', 'too many cameras in this channel')
        const shareId = this.nextShareId++
        const layers = (cmd.layers?.length ? cmd.layers : [{ width: cmd.width, height: cmd.height, bitrate: cfg.maxBitrate }]).map((l) => ({ ...l, transcoded: false }))
        const info: CameraInfo = { shareId, codec: cmd.codec, width: cmd.width, height: cmd.height, framerate: cmd.framerate, layers, temporalLayers: Math.max(1, cmd.temporalLayers ?? 1) }
        this.userDelta({ session: self, camera: info }, self)
        this.emitEvent({ kind: 'cameraStarted', shareId })
        return ok<typeof cmd>({ shareId })
      }
      case 'cameraStop':
        if (this.users.get(self)?.camera) this.userDelta({ session: self, camera: null }, self)
        return ok<typeof cmd>(undefined)
      case 'cameraWatch': {
        this.camWatchRequests++
        if (cmd.subscriptions.length < 1 || cmd.subscriptions.length > 64) return fail('invalid-argument', 'subscriptions must have 1 to 64 entries')
        const seen = new Set<SessionId>()
        // Every entry is checked before any is applied, as on the server.
        for (const e of cmd.subscriptions) {
          if (seen.has(e.session) || e.session === self) return { ok: false, error: { code: 'invalid-argument', message: 'bad entry', session: e.session } }
          seen.add(e.session)
          if (!e.watch) continue
          const u = this.users.get(e.session)
          if (!u?.camera) return { ok: false, error: { code: 'not-found', message: 'that user has no camera on', session: e.session } }
          if (u.channel !== this.users.get(self)?.channel) return { ok: false, error: { code: 'invalid-argument', message: 'not in your channel', session: e.session } }
        }
        for (const e of cmd.subscriptions) {
          if (e.watch) this.camWatching.set(e.session, { ...(e.cap ?? { maxShortSide: 0, maxFps: 0, maxBitrate: 0 }) })
          else this.camWatching.delete(e.session)
        }
        this.ensureShareLoop()
        return ok<typeof cmd>(undefined)
      }
      case 'serverConfigSet':
        return this.setServerConfig(cmd)
      case 'serverStatusGet': {
        if (!(this.permsFor(ROOT_CHANNEL) & Perm.Write)) {
          return { ok: false, error: { code: 'permission-denied', message: 'permission denied: Write', permission: Perm.Write, channel: ROOT_CHANNEL } }
        }
        const status = fakeServerStatus({ k: this.statusSample++, now: this.opts.now(), users: this.users.values(), channels: this.channels, maxUsers: this.config.maxUsers })
        return ok<typeof cmd>(status)
      }
      default: {
        const never: never = cmd
        return fail('unimplemented', `unknown command ${(never as { type: string }).type}`)
      }
    }
  }

  /** serverConfigSet: Write in root, the server's ranges, then a 'config' event as the server broadcasts it. */
  private setServerConfig(cmd: ServerConfigSetCommand): CommandResult {
    if (!(this.permsFor(ROOT_CHANNEL) & Perm.Write)) {
      return { ok: false, error: { code: 'permission-denied', message: 'permission denied: Write', permission: Perm.Write, channel: ROOT_CHANNEL } }
    }
    const c = cmd.changes
    for (const f of cmd.reset ?? []) {
      if (c[f] !== undefined) return fail('invalid-argument', `${f} is both set and reset`)
    }
    for (const [key, [field, lo, hi]] of Object.entries(FAKE_SETTING_RANGES) as [keyof ServerConfigChanges, [string, number, number]][]) {
      const v = c[key]
      if (typeof v === 'number' && (v < lo || v > hi || !Number.isInteger(v))) return fail('invalid-argument', `${field} must be between ${lo} and ${hi}`)
    }
    if (c.serverName !== undefined && (!c.serverName.trim() || c.serverName.length > 128)) {
      return fail('invalid-argument', 'server_name must not be empty, at most 128 bytes')
    }
    if (c.welcomeText !== undefined && c.welcomeText.length > this.config.maxCommentLength) {
      return fail('invalid-argument', `welcome_text must be at most ${this.config.maxCommentLength} bytes (max_comment_length)`)
    }
    const next: ServerConfig = { ...this.config, screenShare: { ...this.config.screenShare }, camera: { ...this.config.camera } }
    const flags: ServerConfig = FAKE_CONFIG
    const set = <K extends keyof ServerConfig>(k: K, v: ServerConfig[K] | undefined) => {
      if (v !== undefined) next[k] = v
    }
    for (const f of cmd.reset ?? []) {
      if (f === 'screenShareEnabled') next.screenShare.enabled = flags.screenShare.enabled
      else if (f === 'cameraEnabled') next.camera.enabled = flags.camera.enabled
      else if (f !== 'welcomeText') set(f, flags[f])
    }
    set('serverName', c.serverName)
    set('maxUsers', c.maxUsers)
    set('registeredOnly', c.registeredOnly)
    set('maxBandwidth', c.maxBandwidth)
    set('allowRecording', c.allowRecording)
    set('textMessageLength', c.textMessageLength)
    set('maxAttachmentBytes', c.maxAttachmentBytes)
    set('maxAvatarBytes', c.maxAvatarBytes)
    set('messageLimit', c.messageLimit)
    set('messageBurst', c.messageBurst)
    set('channelNestingLimit', c.channelNestingLimit)
    set('maxRegisteredUsers', c.maxRegisteredUsers)
    if (c.screenShareEnabled !== undefined) next.screenShare.enabled = c.screenShareEnabled
    if (c.cameraEnabled !== undefined) next.camera.enabled = c.cameraEnabled
    const welcome = c.welcomeText ?? (cmd.reset?.includes('welcomeText') ? FAKE_WELCOME : this.welcome)
    this.config = next
    if (!next.screenShare.enabled) {
      for (const u of [...this.users.values()]) if (u.screenShare) this.userDelta({ session: u.session, screenShare: null }, FAKE_SELF_SESSION)
    }
    if (!next.camera.enabled) {
      for (const u of [...this.users.values()]) if (u.camera) this.userDelta({ session: u.session, camera: null }, FAKE_SELF_SESSION)
    }
    const ev: Extract<ServerEvent, { kind: 'config' }> = {
      kind: 'config',
      config: { ...next, screenShare: { ...next.screenShare }, camera: { ...next.camera } },
      actor: FAKE_SELF_SESSION,
    }
    if (welcome !== this.welcome) ev.welcomeText = this.welcome = welcome
    this.emitEvent(ev)
    return ok<ServerConfigSetCommand>(undefined)
  }

  // ─── Engine: audio / transmit (simulated) ───────────────────────────────

  setGate(cfg: GateConfig): void {
    this.gate = { ...cfg }
  }

  setCapture(cfg: CaptureConfig): void {
    this.capture = { ...cfg }
  }

  setTransmit(t: TransmitState): void {
    const prev = this.transmit
    this.transmit = { ...prev, ...t }
    if (this.current.phase !== 'connected') return
    const delta: UserDelta = { session: FAKE_SELF_SESSION }
    if (t.selfMute !== undefined && t.selfMute !== prev.selfMute) delta.selfMute = t.selfMute
    if (t.selfDeaf !== undefined && t.selfDeaf !== prev.selfDeaf) delta.selfDeaf = t.selfDeaf
    if (Object.keys(delta).length > 1) this.userDelta(delta, FAKE_SELF_SESSION)
  }

  setLocal(session: SessionId, v: LocalUserSettings): void {
    this.local.set(session, { ...this.local.get(session), ...v })
  }

  setPosition(_p: PositionUpdate | null): void {}
  /** No audio graph here: nothing to orient. */
  setOrientation(_forward: Vec3, _up: Vec3): void {}
  setDevices(_d: DeviceSettings): void {}
  setPlayout(_p: PlayoutSettings): void {}

  attachSpeakerPort(_session: SessionId, port: MessagePort): void {
    port.close()
  }

  attachCapturePort(port: MessagePort): void {
    port.close()
  }

  async fetchBlob(hash: Uint8Array, o: BlobTransferOptions = {}): Promise<Blob> {
    const att = this.attachmentBlobs.get(hexOf(hash))
    if (att) {
      if (!this.sentHere.has(hexOf(hash))) await this.trickle(att.size, att.type, o)
      return att
    }
    const kept = this.avatarBlobs.get(hexOf(hash))
    if (kept) return kept
    const hue = (hash[0] ?? 0) * 1.4
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="hsl(${hue} 60% 50%)"/></svg>`
    return new Blob([svg], { type: 'image/svg+xml' })
  }

  /** Attachments this side uploaded (fetched back at once, like the real engine's cache). */
  private sentHere = new Set<string>()

  /** Move `total` bytes at blobRate, in 64 KiB steps, reporting progress; rejects with an AbortError on o.signal. */
  private trickle(total: number, mime: string | undefined, o: BlobTransferOptions): Promise<void> {
    const report = (done: number) => o.onProgress?.({ done, total, ...(mime ? { mime } : {}) } satisfies BlobProgress)
    const aborted = () => Object.assign(new Error('The transfer was cancelled.'), { name: 'AbortError' })
    if (o.signal?.aborted) return Promise.reject(aborted())
    if (this.blobRate <= 0) {
      report(total)
      return Promise.resolve()
    }
    const step = 64 * 1024
    const ms = Math.max(5, (step / this.blobRate) * 1000)
    return new Promise((resolve, reject) => {
      let done = 0
      let h: ReturnType<typeof setTimeout> | undefined
      const onAbort = () => {
        clearTimeout(h)
        reject(aborted())
      }
      o.signal?.addEventListener('abort', onAbort, { once: true })
      const tick = () => {
        done = Math.min(total, done + step)
        report(done)
        if (done >= total) {
          o.signal?.removeEventListener('abort', onAbort)
          resolve()
        } else h = setTimeout(tick, ms)
      }
      report(0)
      h = setTimeout(tick, ms)
    })
  }

  /** Attachments move at this many bytes per second (0: at once). */
  setBlobRate(bytesPerSecond: number): void {
    this.blobRate = Math.max(0, bytesPerSecond)
  }

  /** The next attachment upload is refused with this message (after its bytes went out, as the server's Result would). */
  failNextAttachment(message: string): void {
    this.failPutWith = message
  }

  /** Someone else sends a picture: stored as the server would, then their message arrives (fetched at blobRate). Returns the hash, hex. */
  async receiveImage(from: SessionId, bytes: Uint8Array, mime: string, message = ''): Promise<string> {
    const hash = await fakeHash(bytes)
    this.attachmentBlobs.set(hexOf(hash), new Blob([bytes.slice()], { type: mime }))
    const u = this.users.get(from)
    this.emitEvent({ kind: 'text', message: { actor: from, sessions: [], channels: [u?.channel ?? 1], trees: [], message, attachments: [hash] } })
    return hexOf(hash)
  }

  async putBlob(kind: BlobKind, bytes: Uint8Array, mime: string, targetId?: number, o: BlobTransferOptions = {}): Promise<Uint8Array> {
    if (kind === 'attachment') {
      await this.trickle(bytes.length, undefined, o)
      if (this.failPutWith !== null) {
        const m = this.failPutWith
        this.failPutWith = null
        throw new Error(m)
      }
      if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)) throw new Error(`mime type "${mime}" not allowed here`)
      if (bytes.length === 0 || bytes.length > this.config.maxAttachmentBytes) throw new Error(`blob larger than ${this.config.maxAttachmentBytes} bytes`)
      if (sniffMime(bytes) !== mime) throw new Error(`content is ${sniffMime(bytes)}, not ${mime}`)
    }
    // The server's checkPut / checkContent for avatars (session/blob_server.go): its types, its live limit, the bytes are what they claim.
    if (kind === 'avatar') {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) throw new Error(`mime type "${mime}" not allowed here`)
      if (bytes.length === 0 || bytes.length > this.config.maxAvatarBytes) throw new Error(`blob larger than ${this.config.maxAvatarBytes} bytes`)
      if (sniffMime(bytes) !== mime) throw new Error(`content is ${sniffMime(bytes)}, not ${mime}`)
    }
    const hash = await fakeHash(bytes)
    if (kind === 'avatar') {
      this.avatarBlobs.set(hexOf(hash), new Blob([bytes.slice()], { type: mime }))
      this.avatarPuts.push(hexOf(hash))
    }
    if (kind === 'attachment') {
      this.attachmentBlobs.set(hexOf(hash), new Blob([bytes.slice()], { type: mime }))
      this.sentHere.add(hexOf(hash))
    }
    if (kind === 'avatar') this.userDelta({ session: targetId || FAKE_SELF_SESSION, avatarHash: hash }, FAKE_SELF_SESSION)
    if (kind === 'comment') this.userDelta({ session: targetId || FAKE_SELF_SESSION, commentHash: hash }, FAKE_SELF_SESSION)
    if (kind === 'description' && targetId !== undefined && this.channels.has(targetId)) {
      this.emitEvent({ kind: 'channelState', channel: { id: targetId, descriptionHash: hash }, actor: FAKE_SELF_SESSION, version: ++this.version })
    }
    return hash
  }

  // ─── Engine: screen sharing (simulated) ─────────────────────────────────

  async shareSupport(): Promise<ShareSupport> {
    return { ...this.support }
  }

  async startShare(o: ShareStartOptions): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.current.phase !== 'connected') return { ok: false, error: 'Not connected.' }
    if (!this.support.encode) return { ok: false, error: this.support.reason ?? 'This browser cannot encode VP9.' }
    if (this.localShare.phase !== 'idle') return { ok: false, error: 'You are already sharing.' }
    this.setLocalShare({ phase: 'starting' })
    // The screen picker is open.
    await new Promise<void>((r) => this.later(this.opts.phaseDelayMs, r))
    // Stopped, or the connection dropped, while the picker was open.
    if ((this.localShare as LocalShareState).phase !== 'starting') return { ok: false, error: 'The share was stopped.' }
    const refused = this.failShareWith
    this.failShareWith = null
    if (refused) {
      this.setLocalShare({ phase: 'idle', error: refused })
      return { ok: false, error: refused }
    }
    this.shareAudioCaptured = o.audio
    this.shareMode = o.mode ?? 'fast'
    return this.announceShare(o.audio)
  }

  async setShareMode(mode: ShareMode): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.current.phase !== 'connected') return { ok: false, error: 'Not connected.' }
    const ls = this.localShare
    if (ls.phase !== 'live') return { ok: false, error: 'You are not sharing your screen.' }
    if (ls.mode === mode) return { ok: true }
    this.shareMode = mode
    // A restart, as the real engine does: starting, then live with a new share id.
    this.setLocalShare({ phase: 'starting' })
    await new Promise<void>((r) => this.later(this.opts.phaseDelayMs, r))
    if ((this.localShare as LocalShareState).phase !== 'starting') return { ok: false, error: 'The share was stopped.' }
    return this.announceShare(ls.hasAudio)
  }

  stopShare(): void {
    this.resumeShare = false
    if (this.localShare.phase === 'idle') return
    // The stop delta usually reports idle already (userDelta).
    if (this.current.phase === 'connected') this.apply({ type: 'screenShareStop' })
    if ((this.localShare as LocalShareState).phase !== 'idle') this.setLocalShare({ phase: 'idle' })
  }

  async setShareAudio(on: boolean): Promise<CommandResult<ScreenShareUpdateCommand>> {
    if (this.current.phase !== 'connected') return fail<ScreenShareUpdateCommand>('disconnected', 'not connected')
    const ls = this.localShare
    if (ls.phase !== 'live') return fail<ScreenShareUpdateCommand>('invalid-argument', 'not sharing')
    if (on && !ls.audioCaptured) return fail<ScreenShareUpdateCommand>('invalid-argument', 'the share was started without audio; restart it to add audio')
    const r = this.apply({ type: 'screenShareUpdate', hasAudio: on }) as unknown as CommandResult<ScreenShareUpdateCommand>
    if (r.ok) this.setLocalShare({ ...ls, hasAudio: on })
    return r
  }

  // ─── Engine: camera (simulated) ─────────────────────────────────────────

  async cameraSupport(): Promise<CameraSupport> {
    return { ...this.camSupport }
  }

  async startCamera(o: CameraStartOptions): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.current.phase !== 'connected') return { ok: false, error: 'Not connected.' }
    if (!this.camSupport.encode) return { ok: false, error: this.camSupport.reason ?? 'This browser cannot send camera video.' }
    if (this.localCam.phase !== 'idle') return { ok: false, error: 'Your camera is already on.' }
    this.camQuality = o.quality ?? 'auto'
    this.camDevice = o.device ?? ''
    this.setLocalCamera({ phase: 'starting' })
    // The permission prompt / the device opening.
    await new Promise<void>((r) => this.later(this.opts.phaseDelayMs, r))
    if ((this.localCam as LocalCameraState).phase !== 'starting') return { ok: false, error: 'The camera was turned off.' }
    const refused = this.failCameraWith
    this.failCameraWith = null
    if (refused) {
      this.setLocalCamera({ phase: 'idle', error: refused })
      return { ok: false, error: refused }
    }
    this.openPreview()
    return this.announceCamera()
  }

  stopCamera(): void {
    this.resumeCamera = false
    this.endPreview()
    if (this.localCam.phase === 'idle') return
    // Idle first, as the real engine (which drops its capture before the
    // server's echo): else the echo reads as the server ending your camera.
    this.setLocalCamera({ phase: 'idle' })
    if (this.current.phase === 'connected') this.apply({ type: 'cameraStop' })
  }

  async setCameraQuality(q: CameraQuality): Promise<{ ok: true } | { ok: false; error: string }> {
    this.camQuality = q
    if (this.localCam.phase !== 'live') return { ok: true }
    this.setLocalCamera({ phase: 'starting' })
    await new Promise<void>((r) => this.later(this.opts.phaseDelayMs, r))
    if ((this.localCam as LocalCameraState).phase !== 'starting') return { ok: false, error: 'The camera was turned off.' }
    return this.announceCamera()
  }

  async setCameraDevice(device: string): Promise<{ ok: true } | { ok: false; error: string }> {
    this.camDevice = device
    const lc = this.localCam
    if (lc.phase === 'live') this.setLocalCamera({ ...lc, device })
    return { ok: true }
  }

  cameraPreview(): CameraPreviewStream | null {
    return this.camPreview?.stream ?? null
  }

  setCameraWatch(entries: CameraWatchEntry[]): void {
    this.camWanted = entries.map((e) => ({ session: e.session, cap: { ...e.cap } }))
    this.applyCameraWatch()
  }

  attachCameraCanvas(session: SessionId, canvas: ShareCanvas): void {
    this.camCanvases.set(session, canvas.transferControlToOffscreen())
    this.ensureShareLoop()
  }

  async watch(session: SessionId): Promise<CommandResult<ScreenShareWatchCommand>> {
    if (this.current.phase !== 'connected') return fail<ScreenShareWatchCommand>('disconnected', 'not connected')
    if (!this.support.decode) return fail<ScreenShareWatchCommand>('unimplemented', this.support.reason ?? 'this browser cannot decode VP9')
    return this.apply({ type: 'screenShareWatch', session, watch: true }) as unknown as CommandResult<ScreenShareWatchCommand>
  }

  unwatch(session: SessionId): void {
    this.unwatchLocal(session)
  }

  attachShareCanvas(session: SessionId, canvas: ShareCanvas): void {
    this.canvases.set(session, canvas.transferControlToOffscreen())
    this.ensureShareLoop()
  }

  setShareVolume(session: SessionId, v: ShareVolume): void {
    this.shareVolume.set(session, { ...this.shareVolume.get(session), ...v })
  }

  async getIdentity(): Promise<IdentityInfo> {
    return { fingerprint: FAKE_FINGERPRINT, created: FAKE_KEY_CREATED }
  }

  on<K extends keyof EngineEvents>(k: K, f: (e: EngineEvents[K]) => void): () => void {
    const set = this.listeners[k] as Set<(e: EngineEvents[K]) => void>
    set.add(f)
    return () => set.delete(f)
  }

  // ─── Test helpers (not part of Engine) ──────────────────────────────────

  /** Current fake users (for tests). */
  snapshotUsers(): User[] {
    return [...this.users.values()].map((u) => ({ ...u }))
  }

  /** Emit an arbitrary server event (tests / storybook-style scripting). */
  inject(e: ServerEvent): void {
    this.emitEvent(e)
  }

  /** What the fake knows about screen sharing (tests, the Playwright check). */
  shareState(): { local: LocalShareState; watching: SessionId[]; canvases: SessionId[]; volumes: Record<SessionId, ShareVolume>; frames: number } {
    return {
      local: this.localShare,
      watching: [...this.watching],
      canvases: [...this.canvases.keys()],
      volumes: Object.fromEntries(this.shareVolume),
      frames: this.shareFrames,
    }
  }

  /** What the fake knows about cameras (tests, the Playwright check). */
  cameraState(): { local: LocalCameraState; quality: CameraQuality; device: string; wanted: CameraWatchEntry[]; watching: Record<SessionId, CameraViewCap>; canvases: SessionId[]; preview: boolean; requests: number } {
    return {
      local: this.localCam,
      quality: this.camQuality,
      device: this.camDevice,
      wanted: this.camWanted.map((e) => ({ session: e.session, cap: { ...e.cap } })),
      watching: Object.fromEntries([...this.camWatching].map(([s, c]) => [s, { ...c }])),
      canvases: [...this.camCanvases.keys()],
      preview: this.camPreview !== null,
      requests: this.camWatchRequests,
    }
  }

  /** What cameraSupport() answers from now on. */
  setCameraSupport(s: CameraSupport): void {
    this.camSupport = { ...s }
  }

  /** The next startCamera fails with this message (permission denied, no camera). */
  failNextCamera(message: string): void {
    this.failCameraWith = message
  }

  /** Simulate a remote user turning their camera on or off. */
  setRemoteCamera(session: SessionId, on: boolean): void {
    if (!this.users.has(session) || session === FAKE_SELF_SESSION) return
    this.userDelta({ session, camera: on ? fakeCamera(this.nextShareId++ + 300) : null }, session)
    this.applyCameraWatch()
  }

  /** Simulate your camera being unplugged (the track ends). */
  unplugCamera(): void {
    if (this.localCam.phase === 'idle') return
    this.endPreview()
    this.setLocalCamera({ phase: 'idle', error: 'The camera was disconnected.' })
    if (this.current.phase === 'connected') this.apply({ type: 'cameraStop' })
  }

  /** The attachments uploaded and the text messages you sent (the Playwright checks). */
  chatState(): { attachments: number; sent: { message: string; attachments: number }[] } {
    return { attachments: this.attachmentBlobs.size, sent: this.sentTexts.map((t) => ({ ...t })) }
  }

  /** The attachments uploaded by you, oldest first (the Playwright checks decode them). */
  attachmentUploads(): Blob[] {
    return [...this.sentHere].map((h) => this.attachmentBlobs.get(h)!)
  }

  /** The avatars uploaded, oldest first (the Playwright checks decode them). */
  avatarUploads(): Blob[] {
    return this.avatarPuts.map((h) => this.avatarBlobs.get(h)!)
  }

  /** What shareSupport() answers from now on. */
  setShareSupport(s: ShareSupport): void {
    this.support = { ...s }
  }

  /** The next startShare fails with this message (picker cancelled, server refusal). */
  failNextShare(message: string): void {
    this.failShareWith = message
  }

  /** Simulate a remote user starting (audio true/false) or stopping (null) a share. */
  setRemoteShare(session: SessionId, audio: boolean | null): void {
    if (!this.users.has(session) || session === FAKE_SELF_SESSION) return
    this.userDelta({ session, screenShare: audio === null ? null : fakeShare(this.nextShareId++ + 200, audio) }, session)
  }

  /** Simulate a remote sharer's picture changing shape (they resized the window they share). */
  resizeRemoteShare(session: SessionId, width: number, height: number): void {
    const share = this.users.get(session)?.screenShare
    if (!share || session === FAKE_SELF_SESSION) return
    this.userDelta({ session, screenShare: { ...share, width, height } }, session)
  }

  /** Simulate a remote user starting/stopping to talk. */
  setTalking(session: SessionId, on: boolean, ctx: VoiceContext = 'normal'): void {
    if (on === this.talking.has(session)) return
    if (on) this.talking.add(session)
    else this.talking.delete(session)
    this.emit('talking', { session, on, ctx })
  }

  /**
   * Simulate a lost session (UI-core extension): 'reconnecting' for `ms`
   * (or until retryNow), then a fresh snapshot, as the real engine does.
   */
  simulateReconnect(ms = 3000, lastError: ClientError = { code: 'closed', message: 'The connection timed out.', retriable: true }): void {
    if (this.current.phase !== 'connected') return
    const name = this.users.get(FAKE_SELF_SESSION)?.name ?? 'guest'
    const channel = this.users.get(FAKE_SELF_SESSION)?.channel
    this.clearTimers()
    for (const s of [...this.talking]) this.setTalking(s, false)
    this.dropShares(true)
    this.setStatus({ phase: 'reconnecting', attempt: 1, retryAt: this.opts.now() + ms, lastError })
    this.pendingRetry = () => {
      this.pendingRetry = null
      this.setStatus({ phase: 'connecting', attempt: 2 })
      this.later(this.opts.phaseDelayMs, () => this.sync(name, channel))
    }
    this.later(ms, () => this.pendingRetry?.())
  }

  // ─── internals ──────────────────────────────────────────────────────────

  private validateJoin(name: string): ClientError | undefined {
    if (!name) return { code: 'name-invalid', message: 'Pick a name.', retriable: false, field: 'name' }
    if (this.opts.enforceUniqueNames && fakeUsers(name).slice(1).some((u) => u.name.toLowerCase() === name.toLowerCase())) {
      return { code: 'name-taken', message: 'That name is already in use.', retriable: false, field: 'name' }
    }
    return undefined
  }

  private sync(name: string, lastChannel?: ChannelId) {
    this.channels = new Map(fakeChannels().map((c) => [c.id, c]))
    this.users = new Map(fakeUsers(name).map((u) => [u.session, u]))
    this.registered = [
      { userId: 1, name: 'Alice', lastChannel: 1, keyCount: 2 },
      { userId: 2, name: 'Carol', lastChannel: 2, keyCount: 1, lastSeen: this.opts.now() - 86_400_000 },
    ]
    this.bans = [{ address: '203.0.113.7', maskBits: 32, name: 'spammer', reason: 'spam', start: this.opts.now() - 3_600_000, durationS: 0, bannedBy: 'Alice' }]
    this.version = 1
    this.emitEvent({
      kind: 'sync',
      session: FAKE_SELF_SESSION,
      welcomeText: this.welcome,
      rootPermissions: this.permsFor(ROOT_CHANNEL),
      config: { ...this.config, screenShare: { ...this.config.screenShare }, camera: { ...this.config.camera } },
      channels: [...this.channels.values()].map((c) => ({ ...c, links: [...c.links] })),
      users: [...this.users.values()].map((u) => ({ ...u })),
      version: this.version,
    })
    this.setStatus({ phase: 'connected', session: FAKE_SELF_SESSION })
    if (this.mic.state !== 'open') this.openMic()
    if (lastChannel !== undefined && lastChannel !== 1 && this.channels.get(lastChannel)?.canEnter) {
      this.userDelta({ session: FAKE_SELF_SESSION, channel: lastChannel }, FAKE_SELF_SESSION)
    }
    if (this.transmit.selfMute || this.transmit.selfDeaf) {
      const d: UserDelta = { session: FAKE_SELF_SESSION }
      if (this.transmit.selfMute) d.selfMute = true
      if (this.transmit.selfDeaf) d.selfDeaf = true
      this.userDelta(d, FAKE_SELF_SESSION)
    }
    // The capture track outlived the connection: share it again, as the real engine does.
    if (this.resumeShare) {
      this.resumeShare = false
      this.announceShare(this.shareAudioCaptured)
    }
    if (this.resumeCamera) {
      this.resumeCamera = false
      this.announceCamera()
    }
    this.applyCameraWatch()
    if (this.opts.script) this.tick()
  }

  /** One step of the ambient script, every 700 ms. */
  private tick() {
    this.later(700, () => {
      if (this.current.phase !== 'connected') return
      const step = this.scriptStep++
      const talkers: SessionId[] = [2, 4, 3]
      const who = talkers[step % talkers.length]!
      if (this.users.has(who)) this.setTalking(who, !this.talking.has(who))
      if (step === 6) {
        const session = this.nextSession++
        const u = user(session, 'Eve', 1)
        this.users.set(session, u)
        this.emitEvent({ kind: 'userState', user: { ...u }, actor: 0, version: ++this.version })
      }
      if (step === 9) {
        this.emitEvent({ kind: 'text', message: { actor: 2, sessions: [], channels: [1], trees: [], message: 'hey, can you hear me?', attachments: [] } })
      }
      if (step === 20) {
        const eve = [...this.users.values()].find((u) => u.name === 'Eve')
        if (eve) this.removeUser(eve.session, 'left', 0, '')
      }
      if (step === 12) this.setRemoteShare(3, false)
      if (step === 40) this.setRemoteShare(3, null)
      const open = this.gate.mode === 'vad' ? step % 4 < 2 : Boolean(this.transmit.pttDown)
      const db = open ? -22 - (step % 3) : -58
      if (open && !this.transmit.selfMute) this.framesEncoded += 35
      // Automatic audio, scripted: the gain climbs to +6 dB while "you" talk and holds in silence.
      const auto = this.capture.auto
      if (auto && open && this.autoGainDb < 6) this.autoGainDb += 0.5
      const gainDb = auto ? this.autoGainDb : this.capture.gainDb
      const thresholdDb = auto ? -44 : this.gate.thresholdDb
      const level: EngineEvents['level'] = { db, clip: false, open, thresholdDb, gainDb }
      if (auto) {
        level.noiseDb = -62
        level.voiced = open
      }
      this.emit('level', level)
      this.emit('stats', this.stats(open, db, level))
      this.tick()
    })
  }

  private stats(open: boolean, db: number, level: EngineEvents['level']): EngineStats {
    const speakers: EngineStats['speakers'] = {}
    for (const s of this.talking) {
      speakers[s] = { framesDecoded: 50 * this.scriptStep, lost: 1, late: 0, concealedMs: 20, bufferedMs: 60, targetMs: 60, underruns: 0 }
    }
    return {
      transport: this.path,
      connected: true,
      rttMs: 18,
      voiceRttMs: 17,
      datagramsSent: this.framesEncoded,
      datagramsRecv: 50 * this.scriptStep,
      framesEncoded: this.framesEncoded,
      gateOpen: open,
      inputDb: db,
      thresholdDb: level.thresholdDb!,
      gainDb: level.gainDb!,
      ...(level.noiseDb !== undefined ? { noiseDb: level.noiseDb } : {}),
      rnnoise: this.capture.auto || this.capture.denoise === 'rnnoise',
      deepfilter: !this.capture.auto && this.capture.denoise === 'deepfilter',
      speakers,
    }
  }

  /**
   * Your permissions in a channel, a small model of Mumble's evaluation: you
   * start with everything (the fake makes you an admin so the whole UI can
   * be exercised), and only ACLs saved with aclSet change that. Walking from
   * the root, a channel that does not inherit resets to the defaults, then
   * each of its own entries that applies (applyHere in the channel itself,
   * applySubs above it) and matches you grants, then denies, its bits.
   */
  private permsFor(ch: ChannelId): number {
    const chain: ChannelId[] = []
    for (let c: ChannelId | null | undefined = ch; c !== null && c !== undefined; c = this.channels.get(c)?.parent) {
      if (chain.includes(c)) break
      chain.unshift(c)
    }
    if (chain[0] !== ROOT_CHANNEL) chain.unshift(ROOT_CHANNEL)
    let mask = PERM_ALL
    for (const c of chain) {
      const acl = this.acls.get(c)
      if (!acl) continue
      if (!acl.inheritAcls) mask = PERM_DEFAULT
      for (const e of acl.acls) {
        if (e.inherited || !(c === ch ? e.applyHere : e.applySubs) || !this.aclMatches(e, c)) continue
        mask = (mask | e.grant) & ~e.deny
      }
    }
    return mask
  }

  private aclMatches(e: AclEntry, ch: ChannelId): boolean {
    const me = this.users.get(FAKE_SELF_SESSION)
    if (!me) return false
    if (e.userId !== undefined) return e.userId === me.userId
    let g = e.group ?? ''
    const negate = g.startsWith('!')
    if (negate) g = g.slice(1)
    g = g.replace(/^~/, '')
    let hit: boolean
    if (g === 'all') hit = true
    else if (g === 'auth') hit = me.userId !== undefined
    else if (g === 'in') hit = me.channel === ch
    else if (g === 'out') hit = me.channel !== ch
    else if (g.startsWith('$')) hit = me.fingerprint === g.slice(1)
    else if (g.startsWith('#')) hit = this.tokens.includes(g.slice(1))
    else {
      // A named group: members added in this channel or any ancestor's ACL.
      hit = false
      for (let c: ChannelId | null | undefined = ch; c !== null && c !== undefined; c = this.channels.get(c)?.parent) {
        const grp = (this.acls.get(c) ?? this.defaultAcl(c)).groups.find((x) => x.name === g)
        if (me.userId !== undefined && grp?.add.includes(me.userId)) {
          hit = true
          break
        }
        if (c === ROOT_CHANNEL) break
      }
    }
    return negate ? !hit : hit
  }

  private defaultAcl(ch: ChannelId): AclState {
    return {
      channel: ch,
      inheritAcls: ch !== ROOT_CHANNEL,
      groups: [{ name: 'admin', inherited: ch !== ROOT_CHANNEL, inherit: true, inheritable: true, add: ch === ROOT_CHANNEL ? [1] : [], remove: [], inheritedMembers: ch === ROOT_CHANNEL ? [] : [1] }],
      acls: [
        { applyHere: true, applySubs: true, inherited: ch !== ROOT_CHANNEL, group: 'admin', grant: PERM_ALL, deny: 0 },
        { applyHere: true, applySubs: true, inherited: ch !== ROOT_CHANNEL, group: 'auth', grant: 0x40 | 0x80, deny: 0 },
      ],
    }
  }

  private userDelta(delta: UserDelta, actor: SessionId) {
    const u = this.users.get(delta.session)
    if (!u) return
    const moved = delta.channel !== undefined && delta.channel !== u.channel
    // A share ends with a channel move, as on the server.
    if (moved && u.screenShare && delta.screenShare === undefined) delta = { ...delta, screenShare: null }
    if (moved && u.camera && delta.camera === undefined) delta = { ...delta, camera: null }
    if (delta.camera === null || moved) this.camWatching.delete(delta.session)
    if (moved && delta.session === FAKE_SELF_SESSION) this.camWatching.clear()
    if (delta.session === FAKE_SELF_SESSION && delta.camera === null && this.localCam.phase !== 'idle') {
      this.resumeCamera = false
      this.endPreview()
      this.setLocalCamera({ phase: 'idle', error: 'Your camera was turned off by the server.' })
    }
    if (delta.screenShare === null || moved) this.unwatchLocal(delta.session)
    if (moved && delta.session === FAKE_SELF_SESSION) for (const s of [...this.watching]) this.unwatchLocal(s)
    if (delta.session === FAKE_SELF_SESSION && delta.screenShare === null && this.localShare.phase !== 'idle') {
      this.resumeShare = false
      this.setLocalShare({ phase: 'idle' })
    }
    const { listeningAdd, listeningRemove, ...rest } = delta
    Object.assign(u, rest)
    if (listeningAdd) u.listening = [...new Set([...u.listening, ...listeningAdd])]
    if (listeningRemove) u.listening = u.listening.filter((c) => !listeningRemove.includes(c))
    this.emitEvent({ kind: 'userState', user: delta, actor, version: ++this.version })
  }

  private removeUser(session: SessionId, reason: 'left' | 'kicked' | 'banned', actor: SessionId, message: string) {
    this.users.delete(session)
    this.camWatching.delete(session)
    this.unwatchLocal(session)
    this.setTalking(session, false)
    this.emitEvent({ kind: 'userRemoved', session, reason, actor, message, version: ++this.version })
  }

  private removeChannel(id: ChannelId, parent: ChannelId, actor: SessionId) {
    for (const child of [...this.channels.values()].filter((c) => c.parent === id)) this.removeChannel(child.id, parent, actor)
    for (const u of this.users.values()) if (u.channel === id) this.userDelta({ session: u.session, channel: parent }, actor)
    for (const other of this.channels.values()) other.links = other.links.filter((l) => l !== id)
    this.channels.delete(id)
    this.emitEvent({ kind: 'channelRemoved', id, actor, version: ++this.version })
  }

  private link(a: ChannelId, b: ChannelId, on: boolean) {
    const ca = this.channels.get(a)
    const cb = this.channels.get(b)
    if (!ca || !cb) return
    ca.links = on ? [...new Set([...ca.links, b])] : ca.links.filter((l) => l !== b)
    cb.links = on ? [...new Set([...cb.links, a])] : cb.links.filter((l) => l !== a)
  }

  private isDescendant(id: ChannelId, ancestor: ChannelId): boolean {
    for (let c = this.channels.get(id); c && c.parent !== null; c = this.channels.get(c.parent)) {
      if (c.parent === ancestor) return true
    }
    return false
  }

  /** Announce your share to the (fake) server and go live. */
  private announceShare(audio: boolean): { ok: true } | { ok: false; error: string } {
    const framerate = this.shareMode === 'quality' ? 5 : 30
    const r = this.apply({ type: 'screenShareStart', codec: 'vp09.00.10.08', width: 1280, height: 720, framerate, hasAudio: audio, audioChannels: this.shareAudioCaptured ? 2 : 0 })
    if (!r.ok) {
      this.setLocalShare({ phase: 'idle', error: r.error.message })
      return { ok: false, error: r.error.message }
    }
    const shareId = (r.value as { shareId: number }).shareId
    this.setLocalShare({ phase: 'live', shareId, width: 1280, height: 720, framerate, mode: this.shareMode, hasAudio: audio, audioCaptured: this.shareAudioCaptured })
    this.ensureShareLoop()
    return { ok: true }
  }

  /** The connection is gone: subscriptions end; your share restarts after a reconnect. */
  private dropShares(reconnecting: boolean) {
    this.watching.clear()
    this.canvases.clear()
    this.camWatching.clear()
    this.camCanvases.clear()
    this.resumeCamera = reconnecting && this.localCam.phase === 'live'
    if (this.localCam.phase !== 'idle') {
      if (!this.resumeCamera) this.endPreview()
      this.setLocalCamera(this.resumeCamera ? { phase: 'starting' } : { phase: 'idle' })
    }
    this.resumeShare = reconnecting && this.localShare.phase === 'live'
    if (this.localShare.phase !== 'idle') this.setLocalShare(this.resumeShare ? { phase: 'starting' } : { phase: 'idle' })
  }

  private unwatchLocal(session: SessionId) {
    this.watching.delete(session)
    this.canvases.delete(session)
  }

  private setLocalShare(s: LocalShareState) {
    this.localShare = s
    this.emit('localShare', s)
  }

  /** ~15 fps: draw every watched canvas; once a second, shareStats. Stops when idle. */
  private ensureShareLoop() {
    if (this.shareLoop) return
    this.shareLoop = true
    const frame = () => {
      if (this.current.phase !== 'connected' || (this.watching.size === 0 && this.camWatching.size === 0 && this.localShare.phase !== 'live' && this.localCam.phase !== 'live')) {
        this.shareLoop = false
        return
      }
      this.shareFrames++
      for (const [session, canvas] of this.canvases) {
        const share = this.users.get(session)?.screenShare
        if (share && this.watching.has(session)) drawTestPattern(canvas, share, this.users.get(session)!.name, this.shareFrames)
      }
      for (const [session, canvas] of this.camCanvases) {
        const cam = this.users.get(session)?.camera
        if (cam && this.camWatching.has(session)) drawCameraPattern(canvas, cam, this.users.get(session)!.name, this.shareFrames)
      }
      if (this.shareFrames % 15 === 0) {
        this.emit('shareStats', this.shareStatsNow())
        this.emit('cameraStats', this.cameraStatsNow())
      }
      this.later(66, frame)
    }
    this.later(0, frame)
  }

  private shareStatsNow(): { outgoing?: ShareStats; incoming: Record<SessionId, ShareStats> } {
    const n = this.shareFrames
    const stats = (session: SessionId, s: { width: number; height: number }): ShareStats => ({
      session,
      fps: 14 + (n % 3),
      bitrate: 1_600_000 + (n % 7) * 40_000,
      dropped: Math.floor(n / 90),
      width: s.width,
      height: s.height,
      keyframes: 1 + Math.floor(n / 75),
    })
    const incoming: Record<SessionId, ShareStats> = {}
    for (const session of this.watching) {
      const share = this.users.get(session)?.screenShare
      if (share) incoming[session] = { ...stats(session, share), layer: 0 }
    }
    const ls = this.localShare
    if (ls.phase !== 'live') return { incoming }
    const out = stats(FAKE_SELF_SESSION, ls)
    out.layers = [{ width: ls.width, height: ls.height, fps: out.fps, bitrate: out.bitrate, paused: false }]
    return { outgoing: out, incoming }
  }

  private cameraStatsNow(): { outgoing?: ShareStats; incoming: Record<SessionId, ShareStats> } {
    const n = this.shareFrames
    const incoming: Record<SessionId, ShareStats> = {}
    for (const [session, cap] of this.camWatching) {
      const cam = this.users.get(session)?.camera
      if (!cam) continue
      const layer = cap.maxShortSide > 0 && cap.maxShortSide < Math.min(cam.width, cam.height) && cam.layers.length > 1 ? 1 : 0
      const l = cam.layers[layer]!
      incoming[session] = { session, fps: 28 + (n % 3), bitrate: l.bitrate * 0.9, dropped: 0, width: l.width, height: l.height, keyframes: 1 + Math.floor(n / 60), layer }
    }
    const lc = this.localCam
    if (lc.phase !== 'live') return { incoming }
    const out: ShareStats = { session: FAKE_SELF_SESSION, fps: 29 + (n % 2), bitrate: 1_400_000, dropped: 0, width: lc.width, height: lc.height, keyframes: 1 + Math.floor(n / 60) }
    out.layers = [{ width: lc.width, height: lc.height, fps: out.fps, bitrate: out.bitrate, paused: false }]
    return { outgoing: out, incoming }
  }

  /** Announce your camera to the (fake) server and go live. */
  private announceCamera(): { ok: true } | { ok: false; error: string } {
    const box = { auto: [1280, 720, 30], high: [1280, 720, 30], mid: [960, 540, 30], low: [640, 360, 30], verylow: [320, 180, 15] }[this.camQuality]
    const [width, height, framerate] = box as [number, number, number]
    const layers = width >= 640 ? [{ width, height, bitrate: 1_500_000 }, { width: width / 2, height: height / 2, bitrate: 500_000 }] : [{ width, height, bitrate: 150_000 }]
    const r = this.apply({ type: 'cameraStart', codec: 'vp09.00.10.08', width, height, framerate, layers, temporalLayers: 3 })
    if (!r.ok) {
      this.endPreview()
      this.setLocalCamera({ phase: 'idle', error: r.error.message })
      return { ok: false, error: r.error.message }
    }
    const shareId = (r.value as { shareId: number }).shareId
    this.setLocalCamera({ phase: 'live', shareId, width, height, framerate, quality: this.camQuality, device: this.camDevice || 'fake-camera' })
    this.ensureShareLoop()
    return { ok: true }
  }

  /** The fake server applies the wanted cameras (live ones in your channel), like the real engine's batches. */
  private applyCameraWatch() {
    if (this.current.phase !== 'connected') return
    const me = this.users.get(FAKE_SELF_SESSION)
    const subs: { session: SessionId; watch: boolean; cap?: CameraViewCap }[] = []
    const want = new Map(this.camWanted.map((e) => [e.session, e.cap]))
    for (const s of this.camWatching.keys()) if (!want.has(s)) subs.push({ session: s, watch: false })
    for (const [s, cap] of want) {
      const u = this.users.get(s)
      if (!u?.camera || u.channel !== me?.channel || s === FAKE_SELF_SESSION) continue
      const cur = this.camWatching.get(s)
      if (cur && cur.maxShortSide === cap.maxShortSide && cur.maxFps === cap.maxFps && cur.maxBitrate === cap.maxBitrate) continue
      subs.push({ session: s, watch: true, cap })
    }
    if (subs.length > 0) this.apply({ type: 'cameraWatch', subscriptions: subs })
  }

  private setLocalCamera(s: LocalCameraState) {
    this.localCam = s
    this.emit('localCamera', s)
  }

  /** A canvas stream of a moving test picture for the self preview (where there is a document). */
  private openPreview() {
    this.endPreview()
    // Compiled for the worker too: the DOM is reached through globalThis.
    type Canvas = { width: number; height: number; getContext(k: '2d'): OffscreenCanvasRenderingContext2D | null; captureStream?: (fps: number) => CameraPreviewStream & { getTracks(): { stop(): void }[] } }
    const doc = (globalThis as { document?: { createElement(t: 'canvas'): Canvas } }).document
    if (!doc) return
    const c = doc.createElement('canvas')
    c.width = 640
    c.height = 360
    if (typeof c.captureStream !== 'function') return
    const stream = c.captureStream(15)
    let frame = 0
    let on = true
    const draw = () => {
      if (!on) return
      drawFace(c.getContext('2d'), 640, 360, 'You', frame++)
      setTimeout(draw, 66)
    }
    draw()
    this.camPreview = {
      stream,
      stop: () => {
        on = false
        for (const t of stream.getTracks()) t.stop()
      },
    }
  }

  private endPreview() {
    this.camPreview?.stop()
    this.camPreview = null
  }

  private setStatus(s: ConnectionStatus) {
    this.current = s
    this.emit('status', s)
  }

  private emitEvent(e: ServerEvent) {
    this.emit('event', e)
  }

  private emit<K extends keyof EngineEvents>(k: K, e: EngineEvents[K]) {
    for (const f of [...(this.listeners[k] as Set<(e: EngineEvents[K]) => void>)]) f(e)
  }

  private later(ms: number, f: () => void) {
    const h = this.opts.setTimeout(() => {
      this.timers.delete(h)
      if (!this.disposed) f()
    }, ms)
    this.timers.add(h)
  }

  private clearTimers() {
    for (const h of this.timers) this.opts.clearTimeout(h)
    this.timers.clear()
    this.shareLoop = false
  }
}

/**
 * A moving test pattern in the share's colour: diagonal stripes that scroll,
 * a sweeping bar and the frame number, so a check can tell a live picture
 * from a frozen or blank one. Main thread, into the transferred canvas.
 */
function drawTestPattern(canvas: OffscreenCanvas, share: ScreenShareInfo, name: string, frame: number) {
  if (canvas.width !== share.width || canvas.height !== share.height) {
    canvas.width = share.width
    canvas.height = share.height
  }
  const g = canvas.getContext('2d')
  if (!g) return
  const { width: w, height: h } = canvas
  // Blue to magenta: never the speaking green.
  const hue = 200 + ((share.shareId * 47) % 120)
  g.fillStyle = `hsl(${hue} 45% 22%)`
  g.fillRect(0, 0, w, h)
  g.fillStyle = `hsl(${hue} 55% 32%)`
  const step = 80
  const shift = (frame * 6) % (step * 2)
  for (let x = -h - step * 2 + shift; x < w; x += step * 2) {
    g.beginPath()
    g.moveTo(x, h)
    g.lineTo(x + step, h)
    g.lineTo(x + step + h, 0)
    g.lineTo(x + h, 0)
    g.fill()
  }
  const bar = ((frame * 12) % (w + 200)) - 200
  g.fillStyle = 'rgb(255 255 255 / 0.85)'
  g.fillRect(bar, h * 0.42, 200, h * 0.16)
  g.fillStyle = '#fff'
  g.font = `600 ${Math.round(h / 14)}px system-ui, sans-serif`
  g.fillText(`${name}'s screen`, w * 0.05, h * 0.16)
  g.font = `${Math.round(h / 22)}px ui-monospace, monospace`
  g.fillText(`frame ${frame} · ${share.width}×${share.height}`, w * 0.05, h * 0.9)
}

/** A stand-in for a webcam picture: a head and shoulders that bob, on a warm backdrop, with the name and frame number. */
function drawFace(g: OffscreenCanvasRenderingContext2D | null, w: number, h: number, name: string, frame: number) {
  if (!g) return
  let hue = 0
  for (const ch of name) hue = (hue * 31 + ch.charCodeAt(0)) % 360
  const bg = g.createLinearGradient(0, 0, w, h)
  bg.addColorStop(0, `hsl(${hue}, 35%, 32%)`)
  bg.addColorStop(1, `hsl(${(hue + 40) % 360}, 30%, 18%)`)
  g.fillStyle = bg
  g.fillRect(0, 0, w, h)
  const bob = Math.sin(frame / 6) * h * 0.02
  const cx = w / 2 + Math.sin(frame / 11) * w * 0.03
  g.fillStyle = `hsl(${(hue + 200) % 360}, 30%, 40%)`
  g.beginPath()
  g.ellipse(cx, h * 1.05 + bob, w * 0.28, h * 0.38, 0, 0, Math.PI * 2)
  g.fill()
  g.fillStyle = '#e0b48f'
  g.beginPath()
  g.ellipse(cx, h * 0.45 + bob, h * 0.17, h * 0.22, 0, 0, Math.PI * 2)
  g.fill()
  g.fillStyle = '#3a2a20'
  const mouth = 0.02 + 0.02 * Math.abs(Math.sin(frame / 3))
  g.fillRect(cx - h * 0.05, h * 0.53 + bob, h * 0.1, h * mouth)
  g.fillStyle = 'rgba(255,255,255,0.85)'
  g.font = `${Math.round(h * 0.06)}px sans-serif`
  g.fillText(`${name} · ${frame}`, w * 0.04, h * 0.94)
}

/** A watched fake camera: drawFace at the camera's declared size. */
function drawCameraPattern(canvas: OffscreenCanvas, cam: CameraInfo, name: string, frame: number) {
  if (canvas.width !== cam.width || canvas.height !== cam.height) {
    canvas.width = cam.width
    canvas.height = cam.height
  }
  drawFace(canvas.getContext('2d'), cam.width, cam.height, name, frame)
}
