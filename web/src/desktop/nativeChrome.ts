// The desktop app's native window chrome: a separate, optional capability
// beside the bridge (bridge.ts). Today only the Tauri app on macOS has it
// (desktop-tauri/src/toolbar.rs): the conversation's command bar becomes an
// NSToolbar in the window's title bar (Liquid Glass on macOS 26), so the page
// hides its own bar and keeps its window maximized. Everywhere else
// (browsers, the Electron and Android apps, Tauri on Linux and Windows) there
// is none and nothing changes.
//
// The page owns the model and native only draws it: the page publishes the
// toolbar (setToolbar, again whenever it changes), and native sends back what
// the user picked (onAction), which the page runs as the original onSelect.
//
// The app defines window.neoNativeChrome only on the chosen server's origin,
// and only after asking the app (an async round trip), so it can arrive after
// the first render: the app then fires NATIVE_CHROME_EVENT on window, and
// onNativeChrome tells the page. Like bridge.ts, this module checks the shape
// once and wraps every call, so a native side that throws costs the feature,
// never the page.
//
// The contract (window.neoNativeChrome):
//   version                   1
//   platform                  'darwin'
//   setToolbar(model)         draw this toolbar (NativeToolbarModel); items: [] removes it.
//                             While there is one, the window has the translucent sidebar
//                             material behind the page, which shows where the page is
//                             transparent (html[data-native-chrome], nativeChrome.css).
//   onAction(cb)              the user's picks (NativeChromeAction); returns unsubscribe

/** Fired on window once window.neoNativeChrome is defined. */
export const NATIVE_CHROME_EVENT = 'neonativechrome'

export type NativeMenuEntryKind = 'item' | 'radio' | 'checkbox' | 'separator' | 'note'

export interface NativeMenuEntry {
  /** Unique within its toolbar item. */
  id: string
  kind: NativeMenuEntryKind
  label?: string
  /** Secondary text (a menu item's subtitle). */
  hint?: string
  checked?: boolean
  enabled?: boolean
  /** A submenu. */
  entries?: NativeMenuEntry[]
}

export interface NativeToolbarItem {
  /** Stable: 'channels', 'server', 'whisper', 'settings', 'status'. */
  id: string
  label: string
  /** An SF Symbol name. */
  symbol: string
  kind: 'menu' | 'button'
  visible: boolean
  enabled: boolean
  /** A toggle that is on (the channels pane open). */
  active?: boolean
  /** A menu's entries. */
  entries?: NativeMenuEntry[]
}

export interface NativeToolbarModel {
  /** Bumped by the page whenever the model changes; actions name the revision they were picked from. */
  rev: number
  /** The window title (the server or the channel); empty for the app's own. */
  title: string
  /** The page's theme: native draws the title bar and the sidebar material to match. */
  appearance: 'light' | 'dark'
  items: NativeToolbarItem[]
}

export type NativeChromeAction =
  /** A button was pressed (no entry) or a menu entry chosen. */
  | { type: 'select'; rev: number; item: string; entry?: string }
  /** A menu is about to open: a chance to fetch what it shows. */
  | { type: 'open'; rev: number; item: string }

export interface NeoNativeChrome {
  readonly version: number
  readonly platform: 'darwin'
  setToolbar(model: NativeToolbarModel): void
  onAction(cb: (action: NativeChromeAction) => void): () => void
}

/** A native action as the page uses it, or null for anything malformed. */
export function parseAction(raw: unknown): NativeChromeAction | null {
  if (typeof raw !== 'object' || raw === null) return null
  const a = raw as Record<string, unknown>
  if (typeof a.item !== 'string' || !a.item || typeof a.rev !== 'number' || !Number.isFinite(a.rev)) return null
  if (a.type === 'open') return { type: 'open', rev: a.rev, item: a.item }
  if (a.type !== 'select') return null
  if (a.entry !== undefined && typeof a.entry !== 'string') return null
  return typeof a.entry === 'string' ? { type: 'select', rev: a.rev, item: a.item, entry: a.entry } : { type: 'select', rev: a.rev, item: a.item }
}

/** The capability on `win`, checked and wrapped, or null when there is none (or not of this shape). */
export function detectNativeChrome(win: unknown = globalThis): NeoNativeChrome | null {
  let raw: Record<string, unknown>
  try {
    const v = (win as { neoNativeChrome?: unknown } | null)?.neoNativeChrome
    if (typeof v !== 'object' || v === null) return null
    raw = v as Record<string, unknown>
    if (typeof raw.version !== 'number' || raw.version < 1 || raw.platform !== 'darwin') return null
    if (typeof raw.setToolbar !== 'function' || typeof raw.onAction !== 'function') return null
  } catch {
    return null
  }
  return Object.freeze({
    version: raw.version as number,
    platform: 'darwin' as const,
    setToolbar(model: NativeToolbarModel): void {
      try {
        // A plain JSON copy: native gets data, never the page's objects.
        ;(raw.setToolbar as (m: unknown) => unknown).call(raw, JSON.parse(JSON.stringify(model)))
      } catch {
        // The toolbar stays as it was.
      }
    },
    onAction(cb: (action: NativeChromeAction) => void): () => void {
      try {
        const off = (raw.onAction as (f: (a: unknown) => void) => unknown).call(raw, (a: unknown) => {
          const action = parseAction(a)
          if (action) cb(action)
        })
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

let cached: NeoNativeChrome | null | undefined

/** The native chrome for this page, or null. Cached once found; until then, looked for again on each call. */
export function nativeChrome(): NeoNativeChrome | null {
  if (cached === undefined || cached === null) cached = detectNativeChrome()
  return cached
}

/** Calls `cb` when the native chrome arrives after the page started. Returns unsubscribe. */
export function onNativeChrome(cb: () => void, win: Pick<Window, 'addEventListener' | 'removeEventListener'> | undefined = globalThis.window): () => void {
  if (!win) return () => undefined
  const on = () => {
    cached = undefined
    cb()
  }
  win.addEventListener(NATIVE_CHROME_EVENT, on)
  return () => win.removeEventListener(NATIVE_CHROME_EVENT, on)
}

/** Tests: forget the cached capability (and use `next` from now on, when given). */
export function resetNativeChrome(next?: NeoNativeChrome | null): void {
  cached = next
}
