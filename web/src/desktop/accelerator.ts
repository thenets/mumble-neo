// The global push-to-talk key as an Electron accelerator
// ("Control+Shift+Space", "F13"): recorded from a keydown in Settings,
// validated when the setting loads, and shown back as "Ctrl+Shift+Space".
// The page records what was pressed, so Ctrl is "Control" (not
// CommandOrControl) and the OS key is "Command" on macOS, "Super" elsewhere.

import type { DesktopPlatform } from './bridge'

/** The parts of a KeyboardEvent the recorder reads. */
export interface AcceleratorKeyLike {
  code: string
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  metaKey?: boolean
}

/** KeyboardEvent.code -> Electron key code, for what is not a letter, digit or F-key. */
const NAMED: Record<string, string> = {
  Space: 'Space',
  Tab: 'Tab',
  CapsLock: 'Capslock',
  NumLock: 'Numlock',
  ScrollLock: 'Scrolllock',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Insert: 'Insert',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Escape: 'Escape',
  PrintScreen: 'PrintScreen',
  NumpadDecimal: 'numdec',
  NumpadAdd: 'numadd',
  NumpadSubtract: 'numsub',
  NumpadMultiply: 'nummult',
  NumpadDivide: 'numdiv',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
  AudioVolumeUp: 'VolumeUp',
  AudioVolumeDown: 'VolumeDown',
  AudioVolumeMute: 'VolumeMute',
  MediaTrackNext: 'MediaNextTrack',
  MediaTrackPrevious: 'MediaPreviousTrack',
  MediaStop: 'MediaStop',
  MediaPlayPause: 'MediaPlayPause',
}

const MODIFIER_CODES = /^(Shift|Control|Alt|Meta|OS)(Left|Right)?$|^AltGraph$/

/** Electron's modifiers, every spelling it accepts (lowercased). */
const MODIFIERS = new Set(['command', 'cmd', 'control', 'ctrl', 'commandorcontrol', 'cmdorctrl', 'alt', 'option', 'altgr', 'shift', 'super', 'meta'])
const KEY =
  /^(?:[a-z0-9]|f(?:[1-9]|1[0-9]|2[0-4])|space|tab|capslock|numlock|scrolllock|backspace|delete|insert|return|enter|up|down|left|right|home|end|pageup|pagedown|escape|esc|volumeup|volumedown|volumemute|medianexttrack|mediaprevioustrack|mediastop|mediaplaypause|printscreen|num[0-9]|numdec|numadd|numsub|nummult|numdiv|plus|[-=[\]\\;',./`])$/

/** The Electron key for a KeyboardEvent.code, or null (a modifier, or a key Electron has no name for). */
export function electronKey(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3)
  if (/^Digit[0-9]$/.test(code)) return code.slice(5)
  if (/^Numpad[0-9]$/.test(code)) return `num${code.slice(6)}`
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code
  return NAMED[code] ?? null
}

/** Whether a keydown is only a modifier (the recorder waits for the key that goes with it). */
export function isModifierCode(code: string): boolean {
  return MODIFIER_CODES.test(code)
}

/**
 * The accelerator for a keydown: its modifiers, then the key. Null for a
 * modifier on its own (Electron cannot register one) or an unnamed key.
 */
export function acceleratorFromKey(e: AcceleratorKeyLike, platform: DesktopPlatform): string | null {
  if (isModifierCode(e.code)) return null
  const key = electronKey(e.code)
  if (!key) return null
  const parts: string[] = []
  if (e.ctrlKey) parts.push('Control')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) parts.push('Shift')
  if (e.metaKey) parts.push(platform === 'darwin' ? 'Command' : 'Super')
  parts.push(key)
  return parts.join('+')
}

/** Whether `s` is an accelerator Electron accepts: distinct modifiers, then exactly one key. */
export function isAccelerator(s: unknown): s is string {
  if (typeof s !== 'string' || !s || s.length > 64) return false
  const parts = s.split('+')
  const key = parts.pop()!.toLowerCase()
  if (!KEY.test(key)) return false
  const mods = parts.map((p) => p.toLowerCase())
  return mods.every((m) => MODIFIERS.has(m)) && new Set(mods).size === mods.length
}

/** "Ctrl+Shift+Space", "Cmd+F5", "Num 5": how Settings names an accelerator. */
export function acceleratorLabel(acc: string, platform: DesktopPlatform): string {
  if (!acc) return 'none'
  const mac = platform === 'darwin'
  const mod: Record<string, string> = {
    command: 'Cmd',
    cmd: 'Cmd',
    control: 'Ctrl',
    ctrl: 'Ctrl',
    commandorcontrol: mac ? 'Cmd' : 'Ctrl',
    cmdorctrl: mac ? 'Cmd' : 'Ctrl',
    alt: mac ? 'Option' : 'Alt',
    option: mac ? 'Option' : 'Alt',
    altgr: 'AltGr',
    shift: 'Shift',
    super: platform === 'win32' ? 'Win' : mac ? 'Cmd' : 'Super',
    meta: platform === 'win32' ? 'Win' : mac ? 'Cmd' : 'Super',
  }
  const parts = acc.split('+')
  const key = parts.pop()!
  const keyName = /^num[0-9]$/i.test(key)
    ? `Num ${key.slice(3)}`
    : ({ numdec: 'Num .', numadd: 'Num +', numsub: 'Num −', nummult: 'Num *', numdiv: 'Num /', plus: '+', capslock: 'Caps Lock' } as Record<string, string>)[key.toLowerCase()] ?? key
  return [...parts.map((p) => mod[p.toLowerCase()] ?? p), keyName].join('+')
}

/**
 * Whether the accelerator is a key that types text with no Ctrl, Alt or OS
 * key: registered globally, it would stop that character working in every
 * other app (Shift alone does not help: Shift+A is a capital A).
 */
export function typesText(acc: string): boolean {
  const parts = acc.split('+')
  const key = parts.pop()!.toLowerCase()
  if (parts.some((p) => p.toLowerCase() !== 'shift')) return false
  return /^(?:[a-z0-9]|space|[-=[\]\\;',./`]|plus)$/.test(key)
}
