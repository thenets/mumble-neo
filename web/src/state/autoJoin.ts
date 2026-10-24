// Joining again on page load: whether the page skips the join form and
// connects by itself, from what this browser remembers. Pure: the record is
// kept and the attempt made by joinMemory.ts and App's Join.
//
// The page joins by itself only when all of these hold:
//   - no update resume is pending (that joins on its own, update/);
//   - this browser joined the server the form would show before (the record,
//     written after a sync), and did not leave it with Disconnect or Cancel
//     since (left, cleared by the next join);
//   - a display name is remembered;
//   - the last join needed no password, or one is remembered for the server.
//     Whether a server wants a password is only known by trying (registered
//     users join a password server without one), so "needed no password" is
//     the record of that last join; a server that started asking since
//     refuses the attempt and the form asks for it.
// Admin bootstrap tokens and link codes are never part of it.

/** The last join this browser made (localStorage, one per browser). */
export interface JoinRecord {
  /** As typed on the join form ('' = this page's server). */
  address: string
  /** That join sent a server password. */
  password: boolean
  /** Disconnect or Cancel since: stay on the form until a join by hand. */
  left: boolean
}

export interface AutoJoinInput {
  record: JoinRecord | null
  /** The remembered display name. */
  name: string
  /** The address the join form would show (?address= or the default). */
  address: string
  /** The remembered password for that address ('' = none, or not remembering). */
  password: string
  /** An update reload's resume record is pending. */
  resume: boolean
  /** location.host, which '' stands for. */
  host: string
}

export type AutoJoin =
  | { kind: 'join'; name: string; address: string; password: string }
  /** Show the form; needs-password puts the cursor in the password field. */
  | { kind: 'form'; reason: 'resume' | 'first-visit' | 'left' | 'other-server' | 'no-name' | 'needs-password' }

export function autoJoin(i: AutoJoinInput): AutoJoin {
  if (i.resume) return { kind: 'form', reason: 'resume' }
  const r = i.record
  if (!r) return { kind: 'form', reason: 'first-visit' }
  if (r.left) return { kind: 'form', reason: 'left' }
  if (!sameServer(r.address, i.address, i.host)) return { kind: 'form', reason: 'other-server' }
  const name = i.name.trim()
  if (!name) return { kind: 'form', reason: 'no-name' }
  if (r.password && !i.password) return { kind: 'form', reason: 'needs-password' }
  return { kind: 'join', name, address: i.address.trim(), password: i.password }
}

/** Whether two join-form addresses name the same server ('' = host). */
export function sameServer(a: string, b: string, host: string): boolean {
  const key = (s: string) => {
    const t = s.trim().replace(/\/+$/, '') || host
    try {
      return new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`).host.toLowerCase()
    } catch {
      return t.toLowerCase()
    }
  }
  return key(a) === key(b)
}

export function parseJoinRecord(raw: string | null): JoinRecord | null {
  if (!raw) return null
  try {
    const v: unknown = JSON.parse(raw)
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
    const o = v as Record<string, unknown>
    if (typeof o.address !== 'string') return null
    return { address: o.address, password: o.password === true, left: o.left === true }
  } catch {
    return null
  }
}
