/**
 * Persisted user preferences.
 *
 * Everything here is browser-local. There is no account and the gateway has
 * nowhere to put a preference, so localStorage is the whole storage story for
 * now. That is a deliberate constraint rather than a shortcut: the two
 * gateway-owned fields (transport, audio slots) are read from the session and
 * deliberately NOT stored here, because storing them would let a stale value
 * contradict what the gateway actually negotiated.
 *
 * Every field is validated on load. A hand-edited or half-written payload
 * falls back to the default for that field rather than propagating undefined
 * into the audio path, where it would fail much later and much less clearly.
 */

const STORAGE_KEY = 'mumble-neo:settings:v1'

/** Bumped when a field changes shape; an older payload is discarded wholesale. */
const SCHEMA_VERSION = 1

export type MicMode = 'vad' | 'ptt' | 'ptt-mute'
export type SendKey = 'enter' | 'ctrl-enter'
export type TextScale = 0 | 1 | 2 | 3 | 4

export interface Settings {
  /* Profile */
  displayName: string
  /** Server id from /api/servers, or '' for "ask every time". */
  defaultServerId: string
  rememberPassword: boolean

  /* Voice */
  micMode: MicMode
  /** Gate threshold in dBFS. Negative, matching the level meter's scale. */
  openThresholdDb: number
  /** How long the gate stays open after speech stops, in ms. */
  holdOpenMs: number
  /** How much silence closes the gate again, in ms. */
  releaseAfterMs: number
  pttKey: string
  inputDeviceId: string
  outputDeviceId: string
  autoGain: boolean

  /* Text & chat */
  sendKey: SendKey
  notifySound: boolean
  highlightMentions: boolean
  groupMessages: boolean

  /* Appearance */
  /** 0 = 100%, each step +10%. */
  textScale: TextScale
  reduceMotion: boolean
  alwaysShowMembers: boolean
}

export const DEFAULT_SETTINGS: Settings = {
  displayName: '',
  defaultServerId: '',
  rememberPassword: false,

  micMode: 'ptt',
  openThresholdDb: -32,
  holdOpenMs: 200,
  releaseAfterMs: 500,
  pttKey: 'Space',
  inputDeviceId: '',
  outputDeviceId: '',
  autoGain: true,

  sendKey: 'enter',
  notifySound: true,
  highlightMentions: true,
  groupMessages: true,

  textScale: 0,
  reduceMotion: false,
  alwaysShowMembers: false,
}

/* ------------------------------------------------------------------ guards -- */

const isBool = (v: unknown): v is boolean => typeof v === 'boolean'
const isStr = (v: unknown): v is string => typeof v === 'string'
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(v as T) ? (v as T) : fallback
}

function numIn(v: unknown, min: number, max: number, fallback: number): number {
  if (!isNum(v)) return fallback
  return Math.min(max, Math.max(min, v))
}

/**
 * Coerce an arbitrary parsed payload into a complete Settings.
 *
 * Returns defaults for anything missing or invalid, so callers never have to
 * ask whether a field is present.
 */
export function coerce(raw: unknown): Settings {
  if (!isStr(raw) && (typeof raw !== 'object' || raw === null)) return { ...DEFAULT_SETTINGS }
  const o = raw as Record<string, unknown>

  return {
    displayName: isStr(o.displayName) ? o.displayName.slice(0, 64) : DEFAULT_SETTINGS.displayName,

    defaultServerId: isStr(o.defaultServerId) ? o.defaultServerId.slice(0, 128) : '',
    rememberPassword: isBool(o.rememberPassword) ? o.rememberPassword : false,

    micMode: oneOf(o.micMode, ['vad', 'ptt', 'ptt-mute'], DEFAULT_SETTINGS.micMode),
    openThresholdDb: numIn(o.openThresholdDb, -60, -6, DEFAULT_SETTINGS.openThresholdDb),
    holdOpenMs: numIn(o.holdOpenMs, 0, 1000, DEFAULT_SETTINGS.holdOpenMs),
    releaseAfterMs: numIn(o.releaseAfterMs, 0, 1500, DEFAULT_SETTINGS.releaseAfterMs),
    pttKey: isStr(o.pttKey) && o.pttKey.length <= 32 ? o.pttKey : DEFAULT_SETTINGS.pttKey,
    inputDeviceId: isStr(o.inputDeviceId) ? o.inputDeviceId.slice(0, 128) : '',
    outputDeviceId: isStr(o.outputDeviceId) ? o.outputDeviceId.slice(0, 128) : '',
    autoGain: isBool(o.autoGain) ? o.autoGain : DEFAULT_SETTINGS.autoGain,

    sendKey: oneOf(o.sendKey, ['enter', 'ctrl-enter'], DEFAULT_SETTINGS.sendKey),
    notifySound: isBool(o.notifySound) ? o.notifySound : DEFAULT_SETTINGS.notifySound,
    highlightMentions: isBool(o.highlightMentions)
      ? o.highlightMentions
      : DEFAULT_SETTINGS.highlightMentions,
    groupMessages: isBool(o.groupMessages) ? o.groupMessages : DEFAULT_SETTINGS.groupMessages,

    textScale: numIn(o.textScale, 0, 4, DEFAULT_SETTINGS.textScale) as TextScale,
    reduceMotion: isBool(o.reduceMotion) ? o.reduceMotion : DEFAULT_SETTINGS.reduceMotion,
    alwaysShowMembers: isBool(o.alwaysShowMembers)
      ? o.alwaysShowMembers
      : DEFAULT_SETTINGS.alwaysShowMembers,
  }
}

/* ------------------------------------------------------------- persistence -- */

/** Server passwords live under their own key so they are easy to purge alone. */
const PASSWORD_KEY = 'mumble-neo:passwords:v1'

interface Stored {
  version: number
  settings: Settings
}

export function loadSettings(): Settings {
  let parsed: unknown
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_SETTINGS }
    parsed = JSON.parse(raw)
  } catch {
    // Unavailable (private mode, disabled storage) or malformed JSON. Defaults
    // are a working app; a settings page that refuses to load is not.
    return { ...DEFAULT_SETTINGS }
  }
  const asStored = parsed as Partial<Stored>
  if (asStored?.version !== SCHEMA_VERSION) return { ...DEFAULT_SETTINGS }
  return coerce(asStored.settings)
}

export function saveSettings(settings: Settings): void {
  try {
    const payload: Stored = { version: SCHEMA_VERSION, settings }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
  } catch {
    // Storage full or denied. The in-memory settings still apply for this
    // session, so failing here is not worth surfacing.
  }
}

/** Remember a server password, keyed by server id. Only when opted in. */
export function savePassword(serverId: string, password: string): void {
  if (!serverId) return
  try {
    const all = readPasswords()
    if (password) all[serverId] = password
    else delete all[serverId]
    localStorage.setItem(PASSWORD_KEY, JSON.stringify(all))
  } catch {
    // See saveSettings.
  }
}

export function loadPassword(serverId: string): string {
  if (!serverId) return ''
  return readPasswords()[serverId] ?? ''
}

export function forgetPasswords(): void {
  try {
    localStorage.removeItem(PASSWORD_KEY)
  } catch {
    // See saveSettings.
  }
}

function readPasswords(): Record<string, string> {
  try {
    const raw = localStorage.getItem(PASSWORD_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : {}
    if (typeof parsed !== 'object' || parsed === null) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

export function clearAll(): void {
  try {
    localStorage.removeItem(STORAGE_KEY)
    localStorage.removeItem(PASSWORD_KEY)
  } catch {
    // See saveSettings.
  }
}
