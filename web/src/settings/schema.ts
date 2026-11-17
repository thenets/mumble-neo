// Persisted user preferences, schema version 12: the shape, the defaults, and
// the coercion that turns any parsed payload (hand-edited, half-written, or
// from an older version) into a complete Settings. Pure: no storage access,
// so it is unit-tested directly.
//
// Every field is validated on load. A bad value falls back to its default
// rather than propagating undefined into the audio path, where it would fail
// much later and much less clearly.

import type { ChannelId } from '../contracts/domain'
import { isAccelerator } from '../desktop/accelerator'

export const SCHEMA_VERSION = 13

export type MicMode = 'vad' | 'ptt' | 'ptt-mute'
export type SendKey = 'enter' | 'ctrl-enter'
export type TextScale = 0 | 1 | 2 | 3 | 4
/** Who removes background noise when automatic audio is off. */
export type NoiseSuppression = 'rnnoise' | 'deepfilter' | 'browser' | 'off'
/** 'auto' follows the server's ServerConfig.suggest_positional. */
export type PositionalMode = 'auto' | 'on' | 'off'
/** Screen share mode (contracts/engine.ts ShareMode): high quality at 5 fps, or fast at 30. */
export type ShareModeSetting = 'quality' | 'fast'
/** A camera quality preset (contracts/engine.ts CameraQuality). */
export type CameraQualitySetting = 'auto' | 'high' | 'mid' | 'low' | 'verylow'
export const CAMERA_QUALITY_VALUES: readonly CameraQualitySetting[] = ['auto', 'high', 'mid', 'low', 'verylow']
/** The colour theme: 'system' follows the device's light or dark mode (theme.ts). */
export type ThemeChoice = 'system' | 'light' | 'dark'

/**
 * One whisper/shout target as stored. Sessions change on every reconnect, so
 * users are stored by identity fingerprint and resolved to sessions when the
 * VoiceTarget is sent.
 */
export interface StoredVoiceTarget {
  /** Users by fingerprint. */
  fingerprints?: string[]
  /** A channel by id... */
  channel?: ChannelId
  /** ...or whichever channel you are in when it is sent. */
  currentChannel?: boolean
  /** Restrict the channel's users to this group. */
  group?: string
  links?: boolean
  children?: boolean
}

/** A key that, held, sends voice to VoiceTarget `id` instead of your channel. */
export interface VoiceTargetBinding {
  /** VoiceTarget id, 1..30. */
  id: number
  label: string
  /** KeyboardEvent.code; '' = no key (target defined but unbound). */
  key: string
  targets: StoredVoiceTarget[]
}

export interface Settings {
  /* Profile */
  displayName: string
  /** host:port joined by default; '' = this page's own host. */
  defaultAddress: string
  rememberPassword: boolean

  /* Voice (capture and gate) */
  micMode: MicMode
  /**
   * Automatic audio: the engine sets gain, noise removal, open threshold and
   * release from the live mic. Everything from here to autoGain, except the
   * device and the push-to-talk key, applies only while it is off. The UI
   * calls it "Auto-enhance input" (settings/autoEnhance.ts).
   */
  audioAuto: boolean
  /** Input gain, dB (INPUT_GAIN_RANGE). */
  inputGainDb: number
  noiseSuppression: NoiseSuppression
  echoCancellation: boolean
  /** Gate threshold in dBFS (negative, the level meter's scale). */
  openThresholdDb: number
  /** How long the gate stays open after the level drops, ms. */
  releaseAfterMs: number
  pttKey: string
  /**
   * The desktop app's global push-to-talk key, an Electron accelerator
   * ("Control+Shift+Space"; desktop/accelerator.ts); '' = none. Used only in
   * the desktop app, in the push-to-talk modes.
   */
  globalPttKey: string
  inputDeviceId: string
  autoGain: boolean

  /* Playback */
  outputDeviceId: string
  /** Everything you hear, percent (OUTPUT_VOLUME_RANGE; 100 = as is). */
  outputVolume: number
  /**
   * Automatic playback: remove noise from each person you hear and even out
   * their volumes (audio/outputAuto.ts), with the default jitter buffer. The
   * UI calls it "Auto-enhance output" (settings/autoEnhance.ts).
   */
  outputAuto: boolean
  /** With outputAuto off: remove noise from each person you hear (RNNoise per voice). */
  outputDenoise: boolean
  /** With outputAuto off: bring everyone you hear to the same loudness. */
  outputLevel: boolean
  /** Jitter buffer floor and ceiling, ms. */
  jitterMinMs: number
  jitterMaxMs: number

  /* Whisper / shout */
  voiceTargets: VoiceTargetBinding[]

  /* Plugins */
  /**
   * Origins (besides this page's own) allowed to drive the window.mumbleNeo
   * postMessage bridge, e.g. 'https://game.example'; '*' allows any.
   */
  pluginOrigins: string[]
  /** Pan voices by the positions plugins send (window.mumbleNeo). */
  positionalAudio: PositionalMode

  /* Access tokens */
  /**
   * Access tokens (#token ACL groups) per server, keyed by serverKey(address):
   * the lowercased host:port joined. Sent in Authenticate and on change.
   */
  accessTokens: Record<string, string[]>

  /* Screen sharing */
  /** Ask for tab/system audio with the screen when starting a share. */
  shareAudio: boolean
  /** How the next share spends its bitrate; changed mid-share too. */
  shareMode: ShareModeSetting

  /* Camera (docs/protocol.md section 12; numbers in video/cameraPlan.ts) */
  /** The camera to open ('' = the browser's default). */
  cameraDeviceId: string
  /** "Camera quality": the most you send (the adaptation runs below it); changed while live too. */
  cameraQuality: CameraQualitySetting
  /** "Incoming video quality": the most you receive of each camera (auto: from the tile's size). */
  cameraViewQuality: CameraQualitySetting
  /** Show the cameras in your channel by themselves; off, a click on a camera badge shows one. */
  cameraAutoShow: boolean

  /* Text & chat */
  sendKey: SendKey
  notifySound: boolean
  /** A chime when someone enters or leaves your channel. */
  presenceSound: boolean
  highlightMentions: boolean
  groupMessages: boolean

  /* Appearance */
  theme: ThemeChoice
  /** 0 = 100%, each step +10%. */
  textScale: TextScale
  reduceMotion: boolean
  alwaysShowMembers: boolean
}

export const DEFAULT_SETTINGS: Settings = {
  displayName: '',
  defaultAddress: '',
  // On, as the design: the box is right there on the join form to untick.
  rememberPassword: true,

  // Voice activity, not push to talk: a default that needs a hotkey nobody
  // has been told about is indistinguishable from a broken microphone.
  micMode: 'vad',
  audioAuto: true,
  inputGainDb: 0,
  noiseSuppression: 'rnnoise',
  echoCancellation: true,
  // Measured: a laptop mic presents about -22 dBFS on peaks and -34 once AGC
  // settles; -45 sits a comfortable margin below an ordinary voice and far
  // above a quiet room, in the middle of the meter's range.
  openThresholdDb: -45,
  releaseAfterMs: 500,
  pttKey: 'Space',
  globalPttKey: '',
  inputDeviceId: '',
  autoGain: true,

  outputDeviceId: '',
  outputVolume: 100,
  // Off: playback as people send it, until you ask for the processing.
  outputAuto: false,
  outputDenoise: true,
  outputLevel: true,
  jitterMinMs: 40,
  jitterMaxMs: 300,

  voiceTargets: [],

  pluginOrigins: [],
  positionalAudio: 'auto',

  accessTokens: {},

  // Off: sharing what you hear is the surprising default, and it can be
  // turned on mid-share only when the capture has an audio track.
  shareAudio: false,
  // Fast: 30 fps, what every share was before the modes.
  shareMode: 'fast',

  cameraDeviceId: '',
  cameraQuality: 'auto',
  cameraViewQuality: 'auto',
  cameraAutoShow: true,

  sendKey: 'enter',
  notifySound: true,
  presenceSound: true,
  highlightMentions: true,
  groupMessages: true,

  theme: 'system',
  textScale: 0,
  reduceMotion: false,
  alwaysShowMembers: false,
}

export const INPUT_GAIN_RANGE = [-12, 24] as const
export const JITTER_MIN_RANGE = [20, 200] as const
export const JITTER_MAX_RANGE = [60, 1000] as const
export const OUTPUT_VOLUME_RANGE = [0, 200] as const

/* ------------------------------------------------------------------ guards -- */

const isBool = (v: unknown): v is boolean => typeof v === 'boolean'
const isStr = (v: unknown): v is string => typeof v === 'string'
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(v as T) ? (v as T) : fallback
}

function numIn(v: unknown, min: number, max: number, fallback: number): number {
  if (!isNum(v)) return fallback
  return Math.min(max, Math.max(min, v))
}

const bool = (v: unknown, fallback: boolean) => (isBool(v) ? v : fallback)
const str = (v: unknown, max: number, fallback = '') => (isStr(v) ? v.slice(0, max) : fallback)
const KEY_CODE = /^[A-Za-z0-9]{1,32}$/

function coerceTarget(raw: unknown): StoredVoiceTarget | null {
  if (!isObj(raw)) return null
  const t: StoredVoiceTarget = {}
  if (Array.isArray(raw.fingerprints)) {
    const fps = raw.fingerprints.filter((f): f is string => isStr(f) && /^[0-9a-f]{16,128}$/.test(f)).slice(0, 64)
    if (fps.length) t.fingerprints = fps
  }
  if (isNum(raw.channel) && raw.channel >= 0 && Number.isInteger(raw.channel)) t.channel = raw.channel
  if (raw.currentChannel === true) t.currentChannel = true
  if (isStr(raw.group) && raw.group) t.group = raw.group.slice(0, 64)
  if (raw.links === true) t.links = true
  if (raw.children === true) t.children = true
  return t.fingerprints || t.channel !== undefined || t.currentChannel ? t : null
}

export function coerceVoiceTargets(raw: unknown): VoiceTargetBinding[] {
  if (!Array.isArray(raw)) return []
  const out: VoiceTargetBinding[] = []
  const ids = new Set<number>()
  for (const b of raw) {
    if (!isObj(b) || !isNum(b.id) || !Number.isInteger(b.id) || b.id < 1 || b.id > 30 || ids.has(b.id)) continue
    ids.add(b.id)
    out.push({
      id: b.id,
      label: str(b.label, 64, `Target ${b.id}`),
      key: isStr(b.key) && KEY_CODE.test(b.key) ? b.key : '',
      targets: Array.isArray(b.targets) ? b.targets.map(coerceTarget).filter((t): t is StoredVoiceTarget => t !== null).slice(0, 16) : [],
    })
  }
  return out.sort((a, b) => a.id - b.id)
}

const MAX_PLUGIN_ORIGINS = 32

/** Keep '*' and well-formed origins (scheme://host[:port], nothing else), deduplicated. */
export function coercePluginOrigins(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const v of raw) {
    if (!isStr(v) || v.length > 256) continue
    const o = v.trim()
    let ok = o === '*'
    if (!ok) {
      try {
        ok = new URL(o).origin === o
      } catch {
        ok = false
      }
    }
    if (ok && !out.includes(o)) out.push(o)
    if (out.length === MAX_PLUGIN_ORIGINS) break
  }
  return out
}

/**
 * Before settings v4 the plugin origins lived under their own localStorage
 * key (LEGACY_PLUGIN_ORIGINS_KEY) as a JSON array. Merge that list in; the
 * caller saves the result and deletes the old key, so this happens once.
 * Returns `s` itself when there is nothing to add.
 */
export function withLegacyPluginOrigins(s: Settings, raw: string | null): Settings {
  if (!raw) return s
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return s
  }
  const merged = coercePluginOrigins([...s.pluginOrigins, ...coercePluginOrigins(parsed)])
  return merged.length === s.pluginOrigins.length ? s : { ...s, pluginOrigins: merged }
}

export const MAX_TOKEN_LENGTH = 128
export const MAX_TOKENS_PER_SERVER = 32
const MAX_TOKEN_SERVERS = 64

/** The key a server's tokens (and password) are stored under: its address, lowercased. */
export function serverKey(address: string, host = typeof location === 'undefined' ? '' : location.host): string {
  return (address.trim() || host).toLowerCase()
}

/** Trimmed, non-empty, deduplicated tokens, at most MAX_TOKENS_PER_SERVER. */
export function coerceTokenList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const v of raw) {
    if (!isStr(v)) continue
    const t = v.trim()
    if (!t || t.length > MAX_TOKEN_LENGTH || out.includes(t)) continue
    out.push(t)
    if (out.length === MAX_TOKENS_PER_SERVER) break
  }
  return out
}

export function coerceAccessTokens(raw: unknown): Record<string, string[]> {
  if (!isObj(raw)) return {}
  const out: Record<string, string[]> = {}
  let n = 0
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim().toLowerCase()
    if (!key || key.length > 255 || key in out) continue
    const list = coerceTokenList(v)
    if (!list.length) continue
    out[key] = list
    if (++n === MAX_TOKEN_SERVERS) break
  }
  return out
}

/** The tokens stored for a server address ('' = this page's host). */
export function tokensFor(s: Pick<Settings, 'accessTokens'>, address: string): string[] {
  return s.accessTokens[serverKey(address)] ?? []
}

/** accessTokens with one server's list replaced (an empty list removes the entry). */
export function withTokens(all: Record<string, string[]>, address: string, tokens: readonly string[]): Record<string, string[]> {
  const key = serverKey(address)
  const out = { ...all }
  const list = coerceTokenList(tokens)
  if (list.length) out[key] = list
  else delete out[key]
  return out
}

export const LEGACY_PLUGIN_ORIGINS_KEY = 'mumble-neo:plugin-origins'

/** Coerce an arbitrary parsed payload into a complete v12 Settings. */
export function coerce(raw: unknown): Settings {
  if (!isObj(raw)) return { ...DEFAULT_SETTINGS }
  const o = raw
  const d = DEFAULT_SETTINGS
  const jitterMinMs = numIn(o.jitterMinMs, JITTER_MIN_RANGE[0], JITTER_MIN_RANGE[1], d.jitterMinMs)
  return {
    displayName: str(o.displayName, 64),
    defaultAddress: str(o.defaultAddress, 255).trim(),
    rememberPassword: bool(o.rememberPassword, d.rememberPassword),

    micMode: oneOf(o.micMode, ['vad', 'ptt', 'ptt-mute'], d.micMode),
    audioAuto: bool(o.audioAuto, d.audioAuto),
    inputGainDb: numIn(o.inputGainDb, INPUT_GAIN_RANGE[0], INPUT_GAIN_RANGE[1], d.inputGainDb),
    noiseSuppression: oneOf(o.noiseSuppression, ['rnnoise', 'deepfilter', 'browser', 'off'], d.noiseSuppression),
    echoCancellation: bool(o.echoCancellation, d.echoCancellation),
    openThresholdDb: numIn(o.openThresholdDb, -60, -6, d.openThresholdDb),
    releaseAfterMs: numIn(o.releaseAfterMs, 0, 1500, d.releaseAfterMs),
    pttKey: isStr(o.pttKey) && KEY_CODE.test(o.pttKey) ? o.pttKey : d.pttKey,
    globalPttKey: isAccelerator(o.globalPttKey) ? o.globalPttKey : d.globalPttKey,
    inputDeviceId: str(o.inputDeviceId, 256),
    autoGain: bool(o.autoGain, d.autoGain),

    outputDeviceId: str(o.outputDeviceId, 256),
    outputVolume: Math.round(numIn(o.outputVolume, OUTPUT_VOLUME_RANGE[0], OUTPUT_VOLUME_RANGE[1], d.outputVolume)),
    outputAuto: bool(o.outputAuto, d.outputAuto),
    outputDenoise: bool(o.outputDenoise, d.outputDenoise),
    outputLevel: bool(o.outputLevel, d.outputLevel),
    jitterMinMs,
    jitterMaxMs: Math.max(jitterMinMs + 20, numIn(o.jitterMaxMs, JITTER_MAX_RANGE[0], JITTER_MAX_RANGE[1], d.jitterMaxMs)),

    voiceTargets: coerceVoiceTargets(o.voiceTargets),

    pluginOrigins: coercePluginOrigins(o.pluginOrigins),
    positionalAudio: oneOf(o.positionalAudio, ['auto', 'on', 'off'], d.positionalAudio),

    accessTokens: coerceAccessTokens(o.accessTokens),

    shareAudio: bool(o.shareAudio, d.shareAudio),
    shareMode: oneOf(o.shareMode, ['quality', 'fast'], d.shareMode),

    cameraDeviceId: str(o.cameraDeviceId, 256),
    cameraQuality: oneOf(o.cameraQuality, CAMERA_QUALITY_VALUES, d.cameraQuality),
    cameraViewQuality: oneOf(o.cameraViewQuality, CAMERA_QUALITY_VALUES, d.cameraViewQuality),
    cameraAutoShow: bool(o.cameraAutoShow, d.cameraAutoShow),

    sendKey: oneOf(o.sendKey, ['enter', 'ctrl-enter'], d.sendKey),
    notifySound: bool(o.notifySound, d.notifySound),
    presenceSound: bool(o.presenceSound, d.presenceSound),
    highlightMentions: bool(o.highlightMentions, d.highlightMentions),
    groupMessages: bool(o.groupMessages, d.groupMessages),

    theme: oneOf(o.theme, ['system', 'light', 'dark'], d.theme),
    textScale: Math.round(numIn(o.textScale, 0, 4, d.textScale)) as TextScale,
    reduceMotion: bool(o.reduceMotion, d.reduceMotion),
    alwaysShowMembers: bool(o.alwaysShowMembers, d.alwaysShowMembers),
  }
}

/** The open threshold version 1 shipped as its default (it kept the gate shut). */
const V1_DEFAULT_OPEN_THRESHOLD_DB = -32
const V2_DEFAULT_HOLD_MS = 200
const V2_DEFAULT_RELEASE_MS = 500

/**
 * Bring a stored payload of any known version to v13. Unknown versions are
 * discarded wholesale (defaults), as the design asks.
 *
 * v1 -> v2: a threshold still at v1's -32 default is taken as never chosen.
 * v2 -> v3: `defaultServerId` named an entry of the gateway's /api/servers
 *   list, which no longer exists, so it is dropped (there is no address to
 *   derive); `holdOpenMs` folds into the single release the gate has
 *   (hold + release, capped); every new field takes its default.
 * v3 -> v4: adds `pluginOrigins` (default []); the old separate localStorage
 *   list is merged by the store (withLegacyPluginOrigins).
 * v4 -> v5: adds `positionalAudio` ('auto') and `accessTokens` ({}).
 * v5 -> v6: adds `audioAuto` (on, so everyone starts in automatic audio),
 *   `inputGainDb` (0), `noiseSuppression` ('rnnoise') and `echoCancellation`
 *   (on), and `shareAudio` (off). The old threshold, release, AGC and jitter values are kept for
 *   when automatic audio is switched off.
 * v6 -> v7: adds `shareMode` ('fast': 30 fps, as every share was before).
 * v7 -> v8: adds `outputAuto` (on: automatic playback).
 * v8 -> v9: adds `outputDenoise` and `outputLevel` (both on), the manual
 *   halves of automatic playback for when it is off.
 * v9 -> v10: adds `theme` ('system': follows the device's light or dark mode).
 * v10 -> v11: adds `outputVolume` (100%). New defaults: Auto-enhance output
 *   (`outputAuto`) off and `rememberPassword` on. A stored payload holds
 *   every field, so its values may be choices and are kept as they are;
 *   payloads from before v8 (no `outputAuto`) get the new default, off.
 * v11 -> v12: adds `globalPttKey` ('': none), the desktop app's global
 *   push-to-talk key.
 * v12 -> v13: adds the camera settings: `cameraDeviceId` (''), `cameraQuality`
 *   and `cameraViewQuality` ('auto'), `cameraAutoShow` (on).
 */
export function migrate(version: unknown, settings: unknown): Settings {
  if (version === SCHEMA_VERSION || version === 12 || version === 11 || version === 10 || version === 9 || version === 8 || version === 7 || version === 6 || version === 5 || version === 4 || version === 3) return coerce(settings)
  if (version !== 1 && version !== 2) return { ...DEFAULT_SETTINGS }
  const o: Record<string, unknown> = isObj(settings) ? { ...settings } : {}
  if (version === 1 && o.openThresholdDb === V1_DEFAULT_OPEN_THRESHOLD_DB) o.openThresholdDb = DEFAULT_SETTINGS.openThresholdDb
  const hold = numIn(o.holdOpenMs, 0, 1000, V2_DEFAULT_HOLD_MS)
  const release = numIn(o.releaseAfterMs, 0, 1500, V2_DEFAULT_RELEASE_MS)
  // v2 stored defaults too, so its untouched pair (200 + 500) is taken as never chosen.
  o.releaseAfterMs =
    hold === V2_DEFAULT_HOLD_MS && release === V2_DEFAULT_RELEASE_MS ? DEFAULT_SETTINGS.releaseAfterMs : Math.min(1500, hold + release)
  delete o.holdOpenMs
  delete o.defaultServerId
  return coerce(o)
}
