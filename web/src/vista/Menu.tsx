// A menu button and its Vista popup menu (WAI-ARIA menu button pattern).
//
// The screen renders the button itself through `trigger`, spreading the props
// it is given (ref, id, aria-haspopup / aria-expanded / aria-controls, click
// and key handlers), so a command-bar item, a gloss button or a dock segment
// can each open a menu. Items are data: plain items, checkbox items, radio
// items and separators.
//
// Keyboard (menuModel.ts menuKey): on the button, Enter / Space / ArrowDown
// open on the first item and ArrowUp on the last; in the menu, arrows wrap,
// Home / End jump, a letter jumps to the next item starting with it, Enter /
// Space activate, Escape closes back to the button and Tab closes and moves
// on. A click outside closes it. Plain items close the menu when chosen;
// checkbox and radio items keep it open (closeOnSelect to change that).
// A note is a line of muted text inside the menu ("Hold a target's key to
// talk only to it"): not an item, skipped by the keyboard.

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { CheckMark, RadioDot } from './icons'
import { menuKey, menuTriggerKey } from './menuModel'

interface EntryBase {
  label: string
  /** Secondary text at the right ("your microphone"). */
  hint?: ReactNode
  disabled?: boolean
  closeOnSelect?: boolean
}

export type MenuEntry =
  | (EntryBase & { kind?: 'item'; icon?: ReactNode; onSelect: () => void })
  | (EntryBase & { kind: 'checkbox'; checked: boolean; onChange: (checked: boolean) => void })
  /** A radio choice; `mark: 'check'` draws the chosen one with a check mark
   *  instead of a dot (a device list, as the design draws it). */
  | (EntryBase & { kind: 'radio'; checked: boolean; mark?: 'dot' | 'check'; onSelect: () => void })
  | { kind: 'separator' }
  | { kind: 'note'; label: string }

type Actionable = Exclude<MenuEntry, { kind: 'separator' } | { kind: 'note' }>
const actionable = (e: MenuEntry): e is Actionable => e.kind !== 'separator' && e.kind !== 'note'

export interface MenuTriggerProps {
  ref: (el: HTMLElement | null) => void
  id: string
  'aria-haspopup': 'menu'
  'aria-expanded': boolean
  'aria-controls': string | undefined
  onClick: (e: MouseEvent<HTMLElement>) => void
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void
}

export interface MenuProps {
  /** Renders the menu button; spread the props onto a <button>. */
  trigger: (props: MenuTriggerProps) => ReactNode
  items: readonly MenuEntry[]
  /** The menu's accessible name; default: labelled by the button. */
  label?: string
  /** Theme of the popup; default: inherit from the surrounding .v-light / .v-dark. */
  theme?: 'light' | 'dark'
  /** 'up' opens above the button (a footer); 'auto' flips up when there is no room below. */
  placement?: 'down' | 'up' | 'auto'
  /** 'end' aligns the popup's right edge with the button's. */
  align?: 'start' | 'end'
  /** Extra classes on the popup (a min-width, say). */
  className?: string
  /** Extra classes on the positioned wrapper around button and popup. */
  anchorClassName?: string
}

type FocusTarget = 'first' | 'last' | number

export function Menu({ trigger, items, label, theme, placement = 'down', align = 'start', className, anchorClassName }: MenuProps) {
  const baseId = useId()
  const triggerId = `${baseId}-button`
  const menuId = `${baseId}-menu`
  const [open, setOpen] = useState(false)
  const [up, setUp] = useState(placement === 'up')
  const anchorRef = useRef<HTMLSpanElement>(null)
  const triggerRef = useRef<HTMLElement | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const pendingFocus = useRef<FocusTarget>('first')
  const nav = items.filter(actionable)

  const itemEls = () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[data-menu-item]') ?? [])
  const focusItem = (i: number) => itemEls()[i]?.focus({ preventScroll: false })
  const currentIndex = () => itemEls().indexOf(document.activeElement as HTMLElement)

  const openAt = (focus: FocusTarget) => {
    pendingFocus.current = focus
    setUp(placement === 'up')
    setOpen(true)
  }
  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }, [])

  // Place (flipping up when 'auto' and there is no room below), then focus.
  useLayoutEffect(() => {
    if (!open) return
    const menu = menuRef.current
    if (placement === 'auto' && menu && anchorRef.current) {
      const a = anchorRef.current.getBoundingClientRect()
      const h = menu.getBoundingClientRect().height
      const below = window.innerHeight - a.bottom
      setUp(below < h + 8 && a.top > below)
    }
    const f = pendingFocus.current
    const n = itemEls().length
    focusItem(f === 'first' ? 0 : f === 'last' ? n - 1 : f)
  }, [open])

  // A press outside the button and the menu closes it (focus goes wherever the press puts it).
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (!anchorRef.current?.contains(e.target as Node)) close(false)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [open, close])

  const activate = (i: number) => {
    const e = nav[i]
    if (!e || e.disabled) return
    let closes: boolean
    if (e.kind === 'checkbox') {
      e.onChange(!e.checked)
      closes = e.closeOnSelect ?? false
    } else if (e.kind === 'radio') {
      e.onSelect()
      closes = e.closeOnSelect ?? false
    } else {
      e.onSelect()
      closes = e.closeOnSelect ?? true
    }
    if (closes) close(true)
  }

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const action = menuKey(e.key, currentIndex(), nav, e)
    if (!action) return
    if (action.kind === 'close' && !action.restoreFocus) {
      // Tab: hand focus to the button first, so the browser moves on from
      // there rather than from an item about to be removed.
      triggerRef.current?.focus()
      close(false)
      return
    }
    e.preventDefault()
    e.stopPropagation()
    if (action.kind === 'focus') focusItem(action.index)
    else if (action.kind === 'activate') activate(action.index)
    else close(true)
  }

  const triggerProps: MenuTriggerProps = {
    ref: (el) => {
      triggerRef.current = el
    },
    id: triggerId,
    'aria-haspopup': 'menu',
    'aria-expanded': open,
    'aria-controls': open ? menuId : undefined,
    onClick: () => (open ? close(false) : openAt('first')),
    onKeyDown: (e) => {
      const a = menuTriggerKey(e.key)
      if (!a) return
      e.preventDefault()
      openAt(a.focus)
    },
  }

  const popupCls = ['v-menu', up ? 'v-menu--up' : 'v-menu--down', align === 'end' ? 'v-menu--end' : '', theme ? `v-${theme}` : '', className ?? '']
    .filter(Boolean)
    .join(' ')

  let n = -1
  return (
    <span ref={anchorRef} className={`v-menu-anchor${anchorClassName ? ` ${anchorClassName}` : ''}`}>
      {trigger(triggerProps)}
      {open ? (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={label}
          aria-labelledby={label ? undefined : triggerId}
          className={popupCls}
          onKeyDown={onMenuKeyDown}
        >
          {items.map((entry, k) => {
            if (entry.kind === 'note') {
              return (
                <div key={`note-${k}`} role="presentation" className="v-menu__note">
                  {entry.label}
                </div>
              )
            }
            if (!actionable(entry)) return <div key={`sep-${k}`} role="separator" className="v-menu__sep" />
            const i = ++n
            const role = entry.kind === 'checkbox' ? 'menuitemcheckbox' : entry.kind === 'radio' ? 'menuitemradio' : 'menuitem'
            const checked = entry.kind === 'checkbox' || entry.kind === 'radio' ? entry.checked : undefined
            const gutter =
              entry.kind === 'checkbox' ? (entry.checked ? <CheckMark /> : null) : entry.kind === 'radio' ? (entry.checked ? entry.mark === 'check' ? <CheckMark /> : <RadioDot /> : null) : (entry.icon ?? null)
            return (
              <button
                key={`${k}-${entry.label}`}
                type="button"
                role={role}
                tabIndex={-1}
                data-menu-item=""
                className="v-menu__item"
                aria-checked={checked}
                aria-disabled={entry.disabled || undefined}
                onClick={() => activate(i)}
                onPointerMove={(e) => {
                  if (document.activeElement !== e.currentTarget) e.currentTarget.focus({ preventScroll: true })
                }}
              >
                <span className="v-menu__gutter">{gutter}</span>
                <span className="v-menu__label">{entry.label}</span>
                {entry.hint ? <span className="v-menu__hint">{entry.hint}</span> : null}
              </button>
            )
          })}
        </div>
      ) : null}
    </span>
  )
}
