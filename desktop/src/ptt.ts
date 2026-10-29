// Global push-to-talk: the key works while another application has focus.
//
// Two modes, reported to the page (setPushToTalkKey's `mode`):
//
//   hold    uiohook-napi, a system keyboard hook: real key down and key up,
//           so talking lasts exactly as long as the key is held. Needs X11
//           on Linux (it reads XRecord; under Wayland it would only see
//           XWayland windows), the Accessibility permission on macOS, and
//           nothing on Windows.
//   toggle  Electron's globalShortcut, where the hook cannot run: it only
//           reports presses, so each press flips talking on or off. On
//           Wayland it goes through the GlobalShortcuts portal (main.ts
//           enables it), where the desktop may ask the user to confirm.
//
// MUMBLE_NEO_PTT=hold|toggle forces a mode (for trying one out).

import { globalShortcut, systemPreferences } from 'electron'

type Emit = (down: boolean) => void

interface Combo {
  key: number
  ctrl: boolean
  alt: boolean
  shift: boolean
  meta: boolean
}

interface HookEvent {
  keycode: number
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
}

interface Hook {
  start(): void
  stop(): void
  on(ev: 'keydown' | 'keyup', fn: (e: HookEvent) => void): void
}

let emit: Emit = () => undefined
let accelerator: string | null = null
let mode: 'hold' | 'toggle' | null = null
let combo: Combo | null = null
let down = false
let hook: { io: Hook; keys: Record<string, number> } | null | undefined
let hookRunning = false

export function onChange(fn: Emit): void {
  emit = fn
}

export function current(): { accelerator: string | null; mode: 'hold' | 'toggle' | null } {
  return { accelerator, mode }
}

function loadHook(): typeof hook {
  if (hook !== undefined) return hook
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const m = require('uiohook-napi') as { uIOhook: Hook; UiohookKey: Record<string, number> }
    hook = { io: m.uIOhook, keys: m.UiohookKey }
    hook.io.on('keydown', onKeyDown)
    hook.io.on('keyup', onKeyUp)
  } catch (err) {
    console.error(`mumble-neo: uiohook-napi unavailable: ${String(err)}`)
    hook = null
  }
  return hook
}

/** Why the system hook cannot run here, or null when it can. */
function hookBlocked(): string | null {
  const force = process.env.MUMBLE_NEO_PTT
  if (force === 'toggle') return 'MUMBLE_NEO_PTT=toggle'
  if (force === 'hold') return null
  if (process.platform === 'linux') {
    if (process.env.XDG_SESSION_TYPE === 'wayland' || process.env.WAYLAND_DISPLAY) return 'Wayland session (the hook only sees X11)'
    if (!process.env.DISPLAY) return 'no X11 display'
  }
  if (process.platform === 'darwin' && !systemPreferences.isTrustedAccessibilityClient(false)) {
    // Asks macOS to show its Accessibility prompt; the next call sees the answer.
    systemPreferences.isTrustedAccessibilityClient(true)
    return 'macOS Accessibility permission not granted yet'
  }
  return null
}

// Electron accelerator key names -> uiohook names (letters, digits and F1-F24 map as they are).
const KEY_ALIASES: Record<string, string> = {
  space: 'Space', tab: 'Tab', backspace: 'Backspace', delete: 'Delete', insert: 'Insert',
  return: 'Enter', enter: 'Enter', escape: 'Escape', esc: 'Escape',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown',
  capslock: 'CapsLock', numlock: 'NumLock', scrolllock: 'ScrollLock', printscreen: 'PrintScreen',
  ';': 'Semicolon', '=': 'Equal', ',': 'Comma', '-': 'Minus', '.': 'Period', '/': 'Slash',
  '`': 'Backquote', '[': 'BracketLeft', '\\': 'Backslash', ']': 'BracketRight', "'": 'Quote',
  numadd: 'NumpadAdd', numsub: 'NumpadSubtract', nummult: 'NumpadMultiply', numdiv: 'NumpadDivide', numdec: 'NumpadDecimal',
}

/** An accelerator as a hook combo, or null when the hook has no code for its key. */
function parse(acc: string, keys: Record<string, number>): Combo | null {
  const c: Combo = { key: -1, ctrl: false, alt: false, shift: false, meta: false }
  const mac = process.platform === 'darwin'
  for (const raw of acc.split('+').map((p) => p.trim())) {
    const p = raw.toLowerCase()
    if (p === 'commandorcontrol' || p === 'cmdorctrl') mac ? (c.meta = true) : (c.ctrl = true)
    else if (p === 'command' || p === 'cmd' || p === 'super' || p === 'meta') c.meta = true
    else if (p === 'control' || p === 'ctrl') c.ctrl = true
    else if (p === 'alt' || p === 'option' || p === 'altgr') c.alt = true
    else if (p === 'shift') c.shift = true
    else if (c.key !== -1) return null // two keys
    else {
      let name = KEY_ALIASES[p] ?? raw.toUpperCase()
      if (/^num[0-9]$/.test(p)) name = `Numpad${p.slice(3)}`
      if (/^f([1-9]|1[0-9]|2[0-4])$/.test(p)) name = `F${p.slice(1)}`
      const code = keys[name]
      if (typeof code !== 'number') return null
      c.key = code
    }
  }
  return c.key === -1 ? null : c
}

function onKeyDown(e: HookEvent): void {
  if (mode !== 'hold' || !combo || down || e.keycode !== combo.key) return
  if ((combo.ctrl && !e.ctrlKey) || (combo.alt && !e.altKey) || (combo.shift && !e.shiftKey) || (combo.meta && !e.metaKey)) return
  down = true
  emit(true)
}

function onKeyUp(e: HookEvent): void {
  if (mode !== 'hold' || !down || e.keycode !== combo?.key) return
  down = false
  emit(false)
}

function clear(): void {
  if (accelerator && mode === 'toggle') globalShortcut.unregister(accelerator)
  if (down) emit(false)
  down = false
  combo = null
  mode = null
  accelerator = null
  if (hookRunning && hook) {
    hook.io.stop()
    hookRunning = false
  }
}

/** The bridge's setPushToTalkKey. */
export function set(acc: string | null): { ok: boolean; mode?: 'hold' | 'toggle'; error?: string } {
  clear()
  if (acc === null || acc.trim() === '') return { ok: true }
  acc = acc.trim()

  const blocked = hookBlocked()
  const h = blocked ? null : loadHook()
  const parsed = h ? parse(acc, h.keys) : null
  if (h && parsed) {
    try {
      h.io.start()
      hookRunning = true
      combo = parsed
      accelerator = acc
      mode = 'hold'
      return { ok: true, mode }
    } catch (err) {
      console.error(`mumble-neo: the keyboard hook did not start: ${String(err)}`)
    }
  }

  let registered = false
  try {
    registered = globalShortcut.register(acc, () => {
      down = !down
      emit(down)
    })
  } catch (err) {
    return { ok: false, error: `"${acc}" is not a key the app understands (${String(err)})` }
  }
  if (!registered) return { ok: false, error: `"${acc}" could not be registered: another application may already use it` }
  accelerator = acc
  mode = 'toggle'
  return { ok: true, mode }
}

export function shutdown(): void {
  clear()
}
