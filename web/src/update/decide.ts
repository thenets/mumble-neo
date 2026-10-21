// The UI auto-update's decisions, as pure functions (controller.ts runs them
// against the page). The page knows its own build id (index.html's
// <meta name="neo-ui-build">, web/build/uiBuild.ts) and the server publishes
// the id of the client it serves (/api/v1/info "ui"). When they differ the
// page is stale (a tab left open across a server update, restored from the
// bfcache or a phone's memory) and reloads; the policy:
//
//   no session (join form)        reload now
//   connecting for the first time nothing: that attempt checks it itself
//                                 (ConnectOptions.uiBuild → 'ui-outdated')
//   session down (reconnecting)   reload now, and join again after it
//   session up                    do not cut a live call: wait for a quiet
//                                 moment (nobody talking, no screen share of
//                                 yours or watched, for QUIET_MS), or the
//                                 session dropping, or MAX_WAIT_MS at most;
//                                 then reload and join again
//
// Loop guard: before reloading for target T the page records {target T, from
// its own id}. If the page after the reload still has that same old id (a
// proxy or browser cache serving a stale index.html) it does not reload for
// T again within GUARD_MS and offers a reload button instead.

/** How often the page asks the server while it stays open. */
export const CHECK_INTERVAL_MS = 5 * 60_000
/** Quiet this long (nobody talking, no share) before a live session reloads. */
export const QUIET_MS = 5_000
/** A live session reloads at the latest this long after the update was found. */
export const MAX_WAIT_MS = 10 * 60_000
/** After a reload that did not change the page, no automatic reload for that target. */
export const GUARD_MS = 10 * 60_000
/** A resume record older than this is ignored (a reload that never happened). */
export const RESUME_MAX_AGE_MS = 2 * 60_000

/** Where the page's session is. */
export type SessionState =
  /** Not joined: the join form. */
  | 'none'
  /** The first connection attempt is running (it checks the id itself). */
  | 'attempting'
  /** Joined and connected. */
  | 'up'
  /** Joined, but the session dropped and is reconnecting. */
  | 'down'

/** Written before an update reload; read by the page that loads next. */
export interface GuardRecord {
  /** The server id the reload was for. */
  target: string
  /** The page id that reloaded. */
  from: string
  /** ms since epoch. */
  at: number
}

export interface DecideInput {
  /** This page's id; null in `vite dev` (updates off). */
  page: string | null
  /** The server's id; null when unknown or the server has none. */
  server: string | null
  session: SessionState
  /** Someone is talking, or you share or watch a screen. */
  busy: boolean
  /** ms the session has been continuously not busy (0 while busy). */
  quietMs: number
  /** When this update was first found while the session was up (ms since epoch), else null. */
  waitingSince: number | null
  guard: GuardRecord | null
  now: number
}

export type UpdateAction =
  | { kind: 'none' }
  /** Reload for target; resume: join the same server and channel again afterwards. */
  | { kind: 'reload'; target: string; resume: boolean }
  /** Update ready; keep the call, show the notice, decide again later. */
  | { kind: 'wait'; target: string }
  /** The loop guard holds: show "A new version is available — Reload". */
  | { kind: 'offer'; target: string }

/** Whether the loop guard stops an automatic reload of page towards target. */
export function guarded(guard: GuardRecord | null, page: string, target: string, now: number): boolean {
  return guard !== null && guard.target === target && guard.from === page && now - guard.at < GUARD_MS
}

export function decide(i: DecideInput): UpdateAction {
  const { page, server } = i
  if (!page || !server || page === server) return { kind: 'none' }
  if (guarded(i.guard, page, server, i.now)) return { kind: 'offer', target: server }
  switch (i.session) {
    case 'none':
      return { kind: 'reload', target: server, resume: false }
    case 'attempting':
      return { kind: 'none' }
    case 'down':
      return { kind: 'reload', target: server, resume: true }
    case 'up': {
      const waited = i.waitingSince === null ? 0 : i.now - i.waitingSince
      if (waited >= MAX_WAIT_MS) return { kind: 'reload', target: server, resume: true }
      if (!i.busy && i.quietMs >= QUIET_MS) return { kind: 'reload', target: server, resume: true }
      return { kind: 'wait', target: server }
    }
  }
}

/** What the page that loads after an update reload makes of the guard record. */
export type LoadOutcome =
  /** No update reload happened just before this load. */
  | { kind: 'fresh' }
  /** The reload brought a new client: say so ("Updated to the latest version"). */
  | { kind: 'updated' }
  /** Still the old client: keep the guard for its target. */
  | { kind: 'stale'; guard: GuardRecord }

export function onLoad(page: string | null, guard: GuardRecord | null, now: number): LoadOutcome {
  if (!guard || !page) return { kind: 'fresh' }
  if (guard.from !== page) return now - guard.at < GUARD_MS ? { kind: 'updated' } : { kind: 'fresh' }
  return now - guard.at < GUARD_MS ? { kind: 'stale', guard } : { kind: 'fresh' }
}

/** Joining again after an update reload. Never carries a password or token. */
export interface ResumeRecord {
  /** As typed on the join form ('' = this page's server). */
  address: string
  name: string
  /** The channel you were in, joined again after the sync. */
  channel?: number
  /** The last join used a server password: join again only with a remembered one. */
  password: boolean
  /** ms since epoch. */
  at: number
}

export function parseGuard(raw: string | null): GuardRecord | null {
  const v = parseObj(raw)
  if (!v || typeof v.target !== 'string' || typeof v.from !== 'string' || typeof v.at !== 'number') return null
  return { target: v.target, from: v.from, at: v.at }
}

/** A resume record, or null when missing, malformed or too old. */
export function parseResume(raw: string | null, now: number): ResumeRecord | null {
  const v = parseObj(raw)
  if (!v || typeof v.address !== 'string' || typeof v.name !== 'string' || typeof v.at !== 'number') return null
  if (v.name.trim() === '' || now - v.at > RESUME_MAX_AGE_MS || v.at > now + 60_000) return null
  const out: ResumeRecord = { address: v.address, name: v.name, password: v.password === true, at: v.at }
  if (typeof v.channel === 'number' && Number.isInteger(v.channel) && v.channel >= 0) out.channel = v.channel
  return out
}

function parseObj(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const v: unknown = JSON.parse(raw)
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** The cache-busting query parameter an update reload adds (and the next page strips). */
export const RELOAD_PARAM = '_ui'

/** href with RELOAD_PARAM=target, every other part kept (?transport=relay and friends). */
export function reloadUrl(href: string, target: string): string {
  const u = new URL(href)
  u.searchParams.set(RELOAD_PARAM, target)
  return u.href
}

/** href without RELOAD_PARAM, or null when it has none. */
export function stripReloadParam(href: string): string | null {
  const u = new URL(href)
  if (!u.searchParams.has(RELOAD_PARAM)) return null
  u.searchParams.delete(RELOAD_PARAM)
  return u.href
}

/** Whether a join address names the page's own server (only then do the ids compare). */
export function isOwnServer(address: string | undefined, pageHost: string): boolean {
  const a = (address ?? '').trim().replace(/\/+$/, '')
  if (a === '') return true
  try {
    const u = new URL(/^https?:\/\//i.test(a) ? a : `https://${a}`)
    return u.host.toLowerCase() === pageHost.toLowerCase()
  } catch {
    return false
  }
}
