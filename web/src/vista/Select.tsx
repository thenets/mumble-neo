// The Vista dropdown, replacing native <select> (WAI-ARIA select-only
// combobox): a gloss button showing the chosen option, and a menu-style
// listbox under (or over) it. Focus stays on the button; the highlighted
// option is its aria-activedescendant.
//
// Keyboard (menuModel.ts comboKey): closed, arrows / Enter / Space / Home /
// End / a letter open it; open, arrows, Home / End and Page Up / Down move
// the highlight (over disabled options, stopping at the ends), a letter jumps,
// Enter / Space / Alt+Up choose and close, Tab chooses and moves on, Escape
// closes without choosing. A click outside or leaving the button closes it.
//
// Label it with a visible <label id=… htmlFor=…> and pass that id as
// labelledBy (and the htmlFor target as id), or pass aria-label.

import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { Caret, CheckMark } from './icons'
import { comboKey } from './menuModel'

export interface SelectOption<V extends string = string> {
  value: V
  label: string
  /** Secondary text at the right of the option. */
  hint?: ReactNode
  disabled?: boolean
}

export interface SelectProps<V extends string = string> {
  value: V
  options: readonly SelectOption<V>[]
  onChange: (value: V) => void
  /** The button's id, for a <label htmlFor>. */
  id?: string
  /** id of the visible label. */
  labelledBy?: string
  'aria-label'?: string
  'aria-describedby'?: string
  /** Theme of the popup; default: inherit from the surrounding .v-light / .v-dark. */
  theme?: 'light' | 'dark'
  placement?: 'down' | 'up' | 'auto'
  disabled?: boolean
  /** The phone layout's 44px control. */
  touch?: boolean
  /** Shown when `value` matches no option. */
  placeholder?: string
  /** Classes on the wrapper; give it its width here (or with style). */
  className?: string
  style?: CSSProperties
}

export function Select<V extends string = string>({
  value,
  options,
  onChange,
  id,
  labelledBy,
  'aria-label': ariaLabel,
  'aria-describedby': describedBy,
  theme,
  placement = 'auto',
  disabled = false,
  touch = false,
  placeholder = '',
  className,
  style,
}: SelectProps<V>) {
  const baseId = useId()
  const buttonId = id ?? `${baseId}-button`
  const listId = `${baseId}-list`
  const optId = (i: number) => `${baseId}-opt-${i}`
  const selected = options.findIndex((o) => o.value === value)
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(selected)
  const [up, setUp] = useState(placement === 'up')
  const wrapRef = useRef<HTMLSpanElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const show = (at: number) => {
    setActive(at)
    setUp(placement === 'up')
    setOpen(true)
  }
  const choose = (i: number) => {
    const o = options[i]
    if (!o || o.disabled) return
    setOpen(false)
    if (o.value !== value) onChange(o.value)
  }

  // Flip up when 'auto' and there is no room below; keep the highlight in view.
  useLayoutEffect(() => {
    if (!open) return
    const list = listRef.current
    if (placement === 'auto' && list && wrapRef.current) {
      const a = wrapRef.current.getBoundingClientRect()
      const h = list.getBoundingClientRect().height
      const below = window.innerHeight - a.bottom
      setUp(below < h + 8 && a.top > below)
    }
  }, [open, placement])

  useLayoutEffect(() => {
    if (!open || active < 0) return
    listRef.current?.children[active]?.scrollIntoView({ block: 'nearest' })
  }, [open, active])

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [open])

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const action = comboKey(e.key, { open, active: open ? active : selected, items: options }, e)
    if (!action) return
    if (action.kind === 'commit') {
      if (!action.keepDefault) e.preventDefault()
      choose(action.index)
      return
    }
    e.preventDefault()
    if (action.kind === 'close') {
      // Escape closes the list, not the dialog around it.
      e.stopPropagation()
      setOpen(false)
    } else if (action.kind === 'open') show(action.active)
    else setActive(action.active)
  }

  const current = options[selected]
  const cls = ['v-select', touch ? 'v-select--touch' : '', className ?? ''].filter(Boolean).join(' ')
  const listCls = ['v-menu', 'v-menu--scroll', up ? 'v-menu--up' : 'v-menu--down', theme ? `v-${theme}` : ''].filter(Boolean).join(' ')

  return (
    <span ref={wrapRef} className={cls} style={style}>
      <button
        type="button"
        id={buttonId}
        role="combobox"
        className="v-select__button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && active >= 0 ? optId(active) : undefined}
        aria-labelledby={labelledBy}
        aria-label={labelledBy ? undefined : ariaLabel}
        aria-describedby={describedBy}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : show(selected))}
        onKeyDown={onKeyDown}
        onBlur={() => setOpen(false)}
      >
        {current ? current.label : placeholder}
        <Caret className="v-select__caret" />
      </button>
      <div
        ref={listRef}
        id={listId}
        role="listbox"
        aria-labelledby={labelledBy}
        aria-label={labelledBy ? undefined : ariaLabel}
        className={listCls}
        hidden={!open}
        // Keep focus on the button while choosing with the pointer (or scrolling the list).
        onMouseDown={(e) => e.preventDefault()}
      >
        {options.map((o, i) => (
          <div
            key={o.value}
            id={optId(i)}
            role="option"
            className="v-menu__item"
            aria-selected={i === selected}
            aria-disabled={o.disabled || undefined}
            data-active={open && i === active ? '' : undefined}
            onPointerMove={() => {
              if (!o.disabled && i !== active) setActive(i)
            }}
            onClick={() => choose(i)}
          >
            <span className="v-menu__gutter">{i === selected ? <CheckMark /> : null}</span>
            <span className="v-menu__label">{o.label}</span>
            {o.hint ? <span className="v-menu__hint">{o.hint}</span> : null}
          </div>
        ))}
      </div>
    </span>
  )
}
