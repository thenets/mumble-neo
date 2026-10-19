// Wave 2 (agent 10: UI core) owns this file.
//
// Who is talking right now, kept apart from the app state. Talking flips
// many times a second across a busy channel; routing it through the roster
// would re-render the whole tree on every edge. Here each avatar subscribes
// to its own session only, and a listener fires only on a real edge.

import { useCallback, useSyncExternalStore } from 'react'
import type { SessionId, VoiceContext } from '../contracts/domain'

type Listener = () => void

export class TalkingStore {
  private on = new Map<SessionId, VoiceContext>()
  private bySession = new Map<SessionId, Set<Listener>>()
  private any = new Set<Listener>()
  private snapshot: ReadonlyMap<SessionId, VoiceContext> = new Map()

  /** Returns whether anything changed. */
  set(session: SessionId, talking: boolean, ctx: VoiceContext = 'normal'): boolean {
    const prev = this.on.get(session)
    if (talking ? prev === ctx : prev === undefined) return false
    if (talking) this.on.set(session, ctx)
    else this.on.delete(session)
    this.changed([session])
    return true
  }

  clear(): void {
    if (this.on.size === 0) return
    const sessions = [...this.on.keys()]
    this.on.clear()
    this.changed(sessions)
  }

  get(session: SessionId): VoiceContext | null {
    return this.on.get(session) ?? null
  }

  all(): ReadonlyMap<SessionId, VoiceContext> {
    return this.snapshot
  }

  subscribe(session: SessionId, f: Listener): () => void {
    let set = this.bySession.get(session)
    if (!set) this.bySession.set(session, (set = new Set()))
    set.add(f)
    return () => {
      set.delete(f)
      if (set.size === 0) this.bySession.delete(session)
    }
  }

  subscribeAll(f: Listener): () => void {
    this.any.add(f)
    return () => {
      this.any.delete(f)
    }
  }

  private changed(sessions: SessionId[]) {
    this.snapshot = new Map(this.on)
    for (const s of sessions) for (const f of [...(this.bySession.get(s) ?? [])]) f()
    for (const f of [...this.any]) f()
  }
}

export const talking = new TalkingStore()

/** The voice context a session is heard in, or null when silent. */
export function useTalking(session: SessionId, store: TalkingStore = talking): VoiceContext | null {
  const subscribe = useCallback((f: Listener) => store.subscribe(session, f), [store, session])
  const get = () => store.get(session)
  return useSyncExternalStore(subscribe, get, get)
}

/** Every talking session (re-renders on any edge: use sparingly). */
export function useTalkingAll(store: TalkingStore = talking): ReadonlyMap<SessionId, VoiceContext> {
  const subscribe = useCallback((f: Listener) => store.subscribeAll(f), [store])
  const get = () => store.all()
  return useSyncExternalStore(subscribe, get, get)
}
