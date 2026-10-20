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
// Use: new FakeEngine() in the app (?fake=1), or new FakeEngine({ script:
// false, setTimeout: fake, ... }) in tests.

import type { ClientCommand, CommandReplies, CommandResult, ResultCode, ScreenShareUpdateCommand, ScreenShareWatchCommand } from './commands'
import {
  PERM_ALL,
  PERM_DEFAULT,
  ROOT_CHANNEL,
  type AclEntry,
  type AclState,
  type Ban,
  type Channel,
  type ChannelDelta,
  type ChannelId,
  type RegisteredUser,
  type ServerConfig,
  type ServerEvent,
  type SessionId,
  type User,
  type UserDelta,
  type Vec3,
  type VoiceContext,
} from './domain'
import type {
  BlobKind,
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
  ShareCanvas,
  ShareStartOptions,
  ShareSupport,
  ShareVolume,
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
export const FAKE_FINGERPRINT = 'f'.repeat(16) + '0123456789abcdef'.repeat(3)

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
  },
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

export function fakeUsers(selfName: string): User[] {
  return [
    user(FAKE_SELF_SESSION, selfName, 1, { fingerprint: FAKE_FINGERPRINT }),
    user(2, 'Alice', 1, { userId: 1, comment: 'Usually around in the evening.' }),
    user(3, 'Bob', 1, { selfMute: true }),
    user(4, 'Carol', 2, { userId: 2, prioritySpeaker: true }),
    user(5, 'Dave', 3, { selfDeaf: true, selfMute: true }),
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

function ok<C extends ClientCommand>(value: CommandReplies[C['type']]): CommandResult<C> {
  return { ok: true, value }
}

function fail<C extends ClientCommand>(code: ResultCode, message: string): CommandResult<C> {
  return { ok: false, error: { code, message } }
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
  }
  private current: ConnectionStatus = { phase: 'idle' }
  private timers = new Set<unknown>()
  private version = 0
  private channels = new Map<ChannelId, Channel>()
  private users = new Map<SessionId, User>()
  private nextChannel = 100
  private nextSession = 10
  private nextUserId = 10
  private talking = new Set<SessionId>()
  private registered: RegisteredUser[] = []
  private bans: Ban[] = []
  private acls = new Map<ChannelId, AclState>()
  private keys = [FAKE_FINGERPRINT]
  private tokens: string[] = []
  private gate: GateConfig = { mode: 'vad', thresholdDb: -45, releaseMs: 300, preRollFrames: 2 }
  private transmit: TransmitState = {}
  private local = new Map<SessionId, LocalUserSettings>()
  private scriptStep = 0
  private framesEncoded = 0
  private disposed = false
  private pendingRetry: (() => void) | null = null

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
    this.setStatus({ phase: 'idle' })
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
        if (cmd.selfDeaf) delta.selfMute = true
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
        if (cmd.message.length > FAKE_CONFIG.textMessageLength) return fail('text-too-long', 'message too long')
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
          this.bans.push({ ...(u.fingerprint ? { fingerprint: u.fingerprint } : {}), maskBits: 0, name: u.name, reason: cmd.reason ?? '', start: this.opts.now(), durationS: cmd.banDurationS ?? 0 })
        }
        this.removeUser(cmd.session, cmd.ban ? 'banned' : 'kicked', self, cmd.reason ?? '')
        return ok<typeof cmd>(undefined)
      }
      case 'banListGet':
        this.emitEvent({ kind: 'banList', bans: [...this.bans] })
        return ok<typeof cmd>([...this.bans])
      case 'banListSet':
        this.bans = [...cmd.bans]
        return ok<typeof cmd>(undefined)
      case 'register': {
        const target = cmd.session || self
        const u = this.users.get(target)
        if (!u) return fail('not-found', 'no such session')
        if (u.userId !== undefined) return fail('conflict', 'already registered')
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
        }
        this.emitEvent({ kind: 'userStats', stats })
        return ok<typeof cmd>(stats)
      }
      case 'pluginData':
        return ok<typeof cmd>(undefined)
      case 'screenShareStart':
        return ok<typeof cmd>({ shareId: 1 })
      case 'screenShareUpdate':
      case 'screenShareStop':
      case 'screenShareWatch':
        return ok<typeof cmd>(undefined)
      default: {
        const never: never = cmd
        return fail('unimplemented', `unknown command ${(never as { type: string }).type}`)
      }
    }
  }

  // ─── Engine: audio / transmit (simulated) ───────────────────────────────

  setGate(cfg: GateConfig): void {
    this.gate = { ...cfg }
  }

  setTransmit(t: TransmitState): void {
    const prev = this.transmit
    this.transmit = { ...prev, ...t }
    if (this.current.phase !== 'connected') return
    const delta: UserDelta = { session: FAKE_SELF_SESSION }
    if (t.selfMute !== undefined && t.selfMute !== prev.selfMute) delta.selfMute = t.selfMute
    if (t.selfDeaf !== undefined && t.selfDeaf !== prev.selfDeaf) {
      delta.selfDeaf = t.selfDeaf
      if (t.selfDeaf) delta.selfMute = true
    }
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

  async fetchBlob(hash: Uint8Array): Promise<Blob> {
    const hue = (hash[0] ?? 0) * 1.4
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="hsl(${hue} 60% 50%)"/></svg>`
    return new Blob([svg], { type: 'image/svg+xml' })
  }

  async putBlob(kind: BlobKind, bytes: Uint8Array, _mime: string, targetId?: number): Promise<Uint8Array> {
    const hash = await fakeHash(bytes)
    if (kind === 'avatar') this.userDelta({ session: targetId || FAKE_SELF_SESSION, avatarHash: hash }, FAKE_SELF_SESSION)
    if (kind === 'comment') this.userDelta({ session: targetId || FAKE_SELF_SESSION, commentHash: hash }, FAKE_SELF_SESSION)
    if (kind === 'description' && targetId !== undefined && this.channels.has(targetId)) {
      this.emitEvent({ kind: 'channelState', channel: { id: targetId, descriptionHash: hash }, actor: FAKE_SELF_SESSION, version: ++this.version })
    }
    return hash
  }

  // Screen sharing: placeholder until the UI lane implements it.
  async shareSupport(): Promise<ShareSupport> {
    return { encode: false, decode: false, reason: 'Screen sharing is not implemented yet.' }
  }

  async startShare(_o: ShareStartOptions): Promise<{ ok: true } | { ok: false; error: string }> {
    return { ok: false, error: 'Screen sharing is not implemented yet.' }
  }

  stopShare(): void {}

  async setShareAudio(_on: boolean): Promise<CommandResult<ScreenShareUpdateCommand>> {
    return { ok: false, error: { code: 'unimplemented', message: 'Screen sharing is not implemented yet.' } }
  }

  async watch(_session: SessionId): Promise<CommandResult<ScreenShareWatchCommand>> {
    return { ok: false, error: { code: 'unimplemented', message: 'Screen sharing is not implemented yet.' } }
  }

  unwatch(_session: SessionId): void {}

  attachShareCanvas(_session: SessionId, _canvas: ShareCanvas): void {}

  setShareVolume(_session: SessionId, _v: ShareVolume): void {}

  async getIdentity(): Promise<IdentityInfo> {
    return { fingerprint: FAKE_FINGERPRINT, created: 0 }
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
    this.bans = [{ address: '203.0.113.7', maskBits: 32, name: 'spammer', reason: 'spam', start: this.opts.now() - 3_600_000, durationS: 0 }]
    this.version = 1
    this.emitEvent({
      kind: 'sync',
      session: FAKE_SELF_SESSION,
      welcomeText: '**Welcome** to the fake server. Nothing here is real.',
      rootPermissions: this.permsFor(ROOT_CHANNEL),
      config: { ...FAKE_CONFIG },
      channels: [...this.channels.values()].map((c) => ({ ...c, links: [...c.links] })),
      users: [...this.users.values()].map((u) => ({ ...u })),
      version: this.version,
    })
    this.setStatus({ phase: 'connected', session: FAKE_SELF_SESSION })
    if (lastChannel !== undefined && lastChannel !== 1 && this.channels.get(lastChannel)?.canEnter) {
      this.userDelta({ session: FAKE_SELF_SESSION, channel: lastChannel }, FAKE_SELF_SESSION)
    }
    if (this.transmit.selfMute || this.transmit.selfDeaf) {
      this.userDelta({ session: FAKE_SELF_SESSION, selfMute: true, ...(this.transmit.selfDeaf ? { selfDeaf: true } : {}) }, FAKE_SELF_SESSION)
    }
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
      const open = this.gate.mode === 'vad' ? step % 4 < 2 : Boolean(this.transmit.pttDown)
      const db = open ? -22 - (step % 3) : -58
      if (open && !this.transmit.selfMute) this.framesEncoded += 35
      this.emit('level', { db, clip: false, open })
      this.emit('stats', this.stats(open, db))
      this.tick()
    })
  }

  private stats(open: boolean, db: number): EngineStats {
    const speakers: EngineStats['speakers'] = {}
    for (const s of this.talking) {
      speakers[s] = { framesDecoded: 50 * this.scriptStep, lost: 1, late: 0, concealedMs: 20, bufferedMs: 60, targetMs: 60, underruns: 0 }
    }
    return {
      transport: 'webtransport',
      connected: true,
      rttMs: 18,
      voiceRttMs: 17,
      datagramsSent: this.framesEncoded,
      datagramsRecv: 50 * this.scriptStep,
      framesEncoded: this.framesEncoded,
      gateOpen: open,
      inputDb: db,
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
    const { listeningAdd, listeningRemove, ...rest } = delta
    Object.assign(u, rest)
    if (listeningAdd) u.listening = [...new Set([...u.listening, ...listeningAdd])]
    if (listeningRemove) u.listening = u.listening.filter((c) => !listeningRemove.includes(c))
    this.emitEvent({ kind: 'userState', user: delta, actor, version: ++this.version })
  }

  private removeUser(session: SessionId, reason: 'left' | 'kicked' | 'banned', actor: SessionId, message: string) {
    this.users.delete(session)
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
  }
}
