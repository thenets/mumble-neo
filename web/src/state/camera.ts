// Camera video as the UI sees it (docs/protocol.md section 12). Small stores
// beside the app state, as for screen sharing: your own camera's phase
// (engine 'localCamera') and its local preview stream, what this browser can
// do (engine.cameraSupport()), the pipeline stats ('cameraStats'), and the
// grid's own state: which camera tiles are on screen and how big
// (reported by each tile), which cameras you chose to show when they do not
// show by themselves, the enlarged one, and whether the page has been hidden
// for a while.
//
// Who has a camera on is roster state (User.camera). The cameras the engine
// should receive are worked out here, whenever any of that changes
// (wantedCameras): the cameras of your channel's other users that the grid
// shows (all of them, or, with "Show cameras automatically" off, the ones
// you clicked), whose tile is in view, none while the page has been hidden
// for PAGE_HIDDEN_MS; each with the cap of "Incoming video quality" (Auto:
// from the tile's drawn size, video/cameraPlan.ts). The list goes to the
// engine (setCameraWatch) debounced, and only when it changed; the engine
// batches the CameraWatch requests itself.
//
// Your own camera is live in the UI only when the engine and the server
// agree (localCamera 'live' and your User.camera), as for a screen share.
//
// In the Android app the camera is foreground-only: the app says when it
// goes to the background (window.neoDesktop onBackground) and your camera is
// turned off there, as if you had pressed the button; voice goes on.

import { Perm, type SessionId, type User } from '../contracts/domain'
import type { CameraSupport, CameraWatchEntry, LocalCameraState, ShareStats } from '../contracts/engine'
import { toast } from '../components/Toast'
import { desktopBridge, type NeoDesktop } from '../desktop/bridge'
import type { AppEngine } from '../engineFactory'
import { setSetting, settingsStore, type Settings } from '../settings/store'
import type { CameraQualitySetting } from '../settings/schema'
import { autoShortSide, sameCap, viewCap } from '../video/cameraPlan'
import { appStore, can, selfUser } from './app'
import type { AppState } from './reducer'
import { createStore, useStore } from './store'

export interface CameraStatsState {
  outgoing?: ShareStats
  incoming: Readonly<Record<SessionId, ShareStats>>
}

/** A camera tile's report: in view or not, and its size (CSS pixels) at devicePixelRatio dpr. */
export interface TileInfo {
  visible: boolean
  width: number
  height: number
  dpr: number
}

export const localCameraStore = createStore<LocalCameraState>({ phase: 'idle' })
export const cameraSupportStore = createStore<CameraSupport | null>(null)
export const cameraStatsStore = createStore<CameraStatsState>({ incoming: {} })
/** Your camera's local stream for the self preview (never round-tripped through the server). */
export const cameraPreviewStore = createStore<MediaStream | null>(null)
export const cameraTilesStore = createStore<ReadonlyMap<SessionId, TileInfo>>(new Map())
/** Cameras you chose to show while they do not show by themselves (by session). */
export const cameraShownStore = createStore<ReadonlySet<SessionId>>(new Set())
/**
 * The enlarged camera (null: the plain grid); the page hidden long enough to
 * stop receiving; the sync epoch (tiles get new canvases after every sync:
 * the engine forgot the old ones with the session).
 */
export const cameraViewStore = createStore<{ focus: SessionId | null; pageHidden: boolean; epoch: number }>({ focus: null, pageHidden: false, epoch: 0 })

export const useLocalCamera = (): LocalCameraState => useStore(localCameraStore, (s) => s)
export const useCameraSupport = (): CameraSupport | null => useStore(cameraSupportStore, (s) => s)
export const useCameraPreview = (): MediaStream | null => useStore(cameraPreviewStore, (s) => s)
export const useCameraStats = (session: SessionId): ShareStats | null => useStore(cameraStatsStore, (s) => s.incoming[session] ?? null)
export const useCameraFocus = (): SessionId | null => useStore(cameraViewStore, (s) => s.focus)

/** The page hidden this long stops receiving cameras (they come back when it shows again). */
export const PAGE_HIDDEN_MS = 10_000
/** Changes to the wanted set reach the engine after this long without another. */
export const WATCH_DEBOUNCE_MS = 250
/** Auto's cap for a tile that has not reported its size yet. */
export const UNMEASURED_SHORT_SIDE = 360

/** Your camera as the voice bar shows it. */
export type OwnCamera = { phase: 'idle' } | { phase: 'starting' } | { phase: 'live'; width: number; height: number; framerate: number }

/** Live only when the engine and the server agree. */
export function ownCamera(local: LocalCameraState, self: Pick<User, 'camera'> | null): OwnCamera {
  if (local.phase === 'idle') return { phase: 'idle' }
  if (local.phase === 'starting' || !self?.camera) return { phase: 'starting' }
  return { phase: 'live', width: local.width, height: local.height, framerate: local.framerate }
}

/** Why you cannot turn your camera on right now, or null when you can. */
export function cameraBlocker(s: AppState, support: CameraSupport | null): string | null {
  const me = selfUser(s)
  if (!me || s.status.phase !== 'connected') return 'Not connected'
  if (!s.config?.camera.enabled) return 'Cameras are turned off on this server'
  if (!support) return 'Checking whether this browser can send video…'
  if (!support.encode) return support.reason || 'This browser cannot send camera video'
  if (!can(s, me.channel, Perm.Camera)) return 'You do not have permission to share your camera in this channel'
  return null
}

/** The other users of your channel with their camera on, by name. */
export function channelCameras(s: AppState): User[] {
  const me = selfUser(s)
  if (!me) return []
  return [...s.users.values()]
    .filter((u) => u.session !== me.session && u.channel === me.channel && u.camera !== null)
    .sort((a, b) => a.name.localeCompare(b.name) || a.session - b.session)
}

/** The cameras the grid shows: all of your channel's, or only the ones you chose when they do not show by themselves. */
export function gridCameras(s: AppState, autoShow: boolean, shown: ReadonlySet<SessionId>): User[] {
  const all = channelCameras(s)
  return autoShow ? all : all.filter((u) => shown.has(u.session))
}

export interface WantedInputs {
  autoShow: boolean
  shown: ReadonlySet<SessionId>
  tiles: ReadonlyMap<SessionId, TileInfo>
  viewQuality: CameraQualitySetting
  pageHidden: boolean
  /** Whether this browser can decode camera video (false: nothing is received). */
  decode: boolean
}

/** The cameras to receive and their caps (see the header). */
export function wantedCameras(s: AppState, o: WantedInputs): CameraWatchEntry[] {
  if (o.pageHidden || !o.decode || s.status.phase !== 'connected') return []
  const out: CameraWatchEntry[] = []
  for (const u of gridCameras(s, o.autoShow, o.shown)) {
    const t = o.tiles.get(u.session)
    if (t && !t.visible) continue
    const cam = u.camera!
    const short = t && t.width > 0 && t.height > 0 ? autoShortSide(t.width, t.height, t.dpr, cam.width, cam.height) : UNMEASURED_SHORT_SIDE
    out.push({ session: u.session, cap: viewCap(o.viewQuality, short) })
  }
  return out
}

export function sameWanted(a: readonly CameraWatchEntry[], b: readonly CameraWatchEntry[]): boolean {
  return a.length === b.length && a.every((e, i) => e.session === b[i]!.session && sameCap(e.cap, b[i]!.cap))
}

// ─── actions ─────────────────────────────────────────────────────────────────

/** Turn your camera on with the device and quality from settings. */
export async function startCamera(engine: AppEngine): Promise<void> {
  const s = settingsStore.get()
  const r = await engine.startCamera({ device: s.cameraDeviceId, quality: s.cameraQuality })
  if (!r.ok) toast(`Could not turn your camera on: ${r.error}`, { kind: 'error' })
}

export function stopCamera(engine: AppEngine): void {
  engine.stopCamera()
}

/** The camera button: on, or off (also cancelling a start). */
export function toggleCamera(engine: AppEngine): void {
  if (localCameraStore.get().phase === 'idle') void startCamera(engine)
  else stopCamera(engine)
}

/** Remember the sender cap; a live camera follows it (bindCamera applies settings changes). */
export function setCameraQuality(q: CameraQualitySetting): void {
  setSetting('cameraQuality', q)
}

export function setCameraDevice(id: string): void {
  setSetting('cameraDeviceId', id)
}

/** Show a camera in the grid (with automatic showing off), or hide it again. */
export function setCameraShown(session: SessionId, on: boolean): void {
  cameraShownStore.set((prev) => {
    if (prev.has(session) === on) return prev
    const next = new Set(prev)
    if (on) next.add(session)
    else next.delete(session)
    return next
  })
}

/** Enlarge one camera (null: back to the grid). */
export function focusCamera(session: SessionId | null): void {
  cameraViewStore.set((v) => (v.focus === session ? v : { ...v, focus: session }))
}

/** A tile reports where it is (visible, size); null when it goes away. */
export function reportTile(session: SessionId, info: TileInfo | null): void {
  cameraTilesStore.set((prev) => {
    const cur = prev.get(session)
    if (info === null ? !cur : cur && cur.visible === info.visible && cur.width === info.width && cur.height === info.height && cur.dpr === info.dpr) return prev
    const next = new Map(prev)
    if (info === null) next.delete(session)
    else next.set(session, info)
    return next
  })
}

/** Back on the join screen: no camera, nothing shown. */
export function resetCameras(): void {
  localCameraStore.set({ phase: 'idle' })
  cameraPreviewStore.set(null)
  cameraStatsStore.set({ incoming: {} })
  cameraShownStore.set(new Set())
  cameraViewStore.set((v) => ({ ...v, focus: null }))
}

/**
 * The app going to the background (Android) turns your camera off, cancelling
 * a start too; returns the detach. Nothing without the app's onBackground.
 */
export function cameraOffInBackground(engine: Pick<AppEngine, 'stopCamera'>, desktop: Pick<NeoDesktop, 'onBackground'> | null): () => void {
  if (!desktop?.onBackground) return () => undefined
  return desktop.onBackground(() => {
    if (localCameraStore.get().phase !== 'idle') engine.stopCamera()
  })
}

// ─── engine binding ──────────────────────────────────────────────────────────

/** Wire one engine's camera side to these stores (state/bind.ts calls it). */
export function bindCamera(engine: AppEngine): () => void {
  // Partial engines (tests) may have no camera at all.
  if (typeof engine.cameraSupport !== 'function') return () => undefined
  const offs: (() => void)[] = []
  const preview = () => cameraPreviewStore.set((engine.cameraPreview() as MediaStream | null) ?? null)
  offs.push(
    engine.on('localCamera', (lc) => {
      // A camera that ends with an error while live (a start's own failure is shown by its caller).
      if (lc.phase === 'idle' && lc.error && localCameraStore.get().phase === 'live') toast(`Your camera turned off: ${lc.error}`, { kind: 'error' })
      localCameraStore.set(lc)
      preview()
    }),
    engine.on('cameraStats', (st) => cameraStatsStore.set(st)),
    engine.on('status', (st) => {
      if (st.phase === 'idle') resetCameras()
    }),
  )
  cameraSupportStore.set(null)
  void engine
    .cameraSupport()
    .then((c) => cameraSupportStore.set(c))
    .catch(() => cameraSupportStore.set({ encode: false, decode: false, reason: 'Camera video is not available in this browser' }))

  // Settings that a live camera follows.
  let last: Settings = settingsStore.get()
  offs.push(
    settingsStore.subscribe(() => {
      const s = settingsStore.get()
      const p = last
      last = s
      if (localCameraStore.get().phase === 'idle') return
      if (p.cameraQuality !== s.cameraQuality) {
        void engine.setCameraQuality(s.cameraQuality).then((r) => {
          if (!r.ok) toast(`Could not change the camera quality: ${r.error}`, { kind: 'error' })
        })
      }
      if (p.cameraDeviceId !== s.cameraDeviceId) {
        void engine.setCameraDevice(s.cameraDeviceId).then((r) => {
          if (!r.ok) toast(`Could not switch cameras: ${r.error}`, { kind: 'error' })
        })
      }
    }),
  )

  offs.push(cameraOffInBackground(engine, desktopBridge()))

  // The page hidden for a while: stop receiving.
  if (typeof document !== 'undefined') {
    let timer: ReturnType<typeof setTimeout> | null = null
    const onVis = () => {
      if (timer !== null) clearTimeout(timer)
      timer = null
      if (document.visibilityState === 'hidden') timer = setTimeout(() => cameraViewStore.set((v) => ({ ...v, pageHidden: true })), PAGE_HIDDEN_MS)
      else cameraViewStore.set((v) => (v.pageHidden ? { ...v, pageHidden: false } : v))
    }
    document.addEventListener('visibilitychange', onVis)
    offs.push(() => {
      document.removeEventListener('visibilitychange', onVis)
      if (timer !== null) clearTimeout(timer)
    })
  }

  // The wanted set -> engine, debounced, only when it changed.
  let sent: CameraWatchEntry[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  const compute = () => {
    const s = settingsStore.get()
    return wantedCameras(appStore.get(), {
      autoShow: s.cameraAutoShow,
      shown: cameraShownStore.get(),
      tiles: cameraTilesStore.get(),
      viewQuality: s.cameraViewQuality,
      pageHidden: cameraViewStore.get().pageHidden,
      decode: cameraSupportStore.get()?.decode ?? false,
    })
  }
  const flush = () => {
    timer = null
    const want = compute()
    if (sameWanted(want, sent)) return
    sent = want
    engine.setCameraWatch(want)
  }
  const schedule = () => {
    if (timer === null) timer = setTimeout(flush, WATCH_DEBOUNCE_MS)
  }
  // After a sync the engine has nothing subscribed: send the set again even if it looks the same.
  offs.push(
    engine.on('event', (ev) => {
      if (ev.kind === 'sync') {
        sent = []
        cameraViewStore.set((v) => ({ ...v, epoch: v.epoch + 1 }))
      }
    }),
  )
  for (const st of [appStore, settingsStore, cameraShownStore, cameraTilesStore, cameraViewStore, cameraSupportStore] as const) offs.push(st.subscribe(schedule))
  // A camera that ends is no longer enlarged or chosen.
  offs.push(
    appStore.subscribe(() => {
      const s = appStore.get()
      const focus = cameraViewStore.get().focus
      if (focus !== null && !channelCameras(s).some((u) => u.session === focus)) focusCamera(null)
      const shown = cameraShownStore.get()
      for (const id of shown) if (!s.users.get(id)?.camera) setCameraShown(id, false)
    }),
  )
  schedule()
  return () => {
    if (timer !== null) clearTimeout(timer)
    for (const off of offs) off()
  }
}
