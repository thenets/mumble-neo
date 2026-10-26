// Pure helpers for bans: duration presets, expiry, validation and list edits
// (tested in banModel.test.ts).

import type { Ban } from '../../contracts/domain'

export interface DurationPreset {
  label: string
  /** Seconds; 0 = permanent. */
  seconds: number
}

export const DURATION_PRESETS: readonly DurationPreset[] = [
  { label: '1 hour', seconds: 3600 },
  { label: '1 day', seconds: 86_400 },
  { label: '1 week', seconds: 7 * 86_400 },
  { label: '30 days', seconds: 30 * 86_400 },
  { label: 'Permanent', seconds: 0 },
]

/** When the ban ends (ms since epoch), or null when permanent. */
export function banExpiry(b: Ban): number | null {
  return b.durationS > 0 ? b.start + b.durationS * 1000 : null
}

export function isExpired(b: Ban, now: number): boolean {
  const end = banExpiry(b)
  return end !== null && end <= now
}

/** "1 h 5 min", "3 days", ... for a positive duration in ms. */
export function formatSpan(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
  const d = Math.floor(h / 24)
  return `${d} days`
}

/** "permanent", "expired", or "in 3 days". */
export function formatExpiry(b: Ban, now: number): string {
  const end = banExpiry(b)
  if (end === null) return 'permanent'
  if (end <= now) return 'expired'
  return `in ${formatSpan(end - now)}`
}

/** Label of the preset matching a duration, else a formatted span. */
export function durationLabel(seconds: number): string {
  return DURATION_PRESETS.find((p) => p.seconds === seconds)?.label ?? formatSpan(seconds * 1000)
}

// ─── addresses ───────────────────────────────────────────────────────────────

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/

export function ipFamily(addr: string): 4 | 6 | null {
  const a = addr.trim()
  if (IPV4.test(a)) return 4
  if (!a.includes(':') || /[^0-9a-fA-F:.]/.test(a)) return null
  try {
    // The URL parser validates (and normalises) IPv6 literals.
    new URL(`http://[${a}]/`)
    return 6
  } catch {
    return null
  }
}

/** Parse "203.0.113.0/24", "2001:db8::/32" or a bare address (full-length mask). */
export function parseAddressMask(input: string): { address: string; maskBits: number } | null {
  const [addr = '', mask, extra] = input.trim().split('/')
  if (extra !== undefined) return null
  const fam = ipFamily(addr)
  if (!fam) return null
  const max = fam === 4 ? 32 : 128
  if (mask === undefined) return { address: addr, maskBits: max }
  if (!/^\d{1,3}$/.test(mask)) return null
  const bits = Number(mask)
  if (bits < 1 || bits > max) return null
  return { address: addr, maskBits: bits }
}

export function formatAddress(b: Ban): string {
  if (!b.address) return ''
  const max = ipFamily(b.address) === 6 ? 128 : 32
  return b.maskBits && b.maskBits !== max ? `${b.address}/${b.maskBits}` : b.address
}

// ─── drafts ──────────────────────────────────────────────────────────────────

/** What the ban form edits (strings, as typed). */
export interface BanDraft {
  /** "addr" or "addr/mask"; "" = no address match. */
  address: string
  fingerprint: string
  name: string
  reason: string
  durationS: number
}

export function draftFromBan(b: Ban): BanDraft {
  return { address: formatAddress(b), fingerprint: b.fingerprint ?? '', name: b.name, reason: b.reason, durationS: b.durationS }
}

export const EMPTY_BAN_DRAFT: BanDraft = { address: '', fingerprint: '', name: '', reason: '', durationS: 0 }

export type BanDraftErrors = Partial<Record<'address' | 'fingerprint' | 'match', string>>

export function validateBanDraft(d: BanDraft): BanDraftErrors {
  const errors: BanDraftErrors = {}
  const addr = d.address.trim()
  const fp = d.fingerprint.trim()
  if (addr && !parseAddressMask(addr)) errors.address = 'Enter an IPv4 or IPv6 address, optionally with /mask.'
  if (fp && !/^[0-9a-fA-F]{64}$/.test(fp)) errors.fingerprint = 'A fingerprint is 64 hexadecimal characters.'
  if (!addr && !fp) errors.match = 'A ban needs an address, a fingerprint, or both.'
  return errors
}

/** Build a Ban from a valid draft. `start` is kept for edits, now for new bans. */
export function banFromDraft(d: BanDraft, start: number): Ban {
  const am = d.address.trim() ? parseAddressMask(d.address) : null
  const fp = d.fingerprint.trim().toLowerCase()
  const b: Ban = { maskBits: am?.maskBits ?? 0, name: d.name.trim(), reason: d.reason.trim(), start, durationS: Math.max(0, Math.floor(d.durationS)) }
  if (am) b.address = am.address
  if (fp) b.fingerprint = fp
  return b
}

/** Replace the ban at index, or append when index is null. */
export function upsertBan(list: readonly Ban[], index: number | null, ban: Ban): Ban[] {
  if (index === null || index < 0 || index >= list.length) return [...list, ban]
  return list.map((b, i) => (i === index ? ban : b))
}

export function removeBan(list: readonly Ban[], index: number): Ban[] {
  return list.filter((_, i) => i !== index)
}

/** Drop bans that have run out. */
export function pruneExpired(list: readonly Ban[], now: number): Ban[] {
  return list.filter((b) => !isExpired(b, now))
}

// ─── one-field targets (Administration > Bans) ───────────────────────────────

/** A fingerprint as typed: hex, optionally with the colons formatFingerprint adds. Lowercase, or null. */
export function parseFingerprint(input: string): string | null {
  const hex = input.trim().replace(/[:\s]/g, '')
  return /^[0-9a-fA-F]{64}$/.test(hex) ? hex.toLowerCase() : null
}

/**
 * The ban for one "name, address or key" field: an address (with /mask),
 * a key fingerprint, or the name of someone connected (their key). A name
 * nobody connected has is an error: there is no key to ban.
 */
export function banFromTarget(
  input: string,
  people: readonly { name: string; fingerprint?: string | undefined }[],
  reason: string,
  durationS: number,
  start: number,
): { ban: Ban } | { error: string } {
  const t = input.trim()
  if (!t) return { error: 'Enter a name, an address or a key.' }
  const base = { name: '', reason: reason.trim(), start, durationS: Math.max(0, Math.floor(durationS)) }
  const am = parseAddressMask(t)
  if (am) return { ban: { ...base, address: am.address, maskBits: am.maskBits } }
  const fp = parseFingerprint(t)
  if (fp) return { ban: { ...base, maskBits: 0, fingerprint: fp } }
  const who = people.find((p) => p.name.toLowerCase() === t.toLowerCase() && p.fingerprint)
  if (who) return { ban: { ...base, name: who.name, maskBits: 0, fingerprint: who.fingerprint!.toLowerCase() } }
  if (/^[0-9a-fA-F:.]+(\/\d+)?$/.test(t) && /[.:]/.test(t)) return { error: 'Not a valid address: IPv4 or IPv6, optionally with /mask.' }
  return { error: `Nobody connected is called “${t}”. Enter their address or key fingerprint instead.` }
}

/** Case-insensitive filter over name, reason, address and fingerprint. */
export function filterBans(list: readonly Ban[], q: string): number[] {
  const s = q.trim().toLowerCase()
  const out: number[] = []
  list.forEach((b, i) => {
    if (!s || [b.name, b.reason, formatAddress(b), b.fingerprint ?? ''].some((f) => f.toLowerCase().includes(s))) out.push(i)
  })
  return out
}
