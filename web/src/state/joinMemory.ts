// What this browser remembers about joining, for joining again on page load
// (the policy is autoJoin.ts; App's Join makes the attempt):
//   - the join record (localStorage): written once a join syncs, marked left
//     by Disconnect or Cancel (leave());
//   - a shared Web Lock held while this tab is in a session, so a page loaded
//     next to a connected tab does not join by itself and replace that
//     session ("You connected from another tab").
// One automatic attempt per page load: the plan is worked out once and
// claimed once, so a Join mounted again later (after a kick, a refusal, a
// Disconnect) never tries again.

import type { ConnectOptions } from '../contracts/engine'
import { appStore } from './app'
import { autoJoin, parseJoinRecord, type AutoJoin, type AutoJoinInput, type JoinRecord } from './autoJoin'

const KEY = 'mumble-neo:join:v1'
const LOCK = 'mumble-neo:joined'

let pending: JoinRecord | null = null
let plan: AutoJoin | null = null
let claimed = false

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function readJoinRecord(): JoinRecord | null {
  try {
    return parseJoinRecord(storage()?.getItem(KEY) ?? null)
  } catch {
    return null
  }
}

function writeJoinRecord(r: JoinRecord): void {
  try {
    storage()?.setItem(KEY, JSON.stringify(r))
  } catch {
    // Private mode or full: the page just does not join by itself next time.
  }
}

/** Every join, by hand or not, just before engine.connect: recorded once it syncs. */
export function noteJoin(o: ConnectOptions): void {
  pending = { address: o.address ?? '', password: Boolean(o.password), left: false }
}

/** Disconnect or Cancel: stop, and stay on the join form on the next load. */
export function leave(engine: { disconnect(): void }): void {
  pending = null
  const r = readJoinRecord()
  if (r && !r.left) writeJoinRecord({ ...r, left: true })
  engine.disconnect()
}

/** This page load's plan, worked out on the first call; null once claimed. */
export function autoJoinPlan(input: () => AutoJoinInput): AutoJoin | null {
  if (claimed) return null
  plan ??= autoJoin(input())
  return plan
}

/** The plan, to the first caller only (the one automatic attempt per page). */
export function claimAutoJoin(): AutoJoin | null {
  if (claimed) return null
  claimed = true
  return plan
}

/** Another tab of this app is in a session (false when the browser cannot tell). */
export async function joinedElsewhere(): Promise<boolean> {
  try {
    const locks = (navigator as Navigator & { locks?: LockManager }).locks
    if (!locks) return false
    const s = await locks.query()
    return (s.held ?? []).some((l) => l.name === LOCK)
  } catch {
    return false
  }
}

/** Record syncs and hold the lock while in a session. Once, from App. */
export function startJoinMemory(): () => void {
  const locks = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { locks?: LockManager }).locks
  let synced = appStore.get().synced
  let inSession = false
  let holding = false
  let release: (() => void) | null = null
  const hold = () => {
    if (!locks || holding) return
    holding = true
    // The callback may run after the session already ended: then it lets go at once.
    void locks
      .request(LOCK, { mode: 'shared' }, () => (inSession ? new Promise<void>((done) => (release = done)) : undefined))
      .catch(() => undefined)
      .finally(() => {
        holding = false
        release = null
      })
  }
  const off = appStore.subscribe(() => {
    const s = appStore.get()
    if (s.synced === synced) return
    synced = s.synced
    inSession = s.synced
    if (s.synced) {
      if (pending) writeJoinRecord(pending)
      hold()
    } else {
      release?.()
    }
  })
  return () => {
    off()
    inSession = false
    release?.()
  }
}
