import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatLine, User } from '../contracts/domain'
import { appStore } from '../state/app'
import { initialState, type AppState } from '../state/reducer'
import { TalkingStore } from '../state/talking'
import { DEFAULT_SETTINGS } from '../settings/schema'
import { settingsStore } from '../settings/store'
import type { DesktopStatus, NeoDesktop, PushToTalkKeyResult } from './bridge'
import { desktopStatus, globalPttHint, globalPttStore, startDesktop, statusSender, UnreadCounter, wantedPttKey } from './controller'

const user = (over: Partial<User> = {}): User => ({
  session: 1,
  name: 'me',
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
  ...over,
})

const connected = (me: Partial<User> = {}): AppState => ({
  ...initialState,
  status: { phase: 'connected', session: 1 },
  session: 1,
  users: new Map([[1, user(me)]]),
})

let seq = 0
const line = (over: Partial<ChatLine> = {}): ChatLine => ({ id: ++seq, from: 'bob', fromSession: 2, text: 'hi', scope: 'channel', at: 0, ...over })

describe('desktopStatus', () => {
  it('reads your mute, deafen and talking, the server’s included; nothing while not connected', () => {
    const silent = () => false
    expect(desktopStatus(initialState, silent)).toEqual({ connected: false, muted: false, deafened: false, talking: false })
    expect(desktopStatus(connected(), () => true)).toEqual({ connected: true, muted: false, deafened: false, talking: true })
    expect(desktopStatus(connected({ selfMute: true }), silent).muted).toBe(true)
    expect(desktopStatus(connected({ mute: true }), silent).muted).toBe(true)
    expect(desktopStatus(connected({ selfDeaf: true }), silent)).toEqual({ connected: true, muted: true, deafened: true, talking: false })
    expect(desktopStatus({ ...connected(), status: { phase: 'reconnecting', attempt: 1, retryAt: 0, lastError: { code: 'unreachable', message: '', retriable: true } } } as AppState, () => true).connected).toBe(false)
  })
})

describe('statusSender', () => {
  it('sends only on a change', () => {
    const sent: DesktopStatus[] = []
    const send = statusSender((s) => sent.push(s))
    const s = { connected: true, muted: false, deafened: false, talking: false }
    send(s)
    send({ ...s })
    send({ ...s, talking: true })
    send({ ...s, talking: true })
    send(s)
    expect(sent.map((x) => x.talking)).toEqual([false, true, false])
  })
})

describe('UnreadCounter', () => {
  it('counts others’ lines that arrive while away, and clears once', () => {
    const sent: number[] = []
    const old = [line(), line()]
    const c = new UnreadCounter((n) => sent.push(n), old[1]!.id)
    let chat: ChatLine[] = [...old]
    // Present: nothing counted.
    chat = [...chat, line()]
    c.update(chat, 1, false)
    // Away: two from others, one of yours, one system notice.
    chat = [...chat, line(), line({ fromSession: 1 }), line({ scope: 'system', fromSession: 0 }), line({ scope: 'direct' })]
    c.update(chat, 1, true)
    // The same chat again counts nothing more.
    c.update(chat, 1, true)
    expect(c.unread()).toBe(2)
    c.clear()
    c.clear()
    expect(sent).toEqual([2, 0])
  })

  it('keeps counting when the chat is trimmed at its cap', () => {
    const sent: number[] = []
    const c = new UnreadCounter((n) => sent.push(n))
    const a = line()
    c.update([a], 1, true)
    c.update([line(), line()], 1, true)
    expect(sent).toEqual([1, 3])
  })
})

describe('wantedPttKey and the hint', () => {
  it('registers only in a push-to-talk mode, with a key, while a session is up', () => {
    const s = { ...DEFAULT_SETTINGS, micMode: 'ptt' as const, globalPttKey: 'F13' }
    expect(wantedPttKey(s, 'connected')).toBe('F13')
    expect(wantedPttKey(s, 'reconnecting')).toBe('F13')
    expect(wantedPttKey(s, 'idle')).toBe('')
    expect(wantedPttKey({ ...s, micMode: 'vad' }, 'connected')).toBe('')
    expect(wantedPttKey({ ...s, globalPttKey: '' }, 'connected')).toBe('')
  })

  it('says hold, toggle (Wayland) or why not', () => {
    expect(globalPttHint({ key: 'F13', phase: 'ok', mode: 'hold' }, 'F13', 'linux')).toEqual({
      text: 'Hold F13 in any app to transmit, even when this window is not in front.',
      warn: false,
    })
    expect(globalPttHint({ key: 'F13', phase: 'ok', mode: 'toggle' }, 'F13', 'linux').text).toMatch(/^Wayland: toggles instead of hold\. Press F13/)
    expect(globalPttHint({ key: 'F13', phase: 'error', error: 'Taken by another app.' }, 'F13', 'win32')).toEqual({
      text: 'F13 cannot be used: Taken by another app. Choose another key.',
      warn: true,
    })
    expect(globalPttHint({ key: 'F13', phase: 'pending' }, 'F13', 'linux').text).toBe('Setting up F13…')
    expect(globalPttHint({ key: 'Space', phase: 'ok', mode: 'hold' }, 'Space', 'linux').warn).toBe(true)
    expect(globalPttHint({ key: '', phase: 'off' }, '', 'linux').text).toMatch(/^None\./)
  })
})

describe('startDesktop', () => {
  afterEach(() => {
    appStore.set(initialState)
    settingsStore.set({ ...DEFAULT_SETTINGS })
  })

  function bridge(answer: (acc: string | null) => PushToTalkKeyResult = () => ({ ok: true, mode: 'hold' })) {
    const calls = { status: [] as DesktopStatus[], badge: [] as number[], key: [] as (string | null)[] }
    const resolvers: (() => void)[] = []
    const b: NeoDesktop = {
      version: 'test',
      platform: 'linux',
      onPushToTalk: () => () => undefined,
      setPushToTalkKey: (acc) => {
        calls.key.push(acc)
        return new Promise((r) => resolvers.push(() => r(answer(acc))))
      },
      setBadge: (n) => calls.badge.push(n),
      setStatus: (s) => calls.status.push(s),
      switchServer: vi.fn(),
    }
    return { b, calls, answerAll: async () => (resolvers.splice(0).forEach((r) => r()), await Promise.resolve(), await Promise.resolve()) }
  }

  function env(away = true) {
    const state = { away, back: () => undefined as void }
    return {
      state,
      env: {
        away: () => state.away,
        onBack: (f: () => void) => {
          state.back = f
          return () => undefined
        },
        talking: new TalkingStore(),
      },
    }
  }

  it('status on every real change only, talking included', () => {
    const { b, calls } = bridge()
    const e = env()
    const stop = startDesktop(b, e.env)
    appStore.set(connected())
    appStore.set({ ...appStore.get() }) // nothing the tray shows changed
    e.env.talking.set(1, true)
    e.env.talking.set(2, true) // someone else
    e.env.talking.set(1, false)
    appStore.set(connected({ selfMute: true }))
    stop()
    expect(calls.status.map((s) => [s.connected, s.muted, s.talking])).toEqual([
      [false, false, false],
      [true, false, false],
      [true, false, true],
      [true, false, false],
      [true, true, false],
      [false, false, false], // stopped: the page is going away
    ])
  })

  it('sends the first status at start, not connected on leave, loss and pagehide, and again when a cached page comes back', () => {
    const { b, calls } = bridge()
    const page = { hidden: () => undefined as void, shown: () => undefined as void, detached: 0 }
    const e = env()
    const stop = startDesktop(b, {
      ...e.env,
      onPageHide: (hidden, shown) => {
        page.hidden = hidden
        page.shown = shown
        return () => void page.detached++
      },
    })
    expect(calls.status).toEqual([{ connected: false, muted: false, deafened: false, talking: false }])
    const on = () => calls.status.map((s) => s.connected)
    appStore.set(connected())
    appStore.set((s) => ({ ...s, status: { phase: 'idle' } })) // Disconnect, kicked, banned
    appStore.set(connected())
    appStore.set((s) => ({ ...s, status: { phase: 'reconnecting', attempt: 1, retryAt: 0, lastError: { code: 'network', message: 'lost', retriable: true } } as unknown as AppState['status'] }))
    appStore.set(connected())
    expect(on()).toEqual([false, true, false, true, false, true])
    page.hidden()
    expect(on()).toEqual([false, true, false, true, false, true, false])
    page.hidden() // forced: sent even when it was already said
    expect(on()).toEqual([false, true, false, true, false, true, false, false])
    page.shown() // back from the back-forward cache, still connected
    expect(on()).toEqual([false, true, false, true, false, true, false, false, true])
    stop()
    expect(on().at(-1)).toBe(false)
    expect(page.detached).toBe(1)
  })

  it('on Android: never registers a global key, only releases it, and never says pending', async () => {
    const { b, calls, answerAll } = bridge()
    const android: NeoDesktop = { ...b, platform: 'android' }
    const stop = startDesktop(android, env().env)
    settingsStore.set({ ...DEFAULT_SETTINGS, micMode: 'ptt', globalPttKey: 'F13' })
    appStore.set(connected())
    await answerAll()
    expect(globalPttStore.get()).toEqual({ key: '', phase: 'off' })
    stop()
    expect(calls.key).toEqual([null])
  })

  it('the badge counts while away and clears when you come back or leave', () => {
    const { b, calls } = bridge()
    const e = env(true)
    appStore.set({ ...connected(), chat: [line()], chatSeq: seq })
    const stop = startDesktop(b, e.env)
    const add = (l: ChatLine) => appStore.set((s) => ({ ...s, chat: [...s.chat, l], chatSeq: l.id }))
    add(line())
    add(line())
    e.state.away = false
    e.state.back()
    add(line()) // seen as it arrives
    e.state.away = true
    add(line())
    appStore.set((s) => ({ ...s, status: { phase: 'idle' } }))
    stop()
    expect(calls.badge).toEqual([0, 1, 2, 0, 1, 0])
  })

  it('registers the key only while it is wanted, shows the answer, and hands it back on stop', async () => {
    const { b, calls, answerAll } = bridge((acc) => (acc === 'Space' ? { ok: false, error: 'taken' } : { ok: true, mode: 'toggle' }))
    const stop = startDesktop(b, env().env)
    settingsStore.set({ ...DEFAULT_SETTINGS, micMode: 'ptt', globalPttKey: 'F13' })
    expect(globalPttStore.get()).toEqual({ key: '', phase: 'off' }) // not connected yet
    appStore.set(connected())
    expect(globalPttStore.get()).toEqual({ key: 'F13', phase: 'pending' })
    await answerAll()
    expect(globalPttStore.get()).toEqual({ key: 'F13', phase: 'ok', mode: 'toggle' })

    // Changed twice quickly: the older answer is dropped.
    settingsStore.set((s) => ({ ...s, globalPttKey: 'F14' }))
    settingsStore.set((s) => ({ ...s, globalPttKey: 'Space' }))
    await answerAll()
    expect(globalPttStore.get()).toEqual({ key: 'Space', phase: 'error', error: 'taken' })

    settingsStore.set((s) => ({ ...s, micMode: 'vad' }))
    settingsStore.set((s) => ({ ...s, micMode: 'ptt', globalPttKey: 'F13' }))
    stop()
    expect(calls.key).toEqual([null, 'F13', 'F14', 'Space', null, 'F13', null])
    expect(globalPttStore.get()).toEqual({ key: '', phase: 'off' })
  })
})
