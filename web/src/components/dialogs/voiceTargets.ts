// Voice target helpers for the editor (pure; tested). The model is the UI
// core's persisted one (settings/schema.ts VoiceTargetBinding): users are
// stored by identity fingerprint and "current channel" is a flag, so a
// target survives reconnects. The editor only edits settings.voiceTargets;
// state/bind.ts is the one place that resolves them to sessions and sends
// VoiceTargetSet, after every sync and whenever the users they name come
// and go. Hotkeys (input/hotkeys.ts) match a binding by KeyboardEvent.code.

import type { StoredVoiceTarget, VoiceTargetBinding } from '../../settings/schema'

export type { StoredVoiceTarget, VoiceTargetBinding }

export const MIN_TARGET = 1
export const MAX_TARGET = 30

const MODIFIER_CODES = new Set(['ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight'])

/**
 * The key a binding stores for a press: its KeyboardEvent.code (layout
 * independent). Modifiers are not part of a binding (the hotkeys match the
 * code alone), so a lone modifier press returns null: keep waiting.
 */
export function keyFromEvent(e: { code: string }): string | null {
  if (!e.code || MODIFIER_CODES.has(e.code) || !/^[A-Za-z0-9]{1,32}$/.test(e.code)) return null
  return e.code
}

/** The id of another target already bound to `key`, if any. */
export function keyConflict(targets: readonly Pick<VoiceTargetBinding, 'id' | 'key'>[], id: number, key: string): number | undefined {
  return key ? targets.find((t) => t.id !== id && t.key === key)?.id : undefined
}

export function nextFreeTargetId(targets: readonly { id: number }[]): number | null {
  const used = new Set(targets.map((t) => t.id))
  for (let i = MIN_TARGET; i <= MAX_TARGET; i++) if (!used.has(i)) return i
  return null
}

/** Whether an entry names people (fingerprints) rather than a channel. */
export function isPeople(t: StoredVoiceTarget): boolean {
  return t.fingerprints !== undefined && t.channel === undefined && !t.currentChannel
}

/**
 * Split stored entries so each one is either people or a channel (the
 * editor shows them as separate cards; the stored model allows both in one).
 */
export function splitEntries(targets: readonly StoredVoiceTarget[]): StoredVoiceTarget[] {
  const out: StoredVoiceTarget[] = []
  for (const t of targets) {
    const { fingerprints, ...channel } = t
    if (fingerprints) out.push({ fingerprints: [...fingerprints] })
    if (channel.channel !== undefined || channel.currentChannel) out.push(channel)
  }
  return out
}

/** Normalise an entry for storage; null when it names nobody. */
export function cleanEntry(t: StoredVoiceTarget): StoredVoiceTarget | null {
  if (t.channel !== undefined || t.currentChannel) {
    const out: StoredVoiceTarget = t.currentChannel ? { currentChannel: true } : { channel: t.channel! }
    if (t.group?.trim()) out.group = t.group.trim()
    if (t.links) out.links = true
    if (t.children) out.children = true
    return out
  }
  const fps = [...new Set(t.fingerprints ?? [])]
  return fps.length ? { fingerprints: fps } : null
}

/** What Save stores: sorted, labelled, entries cleaned. */
export function cleanBindings(list: readonly VoiceTargetBinding[]): VoiceTargetBinding[] {
  return list
    .map((b) => ({
      id: b.id,
      label: b.label.trim().slice(0, 64) || `Target ${b.id}`,
      key: b.key,
      targets: b.targets.map(cleanEntry).filter((e): e is StoredVoiceTarget => e !== null),
    }))
    .sort((a, b) => a.id - b.id)
}
