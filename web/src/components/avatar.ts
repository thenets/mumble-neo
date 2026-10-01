/**
 * Deterministic identicon-style avatars.
 *
 * Mumble users can upload a texture, but the gateway deliberately does not relay
 * those: they are megabytes of user-uploaded PNGs per user, and a voice client
 * needs a glanceable identity, not a photo. A colour derived from the session id
 * plus initials gives every user a stable, recognisable mark with no bytes on the
 * wire.
 */

const PALETTE = [
  '#5865f2',
  '#3ba55d',
  '#faa61a',
  '#ed4245',
  '#eb459e',
  '#9b59b6',
  '#1abc9c',
  '#e67e22',
  '#3498db',
  '#f1c40f',
  '#16a085',
  '#c0392b',
] as const

/** Picks a stable colour for a session. */
export function colorFor(session: number): string {
  // Session ids are assigned sequentially, so mixing avoids neighbouring users
  // landing on the same colour.
  const mixed = Math.imul(session ^ 0x9e3779b9, 0x85ebca6b) >>> 0
  return PALETTE[mixed % PALETTE.length] as string
}

/** Up to two initials for a display name. */
export function initialsFor(name: string): string {
  const parts = name
    .replace(/[^\p{L}\p{N}\s._-]/gu, ' ')
    .trim()
    .split(/[\s._-]+/)
    .filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) {
    const p = parts[0] as string
    return [...p.slice(0, 2)].join('').toUpperCase()
  }
  const first = [...(parts[0] as string)][0] ?? ''
  const last = [...(parts[parts.length - 1] as string)][0] ?? ''
  return (first + last).toUpperCase()
}

export function initials(name: string): string {
  return initialsFor(name)
}