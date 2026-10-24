import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'

/**
 * The conversation window's side panes and how they fold.
 *
 * The CSS folds them with container queries on the window (conversation.css):
 * at 1100px the member list leaves the row and becomes a drawer from the
 * right (860px with "Always show member list"), at 860px the channels do the
 * same from the left. This module tells the components the same thing, from
 * the window's own width (useFold), so the toggles, `inert` and focus follow
 * the layout the CSS draws. Nothing about the tree or the roster changes with
 * the width, only where they sit.
 */

/** Window width at or below which the member list folds (wider with it pinned off). */
export const MEMBERS_FOLD = 1100
/** ...and the channels (also the member list when "Always show member list" is on). */
export const RAIL_FOLD = 860

export interface Fold {
  /** The channel pane is a drawer. */
  rail: boolean
  /** The member pane is a drawer. */
  members: boolean
}

/**
 * Which panes are folded, from the content width of `ref` (the container the
 * CSS queries), kept in step with a ResizeObserver.
 */
export function useFold(ref: RefObject<HTMLElement | null>, pinnedMembers: boolean): Fold {
  const [width, setWidth] = useState(() => window.innerWidth)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    // The content box, as the container query sees it (and the observer reports).
    const cs = getComputedStyle(el)
    setWidth(el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight))
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      const e = entries[entries.length - 1]
      if (e) setWidth(e.contentRect.width)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref])
  return { rail: width <= RAIL_FOLD, members: width <= (pinnedMembers ? RAIL_FOLD : MEMBERS_FOLD) }
}

/**
 * A side pane. Folded and closed it is off-canvas and `inert` (out of the tab
 * order and the accessibility tree); folded and open it slides in over the
 * scrim; unfolded it is an ordinary column.
 */
export function Pane({
  side,
  folded,
  open,
  id,
  className,
  paneRef,
  children,
}: {
  side: 'left' | 'right'
  folded: boolean
  open: boolean
  /** The toggles point aria-controls here. */
  id: string
  className?: string
  paneRef?: RefObject<HTMLDivElement | null>
  children: ReactNode
}) {
  const cls = ['conv-pane', `conv-pane--${side}`, folded && open ? 'is-open' : '', className ?? ''].filter(Boolean).join(' ')
  return (
    <div ref={paneRef} className={cls} id={id} data-drawer={side} {...(folded && !open ? { inert: true } : {})}>
      {children}
    </div>
  )
}

/**
 * Focus for a drawer: into the pane when it opens (the current row if there
 * is one, else its first control), and back to `toggle` when it closes with
 * focus inside it, so Escape and the scrim leave the keyboard where it was.
 */
export function useDrawerFocus(open: boolean, pane: RefObject<HTMLElement | null>, toggle: RefObject<HTMLElement | null>): void {
  const wasOpen = useRef(open)
  useEffect(() => {
    if (open === wasOpen.current) return
    wasOpen.current = open
    const el = pane.current
    if (!el) return
    if (open) {
      // After the frame that removes `inert` and starts the slide.
      const raf = requestAnimationFrame(() => {
        const target =
          el.querySelector<HTMLElement>('[aria-current="location"], [aria-current="true"]') ??
          el.querySelector<HTMLElement>('button:not([disabled]), [tabindex="0"], a[href], input:not([disabled])')
        target?.focus({ preventScroll: true })
      })
      return () => cancelAnimationFrame(raf)
    }
    if (el.contains(document.activeElement)) toggle.current?.focus({ preventScroll: true })
  }, [open, pane, toggle])
}

/** Escape closes an open drawer (unless a menu, popover or dialog took the key first). */
export function useEscape(active: boolean, onClose: () => void): void {
  const handler = useRef(onClose)
  handler.current = onClose
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) handler.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active])
}

/** True while the viewport is at or below the given width (the join form uses it). */
export function useNarrow(maxWidth: number): boolean {
  const [narrow, setNarrow] = useState(() => window.innerWidth <= maxWidth)
  useEffect(() => {
    const check = () => setNarrow(window.innerWidth <= maxWidth)
    check()
    window.addEventListener('resize', check)
    return () => window.removeEventListener('resize', check)
  }, [maxWidth])
  return narrow
}
