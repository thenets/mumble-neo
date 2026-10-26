// Transient notices: request failures (PermissionDenied and friends), and the
// occasional "saved". A module-level queue so any code can call toast();
// <ToastHost /> renders it once near the root.
//
// Placement: bottom centre, 110px up (conversation.css). An open dialog's
// command area must stay clickable, so when the stack would overlap the
// topmost dialog's footer (a phone's bottom sheet, a two-row footer, a tall
// dialog on a short screen) it rises to sit just above that footer instead.
//
// Accessibility: two live regions, polite for info/success and assertive for
// errors, so a screen reader hears a failure straight away. Toasts do not take
// focus. Hovering or focusing one pauses its timer.

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { CommandResult } from '../contracts/commands'
import { useTheme } from '../settings/theme'
import { describeError, type ErrorContext } from './dialogs/resultText'

export type ToastKind = 'info' | 'success' | 'error'

export interface ToastItem {
  id: number
  kind: ToastKind
  message: string
  timeoutMs: number
}

const MAX_VISIBLE = 4
let items: ToastItem[] = []
let nextId = 1
const listeners = new Set<() => void>()

function emit() {
  for (const f of [...listeners]) f()
}

/** Show a toast; returns its id. Identical consecutive messages are merged. */
export function toast(message: string, opts: { kind?: ToastKind; timeoutMs?: number } = {}): number {
  const kind = opts.kind ?? 'info'
  const dup = items.find((t) => t.message === message && t.kind === kind)
  if (dup) return dup.id
  const item: ToastItem = { id: nextId++, kind, message, timeoutMs: opts.timeoutMs ?? (kind === 'error' ? 7000 : 4000) }
  items = [...items, item].slice(-MAX_VISIBLE)
  emit()
  return item.id
}

export function dismissToast(id: number): void {
  const next = items.filter((t) => t.id !== id)
  if (next.length === items.length) return
  items = next
  emit()
}

/**
 * Toast a failed CommandResult (and optionally a success). Returns r.ok, so
 * callers can write `if (!toastResult(r, 'Saving')) return`.
 */
export function toastResult<R extends CommandResult>(
  r: R,
  what?: string,
  opts: { success?: string; ctx?: ErrorContext } = {},
): r is Extract<R, { ok: true }> {
  if (r.ok) {
    if (opts.success) toast(opts.success, { kind: 'success' })
    return true
  }
  toast(describeError(r.error, what, opts.ctx), { kind: 'error' })
  return false
}

/** Toast a thrown error (blob transfers reject rather than resolve a Result). */
export function toastError(e: unknown, what: string): void {
  const msg = e instanceof Error ? e.message : String(e)
  toast(`${what} failed.${msg ? ` ${msg}` : ''}`, { kind: 'error' })
}

function subscribe(f: () => void) {
  listeners.add(f)
  return () => {
    listeners.delete(f)
  }
}
const get = () => items

function ToastView({ item }: { item: ToastItem }) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const start = () => {
    stop()
    timer.current = setTimeout(() => dismissToast(item.id), item.timeoutMs)
  }
  const stop = () => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
  }
  useEffect(() => {
    start()
    return stop
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id])
  return (
    <div className={`conv-toast is-${item.kind}`} data-toast={item.kind} onMouseEnter={stop} onMouseLeave={start} onFocus={stop} onBlur={start}>
      <span className="conv-toast__glyph" aria-hidden="true">
        {item.kind === 'error' ? '!' : item.kind === 'success' ? '✓' : 'i'}
      </span>
      <span className="conv-toast__text">{item.message}</span>
      <button type="button" className="conv-toast__close" aria-label="Dismiss notification" onClick={() => dismissToast(item.id)}>
        ×
      </button>
    </div>
  )
}

/** The stack's resting bottom offset (.conv-toasts in conversation.css). */
const TOAST_BOTTOM = 110
/** The gap kept between the stack and a dialog's footer. */
const FOOTER_GAP = 8

/**
 * The bottom offset that keeps the stack off the topmost open dialog's footer,
 * or null while the resting place is clear (or no dialog is open). Measured
 * while toasts show: on dialogs opening and closing, the dialog or its footer
 * resizing, the open animation ending, the window resizing, the stack changing.
 */
function useFooterLift(host: RefObject<HTMLDivElement | null>, active: boolean, stackKey: unknown): number | null {
  const [lift, setLift] = useState<number | null>(null)
  useLayoutEffect(() => {
    if (!active) {
      setLift(null)
      return
    }
    let observed: Element | null = null
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => measure())
    const measure = () => {
      const el = host.current
      const scrims = document.querySelectorAll('.modal-scrim')
      const footer = scrims[scrims.length - 1]?.querySelector('.modal-footer') ?? null
      if (footer !== observed) {
        ro?.disconnect()
        observed = footer
        if (footer && ro) {
          ro.observe(footer)
          ro.observe(footer.closest('.modal') ?? footer)
        }
      }
      if (!el || !footer) return setLift(null)
      const f = footer.getBoundingClientRect()
      const t = el.getBoundingClientRect()
      const vh = window.innerHeight
      // Where the stack rests, whatever lift it has now.
      const bottom = vh - TOAST_BOTTOM
      const top = bottom - el.offsetHeight
      const over = f.top < bottom && f.bottom > top && f.left < t.right && f.right > t.left
      setLift(over ? Math.ceil(vh - f.top + FOOTER_GAP) : null)
    }
    measure()
    const mo = new MutationObserver(measure)
    mo.observe(document.body, { childList: true })
    window.addEventListener('resize', measure)
    document.addEventListener('animationend', measure, true)
    return () => {
      mo.disconnect()
      ro?.disconnect()
      window.removeEventListener('resize', measure)
      document.removeEventListener('animationend', measure, true)
    }
  }, [host, active, stackKey])
  return lift
}

export function ToastHost() {
  const list = useSyncExternalStore(subscribe, get, get)
  const theme = useTheme()
  const hostRef = useRef<HTMLDivElement>(null)
  const lift = useFooterLift(hostRef, list.length > 0, list)
  return createPortal(
    <div ref={hostRef} className={`v-${theme} conv-toasts`} data-modal-keep="" style={lift === null ? undefined : { bottom: lift }}>
      <div aria-live="assertive" aria-relevant="additions" className="conv-toasts__stack">
        {list.filter((t) => t.kind === 'error').map((t) => (
          <ToastView key={t.id} item={t} />
        ))}
      </div>
      <div aria-live="polite" aria-relevant="additions" className="conv-toasts__stack">
        {list.filter((t) => t.kind !== 'error').map((t) => (
          <ToastView key={t.id} item={t} />
        ))}
      </div>
    </div>,
    document.body,
  )
}
