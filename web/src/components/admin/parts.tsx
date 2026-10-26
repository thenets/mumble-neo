// Small pieces the Administration sections share: the command strip and its
// buttons, chips, the apply bar, and the strip's 16px icons as drawn in the
// Admin mock (decorative: the button around each carries the text).

import type { ReactElement, ReactNode } from 'react'
import { WarningIcon } from '../settingsIcons'
import './admin.css'

export function Strip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="adm-strip" role="toolbar" aria-label={label}>
      {children}
    </div>
  )
}

export function StripButton({
  icon,
  label,
  iconOnly,
  title,
  disabled,
  onClick,
}: {
  icon: ReactElement
  label: string
  /** Show the icon alone; the label becomes the accessible name and tooltip. */
  iconOnly?: boolean
  title?: string
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="adm-tbtn"
      disabled={disabled}
      aria-label={iconOnly ? label : undefined}
      title={title ?? (iconOnly ? label : undefined)}
      onClick={onClick}
    >
      {icon}
      {iconOnly ? null : label}
    </button>
  )
}

export function StripSep() {
  return <span className="adm-sep" aria-hidden="true" />
}

/** A removable token: a linked channel, a group member. */
export function Chip({ children, removeLabel, onRemove, icon }: { children: ReactNode; removeLabel?: string; onRemove?: () => void; icon?: ReactElement }) {
  return (
    <span className="adm-chip">
      {icon}
      {children}
      {onRemove ? (
        <button type="button" className="adm-chip__x" aria-label={removeLabel} title={removeLabel} onClick={onRemove}>
          <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
            <path d="M1.5 1.5l5 5M6.5 1.5l-5 5" stroke="#555" strokeWidth="1.3" />
          </svg>
        </button>
      ) : null}
    </span>
  )
}

/** "Unsaved changes to X" | Revert | Apply, under a form. */
export function ApplyBar({
  dirty,
  what,
  busy,
  canApply = true,
  note,
  applyLabel = 'Apply',
  onRevert,
  onApply,
}: {
  dirty: boolean
  what: string
  busy?: boolean
  /** False keeps Apply disabled even with changes (invalid form, or no way to save). */
  canApply?: boolean
  /** Shown instead of the unsaved-changes line, e.g. why Apply is off. */
  note?: ReactNode
  applyLabel?: string
  onRevert: () => void
  onApply: () => void
}) {
  return (
    <div className="adm-applybar">
      {note ? (
        <span className="adm-applybar__note">{note}</span>
      ) : dirty ? (
        <span className="adm-applybar__note">
          <WarningIcon />
          Unsaved changes to {what}
        </span>
      ) : null}
      <span className="adm-applybar__spacer" />
      <button type="button" className="v-btn" disabled={!dirty || busy} onClick={onRevert}>
        Revert
      </button>
      <button type="button" className={`v-btn${dirty && canApply ? ' v-btn--default' : ''}`} disabled={!dirty || busy || !canApply} onClick={onApply}>
        {applyLabel}
      </button>
    </div>
  )
}

const svg = (children: ReactElement | ReactElement[], size = 16) => (
  <svg className="v-ico" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
    {children}
  </svg>
)

const plus = [
  <circle key="pc" cx="12" cy="4" r="3.3" fill="#3ea53e" stroke="#1d6b1d" strokeWidth=".8" />,
  <path key="pp" d="M12 2.4v3.2M10.4 4h3.2" stroke="#fff" strokeWidth="1.2" />,
]

export const AdminIcons = {
  newChannel: svg([<rect key="r" x="1.5" y="4.5" width="10" height="8.5" rx="1" fill="#9cc8f0" stroke="#2a5f8f" />, ...plus]),
  newSub: svg([
    <path key="l" d="M3 2v8.5h4" fill="none" stroke="#5f5f5f" />,
    <rect key="r" x="7" y="8" width="7.5" height="5.5" rx="1" fill="#9cc8f0" stroke="#2a5f8f" />,
    ...plus,
  ]),
  rename: svg([
    <rect key="r" x="1.5" y="5" width="10" height="6" fill="#fff" stroke="#5f5f5f" />,
    <path key="t" d="M3.5 8h4.5" stroke="#2a5f8f" strokeWidth="1.5" />,
    <path key="c" d="M13 2.5v11M11.5 2.5h3M11.5 13.5h3" stroke="#1e1e1e" />,
  ]),
  up: svg(<path d="M8 2.5l5 5H10v6H6v-6H3z" fill="#7cc4f2" stroke="#2a5f8f" strokeLinejoin="round" />),
  down: svg(<path d="M8 13.5l5-5H10v-6H6v6H3z" fill="#7cc4f2" stroke="#2a5f8f" strokeLinejoin="round" />),
  remove: svg(<path d="M4 4l8 8M12 4l-8 8" stroke="#c42b1c" strokeWidth="2.4" strokeLinecap="round" />),
  moveInto: svg([
    <path key="l" d="M3 2.5v6.5h6" fill="none" stroke="#2a5f8f" strokeWidth="1.3" />,
    <path key="a" d="M8 6.5l3 2.5-3 2.5z" fill="#7cc4f2" stroke="#2a5f8f" strokeLinejoin="round" />,
    <rect key="r" x="11" y="10.5" width="3.5" height="4" rx=".6" fill="#9cc8f0" stroke="#2a5f8f" />,
  ]),
  pointer: svg(<path d="M5 2.5v8l2-1.8 1.4 3.3 1.5-.6-1.4-3.3H11z" fill="#fff" stroke="#3b3b3b" strokeLinejoin="round" />),
  admin: svg([
    <path key="s" d="M8 1.5l5.5 2v4c0 3.4-2.4 5.9-5.5 7-3.1-1.1-5.5-3.6-5.5-7v-4z" fill="#f5d36a" stroke="#a07408" strokeLinejoin="round" />,
    <path key="c" d="M5.5 8l1.8 1.8L10.8 6" fill="none" stroke="#5a3e00" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />,
  ]),
  newGroup: svg([
    <circle key="h" cx="6" cy="6" r="2.5" fill="#9cc8f0" stroke="#2a5f8f" />,
    <path key="b" d="M1.5 13.5c.4-2.6 2.1-4 4.5-4s4.1 1.4 4.5 4z" fill="#5a9ad6" stroke="#2a5f8f" />,
    ...plus,
  ]),
  group: svg([
    <circle key="a" cx="5.5" cy="5.5" r="2.3" fill="#9cc8f0" stroke="#2a5f8f" strokeWidth=".9" />,
    <circle key="b" cx="10.8" cy="6.2" r="2" fill="#cfe6c4" stroke="#3d7a2a" strokeWidth=".9" />,
    <path key="c" d="M1.5 13c.3-2.4 1.8-3.6 4-3.6s3.7 1.2 4 3.6z" fill="#5a9ad6" stroke="#2a5f8f" strokeWidth=".9" />,
    <path key="d" d="M9.5 9.6c.4-.2.9-.3 1.3-.3 1.9 0 3.1 1.1 3.4 3.2h-3.3" fill="#9fd08e" stroke="#3d7a2a" strokeWidth=".9" />,
  ]),
  addBan: svg([
    <circle key="c" cx="7" cy="9" r="5" fill="#fff" stroke="#c42b1c" strokeWidth="1.8" />,
    <path key="s" d="M3.6 5.6l6.8 6.8" stroke="#c42b1c" strokeWidth="1.8" />,
    ...plus,
  ]),
  root: svg([
    <circle key="c" cx="8" cy="8" r="7.5" fill="#3fa9e8" stroke="#06325a" strokeWidth=".8" />,
    <path
      key="m"
      d="M8 4.2a1.4 1.4 0 0 0-1.4 1.4v2.6a1.4 1.4 0 0 0 2.8 0V5.6A1.4 1.4 0 0 0 8 4.2zM5.4 7.8a2.6 2.6 0 0 0 5.2 0M8 10.4v1.6"
      fill="none"
      stroke="#fff"
      strokeWidth="1.1"
      strokeLinecap="round"
    />,
  ]),
  channel: (temporary: boolean) =>
    svg([
      <path key="b" d="M2 3.5h12v7.5H8l-3 2.7V11H2z" fill="#d6e8f8" stroke="#2a5f8f" strokeLinejoin="round" strokeDasharray={temporary ? '1.5 1.2' : undefined} />,
      <path key="l" d="M5 6.2h6M5 8.3h4" stroke="#2a5f8f" strokeLinecap="round" />,
    ]),
  link: (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path
        d="M5 7l2-2M4.2 5.3L3 6.5a1.8 1.8 0 0 0 2.5 2.5l1.2-1.2M7.8 6.7L9 5.5A1.8 1.8 0 0 0 6.5 3L5.3 4.2"
        fill="none"
        stroke="#2a6fc4"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  ),
}

/** The tree's expander: open (filled, down-right) or closed (outlined, right). */
export function Twisty({ open }: { open: boolean }) {
  return (
    <svg className="v-ico" width="9" height="9" viewBox="0 0 9 9" aria-hidden="true">
      {open ? <path d="M7.5 2v5.5H2z" fill="#595959" /> : <path d="M2.5 1l4 3.5-4 3.5z" fill="#fff" stroke="#a6a6a6" />}
    </svg>
  )
}
