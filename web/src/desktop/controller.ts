// What the page tells the desktop app, started once by App when the bridge
// is there (desktop/bridge.ts):
//
//   - setStatus: connected, muted, deafened, talking (the tray icon and its
//     menu; on Android the foreground-service notification), sent only when
//     one of the four changes; talking flips with the voice gate, so a busy
//     channel costs nothing extra. The first is sent at start, and a final
//     not-connected one on pagehide (reload, navigation, the app closing the
//     page) and on stop, so the app never keeps a stale "connected";
//   - setBadge: messages that arrived while you were away (the window
//     unfocused or hidden), your own and the page's notices not counted;
//     back to 0 when the window has focus again, and when you leave;
//   - setPushToTalkKey: the global push-to-talk key (Settings > Voice), only
//     in a push-to-talk mode and while a session is up, so the key is not
//     taken from every other app while you are not in a server. The answer
//     (hold or toggle, or why not) is in globalPttStore for Settings. Never
//     a key on Android (hasGlobalPushToTalk), only the release with null.
//
// The key's presses come back through onPushToTalk, which App feeds into the
// same hotkey controller as the in-page key (input/hotkeys.ts pushToTalk).

import type { ChatLine, SessionId, User } from '../contracts/domain'
import { appStore, selfUser } from '../state/app'
import type { AppState } from '../state/reducer'
import { createStore } from '../state/store'
import { talking, type TalkingStore } from '../state/talking'
import { settingsStore, type Settings } from '../settings/store'
import { acceleratorLabel, typesText } from './accelerator'
import { hasGlobalPushToTalk, type DesktopPlatform, type DesktopStatus, type NeoDesktop, type PushToTalkMode } from './bridge'

/* ─── status ───────────────────────────────────────────────────────────── */

/** The tray's status from the app state: your own mute and deafen, the server's included. */
export function desktopStatus(s: Pick<AppState, 'status' | 'session' | 'users'>, talkingNow: (session: SessionId) => boolean): DesktopStatus {
  const me: User | null = selfUser(s as AppState)
  const connected = s.status.phase === 'connected' && me !== null
  return {
    connected,
    muted: connected && (me.selfMute || me.mute || me.selfDeaf || me.deaf),
    deafened: connected && (me.selfDeaf || me.deaf),
    talking: connected && talkingNow(me.session),
  }
}

/** Not connected: what is sent when the page goes away. */
export const OFFLINE: DesktopStatus = Object.freeze({ connected: false, muted: false, deafened: false, talking: false })

/** A setStatus that passes a status on only when it differs from the last one sent (or when forced). */
export function statusSender(send: (s: DesktopStatus) => void): (s: DesktopStatus, force?: boolean) => void {
  let last: DesktopStatus | null = null
  return (s, force = false) => {
    if (!force && last && last.connected === s.connected && last.muted === s.muted && last.deafened === s.deafened && last.talking === s.talking) return
    last = { ...s }
    send(last)
  }
}

/* ─── badge ────────────────────────────────────────────────────────────── */

/**
 * The unread count: chat lines newer than the last one seen, counted while
 * away, not your own and not the page's (system) lines. Sends the count on
 * every change.
 */
export class UnreadCounter {
  private seen: number
  private count = 0

  constructor(
    private readonly send: (count: number) => void,
    /** The newest line id there already is (not counted). */
    seen = 0,
  ) {
    this.seen = seen
  }

  /** New lines arrived (the whole chat, newest last). */
  update(chat: readonly ChatLine[], self: SessionId | null, away: boolean): void {
    let added = 0
    for (let i = chat.length - 1; i >= 0; i--) {
      const l = chat[i]!
      if (l.id <= this.seen) break
      if (away && l.scope !== 'system' && l.fromSession !== self) added++
    }
    const newest = chat[chat.length - 1]?.id ?? this.seen
    if (newest > this.seen) this.seen = newest
    if (added) {
      this.count += added
      this.send(this.count)
    }
  }

  /** Back in the window (or out of the server): nothing unread. */
  clear(): void {
    if (this.count === 0) return
    this.count = 0
    this.send(0)
  }

  unread(): number {
    return this.count
  }
}

/* ─── the global push-to-talk key ──────────────────────────────────────── */

export interface GlobalPttState {
  /** The accelerator asked for ('' = none). */
  key: string
  /** off: none registered; pending: asked, no answer yet. */
  phase: 'off' | 'pending' | 'ok' | 'error'
  mode?: PushToTalkMode
  error?: string
}

export const globalPttStore = createStore<GlobalPttState>({ key: '', phase: 'off' })

/** The accelerator to register now: the setting, in a push-to-talk mode, while a session is up. */
export function wantedPttKey(s: Pick<Settings, 'micMode' | 'globalPttKey'>, phase: AppState['status']['phase']): string {
  if (s.micMode === 'vad' || !s.globalPttKey) return ''
  return phase === 'connected' || phase === 'reconnecting' ? s.globalPttKey : ''
}

/** Settings' hint for the global key: what the desktop app answered, or how to set one; warn: shown as a warning. */
export function globalPttHint(state: GlobalPttState, value: string, platform: DesktopPlatform): { text: string; warn: boolean } {
  if (!value) return { text: 'None. Set a key to talk while another app is in front; this window need not have focus.', warn: false }
  const label = acceleratorLabel(value, platform)
  const steals = typesText(value) ? ` While it is set, ${label} does nothing else in any app.` : ''
  if (state.key !== value || state.phase === 'pending' || state.phase === 'off') return { text: `Setting up ${label}…`, warn: false }
  if (state.phase === 'error') {
    const why = (state.error || 'the desktop app refused it').replace(/[.\s]+$/, '')
    return { text: `${label} cannot be used: ${why}. Choose another key.`, warn: true }
  }
  if (state.mode === 'toggle') {
    const why = platform === 'linux' ? 'Wayland: toggles instead of hold. ' : 'This system toggles instead of hold. '
    return { text: `${why}Press ${label} in any app to start sending, and again to stop.${steals}`, warn: Boolean(steals) }
  }
  return { text: `Hold ${label} in any app to transmit, even when this window is not in front.${steals}`, warn: Boolean(steals) }
}

/* ─── wiring ───────────────────────────────────────────────────────────── */

export interface DesktopEnv {
  /** You are away: the window is unfocused or hidden. */
  away(): boolean
  /** Calls `f` when you are back (focus, the page shown again); returns the detach. */
  onBack(f: () => void): () => void
  talking?: TalkingStore
  /**
   * Calls `hidden` on pagehide (the page is being unloaded or put in the
   * back-forward cache) and `shown` when a cached page comes back; returns the detach.
   */
  onPageHide?(hidden: () => void, shown: () => void): () => void
}

function browserEnv(): DesktopEnv {
  return {
    away: () => document.visibilityState === 'hidden' || !document.hasFocus(),
    onBack(f) {
      const back = () => {
        if (document.visibilityState === 'visible' && document.hasFocus()) f()
      }
      window.addEventListener('focus', back)
      document.addEventListener('visibilitychange', back)
      return () => {
        window.removeEventListener('focus', back)
        document.removeEventListener('visibilitychange', back)
      }
    },
    onPageHide(hidden, shown) {
      const show = (e: PageTransitionEvent) => {
        if (e.persisted) shown()
      }
      window.addEventListener('pagehide', hidden)
      window.addEventListener('pageshow', show)
      return () => {
        window.removeEventListener('pagehide', hidden)
        window.removeEventListener('pageshow', show)
      }
    },
  }
}

/** Keep the desktop app's status, badge and global key in step with the page. Returns the stop function. */
export function startDesktop(bridge: NeoDesktop, env: DesktopEnv = browserEnv()): () => void {
  const talkingStore = env.talking ?? talking
  const offs: (() => void)[] = []

  const sendStatus = statusSender((s) => bridge.setStatus(s))
  const status = () => sendStatus(desktopStatus(appStore.get(), (session) => talkingStore.get(session) !== null))

  const unread = new UnreadCounter((n) => bridge.setBadge(n), appStore.get().chatSeq)
  let chat = appStore.get().chat
  const badge = () => {
    const s = appStore.get()
    if (s.status.phase === 'idle') unread.clear()
    if (s.chat === chat) return
    chat = s.chat
    unread.update(chat, s.session, env.away())
  }

  const globalKey = hasGlobalPushToTalk(bridge)
  // Each change of the wanted key asks once; an answer to an older ask is dropped.
  let asked: string | null = null
  let seq = 0
  const register = () => {
    const key = globalKey ? wantedPttKey(settingsStore.get(), appStore.get().status.phase) : ''
    if (key === asked) return
    asked = key
    const mine = ++seq
    globalPttStore.set(key ? { key, phase: 'pending' } : { key: '', phase: 'off' })
    void bridge.setPushToTalkKey(key || null).then((r) => {
      if (mine !== seq || !key) return
      globalPttStore.set(r.ok ? { key, phase: 'ok', ...(r.mode ? { mode: r.mode } : {}) } : { key, phase: 'error', error: r.error ?? 'The desktop app could not use this key.' })
    })
  }

  offs.push(
    appStore.subscribe(() => {
      status()
      badge()
      register()
    }),
    talkingStore.subscribeAll(status),
    settingsStore.subscribe(register),
    env.onBack(() => unread.clear()),
    env.onPageHide?.(
      () => sendStatus(OFFLINE, true),
      () => status(),
    ) ?? (() => undefined),
  )
  status()
  register()
  bridge.setBadge(0)

  return () => {
    for (const off of offs) off()
    sendStatus(OFFLINE)
    // Hand the key back to the other apps.
    if (asked) {
      seq++
      void bridge.setPushToTalkKey(null)
    }
    globalPttStore.set({ key: '', phase: 'off' })
  }
}
