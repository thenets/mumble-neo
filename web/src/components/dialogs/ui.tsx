// Small building blocks shared by the dialogs: labelled fields, switches,
// tabs, the busy-while-awaiting helper, and name lookups.

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { Channel, ChannelId, UserId } from '../../contracts/domain'
import { ROOT_CHANNEL } from '../../contracts/domain'
import type { Engine } from '../../contracts/engine'
import { toast } from '../Toast'
import { useEngine } from './engineContext'

export interface FieldControlProps {
  id: string
  'aria-describedby'?: string
  'aria-invalid'?: true
}

/** A label + control + hint/error, wired with ids for assistive tech. */
export function Field({
  label,
  hint,
  error,
  className,
  children,
}: {
  label: ReactNode
  hint?: ReactNode
  error?: string | undefined
  className?: string
  children: (p: FieldControlProps) => ReactNode
}) {
  const id = useId()
  const hintId = `${id}-hint`
  const errId = `${id}-err`
  const describedBy = [hint ? hintId : '', error ? errId : ''].filter(Boolean).join(' ') || undefined
  return (
    <div className={`dlg-field${className ? ` ${className}` : ''}`}>
      <label className="dlg-label" htmlFor={id}>
        {label}
      </label>
      {children({ id, ...(describedBy ? { 'aria-describedby': describedBy } : {}), ...(error ? { 'aria-invalid': true as const } : {}) })}
      {hint && (
        <p id={hintId} className="dlg-hint">
          {hint}
        </p>
      )}
      {error && (
        <p id={errId} className="dlg-error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

/** Field's control props for a Vista <Select> (it has no aria-invalid). */
export function selectProps(p: FieldControlProps): { id: string; 'aria-describedby'?: string } {
  return p['aria-describedby'] ? { id: p.id, 'aria-describedby': p['aria-describedby'] } : { id: p.id }
}

/** Tree depth as leading no-break spaces, for channel names in a dropdown. */
export function indent(depth: number): string {
  return '\u00a0\u00a0\u00a0'.repeat(depth)
}

/** An on/off switch (role="switch"), with its label as visible text. */
export function Switch({
  checked,
  onChange,
  label,
  hint,
  disabled,
}: {
  checked: boolean
  onChange: (v: boolean) => void
  label: ReactNode
  hint?: ReactNode
  disabled?: boolean
}) {
  const id = useId()
  return (
    <div className="dlg-switch-row">
      <div className="dlg-switch-text">
        <span id={`${id}-l`} className="dlg-switch-label">
          {label}
        </span>
        {hint && (
          <span id={`${id}-h`} className="dlg-hint">
            {hint}
          </span>
        )}
      </div>
      <button
        type="button"
        role="switch"
        className="dlg-switch"
        aria-checked={checked}
        aria-labelledby={`${id}-l`}
        aria-describedby={hint ? `${id}-h` : undefined}
        disabled={disabled}
        onClick={() => onChange(!checked)}
      >
        <span className="dlg-switch-knob" aria-hidden="true" />
      </button>
    </div>
  )
}

export interface TabDef<T extends string> {
  id: T
  label: ReactNode
  /** Extra attributes for the tab button (data-* test hooks, an aria-label when the label is more than its text). */
  attrs?: Partial<Record<`data-${string}` | 'aria-label', string>>
}

/** A tab list; render the panel yourself with tabPanelProps(). */
export function Tabs<T extends string>({ tabs, value, onChange, label, idBase }: { tabs: TabDef<T>[]; value: T; onChange: (t: T) => void; label: string; idBase: string }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const onKey = (e: React.KeyboardEvent, i: number) => {
    let to = -1
    if (e.key === 'ArrowRight') to = (i + 1) % tabs.length
    else if (e.key === 'ArrowLeft') to = (i - 1 + tabs.length) % tabs.length
    else if (e.key === 'Home') to = 0
    else if (e.key === 'End') to = tabs.length - 1
    if (to < 0) return
    e.preventDefault()
    onChange(tabs[to]!.id)
    refs.current[to]?.focus()
  }
  return (
    <div className="v-tabs dlg-tabs" role="tablist" aria-label={label}>
      {tabs.map((t, i) => (
        <button
          key={t.id}
          ref={(el) => {
            refs.current[i] = el
          }}
          type="button"
          role="tab"
          id={`${idBase}-tab-${t.id}`}
          aria-controls={`${idBase}-panel-${t.id}`}
          aria-selected={value === t.id}
          tabIndex={value === t.id ? 0 : -1}
          className="v-tab dlg-tab"
          onClick={() => onChange(t.id)}
          onKeyDown={(e) => onKey(e, i)}
          {...t.attrs}
        >
          {t.label}
        </button>
      ))}
    </div>
  )
}

export function tabPanelProps(idBase: string, id: string) {
  return { role: 'tabpanel' as const, id: `${idBase}-panel-${id}`, 'aria-labelledby': `${idBase}-tab-${id}`, className: 'dlg-tabpanel' }
}

/** A note explaining why controls are disabled. */
export function Notice({ children, tone = 'info' }: { children: ReactNode; tone?: 'info' | 'warn' }) {
  return <p className={`dlg-notice is-${tone}`}>{children}</p>
}

/** [busy, run]: run(fn) sets busy while fn's promise is pending (ignores re-entry). */
export function useBusy(): [boolean, <T>(f: () => Promise<T>) => Promise<T | undefined>] {
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const run = useCallback(async <T,>(f: () => Promise<T>): Promise<T | undefined> => {
    if (busyRef.current) return undefined
    busyRef.current = true
    setBusy(true)
    try {
      return await f()
    } finally {
      busyRef.current = false
      if (mounted.current) setBusy(false)
    }
  }, [])
  return [busy, run]
}

/** Run an effect on an interval while mounted (immediately, then every ms). */
export function useInterval(f: () => void, ms: number) {
  const ref = useRef(f)
  ref.current = f
  useEffect(() => {
    ref.current()
    const h = setInterval(() => ref.current(), ms)
    return () => clearInterval(h)
  }, [ms])
}

// ─── formatting ─────────────────────────────────────────────────────────────

export function formatAgo(at: number, now: number = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return 'just now'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.floor(h / 24)
  if (d < 60) return `${d} days ago`
  return new Date(at).toLocaleDateString()
}

export function formatDuration(secs: number): string {
  const s = Math.max(0, Math.floor(secs))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (h) return `${h} h ${m} min`
  if (m) return `${m} min ${s % 60} s`
  return `${s} s`
}

export function formatDateTime(ms: number): string {
  return new Date(ms).toLocaleString()
}

/** "Root › Gaming › AFK" */
export function channelPath(channels: ReadonlyMap<ChannelId, Channel>, id: ChannelId): string {
  const parts: string[] = []
  const seen = new Set<ChannelId>()
  for (let c = channels.get(id); c && !seen.has(c.id); c = c.parent === null ? undefined : channels.get(c.parent)) {
    seen.add(c.id)
    parts.unshift(c.name || (c.id === ROOT_CHANNEL ? 'Root' : `#${c.id}`))
  }
  return parts.join(' › ') || `#${id}`
}

/** Channels in tree order (depth-first, by position then name) with their depth. */
export function channelTree(channels: ReadonlyMap<ChannelId, Channel>): { channel: Channel; depth: number }[] {
  const kids = new Map<ChannelId | null, Channel[]>()
  for (const c of channels.values()) {
    const list = kids.get(c.parent) ?? []
    list.push(c)
    kids.set(c.parent, list)
  }
  for (const list of kids.values()) list.sort((a, b) => a.position - b.position || a.name.localeCompare(b.name))
  const out: { channel: Channel; depth: number }[] = []
  const walk = (parent: ChannelId | null, depth: number) => {
    for (const c of kids.get(parent) ?? []) {
      out.push({ channel: c, depth })
      walk(c.id, depth + 1)
    }
  }
  walk(null, 0)
  return out
}

export function utf8Length(s: string): number {
  return new TextEncoder().encode(s).length
}

// ─── registered-user names (QueryUsers), cached per engine ──────────────────

const nameCache = new WeakMap<Engine, Map<UserId, string>>()

function cacheFor(engine: Engine) {
  let m = nameCache.get(engine)
  if (!m) nameCache.set(engine, (m = new Map()))
  return m
}

/** Remember names learned elsewhere (e.g. the registered user list). */
export function rememberUserNames(engine: Engine, entries: Iterable<[UserId, string]>) {
  const m = cacheFor(engine)
  for (const [id, n] of entries) m.set(id, n)
}

/** Resolve registered user ids to names; unknown ids are queried in one QueryUsers. */
export function useUserNames(ids: readonly UserId[]): ReadonlyMap<UserId, string> {
  const engine = useEngine()
  const cache = cacheFor(engine)
  const [, bump] = useState(0)
  const key = [...new Set(ids)].sort((a, b) => a - b).join(',')
  useEffect(() => {
    const missing = key ? key.split(',').map(Number).filter((id) => !cache.has(id)) : []
    if (!missing.length) return
    let live = true
    void engine.send({ type: 'queryUsers', ids: missing }).then((r) => {
      if (!r.ok) return
      r.value.ids.forEach((id, i) => cache.set(id, r.value.names[i] ?? `#${id}`))
      if (live) bump((n) => n + 1)
    })
    return () => {
      live = false
    }
  }, [engine, cache, key])
  return cache
}

/** Look up registered user ids by exact name (for "add member"). */
export async function lookupUserIds(engine: Engine, names: string[]): Promise<Map<string, UserId>> {
  const r = await engine.send({ type: 'queryUsers', names })
  const out = new Map<string, UserId>()
  if (!r.ok) return out
  r.value.names.forEach((n, i) => {
    const id = r.value.ids[i]
    if (id !== undefined) {
      out.set(n.toLowerCase(), id)
      cacheFor(engine).set(id, n)
    }
  })
  return out
}

/** Copy to the clipboard with a toast either way. */
export async function copyText(text: string, what = 'Copied') {
  try {
    await navigator.clipboard.writeText(text)
    toast(`${what} to the clipboard.`, { kind: 'success' })
  } catch {
    toast('Could not copy; select the text instead.', { kind: 'error' })
  }
}
