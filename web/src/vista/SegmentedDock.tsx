// The dark start-menu style segmented buttons: one glossy black bar split
// into buttons. Large (the phone's voice dock: icon over a label, 54px) or
// compact (an icon-only button group, 28px). A toggle that is on (muted,
// deafened) turns red-orange via `pressed`; the primary action is amber.

import { createContext, useContext, type ButtonHTMLAttributes, type ReactNode } from 'react'

const CompactContext = createContext(false)

export interface SegmentedDockProps {
  /** Accessible name of the group, e.g. "Voice controls". */
  label: string
  compact?: boolean
  className?: string
  children: ReactNode
}

export function SegmentedDock({ label, compact = false, className, children }: SegmentedDockProps) {
  const cls = ['v-dock', compact ? 'v-dock--compact' : '', className ?? ''].filter(Boolean).join(' ')
  return (
    <div role="group" aria-label={label} className={cls}>
      <CompactContext.Provider value={compact}>{children}</CompactContext.Provider>
    </div>
  )
}

export interface DockItemProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  icon: ReactNode
  /** Shown under the icon in a large dock; the accessible name in a compact one. */
  label: string
  /** A toggle's state (aria-pressed); on draws it red-orange. Leave undefined for a plain button. */
  pressed?: boolean
  /** 'amber': the primary action (join, leave). */
  tone?: 'default' | 'amber'
  /** Compact only: the 20px "more" arrow segment. */
  narrow?: boolean
}

export function DockItem({ icon, label, pressed, tone = 'default', narrow = false, className, type = 'button', ...rest }: DockItemProps) {
  const compact = useContext(CompactContext)
  const cls = ['v-dock__item', tone === 'amber' ? 'v-dock__item--amber' : '', narrow ? 'v-dock__item--narrow' : '', className ?? '']
    .filter(Boolean)
    .join(' ')
  return (
    <button type={type} className={cls} aria-pressed={pressed} aria-label={compact ? label : undefined} title={compact ? label : undefined} {...rest}>
      {icon}
      {compact ? null : <span className="v-dock__label">{label}</span>}
    </button>
  )
}
