// Voice target definitions and key bindings (pure; tested). The server has no
// way to read voice targets back, so the UI core persists these and
// re-applies them after every (re)connect; the editor only edits them.

import type { VoiceTargetCommand, VoiceTargetEntry } from '../../contracts/commands'

export const MIN_TARGET = 1
export const MAX_TARGET = 30

export interface VoiceTargetConfig {
  /** 1..30, the datagram target byte. */
  id: number
  name: string
  entries: VoiceTargetEntry[]
}

/** Target id → key binding (see bindingFromEvent). */
export type VoiceTargetBindings = Record<number, string>

const MODIFIER_CODES = new Set(['ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight'])

/**
 * A stable binding string for a key press, e.g. "Ctrl+Shift+KeyW" or "F13".
 * Uses KeyboardEvent.code so it survives keyboard layouts. A lone modifier
 * press returns null (keep waiting for the real key).
 */
export function bindingFromEvent(e: { code: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): string | null {
  if (!e.code || MODIFIER_CODES.has(e.code)) return null
  const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Meta'].filter(Boolean)
  return [...mods, e.code].join('+')
}

/** Human form of a binding: "Ctrl+Shift+W", "Numpad 1", "F13". */
export function formatBinding(b: string): string {
  return b
    .split('+')
    .map((p) => p.replace(/^Key([A-Z])$/, '$1').replace(/^Digit(\d)$/, '$1').replace(/^Numpad(.+)$/, 'Numpad $1'))
    .join('+')
}

/** The binding's target id, if any other target already uses it. */
export function bindingConflict(bindings: VoiceTargetBindings, id: number, b: string): number | undefined {
  for (const [k, v] of Object.entries(bindings)) if (v === b && Number(k) !== id) return Number(k)
  return undefined
}

export function nextFreeTargetId(targets: readonly VoiceTargetConfig[]): number | null {
  const used = new Set(targets.map((t) => t.id))
  for (let i = MIN_TARGET; i <= MAX_TARGET; i++) if (!used.has(i)) return i
  return null
}

/** Normalise an entry: drop empty fields, keep only what VoiceTargetSet needs. */
export function cleanEntry(e: VoiceTargetEntry): VoiceTargetEntry | null {
  if (e.channel !== undefined) {
    const out: VoiceTargetEntry = { channel: e.channel }
    if (e.group?.trim()) out.group = e.group.trim()
    if (e.links) out.links = true
    if (e.children) out.children = true
    return out
  }
  const sessions = [...new Set(e.sessions ?? [])]
  return sessions.length ? { sessions } : null
}

/** The VoiceTargetSet commands that turn `prev` into `next` (removed → empty). */
export function targetCommands(prev: readonly VoiceTargetConfig[], next: readonly VoiceTargetConfig[]): VoiceTargetCommand[] {
  const out: VoiceTargetCommand[] = []
  const key = (t: VoiceTargetConfig) => JSON.stringify(t.entries.map(cleanEntry).filter(Boolean))
  const before = new Map(prev.map((t) => [t.id, key(t)]))
  for (const t of next) {
    if (before.get(t.id) !== key(t)) out.push({ type: 'voiceTarget', id: t.id, targets: t.entries.map(cleanEntry).filter((e): e is VoiceTargetEntry => e !== null) })
  }
  const kept = new Set(next.map((t) => t.id))
  for (const t of prev) if (!kept.has(t.id)) out.push({ type: 'voiceTarget', id: t.id, targets: [] })
  return out.sort((a, b) => a.id - b.id)
}
