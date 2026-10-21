// The UI auto-update, wired to the page: when it checks, what it knows, and
// what it does (decide.ts holds the policy). Main thread only.
//
// Checks GET /api/v1/info of the page's own origin:
//   - on load (right after the page starts, without holding up the join form);
//   - when the tab becomes visible again, and on pageshow from the bfcache;
//   - every CHECK_INTERVAL_MS while the tab is visible;
// and every connection attempt compares the ids itself in the engine
// (ConnectOptions.uiBuild, set by prepareConnect for the page's own server):
// a reconnect to a server that came back with a new build ends with the
// non-retriable 'ui-outdated' instead of joining with stale code.
//
// An update reload goes to the same URL plus ?_ui=<target> (index.html is
// served no-cache already; the parameter also gets past a cache that keys on
// the URL and ignores no-cache) and the next page strips it. Before it, the
// page writes to sessionStorage (this tab only):
//   - the loop guard {target, from, at}, read back by the next page: a new
//     id means "Updated to the latest version"; the same old id means the
//     reload did not help, so no automatic reload for that target for
//     GUARD_MS and a reload button instead;
//   - when joined, a one-shot resume record (address, name, channel, whether
//     a password was used; never the password or a token): the next page
//     joins the same server and channel again, with the remembered password
//     if one was used, or stops at the prefilled join form when none is
//     remembered.

import { toast } from '../components/Toast'
import { INFO_PATH, type DebugUi } from '../contracts/api'
import type { ConnectOptions } from '../contracts/engine'
import { appStore, selfUser } from '../state/app'
import { localShareStore } from '../state/share'
import { createStore, useStore } from '../state/store'
import { talking } from '../state/talking'
import { uiStore } from '../state/ui'
import {
  CHECK_INTERVAL_MS,
  decide,
  guarded,
  isOwnServer,
  onLoad,
  parseGuard,
  parseResume,
  reloadUrl,
  stripReloadParam,
  type GuardRecord,
  type ResumeRecord,
  type SessionState,
} from './decide'

const GUARD_KEY = 'mumble-neo:update:guard'
const RESUME_KEY = 'mumble-neo:update:resume'
/** How often a waiting update looks for its quiet moment. */
const WAIT_TICK_MS = 1_000

export type UpdateNotice =
  | { kind: 'none' }
  /** Update ready while you are in a call: it waits for a quiet moment. */
  | { kind: 'wait'; target: string }
  /** The loop guard holds: offer a manual reload. */
  | { kind: 'offer'; target: string }
  /** Reloading now. */
  | { kind: 'reloading'; target: string }

export const updateStore = createStore<UpdateNotice>({ kind: 'none' })
export const useUpdateNotice = (): UpdateNotice => useStore(updateStore, (s) => s)

const CONNECTING = new Set(['fetching-info', 'connecting', 'authenticating', 'syncing'])

interface State {
  page: string | null
  server: string | null
  tag: string
  guard: GuardRecord | null
  resume: ResumeRecord | null
  /** The last join's options, for a resume record. */
  lastJoin: { address: string; name: string; password: boolean } | null
  /** The channel you were last seen in (the store forgets it when the session goes idle). */
  channel: number | undefined
  quietSince: number | null
  waitingSince: number | null
  reloading: boolean
  checks: number
  /** A check is in flight: another trigger meanwhile shares it. */
  checking: boolean
  started: boolean
}

const st: State = {
  page: null,
  server: null,
  tag: '',
  guard: null,
  resume: null,
  lastJoin: null,
  channel: undefined,
  quietSince: null,
  waitingSince: null,
  reloading: false,
  checks: 0,
  checking: false,
  started: false,
}

function storage(): Storage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

function read(key: string): string | null {
  try {
    return storage()?.getItem(key) ?? null
  } catch {
    return null
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) storage()?.removeItem(key)
    else storage()?.setItem(key, value)
  } catch {
    /* private mode / quota: the update still happens, without guard or resume */
  }
}

/**
 * Read this page's build id, the guard and the resume record, and strip the
 * reload parameter. Call once, before the app renders (main.tsx).
 */
export function initUpdates(doc: Document = document, now = Date.now()): void {
  st.page = doc.querySelector<HTMLMetaElement>('meta[name="neo-ui-build"]')?.content || null
  st.tag = (import.meta.env.VITE_UI_TAG as string | undefined) ?? ''
  const stripped = stripReloadParam(location.href)
  if (stripped) history.replaceState(history.state, '', stripped)

  const outcome = onLoad(st.page, parseGuard(read(GUARD_KEY)), now)
  if (outcome.kind === 'stale') st.guard = outcome.guard
  else write(GUARD_KEY, null)
  if (outcome.kind === 'updated') toast('Updated to the latest version.', { kind: 'success' })

  st.resume = parseResume(read(RESUME_KEY), now)
  write(RESUME_KEY, null)
  publishDebug()
}

/**
 * Start checking (once per page). The engine only matters through the app
 * stores; App calls this after binding it.
 */
export function startUpdates(): () => void {
  if (st.started || !st.page) return () => undefined
  st.started = true
  const offs: (() => void)[] = []
  const onBusy = () => {
    trackQuiet()
    if (updateStore.get().kind === 'wait') evaluate()
  }
  offs.push(talking.subscribeAll(onBusy), localShareStore.subscribe(onBusy), uiStore.subscribe(onBusy))
  offs.push(appStore.subscribe(onApp))
  const onVisible = () => {
    if (document.visibilityState === 'visible') void check()
  }
  const onPageShow = (e: PageTransitionEvent) => {
    if (e.persisted) void check()
  }
  document.addEventListener('visibilitychange', onVisible)
  window.addEventListener('pageshow', onPageShow)
  const periodic = setInterval(() => {
    if (document.visibilityState === 'visible') void check()
  }, CHECK_INTERVAL_MS)
  const tick = setInterval(() => {
    if (updateStore.get().kind === 'wait') evaluate()
  }, WAIT_TICK_MS)
  trackQuiet()
  void check()
  return () => {
    for (const off of offs) off()
    document.removeEventListener('visibilitychange', onVisible)
    window.removeEventListener('pageshow', onPageShow)
    clearInterval(periodic)
    clearInterval(tick)
    st.started = false
  }
}

/** Ask the server which client it serves, then act on it. */
export async function check(): Promise<void> {
  if (!st.page || st.reloading || st.checking) return
  st.checking = true
  st.checks++
  try {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 8000)
    const res = await fetch(INFO_PATH, { cache: 'no-store', signal: ctl.signal }).finally(() => clearTimeout(timer))
    if (!res.ok) return
    const body = (await res.json()) as { ui?: unknown }
    st.server = typeof body.ui === 'string' && body.ui !== '' ? body.ui : null
  } catch {
    return // unreachable: the reconnect logic has its own say
  } finally {
    st.checking = false
    publishDebug()
  }
  evaluate()
}

/**
 * The options for engine.connect(): adds this page's build id when the
 * address is the page's own server, and remembers the join for a resume.
 */
export function prepareConnect(o: ConnectOptions): ConnectOptions {
  st.lastJoin = { address: o.address ?? '', name: o.name, password: Boolean(o.password) }
  if (!st.page || !isOwnServer(o.address, location.host)) return o
  const out: ConnectOptions = { ...o, uiBuild: st.page }
  const g = st.guard
  if (g && guarded(g, st.page, g.target, Date.now())) out.uiIgnore = g.target
  return out
}

/** The resume record this page loaded with, once (the join form joins with it). */
export function takeResume(): ResumeRecord | null {
  const r = st.resume
  st.resume = null
  return r
}

/** The resume record without consuming it (the join form's prefill). */
export function peekResume(): ResumeRecord | null {
  return st.resume
}

/** The notice's button: reload now for the target, joining again when joined. */
export function reloadNow(): void {
  const n = updateStore.get()
  const target = n.kind === 'none' ? st.server : n.target
  if (!target) return
  reload(target, sessionState() !== 'none')
}

export function uiDebug(): DebugUi {
  const n = updateStore.get().kind
  return { page: st.page, server: st.server, tag: st.tag, notice: n === 'wait' || n === 'offer' ? n : 'none', checks: st.checks }
}

// ─── internals ─────────────────────────────────────────────────────────────

function sessionState(): SessionState {
  const s = appStore.get()
  const p = s.status.phase
  if (p === 'connected') return 'up'
  if (p === 'reconnecting') return 'down'
  if (CONNECTING.has(p)) return s.synced ? 'down' : 'attempting'
  return 'none'
}

function busy(): boolean {
  return talking.all().size > 0 || localShareStore.get().phase !== 'idle' || uiStore.get().viewing !== null
}

function trackQuiet(): void {
  if (busy()) st.quietSince = null
  else st.quietSince ??= Date.now()
}

let lastPhase = ''

function onApp(): void {
  const s = appStore.get()
  const me = selfUser(s)
  if (me) st.channel = me.channel
  const status = s.status
  if (status.phase === lastPhase && status.phase !== 'idle') return
  lastPhase = status.phase
  if (status.phase === 'idle' && status.error?.code === 'ui-outdated') {
    // A connection attempt found a newer client on the server: it stopped
    // instead of joining; reload and join again.
    if (status.error.uiBuild) st.server = status.error.uiBuild
    publishDebug()
    act(st.server, 'down')
    return
  }
  if (updateStore.get().kind !== 'none' || sessionState() === 'down') evaluate()
}

function evaluate(): void {
  act(st.server, sessionState())
}

function act(server: string | null, session: SessionState): void {
  if (st.reloading) return
  const now = Date.now()
  if (session !== 'up') st.waitingSince = null
  const a = decide({
    page: st.page,
    server,
    session,
    busy: busy(),
    quietMs: st.quietSince === null ? 0 : now - st.quietSince,
    waitingSince: st.waitingSince,
    guard: st.guard,
    now,
  })
  switch (a.kind) {
    case 'none':
      if (updateStore.get().kind !== 'none') updateStore.set({ kind: 'none' })
      st.waitingSince = null
      break
    case 'wait':
      st.waitingSince ??= now
      if (updateStore.get().kind !== 'wait') updateStore.set({ kind: 'wait', target: a.target })
      break
    case 'offer':
      if (updateStore.get().kind !== 'offer') updateStore.set({ kind: 'offer', target: a.target })
      break
    case 'reload':
      reload(a.target, a.resume)
      return
  }
  publishDebug()
}

function reload(target: string, resume: boolean): void {
  if (st.reloading || !st.page) return
  st.reloading = true
  const now = Date.now()
  write(GUARD_KEY, JSON.stringify({ target, from: st.page, at: now } satisfies GuardRecord))
  const j = st.lastJoin
  if (resume && j && j.name.trim()) {
    const r: ResumeRecord = { address: j.address, name: j.name, password: j.password, at: now }
    if (st.channel !== undefined) r.channel = st.channel
    write(RESUME_KEY, JSON.stringify(r))
  }
  updateStore.set({ kind: 'reloading', target })
  publishDebug()
  location.replace(reloadUrl(location.href, target))
}

function publishDebug(): void {
  const hook = (window as { __mumbleNeo?: { ui?: DebugUi } }).__mumbleNeo
  if (hook) hook.ui = uiDebug()
}
