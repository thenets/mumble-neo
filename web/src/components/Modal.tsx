// An accessible modal dialog: portal to <body>, role="dialog" + aria-modal,
// labelled by its title, focus moved in on open and restored on close, Tab
// trapped inside, Escape and a scrim click close it, and the rest of the page
// is `inert` while it is open (toasts excepted: data-modal-keep).
//
// Drawn as a light Vista dialog (dialogs.css): a glass frame with a caption
// and its close button, a white client with the title as the main
// instruction (blue, 16px) and the description under it, the scrolling body,
// then the grey command area holding the footer buttons. Below 640px it is a
// full-width sheet at the bottom of the screen with touch-sized controls.

import { useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { GlassWindow } from '../vista'

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]'

export function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) => !el.closest('[inert]') && (el.offsetParent !== null || el === document.activeElement),
  )
}

export interface ModalProps {
  /** The main instruction; the dialog's accessible name. */
  title: ReactNode
  /** The glass caption above it (default "Mumble Neo"). */
  caption?: ReactNode
  onClose: () => void
  children: ReactNode
  /** Buttons row; rendered in a sticky footer. */
  footer?: ReactNode
  /** One-line description under the title (aria-describedby). */
  description?: ReactNode
  size?: 'sm' | 'md' | 'lg'
  className?: string
  /** Element to focus first (else [data-autofocus], else the first field). */
  initialFocus?: React.RefObject<HTMLElement | null>
}

let openCount = 0
const stack: HTMLElement[] = []

export function Modal({ title, caption = 'Mumble Neo', onClose, children, footer, description, size = 'md', className, initialFocus }: ModalProps) {
  const titleId = useId()
  const descId = useId()
  const ref = useRef<HTMLElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // On open: make the rest of the page inert and move focus in. On close:
  // lift inert first (an inert element cannot take focus), then hand focus
  // back to whatever had it.
  useLayoutEffect(() => {
    const prev = document.activeElement as HTMLElement | null
    const root = ref.current!
    const host = root.closest('.modal-scrim')
    openCount++
    const touched: Element[] = []
    for (const el of document.body.children) {
      if (el === host || el.hasAttribute('data-modal-keep') || el.hasAttribute('inert') || el.tagName === 'SCRIPT') continue
      el.setAttribute('inert', '')
      touched.push(el)
    }
    const target =
      initialFocus?.current ??
      root.querySelector<HTMLElement>('[data-autofocus]') ??
      focusables(root.querySelector('.modal-body') ?? root)[0] ??
      root
    target.focus({ preventScroll: true })

    // Keep focus inside even if something outside grabs it.
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target as Node | null
      if (!t || root.contains(t)) return
      if ((t as Element).closest?.('[data-modal-keep], .context-menu')) return
      ;(focusables(root)[0] ?? root).focus({ preventScroll: true })
    }
    document.addEventListener('focusin', onFocusIn)

    // Focus can still fall to <body> (a focused button becoming disabled);
    // keys pressed there must reach the topmost dialog too.
    stack.push(root)
    const onDocKey = (e: KeyboardEvent) => {
      if (stack[stack.length - 1] !== root || e.defaultPrevented) return
      const t = e.target as Node | null
      if (t && root.contains(t)) return // handled by the dialog's own onKeyDown
      if (e.key === 'Escape') {
        e.preventDefault()
        onCloseRef.current()
      } else if (e.key === 'Tab' && !(t as Element | null)?.closest?.('[data-modal-keep]')) {
        e.preventDefault()
        const list = focusables(root)
        ;((e.shiftKey ? list[list.length - 1] : list[0]) ?? root).focus()
      }
    }
    document.addEventListener('keydown', onDocKey)

    return () => {
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('keydown', onDocKey)
      stack.splice(stack.indexOf(root), 1)
      openCount--
      for (const el of touched) el.removeAttribute('inert')
      if (prev && prev.isConnected && prev !== document.body) prev.focus({ preventScroll: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape' && !e.defaultPrevented) {
      e.stopPropagation()
      e.preventDefault()
      onCloseRef.current()
      return
    }
    if (e.key !== 'Tab') return
    const root = ref.current!
    const list = focusables(root)
    if (list.length === 0) {
      e.preventDefault()
      root.focus()
      return
    }
    const first = list[0]!
    const last = list[list.length - 1]!
    const active = document.activeElement
    if (e.shiftKey && (active === first || active === root)) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && active === last) {
      e.preventDefault()
      first.focus()
    }
  }

  return createPortal(
    <div
      className="modal-scrim"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCloseRef.current()
      }}
    >
      <GlassWindow
        ref={ref}
        className={`modal modal-${size}${className ? ` ${className}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        title={caption}
        captions={['close']}
        onClose={() => onCloseRef.current()}
        clientClassName="modal-client"
      >
        <header className="modal-header">
          <h2 id={titleId} className="v-instruction modal-title">
            {title}
          </h2>
          {description && (
            <p id={descId} className="modal-desc">
              {description}
            </p>
          )}
        </header>
        <div className="modal-body">{children}</div>
        {footer && <footer className="modal-footer">{footer}</footer>}
      </GlassWindow>
    </div>,
    document.body,
  )
}

/** Number of open modals (tests / the context menu). */
export function openModalCount(): number {
  return openCount
}
