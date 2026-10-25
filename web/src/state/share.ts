// Screen sharing, as the UI sees it. Three small stores beside the app
// state, because the engine reports them apart from the roster: your own
// share's phase (engine 'localShare'), what this browser can do
// (engine.shareSupport(), asked once per engine), and the pipeline stats
// (engine 'shareStats', about once a second while sharing or watching).
//
// Who is sharing is roster state (User.screenShare); the viewer follows it:
// it closes when the watched share ends, the sharer leaves your channel or
// you move, and after a reconnect it finds the sharer again by fingerprint
// (sessions are renumbered) and watches again with a fresh canvas, or closes
// and opens again when that sharer's share comes back (REWATCH_GRACE_MS).
// Your own share is restarted by the engine after a reconnect when the
// capture is still live; the UI only ever shows it live when both the engine
// (localShare 'live') and the server (your User.screenShare) say so, so a
// share that did not survive a reconnect is never left marked live.
//
// The share mode (high quality at 5 fps, or fast at 30) is a setting: chosen
// before a share and switched mid-share, which starts the share again in the
// engine (viewers keep watching).

import { Perm, type SessionId, type User } from '../contracts/domain'
import type { LocalShareState, ShareMode, ShareStats, ShareSupport } from '../contracts/engine'
import { toast, toastResult } from '../components/Toast'
import type { AppEngine } from '../engineFactory'
import { shareVolumes, volumeKey } from '../settings/localVolumes'
import { setSetting, settingsStore } from '../settings/store'
import { appStore, can, selfUser } from './app'
import type { AppState } from './reducer'
import { createStore, useStore } from './store'
import { setUi, uiStore } from './ui'

export interface ShareStatsState {
  outgoing?: ShareStats
  incoming: Readonly<Record<SessionId, ShareStats>>
}

export const localShareStore = createStore<LocalShareState>({ phase: 'idle' })
export const shareSupportStore = createStore<ShareSupport | null>(null)
export const shareStatsStore = createStore<ShareStatsState>({ incoming: {} })

export const useLocalShare = (): LocalShareState => useStore(localShareStore, (s) => s)
export const useShareSupport = (): ShareSupport | null => useStore(shareSupportStore, (s) => s)
export const useShareStats = (session: SessionId): ShareStats | null =>
  useStore(shareStatsStore, (s) => s.incoming[session] ?? null)

/** Your share as the voice bar shows it. */
export type OwnShare =
  | { phase: 'idle' }
  /** Picking a screen, waiting for the server, or restarting after a reconnect. */
  | { phase: 'starting' }
  | { phase: 'live'; hasAudio: boolean; audioCaptured: boolean; mode: ShareMode; framerate: number }

/** Live only when the engine and the server agree. */
export function ownShare(local: LocalShareState, self: Pick<User, 'screenShare'> | null): OwnShare {
  if (local.phase === 'idle') return { phase: 'idle' }
  if (local.phase === 'starting' || !self?.screenShare) return { phase: 'starting' }
  return { phase: 'live', hasAudio: self.screenShare.hasAudio, audioCaptured: local.audioCaptured, mode: local.mode, framerate: local.framerate }
}

/** Why you cannot start a share right now, or null when you can. */
export function shareBlocker(s: AppState, support: ShareSupport | null): string | null {
  const me = selfUser(s)
  if (!me || s.status.phase !== 'connected') return 'Not connected'
  if (!s.config?.screenShare.enabled) return 'Screen sharing is turned off on this server'
  if (!support) return 'Checking whether this browser can share its screen…'
  if (!support.encode) return support.reason || 'This browser cannot encode VP9 video, so it can watch but not share'
  if (!can(s, me.channel, Perm.ScreenShare)) return 'You do not have permission to share your screen in this channel'
  return null
}

type BrowserInfo = Pick<Navigator, 'userAgent'> & { userAgentData?: { brands?: readonly { brand: string }[] } }

/**
 * Whether this browser is Chromium-based (Chrome, Edge, Brave, Opera…), the
 * engine screen sharing is built and tested on. The brands where the browser
 * reports them (secure contexts), else the user agent; Chrome on iOS
 * ("CriOS") is WebKit and is not.
 */
export function isChromium(nav: BrowserInfo | undefined = globalThis.navigator): boolean {
  if (!nav) return true
  const brands = nav.userAgentData?.brands
  if (brands) return brands.some((b) => b.brand === 'Chromium')
  return /\b(?:Chrome|Chromium)\//.test(nav.userAgent)
}

/** Why you cannot watch this user's share, or null when you can. */
export function watchBlocker(s: AppState, session: SessionId, support: ShareSupport | null): string | null {
  const me = selfUser(s)
  const u = s.users.get(session)
  if (!me || !u?.screenShare) return 'Not sharing'
  if (u.session === me.session) return 'This is your own share'
  if (u.channel !== me.channel) return 'Join their channel to watch'
  if (support && !support.decode) return support.reason || 'This browser cannot decode VP9 video'
  return null
}

/**
 * The sharer the viewer should show: the watched session if it is still
 * sharing in your channel, else (sessions renumbered by a reconnect) whoever
 * shares there under the same fingerprint, else null.
 */
export function resolveViewing(s: AppState, session: SessionId, key: string): User | null {
  const me = selfUser(s)
  if (!me) return null
  const ok = (u: User) => u.session !== me.session && u.channel === me.channel && u.screenShare !== null
  const u = s.users.get(session)
  if (u && volumeKey(u) === key && ok(u)) return u
  if (key.startsWith('session:')) return null
  for (const other of s.users.values()) if (other.fingerprint === key && ok(other)) return other
  return null
}

async function watchOrClose(engine: AppEngine, u: User): Promise<void> {
  const r = await engine.watch(u.session)
  if (r.ok) {
    engine.setShareVolume(u.session, shareVolumes.get(volumeKey(u)))
    return
  }
  toastResult(r, `Watching ${u.name}’s screen`)
  if (uiStore.get().viewing === u.session) setUi({ viewing: null, viewingKey: '' })
}

/**
 * After a reconnect the sharer is usually back before their share is (their
 * engine restarts it only once they are connected again), so a viewer that
 * finds nobody to show waits this long for the share under the same
 * fingerprint and then opens on it again.
 */
export const REWATCH_GRACE_MS = 30_000
let rewatch: { key: string; until: number } | null = null

/** Open the viewer on a sharer (replacing whatever it showed). */
export function startWatching(engine: AppEngine, session: SessionId): void {
  rewatch = null
  const s = appStore.get()
  const u = s.users.get(session)
  const blocked = watchBlocker(s, session, shareSupportStore.get())
  if (!u || blocked) {
    if (blocked) toast(blocked)
    return
  }
  const ui = uiStore.get()
  if (ui.viewing === session) return
  if (ui.viewing !== null) engine.unwatch(ui.viewing)
  setUi({ viewing: session, viewingKey: volumeKey(u), viewerEpoch: ui.viewerEpoch + 1, view: 'conversation' })
  void watchOrClose(engine, u)
}

export function stopWatching(engine: AppEngine): void {
  rewatch = null
  const v = uiStore.get().viewing
  if (v === null) return
  engine.unwatch(v)
  setUi({ viewing: null, viewingKey: '' })
}

/**
 * Keep the viewer on a share that exists (state/bind.ts calls this on every
 * roster change, and with resync after a sync, when the engine has dropped
 * every subscription and the old canvas with them).
 */
export function followViewer(engine: AppEngine, resync = false): void {
  const ui = uiStore.get()
  if (ui.viewing === null) {
    if (!rewatch) return
    if (Date.now() > rewatch.until) {
      rewatch = null
      return
    }
    const back = resolveViewing(appStore.get(), -1, rewatch.key)
    if (back) startWatching(engine, back.session)
    return
  }
  const target = resolveViewing(appStore.get(), ui.viewing, ui.viewingKey)
  if (!target) {
    if (!resync) engine.unwatch(ui.viewing)
    else if (!ui.viewingKey.startsWith('session:')) rewatch = { key: ui.viewingKey, until: Date.now() + REWATCH_GRACE_MS }
    setUi({ viewing: null, viewingKey: '' })
    return
  }
  if (target.session === ui.viewing && !resync) return
  setUi({ viewing: target.session, viewerEpoch: ui.viewerEpoch + 1 })
  void watchOrClose(engine, target)
}

/** The share modes as the UI names them: a label and a one-line hint. */
export const SHARE_MODE_INFO: Record<ShareMode, { label: string; short: string; hint: string }> = {
  quality: { label: 'High quality', short: 'HQ', hint: 'Sharpest text and detail, up to 5 fps. For code, documents and slides.' },
  fast: { label: 'Fast', short: 'Fast', hint: 'Smooth, steady 30 fps. For video, scrolling and games.' },
}

/** Start sharing; the Share audio and mode choices come from settings. */
export async function startSharing(engine: AppEngine): Promise<void> {
  const s = settingsStore.get()
  const r = await engine.startShare({ audio: s.shareAudio, mode: s.shareMode })
  if (!r.ok) toast(`Could not share your screen: ${r.error}`, { kind: 'error' })
}

/**
 * Remember the mode; while sharing, switch the share to it (the engine
 * starts it again, viewers keep watching).
 */
export async function setSharingMode(engine: AppEngine, mode: ShareMode): Promise<void> {
  setSetting('shareMode', mode)
  const l = localShareStore.get()
  if (l.phase !== 'live' || l.mode === mode) return
  const r = await engine.setShareMode(mode)
  if (!r.ok) toast(`Could not switch to ${SHARE_MODE_INFO[mode].label}: ${r.error}`, { kind: 'error' })
}

export function stopSharing(engine: AppEngine): void {
  engine.stopShare()
}

export async function setSharingAudio(engine: AppEngine, on: boolean): Promise<void> {
  const r = await engine.setShareAudio(on)
  toastResult(r, on ? 'Turning share audio on' : 'Turning share audio off')
}

/** Back on the join screen: nothing is shared or watched. */
export function resetShares(): void {
  rewatch = null
  localShareStore.set({ phase: 'idle' })
  shareStatsStore.set({ incoming: {} })
  if (uiStore.get().viewing !== null) setUi({ viewing: null, viewingKey: '' })
}
