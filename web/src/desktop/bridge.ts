// The desktop app's bridge. The Tauri desktop app (desktop-tauri/) loads this
// server's own page in a window and, on that origin only, its init script
// exposes window.neoDesktop (desktop-tauri/src/bridge.rs). The Android app (android/, a WebView shell) injects the
// same object with platform 'android'; there is no global push-to-talk key
// there (see hasGlobalPushToTalk), and setStatus drives its foreground-service
// notification. In a browser there is none. This module is the only
// place that touches it: it checks the shape once, and wraps every call so a
// preload that throws (or a newer one that changed a method) costs the
// feature, never the page.
//
// The contract, which every app that injects it follows:
//   version, platform
//   onPushToTalk(cb)          the OS-wide hotkey, even unfocused; returns unsubscribe
//   setPushToTalkKey(acc)     an accelerator (Electron's syntax), null = off
//   setBadge(count)           the unread count, 0 clears
//   setStatus(s)              connected / muted / deafened / talking (the tray)
//   switchServer()            back to the app's server picker
//   onBackground(cb)          optional, Android only: the app went behind
//                             (foreground-only things, the camera, stop);
//                             returns unsubscribe. Missing on the desktop
//                             app and on older Android apps: never fires.

export type DesktopPlatform = 'linux' | 'darwin' | 'win32' | 'android'
/** How the OS delivers the global key: down and up, or (Wayland) one press per change. */
export type PushToTalkMode = 'hold' | 'toggle'

export interface PushToTalkKeyResult {
  ok: boolean
  mode?: PushToTalkMode
  error?: string
}

export interface DesktopStatus {
  connected: boolean
  muted: boolean
  deafened: boolean
  talking: boolean
}

export interface NeoDesktop {
  readonly version: string
  readonly platform: DesktopPlatform
  onPushToTalk(cb: (down: boolean) => void): () => void
  setPushToTalkKey(accelerator: string | null): Promise<PushToTalkKeyResult>
  setBadge(count: number): void
  setStatus(s: DesktopStatus): void
  switchServer(): void
  /** Android: the app went to the background (state/camera.ts turns the camera off). Returns the unsubscribe. */
  onBackground?(cb: () => void): () => void
}

const PLATFORMS: readonly DesktopPlatform[] = ['linux', 'darwin', 'win32', 'android']
const METHODS = ['onPushToTalk', 'setPushToTalkKey', 'setBadge', 'setStatus', 'switchServer'] as const

/**
 * Whether the app can give you an OS-wide push-to-talk key: the desktop app
 * can, the Android app cannot (onPushToTalk never fires there, and
 * setPushToTalkKey only accepts null).
 */
export function hasGlobalPushToTalk(d: Pick<NeoDesktop, 'platform'>): boolean {
  return d.platform !== 'android'
}

/** The result as the page uses it: a bad or missing answer reads as a failure. */
function result(raw: unknown): PushToTalkKeyResult {
  if (typeof raw !== 'object' || raw === null || typeof (raw as { ok?: unknown }).ok !== 'boolean') {
    return { ok: false, error: 'The desktop app gave no answer.' }
  }
  const r = raw as { ok: boolean; mode?: unknown; error?: unknown }
  const out: PushToTalkKeyResult = { ok: r.ok }
  if (r.mode === 'hold' || r.mode === 'toggle') out.mode = r.mode
  if (typeof r.error === 'string' && r.error) out.error = r.error.slice(0, 300)
  if (!out.ok && !out.error) out.error = 'The desktop app could not use this key.'
  return out
}

/**
 * The bridge on `win`, checked and wrapped, or null in a browser (or when
 * what is there does not have the contract's shape).
 */
export function detectDesktop(win: unknown = globalThis): NeoDesktop | null {
  let raw: Record<string, unknown>
  try {
    const v = (win as { neoDesktop?: unknown } | null)?.neoDesktop
    if (typeof v !== 'object' || v === null) return null
    raw = v as Record<string, unknown>
    if (typeof raw.version !== 'string' || !PLATFORMS.includes(raw.platform as DesktopPlatform)) return null
    if (!METHODS.every((m) => typeof raw[m] === 'function')) return null
  } catch {
    return null
  }
  const call = (m: (typeof METHODS)[number], ...args: unknown[]): unknown => (raw[m] as (...a: unknown[]) => unknown).apply(raw, args)
  return Object.freeze({
    version: raw.version as string,
    platform: raw.platform as DesktopPlatform,
    onPushToTalk(cb: (down: boolean) => void): () => void {
      try {
        const off = call('onPushToTalk', (down: unknown) => cb(down === true))
        return () => {
          try {
            if (typeof off === 'function') off()
          } catch {
            // Already gone.
          }
        }
      } catch {
        return () => undefined
      }
    },
    async setPushToTalkKey(accelerator: string | null): Promise<PushToTalkKeyResult> {
      try {
        return result(await call('setPushToTalkKey', accelerator))
      } catch (e) {
        return { ok: false, error: e instanceof Error && e.message ? e.message : 'The desktop app could not use this key.' }
      }
    },
    setBadge(count: number): void {
      try {
        call('setBadge', Math.max(0, Math.floor(count)))
      } catch {
        // The badge is a convenience.
      }
    },
    setStatus(s: DesktopStatus): void {
      try {
        call('setStatus', { connected: s.connected, muted: s.muted, deafened: s.deafened, talking: s.talking })
      } catch {
        // See setBadge.
      }
    },
    switchServer(): void {
      try {
        call('switchServer')
      } catch {
        // Nothing to go back to: the page stays.
      }
    },
    onBackground(cb: () => void): () => void {
      // Optional: an app without it never says it went behind.
      if (typeof raw.onBackground !== 'function') return () => undefined
      try {
        const off = (raw.onBackground as (f: () => void) => unknown).call(raw, () => cb())
        return () => {
          try {
            if (typeof off === 'function') off()
          } catch {
            // Already gone.
          }
        }
      } catch {
        return () => undefined
      }
    },
  })
}

let cached: NeoDesktop | null | undefined

/** The desktop app's bridge for this page, or null in a browser. Read once. */
export function desktopBridge(): NeoDesktop | null {
  if (cached === undefined) cached = detectDesktop()
  return cached
}

/** Tests: forget the cached bridge (and use `next` from now on, when given). */
export function resetDesktopBridge(next?: NeoDesktop | null): void {
  cached = next
}
