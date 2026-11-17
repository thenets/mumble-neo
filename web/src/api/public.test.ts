// The window.mumbleNeo postMessage bridge: subscriber lifetime and the user
// mirror across sessions.
import { describe, expect, it } from 'vitest'
import type { ConnectionStatus, Engine, EngineEvents } from '../contracts/engine'
import type { User } from '../contracts/domain'
import { Emitter } from '../net/emitter'
import { createPublicApi } from './public'

function fakeEngine() {
  const ev = new Emitter<EngineEvents>()
  let status: ConnectionStatus = { phase: 'idle' }
  const e = {
    on: (k: keyof EngineEvents, f: (x: unknown) => void) => ev.on(k, f),
    status: () => status,
  } as unknown as Engine
  return {
    e,
    emit: <K extends keyof EngineEvents>(k: K, x: EngineEvents[K]) => {
      if (k === 'status') status = x as ConnectionStatus
      ev.emit(k, x)
    },
  }
}

const user = (session: number, name: string): User => ({
  session,
  name,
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
})

function sync(users: User[]): EngineEvents['event'] {
  return { kind: 'sync', session: users[0]!.session, users, channels: [], config: { pluginMessageLimit: 0, pluginMessageBurst: 0 } } as unknown as EngineEvents['event']
}

class FakeWin {
  readonly location = { origin: 'https://app.test' }
  private readonly listeners: ((ev: MessageEvent) => void)[] = []
  addEventListener(_t: string, f: (ev: MessageEvent) => void) {
    this.listeners.push(f)
  }
  removeEventListener() {}
  deliver(data: unknown, origin: string, source: unknown) {
    for (const f of this.listeners) f({ data, origin, source } as MessageEvent)
  }
}

class Frame {
  closed = false
  readonly got: { m: { type: string; users?: User[] }; origin: string }[] = []
  postMessage(m: { type: string }, origin: string) {
    this.got.push({ m, origin })
  }
}

describe('public API bridge', () => {
  it('drops subscribers whose window closed', () => {
    const { e, emit } = fakeEngine()
    const win = new FakeWin()
    const { uninstall } = createPublicApi(e, { win: win as unknown as Window, allowedOrigins: () => ['https://game.test'] })
    const f = new Frame()
    win.deliver({ type: 'mumble-neo:subscribe' }, 'https://game.test', f)
    f.closed = true
    const before = f.got.length
    emit('event', sync([user(1, 'me')]))
    emit('talking', { session: 1, on: true, ctx: 'normal' })
    expect(f.got.length).toBe(before)
    // A new subscription from the same (reopened) source works again.
    f.closed = false
    win.deliver({ type: 'mumble-neo:subscribe' }, 'https://game.test', f)
    emit('talking', { session: 1, on: false, ctx: 'normal' })
    expect(f.got.at(-1)?.m.type).toBe('mumble-neo:talking')
    uninstall()
  })

  it('re-subscribing after the frame navigated pushes to the new origin', () => {
    const { e, emit } = fakeEngine()
    const win = new FakeWin()
    const { uninstall } = createPublicApi(e, { win: win as unknown as Window, allowedOrigins: () => ['https://a.test', 'https://b.test'] })
    const f = new Frame()
    win.deliver({ type: 'mumble-neo:subscribe' }, 'https://a.test', f)
    win.deliver({ type: 'mumble-neo:subscribe' }, 'https://b.test', f)
    f.got.length = 0
    emit('talking', { session: 1, on: true, ctx: 'normal' })
    expect(f.got.map((g) => g.origin)).toEqual(['https://b.test']) // once, to the new origin
    uninstall()
  })

  it('forgets the users when the session ends', () => {
    const { e, emit } = fakeEngine()
    const { api, uninstall } = createPublicApi(e, { win: new FakeWin() as unknown as Window })
    const seen: User[][] = []
    api.on('users', (u) => seen.push(u as User[]))
    emit('event', sync([user(1, 'me'), user(2, 'Alice')]))
    expect(api.getUsers()).toHaveLength(2)
    emit('status', { phase: 'idle' })
    expect(api.getUsers()).toEqual([])
    expect(seen.at(-1)).toEqual([])
    uninstall()
  })
})
