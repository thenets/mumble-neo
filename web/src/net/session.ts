// The connection state machine (docs/protocol.md sections 2-4, the plan's
// "Connection states"):
//
//   idle → fetching-info → connecting → authenticating → syncing → connected
//                                                              ↘ reconnecting ↺
//
// - Any failure before the first sync returns to idle{error} (the join form
//   shows error.field).
// - After a sync, losing the session schedules a reconnect with backoff
//   min(500·2^n, 15000) ms ±20 % jitter; fatal errors (isFatal) go to idle.
// - /api/v1/info is fetched again on every attempt (the QUIC cert rotates).
// - Each successful (re)connect emits a fresh 'sync' snapshot; there is no
//   resume, so the engine resets its state and re-applies its own settings.
// - Ping every 5 s (control Ping with datagram stats + a ping datagram);
//   3 unanswered pings count as a lost session.
// - request() correlates req ids with the typed reply or Result.
// - Screen sharing (section 9): Hello carries the "screen-share-v2"
//   capability, share audio rides datagram type 2 (or the fallback stream
//   when too big), and 0x14 video streams surface as 'videoStream'.
// - Camera video (section 12): "camera-v1" when the engine says the browser
//   can do it; 0x15 streams surface as 'videoStream' too (kind 0x15).
//
// No DOM: runs in the engine Worker.

import { create, fromBinary, type MessageInitShape } from '@bufbuild/protobuf'
import { RESULT_CODES, type CommandError } from '../contracts/commands'
import type { ConnectOptions, ConnectionStatus, TransportPath } from '../contracts/engine'
import { CLOSE_REMOVE_BASE, errorFromClose, errorFromReject, isFatal, type ClientError } from '../contracts/errors'
import {
  DGRAM_TYPE_PING,
  DGRAM_TYPE_SHARE_AUDIO,
  DGRAM_TYPE_VOICE,
  MAX_VOICE_DATAGRAM,
  datagramType,
  decodePing,
  decodeServerShareAudio,
  decodeServerVoice,
  encodeClientShareAudio,
  encodeClientVoice,
  encodePing,
  type IncomingVoice,
  type OutgoingVoice,
  type ShareAudioFrame,
} from './datagram'
import { Emitter } from './emitter'
import { FrameError, encodeMessageFrame } from './framing'
import { NetError, fetchInfo as defaultFetchInfo, type ServerInfo } from './info'
import { CHALLENGE_BYTES, SERVER_ID_BYTES, authTranscript, type Identity } from './identity'
import {
  AuthenticateSchema,
  ClientMessageSchema,
  Code,
  KeyType,
  ServerMessageSchema,
  type ChannelState,
  type ClientMessage,
  type Pong,
  type ServerConfig,
  type ServerMessage,
  type ServerSync,
  type UserState,
} from './proto/gen/neo/v1/neo_pb'
import { dialServer } from './dial'
import { VIDEO_RESET_ENDED, type Dialer, type Transport, type VideoRecvStream, type VideoSendStream } from './transport'

/** 2: version 1 plus end-to-end encrypted audio (docs/e2ee.md). */
export const PROTO_MAJOR = 2
export const PROTO_MINOR = 0

/** Hello.capabilities: this client speaks screen sharing (docs/protocol.md section 9). */
export const CAP_SCREEN_SHARE = 'screen-share-v2'

/** Hello.capabilities: this client sends and watches camera video (docs/protocol.md section 12). */
export const CAP_CAMERA = 'camera-v1'

/** Hello.capabilities: audio is end-to-end encrypted (diagnostics only; always so at PROTO_MAJOR 2). */
export const CAP_E2EE_AUDIO = 'e2ee-audio-v1'

/** The atomic snapshot that ends every successful (re)connect. */
export interface SyncSnapshot {
  info: ServerInfo
  config: ServerConfig
  /** Parents before children. */
  channels: ChannelState[]
  users: UserState[]
  sync: ServerSync
  /** ServerHello.server_id (agreement key announcements bind it, docs/e2ee.md). */
  serverId: Uint8Array
  /** state_version of ServerSync; deltas are strictly greater. */
  stateVersion: bigint
  /** 1 for the first connect, >1 for a reconnect. */
  attempt: number
  reconnect: boolean
}

/** Link quality, updated after every Pong / ping datagram. */
export interface LinkStats {
  /** Control Ping round trip, ms. */
  rttMs?: number
  /** Datagram ping round trip (smoothed), ms. */
  voiceRttMs?: number
  voiceRttVarMs?: number
  datagramsSent: number
  datagramsRecv: number
  /** Voice frames sent on the fallback stream. */
  fallbackSent: number
  /** Voice frames dropped under backpressure. */
  voiceDropped: number
  /** Whether the last voice frame went over the fallback stream. */
  fallbackStream: boolean
  /** Share audio frames sent (datagram or fallback) and dropped. */
  shareAudioSent: number
  shareAudioDropped: number
  /** The last Pong (server's view of your datagrams). */
  pong?: Pong
}

/** What a request resolves with (never rejects). */
export type RequestOutcome = { ok: true; reply: ServerMessage } | { ok: false; error: CommandError }

/** Events consumed by the engine. */
export interface SessionEvents {
  status: ConnectionStatus
  /** Fresh snapshot after every (re)connect. Reset state, then re-apply own settings. */
  sync: SyncSnapshot
  /** Every server message after the snapshot that is not a reply to request(). */
  message: ServerMessage
  /** A decoded s->c voice frame (from a datagram or the fallback stream). */
  voice: IncomingVoice
  /** A decoded s->c share audio frame (type 2, datagram or fallback stream). */
  shareAudio: ShareAudioFrame
  /** A s->c video stream (0x14) after its kind byte; the listener owns it (read or cancel). */
  videoStream: VideoRecvStream
  /** After each Pong. */
  link: LinkStats
}

/** ClientMessage.msg in init form, e.g. { case: 'permissionQuery', value: { channelId: 3 } }. */
export type ClientMsgInit = NonNullable<MessageInitShape<typeof ClientMessageSchema>['msg']>

export interface SessionConnectOptions extends ConnectOptions {
  /** Required here; the engine fills in location.host. */
  address: string
}

export interface SessionDeps {
  /** The browser identity (loaded once per attempt; cache it yourself). */
  identity: () => Promise<Identity>
  /**
   * This attempt's end-to-end encryption agreement key announcement
   * (Authenticate.e2ee_key, docs/e2ee.md section 2.1), made after
   * ServerHello. Without it the server refuses the join.
   */
  e2eeKey?: (identity: Identity, serverId: Uint8Array) => Promise<{ dhPublic: Uint8Array<ArrayBuffer>; signature: Uint8Array<ArrayBuffer> }>
  fetchInfo?: (address: string, signal: AbortSignal) => Promise<ServerInfo>
  dial?: Dialer
  /** Datagram quality from the engine's reorder stage, sent in Ping. */
  voiceQuality?: () => { lost: number; late: number; reordered: number }
  client?: { name?: string; version?: string; os?: string }
  /** Hello.capabilities, asked on every connect (default [CAP_SCREEN_SHARE, CAP_E2EE_AUDIO]). */
  capabilities?: string[] | (() => string[])
  /** [0,1); jitter source. */
  random?: () => number
  /** Wall clock, ms since epoch (retryAt). */
  wallNow?: () => number
  /** Monotonic clock, ms (RTTs). */
  monoNow?: () => number
  pingIntervalMs?: number
  /** Unanswered pings that count as a dead session (default 3). */
  maxMissedPings?: number
  requestTimeoutMs?: number
  /** Per handshake step (ServerHello, then the snapshot). Default 15 s. */
  handshakeTimeoutMs?: number
}

/** Backoff before reconnect n (0-based): min(500·2^n, 15000) ms ±20 %. */
export function backoffDelay(n: number, random: () => number = Math.random): number {
  const base = Math.min(500 * 2 ** Math.min(n, 30), 15000)
  return Math.round(base * (1 + (random() * 2 - 1) * 0.2))
}

const LOST: ClientError = { code: 'closed', message: 'The connection was lost.', retriable: true }

/**
 * The 'ui-outdated' error when this page's UI build (opts.uiBuild) is not
 * what the server serves (info.ui), else null. Off when either id is missing
 * and for the one id the loop guard says to ignore (opts.uiIgnore).
 */
export function uiOutdated(opts: Pick<ConnectOptions, 'uiBuild' | 'uiIgnore'>, info: Pick<ServerInfo, 'ui'>): ClientError | null {
  if (!opts.uiBuild || !info.ui || info.ui === opts.uiBuild || info.ui === opts.uiIgnore) return null
  return { code: 'ui-outdated', message: 'A new version of Mumble Neo is available. Updating…', retriable: false, uiBuild: info.ui }
}

function protocolError(message: string): ClientError {
  return { code: 'protocol-error', message, retriable: true }
}

/** Map a Result to a CommandError (code must not be OK). */
export function commandErrorFromResult(r: {
  code: number
  message: string
  permission: bigint
  channelId: number
  session: number
}): CommandError {
  const err: CommandError = { code: RESULT_CODES[r.code] ?? 'internal', message: r.message }
  if (r.permission !== 0n) err.permission = Number(r.permission)
  if (r.channelId !== 0 || r.code === Code.PERMISSION_DENIED) err.channel = r.channelId
  if (r.session !== 0) err.session = r.session
  return err
}

class Dead extends Error {
  constructor() {
    super('superseded')
  }
}

interface Pending {
  resolve: (o: RequestOutcome) => void
  timer: ReturnType<typeof setTimeout>
}

export class NetSession {
  private readonly deps: SessionDeps
  private readonly events = new Emitter<SessionEvents>()
  private current: ConnectionStatus = { phase: 'idle' }
  private lastPath: TransportPath = 'quic'
  private lastFallbackReason: string | undefined
  private opts: SessionConnectOptions | null = null
  /** Bumped whenever an attempt or session is abandoned; stale callbacks compare it. */
  private epoch = 0
  private abortCtl: AbortController | null = null
  private t: Transport | null = null
  private synced = false
  private everSynced = false
  private failures = 0
  private attemptNo = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private missedPings = 0
  private nextReq = 1
  private readonly pending = new Map<number, Pending>()
  private session = 0
  private removedError: ClientError | null = null
  private config: ServerConfig | null = null
  private stateVersion = 0n
  private stats: LinkStats = LinkStatsZero()

  constructor(deps: SessionDeps) {
    this.deps = deps
  }

  // ---- public API --------------------------------------------------------

  on<K extends keyof SessionEvents>(k: K, f: (e: SessionEvents[K]) => void): () => void {
    return this.events.on(k, f)
  }

  status(): ConnectionStatus {
    return this.current
  }

  /** The path of the live (or last) session; 'quic' before the first one. */
  path(): TransportPath {
    return this.lastPath
  }

  /** On the relay: why the live (or last) session is not on QUIC. */
  fallbackReason(): string | undefined {
    return this.lastFallbackReason
  }

  /** The live transport while connected (blobs use it), else null. */
  transport(): Transport | null {
    return this.synced ? this.t : null
  }

  /** Own session id while connected, else 0. */
  sessionId(): number {
    return this.synced ? this.session : 0
  }

  serverConfig(): ServerConfig | null {
    return this.config
  }

  lastStateVersion(): bigint {
    return this.stateVersion
  }

  linkStats(): LinkStats {
    return { ...this.stats }
  }

  /** Start connecting (no-op unless idle). */
  connect(o: SessionConnectOptions): void {
    if (this.current.phase !== 'idle' && this.current.phase !== 'unsupported') return
    this.opts = { ...o }
    this.everSynced = false
    this.failures = 0
    this.attemptNo = 0
    void this.attempt()
  }

  /** Close the session and stop reconnecting. */
  disconnect(): void {
    this.opts = null
    this.teardown(0, 'bye')
    this.clearRetry()
    if (this.current.phase !== 'idle') this.setStatus({ phase: 'idle' })
  }

  /** Skip the backoff wait while reconnecting. */
  retryNow(): void {
    if (this.current.phase !== 'reconnecting' || !this.opts) return
    this.clearRetry()
    void this.attempt()
  }

  /** The network came back or the page became visible: retry at once. */
  wake(): void {
    this.retryNow()
  }

  /** Mark the browser unsupported (compat probe failed). */
  setUnsupported(missing: string[]): void {
    this.disconnect()
    this.setStatus({ phase: 'unsupported', missing })
  }

  /** Send a request and wait for its reply; never rejects. */
  /** Hello.capabilities for this connect. */
  private capabilities(): string[] {
    const c = this.deps.capabilities
    if (c === undefined) return [CAP_SCREEN_SHARE, CAP_E2EE_AUDIO]
    return typeof c === 'function' ? c() : c
  }

  request(msg: ClientMsgInit, timeoutMs = this.deps.requestTimeoutMs ?? 10000): Promise<RequestOutcome> {
    const t = this.transport()
    if (!t) return Promise.resolve({ ok: false, error: { code: 'disconnected', message: 'Not connected.' } })
    const req = this.allocReq()
    return new Promise<RequestOutcome>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(req)) resolve({ ok: false, error: { code: 'timeout', message: 'The server did not answer.' } })
      }, timeoutMs)
      this.pending.set(req, { resolve, timer })
      if (!this.write(t, req, msg)) {
        this.settle(req, { ok: false, error: { code: 'disconnected', message: 'Not connected.' } })
      }
    })
  }

  /** Fire and forget (req 0). False when not connected. */
  send(msg: ClientMsgInit): boolean {
    const t = this.transport()
    return t ? this.write(t, 0, msg) : false
  }

  /**
   * Send a voice frame: a datagram when it fits, else the fallback stream.
   * Dropped (false) under backpressure, never queued.
   */
  sendVoice(v: OutgoingVoice): boolean {
    const t = this.transport()
    if (!t) return false
    const bytes = encodeClientVoice(v)
    let limit = Math.min(MAX_VOICE_DATAGRAM, t.maxDatagramSize)
    const cfgMax = this.config?.maxVoiceDatagram ?? 0
    if (cfgMax > 0) limit = Math.min(limit, cfgMax)
    let ok: boolean
    if (t.maxDatagramSize > 0 && bytes.length <= limit) {
      ok = t.sendDatagram(bytes)
      if (ok) this.stats.datagramsSent++
      this.stats.fallbackStream = false
    } else {
      ok = t.sendFallback(bytes)
      if (ok) this.stats.fallbackSent++
      this.stats.fallbackStream = true
    }
    if (!ok) this.stats.voiceDropped++
    return ok
  }

  /**
   * Send a share audio frame (type 2): a datagram when it fits, else the
   * fallback stream. Dropped (false) under backpressure, never queued.
   */
  sendShareAudio(v: Omit<ShareAudioFrame, 'sender'>): boolean {
    const t = this.transport()
    if (!t) return false
    const bytes = encodeClientShareAudio(v)
    const limit = Math.min(MAX_VOICE_DATAGRAM, t.maxDatagramSize)
    let ok: boolean
    if (t.maxDatagramSize > 0 && bytes.length <= limit) {
      ok = t.sendDatagram(bytes)
      if (ok) this.stats.datagramsSent++
    } else {
      ok = t.sendFallback(bytes)
    }
    if (ok) this.stats.shareAudioSent++
    else this.stats.shareAudioDropped++
    return ok
  }

  /**
   * Open a 0x04 video stream for one GOP (header includes the kind byte).
   * null when not connected. See Transport.openVideoStream.
   */
  openVideoStream(header: Uint8Array<ArrayBuffer>, budget: number): VideoSendStream | null {
    const t = this.transport()
    return t ? t.openVideoStream(header, budget) : null
  }

  /** Drop every listener (the engine is going away). */
  dispose(): void {
    this.disconnect()
    this.events.clear()
  }

  // ---- internals ---------------------------------------------------------

  private setStatus(s: ConnectionStatus): void {
    this.current = s
    this.events.emit('status', s)
  }

  private allocReq(): number {
    const r = this.nextReq
    this.nextReq = this.nextReq >= 0xffffffff ? 1 : this.nextReq + 1
    return r
  }

  private write(t: Transport, req: number, msg: ClientMsgInit): boolean {
    let frame: Uint8Array<ArrayBuffer>
    try {
      frame = encodeMessageFrame(ClientMessageSchema, create(ClientMessageSchema, { req, msg }))
    } catch {
      return false
    }
    t.control.write(frame).catch(() => undefined)
    return true
  }

  private settle(req: number, o: RequestOutcome): void {
    const p = this.pending.get(req)
    if (!p) return
    this.pending.delete(req)
    clearTimeout(p.timer)
    p.resolve(o)
  }

  private failPending(): void {
    for (const req of [...this.pending.keys()]) {
      this.settle(req, { ok: false, error: { code: 'disconnected', message: 'The connection dropped.' } })
    }
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  /** Abandon the current attempt/session (stale callbacks become no-ops). */
  private teardown(code: number, reason: string): void {
    this.epoch++
    this.abortCtl?.abort()
    this.abortCtl = null
    if (this.pingTimer !== null) clearInterval(this.pingTimer)
    this.pingTimer = null
    this.synced = false
    this.session = 0
    const t = this.t
    this.t = null
    if (t) {
      t.onDatagram(() => undefined)
      t.onVideoStream(null)
      try {
        t.control.abort()
      } catch {
        /* ignore */
      }
      t.close(code, reason)
    }
    this.failPending()
  }

  private async attempt(): Promise<void> {
    const opts = this.opts
    if (!opts) return
    this.teardown(0, '')
    const epoch = this.epoch
    const ctl = new AbortController()
    this.abortCtl = ctl
    const attempt = ++this.attemptNo
    this.removedError = null
    const alive = () => {
      if (epoch !== this.epoch) throw new Dead()
    }
    try {
      this.setStatus({ phase: 'fetching-info', attempt })
      const info = await (this.deps.fetchInfo ?? ((a, signal) => defaultFetchInfo(a, { signal })))(opts.address, ctl.signal)
      alive()
      const outdated = uiOutdated(opts, info)
      if (outdated) throw new NetError(outdated)

      this.setStatus({ phase: 'connecting', attempt })
      const only = opts.transport
      const t = await (this.deps.dial ?? ((i, signal) => dialServer(i, { ...(signal ? { signal } : {}), ...(only ? { only } : {}) })))(
        info,
        ctl.signal,
      )
      if (epoch !== this.epoch) {
        t.close(0, '')
        throw new Dead()
      }
      this.t = t
      this.lastPath = t.path
      this.lastFallbackReason = t.path === 'relay' ? t.fallbackReason : undefined
      t.onDatagram((d) => this.onDatagram(epoch, d))
      t.onVideoStream((v) => this.onVideoStream(epoch, v))
      void t.closed.then((err) => this.lost(epoch, err))

      this.setStatus({ phase: 'authenticating', attempt })
      const identity = await this.deps.identity()
      alive()
      const client = this.deps.client ?? {}
      this.write(t, 0, {
        case: 'hello',
        value: {
          protoMajor: PROTO_MAJOR,
          protoMinor: PROTO_MINOR,
          clientName: client.name ?? 'mumble-neo-web',
          clientVersion: client.version ?? '',
          os: client.os ?? '',
          maxDatagramSize: Math.min(t.maxDatagramSize, MAX_VOICE_DATAGRAM),
          capabilities: this.capabilities(),
        },
      })
      const hello = await this.readMsg(t, epoch)
      if (hello.msg.case === 'reject') throw this.rejectError(hello)
      if (hello.msg.case !== 'serverHello') throw new NetError(protocolError(`Expected ServerHello, got ${hello.msg.case}.`))
      const sh = hello.msg.value
      if (sh.protoMajor !== PROTO_MAJOR) {
        throw new NetError({ code: 'protocol-mismatch', message: 'The server speaks a different protocol version.', retriable: false })
      }
      if (sh.challenge.length !== CHALLENGE_BYTES || sh.serverId.length !== SERVER_ID_BYTES) {
        throw new NetError(protocolError('Malformed ServerHello.'))
      }
      const signature = await identity.sign(authTranscript(t.authority, sh.challenge, sh.serverId))
      alive()
      const e2eeKey = this.deps.e2eeKey ? await this.deps.e2eeKey(identity, sh.serverId) : undefined
      alive()
      this.write(t, 0, {
        case: 'authenticate',
        value: create(AuthenticateSchema, {
          keyType: KeyType.ECDSA_P256_SHA256,
          publicKeySpki: identity.spki,
          signature,
          username: opts.name,
          serverPassword: opts.password ?? '',
          tokens: opts.tokens ?? [],
          adminBootstrapToken: opts.adminToken ?? '',
          keyLinkCode: opts.linkCode ?? '',
          ...(e2eeKey ? { e2eeKey } : {}),
        }),
      })

      this.setStatus({ phase: 'syncing', attempt })
      let config: ServerConfig | null = null
      const channels: ChannelState[] = []
      const users: UserState[] = []
      const extra: ServerMessage[] = []
      for (;;) {
        const m = await this.readMsg(t, epoch)
        const c = m.msg
        if (c.case === 'reject') throw this.rejectError(m)
        if (c.case === 'serverConfig') config = c.value
        else if (c.case === 'channelState') channels.push(c.value)
        else if (c.case === 'userState') users.push(c.value)
        else if (c.case === 'serverSync') {
          if (!config) throw new NetError(protocolError('ServerSync before ServerConfig.'))
          const snap: SyncSnapshot = {
            info,
            config,
            channels,
            users,
            sync: c.value,
            serverId: sh.serverId,
            stateVersion: m.stateVersion,
            attempt,
            reconnect: this.everSynced,
          }
          this.onSynced(t, epoch, snap, extra)
          return
        } else extra.push(m)
      }
    } catch (e) {
      if (e instanceof Dead || epoch !== this.epoch) return
      const err = await this.errorFor(e)
      if (epoch !== this.epoch) return
      this.teardown(0, '')
      this.fail(err)
    }
  }

  private rejectError(m: ServerMessage): NetError {
    if (m.msg.case !== 'reject') return new NetError(protocolError('Rejected.'))
    const r = m.msg.value
    return new NetError(errorFromReject(r.reason, r.message, Number(r.banExpiresUnix)))
  }

  /** Map anything thrown during an attempt to a ClientError. */
  private async errorFor(e: unknown): Promise<ClientError> {
    if (e instanceof NetError) return e.error
    if (e instanceof FrameError) return protocolError(`Bad frame from the server (${e.kind}).`)
    if (e instanceof SessionEnded) return e.error
    return { ...LOST, message: e instanceof Error ? e.message : String(e) }
  }

  /** Next ServerMessage during the handshake, with a timeout. */
  private async readMsg(t: Transport, epoch: number): Promise<ServerMessage> {
    const timeoutMs = this.deps.handshakeTimeoutMs ?? 15000
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new NetError(protocolError('The handshake timed out.'))), timeoutMs)
    })
    try {
      const frame = await Promise.race([t.control.reader.read(), timeout])
      if (epoch !== this.epoch) throw new Dead()
      if (frame === null) throw new SessionEnded(await this.closeReason(t))
      return this.decode(frame)
    } catch (e) {
      if (e instanceof FrameError) {
        // A reset stream usually means the session closed; prefer its reason.
        throw new SessionEnded(await this.closeReason(t, protocolError(`Bad frame from the server (${e.kind}).`)))
      }
      if (e instanceof NetError || e instanceof Dead || e instanceof SessionEnded) throw e
      throw new SessionEnded(await this.closeReason(t))
    } finally {
      clearTimeout(timer)
    }
  }

  private decode(frame: Uint8Array): ServerMessage {
    try {
      return fromBinary(ServerMessageSchema, frame)
    } catch {
      throw new NetError(protocolError('Undecodable message from the server.'))
    }
  }

  /** The session close reason, waiting briefly for WebTransport.closed. */
  private closeReason(t: Transport, fallback: ClientError = LOST): Promise<ClientError> {
    if (this.removedError) return Promise.resolve(this.removedError)
    return Promise.race([t.closed, new Promise<ClientError>((r) => setTimeout(() => r(fallback), 1000))])
  }

  private onSynced(t: Transport, epoch: number, snap: SyncSnapshot, extra: ServerMessage[]): void {
    this.synced = true
    this.everSynced = true
    this.failures = 0
    this.session = snap.sync.session
    this.config = snap.config
    this.stateVersion = snap.stateVersion
    this.missedPings = 0
    this.stats = LinkStatsZero()
    // The admin bootstrap token and a key link code are one-time: this join
    // spent them, and presenting them again would get every reconnect refused.
    if (this.opts) {
      delete this.opts.adminToken
      delete this.opts.linkCode
    }
    this.setStatus({ phase: 'connected', session: snap.sync.session })
    this.events.emit('sync', snap)
    for (const m of extra) this.dispatch(m)
    this.startPing(t, epoch)
    void this.readLoop(t, epoch)
  }

  private async readLoop(t: Transport, epoch: number): Promise<void> {
    for (;;) {
      let frame: Uint8Array | null
      try {
        frame = await t.control.reader.read()
      } catch (e) {
        if (epoch !== this.epoch) return
        const fallback = e instanceof FrameError ? protocolError(`Bad frame from the server (${e.kind}).`) : LOST
        this.lost(epoch, await this.closeReason(t, fallback))
        return
      }
      if (epoch !== this.epoch) return
      if (frame === null) {
        this.lost(epoch, await this.closeReason(t))
        return
      }
      let m: ServerMessage
      try {
        m = fromBinary(ServerMessageSchema, frame)
      } catch {
        this.lost(epoch, protocolError('Undecodable message from the server.'))
        return
      }
      this.dispatch(m)
    }
  }

  private dispatch(m: ServerMessage): void {
    if (m.stateVersion > this.stateVersion) this.stateVersion = m.stateVersion
    const c = m.msg
    if (c.case === 'pong') {
      this.onPong(c.value)
      if (m.req !== 0) this.settle(m.req, { ok: true, reply: m })
      return
    }
    if (c.case === 'userRemoved' && c.value.session === this.session && this.session !== 0) {
      // Remember why we are being removed; the close that follows may be abrupt.
      this.removedError = errorFromClose(CLOSE_REMOVE_BASE + c.value.reason, c.value.message)
    }
    if (m.req !== 0 && this.pending.has(m.req)) {
      if (c.case === 'result' && c.value.code !== Code.OK) {
        this.settle(m.req, { ok: false, error: commandErrorFromResult(c.value) })
      } else {
        this.settle(m.req, { ok: true, reply: m })
      }
      return
    }
    this.events.emit('message', m)
  }

  /** A synced session (or an attempt's transport) ended. */
  private lost(epoch: number, err: ClientError): void {
    if (epoch !== this.epoch) return
    // Before sync the attempt's own error path handles it (readMsg sees EOF).
    if (!this.synced) return
    const e = this.removedError ?? err
    this.teardown(0, '')
    this.fail(e)
  }

  /** An attempt failed or a session ended with err: go idle or schedule a retry. */
  private fail(err: ClientError): void {
    if (!this.opts) return
    if (!this.everSynced || isFatal(err)) {
      this.opts = null
      this.setStatus({ phase: 'idle', error: err })
      return
    }
    const delay = backoffDelay(this.failures++, this.deps.random)
    const retryAt = (this.deps.wallNow ?? Date.now)() + delay
    this.clearRetry()
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.attempt()
    }, delay)
    this.setStatus({ phase: 'reconnecting', attempt: this.attemptNo + 1, retryAt, lastError: err })
  }

  // ---- ping / datagrams ---------------------------------------------------

  private monoNow(): number {
    return (this.deps.monoNow ?? (() => performance.now()))()
  }

  private startPing(t: Transport, epoch: number): void {
    const interval = this.deps.pingIntervalMs ?? 5000
    const maxMissed = this.deps.maxMissedPings ?? 3
    this.pingTimer = setInterval(() => {
      if (epoch !== this.epoch) return
      if (this.missedPings >= maxMissed) {
        this.lost(epoch, { code: 'closed', message: 'The server stopped responding.', retriable: true })
        return
      }
      this.missedPings++
      this.sendPing(t)
    }, interval)
  }

  private sendPing(t: Transport): void {
    const nowUs = Math.max(0, Math.round(this.monoNow() * 1000))
    const q = this.deps.voiceQuality?.() ?? { lost: 0, late: 0, reordered: 0 }
    this.write(t, this.allocReq(), {
      case: 'ping',
      value: {
        clientTimeUs: BigInt(nowUs),
        dgramRecv: this.stats.datagramsRecv >>> 0,
        dgramLost: q.lost >>> 0,
        dgramLate: q.late >>> 0,
        dgramReordered: q.reordered >>> 0,
        rttMs: this.stats.voiceRttMs ?? 0,
        rttVarMs: this.stats.voiceRttVarMs ?? 0,
      },
    })
    if (t.maxDatagramSize >= 9) t.sendDatagram(encodePing(nowUs))
  }

  private onPong(p: Pong): void {
    this.missedPings = 0
    const rtt = this.monoNow() - Number(p.clientTimeUs) / 1000
    if (rtt >= 0 && rtt < 600000) this.stats.rttMs = rtt
    this.stats.pong = p
    this.events.emit('link', this.linkStats())
  }

  private onDatagram(epoch: number, d: Uint8Array): void {
    if (epoch !== this.epoch || !this.synced) return
    const type = datagramType(d)
    if (type === DGRAM_TYPE_VOICE) {
      const v = decodeServerVoice(d)
      if (!v) return
      this.stats.datagramsRecv++
      this.events.emit('voice', v)
    } else if (type === DGRAM_TYPE_SHARE_AUDIO) {
      const a = decodeServerShareAudio(d)
      if (!a) return
      this.stats.datagramsRecv++
      this.events.emit('shareAudio', a)
    } else if (type === DGRAM_TYPE_PING) {
      const sent = decodePing(d)
      if (sent === null) return
      const r = this.monoNow() - sent / 1000
      if (r < 0 || r > 600000) return
      // RFC 6298 smoothing.
      if (this.stats.voiceRttMs === undefined) {
        this.stats.voiceRttMs = r
        this.stats.voiceRttVarMs = r / 2
      } else {
        const v = this.stats.voiceRttVarMs ?? 0
        this.stats.voiceRttVarMs = 0.75 * v + 0.25 * Math.abs(this.stats.voiceRttMs - r)
        this.stats.voiceRttMs = 0.875 * this.stats.voiceRttMs + 0.125 * r
      }
    }
  }

  private onVideoStream(epoch: number, v: VideoRecvStream): void {
    if (epoch !== this.epoch || !this.synced || !this.events.has('videoStream')) {
      v.cancel(VIDEO_RESET_ENDED)
      return
    }
    this.events.emit('videoStream', v)
  }
}

class SessionEnded extends Error {
  readonly error: ClientError
  constructor(error: ClientError) {
    super(error.message)
    this.error = error
  }
}

function LinkStatsZero(): LinkStats {
  return {
    datagramsSent: 0,
    datagramsRecv: 0,
    fallbackSent: 0,
    voiceDropped: 0,
    fallbackStream: false,
    shareAudioSent: 0,
    shareAudioDropped: 0,
  }
}

export type { ClientMessage, ServerMessage }
