// Wave 2 (agent 10: UI core) owns this file.

import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

/**
 * Off-canvas panel behaviour for the two side columns.
 *
 * Below their breakpoint the rail (860px) and the member list (1100px) leave
 * the grid and become drawers. The panel itself is unchanged — only its
 * positioning is — so nothing about the roster or the channel tree changes with
 * the viewport, and above the breakpoint every rule here is inert.
 */
export function Drawer({
  open,
  onClose,
  breakpoint,
  side,
  children,
}: {
  open: boolean
  onClose: () => void
  /** Width at or below which this panel becomes a drawer. */
  breakpoint: number
  side: 'left' | 'right'
  children: ReactNode
}) {
  const isDrawer = useNarrow(breakpoint)
  const active = isDrawer && open

  useEscape(active, onClose)

  // A drawer left open across a resize would sit on top of a layout that no
  // longer needs it, covering the conversation underneath.
  useEffect(() => {
    if (!isDrawer && open) onClose()
  }, [isDrawer, open, onClose])

  return (
    <div
      className={`drawer drawer-${side} ${side}-drawer${active ? ' is-open' : ''}`}
      // The header toggles point aria-controls at these ids.
      id={side === 'left' ? 'drawer-rail' : 'drawer-members'}
      data-drawer={side}
      // inert while off-canvas so a keyboard user cannot tab into a panel they
      // cannot see. `inert` also removes it from the accessibility tree, which
      // is the part that matters more than the visual hiding.
      {...(isDrawer && !open ? { inert: true } : {})}
    >
      {children}
    </div>
  )
}

/** True at or below the given width. */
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

/** Dismiss on Escape while a drawer is open. */
function useEscape(active: boolean, onClose: () => void): void {
  const handler = useRef(onClose)
  handler.current = onClose
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') handler.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active])
}

/** The scrim behind whichever drawer is open. */
export function Scrim({ visible, onClick }: { visible: boolean; onClick: () => void }) {
  if (!visible) return null
  return <div className="scrim is-visible" onClick={onClick} aria-hidden="true" />
}

/** Hamburger / roster icons for the header toggles. */
export function DrawerToggle({
  target,
  open,
  narrow,
  onClick,
  label,
  icon,
}: {
  target: 'rail' | 'members'
  open: boolean
  narrow: boolean
  onClick: () => void
  label: string
  icon: 'menu' | 'people'
}) {
  if (!narrow) return null
  return (
    <button
      className={`nav-toggle${open ? ' is-open' : ''}`}
      type="button"
      aria-expanded={open}
      aria-controls={`drawer-${target}`}
      aria-label={label}
      onClick={onClick}
    >
      {icon === 'menu' ? (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
          <path d="M4 7h16M4 12h16M4 17h16" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="8.2" r="3.4" />
          <path d="M4.8 19.4a7.4 7.4 0 0 1 14.4 0" />
        </svg>
      )}
    </button>
  )
}
