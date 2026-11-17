// window.mumbleNeo: the page's public API for games, overlays and plugins
// (contracts/api.ts PublicApi). A browser cannot read a game's memory, so
// positional audio and plugin data come in through here, either as direct
// calls (same page, or an extension's content script) or as postMessage from
// an allowlisted origin (an embedding page or a game running in an iframe):
//
//   { type: 'mumble-neo:setPosition', pos: {x,y,z}, forward?, up?, context?, identity? }
//   { type: 'mumble-neo:clearPosition' }
//   { type: 'mumble-neo:sendPluginData', id, data: Uint8Array | number[], to?: number[] }
//   { type: 'mumble-neo:getUsers' }        -> { type: 'mumble-neo:users', users }
//   { type: 'mumble-neo:subscribe' }       -> mumble-neo:talking / :users / :pluginData pushes
//
// Errors on the bridge come back as { type: 'mumble-neo:error', request, message }.
// Origins: same origin only unless allowedOrigins() says otherwise ('*' allows any).

import type { PublicApi } from '../contracts/api'
import type { ServerEvent, SessionId, User, Vec3, VoiceContext } from '../contracts/domain'
import type { Engine } from '../contracts/engine'

/** Plugin data payload limit (neo.proto PluginDataSend.data). */
export const MAX_PLUGIN_DATA = 1000

export interface PublicApiOptions {
  /** Origins allowed to use the postMessage bridge (default: same origin only). */
  allowedOrigins?: () => string[]
  now?: () => number
  /** Window to install on (tests). */
  win?: Window
}

/** Token bucket: `rate` per second, `burst` deep. */
export class RateLimiter {
  private tokens: number
  private last: number
  constructor(
    public rate: number,
    public burst: number,
    private readonly now: () => number,
  ) {
    this.tokens = burst
    this.last = now()
  }
  take(): boolean {
    const t = this.now()
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.last) / 1000) * this.rate)
    this.last = t
    if (this.tokens < 1) return false
    this.tokens -= 1
    return true
  }
}

/** Users as the public API sees them, kept from engine events. */
export class UserMirror {
  readonly users = new Map<SessionId, User>()
  self = 0
  pluginLimit = { rate: 4, burst: 15 }

  apply(ev: ServerEvent): boolean {
    switch (ev.kind) {
      case 'sync':
        this.users.clear()
        for (const u of ev.users) this.users.set(u.session, { ...u })
        this.self = ev.session
        if (ev.config.pluginMessageLimit > 0) {
          this.pluginLimit = { rate: ev.config.pluginMessageLimit, burst: Math.max(1, ev.config.pluginMessageBurst) }
        }
        return true
      case 'userState': {
        const d = ev.user
        const cur: User = this.users.get(d.session) ?? {
          session: d.session,
          name: '',
          channel: 0,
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
        }
        const { listeningAdd, listeningRemove, ...rest } = d
        const next: User = { ...cur, ...rest }
        if (listeningAdd || listeningRemove) {
          const set = new Set(next.listening)
          for (const c of listeningAdd ?? []) set.add(c)
          for (const c of listeningRemove ?? []) set.delete(c)
          next.listening = [...set]
        }
        this.users.set(d.session, next)
        return true
      }
      case 'userRemoved':
        return this.users.delete(ev.session)
      default:
        return false
    }
  }

  list(): User[] {
    return [...this.users.values()]
  }

  /** The session ended: nobody is there any more. */
  clear(): boolean {
    if (this.users.size === 0 && this.self === 0) return false
    this.users.clear()
    this.self = 0
    return true
  }
}

type Listener = (...a: unknown[]) => void

export interface InstalledApi {
  api: PublicApi
  uninstall(): void
}

export function createPublicApi(engine: Engine, o: PublicApiOptions = {}): InstalledApi {
  const now = o.now ?? (() => Date.now())
  const mirror = new UserMirror()
  const limiter = new RateLimiter(mirror.pluginLimit.rate, mirror.pluginLimit.burst, now)
  const listeners = { talking: new Set<Listener>(), users: new Set<Listener>() }
  const pluginListeners = new Set<(d: { id: string; from: SessionId; data: Uint8Array }) => void>()
  let context = ''
  let identity = ''

  const fire = (set: Set<Listener>, ...a: unknown[]) => {
    for (const f of [...set]) {
      try {
        f(...a)
      } catch (e) {
        console.error('mumbleNeo listener threw', e)
      }
    }
  }

  const offs = [
    engine.on('event', (ev) => {
      if (mirror.apply(ev)) {
        if (ev.kind === 'sync') {
          limiter.rate = mirror.pluginLimit.rate
          limiter.burst = mirror.pluginLimit.burst
        }
        fire(listeners.users, mirror.list())
      }
      if (ev.kind === 'pluginData') {
        const d = { id: ev.data.dataId, from: ev.data.sender, data: ev.data.data }
        for (const f of [...pluginListeners]) {
          try {
            f(d)
          } catch (e) {
            console.error('mumbleNeo plugin listener threw', e)
          }
        }
      }
    }),
    engine.on('talking', (t: { session: SessionId; on: boolean; ctx: VoiceContext }) => fire(listeners.talking, t)),
    engine.on('status', (st) => {
      if (st.phase === 'idle' && mirror.clear()) fire(listeners.users, mirror.list())
    }),
  ]

  const api: PublicApi = {
    setPosition(pos, opts = {}) {
      if (![pos?.x, pos?.y, pos?.z].every((v) => typeof v === 'number' && Number.isFinite(v))) {
        throw new TypeError('mumbleNeo.setPosition: pos must be {x, y, z} finite numbers')
      }
      if (opts.context !== undefined) context = String(opts.context)
      if (opts.identity !== undefined) identity = String(opts.identity)
      engine.setPosition({ pos: { x: pos.x, y: pos.y, z: pos.z }, context, identity })
      if (opts.forward || opts.up) engine.setOrientation(opts.forward ?? { x: 0, y: 0, z: 1 }, opts.up ?? { x: 0, y: 1, z: 0 })
    },
    clearPosition() {
      engine.setPosition(null)
    },
    sendPluginData(d) {
      if (typeof d?.id !== 'string' || d.id === '') throw new TypeError('mumbleNeo.sendPluginData: id must be a non-empty string')
      const data = d.data instanceof Uint8Array ? d.data : new Uint8Array(d.data as ArrayLike<number>)
      if (data.length > MAX_PLUGIN_DATA) throw new RangeError(`mumbleNeo.sendPluginData: data is over ${MAX_PLUGIN_DATA} bytes`)
      if (engine.status().phase !== 'connected') throw new Error('mumbleNeo.sendPluginData: not connected')
      if (!limiter.take()) throw new Error('mumbleNeo.sendPluginData: rate limited')
      let to = d.to
      if (!to) {
        const me = mirror.users.get(mirror.self)
        to = mirror.list().filter((u) => u.session !== mirror.self && me && u.channel === me.channel).map((u) => u.session)
      }
      if (to.length === 0) return
      void engine.send({ type: 'pluginData', receivers: [...to], dataId: d.id, data }).then((r) => {
        if (!r.ok) console.warn('mumbleNeo.sendPluginData:', r.error.message)
      })
    },
    onPluginData(f) {
      pluginListeners.add(f)
      return () => pluginListeners.delete(f)
    },
    getUsers() {
      return mirror.list()
    },
    on(ev, f) {
      const set = listeners[ev]
      if (!set) throw new TypeError(`mumbleNeo.on: unknown event ${String(ev)}`)
      set.add(f)
      return () => set.delete(f)
    },
  }

  // ── postMessage bridge ──
  const win = o.win ?? (typeof window !== 'undefined' ? window : undefined)
  const subscribers = new Map<MessageEventSource, () => void>()
  const allowed = (origin: string): boolean => {
    if (win && origin === win.location.origin) return true
    const list = o.allowedOrigins?.() ?? []
    return list.includes('*') || list.includes(origin)
  }
  const onMessage = (ev: MessageEvent) => {
    const m = ev.data as { type?: unknown } | null
    if (!m || typeof m.type !== 'string' || !m.type.startsWith('mumble-neo:')) return
    if (!allowed(ev.origin)) return
    const reply = (msg: unknown) => {
      const src = ev.source as { postMessage?: (m: unknown, o: string) => void } | null
      if (src?.postMessage && src !== (win as unknown)) src.postMessage(msg, ev.origin === 'null' ? '*' : ev.origin)
    }
    const req = m as Record<string, unknown>
    try {
      switch (m.type) {
        case 'mumble-neo:setPosition':
          api.setPosition(req.pos as Vec3, {
            ...(req.forward ? { forward: req.forward as Vec3 } : {}),
            ...(req.up ? { up: req.up as Vec3 } : {}),
            ...(typeof req.context === 'string' ? { context: req.context } : {}),
            ...(typeof req.identity === 'string' ? { identity: req.identity } : {}),
          })
          break
        case 'mumble-neo:clearPosition':
          api.clearPosition()
          break
        case 'mumble-neo:sendPluginData': {
          const raw = req.data
          const data = raw instanceof Uint8Array ? raw : Array.isArray(raw) ? Uint8Array.from(raw as number[]) : null
          if (!data) throw new TypeError('data must be a Uint8Array or number[]')
          api.sendPluginData({
            id: String(req.id ?? ''),
            data,
            ...(Array.isArray(req.to) ? { to: (req.to as unknown[]).map(Number) } : {}),
          })
          break
        }
        case 'mumble-neo:getUsers':
          reply({ type: 'mumble-neo:users', users: api.getUsers() })
          break
        case 'mumble-neo:subscribe': {
          const src = ev.source
          if (!src) break
          // Subscribing again (the frame reloaded or navigated to another
          // allowed origin) replaces the old subscription and its origin.
          subscribers.get(src)?.()
          const unsubscribe = () => {
            u1()
            u2()
            u3()
            if (subscribers.get(src) === unsubscribe) subscribers.delete(src)
          }
          // A closed window never unsubscribes: drop it on the next push.
          const push = (msg: unknown) => {
            if ((src as { closed?: boolean }).closed) unsubscribe()
            else reply(msg)
          }
          const u1 = api.on('talking', (t) => push({ type: 'mumble-neo:talking', ...(t as object) }))
          const u2 = api.on('users', (users) => push({ type: 'mumble-neo:users', users }))
          const u3 = api.onPluginData((d) => push({ type: 'mumble-neo:pluginData', ...d }))
          subscribers.set(src, unsubscribe)
          reply({ type: 'mumble-neo:users', users: api.getUsers() })
          break
        }
        case 'mumble-neo:unsubscribe': {
          const src = ev.source
          if (src) subscribers.get(src)?.()
          break
        }
        default:
          throw new Error(`unknown request ${m.type}`)
      }
    } catch (e) {
      reply({ type: 'mumble-neo:error', request: m.type, message: e instanceof Error ? e.message : String(e) })
    }
  }
  win?.addEventListener('message', onMessage)

  return {
    api,
    uninstall() {
      for (const off of offs) off()
      for (const u of [...subscribers.values()]) u()
      subscribers.clear()
      win?.removeEventListener('message', onMessage)
    },
  }
}

/** Install window.mumbleNeo for engine; returns the uninstall function. */
export function installPublicApi(engine: Engine, o: PublicApiOptions = {}): () => void {
  const win = o.win ?? window
  const inst = createPublicApi(engine, { ...o, win })
  win.mumbleNeo = inst.api
  return () => {
    inst.uninstall()
    if (win.mumbleNeo === inst.api) delete win.mumbleNeo
  }
}
