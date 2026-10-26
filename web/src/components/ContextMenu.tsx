// The context menu opened with showContextMenu(). Mount <ContextMenu /> once.
// It is the Vista menu (.v-menu in the app's theme), portalled to the body.
//
// role="menu" with roving focus: arrows / Home / End move, Enter / Space
// select, a letter jumps to the next item starting with it, Escape / Tab /
// a click elsewhere / scroll / resize close it. It is clamped into the viewport
// (flipping left/up when it would overflow), again whenever its items change,
// and focus returns to whatever had it before.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTheme } from '../settings/theme'
import { hideContextMenu, useContextMenu, type MenuItem } from '../state/contextMenu'

const MARGIN = 8

type Actionable = Extract<MenuItem, { label: string }>
const isItem = (m: MenuItem): m is Actionable => !('separator' in m)

/** Where to put a w×h menu opened at (x, y) in a vw×vh viewport (pure; tested). */
export function clampMenu(x: number, y: number, w: number, h: number, vw: number, vh: number): { left: number; top: number } {
  let left = x
  let top = y
  if (left + w > vw - MARGIN) left = Math.max(MARGIN, x - w)
  if (left + w > vw - MARGIN) left = Math.max(MARGIN, vw - MARGIN - w)
  if (top + h > vh - MARGIN) top = Math.max(MARGIN, y - h)
  if (top + h > vh - MARGIN) top = Math.max(MARGIN, vh - MARGIN - h)
  return { left: Math.max(MARGIN, left), top: Math.max(MARGIN, top) }
}

export function ContextMenu() {
  const menu = useContextMenu()
  if (!menu) return null
  // Re-mount per opening so focus and position reset; a rebuild of the open
  // menu (permissions arrived) keeps it mounted.
  return <MenuView key={menu.openId} x={menu.x} y={menu.y} items={menu.items} />
}

function MenuView({ x, y, items }: { x: number; y: number; items: MenuItem[] }) {
  const ref = useRef<HTMLDivElement>(null)
  const theme = useTheme()
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const prevFocus = useRef<HTMLElement | null>(null)

  useLayoutEffect(() => {
    prevFocus.current = document.activeElement as HTMLElement | null
    return () => {
      const p = prevFocus.current
      if (p && p.isConnected) p.focus({ preventScroll: true })
    }
  }, [])

  // Clamp on open and again whenever the items change: a menu rebuilt with
  // more items (permissions arrived) grows, and must not spill off-screen.
  useLayoutEffect(() => {
    const r = ref.current!.getBoundingClientRect()
    const next = clampMenu(x, y, r.width, r.height, window.innerWidth, window.innerHeight)
    setPos((p) => (p && p.left === next.left && p.top === next.top ? p : next))
  }, [x, y, items])

  // Focus the first item once it is placed, not on every re-clamp.
  const focused = useRef(false)
  useLayoutEffect(() => {
    if (!pos || focused.current) return
    focused.current = true
    buttons()[0]?.focus({ preventScroll: true })
  }, [pos])

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) hideContextMenu()
    }
    const close = () => hideContextMenu()
    // A scroll that moves what the menu was opened on closes it; another
    // pane scrolling itself (the chat following a new message) does not.
    const onScroll = (e: Event) => {
      const anchor = prevFocus.current
      const t = e.target
      if (ref.current?.contains(t as Node)) return
      if (!anchor || anchor === document.body || !(t instanceof Node) || t === document || t.contains(anchor)) close()
    }
    document.addEventListener('pointerdown', onDown, true)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    document.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
      document.removeEventListener('scroll', onScroll, true)
    }
  }, [])

  const buttons = () => [...(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? [])]

  const onKeyDown = (e: React.KeyboardEvent) => {
    const list = buttons()
    const i = list.indexOf(document.activeElement as HTMLButtonElement)
    const move = (to: number) => {
      e.preventDefault()
      list[(to + list.length) % list.length]?.focus()
    }
    switch (e.key) {
      case 'ArrowDown':
        return move(i + 1)
      case 'ArrowUp':
        return move(i < 0 ? list.length - 1 : i - 1)
      case 'Home':
        return move(0)
      case 'End':
        return move(list.length - 1)
      case 'Escape':
        e.preventDefault()
        e.stopPropagation()
        hideContextMenu()
        return
      case 'Tab':
        e.preventDefault()
        hideContextMenu()
        return
      default:
        if (e.key.length === 1 && /\S/.test(e.key)) {
          const k = e.key.toLowerCase()
          for (let n = 1; n <= list.length; n++) {
            const b = list[(i + n) % list.length]!
            if (b.textContent?.trim().toLowerCase().startsWith(k)) {
              e.preventDefault()
              b.focus()
              return
            }
          }
        }
    }
  }

  const select = (item: Actionable) => {
    if (item.disabled) return
    hideContextMenu()
    item.onSelect()
  }

  return createPortal(
    <div
      ref={ref}
      className={`v-menu v-${theme} conv-ctx`}
      data-context-menu=""
      role="menu"
      aria-orientation="vertical"
      data-modal-keep=""
      style={pos ? { left: pos.left, top: pos.top } : { left: x, top: y, visibility: 'hidden' }}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item, i) =>
        isItem(item) ? (
          <button
            key={i}
            type="button"
            role="menuitem"
            tabIndex={-1}
            className={`v-menu__item${item.danger ? ' conv-ctx__danger' : ''}`}
            aria-disabled={item.disabled ? 'true' : undefined}
            onClick={() => select(item)}
            onPointerMove={(e) => {
              if (!item.disabled && document.activeElement !== e.currentTarget) e.currentTarget.focus({ preventScroll: true })
            }}
          >
            <span className="v-menu__gutter" />
            <span className="v-menu__label">{item.label}</span>
          </button>
        ) : (
          <div key={i} role="separator" className="v-menu__sep" />
        ),
      )}
    </div>,
    document.body,
  )
}
